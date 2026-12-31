import assert from "node:assert/strict";
import { before, test } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createEvent,
  initializeCore,
  wordId,
} from "../../../packages/core/src/index.ts";
import { lockDataDirectory } from "../../../packages/importer/src/load-lock.ts";
import { DictionaryService } from "../../../packages/service/src/service.ts";
import { createLifecycleServer } from "../src/lifecycle.ts";
import type { ObjectStore } from "../../../packages/service/src/storage.ts";
import { FileObjectStore, SqliteCoordinator } from "../src/storage.ts";

const root = resolve(import.meta.dirname, "../../..");
const testRoot = resolve(
  process.env.JVC_TEST_ROOT ?? join(tmpdir(), "jvc-startup-lock"),
);

before(async () => {
  await mkdir(testRoot, { recursive: true });
  await initializeCore(
    await readFile(join(root, "packages/core/generated/jvc_runtime_bg.wasm")),
  );
});

interface HttpResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function sendHttp(
  port: number,
  options: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<HttpResult> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path ?? "/",
        headers: options.headers ?? {},
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function sendUnendedPost(
  port: number,
  path: string,
  firstChunk: string,
): Promise<{ result: HttpResult; closeClient: () => void }> {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        headers: {
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolvePromise({
            result: {
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString("utf8"),
            },
            closeClient: () => req.destroy(),
          }),
        );
      },
    );
    req.on("error", reject);
    req.write(firstChunk);
  });
}

async function createAssetsFixture(baseDir: string): Promise<string> {
  const assetsDir = join(baseDir, "web-dist");
  await mkdir(assetsDir, { recursive: true });
  await writeFile(
    join(assetsDir, "index.html"),
    "<!doctype html><html><body>Starting test shell</body></html>\n",
  );
  return assetsDir;
}

function spawnLockHolderChild(
  directory: string,
  role: string,
): Promise<{ child: ChildProcess; pid: number }> {
  const script = `
    import { lockDataDirectory } from "./packages/importer/src/load-lock.ts";
    await lockDataDirectory(${JSON.stringify(directory)}, ${JSON.stringify(role)});
    process.stdout.write("LOCKED\\n");
    setInterval(() => {}, 60000);
  `;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  return new Promise((resolveHolder, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Lock holder timed out: ${out}\n${err}`));
    }, 15000);
    child.stderr!.on("data", (chunk) => {
      err += String(chunk);
    });
    child.stdout!.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("LOCKED\n")) {
        clearTimeout(timer);
        resolveHolder({ child, pid: child.pid! });
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Lock holder exited (${code}/${signal}): ${err}`));
    });
  });
}

function spawnServerProcess(
  dataDir: string,
  assetsDir: string,
  extraEnv: Record<string, string | undefined> = {},
  preload: string[] = [],
) {
  const args = [
    ...["tsx", ...preload].flatMap((module) => ["--import", module]),
    join(root, "apps/server/src/main.ts"),
  ];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    JVC_DATA_DIR: dataDir,
    JVC_ASSETS_DIR: assetsDir,
  };
  for (const key of [
    "JVC_PUBLIC_ORIGIN",
    "JVC_ALLOW_EMPTY",
    "JVC_ALLOWED_HOSTS",
    "JVC_CORS_ORIGINS",
    "JVC_VIEW",
    "JVC_SEMANTIC_PROFILE",
    "JVC_SEMANTIC_ROUTE",
    "JVC_AI_ENABLED",
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const child = spawn(process.execPath, args, {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr!.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const waitForJsonEvent = (eventName: string, timeoutMs = 20000) =>
    new Promise<any>((resolveEvent, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `Timed out waiting for ${eventName}: stdout=${stdout} stderr=${stderr}`,
            ),
          ),
        timeoutMs,
      );
      const check = () => {
        for (const line of stdout.split("\n").concat(stderr.split("\n"))) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.event === eventName) {
              clearTimeout(timer);
              child.stdout!.off("data", check);
              child.stderr!.off("data", check);
              resolveEvent(parsed);
              return;
            }
          } catch {}
        }
      };
      child.stdout!.on("data", check);
      child.stderr!.on("data", check);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        check();
        reject(
          new Error(
            `Process exited (${code}/${signal}) before ${eventName}: stdout=${stdout} stderr=${stderr}`,
          ),
        );
      });
      check();
    });

  const killAndWait = async (signal: NodeJS.Signals = "SIGTERM") => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return { code: child.exitCode, signal: child.signalCode, elapsedMs: 0 };
    }
    const t0 = performance.now();
    const exited = once(child, "exit") as Promise<
      [number | null, NodeJS.Signals | null]
    >;
    child.kill(signal);
    const [code, exitSignal] = await exited;
    return { code, signal: exitSignal, elapsedMs: performance.now() - t0 };
  };

  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    waitForJsonEvent,
    killAndWait,
  };
}

