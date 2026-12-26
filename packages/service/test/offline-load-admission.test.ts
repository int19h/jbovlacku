import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { FileCheckpointStore } from "../../../apps/server/src/checkpoint.ts";
import {
  FileObjectStore,
  FilePartStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import {
  canonicalize,
  contentHash,
  createEvaluationSession,
  createEvent,
  initializeCore,
  restoreHostEvaluationSession,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { importCapture } from "../../importer/src/index.ts";
import { loadImportProposal } from "../../importer/src/load.ts";
import {
  checkLoadedView,
  readLoadedView,
} from "../../importer/src/load-config.ts";
import { publishProposal } from "../../importer/src/storage.ts";
import type { EvaluationRuntime } from "../src/evaluation.ts";
import { DictionaryService } from "../src/service.ts";
import { serializeSnapshotCacheValue } from "../src/snapshot-cache.ts";
import type { Snapshot } from "../src/storage.ts";
import { buildReferenceSnapshot } from "./fixtures/reference-admission.ts";

before(async () => {
  const wasmBytes = await readFile(
    new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
  );
  await initializeCore(wasmBytes);
});

async function makeTempDir(prefix: string): Promise<string> {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, prefix));
}

function makeDefEvent(seedByte: number, nonceChar: string, spelling: string) {
  const word = { language: "jbo" as const, spelling };
  return createEvent(
    new Uint8Array(32).fill(seedByte),
    [],
    nonceChar.repeat(32),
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
      text: [[`Definition of ${spelling}`]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: spelling, sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: null,
        attribution: "offline-load-test",
      },
      legacy: null,
    },
  );
}

type FirstWriteKind =
  | "event"
  | "batch"
  | "late_body"
  | "second_signature"
  | "import_selection";

interface GateController {
  runtime: EvaluationRuntime;
  arm(): { entered: Promise<void>; release: () => void };
}

function makeGatedRuntime(): GateController {
  let activeGate:
    | { resolveEntered: () => void; waitRelease: Promise<void> }
    | undefined;
  return {
    arm() {
      let resolveEntered!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((r) => (resolveEntered = r));
      const waitRelease = new Promise<void>((r) => (release = r));
      activeGate = { resolveEntered, waitRelease };
      return { entered, release };
    },
    runtime: {
      async create(options) {
        const builder = createEvaluationSession(options);
        return {
          addHostVerifiedRecord: (record) =>
            builder.addHostVerifiedRecord(record),
          addRecord: (envelope, body) => builder.addRecord(envelope, body),
          removeRecord: (id) => builder.removeRecord(id),
          free: () => builder.free(),
          async finish() {
            const gate = activeGate;
            if (gate) {
              activeGate = undefined;
              gate.resolveEntered();
              await gate.waitRelease;
            }
            return builder.finish();
          },
        };
      },
      async restore(bytes, binding, records) {
        return restoreHostEvaluationSession(bytes, binding, records);
      },
    },
  };
}

function plainSnapshot(s: {
  snapshot: string;
  logical_inventory: string;
  manifest: Snapshot["manifest"];
  events: Snapshot["events"] | Record<string, unknown>;
  bodies: string[];
  import_selections: string[];
}) {
  const rawEvents =
    typeof (s.events as Snapshot["events"]).sortedIds === "function"
      ? Object.fromEntries(
          (s.events as Snapshot["events"])
            .sortedIds()
            .map((id) => [id, (s.events as Snapshot["events"]).get(id)]),
        )
      : (s.events as Record<string, any>);
  return {
    snapshot: s.snapshot,
    logical_inventory: s.logical_inventory,
    manifest: JSON.parse(canonicalize(utf8(JSON.stringify(s.manifest)))),
    events: Object.fromEntries(
      Object.keys(rawEvents)
        .sort()
        .map((id) => [
          id,
          {
            envelope_hash: rawEvents[id].envelope_hash,
            body_hash: rawEvents[id].body_hash,
            header: JSON.parse(
              canonicalize(utf8(JSON.stringify(rawEvents[id].header))),
            ),
            signature: [...rawEvents[id].signature],
          },
        ]),
    ),
    bodies: [...s.bodies],
    import_selections: [...s.import_selections],
  };
}

