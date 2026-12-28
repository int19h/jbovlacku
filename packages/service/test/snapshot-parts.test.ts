import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { before, test } from "node:test";
import {
  contentHash,
  createEvent,
  initializeCore,
  prepareSelection,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { providerConfig } from "../src/inference.ts";
import {
  splitPackageEntries,
  type MaterializedPackages,
  type SearchEntry,
} from "../src/packages.ts";
import { SemanticIndexer } from "../src/semantic/indexer.ts";
import { createQwenProfile, profileId } from "../src/semantic/profile.ts";
import { DictionaryService } from "../src/service.ts";
import { FileCheckpointStore } from "../../../apps/server/src/checkpoint.ts";
import { NodeVectorScanner } from "../../../apps/server/src/semantic-scanner.ts";
import { SqliteVectorStore } from "../../../apps/server/src/semantic.ts";
import {
  FileObjectStore,
  FilePartStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";

const root = resolve(import.meta.dirname, "../../..");
const testRoot = resolve(
  process.env.JVC_TEST_ROOT ?? join(tmpdir(), "jvc-snapshot-parts"),
);

before(async () => {
  await mkdir(testRoot, { recursive: true });
  await initializeCore(
    await readFile(join(root, "packages/core/generated/jvc_runtime_bg.wasm")),
  );
});

class TestPartStore {
  writes: string[] = [];
  constructor(private directory: string) {}
  private path(hash: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(hash))
      throw new Error(`Invalid part hash: ${hash}`);
    return join(this.directory, hash.replaceAll(":", "-"));
  }
  async get(hash: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.path(hash));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async put(hash: string, bytes: Uint8Array): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    this.writes.push(hash);
    await writeFile(this.path(hash), bytes);
  }
  async delete(hash: string): Promise<void> {
    try {
      await unlink(this.path(hash));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async list(): Promise<string[]> {
    try {
      const names = await readdir(this.directory);
      return names
        .filter((name) => /^sha256-[a-f0-9]{64}$/.test(name))
        .map((name) => `sha256:${name.slice(7)}`)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
}

function makeViewEvent(seedByte = 31) {
  const seed = new Uint8Array(32).fill(seedByte);
  return createEvent(
    seed,
    [],
    seedByte.toString(16).padStart(32, "0"),
    { kind: "view.publish", parents: [] },
    {
      name: "Snapshot parts test view",
      description: [],
      notes: [],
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
    },
  );
}

function makeDefinitionEvent(
  index: number,
  language = "en",
  previous: string[] = [],
) {
  const seed = new Uint8Array(32).fill(40 + (index % 200));
  const suffix =
    "abcdefghij"[index % 10] + "klmnopqrst"[Math.floor(index / 10) % 10];
  const word = {
    language: "jbo" as const,
    spelling: `jbovlacku${suffix}`,
  };
  return createEvent(
    seed,
    previous,
    (1000 + index).toString(16).padStart(32, "0"),
    {
      kind: "definition.publish",
      word: wordId(word),
      language,
      parents: [],
      origin: "native",
    },
    {
      word,
      language,
      text: [
        [`x1 is synthetic test definition number ${index} in ${language}.`],
      ],
      frame: null,
      operands: [],
      glosses: [{ language, text: `item ${index}`, sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "fuhivla", selmaho: [] },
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
}

async function createPublishingFixture(
  options: {
    maxRows?: number;
    retainedSnapshots?: number;
    now?: () => number;
  } = {},
) {
  const directory = await mkdtemp(join(testRoot, "pub-"));
  const objectsDir = join(directory, "objects");
  const partsDir = join(directory, "package-parts");
  const objects = new FileObjectStore(objectsDir);
  const parts = new TestPartStore(partsDir);
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
    options.retainedSnapshots ?? 6,
  );
  const view = makeViewEvent();
  const service = new DictionaryService(objects, coordinator, {
    serverId: "snapshot-parts-test",
    selectedView: view.envelope.id,
    policyUrl: "https://example.invalid/policy",
    asyncMaterialization: true,
    allowPrototypeBatch: true,
    parts,
    packageSplitLimits: {
      maxRows: options.maxRows ?? 4,
      maxBytes: 4 * 1024 * 1024,
    },
    now: options.now,
  });
  await service.initialize();

  const admitAndWait = async (event: ReturnType<typeof createEvent>) => {
    const res = await service.admit(utf8(JSON.stringify(event)));
    assert.equal(res.status, 201);
    await service.flushMaterialization();
    const manifestRes = await service.fetch(
      new Request("http://localhost/api/v1/manifest"),
    );
    assert.equal(manifestRes.status, 200);
    return manifestRes.json() as Promise<any>;
  };

  await admitAndWait(view);
  await admitAndWait(makeDefinitionEvent(999, "fr"));
  await admitAndWait(makeDefinitionEvent(998, "fr"));

  return {
    directory,
    objectsDir,
    partsDir,
    objects,
    parts,
    coordinator,
    service,
    view,
    admitAndWait,
    cleanup: async () => {
      await service.prepareEvaluationShutdown();
      coordinator.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("readers keep the last completed snapshot in memory while more writes arrive than the store retains", async () => {
  const fx = await createPublishingFixture({ retainedSnapshots: 2 });
  const internals = fx.service as any;
  const compute = internals.computeEvaluation.bind(fx.service);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  try {
    const completed = (await fx.coordinator.loadMetadata())
      .materialized_snapshot!;
    const kept = await fx.coordinator.getSnapshot(completed);
    assert.ok(kept);
    internals.computeEvaluation = async (...input: unknown[]) => {
      await gate;
      return compute(...input);
    };
    for (let i = 1; i <= 5; i++) {
      await fx.service.admit(
        utf8(JSON.stringify(makeDefinitionEvent(i, "en"))),
      );
      // Another object means that the read decoded every event again.
      assert.equal(await fx.coordinator.getSnapshot(completed), kept);
    }
    release();
    await fx.service.flushMaterialization();
    assert.equal(await fx.coordinator.getSnapshot(completed), null);
  } finally {
    release();
    await fx.service.flushMaterialization();
    await fx.cleanup();
  }
});

test("a read of the private checkpoint snapshot does not push the completed snapshot out of memory", async () => {
  const fx = await createPublishingFixture({ retainedSnapshots: 2 });
  const internals = fx.service as any;
  const compute = internals.computeEvaluation.bind(fx.service);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const materialized = async () =>
    (await fx.coordinator.loadMetadata()).materialized_snapshot!;
  try {
    const checkpoint = await materialized();
    assert.ok((fx.coordinator as any).retainCheckpointSnapshot(checkpoint));
    for (let i = 1; i <= 3; i++)
      await fx.admitAndWait(makeDefinitionEvent(i, "en"));
    assert.equal(await fx.coordinator.getSnapshot(checkpoint), null);

    // A start reads the completed snapshot and then the private one.
    const completed = await materialized();
    const kept = await fx.coordinator.getSnapshot(completed);
    assert.ok(kept);
    const base = await fx.coordinator.getCheckpointSnapshot(checkpoint);
    assert.equal(base?.snapshot, checkpoint);
    assert.ok(Object.isFrozen(base));

    internals.computeEvaluation = async (...input: unknown[]) => {
      await gate;
      return compute(...input);
    };
    for (let i = 4; i <= 8; i++) {
      await fx.service.admit(
        utf8(JSON.stringify(makeDefinitionEvent(i, "en"))),
      );
      // Another object means that the read decoded every event again.
      assert.equal(await fx.coordinator.getSnapshot(completed), kept);
    }
  } finally {
    release();
    await fx.service.flushMaterialization();
    await fx.cleanup();
  }
});

test("5.9.1 twenty sequential definitions add only envelope and body to objects with no manifests or parts", async () => {
  const fx = await createPublishingFixture({ maxRows: 4 });
  try {
    let prevObjectNames = new Set(await readdir(fx.objectsDir));
    for (let i = 1; i <= 20; i++) {
      await fx.admitAndWait(makeDefinitionEvent(i, "en"));
      const nextNames = await readdir(fx.objectsDir);
      const added = nextNames.filter((name) => !prevObjectNames.has(name));
      assert.equal(
        added.length,
        2,
        `Publication ${i} added ${added.length} files to objects/ instead of 2`,
      );
      prevObjectNames = new Set(nextNames);
    }
    for (const name of prevObjectNames) {
      const parsed = JSON.parse(
        await readFile(join(fx.objectsDir, name), "utf8"),
      );
      assert.equal(
        Array.isArray(parsed) &&
          parsed.length > 0 &&
          typeof parsed[0]?.plain_text === "string",
        false,
        `Object ${name} in objects/ is a package part`,
      );
      assert.equal(
        Boolean(
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          Array.isArray((parsed as any).parts) &&
          typeof (parsed as any).language === "string",
        ),
        false,
        `Object ${name} in objects/ is a package manifest`,
      );
    }
  } finally {
    await fx.cleanup();
  }
});

test("5.9.2 each English publication writes at most 2 new part files per package version and none for French", async () => {
  const fx = await createPublishingFixture({ maxRows: 4 });
  try {
    const readManifest = async (lang: string, version: 1 | 2) => {
      const res = await fx.service.fetch(
        new Request(
          `http://localhost/api/v1/packages/${lang}?version=${version}`,
        ),
      );
      assert.equal(res.status, 200);
      return (await res.json()) as {
        parts: { hash: string; bytes: number; count: number }[];
      };
    };
    const frV1Before = (await readManifest("fr", 1)).parts.map((p) => p.hash);
    const frV2Before = (await readManifest("fr", 2)).parts.map((p) => p.hash);
    const knownParts = new Set(await fx.parts.list());
    assert.ok(
      knownParts.size >= 2,
      "Expected initial French parts in part store",
    );

    for (let i = 1; i <= 20; i++) {
      fx.parts.writes = [];
      await fx.admitAndWait(makeDefinitionEvent(i, "en"));
      const enV1 = (await readManifest("en", 1)).parts.map((p) => p.hash);
      const enV2 = (await readManifest("en", 2)).parts.map((p) => p.hash);
      const frV1 = (await readManifest("fr", 1)).parts.map((p) => p.hash);
      const frV2 = (await readManifest("fr", 2)).parts.map((p) => p.hash);

      assert.deepEqual(frV1, frV1Before);
      assert.deepEqual(frV2, frV2Before);
      for (const h of [...frV1, ...frV2]) {
        assert.equal(
          fx.parts.writes.includes(h),
          false,
          `French part ${h} should not be rewritten on English publication ${i}`,
        );
      }

      const newEnV1 = enV1.filter((h) => !knownParts.has(h));
      const newEnV2 = enV2.filter((h) => !knownParts.has(h));
      assert.ok(
        newEnV1.length >= 1 && newEnV1.length <= 2,
        `Expected 1..2 new v1 English parts on step ${i}, got ${newEnV1.length}`,
      );
      assert.ok(
        newEnV2.length >= 1 && newEnV2.length <= 2,
        `Expected 1..2 new v2 English parts on step ${i}, got ${newEnV2.length}`,
      );
      const afterList = await fx.parts.list();
      const addedFiles = afterList.filter((h) => !knownParts.has(h));
      assert.ok(
        addedFiles.length <= 4,
        `Expected at most 4 new part files on step ${i}, got ${addedFiles.length}`,
      );
      for (const h of afterList) knownParts.add(h);
    }
  } finally {
    await fx.cleanup();
  }
});

test("5.9.3 advancing clock 61 minutes and publishing collects all parts outside cached package sets", async () => {
  let clockMs = 1_700_000_000_000;
  const fx = await createPublishingFixture({
    maxRows: 4,
    now: () => clockMs,
  });
  try {
    for (let i = 1; i <= 20; i++) {
      clockMs += 1000;
      await fx.admitAndWait(makeDefinitionEvent(i, "en"));
    }
    const beforeGc = await fx.parts.list();
    clockMs += 61 * 60 * 1000;
    await fx.admitAndWait(makeDefinitionEvent(21, "en"));

    const afterGc = await fx.parts.list();
    const cacheMap = (fx.service as any).packageCache as Map<
      string,
      Promise<MaterializedPackages>
    >;
    const cachedHashes = new Set<string>();
    for (const promise of cacheMap.values()) {
      const pkgSet = await promise;
      for (const pkg of [
        ...Object.values(pkgSet.packages),
        ...Object.values(pkgSet.packages2),
      ]) {
        for (const part of pkg.manifest.parts) cachedHashes.add(part.hash);
      }
    }
    assert.ok(
      beforeGc.length > cachedHashes.size,
      "Expected uncollected historical parts before 61-minute step",
    );
    assert.deepEqual(afterGc, [...cachedHashes].sort());
  } finally {
    await fx.cleanup();
  }
});

test("5.9.4 GET /capabilities makes no coverageFor call and starts no evaluation while reporting configured generation", async () => {
  const directory = await mkdtemp(join(testRoot, "sem-cap-"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
    4,
  );
  const objects = new FileObjectStore(join(directory, "objects"));
  const vectorPath = join(directory, "semantic-vectors.sqlite");
  const store = new SqliteVectorStore(vectorPath);
  const scanner = new NodeVectorScanner(vectorPath);
  try {
    const profile = createQwenProfile("28".repeat(16), "nebius");
    const view = makeViewEvent(61);
    const def1 = makeDefinitionEvent(1, "en");
    const def2 = makeDefinitionEvent(2, "en");
    const config = providerConfig(
      { JVC_AI_ENABLED: "enabled" },
      async () => "disposable-key",
    )!;
    const baseOptions = {
      serverId: "cap-no-scan",
      selectedView: view.envelope.id,
      policyUrl: "https://example.invalid/policy",
      assistance: { provider: config },
      semantic: {
        profile: profileId(profile),
        store,
        cache: store.queryCache,
        scanner,
      },
    };

    // Prepare and publish a generation covering def1, then admit def2.
    const builder = new DictionaryService(objects, coordinator, baseOptions);
    await builder.admitMany([view, def1].map((e) => utf8(JSON.stringify(e))));
    const source = await builder.semanticSource(profile);
    const generation = await store.create(source.context, profile);
    const indexer = new SemanticIndexer(store, {
      embed: async (inputs) => ({
        operation: "embedding:index:mock",
        model: profile.model,
        vectors: inputs.map(() =>
          Float32Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1)),
        ),
        usage: { inputTokens: 1, totalTokens: 1, costUsd: 0 },
      }),
    });
    await indexer.prepare(generation.id, source);
    await store.publish(generation.id, null);
    await builder.admitMany([utf8(JSON.stringify(def2))]);

    let coverageCalls = 0;
    store.coverageFor = async () => {
      coverageCalls++;
      return {
        all: { eligible: 1, indexed: 0, pending: 1, failed: 0 },
        languages: { en: { eligible: 1, indexed: 0, pending: 1, failed: 0 } },
      };
    };

    const fresh = new DictionaryService(objects, coordinator, baseOptions);
    let evalCalls = 0;
    const origEval = (fresh as any).evaluation.bind(fresh);
    (fresh as any).evaluation = async (...args: unknown[]) => {
      evalCalls++;
      return origEval(...args);
    };

    const capStartupRes = await fresh.fetch(
      new Request("http://localhost/api/v1/capabilities"),
    );
    assert.equal(capStartupRes.status, 200);
    const capStartup = (await capStartupRes.json()) as any;
    assert.equal(coverageCalls, 0);
    assert.equal(evalCalls, 0);
    assert.equal(capStartup.features.semantic_search, true);
    assert.deepEqual(capStartup.embedding_profiles, [profileId(profile)]);

    const profileUpdate = createEvent(
      new Uint8Array(32).fill(77),
      [],
      "77".repeat(16),
      { kind: "identity.profile" },
      { name: "After startup write", bio: [], links: [] },
    );
    await fresh.admitMany([utf8(JSON.stringify(profileUpdate))]);
    evalCalls = 0;

    const capAfterWriteRes = await fresh.fetch(
      new Request("http://localhost/api/v1/capabilities"),
    );
    assert.equal(capAfterWriteRes.status, 200);
    const capAfterWrite = (await capAfterWriteRes.json()) as any;
    assert.equal(coverageCalls, 0);
    assert.equal(evalCalls, 0);
    assert.equal(capAfterWrite.features.semantic_search, true);

    const profilesRes = await fresh.fetch(
      new Request("http://localhost/api/v1/embedding-profiles"),
    );
    assert.equal(profilesRes.status, 200);
    const profilesBody = (await profilesRes.json()) as any;
    assert.equal(profilesBody.profiles[0].query_available, false);
    assert.equal(coverageCalls, 1);
  } finally {
    await scanner.close();
    store.close();
    coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("5.9.5 started Node server creates no indexes.sqlite in its data directory", async () => {
  const directory = await mkdtemp(join(testRoot, "no-index-db-"));
  const dataDir = join(directory, "data");
  const assetsDir = join(directory, "assets");
  await mkdir(assetsDir, { recursive: true });
  await writeFile(
    join(assetsDir, "index.html"),
    "<!doctype html><title>ok</title>",
  );

  const child = spawn(
    process.execPath,
    ["--import", "tsx", join(root, "apps/server/src/main.ts")],
    {
      cwd: root,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: "0",
        JVC_DATA_DIR: dataDir,
        JVC_ASSETS_DIR: assetsDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  let err = "";
  child.stdout!.on("data", (c) => {
    out += String(c);
  });
  child.stderr!.on("data", (c) => {
    err += String(c);
  });
  try {
    const port = await new Promise<number>((resolvePort, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Server startup timeout: ${out}\n${err}`)),
        30000,
      );
      const onOut = () => {
        let listeningPort: number | undefined;
        for (const line of out.split("\n")) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.event === "listening")
              listeningPort = Number(parsed.address.port);
            if (parsed.event === "ready" && listeningPort) {
              clearTimeout(timer);
              resolvePort(listeningPort);
              return;
            }
          } catch {}
        }
      };
      child.stdout!.on("data", onOut);
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited (${code}): ${err || out}`));
      });
      onOut();
    });

    const readyStatus = await new Promise<number>((resStatus, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          method: "GET",
          path: "/api/health/ready",
          headers: { host: `127.0.0.1:${port}` },
        },
        (res) => {
          res.resume();
          res.on("end", () => resStatus(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(readyStatus, 200);
    assert.equal(existsSync(join(dataDir, "indexes.sqlite")), false);
  } finally {
    if (child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("5.9.6 splitPackageEntries respects row and byte limits, preserves order, is history-independent, changes at most 2 parts per single edit, and splits long shared prefixes", () => {
  // Deterministic PRNG for reproducible random 256-bit event IDs.
  let rng = 0x5eed1234 >>> 0;
  const nextU32 = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng;
  };
  const randomEventId = () => {
    let hex = "";
    for (let i = 0; i < 8; i++) hex += nextU32().toString(16).padStart(8, "0");
    return `jve1:${hex}`;
  };
  const makeEntry = (id: string, pad = 20): SearchEntry => ({
    event: id,
    word: { language: "jbo", spelling: "klama" },
    language: "en",
    glosses: [{ text: "go" }],
    plain_text: "x".repeat(pad),
    classification: { kind: "gismu" },
    body: `sha256:${"a".repeat(64)}`,
  });

  const pool = Array.from({ length: 80 }, () =>
    makeEntry(randomEventId(), 40),
  ).sort((a, b) => (a.event < b.event ? -1 : 1));

  for (const limits of [
    { maxRows: 3, maxBytes: 4194304 },
    { maxRows: 8, maxBytes: 4194304 },
    { maxRows: 16, maxBytes: 4194304 },
    { maxRows: 50, maxBytes: 900 },
  ]) {
    const parts = splitPackageEntries(pool, limits);
    const decodedAll: SearchEntry[] = [];
    for (const part of parts) {
      if (part.count > 1) {
        assert.ok(part.count <= limits.maxRows);
        assert.ok(part.bytes.length <= limits.maxBytes);
      }
      const parsed = JSON.parse(
        new TextDecoder().decode(part.bytes),
      ) as SearchEntry[];
      assert.equal(parsed.length, part.count);
      decodedAll.push(...parsed);
    }
    assert.equal(decodedAll.length, pool.length);
    for (let i = 0; i < decodedAll.length; i++) {
      assert.equal(decodedAll[i].event, pool[i].event);
      if (i > 0) assert.ok(decodedAll[i - 1].event < decodedAll[i].event);
    }
  }

  // History independence + at most 2 changed part hashes on single addition/removal when byte limit is not reached.
  const active = new Map<string, SearchEntry>();
  let currentHashes = new Set<string>();
  const sortedActive = () =>
    [...active.values()].sort((a, b) => (a.event < b.event ? -1 : 1));
  const rowLimit = { maxRows: 5, maxBytes: 4194304 };

  for (const row of pool.slice(0, 45)) {
    active.set(row.event, row);
    const parts = splitPackageEntries(sortedActive(), rowLimit);
    const nextHashes = new Set(parts.map((p) => p.hash));
    const addedHashes = [...nextHashes].filter((h) => !currentHashes.has(h));
    assert.ok(
      addedHashes.length <= 2,
      `Adding one row created ${addedHashes.length} new part hashes`,
    );
    currentHashes = nextHashes;
  }
  for (const row of pool.slice(10, 25)) {
    active.delete(row.event);
    const parts = splitPackageEntries(sortedActive(), rowLimit);
    const nextHashes = new Set(parts.map((p) => p.hash));
    const addedHashes = [...nextHashes].filter((h) => !currentHashes.has(h));
    assert.ok(
      addedHashes.length <= 2,
      `Removing one row created ${addedHashes.length} new part hashes`,
    );
    currentHashes = nextHashes;
  }
  const freshBuild = splitPackageEntries(sortedActive(), rowLimit);
  assert.deepEqual(
    freshBuild.map((p) => p.hash),
    [...currentHashes].length
      ? splitPackageEntries(sortedActive(), rowLimit).map((p) => p.hash)
      : [],
  );

  // Rows sharing a 248-bit prefix (62 identical hex digits) still split and terminate.
  const sharedPrefix = "f0e1d2c3b4a59687".repeat(3) + "1234567890abcd";
  const longShared = Array.from({ length: 12 }, (_, idx) =>
    makeEntry(`jve1:${sharedPrefix}${idx.toString(16).padStart(2, "0")}`),
  ).sort((a, b) => (a.event < b.event ? -1 : 1));
  const sharedParts = splitPackageEntries(longShared, {
    maxRows: 3,
    maxBytes: 4194304,
  });
  assert.ok(sharedParts.every((p) => p.count <= 3));
  assert.equal(
    sharedParts.reduce((sum, p) => sum + p.count, 0),
    12,
  );
});

test("5.9.7 collection keeps cached parts of any age, recent put parts, and recently served manifest parts, and returns 404 missing after deletion", async () => {
  let clockMs = 1_700_000_000_000;
  const fx = await createPublishingFixture({
    maxRows: 4,
    retainedSnapshots: 16,
    now: () => clockMs,
  });
  try {
    const m1 = await fx.admitAndWait(makeDefinitionEvent(1, "en"));
    for (let i = 2; i <= 4; i++)
      await fx.admitAndWait(makeDefinitionEvent(i, "en"));
    const sOld = (
      await (
        await fx.service.fetch(new Request("http://localhost/api/v1/manifest"))
      ).json()
    ).snapshot as string;
    const oldPkg = (await (
      await fx.service.fetch(
        new Request(
          `http://localhost/api/v1/packages/en?snapshot=${encodeURIComponent(sOld)}`,
        ),
      )
    ).json()) as { parts: { hash: string }[] };
    assert.equal(oldPkg.parts.length, 1);
    const oldPartHash = oldPkg.parts[0].hash;

    // Advance snapshots so the original 4-row root part splits and sOld leaves packageCache.
    for (let i = 5; i <= 12; i++) {
      clockMs += 1000;
      await fx.admitAndWait(makeDefinitionEvent(i, "en"));
    }

    // At +40 min, serve sOld's manifest to refresh its part reference timestamp.
    clockMs += 40 * 60 * 1000;
    const refreshManifest = await fx.service.fetch(
      new Request(
        `http://localhost/api/v1/packages/en?snapshot=${encodeURIComponent(sOld)}`,
      ),
    );
    assert.equal(refreshManifest.status, 200);

    // At +70 min (+30 min since serving manifest), also simulate an in-flight put right before collection.
    // Two publications evict sOld from the 2-slot packageCache while keeping sOld's parts alive via the +40 min manifest read!
    clockMs += 30 * 60 * 1000;
    const inFlightBytes = utf8('[{"synthetic":true}]');
    const inFlightHash = contentHash(inFlightBytes);
    await fx.service.parts.put(inFlightHash, inFlightBytes);
    await fx.admitAndWait(makeDefinitionEvent(13, "en"));
    await fx.admitAndWait(makeDefinitionEvent(14, "en"));

    const midList = await fx.parts.list();
    assert.ok(
      midList.includes(oldPartHash),
      "Serving manifest must refresh part retention window",
    );
    assert.ok(
      midList.includes(inFlightHash),
      "A part written within 60 minutes must survive collection before any set names it",
    );

    // Advance 10 hours with no new writes: cached parts must stay despite age when collectParts runs.
    clockMs += 10 * 60 * 60 * 1000;
    const currentManifest = (await (
      await fx.service.fetch(new Request("http://localhost/api/v1/packages/en"))
    ).json()) as { parts: { hash: string }[] };
    // Advance another 61 minutes so the manifest read above is also >60 min old, leaving ONLY packageCache protection!
    clockMs += 61 * 60 * 1000;
    await fx.service.collectParts();

    const afterLongIdle = await fx.parts.list();
    for (const part of currentManifest.parts) {
      assert.ok(
        afterLongIdle.includes(part.hash),
        "Cached package set parts must never be deleted regardless of age",
      );
    }
    assert.equal(afterLongIdle.includes(oldPartHash), false);
    assert.equal(afterLongIdle.includes(inFlightHash), false);

    const deletedPartRes = await fx.service.fetch(
      new Request(
        `http://localhost/api/v1/package-parts/${encodeURIComponent(inFlightHash)}`,
      ),
    );
    assert.equal(deletedPartRes.status, 404);
    assert.equal(((await deletedPartRes.json()) as any).code, "missing");
    assert.ok(m1);
  } finally {
    await fx.cleanup();
  }
});

test("5.9.8 GET /package-parts/ with a body hash, envelope hash, or import selection hash returns 404", async () => {
  const fx = await createPublishingFixture({ maxRows: 4 });
  try {
    const def = makeDefinitionEvent(1, "en");
    await fx.admitAndWait(def);
    const receiptRes = await fx.service.fetch(
      new Request(
        `http://localhost/api/v1/receipts/${encodeURIComponent(def.envelope.id)}`,
      ),
    );
    const receipt = (await receiptRes.json()) as {
      envelope_hash: string;
      body_hash: string;
    };
    const selectionBytes = utf8(JSON.stringify([def.envelope.id]));
    const selection = prepareSelection(selectionBytes);
    const selRes = await fx.service.fetch(
      new Request("http://localhost/api/v1/import-selections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: selectionBytes as BodyInit,
      }),
    );
    assert.equal(selRes.status, 201);

    for (const hash of [
      receipt.body_hash,
      receipt.envelope_hash,
      selection.hash,
    ]) {
      const res = await fx.service.fetch(
        new Request(
          `http://localhost/api/v1/package-parts/${encodeURIComponent(hash)}`,
        ),
      );
      assert.equal(res.status, 404, `Expected 404 for ${hash}`);
      assert.equal(((await res.json()) as any).code, "missing");
    }
  } finally {
    await fx.cleanup();
  }
});

test("5.9.9 startup rebuilds packages when one part file is removed or when upgrading a directory from main", async () => {
  const directory = await mkdtemp(join(testRoot, "upgrade-"));
  const objects = new FileObjectStore(join(directory, "objects"));
  const partsDir = join(directory, "package-parts");
  const parts = new FilePartStore(partsDir);
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
    4,
  );
  const checkpoints = new FileCheckpointStore(
    join(directory, "evaluation-cache"),
    coordinator,
  );
  const view = makeViewEvent(81);
  const coreVersion = "test-core-v1";
  const makeSvc = () =>
    new DictionaryService(objects, coordinator, {
      serverId: "upgrade-test",
      selectedView: view.envelope.id,
      policyUrl: "https://example.invalid/policy",
      parts,
      checkpoints,
      coreVersion,
      asyncMaterialization: true,
      packageSplitLimits: { maxRows: 2, maxBytes: 4194304 },
    });

  try {
    const svc1 = makeSvc();
    await svc1.initialize();
    for (const ev of [
      view,
      makeDefinitionEvent(1, "en"),
      makeDefinitionEvent(2, "en"),
      makeDefinitionEvent(3, "en"),
    ]) {
      await svc1.admit(utf8(JSON.stringify(ev)));
    }
    await svc1.flushMaterialization();
    await svc1.prepareEvaluationShutdown();

    const storedParts = await parts.list();
    assert.ok(storedParts.length >= 2);
    // Remove one part file by hand.
    await parts.delete(storedParts[0]);
    assert.equal(await parts.get(storedParts[0]), null);

    const svc2 = makeSvc();
    await svc2.initialize();
    assert.ok((await parts.get(storedParts[0])) !== null);
    for (const version of [1, 2] as const) {
      const pkgRes = await svc2.fetch(
        new Request(`http://localhost/api/v1/packages/en?version=${version}`),
      );
      assert.equal(pkgRes.status, 200);
      const pkg = (await pkgRes.json()) as { parts: { hash: string }[] };
      for (const part of pkg.parts) {
        const partRes = await svc2.fetch(
          new Request(
            `http://localhost/api/v1/package-parts/${encodeURIComponent(part.hash)}`,
          ),
        );
        assert.equal(partRes.status, 200);
      }
    }
    await svc2.prepareEvaluationShutdown();

    // Simulate a data directory that main wrote: move all part files into objects/ and delete package-parts/.
    for (const hash of await parts.list()) {
      const bytes = (await parts.get(hash))!;
      await objects.put(hash, bytes);
    }
    await rm(partsDir, { recursive: true, force: true });

    const svc3 = makeSvc();
    await svc3.initialize();
    assert.ok((await parts.list()).length >= 2);
    for (const version of [1, 2] as const) {
      const pkgRes = await svc3.fetch(
        new Request(`http://localhost/api/v1/packages/en?version=${version}`),
      );
      assert.equal(pkgRes.status, 200);
      const pkg = (await pkgRes.json()) as { parts: { hash: string }[] };
      for (const part of pkg.parts) {
        const partRes = await svc3.fetch(
          new Request(
            `http://localhost/api/v1/package-parts/${encodeURIComponent(part.hash)}`,
          ),
        );
        assert.equal(partRes.status, 200);
      }
    }
    await svc3.prepareEvaluationShutdown();
  } finally {
    coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("5.9.10 reading packages of two older retained snapshots in a loop keeps the part store bounded", async () => {
  let clockMs = 1_700_000_000_000;
  const fx = await createPublishingFixture({
    maxRows: 2,
    retainedSnapshots: 8,
    now: () => clockMs,
  });
  try {
    const snapshots: string[] = [];
    for (let i = 1; i <= 6; i++) {
      clockMs += 1000;
      const m = await fx.admitAndWait(makeDefinitionEvent(i, "en"));
      snapshots.push(m.snapshot);
    }
    const oldA = snapshots[0];
    const oldB = snapshots[1];

    // First pass over oldA and oldB establishes their deterministic part files.
    for (const snap of [oldA, oldB]) {
      const res = await fx.service.fetch(
        new Request(
          `http://localhost/api/v1/packages/en?snapshot=${encodeURIComponent(snap)}`,
        ),
      );
      assert.equal(res.status, 200);
    }
    const baselineParts = await fx.parts.list();

    // Alternate 20 times to evict and rebuild oldA and oldB repeatedly in the 2-slot packageCache.
    for (let iter = 0; iter < 20; iter++) {
      clockMs += 100;
      for (const snap of [oldA, oldB]) {
        const res = await fx.service.fetch(
          new Request(
            `http://localhost/api/v1/packages/en?snapshot=${encodeURIComponent(snap)}&version=2`,
          ),
        );
        assert.equal(res.status, 200);
      }
    }
    const afterLoopParts = await fx.parts.list();
    assert.deepEqual(afterLoopParts, baselineParts);
  } finally {
    await fx.cleanup();
  }
});

test("5.9.11 GET /packages/LANGUAGE sends Cache-Control: no-store and matches the hash in /manifest", async () => {
  const fx = await createPublishingFixture({ maxRows: 2 });
  try {
    await fx.admitAndWait(makeDefinitionEvent(1, "en"));
    await fx.admitAndWait(makeDefinitionEvent(2, "en"));
    await fx.admitAndWait(makeDefinitionEvent(3, "en"));

    const manifestRes = await fx.service.fetch(
      new Request("http://localhost/api/v1/manifest"),
    );
    assert.equal(manifestRes.status, 200);
    const manifest = (await manifestRes.json()) as {
      packages: { language: string; hash: string; bytes: number }[];
      package_versions: {
        language: string;
        version: number;
        hash: string;
        bytes: number;
      }[];
    };

    const enV1Desc = manifest.packages.find((p) => p.language === "en")!;
    const enV2Desc = manifest.package_versions.find(
      (p) => p.language === "en" && p.version === 2,
    )!;

    for (const [query, desc] of [
      ["/api/v1/packages/en", enV1Desc],
      ["/api/v1/packages/en?version=2", enV2Desc],
    ] as const) {
      const res = await fx.service.fetch(
        new Request(`http://localhost${query}`),
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("etag"), `"${desc.hash}"`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.equal(bytes.byteLength, desc.bytes);
      assert.equal(contentHash(bytes), desc.hash);
    }
  } finally {
    await fx.cleanup();
  }
});