async function waitUntilReadyHttp(port: number, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await sendHttp(port, { path: "/api/health/ready" });
      if (res.status === 200) return;
    } catch {}
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`Port ${port} did not answer 200 on /api/health/ready.`);
}

test("a public start requires a record or explicit permission for an empty dictionary", async (t) => {
  const work = await mkdtemp(join(testRoot, "public-start-"));
  const assets = await createAssetsFixture(work);
  const data = join(work, "data");
  const start = (allow?: string) => {
    const proc = spawnServerProcess(data, assets, {
      JVC_PUBLIC_ORIGIN: "https://dict.example",
      JVC_ALLOW_EMPTY: allow,
    });
    t.after(async () => { await proc.killAndWait("SIGTERM"); });
    return proc;
  };
  t.after(() => rm(work, { recursive: true, force: true }));
  const refuse = async (allow?: string) => {
    const proc = start(allow);
    await assert.rejects(proc.waitForJsonEvent("listening"), /exited \(1/);
    assert.ok(proc.stderr().includes(data));
    assert.match(proc.stderr(), /JVC_DATA_DIR.*JVC_ALLOW_EMPTY=enabled/);
  };
  await refuse();
  assert.equal(existsSync(data), false);
  await mkdir(data);
  await refuse();
  assert.deepEqual(await readdir(data), []);
  // A crash can leave the file before SQLite has created the tables.
  await writeFile(join(data, "coordinator.sqlite"), "");
  await refuse("false");
  const fresh = start("enabled");
  await fresh.waitForJsonEvent("ready");
  await fresh.killAndWait("SIGKILL");
  await refuse();
  const retry = start("enabled");
  await retry.waitForJsonEvent("ready");
  await retry.killAndWait("SIGTERM");
});

test("4.6.1 SIGKILL of a child lock holder releases the lock immediately with no manual step", async () => {
  const work = await mkdtemp(join(testRoot, "lock-sigkill-"));
  const dataDir = join(work, "data");
  let holder: ChildProcess | undefined;
  try {
    const started = await spawnLockHolderChild(dataDir, "child-holder");
    holder = started.child;
    const exited = once(holder, "exit");
    holder.kill("SIGKILL");
    await exited;
    holder = undefined;

    const release = await lockDataDirectory(dataDir, "parent-after-sigkill");
    await release();
  } finally {
    if (holder && holder.exitCode === null && holder.signalCode === null) {
      holder.kill("SIGKILL");
      await once(holder, "exit").catch(() => {});
    }
    await rm(work, { recursive: true, force: true });
  }
});

test("4.6.2 SIGTERM during startup exits 0 within 2s and both SIGTERM and SIGKILL allow immediate restart", async () => {
  const work = await mkdtemp(join(testRoot, "srv-signals-"));
  const dataDir = join(work, "data");
  const assetsDir = await createAssetsFixture(work);
  const running: ReturnType<typeof spawnServerProcess>[] = [];
  const track = (proc: ReturnType<typeof spawnServerProcess>) => {
    running.push(proc);
    return proc;
  };
  try {
    // Part A: main-compatible startup SIGTERM proof (as soon as lock is taken, before ready).
    const early = track(spawnServerProcess(dataDir, assetsDir));
    const lockWaitStart = Date.now();
    while (
      !existsSync(join(dataDir, ".node-data-lock")) &&
      !existsSync(join(dataDir, ".node-data-lock.sqlite")) &&
      Date.now() - lockWaitStart < 30000
    ) {
      await new Promise((done) => setTimeout(done, 2));
    }
    assert.ok(
      existsSync(join(dataDir, ".node-data-lock")) ||
        existsSync(join(dataDir, ".node-data-lock.sqlite")),
      "The child did not create the data lock.",
    );
    const earlyStop = await early.killAndWait("SIGTERM");

    const afterEarly = track(spawnServerProcess(dataDir, assetsDir));
    const afterEarlyListening = await afterEarly.waitForJsonEvent("listening");
    await waitUntilReadyHttp(afterEarlyListening.address.port);
    await afterEarly.killAndWait("SIGTERM");

    assert.equal(
      earlyStop.code,
      0,
      `Expected exit code 0 on startup SIGTERM, got code=${earlyStop.code} signal=${earlyStop.signal} stderr=${early.stderr()}`,
    );
    // The two seconds start when the signal is sent, after the lock exists.
    assert.ok(
      earlyStop.elapsedMs <= 2000,
      `Expected startup SIGTERM exit <= 2000ms, took ${earlyStop.elapsedMs}ms`,
    );

    // Part B: send SIGTERM as soon as listening appears, exit 0 <= 2s, then restart to ready.
    const first = track(spawnServerProcess(dataDir, assetsDir));
    await first.waitForJsonEvent("listening");
    const termStop = await first.killAndWait("SIGTERM");
    assert.equal(termStop.code, 0);
    assert.ok(
      termStop.elapsedMs <= 2000,
      `Expected SIGTERM after listening <= 2000ms, took ${termStop.elapsedMs}ms`,
    );

    const second = track(
      spawnServerProcess(dataDir, assetsDir, {
        JVC_PUBLIC_ORIGIN: "https://dict.example",
        JVC_ALLOW_EMPTY: "enabled",
        JVC_ALLOWED_HOSTS: "10.0.2.2",
      }),
    );
    const secondListening = await second.waitForJsonEvent("listening");
    await waitUntilReadyHttp(secondListening.address.port);
    const readyEvent = await second.waitForJsonEvent("ready");
    assert.equal(typeof readyEvent.startup_ms, "number");
    const lines = second
      .stdout()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map((line) => line.event),
      ["listening", "policy_absent", "ready"],
    );
    assert.deepEqual(lines[0].hosts, [
      "localhost",
      "127.0.0.1",
      "[::1]",
      "dict.example",
      "10.0.2.2",
    ]);
    await second.killAndWait("SIGTERM");

    // Part C: send SIGKILL as soon as listening appears, then restart to ready.
    const third = track(spawnServerProcess(dataDir, assetsDir));
    await third.waitForJsonEvent("listening");
    await third.killAndWait("SIGKILL");

    const fourth = track(spawnServerProcess(dataDir, assetsDir));
    const fourthListening = await fourth.waitForJsonEvent("listening");
    await waitUntilReadyHttp(fourthListening.address.port);
    await fourth.killAndWait("SIGTERM");
  } finally {
    for (const proc of running) {
      if (proc.child.exitCode === null && proc.child.signalCode === null) {
        proc.child.kill("SIGKILL");
        await once(proc.child, "exit").catch(() => {});
      }
    }
    await rm(work, { recursive: true, force: true });
  }
});

