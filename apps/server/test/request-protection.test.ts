import assert from "node:assert/strict";
import { before, test } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer as createNetServer } from "node:net";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingHttpHeaders,
} from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { trustedProxyAddresses } from "../src/assistance.ts";
import {
  acceptedHostNames,
  ifNoneMatchMatches,
  isHealthProbe,
  parseAllowedHosts,
  parseConfiguredOrigin,
  parseConfiguredOrigins,
  parseHostHeader,
  parseHostName,
  parseOptionalConfiguredOrigin,
  parseRequestTarget,
  pathnameHasEncodedSlash,
  requestUrlBase,
} from "../src/host.ts";
import { NodePatternScanner } from "../src/pattern-search.ts";
import { nodeClientNetwork } from "../../../packages/service/src/inference.ts";
import { SqliteCoordinator } from "../src/storage.ts";
import { DictionaryService } from "../../../packages/service/src/service.ts";
import type { ObjectStore } from "../../../packages/service/src/storage.ts";
import {
  createEvent,
  initializeCore,
} from "../../../packages/core/src/index.ts";

const root = resolve(import.meta.dirname, "../../..");
const testRoot = resolve(
  process.env.JVC_TEST_ROOT ?? join(tmpdir(), "jvc-request-protection"),
);

before(async () => {
  await mkdir(testRoot, { recursive: true });
  await initializeCore(
    await readFile(join(root, "packages/core/generated/jvc_runtime_bg.wasm")),
  );
});

let nonceCounter = 1;
function signedMerge() {
  const seed = new Uint8Array(32).fill(41);
  const hex = (nonceCounter++).toString(16).padStart(32, "0");
  return createEvent(seed, [], hex, { kind: "identity.merge" }, null);
}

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
    headers?: Record<string, string | string[]>;
    body?: string | Uint8Array;
  },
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

function sendRawTcp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () =>
      resolvePromise(Buffer.concat(chunks).toString("utf8")),
    );
    socket.on("error", reject);
  });
}

const heldProvider = { received: false, closed: false };
async function startMockProvider() {
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes("hold-ai-provider")) {
        heldProvider.received = true;
        const timer = setTimeout(() => {
          if (!res.writableEnded) res.end();
        }, 30000);
        res.once("close", () => {
          heldProvider.closed = !res.writableEnded;
          clearTimeout(timer);
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "mock-model",
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "ok",
                tool_calls: [
                  {
                    id: "call-1",
                    type: "function",
                    function: {
                      name: "submit_answer",
                      arguments: JSON.stringify({
                        word_type: "cmavo",
                        alternative: null,
                        alternative_reason: null,
                        existing: null,
                        reason: "Grammar particle.",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, cost: 0.0001 },
        }),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

interface ClosedPipes {
  stdout: string;
  stderr: string;
  childClosed: boolean;
  pipesEmpty: boolean;
}
interface RunningServer {
  port: number;
  directory: string;
  assetsDir: string;
  stdout: () => string;
  stderr: () => string;
  clearStderr: () => void;
  stop: () => Promise<ClosedPipes>;
}

async function createAssetsFixture(baseDir: string): Promise<string> {
  const assetsDir = join(baseDir, "web-dist");
  await mkdir(join(assetsDir, "assets"), { recursive: true });
  await writeFile(
    join(assetsDir, "index.html"),
    "<!doctype html><html><body>Jbovlacku test</body></html>\n",
  );
  await writeFile(
    join(assetsDir, "assets", "app-1234abcd.js"),
    "export const ready = true;\n",
  );
  return assetsDir;
}

async function spawnServer(
  extraEnv: Record<string, string | undefined> = {},
  options: { withAi?: boolean; entryPath?: string } = {},
): Promise<RunningServer> {
  const directory = await mkdtemp(join(testRoot, "srv-"));
  const assetsDir = await createAssetsFixture(directory);
  let provider: Awaited<ReturnType<typeof startMockProvider>> | undefined;
  const aiEnv: Record<string, string> = {};
  if (options.withAi) {
    provider = await startMockProvider();
    const keyFile = join(directory, "ai-key.txt");
    await writeFile(keyFile, "disposable-test-key", { mode: 0o600 });
    aiEnv.JVC_AI_ENABLED = "enabled";
    aiEnv.JVC_AI_BASE_URL = provider.url;
    aiEnv.JVC_AI_KEY_FILE = keyFile;
    aiEnv.JVC_AI_MODEL = "mock-model";
    aiEnv.JVC_AI_PROVIDER_NAME = "Local mock";
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    JVC_DATA_DIR: join(directory, "data"),
    JVC_ASSETS_DIR: assetsDir,
    JVC_LOG_ERRORS: "enabled",
    ...aiEnv,
  };
  for (const key of [
    "JVC_PUBLIC_ORIGIN",
    "JVC_CORS_ORIGINS",
    "JVC_ALLOWED_HOSTS",
    "JVC_TRUSTED_PROXY_ADDRESSES",
    "JVC_CLIENT_IP_HEADER",
    "JVC_PROXY_DIAGNOSTIC",
    "JVC_VIEW",
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  const child: ChildProcess = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      options.entryPath ?? join(root, "apps/server/src/main.ts"),
    ],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  let err = "";
  const stdoutStream = child.stdout!;
  const stderrStream = child.stderr!;
  stdoutStream.on("data", (chunk) => {
    out += String(chunk);
  });
  stderrStream.on("data", (chunk) => {
    err += String(chunk);
  });
  const childClosed = once(child, "close");
  const stdoutEnded = once(stdoutStream, "end");
  const stderrEnded = once(stderrStream, "end");

  let port: number;
  try {
    port = await new Promise<number>((resolvePort, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Server startup timed out: ${out}\n${err}`)),
        30000,
      );
      const check = () => {
        for (const line of out.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.event === "listening" && parsed.address?.port) {
              clearTimeout(timer);
              resolvePort(Number(parsed.address.port));
              return;
            }
          } catch {}
        }
      };
      stdoutStream.on("data", check);
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${err || out}`));
      });
      check();
    });
  } catch (error) {
    await provider?.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  // Ensure ready before probing routes.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const res = await sendHttp(port, {
      path: "/api/health/ready",
      headers: { host: `127.0.0.1:${port}` },
    });
    if (res.status === 200) break;
    await new Promise((done) => setTimeout(done, 25));
  }

  let stopped = false;
  const stop = async (): Promise<ClosedPipes> => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await Promise.all([childClosed, stdoutEnded, stderrEnded]);
    const pipesEmpty =
      stdoutStream.readableEnded &&
      stderrStream.readableEnded &&
      stdoutStream.readableLength === 0 &&
      stderrStream.readableLength === 0;
    const logs: ClosedPipes = {
      stdout: out,
      stderr: err,
      childClosed: true,
      pipesEmpty,
    };
    if (!stopped) {
      stopped = true;
      await provider?.close();
      await rm(directory, { recursive: true, force: true });
    }
    return logs;
  };

  return {
    port,
    directory,
    assetsDir,
    stdout: () => out,
    stderr: () => err,
    clearStderr: () => {
      err = "";
    },
    stop,
  };
}

function errorStderrLines(srv: RunningServer): string[] {
  return srv
    .stderr()
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        Boolean(line) &&
        !line.startsWith("(node:") &&
        !line.startsWith("(Use `node --trace-warnings"),
    );
}