async function assertStateEqualsFullBuild(
  dir: string,
  service: DictionaryService,
  coordinator: SqliteCoordinator,
  preLoadSnapshotId: string,
  preLoadPlain: ReturnType<typeof plainSnapshot>,
  label: string,
) {
  const memState = await coordinator.load();
  assert.notEqual(
    memState.snapshot,
    null,
    `${label}: expected non-null snapshot pointer`,
  );
  const fresh = new SqliteCoordinator(join(dir, "coordinator.sqlite"));
  try {
    const diskState = await fresh.load();
    assert.equal(
      memState.snapshot,
      diskState.snapshot,
      `${label}: memory snapshot pointer differs from SQLite rows`,
    );
    assert.equal(
      Object.keys(memState.events).length,
      Object.keys(diskState.events).length,
      `${label}: memory event count differs from SQLite rows`,
    );
    const ref = buildReferenceSnapshot(diskState);
    const expectedPlain = plainSnapshot(ref);
    assert.equal(
      diskState.snapshot,
      ref.snapshot,
      `${label}: snapshot ID ${diskState.snapshot} differs from full build ${ref.snapshot}`,
    );

    const memSnap = await coordinator.getSnapshot(ref.snapshot);
    assert.ok(memSnap, `${label}: memory getSnapshot returned null`);
    assert.deepEqual(
      plainSnapshot(memSnap),
      expectedPlain,
      `${label}: memory snapshot differs from full build`,
    );

    const diskSnap = await fresh.getSnapshot(ref.snapshot);
    assert.ok(diskSnap, `${label}: reopened getSnapshot returned null`);
    assert.deepEqual(
      plainSnapshot(diskSnap),
      expectedPlain,
      `${label}: reopened snapshot from version rows differs from full build`,
    );

    const pinned = await fresh.getCheckpointSnapshot(ref.snapshot);
    if (pinned) {
      assert.deepEqual(
        plainSnapshot(pinned),
        expectedPlain,
        `${label}: pinned checkpoint snapshot differs from full build`,
      );
    }

    if (diskState.snapshots.includes(preLoadSnapshotId)) {
      const oldDisk = await fresh.getSnapshot(preLoadSnapshotId);
      assert.ok(
        oldDisk,
        `${label}: retained pre-load snapshot became unreadable`,
      );
      assert.deepEqual(
        plainSnapshot(oldDisk),
        preLoadPlain,
        `${label}: retained pre-load snapshot changed`,
      );
    }

    for (const [kind, expectedIds] of [
      ["events", Object.keys(expectedPlain.events).sort()],
      ["bodies", expectedPlain.bodies],
      ["import_selections", expectedPlain.import_selections],
    ] as const) {
      const res = await service.fetch(
        new Request(`http://localhost/api/v1/inventory?kind=${kind}&limit=200`),
      );
      assert.equal(res.status, 200, `${label}: inventory ${kind} HTTP status`);
      const body = (await res.json()) as { ids: string[] };
      assert.deepEqual(
        body.ids,
        expectedIds,
        `${label}: HTTP inventory ${kind} differs from full build`,
      );
    }

    for (const bodyHash of expectedPlain.bodies) {
      const res = await service.fetch(
        new Request(`http://localhost/api/v1/bodies/${bodyHash}`),
      );
      assert.equal(
        res.status,
        200,
        `${label}: body ${bodyHash} returned ${res.status}`,
      );
    }
  } finally {
    fresh.close();
  }
}