test("4.6.3 injected unresolved service promise serves live, 503 starting without reading body, static files, and transitions to ready", async () => {
  const work = await mkdtemp(join(testRoot, "lifecycle-starting-"));
  const assetsDir = await createAssetsFixture(work);
  const coordinator = new SqliteCoordinator(":memory:");
  let closeServer: (() => Promise<void>) | undefined;
  try {
    const lifecycleMod: any = await import("../src/lifecycle.ts");
    assert.equal(typeof lifecycleMod.createLifecycleServer, "function");

    let resolveService!: (svc: DictionaryService) => void;
    const servicePromise = new Promise<DictionaryService>((res) => {
      resolveService = res;
    });
    const logs: any[] = [];
    const errorLogs: any[] = [];
    const lifecycle = lifecycleMod.createLifecycleServer({
      assetsDir,
      acceptedHosts: ["127.0.0.1"],
      clientIpHeader: "x-real-ip",
      trustedProxies: [],
      publicOrigin: "https://dict.example",
      corsOrigins: ["https://reader.example"],
      servicePromise,
      log: (line: string) => logs.push(JSON.parse(line)),
      logError: (line: string) => errorLogs.push(JSON.parse(line)),
    });
    closeServer = () => lifecycle.stopAccepting();
    const port = await lifecycle.listen(0, "127.0.0.1", work);
    assert.equal(lifecycle.state(), "starting");
    assert.equal(logs[0]?.event, "listening");

    const liveRes = await sendHttp(port, { path: "/api/health/live" });
    assert.equal(liveRes.status, 200);
    assert.deepEqual(JSON.parse(liveRes.body), { status: "live" });

    const expectedStartingBody = {
      code: "starting",
      message: "The server is starting. Try again soon.",
      event: null,
      field: null,
    };

    const readyRes = await sendHttp(port, { path: "/api/health/ready" });
    assert.equal(readyRes.status, 503);
    assert.equal(readyRes.headers["retry-after"], "5");
    assert.equal(readyRes.headers["cache-control"], "no-store");
    assert.deepEqual(JSON.parse(readyRes.body), expectedStartingBody);

    const manifestRes = await sendHttp(port, {
      path: "/api/v1/manifest",
      headers: { origin: "https://reader.example" },
    });
    assert.equal(manifestRes.status, 503);
    assert.equal(manifestRes.headers["retry-after"], "5");
    assert.equal(manifestRes.headers["cache-control"], "no-store");
    assert.equal(
      manifestRes.headers["access-control-allow-origin"],
      "https://reader.example",
    );
    assert.equal(manifestRes.headers.vary, "Origin");
    assert.deepEqual(JSON.parse(manifestRes.body), expectedStartingBody);

    const history = await sendHttp(port, {
      path: `/api/v1/identities/ed25519:${"0".repeat(64)}/activity?accepted=1&envelopes=1&snapshot=sha256:${"0".repeat(64)}`,
    });
    assert.equal(history.status, 503);
    assert.equal(history.headers["retry-after"], "5");
    assert.deepEqual(JSON.parse(history.body), expectedStartingBody);

    // Unended streaming POST proves the server does not read or wait for the request body.
    const unended = await sendUnendedPost(
      port,
      "/api/v1/events",
      '{"envelope":',
    );
    try {
      assert.equal(unended.result.status, 503);
      assert.equal(unended.result.headers["retry-after"], "5");
      assert.equal(unended.result.headers["cache-control"], "no-store");
      assert.deepEqual(JSON.parse(unended.result.body), expectedStartingBody);
    } finally {
      unended.closeClient();
    }

    const staticRes = await sendHttp(port, { path: "/" });
    assert.equal(staticRes.status, 200);
    assert.match(staticRes.body, /Starting test shell/);

    // Resolve service promise and verify ready transition.
    const memoryObjects = new Map<string, Uint8Array>();
    const objectStore: ObjectStore = {
      get: async (h) => memoryObjects.get(h) ?? null,
      put: async (h, b) => {
        memoryObjects.set(h, b);
      },
    };
    const service = new DictionaryService(objectStore, coordinator, {
      serverId: "lifecycle-test",
      policyUrl: "https://example.invalid/policy",
      publicOrigin: "https://dict.example",
      corsOrigins: ["https://reader.example"],
    });
    await service.initialize();
    resolveService(service);
    const outcome = await lifecycle.settled;
    assert.equal(outcome.status, "ready");
    assert.equal(lifecycle.state(), "ready");
    assert.equal(
      logs.some(
        (entry) =>
          entry.event === "ready" && typeof entry.startup_ms === "number",
      ),
      true,
    );

    const readyAfter = await sendHttp(port, { path: "/api/health/ready" });
    assert.equal(readyAfter.status, 200);
    assert.deepEqual(JSON.parse(readyAfter.body), { status: "ready" });

    const manifestAfter = await sendHttp(port, { path: "/api/v1/manifest" });
    assert.equal(manifestAfter.status, 200);

    const signed = createEvent(
      new Uint8Array(32).fill(71),
      [],
      "c".repeat(32),
      { kind: "identity.merge" },
      null,
    );
    const postAfter = await sendHttp(port, {
      method: "POST",
      path: "/api/v1/events",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signed),
    });
    assert.equal(postAfter.status, 201);
    assert.equal(errorLogs.length, 0);
  } finally {
    await closeServer?.().catch(() => {});
    coordinator.close();
    await rm(work, { recursive: true, force: true });
  }
});