const assistPayload = JSON.stringify({
  operation: "type",
  draft_revision: "rev-1",
  language: "en",
  meaning: "a small grammatical particle",
  current: {
    word_type: null,
    classification: null,
    spelling: null,
    text: [["a small grammatical particle"]],
    frame: null,
    glosses: [],
    formation: null,
    compound: null,
  },
  context: [],
  profile: "default",
});

test("3.8.1 forged matching Host and Origin without public origin get 421", async () => {
  const srv = await spawnServer();
  try {
    const headers = {
      host: `evil.example:${srv.port}`,
      origin: `http://evil.example:${srv.port}`,
    };
    const rootRes = await sendHttp(srv.port, { path: "/", headers });
    const capRes = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers,
    });
    const postRes = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(rootRes.status, 421);
    assert.equal(capRes.status, 421);
    assert.equal(postRes.status, 421);
  } finally {
    await srv.stop();
  }
});

test("3.8.2 forged matching Host and Origin with JVC_PUBLIC_ORIGIN set get 421", async () => {
  const srv = await spawnServer({
    JVC_PUBLIC_ORIGIN: "https://dict.example",
    JVC_ALLOW_EMPTY: "enabled",
  });
  try {
    const headers = {
      host: `evil.example:${srv.port}`,
      origin: `http://evil.example:${srv.port}`,
    };
    const rootRes = await sendHttp(srv.port, { path: "/", headers });
    const capRes = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers,
    });
    const postRes = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(rootRes.status, 421);
    assert.equal(capRes.status, 421);
    assert.equal(postRes.status, 421);
  } finally {
    await srv.stop();
  }
});

test("3.8.3 forged matching Host and Origin with assistance mock enabled and no public origin get 421", async () => {
  const srv = await spawnServer({}, { withAi: true });
  try {
    const headers = {
      host: `evil.example:${srv.port}`,
      origin: `http://evil.example:${srv.port}`,
    };
    const sessionRes = await sendHttp(srv.port, {
      path: "/api/v1/session",
      headers,
    });
    const assistRes = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/assist",
      headers: {
        ...headers,
        "content-type": "application/json",
        "x-csrf-token": "forged",
      },
      body: assistPayload,
    });
    assert.equal(sessionRes.status, 421);
    assert.equal(assistRes.status, 421);
  } finally {
    await srv.stop();
  }
});

test("3.8.4 malformed Host and bad percent-encoding get 400 with empty error output across adapter and all 8 service sites", async () => {
  const errors: unknown[] = [];
  const memoryObjects = new Map<string, Uint8Array>();
  const objectStore: ObjectStore = {
    get: async (hash) => memoryObjects.get(hash) ?? null,
    put: async (hash, bytes) => {
      memoryObjects.set(hash, bytes);
    },
  };
  const coordinator = new SqliteCoordinator(":memory:");
  try {
    const service = new DictionaryService(objectStore, coordinator, {
      serverId: "test",
      policyUrl: "https://example.invalid/policy",
      reportError: (error) => errors.push(error),
    });
    const eightServicePaths = [
      "/api/v1/receipts/%E0%A4%A",
      "/api/v1/events/%E0%A4%A",
      "/api/v1/bodies/%E0%A4%A",
      "/api/v1/identity-heads/%E0%A4%A",
      "/api/v1/packages/%E0%A4%A",
      "/api/v1/package-parts/%E0%A4%A",
      "/api/v1/words/%E0%A4%A",
      "/api/v1/identities/%E0%A4%A",
    ];
    for (const path of [
      ...eightServicePaths,
      "/api/v1/import-selections/%E0%A4%A",
    ]) {
      const res = await service.fetch(new Request(`http://localhost${path}`));
      assert.equal(
        res.status,
        400,
        `Expected 400 from service.fetch on ${path}`,
      );
    }
  } finally {
    coordinator.close();
  }
  assert.equal(errors.length, 0);

  const srv = await spawnServer();
  try {
    srv.clearStderr();
    const badHostRaw = await sendRawTcp(
      srv.port,
      "GET / HTTP/1.1\r\nHost: [bad\r\nConnection: close\r\n\r\n",
    );
    assert.match(badHostRaw.split("\r\n")[0], /^HTTP\/1\.1 400\b/);

    const badStatic = await sendHttp(srv.port, {
      path: "/%E0%A4%A",
      headers: { host: `127.0.0.1:${srv.port}` },
    });
    assert.equal(badStatic.status, 400);

    for (const path of [
      "/api/v1/receipts/%E0%A4%A",
      "/api/v1/events/%E0%A4%A",
      "/api/v1/bodies/%E0%A4%A",
      "/api/v1/identity-heads/%E0%A4%A",
      "/api/v1/packages/%E0%A4%A",
      "/api/v1/package-parts/%E0%A4%A",
      "/api/v1/words/%E0%A4%A",
      "/api/v1/identities/%E0%A4%A",
    ]) {
      const badApi = await sendHttp(srv.port, {
        path,
        headers: { host: `127.0.0.1:${srv.port}` },
      });
      assert.equal(badApi.status, 400, `Expected 400 over HTTP on ${path}`);
    }
    assert.deepEqual(errorStderrLines(srv), []);
  } finally {
    await srv.stop();
  }
});

test("3.8.5 HTTP/1.0 request without Host header gets 400", async () => {
  const srv = await spawnServer();
  try {
    const raw = await sendRawTcp(srv.port, "GET / HTTP/1.0\r\n\r\n");
    assert.match(raw.split("\r\n")[0], /^HTTP\/1\.[01] 400\b/);
  } finally {
    await srv.stop();
  }
});

test("3.8.6 CIDR proxy ranges and forwarded address lists resolve rightmost untrusted client network", async () => {
  const trusted = trustedProxyAddresses("10.0.0.0/8,127.0.0.1");
  assert.equal(
    nodeClientNetwork(
      "10.1.2.3",
      "203.0.113.9, 198.51.100.7, 10.0.0.2",
      trusted,
    ),
    "198.51.100.7",
  );
  assert.equal(
    nodeClientNetwork(
      "10.1.2.3",
      "192.0.2.55, 203.0.113.9, 198.51.100.7, 10.0.0.2",
      trusted,
    ),
    "198.51.100.7",
  );
  assert.equal(
    nodeClientNetwork("10.1.2.3", "garbage, 198.51.100.7", trusted),
    "198.51.100.7",
  );
  assert.equal(
    nodeClientNetwork("10.1.2.3", "198.51.100.7, garbage", trusted),
    "",
  );
  assert.equal(
    nodeClientNetwork("10.1.2.3", "198.51.100.7", trusted),
    "198.51.100.7",
  );
  assert.equal(nodeClientNetwork("10.1.2.3", "10.0.0.2", trusted), "");
  assert.equal(nodeClientNetwork("10.1.2.3", "", trusted), "");
  assert.equal(nodeClientNetwork("10.1.2.3", null, trusted), "");
  assert.equal(nodeClientNetwork("10.1.2.3", "garbage", trusted), "");
  assert.equal(
    nodeClientNetwork("10.1.2.3", "2001:db8:1:2::9, 10.0.0.2", trusted),
    "2001:db8:1:2::/64",
  );
  assert.equal(nodeClientNetwork("192.0.2.9", "198.51.100.7", trusted), "");

  const srv = await spawnServer({
    JVC_TRUSTED_PROXY_ADDRESSES: "10.0.0.0/8,127.0.0.1",
  });
  await srv.stop();
});

test("3.8.7 JVC_PUBLIC_ORIGIN with trailing slash fails at startup naming JVC_PUBLIC_ORIGIN", async () => {
  await assert.rejects(async () => {
    const srv = await spawnServer({
      JVC_PUBLIC_ORIGIN: "https://dict.example/",
    });
    await srv.stop();
  }, /JVC_PUBLIC_ORIGIN/);
});

