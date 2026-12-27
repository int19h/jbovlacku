import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import { withAdmissionInvariantsSuspended } from "./fixtures/reference-admission.ts";

let countingPrimitives = false;
let observedWasmHashBytes = 0;
let observedCanonicalizeBytes = 0;
let observedEnvelopeLinesEncoded = 0;
let observedNativeDigestBytes = 0;

// Hook WebAssembly.instantiate before core initializes so every WASM content_hash
// and runtime_canonicalize call is counted directly at the WASM boundary.
const origInstantiate = WebAssembly.instantiate;
WebAssembly.instantiate = (async (
  source: BufferSource | WebAssembly.Module,
  imports?: WebAssembly.Imports,
) => {
  const res: any = await origInstantiate(source as any, imports);
  const inst: WebAssembly.Instance = res.instance ?? res;
  const origContentHash = inst.exports.content_hash as (
    ptr: number,
    len: number,
  ) => unknown;
  const origCanonicalize = inst.exports.runtime_canonicalize as (
    ptr: number,
    len: number,
  ) => unknown;
  const wrappedExports = {
    ...inst.exports,
    content_hash(ptr: number, len: number) {
      if (countingPrimitives) observedWasmHashBytes += len;
      return origContentHash(ptr, len);
    },
    runtime_canonicalize(ptr: number, len: number) {
      if (countingPrimitives) observedCanonicalizeBytes += len;
      return origCanonicalize(ptr, len);
    },
  };
  const wrappedInst = new Proxy(inst, {
    get(target, prop) {
      if (prop === "exports") return wrappedExports;
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return res.instance ? { ...res, instance: wrappedInst } : wrappedInst;
}) as typeof WebAssembly.instantiate;

const origEncode = TextEncoder.prototype.encode;
TextEncoder.prototype.encode = function (input = "") {
  if (
    countingPrimitives &&
    input.endsWith("\n") &&
    input.includes('"signature":')
  ) {
    observedEnvelopeLinesEncoded++;
  }
  return origEncode.call(this, input);
};

const origEncodeInto = TextEncoder.prototype.encodeInto;
TextEncoder.prototype.encodeInto = function (source, destination) {
  if (
    countingPrimitives &&
    source.endsWith("\n") &&
    source.includes('"signature":')
  ) {
    observedEnvelopeLinesEncoded++;
  }
  return origEncodeInto.call(this, source, destination);
};

const origDigest = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = async (algorithm, data) => {
  if (countingPrimitives) observedNativeDigestBytes += data.byteLength;
  return origDigest(algorithm, data);
};

const {
  canonicalize,
  contentHash,
  createEvent,
  initializeCore,
  utf8,
  wordId,
} = await import("../../core/src/index.ts");
const { DictionaryService } = await import("../src/service.ts");
const { SqlRowsCoordinator } = await import("../src/sql-coordinator.ts");
const { emptyState } = await import("../src/storage.ts");
const { projectVerifiedRecord } = await import("../src/verified-records.ts");
import type { ObjectStore, StoredEvent } from "../src/storage.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

interface AdmissionWorkCounts {
  jsHashBytes: number;
  canonicalizeBytes: number;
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
  return withAdmissionInvariantsSuspended(async () => {
    const root = process.env.JVC_TEST_ROOT ?? tmpdir();
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(
      join(root, `admission-work-${recordCount}-`),
    );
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
      readTransaction<T>(operation: () => T): T {
        database.exec("BEGIN");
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
    const envBytes = utf8(
      canonicalize(utf8(JSON.stringify(realDef.envelope))),
    );
    const bodyBytes = utf8(canonicalize(utf8(JSON.stringify(realDef.body))));
    const envHash = contentHash(envBytes);
    const bodyHash = realDef.envelope.header.content!.hash;
    await objects.put(envHash, envBytes);
    await objects.put(bodyHash, bodyBytes);
    const sigBytes = Array.from(
      Uint8Array.from(atob(realDef.envelope.signature), (c) =>
        c.charCodeAt(0),
      ),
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

    // The opening path establishes the derived format before any admission.
    // Its one-time reset is not admission work, so it runs before the count.
    await coordinator.ensureDerivedFormat();
    const service = new DictionaryService(objects, coordinator, {
      serverId: "work-count-test",
      policyUrl: "https://example.invalid/policy",
      asyncMaterialization: true,
    });
    // Disable background evaluation after admission so only admission-to-201 work runs.
    (service as any).queueMaterialization = () => {};
    // Establish initial current snapshot once before measuring the one judgment admission.
    const initRes = await service.fetch(
      new Request("http://localhost/api/v1/inventory?kind=events&limit=1"),
    );
    assert.equal(initRes.status, 200);

    try {
      const judgment = createEvent(
        new Uint8Array(32).fill(211),
        [],
        "f".repeat(32),
        { kind: "judgment.set", target: realDef.envelope.id, value: "bless" },
        null,
      );
      const judgmentBytes = utf8(JSON.stringify(judgment));

      observedWasmHashBytes = 0;
      observedCanonicalizeBytes = 0;
      observedEnvelopeLinesEncoded = 0;
      observedNativeDigestBytes = 0;
      countingWrites = true;
      countingPrimitives = true;
      let response: Response;
      try {
        response = await service.admit(judgmentBytes);
      } finally {
        countingPrimitives = false;
        countingWrites = false;
      }
      assert.equal(response.status, 201);

      return {
        jsHashBytes: observedWasmHashBytes,
        canonicalizeBytes: observedCanonicalizeBytes,
        envelopeLinesJoined: observedEnvelopeLinesEncoded,
        coordinatorWrittenBytes,
        nativeHashBytes: observedNativeDigestBytes,
      };
    } finally {
      database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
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
    large.canonicalizeBytes <=
      Math.max(1, Math.floor(small.canonicalizeBytes * 1.5)),
    `canonicalizeBytes grew with dictionary size: 2k=${small.canonicalizeBytes}, 20k=${large.canonicalizeBytes}`,
  );
  assert.ok(
    large.coordinatorWrittenBytes <=
      Math.floor(small.coordinatorWrittenBytes * 1.5),
    `coordinatorWrittenBytes grew with dictionary size: 2k=${small.coordinatorWrittenBytes}, 20k=${large.coordinatorWrittenBytes}`,
  );
  assert.ok(
    large.nativeHashBytes > small.nativeHashBytes * 5 &&
      large.nativeHashBytes <= Math.floor(small.nativeHashBytes * 12),
    `expected nativeHashBytes to reflect exactly one kept-buffer SHA-256 pass: 2k=${small.nativeHashBytes}, 20k=${large.nativeHashBytes}`,
  );
});