test("a start refuses the same requests as the ready server, with the same answer and headers", async () => {
  const work = await mkdtemp(join(testRoot, "lifecycle-refusals-"));
  const assetsDir = await createAssetsFixture(work);
  await mkdir(join(assetsDir, "assets"));
  await writeFile(join(assetsDir, "assets", "app-1.js"), "export {};\n");
  const coordinator = new SqliteCoordinator(":memory:");
  let resolveService!: (service: DictionaryService) => void;
  const settings = {
    publicOrigin: "https://dict.example",
    corsOrigins: ["https://reader.example"],
  };
  const lifecycle = createLifecycleServer({
    ...settings,
    assetsDir,
    acceptedHosts: ["127.0.0.1", "dict.example"],
    clientIpHeader: "x-real-ip",
    trustedProxies: [],
    servicePromise: new Promise<DictionaryService>((res) => {
      resolveService = res;
    }),
    log: () => {},
  });
  try {
    const port = await lifecycle.listen(0, "127.0.0.1", work);
    const host = "dict.example";
    const json = { "content-type": "application/json" };
    // The third value is the status in both states.
    const same: [string, Parameters<typeof sendHttp>[1], number][] = [
      ["bad host", { path: "/api/v1/manifest", headers: { host: "a b" } }, 400],
      [
        "bad host, live",
        { path: "/api/health/live", headers: { host: "a b" } },
        400,
      ],
      ["bad host, page", { path: "/", headers: { host: "a b" } }, 400],
      [
        "other host",
        { path: "/api/v1/manifest", headers: { host: "evil.example" } },
        421,
      ],
      [
        "other host, page",
        { path: "/", headers: { host: "evil.example" } },
        421,
      ],
      [
        "other host, write",
        {
          method: "POST",
          path: "/api/v1/events",
          headers: { host: "evil.example", ...json },
          body: "{}",
        },
        421,
      ],
      ["bad encoding", { path: "/api/v1/words/%", headers: { host } }, 400],
      ["bad encoding, page", { path: "/%", headers: { host } }, 400],
      [
        "absolute target",
        { path: "http://dict.example/api/v1/manifest", headers: { host } },
        400,
      ],
      [
        "asterisk target",
        { method: "OPTIONS", path: "*", headers: { host } },
        400,
      ],
      [
        "trace",
        { method: "TRACE", path: "/api/v1/manifest", headers: { host } },
        405,
      ],
      [
        "write to a page",
        { method: "POST", path: "/", headers: { host }, body: "x" },
        405,
      ],
      ["page", { path: "/", headers: { host } }, 200],
      ["page, HEAD", { method: "HEAD", path: "/", headers: { host } }, 200],
      ["asset", { path: "/assets/app-1.js", headers: { host } }, 200],
      ["missing asset", { path: "/assets/app-2.js", headers: { host } }, 404],
      [
        "live",
        { path: "/api/health/live", headers: { host: "10.1.2.3" } },
        200,
      ],
      [
        "live, listed origin",
        {
          path: "/api/health/live",
          headers: { host, origin: "https://reader.example" },
        },
        200,
      ],
      [
        "live, other origin",
        {
          path: "/api/health/live",
          headers: { host, origin: "https://evil.example" },
        },
        403,
      ],
    ];
    const ask = async () => {
      const answers = new Map<string, HttpResult>();
      for (const [name, request, status] of same) {
        const answer = await sendHttp(port, request);
        assert.equal(answer.status, status, `${name} (${lifecycle.state()})`);
        assert.equal(answer.headers["x-content-type-options"], "nosniff", name);
        delete answer.headers.date;
        // The service sends a stream. The start knows the length.
        delete answer.headers["content-length"];
        delete answer.headers["transfer-encoding"];
        answers.set(name, answer);
      }
      return answers;
    };
    const starting = await ask();
    const refused = await sendHttp(port, {
      path: "/api/v1/manifest",
      headers: { host, origin: "https://reader.example" },
    });
    assert.equal(refused.status, 503);
    assert.equal(JSON.parse(refused.body).code, "starting");
    assert.equal(refused.headers["x-content-type-options"], "nosniff");

    const service = new DictionaryService(
      new FileObjectStore(join(work, "objects")),
      coordinator,
      {
        ...settings,
        serverId: "refusals",
        policyUrl: "https://example.invalid/",
      },
    );
    await service.initialize();
    resolveService(service);
    await lifecycle.settled;
    const ready = await ask();
    for (const [name, answer] of starting)
      assert.deepEqual(answer, ready.get(name), name);
    const accepted = await sendHttp(port, {
      path: "/api/v1/manifest",
      headers: { host, origin: "https://reader.example" },
    });
    assert.equal(accepted.status, 200);
    for (const name of [
      "access-control-allow-origin",
      "access-control-expose-headers",
      "vary",
      "x-content-type-options",
    ])
      assert.equal(refused.headers[name], accepted.headers[name], name);
  } finally {
    await lifecycle.stopAccepting();
    coordinator.close();
    await rm(work, { recursive: true, force: true });
  }
});