test("3.8.8 static paths enforce GET/HEAD 405, 404 under /assets/, and 200 HTML fallback elsewhere", async () => {
  const srv = await spawnServer();
  try {
    const headers = { host: `127.0.0.1:${srv.port}` };
    const postStatic = await sendHttp(srv.port, {
      method: "POST",
      path: "/index.html",
      headers,
      body: "unused",
    });
    assert.equal(postStatic.status, 405);
    assert.equal(postStatic.headers.allow, "GET, HEAD");

    const missingAsset = await sendHttp(srv.port, {
      path: "/assets/missing-file.js",
      headers,
    });
    assert.equal(missingAsset.status, 404);

    const spaRoute = await sendHttp(srv.port, {
      path: "/some/app/route",
      headers,
    });
    assert.equal(spaRoute.status, 200);
    assert.match(String(spaRoute.headers["content-type"]), /text\/html/);
    assert.match(spaRoute.body, /<!doctype html>/i);
  } finally {
    await srv.stop();
  }
});

test("an encoded slash in a page path returns the app and does not name a file", async () => {
  const srv = await spawnServer();
  try {
    await mkdir(join(srv.assetsDir, "notices"), { recursive: true });
    await writeFile(
      join(srv.assetsDir, "notices", "index.html"),
      "<!doctype html><html><body>NOTICES-MARKER</body></html>\n",
    );
    await writeFile(join(srv.directory, "outside.txt"), "OUTSIDE-SENTINEL\n");
    const headers = { host: `127.0.0.1:${srv.port}` };
    const ask = (path: string, method = "GET") =>
      sendHttp(srv.port, { method, path, headers });
    const app = (res: { status: number; headers: IncomingHttpHeaders; body: string }) =>
      res.status === 200 &&
      /text\/html/.test(String(res.headers["content-type"])) &&
      res.body.includes("Jbovlacku test") &&
      !res.body.includes("NOTICES-MARKER") &&
      !res.body.includes("OUTSIDE-SENTINEL") &&
      !res.body.includes("export const ready");

    const asset = await ask("/assets/app-1234abcd.js");
    assert.equal(asset.status, 200);
    assert.match(asset.body, /export const ready/);
    const notices = await ask("/notices");
    assert.equal(notices.status, 200);
    assert.match(notices.body, /NOTICES-MARKER/);
    const missing = await ask("/no/such/page");
    assert.equal(app(missing), true);
    const plainSlash = await ask("/word/a%2Fb");
    assert.equal(app(plainSlash), true);
    const querySlash = await ask("/assets/app-1234abcd.js?x=%2F");
    assert.equal(querySlash.status, 200);
    assert.match(querySlash.body, /export const ready/);
    for (const path of ["/..%5Coutside.txt", "/word/..%5C..%5Coutside.txt", "/..%252Foutside.txt"]) {
      const res = await ask(path);
      assert.equal(res.body.includes("OUTSIDE-SENTINEL"), false, path);
      assert.equal(app(res), true, path);
    }
    const posted = await ask("/word/..%2F..", "POST");
    assert.equal(posted.status, 405);
    const otherHost = await sendHttp(srv.port, {
      path: "/word/..%2F..",
      headers: { host: "evil.example" },
    });
    assert.equal(otherHost.status, 421);

    const bad: string[] = [];
    for (const prefix of ["/word/", "/claim/", "/rafsi/"]) {
      for (const suffix of [
        "..%2F..",
        "..%2Fassets%2Fx",
        "..%2Fnotices",
        "..%2f..",
        "..%2Fassets%2Fapp-1234abcd.js",
      ]) {
        const path = `${prefix}${suffix}`;
        const res = await ask(path);
        if (!app(res))
          bad.push(`${path} ${res.status} ${res.body.slice(0, 60).replaceAll("\n", " ")}`);
      }
    }
    const head = await ask("/word/..%2F..", "HEAD");
    if (
      head.status !== 200 ||
      !/text\/html/.test(String(head.headers["content-type"])) ||
      head.body !== ""
    )
      bad.push(`HEAD /word/..%2F.. ${head.status} ${head.body}`);
    assert.deepEqual(bad, []);
  } finally {
    await srv.stop();
  }
});

test("3.8.9 static caching uses immutable on /assets/ and no-cache + ETag + 304 on other static files", async () => {
  const srv = await spawnServer();
  try {
    const headers = { host: `127.0.0.1:${srv.port}` };
    const assetRes = await sendHttp(srv.port, {
      path: "/assets/app-1234abcd.js",
      headers,
    });
    assert.equal(assetRes.status, 200);
    assert.equal(
      assetRes.headers["cache-control"],
      "public, max-age=31536000, immutable",
    );

    const rootRes = await sendHttp(srv.port, { path: "/", headers });
    assert.equal(rootRes.status, 200);
    assert.equal(rootRes.headers["cache-control"], "no-cache");
    const etag = rootRes.headers.etag;
    assert.equal(typeof etag, "string");
    assert.ok(etag && etag.length > 2);

    const cachedRes = await sendHttp(srv.port, {
      path: "/",
      headers: { ...headers, "if-none-match": etag },
    });
    assert.equal(cachedRes.status, 304);
    assert.equal(cachedRes.body, "");
  } finally {
    await srv.stop();
  }
});

test("3.8.10 API responses carry X-Content-Type-Options: nosniff", async () => {
  const srv = await spawnServer();
  try {
    const res = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers: { host: `127.0.0.1:${srv.port}` },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
  } finally {
    await srv.stop();
  }
});

test("3.8.11 loopback hosts 127.0.0.1, localhost, and [::1] read and write with same-origin or no Origin", async () => {
  const srv = await spawnServer();
  try {
    for (const hostName of ["127.0.0.1", "localhost", "[::1]"]) {
      const host = `${hostName}:${srv.port}`;
      for (const origin of [`http://${host}`, undefined]) {
        const headers: Record<string, string> = { host };
        if (origin) headers.origin = origin;
        const readRes = await sendHttp(srv.port, {
          path: "/api/v1/capabilities",
          headers,
        });
        assert.equal(readRes.status, 200);
        const writeRes = await sendHttp(srv.port, {
          method: "POST",
          path: "/api/v1/events",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify(signedMerge()),
        });
        assert.equal(writeRes.status, 201);
      }
    }
  } finally {
    await srv.stop();
  }
});

