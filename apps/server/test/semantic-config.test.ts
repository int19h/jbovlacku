import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { initializeCore } from "../../../packages/core/src/index.ts";
import type { EmbeddingRoute } from "../../../packages/service/src/inference.ts";
import {
  createQwenProfile,
  profileId,
  qwenRequestRoute,
} from "../../../packages/service/src/semantic/profile.ts";
import type { SemanticOptions } from "../../../packages/service/src/semantic/search.ts";
import type { VectorLimits } from "../../../packages/service/src/semantic/sql-vector-store.ts";
import { semanticVectorLimits } from "../src/semantic.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL(
        "../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
});

let sequence = 0;
async function startHost(
  storedRoute: EmbeddingRoute,
  requested?: string,
  withProfile = true,
  environment: Record<string, string> = {},
) {
  const profile = createQwenProfile("ab".repeat(16), storedRoute);
  const state: {
    env: Record<string, string>;
    profile: typeof profile;
    semantic?: SemanticOptions;
    policyUrl?: string;
    sourceUrl?: string;
    vectorLimits: VectorLimits | undefined;
    listening: boolean;
    locked: boolean;
    released: boolean;
    vectorsClosed: boolean;
    exitCode: number;
    logs: string[];
    errors: string[];
    lookups: string[];
  } = {
    env: {
      ...(withProfile ? { JVC_SEMANTIC_PROFILE: profileId(profile) } : {}),
      ...(requested === undefined ? {} : { JVC_SEMANTIC_ROUTE: requested }),
      ...environment,
    },
    profile,
    vectorLimits: undefined,
    listening: false,
    locked: false,
    released: false,
    vectorsClosed: false,
    exitCode: 0,
    logs: [],
    errors: [],
    lookups: [],
  };
  const key = `__semanticHostConfig${sequence++}`;
  const globals = globalThis as unknown as Record<string, unknown>;
  globals[key] = state;
  const source = await readFile(
    new URL("../src/main.ts", import.meta.url),
    "utf8",
  );
  // Bundle the shipped entry point. Replace only host boundaries, never route logic.
  const output = await build({
    stdin: {
      contents: source,
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      sourcefile: "main.ts",
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    define: {
      process: `globalThis.${key}.process`,
      console: `globalThis.${key}.console`,
      "import.meta.url": JSON.stringify(
        new URL("../src/main.ts", import.meta.url).href,
      ),
    },
    plugins: [
      {
        name: "mock-host-boundaries",
        setup(builder) {
          builder.onResolve({ filter: /./ }, (args) => {
            if (args.path === "./lifecycle.ts") return undefined;
            if (
              args.path.endsWith("/host.ts") ||
              args.path.endsWith("/inference.ts") ||
              args.path.endsWith("/event-loop.ts") ||
              args.path.endsWith("/semantic/profile.ts")
            )
              return {
                path: new URL(args.path, new URL("../src/", import.meta.url))
                  .href,
                external: true,
              };
            if (["node:crypto", "node:path", "node:stream", "node:fs", "node:sqlite"].includes(args.path))
              return { path: args.path, external: true };
            return { path: "host-mocks", namespace: "mock" };
          });
          builder.onLoad({ filter: /./, namespace: "mock" }, () => ({
            contents: `
const state = globalThis[${JSON.stringify(key)}];
state.process = {
  env: state.env,
  get exitCode() { return state.exitCode; },
  set exitCode(v) { state.exitCode = v; },
  once() {},
  off() {},
};
state.console = {
  log(line) { state.logs.push(String(line)); },
  warn(line) { state.errors.push(String(line)); },
  error(line) { state.errors.push(String(line)); },
};
export const BROWSER_HEADERS = {};
export const initializeCore = async () => {};
export const coreCheckpointVersion = () => "mock";
export const readFile = async () => new Uint8Array();
export const stat = async () => {};
export const trustedProxyAddresses = () => [];
export const nodeAssistance = () => ({});
export const durableDirectory = async () => {};
export const lockDataDirectory = async () => {
  state.locked = true;
  return async () => { state.released = true; };
};
export const readLoadedView = async () => undefined;
export const checkLoadedView = async () => {};
export const removeRefusedBodies = async () => {};
export const stateTraversalLimit = () => undefined;
export const MAX_RATE_SETTING = 100000;
export const POLICY_FILE = "local-policy.json";
export const watchLocalPolicy = () => ({
  current: () => ({ writes: "open", refusedKeys: new Set(), refusedBodies: new Set() }),
  firstLoad: async () => {},
  refresh: async () => {},
  close: () => {},
});
export const shutdownHost = async () => {};
export const sendResponseBody = async () => {};
class Resource { close() {} }
export class SqliteCoordinator extends Resource {
  async ensureDerivedFormat() {}
  async discardAbandonedVerifiedRecordStages() {}
}
export class SqliteAssistanceBudgetStore extends Resource {}
export class NodeEvaluationRuntime extends Resource {}
export class NodePatternScanner extends Resource {}
export class NodeVectorScanner extends Resource {}
export class FileObjectStore extends Resource {}
export class FilePartStore extends Resource {}
export class FileCheckpointStore extends Resource {}
export const semanticVectorLimits = () => {
  const limits = {};
  for (const [name, key] of [
    ["JVC_SEMANTIC_STORE_ASSOCIATIONS", "associations"],
    ["JVC_SEMANTIC_STORE_VECTORS", "vectors"],
    ["JVC_SEMANTIC_STORE_BYTES", "bytes"],
  ]) {
    if (state.env[name] === undefined) continue;
    limits[key] = Number(state.env[name]);
  }
  return limits;
};
export class UnsupportedVectorStoreError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnsupportedVectorStoreError";
  }
}
export class SqliteVectorStore extends Resource {
  queryCache = {};
  constructor(path, limits) {
    super();
    state.vectorLimits = limits;
    if (state.env.JVC_TEST_VECTOR_LAYOUT === "unsupported")
      throw new UnsupportedVectorStoreError("The meaning index has no layout version. This program will not change it. Meaning search stays off.");
    if (state.env.JVC_TEST_VECTOR_LAYOUT === "broken")
      throw new Error("The meaning index database cannot be read.");
  }
  async storedProfile(id) { state.lookups.push(id); return state.profile; }
  close() { state.vectorsClosed = true; }
}
export class DictionaryService {
  constructor(objects, coordinator, options) {
    state.semantic = options.semantic;
    state.policyUrl = options.policyUrl;
    state.sourceUrl = options.sourceUrl;
  }
  async initialize() {}
}
export const createServer = () => ({
  listening: false,
  address: () => ({ address: "127.0.0.1", family: "IPv4", port: 8789 }),
  once() {},
  off() {},
  closeIdleConnections() {},
  closeAllConnections() {},
  listen(_port, _host, cb) {
    this.listening = true;
    state.listening = true;
    cb?.();
  },
  close(cb) {
    this.listening = false;
    state.listening = false;
    cb?.();
  },
});`,
            loader: "js",
          }));
        },
      },
    ],
  });
  let error: unknown;
  try {
    await import(
      `data:text/javascript;base64,${Buffer.from(output.outputFiles[0].text).toString("base64")}`
    );
  } catch (failure) {
    error = failure;
  } finally {
    delete globals[key];
  }
  return { ...state, error };
}

for (const stored of ["nebius", "siliconflow/fp8", "deepinfra/us"] as const) {
  for (const requested of [
    undefined,
    "nebius",
    "siliconflow/fp8",
    "deepinfra/us",
  ] as const) {
    test(`Node host configures ${requested ?? "default"} for ${stored}`, async () => {
      const result = await startHost(stored, requested);
      const shared = stored !== "deepinfra/us";
      const expected =
        requested === undefined
          ? shared
            ? "siliconflow/fp8"
            : "deepinfra/us"
          : (requested === "deepinfra/us") !== !shared
            ? null
            : requested;
      if (expected === null) {
        assert.equal(result.error, undefined);
        assert.equal(result.exitCode, 1);
        assert.equal(result.errors.length, 1);
        assert.deepEqual(JSON.parse(result.errors[0]), {
          event: "startup_failed",
          message:
            "JVC_SEMANTIC_ROUTE is incompatible with JVC_SEMANTIC_PROFILE.",
        });
        assert.equal(result.listening, false);
        assert.equal(result.vectorsClosed, true);
        assert.equal(result.locked, true);
        assert.equal(result.released, true);
      } else {
        assert.equal(result.error, undefined);
        assert.equal(result.exitCode, 0);
        assert.equal(result.listening, true);
        assert.equal(result.semantic?.route, requested);
        assert.equal(result.semantic?.profile, profileId(result.profile));
        assert.equal(
          qwenRequestRoute(result.profile, result.semantic?.route),
          expected,
        );
      }
      assert.deepEqual(
        result.lookups,
        requested === undefined ? [] : [profileId(result.profile)],
      );
    });
  }
}

for (const route of ["unknown", "", "Nebius", "nebius "]) {
  test(`Node host rejects invalid route ${JSON.stringify(route)}`, async () => {
    const result = await startHost("nebius", route);
    assert.match(
      String(result.error),
      /JVC_SEMANTIC_ROUTE must be nebius, siliconflow\/fp8, or deepinfra\/us/,
    );
    assert.equal(result.listening, false);
    assert.equal(result.locked, false);
    assert.equal(result.released, false);
    assert.deepEqual(result.lookups, []);
  });
}

test("Node host requires a profile for an explicit route", async () => {
  const result = await startHost("nebius", "nebius", false);
  assert.match(
    String(result.error),
    /JVC_SEMANTIC_ROUTE requires JVC_SEMANTIC_PROFILE/,
  );
  assert.equal(result.listening, false);
  assert.equal(result.locked, false);
  assert.equal(result.released, false);
});

test("an unsupported meaning index leaves search off and the server starts", async () => {
  const result = await startHost("nebius", undefined, true, {
    JVC_TEST_VECTOR_LAYOUT: "unsupported",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.exitCode, 0);
  assert.equal(result.listening, true);
  assert.equal(result.semantic, undefined);
  assert.equal(result.vectorsClosed, false);
  assert.equal(result.locked, true);
  assert.equal(result.released, false);
  assert.deepEqual(result.lookups, []);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(JSON.parse(result.errors[0]), {
    event: "semantic_index_unavailable",
    message:
      "The meaning index has no layout version. This program will not change it. Meaning search stays off.",
  });
});

test("a broken meaning index still stops the server", async () => {
  const result = await startHost("nebius", undefined, true, {
    JVC_TEST_VECTOR_LAYOUT: "broken",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.exitCode, 1);
  assert.equal(result.listening, false);
  assert.equal(result.semantic, undefined);
  assert.equal(result.vectorsClosed, false);
  assert.deepEqual(JSON.parse(result.errors[0]), {
    event: "startup_failed",
    message: "The meaning index database cannot be read.",
  });
});

test("Node host keeps semantic search disabled without a profile or route", async () => {
  const result = await startHost("nebius", undefined, false);
  assert.equal(result.error, undefined);
  assert.equal(result.listening, true);
  assert.equal(result.semantic, undefined);
  assert.deepEqual(result.lookups, []);
});

test("semantic-store quotas stay off when omitted", async () => {
  assert.deepEqual(semanticVectorLimits({}), {});
  const result = await startHost("nebius", undefined, true);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.vectorLimits, {});
});

test("Node host passes configured semantic-store quotas to the store", async () => {
  const environment = {
    JVC_SEMANTIC_STORE_ASSOCIATIONS: "400001",
    JVC_SEMANTIC_STORE_VECTORS: "200002",
    JVC_SEMANTIC_STORE_BYTES: "3000000003",
  };
  const expected = {
    associations: 400001,
    vectors: 200002,
    bytes: 3000000003,
  };
  assert.deepEqual(semanticVectorLimits(environment), expected);
  const result = await startHost("nebius", undefined, true, environment);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.vectorLimits, expected);
});

for (const name of [
  "JVC_SEMANTIC_STORE_ASSOCIATIONS",
  "JVC_SEMANTIC_STORE_VECTORS",
  "JVC_SEMANTIC_STORE_BYTES",
] as const) {
  for (const value of ["", "0", "-1", "1.5", " 1", "9007199254740992"]) {
    test(`semantic-store configuration rejects ${name}=${JSON.stringify(value)}`, () => {
      assert.throws(
        () => semanticVectorLimits({ [name]: value }),
        new RegExp(`${name} must be a positive safe integer`),
      );
    });
  }
}

test("Node host uses default source and policy URLs when omitted", async () => {
  const result = await startHost("nebius", undefined, false);
  assert.equal(result.error, undefined);
  assert.equal(result.listening, true);
  assert.equal(
    result.policyUrl,
    "https://example.invalid/jbovlacku-prototype-policy",
  );
  assert.equal(result.sourceUrl, "https://github.com/int19h/jbovlacku");
});

test("Node host passes configured JVC_SOURCE_URL and JVC_POLICY_URL to DictionaryService", async () => {
  const result = await startHost("nebius", undefined, false, {
    JVC_POLICY_URL: "https://policy.example.org/rules",
    JVC_SOURCE_URL: "https://git.example.org/jbovlacku/tree/v0.1.0",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.listening, true);
  assert.equal(result.policyUrl, "https://policy.example.org/rules");
  assert.equal(
    result.sourceUrl,
    "https://git.example.org/jbovlacku/tree/v0.1.0",
  );
});

for (const name of ["JVC_SOURCE_URL", "JVC_POLICY_URL"] as const) {
  for (const invalid of [
    "",
    "http://git.example.org/jbovlacku",
    "javascript:alert(1)",
    "https:git.example.org/jbovlacku",
    "/relative/path",
    "https://token@git.example.org/jbovlacku",
    " https://git.example.org/jbovlacku",
  ]) {
    test(`Node host rejects ${name}=${JSON.stringify(invalid)}`, async () => {
      const result = await startHost("nebius", undefined, false, {
        [name]: invalid,
      });
      assert.match(
        String(result.error),
        new RegExp(`${name} must be an absolute HTTPS URL without credentials`),
      );
      assert.equal(result.listening, false);
      assert.equal(result.released, false);
    });
  }
}
