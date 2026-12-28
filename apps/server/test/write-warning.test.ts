import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLifecycleServer } from "../src/lifecycle.ts";

const testRoot = process.env.JVC_TEST_ROOT ?? tmpdir();

function get(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        headers: { host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("1: the missing-address warning repeats once an hour while it happens", async () => {
  const directory = await mkdtemp(join(testRoot, "warning-"));
  let clock = 0;
  const lines: string[] = [];
  const lifecycle = createLifecycleServer({
    assetsDir: directory,
    acceptedHosts: ["127.0.0.1"],
    clientIpHeader: "x-real-ip",
    trustedProxies: ["127.0.0.1"],
    corsOrigins: [],
    servicePromise: Promise.resolve({
      fetch: async () => new Response("{}", { status: 200 }),
    }),
    now: () => clock,
    log: (line) => lines.push(line),
  });
  const warnings = () =>
    lines.filter((line) => line.includes("client_address_missing"));
  try {
    const port = await lifecycle.listen(0, "127.0.0.1");
    // A trusted peer with no forwarded address leaves the network empty.
    for (let i = 0; i < 3; i++) await get(port, "/api/v1/capabilities");
    assert.equal(warnings().length, 1);
    assert.deepEqual(JSON.parse(warnings()[0]), {
      event: "client_address_missing",
    });
    clock = 3_599_000;
    await get(port, "/api/v1/capabilities");
    assert.equal(warnings().length, 1, "silent just before the hour");
    clock = 3_600_000;
    await get(port, "/api/v1/capabilities");
    assert.equal(warnings().length, 2, "once at the hour");
    // Idle time alone never logs.
    clock = 7_200_000;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(warnings().length, 2);
    await get(port, "/api/v1/capabilities");
    assert.equal(warnings().length, 3);
    // A supplied address and a health probe do not qualify.
    await get(port, "/api/v1/capabilities", { "x-real-ip": "198.51.100.5" });
    await get(port, "/api/health/live");
    assert.equal(warnings().length, 3);
    assert.equal(
      warnings().some((line) => line.includes("127.0.0.1")),
      false,
      "no address in the warning",
    );
  } finally {
    await lifecycle.stopAccepting();
    lifecycle.closeConnections();
    await rm(directory, { recursive: true, force: true });
  }
});

test("2: an invalid write limit fails startup before listening", async () => {
  const directory = await mkdtemp(join(testRoot, "settings-"));
  try {
    for (const [name, value] of [
      ["JVC_WRITE_LIMIT_MINUTE", "abc"],
      ["JVC_WRITE_LIMIT_MINUTE", "0"],
      ["JVC_WRITE_LIMIT_MINUTE", "-3"],
      ["JVC_WRITE_LIMIT_MINUTE", "1.5"],
      ["JVC_WRITE_LIMIT_DAY", "100001"],
      ["JVC_WRITE_LIMIT_DAY", ""],
    ] as const) {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "apps/server/src/main.ts"],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            HOST: "127.0.0.1",
            PORT: "0",
            JVC_DATA_DIR: join(directory, "data"),
            JVC_ASSETS_DIR: directory,
            [name]: value,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const code = await new Promise<number | null>((resolve) =>
        child.on("exit", resolve),
      );
      assert.notEqual(code, 0, `${name}=${value} accepted`);
      assert.match(stderr, new RegExp(name));
      assert.match(stderr, /positive integer up to 100000, or off/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("2: the production defaults are 30 a minute and 500 a day", async () => {
  const directory = await mkdtemp(join(testRoot, "defaults-"));
  const data = join(directory, "data");
  const assets = join(directory, "assets");
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(assets, { recursive: true });
  await mkdir(data, { recursive: true });
  const { initializeCore, createEvent, wordId } =
    await import("../../../packages/core/src/index.ts");
  await initializeCore(
    await readFile(
      new URL(
        "../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
  const word = { language: "jbo" as const, spelling: "klama" };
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
        JVC_WRITE_LIMIT_MINUTE: undefined,
        JVC_WRITE_LIMIT_DAY: undefined,
        JVC_STORAGE_QUOTA_BYTES: undefined,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += String(chunk);
  });
  const deadline = Date.now() + 120_000;
  while (!out.includes('"ready"') && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(out.includes('"ready"'), out);
  const port = Number(
    JSON.parse(out.split("\n").find((line) => line.includes('"listening"'))!)
      .address.port,
  );
  const send = (n: number) => {
    const record = createEvent(
      new Uint8Array(32).fill(7),
      [],
      String(n).padStart(32, "0"),
      {
        kind: "definition.publish",
        word: wordId(word),
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word,
        language: "en",
        text: [[`definition ${n}`]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: "go", sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "gismu", selmaho: [] },
        labels: [],
        sources: [],
        license: { expression: "CC0-1.0", url: null, attribution: "defaults" },
        legacy: null,
      },
    );
    return new Promise<number>((resolve, reject) => {
      const body = JSON.stringify(record);
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/v1/events",
          method: "POST",
          headers: {
            host: `127.0.0.1:${port}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.write(body);
      req.end();
    });
  };
  try {
    let accepted = 0;
    let limited = 0;
    for (let n = 1; n <= 31; n++) {
      const status = await send(n);
      if (status === 201) accepted++;
      else if (status === 429) limited++;
      else assert.fail(`unexpected status ${status}`);
    }
    assert.equal(accepted, 30, "the default minute allowance");
    assert.equal(limited, 1);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.on("exit", resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