test("3.8.12 mismatched loopback Origin and unrelated Origin get 403 on the API", async () => {
  const srv = await spawnServer();
  try {
    const host = `127.0.0.1:${srv.port}`;
    for (const origin of [
      `http://localhost:${srv.port}`,
      "https://unrelated.example",
    ]) {
      const res = await sendHttp(srv.port, {
        method: "POST",
        path: "/api/v1/events",
        headers: {
          host,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify(signedMerge()),
      });
      assert.equal(res.status, 403);
    }
  } finally {
    await srv.stop();
  }
});

test("3.8.13 configured JVC_PUBLIC_ORIGIN and JVC_CORS_ORIGINS read and write while CORS gets 403 on assistance", async () => {
  const srv = await spawnServer(
    {
      JVC_PUBLIC_ORIGIN: "https://dict.example",
      JVC_ALLOW_EMPTY: "enabled",
      JVC_CORS_ORIGINS: "https://reader.example",
      JVC_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
    },
    { withAi: true },
  );
  try {
    const baseHeaders = {
      host: "dict.example",
      "x-real-ip": "198.51.100.7",
    };
    const pubRead = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers: { ...baseHeaders, origin: "https://dict.example" },
    });
    assert.equal(pubRead.status, 200);
    const pubWrite = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: {
        ...baseHeaders,
        origin: "https://dict.example",
        "content-type": "application/json",
      },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(pubWrite.status, 201);

    const corsRead = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers: { ...baseHeaders, origin: "https://reader.example" },
    });
    assert.equal(corsRead.status, 200);
    assert.equal(
      corsRead.headers["access-control-allow-origin"],
      "https://reader.example",
    );
    const corsWrite = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: {
        ...baseHeaders,
        origin: "https://reader.example",
        "content-type": "application/json",
      },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(corsWrite.status, 201);
    assert.equal(
      corsWrite.headers["access-control-allow-origin"],
      "https://reader.example",
    );

    const corsSession = await sendHttp(srv.port, {
      path: "/api/v1/session",
      headers: { ...baseHeaders, origin: "https://reader.example" },
    });
    assert.equal(corsSession.status, 403);
    const corsAssist = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/assist",
      headers: {
        ...baseHeaders,
        origin: "https://reader.example",
        "content-type": "application/json",
      },
      body: assistPayload,
    });
    assert.equal(corsAssist.status, 403);
  } finally {
    await srv.stop();
  }
});

test("3.8.14 Host matching public origin with wrong http scheme in Origin gets 403 on the API", async () => {
  const srv = await spawnServer({
    JVC_PUBLIC_ORIGIN: "https://dict.example",
    JVC_ALLOW_EMPTY: "enabled",
  });
  try {
    const res = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: {
        host: "dict.example",
        origin: "http://dict.example",
        "content-type": "application/json",
      },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(res.status, 403);
  } finally {
    await srv.stop();
  }
});

test("3.8.15 JVC_ALLOWED_HOSTS permits listed private host and rejects unlisted names with 421", async () => {
  const srv = await spawnServer({
    JVC_ALLOWED_HOSTS: "10.0.2.2",
  });
  try {
    const listedLine = srv
      .stdout()
      .split("\n")
      .find((line) => line.includes('"event":"listening"'));
    assert.ok(listedLine);
    const parsedListening = JSON.parse(listedLine);
    assert.deepEqual(parsedListening.hosts, [
      "localhost",
      "127.0.0.1",
      "[::1]",
      "10.0.2.2",
    ]);

    const host = `10.0.2.2:${srv.port}`;
    const origin = `http://${host}`;
    const readRes = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers: { host, origin },
    });
    assert.equal(readRes.status, 200);
    const writeRes = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: {
        host,
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(writeRes.status, 201);

    const unlisted = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers: { host: `10.0.2.3:${srv.port}` },
    });
    assert.equal(unlisted.status, 421);
    assert.equal(unlisted.body.includes("10.0.2.3"), false);
  } finally {
    await srv.stop();
  }
});

test("3.8.16 GET /api/health/live and /api/health/ready succeed for any syntactically valid Host", async () => {
  const srv = await spawnServer({
    JVC_PUBLIC_ORIGIN: "https://dict.example",
    JVC_ALLOW_EMPTY: "enabled",
  });
  try {
    const liveRes = await sendHttp(srv.port, {
      path: "/api/health/live",
      headers: { host: "anything.example" },
    });
    assert.equal(liveRes.status, 200);
    assert.deepEqual(JSON.parse(liveRes.body), { status: "live" });

    const readyRes = await sendHttp(srv.port, {
      path: "/api/health/ready",
      headers: { host: "internal-health.onrender.com:10000" },
    });
    assert.equal(readyRes.status, 200);
    assert.deepEqual(JSON.parse(readyRes.body), { status: "ready" });
  } finally {
    await srv.stop();
  }
});

test("3.8.17 JVC_PROXY_DIAGNOSTIC logs first 5 requests only and without it no log line holds an address", async () => {
  const diagSrv = await spawnServer({
    JVC_PROXY_DIAGNOSTIC: "enabled",
    JVC_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
    JVC_CLIENT_IP_HEADER: "x-forwarded-for",
  });
  let diagLogs: ClosedPipes | undefined;
  try {
    for (let i = 1; i <= 8; i++) {
      const res = await sendHttp(diagSrv.port, {
        path: "/api/v1/capabilities",
        headers: {
          host: `127.0.0.1:${diagSrv.port}`,
          "x-forwarded-for": `192.0.2.1, 198.51.100.${i}`,
        },
      });
      assert.equal(res.status, 200);
    }
  } finally {
    diagLogs = await diagSrv.stop();
  }
  assert.equal(diagLogs?.childClosed, true);
  assert.equal(diagLogs?.pipesEmpty, true);
  const diagLines = jsonLines(diagLogs!.stdout).filter(
    (entry) => entry.event === "proxy_diagnostic",
  );
  assert.equal(diagLines.length, 5);
  assert.equal(diagLines[0].peer, "127.0.0.1");
  assert.equal(diagLines[0].client_network, "198.51.100.1");
  assert.equal(
    diagLines[0].headers["x-forwarded-for"],
    "192.0.2.1, 198.51.100.1",
  );
  assert.equal(diagLines[4].client_network, "198.51.100.5");

  const quietSrv = await spawnServer({
    JVC_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
  });
  let quietLogs: ClosedPipes | undefined;
  try {
    for (let i = 0; i < 3; i++) {
      await sendHttp(quietSrv.port, {
        path: "/api/v1/capabilities",
        headers: { host: `127.0.0.1:${quietSrv.port}` },
      });
    }
    await sendHttp(quietSrv.port, {
      path: "/api/v1/capabilities",
      headers: {
        host: `127.0.0.1:${quietSrv.port}`,
        "x-real-ip": "198.51.100.99",
      },
    });
  } finally {
    quietLogs = await quietSrv.stop();
  }
  assert.equal(quietLogs?.childClosed, true);
  assert.equal(quietLogs?.pipesEmpty, true);
  const missingLines = jsonLines(quietLogs!.stdout).filter(
    (entry) => entry.event === "client_address_missing",
  );
  assert.equal(missingLines.length, 1);
  assert.deepEqual(missingLines[0], { event: "client_address_missing" });
  assert.equal(quietLogs!.stdout.includes("198.51.100.99"), false);
  assert.equal(quietLogs!.stderr.includes("198.51.100.99"), false);
});

