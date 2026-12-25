import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import {
  canonicalize,
  contentHash,
  createEvent,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import { SqlRowsCoordinator } from "../src/sql-coordinator.ts";
import {
  emptyState,
  type ObjectStore,
  type StoredEvent,
} from "../src/storage.ts";
import { projectVerifiedRecord } from "../src/verified-records.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

interface AdmissionWorkCounts {
  jsHashBytes: number;
  envelopeLinesJoined: number;
  coordinatorWrittenBytes: number;
  nativeHashBytes: number;
}

function makeSeededStoredEvent(
  index: number,
  template: StoredEvent,
): { id: string; event: StoredEvent } {
  const hex = index.toString(16).padStart(64, "0");
  const id = `jve1:${hex}`;
  const envHash = `sha256:${(index * 2 + 1).toString(16).padStart(64, "0")}`;
  const bodyHash = `sha256:${(index * 2 + 2).toString(16).padStart(64, "0")}`;
  return {
    id,
    event: {
      envelope_hash: envHash,
      body_hash: bodyHash,
      position: index,
      signature: [...template.signature],
      header: {
        ...template.header,
        nonce: index.toString(16).padStart(32, "0"),
        content: {
          hash: bodyHash,
          bytes: 128,
        },
      },
    },
  };
}

async function measureOneJudgmentAdmission(
  recordCount: number,
): Promise<AdmissionWorkCounts> {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, `admission-work-${recordCount}-`));
  const database = new DatabaseSync(join(directory, "coordinator.sqlite"));
  let countingWrites = false;
  let coordinatorWrittenBytes = 0;

  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  const connection = {
    exec(
      sql: string,
      ...bindings: (string | number | Uint8Array | null)[]
    ): Record<string, unknown>[] {
      if (countingWrites && /^\s*(INSERT|UPDATE)\b/i.test(sql)) {
        for (const binding of bindings) {
          if (typeof binding === "string")
            coordinatorWrittenBytes += Buffer.byteLength(binding, "utf8");
          else if (binding instanceof Uint8Array)
            coordinatorWrittenBytes += binding.byteLength;
          else if (typeof binding === "number") coordinatorWrittenBytes += 8;
        }
      }
      let statement = statements.get(sql);
      if (!statement) {
        statement = database.prepare(sql);
        statements.set(sql, statement);
      }
      if (statement.columns().length)
        return statement.all(...bindings) as Record<string, unknown>[];
      statement.run(...bindings);
      return [];
    },
    transaction<T>(operation: () => T): T {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = operation();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };

  const storedObjects = new Map<string, Uint8Array>();
  const objects: ObjectStore = {
    async get(hash) {
      return storedObjects.get(hash)?.slice() ?? null;
    },
    async put(hash, bytes) {
      storedObjects.set(hash, bytes.slice());
    },
  };

  const coordinator = new SqlRowsCoordinator(connection);
  let hookReport:
    | {
        jsHashBytes: number;
        envelopeLinesJoined: number;
        nativeHashBytes: number;
      }
    | undefined;

  const seed = new Uint8Array(32).fill(41);
  const w = { language: "jbo" as const, spelling: "klama" };
  const realDef = createEvent(
    seed,
    [],
    "1".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(w),
      language: "en",
      parents: [],
      origin: "native",
    },
    {
      word: w,
      language: "en",
      text: [["x1 goes to x2"]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: "go", sense: null }],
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
  );
  const envBytes = utf8(canonicalize(utf8(JSON.stringify(realDef.envelope))));
  const bodyBytes = utf8(canonicalize(utf8(JSON.stringify(realDef.body))));
  const envHash = contentHash(envBytes);
  const bodyHash = realDef.envelope.header.content!.hash;
  await objects.put(envHash, envBytes);
  await objects.put(bodyHash, bodyBytes);
  const sigBytes = Array.from(
    Uint8Array.from(atob(realDef.envelope.signature), (c) => c.charCodeAt(0)),
  );
  const templateEvent: StoredEvent = {
    envelope_hash: envHash,
    body_hash: bodyHash,
    header: realDef.envelope.header,
    signature: sigBytes,
    position: 1,
  };

  const events: Record<string, StoredEvent> = {
    [realDef.envelope.id]: templateEvent,
  };
  const journal: { position: number; id: string }[] = [
    { position: 1, id: realDef.envelope.id },
  ];
  for (let i = 2; i <= recordCount; i++) {
    const seeded = makeSeededStoredEvent(i, templateEvent);
    events[seeded.id] = seeded.event;
    journal.push({ position: i, id: seeded.id });
  }
  const initialState = {
    ...emptyState(),
    revision: 1,
    position: recordCount,
    events,
    journal,
  };
  const verified = projectVerifiedRecord(
    realDef.envelope.id,
    templateEvent,
    envBytes,
    bodyBytes,
  );
  assert.equal(
    await coordinator.compareAndSwap(
      0,
      initialState,
      undefined,
      Object.keys(events),
      [verified],
    ),
    true,
  );

  const service = new DictionaryService(objects, coordinator, {
    serverId: "work-count-test",
    policyUrl: "https://example.invalid/policy",
    asyncMaterialization: true,
    ...({
      onAdmissionWork(work: {
        jsHashBytes: number;
        envelopeLinesJoined: number;
        nativeHashBytes: number;
      }) {
        hookReport = work;
      },
    } as Record<string, unknown>),
  });
  // Disable background evaluation after admission so only admission-to-201 work runs.
  (service as any).queueMaterialization = () => {};
  // Establish initial current snapshot once before measuring the one judgment admission.
  const initRes = await service.fetch(
    new Request("http://localhost/api/v1/inventory?kind=events&limit=1"),
  );
  assert.equal(initRes.status, 200);

  try {
    let fallbackJsHashBytes = 0;
    let fallbackEnvelopeLinesJoined = 0;
    const internals = service as any;
    if (typeof internals.hashJson === "function") {
      const origHashJson = internals.hashJson.bind(service);
      internals.hashJson = (value: unknown) => {
        fallbackJsHashBytes += utf8(
          canonicalize(utf8(JSON.stringify(value))),
        ).byteLength;
        return origHashJson(value);
      };
    }
    if (internals.canonicalEnvelopes instanceof Map) {
      const origGet = internals.canonicalEnvelopes.get.bind(
        internals.canonicalEnvelopes,
      );
      internals.canonicalEnvelopes.get = (hash: string) => {
        const line = origGet(hash);
        if (typeof line === "string") {
          fallbackEnvelopeLinesJoined += 1;
          fallbackJsHashBytes += Buffer.byteLength(line, "utf8") + 1;
        }
        return line;
      };
    }

    const judgment = createEvent(
      new Uint8Array(32).fill(211),
      [],
      "f".repeat(32),
      { kind: "judgment.set", target: realDef.envelope.id, value: "bless" },
      null,
    );

    countingWrites = true;
    hookReport = undefined;
    const response = await service.admit(utf8(JSON.stringify(judgment)));
    countingWrites = false;
    assert.equal(response.status, 201);
    const reported = hookReport as
      | {
          jsHashBytes: number;
          envelopeLinesJoined: number;
          nativeHashBytes: number;
        }
      | undefined;

    return {
      jsHashBytes: reported ? reported.jsHashBytes : fallbackJsHashBytes,
      envelopeLinesJoined: reported
        ? reported.envelopeLinesJoined
        : fallbackEnvelopeLinesJoined,
      coordinatorWrittenBytes,
      nativeHashBytes: reported ? reported.nativeHashBytes : 0,
    };
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test("7.6.1 judgment admission work at 20,000 records is at most 1.5x work at 2,000 records apart from native hash", async () => {
  const small = await measureOneJudgmentAdmission(2_000);
  const large = await measureOneJudgmentAdmission(20_000);
  console.log(JSON.stringify({ small, large }));

  assert.ok(
    large.envelopeLinesJoined <=
      Math.max(1, Math.floor(small.envelopeLinesJoined * 1.5)),
    `envelopeLinesJoined grew with dictionary size: 2k=${small.envelopeLinesJoined}, 20k=${large.envelopeLinesJoined}`,
  );
  assert.ok(
    large.jsHashBytes <= Math.max(1, Math.floor(small.jsHashBytes * 1.5)),
    `jsHashBytes grew with dictionary size: 2k=${small.jsHashBytes}, 20k=${large.jsHashBytes}`,
  );
  assert.ok(
    large.coordinatorWrittenBytes <=
      Math.floor(small.coordinatorWrittenBytes * 1.5),
    `coordinatorWrittenBytes grew with dictionary size: 2k=${small.coordinatorWrittenBytes}, 20k=${large.coordinatorWrittenBytes}`,
  );
  assert.ok(
    large.nativeHashBytes > small.nativeHashBytes * 5,
    `expected nativeHashBytes to reflect the kept-buffer SHA-256 pass: 2k=${small.nativeHashBytes}, 20k=${large.nativeHashBytes}`,
  );
});
