import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonicalize,
  contentHash,
  createEvent,
  initializeCore,
  signHeader,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import { DictionaryService } from "../src/service.ts";
import { emptyState, type StoredEvent } from "../src/storage.ts";
import { projectVerifiedRecord } from "../src/verified-records.ts";
import {
  admissionInvariantCheckCount,
  buildReferenceSnapshot,
  installAdmissionInvariants,
} from "./fixtures/reference-admission.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const crashServerPath = fileURLToPath(
  new URL("./fixtures/crash-stop-server.mts", import.meta.url),
);

installAdmissionInvariants();
before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

function definitionBody(spelling: string, textLine: string) {
  const word = { language: "jbo" as const, spelling };
  return {
    word,
    body: {
      word,
      language: "en",
      text: [[textLine]],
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
        url: "https://creativecommons.org/publicdomain/zero/1.0/",
        attribution: "",
      },
      legacy: null,
    },
  };
}

async function makeTempDir(prefix: string): Promise<string> {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, prefix));
}

interface SqlFaultHook {
  /** The point inside applyAdmission where the next fault strikes. */
  fail?: "metadata write" | "commit" | "after commit";
  /** The tables that the failed transaction wrote before the fault. */
  written?: string[];
  /** The next admission loses its revision comparison and writes nothing. */
  loseNextAdmission?: boolean;
  onBeforeApplyAdmission?: () => Promise<void>;
}

function attachCoordinatorFaultHook(
  coordinator: SqliteCoordinator,
  hook: SqlFaultHook,
): void {
  const internal = coordinator as any;
  const origSql = internal.sql;
  const exec = origSql.exec.bind(origSql);
  const database = internal.database;
  // The service also loads and stages through transactions. Only the admission
  // transaction can receive a fault.
  let admitting = false;
  let written: string[] = [];
  const strike = (point: SqlFaultHook["fail"]) => {
    if (!admitting || hook.fail !== point) return;
    hook.fail = undefined;
    hook.written = written;
    throw new Error(`synthetic SQLite failure: ${point}`);
  };

  internal.sql = {
    exec(text: string, ...bindings: unknown[]) {
      if (text.startsWith("UPDATE metadata SET revision"))
        strike("metadata write");
      const table = /^(?:INSERT(?: OR IGNORE)? INTO|UPDATE) (\w+)/.exec(text);
      if (table) written.push(table[1]);
      return exec(text, ...bindings);
    },
    transaction<T>(operation: () => T): T {
      database.exec("BEGIN IMMEDIATE");
      written = [];
      let committed = false;
      try {
        const result = operation();
        strike("commit");
        database.exec("COMMIT");
        committed = true;
        strike("after commit");
        return result;
      } catch (error) {
        if (!committed) database.exec("ROLLBACK");
        throw error;
      }
    },
  };

  const origApplyAdmission = coordinator.applyAdmission.bind(coordinator);
  coordinator.applyAdmission = async (...args) => {
    if (hook.loseNextAdmission) {
      hook.loseNextAdmission = false;
      // The retry runs the pending hook, so it can observe the maps first.
      return null;
    }
    const race = hook.onBeforeApplyAdmission;
    if (race) {
      hook.onBeforeApplyAdmission = undefined;
      await race();
    }
    admitting = true;
    try {
      // The coordinator finishes its SQL work before it returns the promise.
      return origApplyAdmission(...args);
    } finally {
      admitting = false;
    }
  };
}