test("pure functions: host, origin, URL base, ETag, and proxy network tables", () => {
  for (const valid of [
    "https://dict.example",
    "http://localhost:8789",
    "http://127.0.0.1:5177",
    "http://[::1]:8941",
  ]) {
    assert.equal(parseConfiguredOrigin("JVC_PUBLIC_ORIGIN", valid), valid);
  }
  for (const invalid of [
    "",
    "https://dict.example/",
    "https://dict.example/path",
    "https://dict.example:443",
    "https://DICT.EXAMPLE",
    "ftp://dict.example",
    "dict.example",
    "https://user:pass@dict.example",
  ]) {
    assert.throws(
      () => parseConfiguredOrigin("JVC_PUBLIC_ORIGIN", invalid),
      /JVC_PUBLIC_ORIGIN/,
    );
  }
  assert.equal(
    parseOptionalConfiguredOrigin("JVC_PUBLIC_ORIGIN", undefined),
    undefined,
  );
  assert.equal(
    parseOptionalConfiguredOrigin("JVC_PUBLIC_ORIGIN", ""),
    undefined,
  );
  assert.equal(
    parseOptionalConfiguredOrigin("JVC_PUBLIC_ORIGIN", "https://dict.example"),
    "https://dict.example",
  );
  assert.deepEqual(parseConfiguredOrigins("JVC_CORS_ORIGINS", undefined), []);
  assert.deepEqual(parseConfiguredOrigins("JVC_CORS_ORIGINS", ""), []);
  assert.throws(
    () =>
      parseConfiguredOrigins(
        "JVC_CORS_ORIGINS",
        "https://a.example, https://b.example/",
      ),
    /JVC_CORS_ORIGINS/,
  );

  assert.deepEqual(
    parseAllowedHosts("10.0.2.2, TEST.LOCAL , [2001:DB8::1], my_service"),
    ["10.0.2.2", "test.local", "[2001:db8::1]", "my_service"],
  );
  assert.equal(parseHostName("dict.example."), "dict.example.");
  for (const badHost of [
    "http://10.0.2.2",
    "10.0.2.2:8080",
    "10.0.2.2:80",
    "*.example.com",
    "example.com/path",
    "user@example.com",
    "local%68ost",
    "::1",
    "127.1",
    "0x7f.1",
    "2130706433",
    "999.1.1.1",
  ]) {
    assert.equal(parseHostName(badHost), null);
    assert.throws(
      () => parseAllowedHosts(badHost),
      new RegExp(badHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
  }

  assert.deepEqual(
    acceptedHostNames("https://dict.example", ["10.0.2.2", "localhost"]),
    ["localhost", "127.0.0.1", "[::1]", "dict.example", "10.0.2.2"],
  );

  assert.deepEqual(parseHostHeader("DICT.EXAMPLE:8080"), {
    hostname: "dict.example",
    port: "8080",
    hostHeader: "dict.example:8080",
  });
  assert.deepEqual(parseHostHeader("[0:0::1]:8941"), {
    hostname: "[::1]",
    port: "8941",
    hostHeader: "[::1]:8941",
  });
  for (const badHeader of [
    undefined,
    "",
    ["a.example", "b.example"],
    "[bad",
    "example.com:",
    "example.com:0",
    "example.com:65536",
    "example.com/path",
    "user@example.com",
  ]) {
    assert.equal(parseHostHeader(badHeader), null);
  }

  assert.equal(
    requestUrlBase(parseHostHeader("dict.example")!, "https://dict.example"),
    "https://dict.example",
  );
  assert.equal(
    requestUrlBase(
      parseHostHeader("dict.example:443")!,
      "https://dict.example",
    ),
    "https://dict.example",
  );
  assert.equal(
    requestUrlBase(
      parseHostHeader("dict.example:8941")!,
      "https://dict.example",
    ),
    "http://dict.example:8941",
  );
  assert.equal(
    requestUrlBase(parseHostHeader("127.0.0.1:8941")!, "https://dict.example"),
    "http://127.0.0.1:8941",
  );

  assert.equal(isHealthProbe("GET", "/api/health/live"), true);
  assert.equal(isHealthProbe("GET", "/api/health/ready?probe=1"), true);
  assert.equal(isHealthProbe("POST", "/api/health/live"), false);
  assert.equal(isHealthProbe("GET", "//evil.example/api/health/live"), false);
  assert.equal(
    parseRequestTarget("//evil.example/api/v1/events", "http://localhost"),
    null,
  );
  assert.equal(
    parseRequestTarget("/\\evil.example/api/v1/events", "http://localhost"),
    null,
  );
  assert.equal(parseRequestTarget("/assets/%00.js", "http://localhost"), null);
  assert.equal(pathnameHasEncodedSlash("/word/..%2F.."), true);
  assert.equal(pathnameHasEncodedSlash("/word/..%2f.."), true);
  assert.equal(pathnameHasEncodedSlash("/..%252Foutside.txt"), false);
  assert.equal(pathnameHasEncodedSlash("/..%5Coutside.txt"), false);
  assert.equal(pathnameHasEncodedSlash("/assets/app.js"), false);

  assert.equal(ifNoneMatchMatches('"abc-123"', '"abc-123"'), true);
  assert.equal(ifNoneMatchMatches('W/"abc-123"', '"abc-123"'), true);
  assert.equal(ifNoneMatchMatches('"old", "abc-123"', '"abc-123"'), true);
  assert.equal(ifNoneMatchMatches("*", '"abc-123"'), true);
  assert.equal(ifNoneMatchMatches('"other"', '"abc-123"'), false);

  const ipv6Trusted = trustedProxyAddresses("fd00::/8");
  assert.equal(
    nodeClientNetwork("fd12::1", "2001:db8:9:a::1, fd99::2", ipv6Trusted),
    "2001:db8:9:a::/64",
  );
});

test("3.7 extra client-error boundary checks: invalid batch UTF-8, TRACE method, NUL path, request targets that are not a path, and canceled pattern search", async () => {
  const wasmBytes = await readFile(
    join(root, "packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const patternScanner = new NodePatternScanner(wasmBytes);
  const errors: unknown[] = [];
  const coordinator = new SqliteCoordinator(":memory:");
  try {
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
        serverId: "test",
        policyUrl: "https://example.invalid/policy",
        allowPrototypeBatch: true,
        patternScanner: patternScanner.scan,
        reportError: (error) => errors.push(error),
      },
    );
    const badUtf8Res = await service.fetch(
      new Request("http://localhost/api/v1/prototype/batch", {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
    );
    assert.equal(badUtf8Res.status, 400);

    const view = createEvent(
      new Uint8Array(32).fill(55),
      [],
      "b".repeat(32),
      { kind: "view.publish", parents: [] },
      {
        name: "Cancel test view",
        description: [],
        roots: [],
        rafsi_threshold: { numerator: 1, denominator: 1 },
        H: { numerator: 3, denominator: 1 },
        alpha: { numerator: 1, denominator: 2 },
        excluded: [],
        calculation: "simple-routes-bounds-v1",
        work: 1000,
        import_sets: [],
        account_witnesses: [],
        account_authority: false,
        notes: [],
      },
    );
    service.options.selectedView = view.envelope.id;
    await service.admit(new TextEncoder().encode(JSON.stringify(view)));
    const abortController = new AbortController();
    abortController.abort();
    const canceledSearch = await service.fetch(
      new Request(
        `http://localhost/api/v1/search?q=${encodeURIComponent("/^kla/")}&language=en&view=${encodeURIComponent(view.envelope.id)}`,
        { signal: abortController.signal },
      ),
    );
    assert.equal(canceledSearch.status, 499);
    assert.equal(errors.length, 0);
  } finally {
    await patternScanner.close();
    coordinator.close();
  }

  const srv = await spawnServer();
  try {
    srv.clearStderr();
    const traceRes = await sendHttp(srv.port, {
      method: "TRACE",
      path: "/api/v1/capabilities",
      headers: { host: `127.0.0.1:${srv.port}` },
    });
    assert.equal(traceRes.status, 405);

    const nulRes = await sendHttp(srv.port, {
      path: "/assets/%00.js",
      headers: { host: `127.0.0.1:${srv.port}` },
    });
    assert.equal(nulRes.status, 400);

    const answers: Record<string, string> = {};
    for (const requestLine of [
      "GET //evil.example/api/v1/capabilities",
      `GET http://127.0.0.1:${srv.port}/api/v1/capabilities`,
      "OPTIONS *",
    ]) {
      const raw = await sendRawTcp(
        srv.port,
        `${requestLine} HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`,
      );
      answers[requestLine] = raw.split("\r\n")[0];
    }
    assert.deepEqual(answers, {
      "GET //evil.example/api/v1/capabilities": "HTTP/1.1 400 Bad Request",
      [`GET http://127.0.0.1:${srv.port}/api/v1/capabilities`]:
        "HTTP/1.1 400 Bad Request",
      "OPTIONS *": "HTTP/1.1 400 Bad Request",
    });
    assert.deepEqual(errorStderrLines(srv), []);
  } finally {
    await srv.stop();
  }
});

function sendAbortedUpload(
  port: number,
  path: string,
  declaredLength: number,
  partialBody: string,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      const raw =
        `POST ${path} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${declaredLength}\r\n\r\n` +
        partialBody;
      socket.write(raw, () => {
        setTimeout(() => {
          socket.destroy();
          resolvePromise();
        }, 15);
      });
    });
    socket.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ECONNRESET")
        resolvePromise();
      else reject(err);
    });
  });
}

