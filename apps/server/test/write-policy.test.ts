import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import {
  POLICY_FILE,
  parseLocalPolicy,
  readLocalPolicy,
  watchLocalPolicy,
} from "../src/policy.ts";

const testRoot = process.env.JVC_TEST_ROOT ?? "/tmp";
const KEY = "ed25519:" + "ab".repeat(32);
const EMPTY =
  '{"version":1,"writes":"open","refused_keys":[],"refused_bodies":[]}';

const entry = (
  key: unknown = KEY,
  reason: unknown = "private reason",
  since: unknown = "2026-12-27T10:00:00Z",
) => ({
  key,
  reason,
  since,
});
const policyText = (writes: string, keys: unknown[] = []) =>
  JSON.stringify({ version: 1, writes, refused_keys: keys });

/** A POST with a JSON body, for the stop assertion. */
function post(port: number, path: string, body: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          host: `127.0.0.1:${port}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => {
          text += String(chunk);
        });
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: text }),
        );
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

const bodyRule = (hash: string) => ({
  hash,
  reason: "SECRET",
  since: "2026-12-27T10:00:00Z",
});
const bodyRules = (...refused_bodies: unknown[]) =>
  JSON.stringify({ version: 1, writes: "open", refused_keys: [], refused_bodies });

test("5: the parser accepts the empty policy and a well formed refusal", () => {
  assert.deepEqual(parseLocalPolicy(EMPTY), {
    writes: "open",
    refusedKeys: new Set(),
    refusedBodies: new Set(),
  });
  const stopped = parseLocalPolicy(policyText("stopped", [entry()]));
  assert.equal(stopped.writes, "stopped");
  assert.deepEqual([...stopped.refusedKeys], [KEY]);
  const hash = "sha256:" + "0".repeat(64);
  assert.deepEqual(
    [...parseLocalPolicy(bodyRules(bodyRule(hash))).refusedBodies],
    [hash],
  );
  // The list of bodies can be absent.
  assert.deepEqual(parseLocalPolicy(policyText("open")), parseLocalPolicy(EMPTY));
  // 500 code points are allowed, 501 are not.
  assert.equal(
    parseLocalPolicy(policyText("open", [entry(KEY, "x".repeat(500))]))
      .refusedKeys.size,
    1,
  );
  assert.throws(
    () => parseLocalPolicy(policyText("open", [entry(KEY, "x".repeat(501))])),
    /refused_keys\[0\]\.reason/,
  );
  // A multi-code-point reason counts code points, not UTF-16 units.
  assert.equal(
    parseLocalPolicy(policyText("open", [entry(KEY, "\u{1f600}".repeat(500))]))
      .refusedKeys.size,
    1,
  );
});

test("5: the parser rejects bad files by field and never names a reason", () => {
  const bad: [string, RegExp][] = [
    ["", /\(json\)/],
    ["{", /\(json\)/],
    ["[]", /\(root\)/],
    ["null", /\(root\)/],
    ['{"version":2,"writes":"open","refused_keys":[]}', /version/],
    ['{"version":1,"writes":"paused","refused_keys":[]}', /writes/],
    ['{"version":1,"writes":"open"}', /refused_keys/],
    [
      '{"version":1,"writes":"open","refused_keys":{},"refused_bodies":[]}',
      /refused_keys/,
    ],
    [
      '{"version":1,"writes":"open","refused_keys":[],"extra":1}',
      /\(root\)\.extra/,
    ],
    [
      policyText("open", [entry("ed25519:" + "AB".repeat(32))]),
      /refused_keys\[0\]\.key/,
    ],
    [policyText("open", [entry("ed25519:short")]), /refused_keys\[0\]\.key/],
    [
      policyText("open", [entry(KEY, "r", "2026-12-27")]),
      /refused_keys\[0\]\.since/,
    ],
    [
      policyText("open", [entry(KEY, "r", "yesterday")]),
      /refused_keys\[0\]\.since/,
    ],
    [
      policyText("open", [{ key: KEY, reason: "r" }]),
      /refused_keys\[0\]\.since/,
    ],
    [
      policyText("open", [{ ...entry(), note: "x" }]),
      /refused_keys\[0\]\.note/,
    ],
    [policyText("open", [entry(), entry()]), /refused_keys\[1\]\.key/],
    [policyText("open", [entry(KEY, 7)]), /refused_keys\[0\]\.reason/],
    [bodyRules({ hash: "sha256:" + "0".repeat(64) }), /refused_bodies\[0\]\.reason/],
    [bodyRules(bodyRule("0".repeat(64))), /refused_bodies\[0\]\.hash/],
    [
      bodyRules(bodyRule("sha256:" + "0".repeat(64)), bodyRule("sha256:" + "0".repeat(64))),
      /refused_bodies\[1\]\.hash/,
    ],
    // A rule names the text. The refusal says which field is wrong.
    [
      bodyRules({ event: "jve1:" + "0".repeat(64), reason: "SECRET", since: "2026-12-27T10:00:00Z" }),
      /refused_bodies\[0\]\.event/,
    ],
    [
      '{"version":1,"writes":"open","refused_keys":[],"refused_bodies":"x"}',
      /refused_bodies/,
    ],
  ];
  for (const [text, field] of bad) {
    let message = "";
    try {
      parseLocalPolicy(text);
      assert.fail(`accepted ${text}`);
    } catch (error) {
      message = String((error as Error).message);
      assert.match(message, field, text);
    }
    assert.equal(message.includes("private reason"), false);
    assert.equal(message.includes("SECRET"), false);
  }
  // A reason with a distinctive text never reaches the error message.
  assert.throws(
    () =>
      parseLocalPolicy(
        policyText("open", [entry(KEY, "SECRET-REASON", "bad")]),
      ),
    (error: Error) => !error.message.includes("SECRET-REASON"),
  );
});

test("5: a replacement applies within ten seconds at equal size and file time", async () => {
  const directory = await mkdtemp(join(testRoot, "policy-"));
  const path = join(directory, POLICY_FILE);
  const lines: string[] = [];
  const host = watchLocalPolicy(path, (line) => lines.push(line));
  try {
    const first = policyText("open", [entry(KEY, "one")]);
    await writeFile(path, first);
    const stamp = new Date("2026-12-27T09:00:00Z");
    await utimes(path, stamp, stamp);
    await host.firstLoad();
    assert.equal(host.current().refusedKeys.has(KEY), true);
    // Same byte length, same mtime, different key.
    const other = "ed25519:" + "cd".repeat(32);
    const second = policyText("open", [entry(other, "two")]);
    assert.equal(second.length, first.length);
    await writeFile(path, second);
    await utimes(path, stamp, stamp);
    const deadline = Date.now() + 10_000;
    while (!host.current().refusedKeys.has(other) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(host.current().refusedKeys.has(other), true);
    assert.equal(host.current().refusedKeys.has(KEY), false);
    const loaded = lines.filter((line) => line.includes("policy_loaded"));
    assert.equal(loaded.length, 2);
    assert.deepEqual(JSON.parse(loaded[1]), {
      event: "policy_loaded",
      writes: "open",
      refused_keys: 1,
      refused_bodies: 0,
    });
    assert.equal(
      lines.some((line) => line.includes("one") || line.includes("two")),
      false,
      "no reason text in the log",
    );
  } finally {
    host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("5: the last good policy survives bad data and a vanished file", async () => {
  const directory = await mkdtemp(join(testRoot, "policy-"));
  const path = join(directory, POLICY_FILE);
  const lines: string[] = [];
  const host = watchLocalPolicy(path, (line) => lines.push(line));
  try {
    await writeFile(path, policyText("stopped", [entry()]));
    await host.firstLoad();
    assert.equal(host.current().writes, "stopped");
    // A zero-byte file and a broken file are rejected, and the policy stays.
    for (const text of [
      "",
      "{",
      policyText("open", [entry(KEY, "r", "bad")]),
    ]) {
      await writeFile(path, text);
      await host.refresh();
      assert.equal(host.current().writes, "stopped");
      assert.equal(host.current().refusedKeys.has(KEY), true);
    }
    const rejected = lines.filter((line) => line.includes("policy_rejected"));
    assert.ok(rejected.length >= 2);
    for (const line of rejected) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.file, POLICY_FILE);
      assert.equal(typeof parsed.field, "string");
      assert.equal(line.includes("private reason"), false);
    }
    // Consecutive repeats of the same error are suppressed.
    const before = rejected.length;
    await host.refresh();
    await host.refresh();
    assert.equal(
      lines.filter((line) => line.includes("policy_rejected")).length,
      before,
    );
    // The file vanishes: the last good policy stays in force.
    await rm(path);
    await host.refresh();
    assert.equal(host.current().writes, "stopped");
    // Only the valid empty policy clears it.
    await writeFile(path, EMPTY);
    await host.refresh();
    assert.equal(host.current().writes, "open");
    assert.equal(host.current().refusedKeys.size, 0);
  } finally {
    host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const NULL_BODIES =
  '{"version":1,"writes":"open","refused_keys":[],"refused_bodies":null}';

test("a null body list does not replace the live policy", async () => {
  const directory = await mkdtemp(join(testRoot, "policy-null-live-"));
  const path = join(directory, POLICY_FILE);
  const lines: string[] = [];
  const host = watchLocalPolicy(path, (line) => lines.push(line));
  const hash = "sha256:" + "0".repeat(64);
  try {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        writes: "stopped",
        refused_keys: [entry()],
        refused_bodies: [bodyRule(hash)],
      }),
    );
    await host.firstLoad();
    const good = structuredClone(host.current());
    assert.equal(good.writes, "stopped");
    assert.deepEqual([...good.refusedKeys], [KEY]);
    assert.deepEqual([...good.refusedBodies], [hash]);

    await writeFile(path, NULL_BODIES);
    await host.refresh();
    assert.deepEqual(host.current(), good);
    assert.deepEqual(JSON.parse(lines.at(-1)!), {
      event: "policy_rejected",
      file: POLICY_FILE,
      field: "refused_bodies",
    });
  } finally {
    host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the offline policy reader requires an array when the body list is present", async () => {
  const directory = await mkdtemp(join(testRoot, "policy-null-offline-"));
  const path = join(directory, POLICY_FILE);
  try {
    for (const text of [policyText("open"), EMPTY]) {
      await writeFile(path, text);
      assert.equal((await readLocalPolicy(directory)).refusedBodies.size, 0);
    }
    await writeFile(path, NULL_BODIES);
    await assert.rejects(readLocalPolicy(directory), /field refused_bodies is invalid/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("5: an absent file on first load means open and warns about restart", async () => {
  const directory = await mkdtemp(join(testRoot, "policy-"));
  const lines: string[] = [];
  const host = watchLocalPolicy(join(directory, POLICY_FILE), (line) =>
    lines.push(line),
  );
  try {
    await host.firstLoad();
    assert.equal(host.current().writes, "open");
    assert.equal(host.current().refusedKeys.size, 0);
    const absent = lines.filter((line) => line.includes("policy_absent"));
    assert.equal(absent.length, 1);
    assert.match(absent[0], /loses the policy across restart/);
  } finally {
    host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function get(port: number, path: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}` } },
      (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += String(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("5: a bad startup file is corrected in the same process", async () => {
  const directory = await mkdtemp(join(testRoot, "policy-start-"));
  const data = join(directory, "data");
  const assets = join(directory, "assets");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(assets, { recursive: true });
  await mkdir(data, { recursive: true });
  await writeFile(
    join(assets, "index.html"),
    "<!doctype html><title>app</title>",
  );
  const path = join(data, POLICY_FILE);
  await writeFile(path, '{"version":1,"writes":"paused","refused_keys":[]}');
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/server/src/main.ts"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: "0",
        JVC_DATA_DIR: data,
        JVC_ASSETS_DIR: assets,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    err += String(chunk);
  });
  const waitFor = async (predicate: () => boolean, what: string) => {
    const deadline = Date.now() + 60_000;
    while (!predicate() && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(predicate(), `${what}\n${out}\n${err}`);
  };
  try {
    await waitFor(() => out.includes('"listening"'), "the early listener");
    const port = Number(
      JSON.parse(out.split("\n").find((line) => line.includes('"listening"'))!)
        .address.port,
    );
    // During the wait live answers 200 and other API calls get 503 starting.
    const live = await get(port, "/api/health/live");
    assert.equal(live.status, 200);
    const other = await get(port, "/api/v1/capabilities");
    assert.equal(other.status, 503);
    assert.equal(JSON.parse(other.body).code, "starting");
    assert.equal(out.includes("policy_rejected"), true);
    assert.equal(out.includes('"ready"'), false);
    // Static files stay available while the start waits for a valid file.
    const page = await get(port, "/index.html");
    assert.equal(page.status, 200);
    assert.match(page.body, /app/);
    // The operator renames the bad file while preparing the correction. A
    // missing file after a rejection must not open the writes.
    const { rename } = await import("node:fs/promises");
    await rename(path, join(data, "local-policy.json.bad"));
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.equal(out.includes("policy_absent"), false, "absence opened writes");
    assert.equal(out.includes('"ready"'), false);
    assert.equal((await get(port, "/api/health/live")).status, 200);
    const during = await get(port, "/api/v1/capabilities");
    assert.equal(during.status, 503);
    assert.equal(JSON.parse(during.body).code, "starting");
    // A valid stopped policy finishes the start, and the stop holds.
    await writeFile(
      path,
      '{"version":1,"writes":"stopped","refused_keys":[],"refused_bodies":[]}',
    );
    await waitFor(() => out.includes('"ready"'), "ready after correction");
    assert.equal(child.exitCode, null, "the process stayed alive");
    const after = await get(port, "/api/v1/capabilities");
    assert.equal(after.status, 200);
    assert.equal(out.includes("policy_loaded"), true);
    const write = await post(port, "/api/v1/events", "{}");
    assert.equal(write.status, 503);
    assert.equal(JSON.parse(write.body).code, "writes_stopped");
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.on("exit", resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("6: a repaired file and a new break log the rejection again", async () => {
  const directory = await mkdtemp(join(testRoot, "policy-relog-"));
  const path = join(directory, POLICY_FILE);
  const lines: string[] = [];
  const host = watchLocalPolicy(path, (line) => lines.push(line));
  const rejected = () =>
    lines.filter((line) => line.includes("policy_rejected"));
  try {
    const good = policyText("open", [entry(KEY, "one")]);
    await writeFile(path, good);
    await host.firstLoad();
    await writeFile(path, "{ broken");
    await host.refresh();
    assert.equal(rejected().length, 1);
    // Reverting to the last good file ends that rejection.
    await writeFile(path, good);
    await host.refresh();
    assert.equal(rejected().length, 1);
    // A later break of the same kind is logged again.
    await writeFile(path, "{ broken again");
    await host.refresh();
    assert.equal(rejected().length, 2, "the new break was suppressed");
    assert.equal(host.current().refusedKeys.has(KEY), true);
  } finally {
    host.close();
    await rm(directory, { recursive: true, force: true });
  }
});