test("7.6.9 kept structures agree with whole-dictionary rebuild across variants, late bodies, batches, selections, failures, races, collisions, and restarts", async () => {
  const dir = await makeTempDir("jvc-h1-invariants-");
  let coordinator = new SqliteCoordinator(join(dir, "coordinator.sqlite"));
  const objects = new FileObjectStore(join(dir, "objects"));
  const faultHook: SqlFaultHook = {};
  attachCoordinatorFaultHook(coordinator, faultHook);
  const startCount = admissionInvariantCheckCount;

  try {
    let service = new DictionaryService(objects, coordinator, {
      serverId: "h1-invariants",
      policyUrl: "https://example.invalid/policy",
      allowPrototypeBatch: true,
      asyncMaterialization: true,
    });

    // 1. Empty initial manifest / inventory check, then single admission + duplicate retry
    const emptyInv = await service.fetch(
      new Request("http://localhost/api/v1/inventory?kind=events"),
    );
    assert.equal(emptyInv.status, 200);

    const seedA = new Uint8Array(32).fill(17);
    const seedB = new Uint8Array(32).fill(29);
    const def1 = definitionBody(
      "klama",
      "x1 goes to x2 from x3 via x4 using x5",
    );
    const ev1 = createEvent(
      seedA,
      [],
      "1".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(def1.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      def1.body,
    );
    assert.equal((await service.admit(utf8(JSON.stringify(ev1)))).status, 201);
    assert.equal((await service.admit(utf8(JSON.stringify(ev1)))).status, 200);

    // 2. Second signature variant: admit non-preferred first, then preferred replacement, then non-preferred retry
    const variants = JSON.parse(
      await readFile(
        new URL("./fixtures/signature-variants.json", import.meta.url),
        "utf8",
      ),
    );
    assert.equal(
      (await service.admit(utf8(JSON.stringify(variants[1])))).status,
      201,
    );
    assert.equal(
      (await service.admit(utf8(JSON.stringify(variants[0])))).status,
      200,
    );
    const storedVariant = (await coordinator.load()).events[
      variants[0].envelope.id
    ];
    assert.equal(
      btoa(String.fromCharCode(...storedVariant.signature)),
      variants[0].envelope.signature,
    );
    assert.equal(
      (await service.admit(utf8(JSON.stringify(variants[1])))).status,
      200,
    );

    // 3. Late body backfilling multiple waiting events (while leaving wrong-byte-count descriptor untouched)
    const shared = definitionBody("prami", "x1 loves x2");
    const wait1Full = createEvent(
      seedA,
      [ev1.envelope.id],
      "2".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(shared.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      shared.body,
    );
    const wait2Full = createEvent(
      seedB,
      [],
      "3".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(shared.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      shared.body,
    );
    const wrongBytesEnv = signHeader(seedB, {
      ...wait2Full.envelope.header,
      nonce: "4".repeat(32),
      content: {
        hash: wait2Full.envelope.header.content!.hash,
        bytes: wait2Full.envelope.header.content!.bytes + 1,
      },
    });
    assert.equal(
      (
        await service.admit(
          utf8(JSON.stringify({ envelope: wait1Full.envelope, body: null })),
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await service.admit(
          utf8(JSON.stringify({ envelope: wait2Full.envelope, body: null })),
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await service.admit(
          utf8(JSON.stringify({ envelope: wrongBytesEnv, body: null })),
        )
      ).status,
      201,
    );
    assert.equal(
      (await service.admit(utf8(JSON.stringify(wait1Full)))).status,
      200,
    );
    const afterLate = await coordinator.load();
    assert.equal(
      afterLate.events[wait1Full.envelope.id].body_hash,
      wait1Full.envelope.header.content!.hash,
    );
    assert.equal(
      afterLate.events[wait2Full.envelope.id].body_hash,
      wait1Full.envelope.header.content!.hash,
    );
    assert.equal(afterLate.events[wrongBytesEnv.id].body_hash, null);

    // 4. Another event referencing an already-retained shared body with body: null
    const shared3Full = createEvent(
      seedA,
      [wait1Full.envelope.id],
      "5".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(shared.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      shared.body,
    );
    const shared3Res = await service.admit(
      utf8(JSON.stringify({ envelope: shared3Full.envelope, body: null })),
    );
    assert.equal(shared3Res.status, 201);
    assert.equal(((await shared3Res.json()) as any).body_status, "present");

    // 5. Intra-batch late body + intra-batch shared body
    const batchDef = definitionBody(
      "tavla",
      "x1 talks to x2 about x3 in language x4",
    );
    const bWait = createEvent(
      seedA,
      [],
      "6".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(batchDef.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      batchDef.body,
    );
    const bSupply = createEvent(
      seedB,
      [],
      "7".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(batchDef.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      batchDef.body,
    );
    const bAfter = createEvent(
      seedB,
      [],
      "8".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(batchDef.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      batchDef.body,
    );
    const batchRes = await service.admitMany([
      utf8(JSON.stringify({ envelope: bWait.envelope, body: null })),
      utf8(JSON.stringify(bSupply)),
      utf8(JSON.stringify({ envelope: bAfter.envelope, body: null })),
    ]);
    assert.deepEqual(
      batchRes.receipts.map((r) => r.body_status),
      ["present", "present", "present"],
    );

    // 6. Import selection + duplicate import selection
    const selPayload = JSON.stringify([ev1.envelope.id]);
    const selRes1 = await service.fetch(
      new Request("http://localhost/api/v1/import-selections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: selPayload,
      }),
    );
    assert.equal(selRes1.status, 201);
    const selRes2 = await service.fetch(
      new Request("http://localhost/api/v1/import-selections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: selPayload,
      }),
    );
    assert.equal(selRes2.status, 200);

    // 7a. Failed SQLite statement and failed SQLite commit on applyAdmission roll back staged buffers cleanly (H-3)
    await service.flushMaterialization();
    const beforeFailSnap = (await coordinator.load()).snapshot;
    const abortedEv = createEvent(
      seedA,
      [],
      "9".repeat(32),
      { kind: "judgment.set", target: ev1.envelope.id, value: "bless" },
      null,
    );
    const storedRows = () => {
      const db = new DatabaseSync(join(dir, "coordinator.sqlite"));
      try {
        return Object.fromEntries(
          db
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .all()
            .map(({ name }) => [
              String(name),
              db.prepare(`SELECT * FROM "${name}"`).all(),
            ]),
        );
      } finally {
        db.close();
      }
    };
    const rowsBefore = storedRows();
    const publicationMaps = () => [
      [...(service as any).snapshotPositions],
      [...(service as any).snapshotRevisions],
    ];
    for (const fail of ["metadata write", "commit"] as const) {
      const keptBefore = (service as any).keptAdmission;
      const mapsBefore = publicationMaps();
      faultHook.fail = fail;
      await assert.rejects(
        service.admit(utf8(JSON.stringify(abortedEv))),
        new RegExp(`synthetic SQLite failure: ${fail}`),
      );
      // The fault struck after the rows of the admission were written.
      for (const table of [
        "snapshot_event_versions",
        "cached_snapshot_chunks",
        "events",
        "receipts",
        ...(fail === "commit" ? ["metadata", "verified_records"] : []),
      ])
        assert.ok(
          faultHook.written!.includes(table),
          `${fail}: no write to ${table}`,
        );
      assert.deepEqual(storedRows(), rowsBefore, `${fail}: stored rows`);
      assert.equal((await coordinator.load()).snapshot, beforeFailSnap);
      assert.equal((service as any).keptAdmission, keptBefore);
      assert.equal(keptBefore.contentKey, coordinator.contentKey);
      assert.equal(keptBefore.snapshotEvents.has(abortedEv.envelope.id), false);
      assert.deepEqual(publicationMaps(), mapsBefore, `${fail}: leaked maps`);
    }
    assert.equal(
      (await service.admit(utf8(JSON.stringify(abortedEv)))).status,
      201,
    );
    const retried = await coordinator.load();
    assert.equal(retried.position, rowsBefore.receipts.length + 1);
    assert.equal(retried.snapshot, buildReferenceSnapshot(retried).snapshot);

    // 7c. A lost comparison leaves no entry in either map before the retry.
    await service.flushMaterialization();
    const lostEv = createEvent(
      seedA,
      [],
      "ab".repeat(16),
      { kind: "judgment.set", target: ev1.envelope.id, value: "bless" },
      null,
    );
    const mapsBeforeLost = publicationMaps();
    let mapsAtRetry: unknown;
    faultHook.onBeforeApplyAdmission = async () => {
      mapsAtRetry = publicationMaps();
    };
    faultHook.loseNextAdmission = true;
    assert.equal(
      (await service.admit(utf8(JSON.stringify(lostEv)))).status,
      201,
    );
    assert.deepEqual(mapsAtRetry, mapsBeforeLost, "lost comparison leaked");
    const afterLost = await coordinator.load();
    assert.ok(afterLost.events[lostEv.envelope.id]);
    assert.equal(afterLost.snapshot, buildReferenceSnapshot(afterLost).snapshot);
    for (const [id] of (service as any).snapshotPositions)
      assert.ok(afterLost.snapshots.includes(id), `unpublished position ${id}`);
    for (const [id] of (service as any).snapshotRevisions)
      assert.ok(afterLost.snapshots.includes(id), `unpublished revision ${id}`);

    // 7b. Error thrown AFTER SQLite COMMIT inside applyAdmission leaves committed state consistent and next write exact
    await service.flushMaterialization();
    const postCommitEv = createEvent(
      seedB,
      [],
      "0".repeat(32),
      { kind: "judgment.set", target: ev1.envelope.id, value: "bless" },
      null,
    );
    faultHook.fail = "after commit";
    await assert.rejects(
      service.admit(utf8(JSON.stringify(postCommitEv))),
      /synthetic SQLite failure: after commit/,
    );
    assert.ok(faultHook.written!.includes("metadata"));
    assert.ok((await coordinator.load()).events[postCommitEv.envelope.id]);
    const retryAfterPostCommit = await service.admit(
      utf8(JSON.stringify(postCommitEv)),
    );
    assert.equal(retryAfterPostCommit.status, 200);
    assert.equal(
      ((await retryAfterPostCommit.json()) as any).admission,
      "duplicate",
    );

    // 8a. Lost revision race on applyAdmission rolls back and retries cleanly
    const peerService = new DictionaryService(objects, coordinator, {
      serverId: "h1-invariants",
      policyUrl: "https://example.invalid/policy",
      asyncMaterialization: true,
    });
    const racingCoordinator = new SqliteCoordinator(
      join(dir, "coordinator.sqlite"),
    );
    const racingHook: SqlFaultHook = {};
    attachCoordinatorFaultHook(racingCoordinator, racingHook);
    const racingService = new DictionaryService(objects, racingCoordinator, {
      serverId: "h1-invariants",
      policyUrl: "https://example.invalid/policy",
      asyncMaterialization: true,
    });
    try {
      // Warm racingService's keptAdmission before the race
      assert.equal(
        (
          await racingService.fetch(
            new Request("http://localhost/api/v1/inventory?kind=events"),
          )
        ).status,
        200,
      );
      const racingEv = createEvent(
        seedA,
        [],
        "a".repeat(32),
        { kind: "judgment.set", target: ev1.envelope.id, value: "curse" },
        null,
      );
      const peerEv = createEvent(
        seedB,
        [],
        "c".repeat(32),
        { kind: "judgment.set", target: ev1.envelope.id, value: "bless" },
        null,
      );
      racingHook.onBeforeApplyAdmission = async () => {
        assert.equal(
          (await peerService.admit(utf8(JSON.stringify(peerEv)))).status,
          201,
        );
      };
      assert.equal(
        (await racingService.admit(utf8(JSON.stringify(racingEv)))).status,
        201,
      );
      const afterRaceState = await coordinator.load();
      assert.ok(afterRaceState.events[peerEv.envelope.id]);
      assert.ok(afterRaceState.events[racingEv.envelope.id]);
    } finally {
      await racingService.flushMaterialization();
      await racingService.prepareEvaluationShutdown();
      racingCoordinator.close();
    }

    // 8b. Mid-batch 409 header collision actually sent to /prototype/batch leaves kept state untouched (H-3)
    {
      const collisionDir = await makeTempDir("jvc-h1-collision-");
      const collisionCoord = new SqliteCoordinator(
        join(collisionDir, "coordinator.sqlite"),
      );
      const collisionObjects = new FileObjectStore(
        join(collisionDir, "objects"),
      );
      try {
        const envBytes = utf8(
          canonicalize(utf8(JSON.stringify(ev1.envelope))),
        );
        const bodyBytes = utf8(canonicalize(utf8(JSON.stringify(ev1.body))));
        const envHash = contentHash(envBytes);
        const bodyHash = ev1.envelope.header.content!.hash;
        await collisionObjects.put(envHash, envBytes);
        await collisionObjects.put(bodyHash, bodyBytes);
        const sigBytes = Array.from(
          Uint8Array.from(atob(ev1.envelope.signature), (c) =>
            c.charCodeAt(0),
          ),
        );
        const tamperedStored: StoredEvent = {
          envelope_hash: envHash,
          body_hash: bodyHash,
          header: { ...ev1.envelope.header, nonce: "b".repeat(32) },
          signature: sigBytes,
          position: 1,
        };
        const verified = projectVerifiedRecord(
          ev1.envelope.id,
          tamperedStored,
          envBytes,
          bodyBytes,
        );
        assert.equal(
          await collisionCoord.compareAndSwap(
            0,
            {
              ...emptyState(),
              revision: 1,
              position: 1,
              events: { [ev1.envelope.id]: tamperedStored },
              journal: [{ position: 1, id: ev1.envelope.id }],
            },
            undefined,
            [ev1.envelope.id],
            [verified],
          ),
          true,
        );
        const collisionService = new DictionaryService(
          collisionObjects,
          collisionCoord,
          {
            serverId: "h1-collision",
            policyUrl: "https://example.invalid/policy",
            allowPrototypeBatch: true,
            asyncMaterialization: true,
          },
        );
        assert.equal(
          (
            await collisionService.fetch(
              new Request("http://localhost/api/v1/inventory?kind=events"),
            )
          ).status,
          200,
        );
        const snapBefore409 = (await collisionCoord.load()).snapshot;
        const validFirstInBatch = createEvent(
          seedB,
          [],
          "b".repeat(32),
          { kind: "judgment.set", target: ev1.envelope.id, value: "bless" },
          null,
        );
        const batch409Res = await collisionService.fetch(
          new Request("http://localhost/api/v1/prototype/batch", {
            method: "POST",
            headers: { "content-type": "application/x-ndjson" },
            body: `${JSON.stringify(validFirstInBatch)}\n${JSON.stringify(ev1)}\n`,
          }),
        );
        assert.equal(batch409Res.status, 409);
        const errBody = (await batch409Res.json()) as {
          code: string;
          event: string;
        };
        assert.equal(errBody.code, "collision");
        assert.equal(errBody.event, ev1.envelope.id);
        const after409State = await collisionCoord.load();
        assert.equal(after409State.snapshot, snapBefore409);
        assert.equal(
          after409State.events[validFirstInBatch.envelope.id],
          undefined,
        );
        assert.equal(
          (
            await collisionService.admit(
              utf8(JSON.stringify(validFirstInBatch)),
            )
          ).status,
          201,
        );
        await collisionService.flushMaterialization();
        await collisionService.prepareEvaluationShutdown();
      } finally {
        collisionCoord.close();
        await rm(collisionDir, { recursive: true, force: true });
      }
    }

    // 9. Two simultaneous admissions on the same service
    const sim1 = createEvent(
      seedA,
      [],
      "d".repeat(32),
      { kind: "judgment.set", target: ev1.envelope.id, value: "bless" },
      null,
    );
    const sim2 = createEvent(
      seedB,
      [],
      "e".repeat(32),
      { kind: "judgment.set", target: ev1.envelope.id, value: "curse" },
      null,
    );
    const [r1, r2] = await Promise.all([
      service.admit(utf8(JSON.stringify(sim1))),
      service.admit(utf8(JSON.stringify(sim2))),
    ]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);

    // 10. Reopen coordinator and admit one more event; compare against whole-dictionary reference
    await service.flushMaterialization();
    await peerService.flushMaterialization();
    await service.prepareEvaluationShutdown();
    await peerService.prepareEvaluationShutdown();
    coordinator.close();

    coordinator = new SqliteCoordinator(join(dir, "coordinator.sqlite"));
    service = new DictionaryService(objects, coordinator, {
      serverId: "h1-invariants",
      policyUrl: "https://example.invalid/policy",
      asyncMaterialization: true,
    });
    const postRestartEv = createEvent(
      seedA,
      [],
      "f".repeat(32),
      { kind: "identity.merge" },
      null,
    );
    assert.equal(
      (await service.admit(utf8(JSON.stringify(postRestartEv)))).status,
      201,
    );
    await service.flushMaterialization();

    const finalState = await coordinator.load();
    const finalSnapshot = await coordinator.getSnapshot(finalState.snapshot!);
    const expected = buildReferenceSnapshot(finalState);
    assert.deepEqual(finalSnapshot!.manifest, expected.manifest);
    assert.equal(finalSnapshot!.snapshot, expected.snapshot);
    assert.equal(finalSnapshot!.logical_inventory, expected.logical_inventory);
    assert.deepEqual(finalSnapshot!.bodies, expected.bodies);
    assert.ok(admissionInvariantCheckCount > startCount + 15);
    await service.prepareEvaluationShutdown();
  } finally {
    coordinator.close();
    await rm(dir, { recursive: true, force: true });
  }
});

interface RunningServer {
  child: ChildProcessByStdio<null, Readable, Readable>;
  port: number;
  logs: () => string;
}

async function startChildServer(
  dataDir: string,
  assetsDir: string,
  extraEnv: Record<string, string> = {},
): Promise<RunningServer> {
  const args = ["--import", "tsx", crashServerPath];
  const child = spawn(process.execPath, args, {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      JVC_DATA_DIR: dataDir,
      JVC_ASSETS_DIR: assetsDir,
      JVC_SERVER_ID: "crash-recovery-test",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logBuf = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    logBuf += chunk;
  });
  const port = await new Promise<number>((resolve, reject) => {
    let lineBuf = "";
    const onData = (chunk: string) => {
      logBuf += chunk;
      lineBuf += chunk;
      for (const line of lineBuf.split("\n")) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === "listening" && parsed.address?.port) {
            child.stdout.off("data", onData);
            resolve(Number(parsed.address.port));
            return;
          }
        } catch {}
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code, signal) =>
      reject(
        new Error(
          `server exited before listening (${code ?? signal}): ${logBuf}`,
        ),
      ),
    );
  });
  child.stdout.on("data", (chunk) => {
    logBuf += chunk;
  });
  return { child, port, logs: () => logBuf };
}

function httpRequest(
  port: number,
  method: string,
  path: string,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        headers: body
          ? {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function stopServerGracefully(srv: RunningServer): Promise<void> {
  if (srv.child.exitCode !== null || srv.child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) =>
    srv.child.once("exit", () => resolve()),
  );
  srv.child.kill("SIGTERM");
  await exited;
}

async function waitForMaterializedManifest(port: number): Promise<any> {
  const start = performance.now();
  for (;;) {
    const res = await httpRequest(port, "GET", "/api/v1/manifest");
    const manifest = JSON.parse(res.body);
    if (manifest.code !== "starting") assert.equal(res.status, 200);
    if (res.status === 200 && manifest.accepted_cursor === manifest.materialized_cursor)
      return manifest;
    if (performance.now() - start >= 60_000)
      throw new Error(
        "Timed out after 60000 ms. The materialized cursor did not catch up.",
      );
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("7.6.5 process stops after object files, during commit, after commit before 201, and after 201 recover cleanly with exact manifest", async () => {
  const root = await makeTempDir("jvc-h1-crash-765-");
  const assetsDir = join(root, "assets");
  await mkdir(assetsDir, { recursive: true });

  const seed = new Uint8Array(32).fill(73);
  const baseDef = definitionBody("xendo", "x1 is kind to x2 in actions x3");
  const baseRecord = createEvent(
    seed,
    [],
    "1".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(baseDef.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    baseDef.body,
  );
  const targetDef = definitionBody("cnino", "x1 is new to x2 in feature x3");
  const targetRecord = createEvent(
    seed,
    [baseRecord.envelope.id],
    "2".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(targetDef.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    targetDef.body,
  );
  const basePayload = JSON.stringify(baseRecord);
  const targetPayload = JSON.stringify(targetRecord);

  try {
    const refDir = join(root, "unbroken");
    const refSrv = await startChildServer(refDir, assetsDir);
    let unbrokenManifest1: any;
    let unbrokenManifest2: any;
    try {
      assert.equal(
        (await httpRequest(refSrv.port, "POST", "/api/v1/events", basePayload))
          .status,
        201,
      );
      unbrokenManifest1 = await waitForMaterializedManifest(refSrv.port);
      assert.equal(
        (
          await httpRequest(
            refSrv.port,
            "POST",
            "/api/v1/events",
            targetPayload,
          )
        ).status,
        201,
      );
      unbrokenManifest2 = await waitForMaterializedManifest(refSrv.port);
    } finally {
      await stopServerGracefully(refSrv);
    }

    for (const point of ["after_object_files", "during_commit"] as const) {
      const dataDir = join(root, `case-${point}`);
      const s1 = await startChildServer(dataDir, assetsDir, {
        JVC_CRASH_STOP_POINT: point,
        JVC_CRASH_TARGET_EVENT_ID: targetRecord.envelope.id,
      });
      assert.equal(
        (await httpRequest(s1.port, "POST", "/api/v1/events", basePayload))
          .status,
        201,
      );
      await waitForMaterializedManifest(s1.port);

      const killed = new Promise<NodeJS.Signals | null>((resolve) =>
        s1.child.once("exit", (_code, signal) => resolve(signal)),
      );
      await assert.rejects(
        httpRequest(s1.port, "POST", "/api/v1/events", targetPayload),
      );
      assert.equal(await killed, "SIGKILL");

      const s2 = await startChildServer(dataDir, assetsDir);
      try {
        const afterRestart = await waitForMaterializedManifest(s2.port);
        assert.deepEqual(afterRestart, unbrokenManifest1);
        assert.equal(
          (
            await httpRequest(
              s2.port,
              "GET",
              `/api/v1/events/${encodeURIComponent(targetRecord.envelope.id)}`,
            )
          ).status,
          404,
        );
        assert.equal(
          (
            await httpRequest(
              s2.port,
              "POST",
              "/api/v1/events",
              targetPayload,
            )
          ).status,
          201,
        );
        const afterRetry = await waitForMaterializedManifest(s2.port);
        assert.deepEqual(afterRetry, unbrokenManifest2);
      } finally {
        await stopServerGracefully(s2);
      }
    }

    {
      const dataDir = join(root, "case-after_commit_before_201");
      const s1 = await startChildServer(dataDir, assetsDir, {
        JVC_CRASH_STOP_POINT: "after_commit_before_201",
        JVC_CRASH_TARGET_EVENT_ID: targetRecord.envelope.id,
      });
      assert.equal(
        (await httpRequest(s1.port, "POST", "/api/v1/events", basePayload))
          .status,
        201,
      );
      await waitForMaterializedManifest(s1.port);

      const killed = new Promise<NodeJS.Signals | null>((resolve) =>
        s1.child.once("exit", (_code, signal) => resolve(signal)),
      );
      await assert.rejects(
        httpRequest(s1.port, "POST", "/api/v1/events", targetPayload),
      );
      assert.equal(await killed, "SIGKILL");

      const s2 = await startChildServer(dataDir, assetsDir);
      try {
        const afterRestart = await waitForMaterializedManifest(s2.port);
        assert.deepEqual(afterRestart, unbrokenManifest2);
        const retry = await httpRequest(
          s2.port,
          "POST",
          "/api/v1/events",
          targetPayload,
        );
        assert.equal(retry.status, 200);
        assert.equal(JSON.parse(retry.body).admission, "duplicate");
      } finally {
        await stopServerGracefully(s2);
      }
    }

    {
      const dataDir = join(root, "case-after_201");
      const s1 = await startChildServer(dataDir, assetsDir, {
        JVC_CRASH_STOP_POINT: "after_201",
        JVC_CRASH_TARGET_EVENT_ID: targetRecord.envelope.id,
      });
      assert.equal(
        (await httpRequest(s1.port, "POST", "/api/v1/events", basePayload))
          .status,
        201,
      );
      await waitForMaterializedManifest(s1.port);

      const res201 = await httpRequest(
        s1.port,
        "POST",
        "/api/v1/events",
        targetPayload,
      );
      assert.equal(res201.status, 201);
      assert.ok(
        JSON.parse(res201.body).reasons.includes("evaluation_pending"),
      );
      const killed = new Promise<NodeJS.Signals | null>((resolve) =>
        s1.child.once("exit", (_code, signal) => resolve(signal)),
      );
      s1.child.kill("SIGKILL");
      assert.equal(await killed, "SIGKILL");

      const s2 = await startChildServer(dataDir, assetsDir);
      try {
        const afterRestart = await waitForMaterializedManifest(s2.port);
        assert.deepEqual(afterRestart, unbrokenManifest2);
        const evRes = await httpRequest(
          s2.port,
          "GET",
          `/api/v1/events/${encodeURIComponent(targetRecord.envelope.id)}`,
        );
        assert.equal(evRes.status, 200);
        assert.equal(
          contentHash(utf8(evRes.body)),
          contentHash(
            utf8(canonicalize(utf8(JSON.stringify(targetRecord.envelope)))),
          ),
        );
      } finally {
        await stopServerGracefully(s2);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