function jsonLines(text: string): Record<string, any>[] {
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

test("R3-F1 health probes do not consume JVC_PROXY_DIAGNOSTIC lines or trigger client_address_missing", async () => {
  const diagSrv = await spawnServer({
    JVC_PROXY_DIAGNOSTIC: "enabled",
    JVC_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
    JVC_CLIENT_IP_HEADER: "x-forwarded-for",
  });
  let diagLogs: ClosedPipes | undefined;
  try {
    for (const path of [
      "/api/health/live",
      "/api/health/ready",
      "/api/health/live",
      "/api/health/ready",
      "/api/health/live",
    ]) {
      const res = await sendHttp(diagSrv.port, {
        path,
        headers: { host: "health.internal" },
      });
      assert.equal(res.status, 200);
    }
    const apiRes = await sendHttp(diagSrv.port, {
      path: "/api/v1/capabilities",
      headers: {
        host: `127.0.0.1:${diagSrv.port}`,
        "x-forwarded-for": "198.51.100.7",
      },
    });
    assert.equal(apiRes.status, 200);
  } finally {
    diagLogs = await diagSrv.stop();
  }
  assert.equal(diagLogs?.childClosed, true);
  assert.equal(diagLogs?.pipesEmpty, true);
  const outEntries = jsonLines(diagLogs!.stdout);
  const diagLines = outEntries.filter((e) => e.event === "proxy_diagnostic");
  const missingLines = outEntries.filter(
    (e) => e.event === "client_address_missing",
  );
  assert.equal(diagLines.length, 1);
  assert.equal(diagLines[0].client_network, "198.51.100.7");
  assert.equal(missingLines.length, 0);

  const healthSrv = await spawnServer({
    JVC_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
  });
  let healthLogs: ClosedPipes | undefined;
  try {
    const healthRes = await sendHttp(healthSrv.port, {
      path: "/api/health/live",
      headers: { host: "health.internal" },
    });
    assert.equal(healthRes.status, 200);
  } finally {
    healthLogs = await healthSrv.stop();
  }
  assert.equal(healthLogs?.childClosed, true);
  assert.equal(healthLogs?.pipesEmpty, true);
  assert.equal(
    jsonLines(healthLogs!.stdout).filter(
      (e) => e.event === "client_address_missing",
    ).length,
    0,
  );

  const warnSrv = await spawnServer({
    JVC_TRUSTED_PROXY_ADDRESSES: "127.0.0.1",
  });
  let warnLogs: ClosedPipes | undefined;
  try {
    const apiNoHeader = await sendHttp(warnSrv.port, {
      path: "/api/v1/capabilities",
      headers: { host: `127.0.0.1:${warnSrv.port}` },
    });
    assert.equal(apiNoHeader.status, 200);
  } finally {
    warnLogs = await warnSrv.stop();
  }
  assert.equal(warnLogs?.childClosed, true);
  assert.equal(warnLogs?.pipesEmpty, true);
  assert.equal(
    jsonLines(warnLogs!.stdout).filter(
      (e) => e.event === "client_address_missing",
    ).length,
    1,
  );
});

test("R3-F2 forwarded header list reads right-to-left and ignores malformed entries to the left of the client address", async () => {
  const trusted = trustedProxyAddresses("10.0.0.0/8,127.0.0.1");
  assert.equal(
    nodeClientNetwork("10.1.2.3", "garbage, 198.51.100.7", trusted),
    "198.51.100.7",
  );
  assert.equal(
    nodeClientNetwork(
      "10.1.2.3",
      "203.0.113.9, garbage, 198.51.100.7, 10.0.0.2",
      trusted,
    ),
    "198.51.100.7",
  );
  assert.equal(
    nodeClientNetwork("10.1.2.3", "198.51.100.7, garbage", trusted),
    "",
  );
});

test("R3-F3 aborted uploads and disconnected clients never call reportError while real handler failures still report", async () => {
  const srv = await spawnServer({ JVC_PROTOTYPE_BATCH: "enabled" });
  try {
    srv.clearStderr();
    await sendAbortedUpload(srv.port, "/api/v1/events", 1000, '{"env');
    await sendAbortedUpload(srv.port, "/api/v1/search", 1000, '{"q":');
    await sendAbortedUpload(
      srv.port,
      "/api/v1/import-selections",
      1000,
      '["jve',
    );
    await sendAbortedUpload(srv.port, "/api/v1/prototype/batch", 1000, '{"env');
    await new Promise((done) => setTimeout(done, 120));
    assert.deepEqual(errorStderrLines(srv), []);
  } finally {
    await srv.stop();
  }

  const wasmBytes = await readFile(
    join(root, "packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const patternScanner = new NodePatternScanner(wasmBytes);
  const errors: unknown[] = [];
  const coordinator = new SqliteCoordinator(":memory:");
  try {
    const memoryObjects = new Map<string, Uint8Array>();
    let failNextGet = false;
    const service = new DictionaryService(
      {
        get: async (h) => {
          if (failNextGet) {
            failNextGet = false;
            throw new Error("simulated disk read failure");
          }
          return memoryObjects.get(h) ?? null;
        },
        put: async (h, b) => {
          memoryObjects.set(h, b);
        },
      },
      coordinator,
      {
        serverId: "test",
        policyUrl: "https://example.invalid/policy",
        patternScanner: patternScanner.scan,
        reportError: (error) => errors.push(error),
      },
    );
    const view = createEvent(
      new Uint8Array(32).fill(57),
      [],
      "e".repeat(32),
      { kind: "view.publish", parents: [] },
      {
        name: "F3 test view",
        description: [],
        roots: [],
        rafsi_threshold: { numerator: 1, denominator: 1 },
        H: { numerator: 3, denominator: 1 },
        alpha: { numerator: 1, denominator: 2 },
        excluded: [],
        calculation: "simple-routes-bounds-v1",
        work: 1000,
        import_sets: [],
        account_witnesses: [],
        account_authority: false,
        notes: [],
      },
    );
    service.options.selectedView = view.envelope.id;
    await service.admit(new TextEncoder().encode(JSON.stringify(view)));

    const abortController = new AbortController();
    abortController.abort();
    const canceledSearch = await service.fetch(
      new Request(
        `http://localhost/api/v1/search?q=${encodeURIComponent("/^kla/")}&language=en&view=${encodeURIComponent(view.envelope.id)}`,
        { signal: abortController.signal },
      ),
    );
    assert.equal(canceledSearch.status, 499);
    assert.equal(errors.length, 0);

    failNextGet = true;
    const realFailure = await service.fetch(
      new Request(
        `http://localhost/api/v1/bodies/${view.envelope.header.content!.hash}`,
      ),
    );
    assert.equal(realFailure.status, 503);
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /simulated disk read failure/);
  } finally {
    await patternScanner.close();
    coordinator.close();
  }
});

test("R3-F4 empty JVC_PUBLIC_ORIGIN counts as unset", async () => {
  const srv = await spawnServer({ JVC_PUBLIC_ORIGIN: "" });
  try {
    const host = `127.0.0.1:${srv.port}`;
    const readRes = await sendHttp(srv.port, {
      path: "/api/v1/capabilities",
      headers: { host },
    });
    assert.equal(readRes.status, 200);
    const writeRes = await sendHttp(srv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: {
        host,
        origin: `http://${host}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(writeRes.status, 201);
  } finally {
    await srv.stop();
  }
});

test("R3-Removal1 container host names with underscores work in JVC_ALLOWED_HOSTS and get 421 when unlisted while shorthand IPv4 stays 400", async () => {
  const unlistedSrv = await spawnServer();
  try {
    const unlistedUnderscore = await sendHttp(unlistedSrv.port, {
      path: "/api/v1/capabilities",
      headers: { host: `my_service:${unlistedSrv.port}` },
    });
    assert.equal(unlistedUnderscore.status, 421);

    for (const badHost of ["2130706433", "127.1", "local%68ost"]) {
      const badRes = await sendHttp(unlistedSrv.port, {
        path: "/api/v1/capabilities",
        headers: { host: badHost },
      });
      assert.equal(badRes.status, 400, `Expected 400 for Host: ${badHost}`);
    }
  } finally {
    await unlistedSrv.stop();
  }

  const allowedSrv = await spawnServer({ JVC_ALLOWED_HOSTS: "my_service" });
  try {
    const host = `my_service:${allowedSrv.port}`;
    const readRes = await sendHttp(allowedSrv.port, {
      path: "/api/v1/capabilities",
      headers: { host, origin: `http://${host}` },
    });
    assert.equal(readRes.status, 200);
    const writeRes = await sendHttp(allowedSrv.port, {
      method: "POST",
      path: "/api/v1/events",
      headers: {
        host,
        origin: `http://${host}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(signedMerge()),
    });
    assert.equal(writeRes.status, 201);
  } finally {
    await allowedSrv.stop();
  }
});

test("disconnect after upload or during read still reports server failures once while cancellations stay quiet", async () => {
  const hookDir = await mkdtemp(join(testRoot, "disconnect-hook-"));
  const hookStatePath = join(hookDir, "state.json");
  const entryPath = join(hookDir, "entry.mts");
  try {
    await writeFile(hookStatePath, JSON.stringify({ mode: "normal" }));
    await writeFile(
      entryPath,
      [
        `import { readFileSync, writeFileSync } from "node:fs";`,
        `import { setTimeout as delay } from "node:timers/promises";`,
        `import { pathToFileURL } from "node:url";`,
        `import { Worker } from "node:worker_threads";`,
        `const storageMod = await import(pathToFileURL(${JSON.stringify(join(root, "apps/server/src/storage.ts"))}).href);`,
        `const FileObjectStore = storageMod.FileObjectStore;`,
        `const statePath = process.env.JVC_TEST_HOOK_FILE!;`,
        `const currentMode = () => JSON.parse(readFileSync(statePath, "utf8")).mode as string;`,
        `const resetMode = () => writeFileSync(statePath, JSON.stringify({ mode: "normal" }));`,
        `const origPut = FileObjectStore.prototype.put;`,
        `FileObjectStore.prototype.put = async function (hash: string, bytes: Uint8Array) {`,
        `  const mode = currentMode();`,
        `  if (mode === "fail-event-put" || mode === "fail-batch-put") {`,
        `    resetMode();`,
        `    console.log(JSON.stringify({ event: "hook_started", mode, hash }));`,
        `    await delay(120);`,
        `    console.log(JSON.stringify({ event: "hook_threw", mode }));`,
        `    throw Object.assign(new Error("simulated " + mode + " EIO"), { code: "EIO" });`,
        `  }`,
        `  return origPut.call(this, hash, bytes);`,
        `};`,
        `const origGet = FileObjectStore.prototype.get;`,
        `FileObjectStore.prototype.get = async function (hash: string) {`,
        `  const mode = currentMode();`,
        `  if (mode === "fail-read-get") {`,
        `    resetMode();`,
        `    console.log(JSON.stringify({ event: "hook_started", mode, hash }));`,
        `    await delay(120);`,
        `    console.log(JSON.stringify({ event: "hook_threw", mode }));`,
        `    throw Object.assign(new Error("simulated " + mode + " EIO"), { code: "EIO" });`,
        `  }`,
        `  return origGet.call(this, hash);`,
        `};`,
        `const origPostMessage = Worker.prototype.postMessage;`,
        `Worker.prototype.postMessage = function (value: any, ...rest: any[]) {`,
        `  if (value && typeof value === "object" && value.query === "/^holdpattern/") {`,
        `    console.log(JSON.stringify({ event: "hook_started", mode: "hold-pattern" }));`,
        `    return;`,
        `  }`,
        `  return (origPostMessage as any).call(this, value, ...rest);`,
        `};`,
        `await import(pathToFileURL(${JSON.stringify(join(root, "apps/server/src/main.ts"))}).href);`,
      ].join("\n"),
    );

    const view = createEvent(
      new Uint8Array(32).fill(59),
      [],
      "f".repeat(32),
      { kind: "view.publish", parents: [] },
      {
        name: "R4 pattern view",
        description: [],
        roots: [],
        rafsi_threshold: { numerator: 1, denominator: 1 },
        H: { numerator: 3, denominator: 1 },
        alpha: { numerator: 1, denominator: 2 },
        excluded: [],
        calculation: "simple-routes-bounds-v1",
        work: 1000,
        import_sets: [],
        account_witnesses: [],
        account_authority: false,
        notes: [],
      },
    );

    const srv = await spawnServer(
      {
        JVC_PROTOTYPE_BATCH: "enabled",
        JVC_VIEW: view.envelope.id,
        JVC_TEST_HOOK_FILE: hookStatePath,
      },
      { withAi: true, entryPath },
    );

    const waitForStdoutEvent = async (
      eventName: string,
      mode: string,
      fromLength: number,
    ) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const slice = srv.stdout().slice(fromLength);
        for (const line of slice.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.event === eventName && parsed.mode === mode) return;
          } catch {}
        }
        await new Promise((done) => setTimeout(done, 15));
      }
      throw new Error(`Timed out waiting for ${eventName} (${mode})`);
    };

    const sendCompleteRequestAndDisconnectOnHook = async (
      rawRequest: Buffer,
      mode: string,
    ) => {
      const startOffset = srv.stdout().length;
      await writeFile(hookStatePath, JSON.stringify({ mode }));
      const socket = createConnection({ host: "127.0.0.1", port: srv.port });
      socket.on("error", () => {});
      await once(socket, "connect");
      socket.write(rawRequest);
      await waitForStdoutEvent("hook_started", mode, startOffset);
      socket.destroy();
      await waitForStdoutEvent("hook_threw", mode, startOffset);
      await new Promise((done) => setTimeout(done, 120));
    };

    const parseStderrLines = () =>
      errorStderrLines(srv).map((line) => JSON.parse(line));

    try {
      const host = `127.0.0.1:${srv.port}`;

      // Admit one normal event and one view first for the read and pattern-search cases.
      const seededEvent = signedMerge();
      const seedRes = await sendHttp(srv.port, {
        method: "POST",
        path: "/api/v1/events",
        headers: {
          host,
          origin: `http://${host}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(seededEvent),
      });
      assert.equal(seedRes.status, 201);

      const viewRes = await sendHttp(srv.port, {
        method: "POST",
        path: "/api/v1/events",
        headers: {
          host,
          origin: `http://${host}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(view),
      });
      assert.equal(viewRes.status, 201);
      const manifestDeadline = Date.now() + 30000;
      let caughtUp = false;
      while (Date.now() < manifestDeadline) {
        const m = await sendHttp(srv.port, {
          path: "/api/v1/manifest",
          headers: { host },
        });
        const parsed = JSON.parse(m.body) as {
          accepted_cursor: string;
          materialized_cursor: string;
        };
        if (parsed.accepted_cursor === parsed.materialized_cursor) {
          caughtUp = true;
          break;
        }
        await new Promise((done) => setTimeout(done, 25));
      }
      assert.ok(caughtUp, "The materialized cursor did not catch up.");

      // 1. Complete event upload -> client disconnect -> failed write -> 1 report.
      srv.clearStderr();
      const eventBody = Buffer.from(JSON.stringify(signedMerge()), "utf8");
      await sendCompleteRequestAndDisconnectOnHook(
        Buffer.concat([
          Buffer.from(
            `POST /api/v1/events HTTP/1.1\r\nHost: ${host}\r\nOrigin: http://${host}\r\nContent-Type: application/json\r\nContent-Length: ${eventBody.length}\r\n\r\n`,
            "utf8",
          ),
          eventBody,
        ]),
        "fail-event-put",
      );
      const eventReports = parseStderrLines();

      // 2. Complete batch upload -> client disconnect -> failed write -> 1 report.
      srv.clearStderr();
      const batchBody = Buffer.from(
        JSON.stringify(signedMerge()) + "\n",
        "utf8",
      );
      await sendCompleteRequestAndDisconnectOnHook(
        Buffer.concat([
          Buffer.from(
            `POST /api/v1/prototype/batch HTTP/1.1\r\nHost: ${host}\r\nOrigin: http://${host}\r\nContent-Type: application/x-ndjson\r\nContent-Length: ${batchBody.length}\r\n\r\n`,
            "utf8",
          ),
          batchBody,
        ]),
        "fail-batch-put",
      );
      const batchReports = parseStderrLines();

      // 3. Read request -> client disconnect -> failed read -> 1 report.
      srv.clearStderr();
      await sendCompleteRequestAndDisconnectOnHook(
        Buffer.from(
          `GET /api/v1/events/${encodeURIComponent(seededEvent.envelope.id)} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
          "utf8",
        ),
        "fail-read-get",
      );
      const readReports = parseStderrLines();

      assert.deepEqual(
        {
          event: eventReports.length,
          batch: batchReports.length,
          read: readReports.length,
        },
        { event: 1, batch: 1, read: 1 },
      );
      assert.equal(eventReports[0].event, "service_failure");
      assert.match(eventReports[0].error, /fail-event-put EIO/);
      assert.equal(batchReports[0].event, "service_failure");
      assert.match(batchReports[0].error, /fail-batch-put EIO/);
      assert.equal(readReports[0].event, "service_failure");
      assert.match(readReports[0].error, /fail-read-get EIO/);

      // The first pattern search starts a worker, which can be slow on a busy host.
      const warmDeadline = Date.now() + 60_000;
      for (;;) {
        const warm = await sendHttp(srv.port, {
          path: `/api/v1/search?q=${encodeURIComponent("/^warm/")}&language=en&view=${encodeURIComponent(view.envelope.id)}`,
          headers: { host },
        });
        if (warm.status === 200) break;
        assert.ok(Date.now() < warmDeadline, warm.body);
        await new Promise((done) => setTimeout(done, 100));
      }

      // 4. Quiet cases: broken upload, canceled pattern search, canceled AI request.
      srv.clearStderr();
      await sendAbortedUpload(srv.port, "/api/v1/events", 1000, '{"env');
      await sendAbortedUpload(srv.port, "/api/v1/assist", 1000, '{"ope');

      // Canceled pattern search through the real HTTP listener.
      const patternOffset = srv.stdout().length;
      const patternSocket = createConnection({
        host: "127.0.0.1",
        port: srv.port,
      });
      patternSocket.on("error", () => {});
      await once(patternSocket, "connect");
      patternSocket.write(
        `GET /api/v1/search?q=${encodeURIComponent("/^holdpattern/")}&language=en&view=${encodeURIComponent(view.envelope.id)} HTTP/1.1\r\nHost: ${host}\r\n\r\n`,
      );
      await waitForStdoutEvent("hook_started", "hold-pattern", patternOffset);
      patternSocket.destroy();
      await new Promise((done) => setTimeout(done, 150));

      // Canceled AI request (running job canceled via DELETE /api/v1/jobs/:id).
      const sessionRes = await sendHttp(srv.port, {
        path: "/api/v1/session",
        headers: { host, origin: `http://${host}` },
      });
      assert.equal(sessionRes.status, 200);
      const rawCookie = sessionRes.headers["set-cookie"];
      const cookie = (
        Array.isArray(rawCookie) ? rawCookie[0] : rawCookie
      )!.split(";")[0];
      const csrf = (JSON.parse(sessionRes.body) as { csrf: string }).csrf;
      const holdPayload = JSON.stringify({
        ...JSON.parse(assistPayload),
        meaning: "hold-ai-provider",
      });
      heldProvider.received = false;
      heldProvider.closed = false;
      const startJobRes = await sendHttp(srv.port, {
        method: "POST",
        path: "/api/v1/assist",
        headers: {
          host,
          origin: `http://${host}`,
          cookie,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: holdPayload,
      });
      assert.equal(startJobRes.status, 202);
      const jobId = (JSON.parse(startJobRes.body) as { job: string }).job;
      const holdDeadline = Date.now() + 15000;
      while (!heldProvider.received && Date.now() < holdDeadline)
        await new Promise((done) => setTimeout(done, 20));
      assert.ok(
        heldProvider.received,
        "The provider did not receive the held request.",
      );
      const cancelJobRes = await sendHttp(srv.port, {
        method: "DELETE",
        path: `/api/v1/jobs/${encodeURIComponent(jobId)}`,
        headers: {
          host,
          origin: `http://${host}`,
          cookie,
          "x-csrf-token": csrf,
        },
      });
      assert.equal(cancelJobRes.status, 200);
      const finishDeadline = Date.now() + 15000;
      let jobState = "";
      while (Date.now() < finishDeadline) {
        const jobRes = await sendHttp(srv.port, {
          path: `/api/v1/jobs/${encodeURIComponent(jobId)}`,
          headers: {
            host,
            origin: `http://${host}`,
            cookie,
            "x-csrf-token": csrf,
          },
        });
        jobState = (JSON.parse(jobRes.body) as { state: string }).state;
        if (
          (jobState === "canceled" || jobState === "failed") &&
          heldProvider.closed
        )
          break;
        await new Promise((done) => setTimeout(done, 20));
      }
      assert.ok(
        (jobState === "canceled" || jobState === "failed") &&
          heldProvider.closed,
        "The canceled job did not close the provider request.",
      );

      assert.deepEqual(errorStderrLines(srv), []);
    } finally {
      await srv.stop();
    }
  } finally {
    await rm(hookDir, { recursive: true, force: true });
  }
});