async function prepareBaseOfflineLoadedDir() {
  const baseDir = await makeTempDir("jvc-offline-base-");
  const variants = JSON.parse(
    await readFile(
      new URL("./fixtures/signature-variants.json", import.meta.url),
      "utf8",
    ),
  );
  const seedDef = makeDefEvent(2, "1", "klama");
  const lateDef = makeDefEvent(3, "2", "ctuca");

  const coord = new SqliteCoordinator(join(baseDir, "coordinator.sqlite"));
  const objects = new FileObjectStore(join(baseDir, "objects"));
  const svc = new DictionaryService(objects, coord, {
    parts: new FilePartStore(join(baseDir, "package-parts")),
    serverId: "offline-test",
    coreVersion: "offline-test-v1",
    policyUrl: "https://example.invalid/policy",
    asyncMaterialization: true,
    allowPrototypeBatch: true,
    checkpoints: new FileCheckpointStore(
      join(baseDir, "evaluation-cache"),
      coord,
    ),
  });
  await svc.initialize();
  assert.equal(
    (
      await svc.fetch(
        new Request("http://localhost/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(seedDef),
        }),
      )
    ).status,
    201,
  );
  assert.equal(
    (
      await svc.fetch(
        new Request("http://localhost/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ envelope: lateDef.envelope, body: null }),
        }),
      )
    ).status,
    201,
  );
  // Admit non-preferred signature variant first sovariants[0] replaces it later
  assert.equal(
    (
      await svc.fetch(
        new Request("http://localhost/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(variants[1]),
        }),
      )
    ).status,
    201,
  );
  await svc.flushMaterialization();
  const preState = await coord.load();
  const preLoadSnapshotId = preState.snapshot!;
  const preLoadPlain = plainSnapshot(buildReferenceSnapshot(preState));
  await svc.prepareEvaluationShutdown();
  coord.close();

  const source = await readFile(
    new URL("../../importer/fixtures/lensisku-sample.json", import.meta.url),
  );
  const manifest = JSON.parse(
    await readFile(
      new URL(
        "../../importer/fixtures/lensisku-sample.manifest.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const proposal = join(baseDir, "proposal");
  await publishProposal(
    proposal,
    source,
    manifest,
    importCapture({
      sourceBytes: source,
      manifest,
      seed: new Uint8Array(32).fill(42),
      roots: [],
    }),
  );
  await loadImportProposal({ directory: baseDir, proposal });

  return {
    baseDir,
    seedDef,
    lateDef,
    preferredVariant: variants[0],
    preLoadSnapshotId,
    preLoadPlain,
  };
}

async function openServer(
  dir: string,
  withCheckpoints: boolean,
  gate?: GateController,
) {
  const coordinator = new SqliteCoordinator(join(dir, "coordinator.sqlite"));
  // Background work that repeats without progress never yields to a timer.
  const loadMetadata = coordinator.loadMetadata.bind(coordinator);
  let metadataReads = 0;
  coordinator.loadMetadata = async () => {
    if (++metadataReads > 20_000)
      throw new Error("The service repeats a step without progress.");
    return loadMetadata();
  };
  const objects = new FileObjectStore(join(dir, "objects"));
  const loaded = await readLoadedView(dir);
  if (loaded) await checkLoadedView(loaded, coordinator, objects);
  const service = new DictionaryService(objects, coordinator, {
    parts: new FilePartStore(join(dir, "package-parts")),
    serverId: "offline-test",
    coreVersion: "offline-test-v1",
    policyUrl: "https://example.invalid/policy",
    asyncMaterialization: true,
    allowPrototypeBatch: true,
    selectedView: loaded?.view,
    evaluationRuntime: gate?.runtime,
    ...(withCheckpoints
      ? {
          checkpoints: new FileCheckpointStore(
            join(dir, "evaluation-cache"),
            coordinator,
          ),
        }
      : {}),
  });
  await service.initialize();
  return { service, coordinator };
}

async function sendFirstWrite(
  service: DictionaryService,
  kind: FirstWriteKind,
  fixtures: {
    seedDef: any;
    lateDef: any;
    preferredVariant: any;
  },
) {
  if (kind === "event") {
    const ev = makeDefEvent(10, "3", "prami");
    const res = await service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(ev),
      }),
    );
    assert.equal(res.status, 201);
    return;
  }
  if (kind === "batch") {
    const b1 = makeDefEvent(11, "4", "tavla");
    const b2 = createEvent(
      new Uint8Array(32).fill(12),
      [],
      "5".repeat(32),
      {
        kind: "judgment.set",
        target: fixtures.seedDef.envelope.id,
        value: "bless",
      },
      null,
    );
    const ndjson = `${JSON.stringify(b1)}\n${JSON.stringify(b2)}\n`;
    const res = await service.fetch(
      new Request("http://localhost/api/v1/prototype/batch", {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: ndjson,
      }),
    );
    assert.equal(res.status, 201);
    return;
  }
  if (kind === "late_body") {
    const res = await service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixtures.lateDef),
      }),
    );
    assert.equal(res.status, 200);
    return;
  }
  if (kind === "second_signature") {
    const res = await service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixtures.preferredVariant),
      }),
    );
    assert.equal(res.status, 200);
    return;
  }
  const selText = canonicalize(
    utf8(
      JSON.stringify(
        [
          fixtures.seedDef.envelope.id,
          fixtures.preferredVariant.envelope.id,
        ].sort(),
      ),
    ),
  );
  const res = await service.fetch(
    new Request("http://localhost/api/v1/import-selections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: selText,
    }),
  );
  assert.equal(res.status, 201);
}