test("a stop signal in a recorded step of a start ends the process before the next recorded step", async (t) => {
  const work = await mkdtemp(join(testRoot, "stop-steps-"));
  const assetsDir = await createAssetsFixture(work);
  const source = join(work, "source");
  const running: ReturnType<typeof spawnServerProcess>[] = [];
  const start = (
    dataDir: string,
    environment: Record<string, string> = {},
    preload: string[] = [],
  ) => {
    const server = spawnServerProcess(dataDir, assetsDir, environment, preload);
    running.push(server);
    return server;
  };
  const preload = [
    new URL("./fixtures/startup-steps-preload.ts", import.meta.url).href,
  ];
  let runs = 0;
  /** Starts a copy of the directory and returns the steps of the start. */
  const stepsOf = async (directory: string, stopStep?: number) => {
    const copy = join(work, `run-${runs++}`);
    await cp(directory, copy, { recursive: true });
    const log = `${copy}.log`;
    await writeFile(log, "");
    const server = start(
      copy,
      {
        JVC_SEMANTIC_INDEXING: "enabled",
        JVC_TEST_STEP_LOG: log,
        JVC_TEST_STOP_STEP: String(stopStep ?? 0),
      },
      preload,
    );
    let code: number | null = null;
    let steps: string[];
    if (stopStep === undefined) {
      await server.waitForJsonEvent("ready");
      steps = (await readFile(log, "utf8")).trim().split("\n");
      await server.killAndWait("SIGKILL");
    } else {
      await once(server.child, "close");
      code = server.child.exitCode;
      steps = (await readFile(log, "utf8")).trim().split("\n");
    }
    return { steps, code, ready: server.stdout().includes('"ready"') };
  };
  try {
    const first = start(source);
    const { address } = await first.waitForJsonEvent("listening");
    await first.waitForJsonEvent("ready");
    const word = { language: "jbo" as const, spelling: "jbovlacku" };
    const event = createEvent(
      new Uint8Array(32).fill(72),
      [],
      "e".repeat(32),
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
        text: [["x1 is a dictionary of Lojban."]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: "dictionary", sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "lujvo", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
    const accepted = await sendHttp(address.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    assert.equal(accepted.status, 201, accepted.body);
    // An orderly stop saves the evaluation for the next start.
    assert.equal((await first.killAndWait("SIGTERM")).code, 0, first.stderr());
    const published = start(source, { JVC_PUBLIC_ORIGIN: "https://dict.example" });
    await published.waitForJsonEvent("ready");
    await published.killAndWait("SIGTERM");
    const cache = join(source, "evaluation-cache");
    assert.equal((await readdir(cache)).length, 1);

    // The operator page names everything that the server left behind.
    const page = await readFile(join(root, "docs/operator.md"), "utf8");
    for (const name of await readdir(source))
      assert.ok(
        page.includes(`| \`${name.replace(/-(wal|shm|journal)$/, "")}`) ||
          page.includes(`| \`${name}/\``),
        `docs/operator.md does not name ${name}.`,
      );

    const cold = join(work, "cold");
    await cp(source, cold, { recursive: true });
    await rm(join(cold, "evaluation-cache"), { recursive: true });
    await rm(join(cold, "package-parts"), { recursive: true });
    // An offline load into a new directory leaves accepted events and nothing
    // else. The start publishes them before the first request.
    const loaded = join(work, "loaded");
    await cp(source, loaded, { recursive: true });
    await rm(join(loaded, "evaluation-cache"), { recursive: true });
    const db = new DatabaseSync(join(loaded, "coordinator.sqlite"));
    db.exec(
      "UPDATE metadata SET state=json_set(state,'$.snapshot',NULL,'$.materialized_snapshot',NULL,'$.materialized_position',0); DELETE FROM evaluation_checkpoint_pin; DELETE FROM checkpoint_snapshot; DELETE FROM cached_snapshots",
    );
    db.close();
    // The build for one record with a body has seven parts. A deleted turn
    // makes the recorded list shorter.
    for (const [directory, last, parts] of [
      [source, "startSemanticIndexing", 7],
      [cold, "queueMaterialization", 0],
      [loaded, "queueMaterialization", 7],
    ] as const) {
      const all = (await stepsOf(directory)).steps;
      t.diagnostic(all.join(", "));
      assert.ok(
        all.filter((step) => step.endsWith(" buildKeptState")).length >= parts,
        all.join(", "),
      );
      const end = all.findIndex((step) => step.endsWith(` ${last}`));
      assert.notEqual(end, -1, all.join(", "));
      const results = await Promise.all(
        all.slice(0, end).map((_, index) => stepsOf(directory, index + 1)),
      );
      for (const [index, { steps, code, ready }] of results.entries()) {
        assert.deepEqual(steps, all.slice(0, index + 1));
        assert.equal(code, 0);
        assert.equal(ready, false);
      }
      // The last step only starts background work. The start does not finish.
      const { code, ready } = await stepsOf(directory, end + 1);
      assert.equal(code, 0);
      assert.equal(ready, false);
    }
  } finally {
    for (const server of running) await server.killAndWait("SIGKILL");
    await rm(work, { recursive: true, force: true });
  }
});

test("4.6.4 injected rejected service promise logs startup_failed, closes listener, and sets exit status 1", async () => {
  const work = await mkdtemp(join(testRoot, "lifecycle-failed-"));
  const assetsDir = await createAssetsFixture(work);
  try {
    const lifecycleMod: any = await import("../src/lifecycle.ts");
    let rejectService!: (err: Error) => void;
    const servicePromise = new Promise<DictionaryService>((_res, rej) => {
      rejectService = rej;
    });
    const errorLogs: any[] = [];
    let recordedExitCode: number | undefined;
    const lifecycle = lifecycleMod.createLifecycleServer({
      assetsDir,
      acceptedHosts: ["127.0.0.1"],
      clientIpHeader: "x-real-ip",
      trustedProxies: [],
      corsOrigins: [],
      servicePromise,
      log: () => {},
      logError: (line: string) => errorLogs.push(JSON.parse(line)),
      onStartupFailed: () => {
        recordedExitCode = 1;
      },
    });
    const port = await lifecycle.listen(0, "127.0.0.1", work);
    assert.equal(lifecycle.server.listening, true);

    rejectService(new Error("Simulated storage failure."));
    const outcome = await lifecycle.settled;
    assert.equal(outcome.status, "failed");
    assert.equal(recordedExitCode, 1);
    assert.equal(lifecycle.server.listening, false);
    assert.equal(errorLogs.length, 1);
    assert.deepEqual(errorLogs[0], {
      event: "startup_failed",
      message: "Simulated storage failure.",
    });
    await assert.rejects(() => sendHttp(port, { path: "/api/health/live" }));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("4.6.5 lockDataDirectory enforces mutual exclusion across in-process connections and real processes, names owner, ignores legacy .node-data-lock, and releases idempotently", async () => {
  const work = await mkdtemp(join(testRoot, "lock-matrix-"));
  const dataDir = join(work, "data");
  await mkdir(join(dataDir, ".node-data-lock"), { recursive: true });
  await writeFile(
    join(dataDir, ".node-data-lock", "owner.json"),
    '{"legacy":true}',
  );
  try {
    const release = await lockDataDirectory(dataDir, "node-server");
    try {
      // Legacy .node-data-lock directory is ignored and left untouched.
      assert.equal(
        (await stat(join(dataDir, ".node-data-lock"))).isDirectory(),
        true,
      );

      // Second connection in the same process rejects with role and PID.
      await assert.rejects(
        () => lockDataDirectory(dataDir, "second-in-process"),
        new RegExp(
          `The data directory is in use by node-server \\(process ${process.pid}\\)\\. Stop that process first\\.`,
        ),
      );

      // Child process calling lockDataDirectory directly rejects with role and PID.
      await assert.rejects(
        () => spawnLockHolderChild(dataDir, "child-contender"),
        new RegExp(
          `The data directory is in use by node-server \\(process ${process.pid}\\)\\. Stop that process first\\.`,
        ),
      );

      // Real loader CLI process rejects with the lock message.
      const proposalDir = join(work, "empty-proposal");
      await mkdir(proposalDir, { recursive: true });
      const loaderProc = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          join(root, "packages/importer/src/load-cli.ts"),
          "--proposal",
          proposalDir,
          "--data",
          dataDir,
        ],
        { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
      );
      let loaderErr = "";
      loaderProc.stderr!.on("data", (c) => {
        loaderErr += String(c);
      });
      const [loaderCode] = (await once(loaderProc, "exit")) as [number | null];
      assert.notEqual(loaderCode, 0);
      assert.match(
        loaderErr,
        new RegExp(
          `The data directory is in use by node-server \\(process ${process.pid}\\)\\. Stop that process first\\.`,
        ),
      );

      // Real semantic operator CLI process rejects with the lock message.
      const initCoord = new SqliteCoordinator(
        join(dataDir, "coordinator.sqlite"),
      );
      initCoord.close();
      await writeFile(join(dataDir, "semantic-vectors.sqlite"), "");
      const semKey = join(work, "sem-key.txt");
      await writeFile(semKey, "disposable-key", { mode: 0o600 });
      const semProc = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          join(root, "apps/server/src/semantic-cli.ts"),
          "--data",
          dataDir,
          "--command",
          "clear-cooldown",
          "--job",
          "gen-1",
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            JVC_DATA_DIR: dataDir,
            JVC_AI_ENABLED: "enabled",
            JVC_AI_KEY_FILE: semKey,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let semOut = "";
      semProc.stdout!.on("data", (c) => {
        semOut += String(c);
      });
      semProc.stderr!.on("data", (c) => {
        semOut += String(c);
      });
      const [semCode] = (await once(semProc, "exit")) as [number | null];
      assert.notEqual(semCode, 0);
      assert.match(
        semOut,
        new RegExp(
          `The data directory is in use by node-server \\(process ${process.pid}\\)\\. Stop that process first\\.`,
        ),
      );

      // When .node-data-lock.owner is absent, refusal omits role and PID cleanly.
      await unlink(join(dataDir, ".node-data-lock.owner"));
      await assert.rejects(
        () => lockDataDirectory(dataDir, "contender-no-owner"),
        /The data directory is in use\. Stop that process first\./,
      );
    } finally {
      await release();
    }
    // Release twice does not throw.
    await release();

    // After release, next call succeeds.
    const releaseNext = await lockDataDirectory(dataDir, "next-holder");
    await releaseNext();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("4.6.6 a copy of a data directory whose original is locked starts, also with the lock directory of an older server", async () => {
  const work = await mkdtemp(join(testRoot, "lock-copy-"));
  const originalDir = join(work, "original");
  const copiedDir = join(work, "copied");
  const assetsDir = await createAssetsFixture(work);
  let releaseOriginal: (() => Promise<void>) | undefined;
  let copiedServer: ReturnType<typeof spawnServerProcess> | undefined;
  try {
    releaseOriginal = await lockDataDirectory(originalDir, "live-original");
    await cp(originalDir, copiedDir, { recursive: true });
    const olderLock = join(copiedDir, ".node-data-lock");
    await mkdir(olderLock);
    await writeFile(
      join(olderLock, "owner.json"),
      JSON.stringify({ token: "older", pid: process.pid, role: "node-server" }),
    );

    copiedServer = spawnServerProcess(copiedDir, assetsDir);
    const listening = await copiedServer.waitForJsonEvent("listening");
    await waitUntilReadyHttp(listening.address.port);
    await copiedServer.waitForJsonEvent("ready");
    assert.deepEqual(await readdir(olderLock), ["owner.json"]);
  } finally {
    if (copiedServer) await copiedServer.killAndWait("SIGTERM");
    await releaseOriginal?.();
    await rm(work, { recursive: true, force: true });
  }
});

test("4.5 contributor DeliveryEngine keeps record in outbox on 503 starting and schedules retry using Retry-After", async () => {
  const work = await mkdtemp(join(testRoot, "delivery-503-"));
  const assetsDir = await createAssetsFixture(work);
  const coordinator = new SqliteCoordinator(":memory:");
  let closeServer: (() => Promise<void>) | undefined;
  try {
    (globalThis as any).window ??= {
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as any).document ??= {
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    };
    (globalThis as any).location ??= {
      origin: "http://127.0.0.1",
      host: "127.0.0.1",
    };
    const { DeliveryEngine, backoff } =
      await import("../../../apps/web/src/data/delivery.ts");
    const { outboxItem } =
      await import("../../../apps/web/src/data/lifecycle.ts");
    const lifecycleMod: any = await import("../src/lifecycle.ts");

    assert.equal(backoff(1, 5000), 15000);
    assert.equal(backoff(1, 60000), 60000);

    let resolveService!: (svc: DictionaryService) => void;
    const servicePromise = new Promise<DictionaryService>((res) => {
      resolveService = res;
    });
    const lifecycle = lifecycleMod.createLifecycleServer({
      assetsDir,
      acceptedHosts: ["127.0.0.1"],
      clientIpHeader: "x-real-ip",
      trustedProxies: [],
      corsOrigins: [],
      servicePromise,
      log: () => {},
      logError: () => {},
    });
    closeServer = () => lifecycle.stopAccepting();
    const port = await lifecycle.listen(0, "127.0.0.1", work);

    const event = createEvent(
      new Uint8Array(32).fill(88),
      [],
      "d".repeat(32),
      { kind: "identity.merge" },
      null,
    );
    const item = outboxItem(event, "grp-1", 0, {
      self: {
        origin: `http://127.0.0.1:${port}`,
        base: "/api/v1",
        label: "this server",
      },
    });
    const outbox = new Map<string, any>([[item.id, structuredClone(item)]]);
    const prefs = new Map<string, any>();
    const store: any = {
      async get(table: string, key: string) {
        const map = table === "outbox" ? outbox : prefs;
        const val = map.get(key);
        return val ? structuredClone(val) : undefined;
      },
      async put(table: string, key: string, val: any) {
        const map = table === "outbox" ? outbox : prefs;
        map.set(key, structuredClone(val));
      },
      async list(table: string) {
        const map = table === "outbox" ? outbox : prefs;
        return [...map.values()].map((v) => structuredClone(v));
      },
      async mergeOutbox(id: string, fn: (cur: any) => any) {
        const cur = outbox.get(id);
        if (!cur) return undefined;
        const next = fn(structuredClone(cur));
        outbox.set(id, structuredClone(next));
        return structuredClone(next);
      },
    };

    const engine = new DeliveryEngine(store);
    await engine.tryNow(item.id);
    const afterStarting = outbox.get(item.id);
    assert.equal(afterStarting.peers.self.state, "unknown");
    assert.equal(afterStarting.peers.self.failure, "server");
    assert.match(
      String(afterStarting.peers.self.error),
      /The server is starting\. Try again soon\. \(starting\)/,
    );
    assert.ok(
      afterStarting.peers.self.nextAttempt! -
        afterStarting.peers.self.lastAttempt! >=
        5000,
    );

    // Resolve service to ready and deliver from outbox.
    const memoryObjects = new Map<string, Uint8Array>();
    const service = new DictionaryService(
      {
        get: async (h) => memoryObjects.get(h) ?? null,
        put: async (h, b) => {
          memoryObjects.set(h, b);
        },
      },
      coordinator,
      {
        serverId: "delivery-test",
        policyUrl: "https://example.invalid/policy",
      },
    );
    await service.initialize();
    resolveService(service);
    await lifecycle.settled;

    await engine.tryNow(item.id);
    const afterReady = outbox.get(item.id);
    assert.equal(afterReady.peers.self.state, "accepted");
  } finally {
    await closeServer?.().catch(() => {});
    coordinator.close();
    await rm(work, { recursive: true, force: true });
  }
});