const WRITE_KINDS: readonly FirstWriteKind[] = [
  "event",
  "batch",
  "late_body",
  "second_signature",
  "import_selection",
];

test("Sequence 1: first request after offline load is a write (all 5 kinds, evaluation held and finished, restart, next write, restart)", async () => {
  const base = await prepareBaseOfflineLoadedDir();
  try {
    for (const kind of WRITE_KINDS) {
      for (const evalMode of ["held", "finished"] as const) {
        const dir = await makeTempDir(`jvc-seq1-${kind}-${evalMode}-`);
        try {
          await cp(base.baseDir, dir, { recursive: true });
          const gate = makeGatedRuntime();
          const armed = evalMode === "held" ? gate.arm() : undefined;
          let { service, coordinator } = await openServer(dir, true, gate);
          assert.equal((await coordinator.load()).snapshot, null);

          await sendFirstWrite(service, kind, base);
          if (armed) {
            await armed.entered;
            await assertStateEqualsFullBuild(
              dir,
              service,
              coordinator,
              base.preLoadSnapshotId,
              base.preLoadPlain,
              `seq1/${kind}/held-before-finish`,
            );
            armed.release();
          }
          await service.flushMaterialization();
          await assertStateEqualsFullBuild(
            dir,
            service,
            coordinator,
            base.preLoadSnapshotId,
            base.preLoadPlain,
            `seq1/${kind}/${evalMode}/after-first-write`,
          );

          // Restart 1
          await service.prepareEvaluationShutdown();
          coordinator.close();
          ({ service, coordinator } = await openServer(dir, true));
          await service.flushMaterialization();
          await assertStateEqualsFullBuild(
            dir,
            service,
            coordinator,
            base.preLoadSnapshotId,
            base.preLoadPlain,
            `seq1/${kind}/${evalMode}/after-restart-1`,
          );

          // One more write
          const nextEv = makeDefEvent(21, "8", "bajra");
          const rNext = await service.fetch(
            new Request("http://localhost/api/v1/events", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(nextEv),
            }),
          );
          assert.equal(rNext.status, 201);
          await service.flushMaterialization();
          await assertStateEqualsFullBuild(
            dir,
            service,
            coordinator,
            base.preLoadSnapshotId,
            base.preLoadPlain,
            `seq1/${kind}/${evalMode}/after-second-write`,
          );

          // Restart 2
          await service.prepareEvaluationShutdown();
          coordinator.close();
          ({ service, coordinator } = await openServer(dir, true));
          await service.flushMaterialization();
          await assertStateEqualsFullBuild(
            dir,
            service,
            coordinator,
            base.preLoadSnapshotId,
            base.preLoadPlain,
            `seq1/${kind}/${evalMode}/after-restart-2`,
          );
          await service.prepareEvaluationShutdown();
          coordinator.close();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  } finally {
    await rm(base.baseDir, { recursive: true, force: true });
  }
});

test("Sequence 2: cold evaluation without checkpoint after post-load write (all 5 kinds + main-damaged cache_schema 1 upgrade, held and finished)", async () => {
  const base = await prepareBaseOfflineLoadedDir();
  try {
    for (const kind of WRITE_KINDS) {
      // Create a post-first-write directory
      const stageDir = await makeTempDir(`jvc-seq2-stage-${kind}-`);
      try {
        await cp(base.baseDir, stageDir, { recursive: true });
        const first = await openServer(stageDir, false);
        await sendFirstWrite(first.service, kind, base);
        await first.service.flushMaterialization();
        await first.service.prepareEvaluationShutdown();
        first.coordinator.close();

        for (const evalMode of ["held", "finished"] as const) {
          const dir = await makeTempDir(`jvc-seq2-${kind}-${evalMode}-`);
          try {
            await cp(stageDir, dir, { recursive: true });
            await rm(join(dir, "evaluation-cache"), {
              recursive: true,
              force: true,
            });
            const gate = makeGatedRuntime();
            const armed = gate.arm();
            let { service, coordinator } = await openServer(dir, false, gate);
            await armed.entered;
            if (evalMode === "finished") {
              armed.release();
              await service.flushMaterialization();
            }

            const sixth = makeDefEvent(31, "9", "citka");
            const r6 = await service.fetch(
              new Request("http://localhost/api/v1/events", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(sixth),
              }),
            );
            assert.equal(r6.status, 201);
            if (evalMode === "held") armed.release();
            await service.flushMaterialization();
            await assertStateEqualsFullBuild(
              dir,
              service,
              coordinator,
              base.preLoadSnapshotId,
              base.preLoadPlain,
              `seq2/${kind}/${evalMode}/after-write`,
            );

            // Restart 1
            await service.prepareEvaluationShutdown();
            coordinator.close();
            ({ service, coordinator } = await openServer(dir, true));
            await service.flushMaterialization();
            await assertStateEqualsFullBuild(
              dir,
              service,
              coordinator,
              base.preLoadSnapshotId,
              base.preLoadPlain,
              `seq2/${kind}/${evalMode}/after-restart-1`,
            );

            // One more write + Restart 2
            const seventh = makeDefEvent(32, "a", "dansu");
            assert.equal(
              (
                await service.fetch(
                  new Request("http://localhost/api/v1/events", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(seventh),
                  }),
                )
              ).status,
              201,
            );
            await service.flushMaterialization();
            await service.prepareEvaluationShutdown();
            coordinator.close();

            ({ service, coordinator } = await openServer(dir, true));
            await service.flushMaterialization();
            await assertStateEqualsFullBuild(
              dir,
              service,
              coordinator,
              base.preLoadSnapshotId,
              base.preLoadPlain,
              `seq2/${kind}/${evalMode}/after-restart-2`,
            );
            await service.prepareEvaluationShutdown();
            coordinator.close();
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        }
      } finally {
        await rm(stageDir, { recursive: true, force: true });
      }
    }

    // Also test a directory damaged by main (cache_schema: 1 header with full bodies list,
    // missing offline-loaded rows in snapshot_event_versions, and no snapshot_version_state row)
    for (const evalMode of ["held", "finished"] as const) {
      const dir = await makeTempDir(`jvc-seq2-main-damaged-${evalMode}-`);
      try {
        await cp(base.baseDir, dir, { recursive: true });
        const first = await openServer(dir, false);
        await sendFirstWrite(first.service, "event", base);
        await first.service.flushMaterialization();
        const st = await first.coordinator.load();
        const fullRef = buildReferenceSnapshot(st);
        await first.service.prepareEvaluationShutdown();
        first.coordinator.close();

        // Rewrite SQLite rows to match main's exact damaged state after Sequence 1:
        // cache_schema: 1 header with full bodies array, offline-loaded rows deleted from
        // snapshot_event_versions, and snapshot_version_state removed.
        const db = new DatabaseSync(join(dir, "coordinator.sqlite"));
        try {
          const revRow = db
            .prepare(
              "SELECT event_revision FROM snapshot_cache_revisions WHERE hash=?",
            )
            .get(st.snapshot!) as { event_revision: number };
          const preloadIds = new Set(Object.keys(base.preLoadPlain.events));
          const allIds = Object.keys(st.events);
          // Offline-loaded IDs are those present before the 5th write, i.e., imported IDs:
          for (const id of allIds) {
            if (!preloadIds.has(id) && st.events[id].position < st.position) {
              db.prepare(
                "DELETE FROM snapshot_event_versions WHERE event=?",
              ).run(id);
            }
          }
          const { events: _ev, ...headerWithBodies } = fullRef;
          const schema1Text = serializeSnapshotCacheValue({
            cache_schema: 1,
            event_revision: revRow.event_revision,
            value: headerWithBodies,
          });
          db.prepare("DELETE FROM cached_snapshot_chunks WHERE hash=?").run(
            st.snapshot!,
          );
          db.prepare("INSERT INTO cached_snapshot_chunks VALUES(?,0,?)").run(
            st.snapshot!,
            schema1Text,
          );
          db.exec("DROP TABLE IF EXISTS snapshot_version_state");
        } finally {
          db.close();
        }
        await rm(join(dir, "evaluation-cache"), {
          recursive: true,
          force: true,
        });

        const gate = makeGatedRuntime();
        const armed = gate.arm();
        let { service, coordinator } = await openServer(dir, false, gate);
        await armed.entered;
        if (evalMode === "finished") {
          armed.release();
          await service.flushMaterialization();
        }
        const sixth = makeDefEvent(41, "b", "citka");
        const r6 = await service.fetch(
          new Request("http://localhost/api/v1/events", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(sixth),
          }),
        );
        assert.equal(r6.status, 201);
        if (evalMode === "held") armed.release();
        await service.flushMaterialization();
        await assertStateEqualsFullBuild(
          dir,
          service,
          coordinator,
          base.preLoadSnapshotId,
          base.preLoadPlain,
          `seq2/main-damaged/${evalMode}/after-write`,
        );
        await service.prepareEvaluationShutdown();
        coordinator.close();

        ({ service, coordinator } = await openServer(dir, true));
        await service.flushMaterialization();
        await assertStateEqualsFullBuild(
          dir,
          service,
          coordinator,
          base.preLoadSnapshotId,
          base.preLoadPlain,
          `seq2/main-damaged/${evalMode}/after-restart`,
        );
        await service.prepareEvaluationShutdown();
        coordinator.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(base.baseDir, { recursive: true, force: true });
  }
});

test("Sequence 3: restart with matching checkpoint after offline reload queues background catch-up without waiting for a write", async () => {
  const dir = await makeTempDir("jvc-seq3-offline-checkpoint-");
  try {
    // First load establishes selectedView and a saved checkpoint for that view.
    const source = await readFile(
      new URL("../../importer/fixtures/lensisku-sample.json", import.meta.url),
    );
    const manifest = JSON.parse(
      await readFile(
        new URL(
          "../../importer/fixtures/lensisku-sample.manifest.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const proposal = join(dir, "proposal");
    await publishProposal(
      proposal,
      source,
      manifest,
      importCapture({
        sourceBytes: source,
        manifest,
        seed: new Uint8Array(32).fill(42),
        roots: [],
      }),
    );
    await loadImportProposal({ directory: dir, proposal });

    let { service, coordinator } = await openServer(dir, true);
    await service.flushMaterialization();
    const firstState = await coordinator.load();
    const firstSnapId = firstState.snapshot!;
    assert.equal(firstState.materialized_snapshot, firstSnapId);
    const firstPlain = plainSnapshot(buildReferenceSnapshot(firstState));
    await service.prepareEvaluationShutdown();
    coordinator.close();

    // While server is stopped, an offline commit adds a new record with snapshot: null
    // and keeps the same selectedView (as in an offline reload on the same view).
    const extraEv = makeDefEvent(55, "c", "vecnu");
    const offlineCoord = new SqliteCoordinator(join(dir, "coordinator.sqlite"));
    const offlineObjects = new FileObjectStore(join(dir, "objects"));
    try {
      const st = await offlineCoord.load();
      const envBytes = utf8(
        canonicalize(utf8(JSON.stringify(extraEv.envelope))),
      );
      const bodyBytes = utf8(canonicalize(utf8(JSON.stringify(extraEv.body))));
      const envHash = contentHash(envBytes);
      const bodyHash = extraEv.envelope.header.content!.hash;
      await offlineObjects.put(envHash, envBytes);
      await offlineObjects.put(bodyHash, bodyBytes);
      const sigBytes = Array.from(
        Uint8Array.from(atob(extraEv.envelope.signature), (c) =>
          c.charCodeAt(0),
        ),
      );
      const position = st.position + 1;
      assert.equal(
        await offlineCoord.compareAndSwap(
          st.revision,
          {
            ...st,
            revision: st.revision + 1,
            position,
            snapshot: null,
            events: {
              ...st.events,
              [extraEv.envelope.id]: {
                envelope_hash: envHash,
                body_hash: bodyHash,
                header: extraEv.envelope.header,
                signature: sigBytes,
                position,
              },
            },
            journal: [...st.journal, { position, id: extraEv.envelope.id }],
          },
          undefined,
          [extraEv.envelope.id],
        ),
        true,
      );
    } finally {
      offlineCoord.close();
    }

    // Restart with checkpoint enabled and send NO writes: initialize() must queue
    // catch-up materialization so materialized_cursor reaches accepted_cursor.
    ({ service, coordinator } = await openServer(dir, true));
    await service.flushMaterialization();
    const manifestRes = await service.fetch(
      new Request("http://localhost/api/v1/manifest"),
    );
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as {
      accepted_cursor: string;
      materialized_cursor: string;
    };
    assert.equal(
      manifestJson.materialized_cursor,
      manifestJson.accepted_cursor,
    );
    await assertStateEqualsFullBuild(
      dir,
      service,
      coordinator,
      firstSnapId,
      firstPlain,
      "seq3/after-checkpoint-restart-catchup",
    );
    await service.prepareEvaluationShutdown();
    coordinator.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The directory that an earlier server leaves after an offline load changed two
// retained records: every event has an open row, but two rows hold old values. The
// public copy and the checkpoint copy of the snapshot name the complete inventory.
async function prepareEarlierServerDir() {
  const base = await prepareBaseOfflineLoadedDir();
  const dir = base.baseDir;
  const first = await openServer(dir, true);
  await first.service.flushMaterialization();
  await sendFirstWrite(first.service, "event", base);
  const changedIds = [
    base.lateDef.envelope.id,
    base.preferredVariant.envelope.id,
  ];
  const db = new DatabaseSync(join(dir, "coordinator.sqlite"));
  const openValue = (id: string) =>
    String(
      db
        .prepare(
          "SELECT value FROM snapshot_event_versions WHERE event=? AND end_revision IS NULL",
        )
        .get(id)!.value,
    );
  try {
    const staleValues = new Map(changedIds.map((id) => [id, openValue(id)]));
    await sendFirstWrite(first.service, "late_body", base);
    await sendFirstWrite(first.service, "second_signature", base);
    await first.service.flushMaterialization();
    const state = await first.coordinator.load();
    const { events: _events, ...header } = buildReferenceSnapshot(state);
    await first.service.prepareEvaluationShutdown();
    first.coordinator.close();

    for (const [id, value] of staleValues) {
      db.prepare(
        "DELETE FROM snapshot_event_versions WHERE event=? AND end_revision IS NULL",
      ).run(id);
      db.prepare(
        "UPDATE snapshot_event_versions SET end_revision=NULL WHERE event=? AND value=?",
      ).run(id, value);
      assert.equal(openValue(id), value);
    }
    const id = state.snapshot!;
    const { event_revision } = db
      .prepare(
        "SELECT event_revision FROM snapshot_cache_revisions WHERE hash=?",
      )
      .get(id) as { event_revision: number };
    const text = serializeSnapshotCacheValue({
      cache_schema: 1,
      event_revision,
      value: header,
    });
    assert.equal(
      db.prepare("SELECT hash FROM checkpoint_snapshot").get()!.hash,
      id,
    );
    db.prepare("DELETE FROM cached_snapshot_chunks WHERE hash=?").run(id);
    db.prepare("INSERT INTO cached_snapshot_chunks VALUES(?,0,?)").run(
      id,
      text,
    );
    db.exec("DELETE FROM checkpoint_snapshot_chunks");
    db.prepare("INSERT INTO checkpoint_snapshot_chunks VALUES(0,?)").run(text);
    db.exec("DROP TABLE snapshot_version_state");
  } finally {
    db.close();
  }
  return base;
}

async function restartAndCompare(
  dir: string,
  base: Awaited<ReturnType<typeof prepareBaseOfflineLoadedDir>>,
  label: string,
  spelling?: string,
) {
  const { service, coordinator } = await openServer(dir, true);
  try {
    await service.flushMaterialization();
    // The first request publishes a snapshot when the pointer is absent.
    assert.equal(
      (await service.fetch(new Request("http://localhost/api/v1/manifest")))
        .status,
      200,
    );
    await service.flushMaterialization();
    if (spelling) {
      const response = await service.fetch(
        new Request("http://localhost/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(makeDefEvent(61, "d", spelling)),
        }),
      );
      assert.equal(response.status, 201);
      await service.flushMaterialization();
    }
    const { snapshot, materialized_snapshot } = await coordinator.load();
    assert.equal(materialized_snapshot, snapshot, `${label}: published`);
    assert.ok(
      await coordinator.getCheckpointSnapshot(snapshot!),
      `${label}: the checkpoint copy is unreadable`,
    );
    await assertStateEqualsFullBuild(
      dir,
      service,
      coordinator,
      base.preLoadSnapshotId,
      base.preLoadPlain,
      label,
    );
  } finally {
    await service.prepareEvaluationShutdown();
    coordinator.close();
  }
}

test("Sequence 4: a directory of an earlier server with stale version rows agrees with a full build at each restart", async () => {
  const base = await prepareEarlierServerDir();
  try {
    await restartAndCompare(base.baseDir, base, "seq4/restart-1");
    await restartAndCompare(base.baseDir, base, "seq4/restart-2");
    await restartAndCompare(base.baseDir, base, "seq4/write", "citka");
    await restartAndCompare(base.baseDir, base, "seq4/restart-3");
  } finally {
    await rm(base.baseDir, { recursive: true, force: true });
  }
});

test("Sequence 5: a start finishes when the checkpoint, the public snapshot, and the pointers disagree", async () => {
  const base = await prepareBaseOfflineLoadedDir();
  try {
    await restartAndCompare(base.baseDir, base, "seq5/base");
    const removePublic =
      "DELETE FROM cached_snapshots; DELETE FROM cached_snapshot_chunks; DELETE FROM snapshot_cache_revisions";
    const removePrivate =
      "DELETE FROM checkpoint_snapshot; DELETE FROM checkpoint_snapshot_chunks";
    const noMark =
      "UPDATE metadata SET state=json_set(state,'$.materialized_snapshot',NULL,'$.materialized_position',0)";
    const noPointer =
      "UPDATE metadata SET state=json_set(state,'$.snapshot',NULL)";
    for (const [name, edit] of [
      ["no public copy", removePublic],
      ["no checkpoint copy", removePrivate],
      ["no copy", `${removePublic};${removePrivate}`],
      ["no materialized mark", noMark],
      ["no public copy and no mark", `${removePublic};${noMark}`],
      ["no pointer", noPointer],
      ["no pointer and no mark", `${noPointer};${noMark}`],
    ]) {
      const dir = await makeTempDir("jvc-seq5-");
      try {
        await cp(base.baseDir, dir, { recursive: true });
        const db = new DatabaseSync(join(dir, "coordinator.sqlite"));
        db.exec(edit);
        db.close();
        await restartAndCompare(dir, base, `seq5/${name}/restart-1`, "citka");
        await restartAndCompare(dir, base, `seq5/${name}/restart-2`);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(base.baseDir, { recursive: true, force: true });
  }
});

test("Sequence 6: the server listens at each start on a directory of an earlier server, and SIGTERM ends it", async () => {
  const base = await prepareEarlierServerDir();
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const start = async (signalAt: "request" | "listening" | "launch") => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", join(root, "apps/server/src/main.ts")],
      {
        cwd: root,
        env: {
          ...process.env,
          HOST: "127.0.0.1",
          PORT: "0",
          JVC_DATA_DIR: base.baseDir,
        },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const exited = once(child, "exit");
    // A server that repeats one step answers neither a request nor SIGTERM.
    const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      if (signalAt === "launch") {
        await new Promise((done) => setTimeout(done, 300));
      } else {
        let out = "";
        const event = signalAt === "request" ? '"ready"' : '"listening"';
        const port = await new Promise<number>((resolve, reject) => {
          child.stdout.on("data", (chunk) => {
            out += String(chunk);
            const line = out
              .split("\n")
              .find((entry) => entry.includes('"listening"'));
            if (line && out.includes(event))
              resolve(JSON.parse(line).address.port);
          });
          void exited.then(() =>
            reject(new Error(`The server never logged ${event}.`)),
          );
        });
        if (signalAt === "request")
          assert.equal(
            (await fetch(`http://127.0.0.1:${port}/api/v1/manifest`)).status,
            200,
          );
      }
      child.kill("SIGTERM");
      const [, signal] = await exited;
      assert.notEqual(signal, "SIGKILL", "SIGTERM did not end the server.");
    } finally {
      clearTimeout(deadline);
      child.kill("SIGKILL");
      await exited;
    }
  };
  try {
    for (const signalAt of [
      "request",
      "request",
      "listening",
      "launch",
    ] as const)
      await start(signalAt);
  } finally {
    await rm(base.baseDir, { recursive: true, force: true });
  }
});
