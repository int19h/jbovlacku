import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import {
  canonicalize,
  contentHash,
  createEvent,
  identityFromSeed,
  initializeCore,
  signHeader,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService, canonicalStoredEnvelope } from "../src/service.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

let nonceCounter = 0;
const nonce = () => String(++nonceCounter).padStart(32, "0");
const word = { language: "jbo" as const, spelling: "klama" };
const action = () => ({
  kind: "definition.publish",
  word: wordId(word),
  language: "en",
  parents: [],
  origin: "native",
});
const bodyText = (text: string) => ({
  word,
  language: "en",
  text: [[text]],
  frame: null,
  operands: [],
  glosses: [{ language: "en", text: "go", sense: null }],
  notes: [],
  etymology: { text: [], formation: null, compound: null },
  examples: [],
  classification: { kind: "gismu", selmaho: [] },
  labels: [],
  sources: [],
  license: { expression: "CC0-1.0", url: null, attribution: "quota" },
  legacy: null,
});

function definition(seedByte: number, text = "x1 goes to x2") {
  return createEvent(
    new Uint8Array(32).fill(seedByte),
    [],
    nonce(),
    action(),
    bodyText(text),
  );
}

/** A signed record whose body is missing, and the same record with its body. */
function bodylessPair(seedByte: number) {
  const seed = new Uint8Array(32).fill(seedByte);
  const body = bodyText("a late body");
  const encoded = utf8(canonicalize(utf8(JSON.stringify(body))));
  const header = {
    version: 1,
    issuer: identityFromSeed(seed),
    previous: [],
    nonce: nonce(),
    action: action(),
    content: { hash: contentHash(encoded), bytes: encoded.byteLength },
  };
  const envelope = signHeader(seed, header as any);
  return { empty: { envelope, body: null }, full: { envelope, body } };
}

function fixture(quota?: number) {
  const objects = new Map<string, Uint8Array>();
  const puts: string[] = [];
  const coordinator = new MemoryCoordinator();
  const options: any = {
    serverId: "write-quota",
    policyUrl: "https://example.invalid/policy",
    allowPrototypeBatch: true,
    storageQuotaBytes: quota,
  };
  const store = {
    get: async (hash: string) => objects.get(hash)?.slice() ?? null,
    put: async (hash: string, bytes: Uint8Array) => {
      puts.push(hash);
      objects.set(hash, bytes.slice());
    },
  };
  const service = new DictionaryService(store, coordinator, options);
  const post = (path: string, body: string, type = "application/json") =>
    service.fetch(
      new Request(`http://localhost/api/v1${path}`, {
        method: "POST",
        headers: { "content-type": type },
        body,
      }),
      "198.51.100.1",
    );
  const freshSum = async () => {
    const state = coordinator.state;
    let envelopeBytes = 0;
    const bodies = new Map<string, number>();
    for (const [id, event] of Object.entries(state.events)) {
      envelopeBytes += utf8(canonicalStoredEnvelope(id, event)).byteLength;
      if (event.body_hash !== null && event.header.content)
        bodies.set(
          `${event.body_hash}|${event.header.content.bytes}`,
          event.header.content.bytes,
        );
    }
    let bodyBytes = 0;
    for (const size of bodies.values()) bodyBytes += size;
    let selectionBytes = 0;
    for (const hash of state.selections)
      selectionBytes += (await objects.get(hash))!.byteLength;
    return envelopeBytes + bodyBytes + selectionBytes;
  };
  return {
    service,
    coordinator,
    objects,
    puts,
    options,
    store,
    event: (record: unknown) => post("/events", JSON.stringify(record)),
    batch: (records: unknown[]) =>
      post(
        "/prototype/batch",
        records.map((record) => JSON.stringify(record)).join("\n") + "\n",
        "application/x-ndjson",
      ),
    selection: (ids: string[]) =>
      post("/import-selections", JSON.stringify(ids)),
    freshSum,
    counter: () => {
      const kept = (service as any).ensureKeptState(coordinator.state);
      return (service as any).keptBytes(kept);
    },
    /** Admit with the quota off, then report the bytes that admission added. */
    measure: async (record: unknown) => {
      const before = await freshSum();
      const answer = await post("/events", JSON.stringify(record));
      assert.equal(answer.status, 201);
      return (await freshSum()) - before;
    },
  };
}

test("7: growth past the quota is refused, equality and no growth pass", async () => {
  const f = fixture();
  const first = definition(1);
  assert.equal((await f.event(first)).status, 201);
  const growth = await f.measure(definition(2));
  assert.ok(growth > 0);
  const used = await f.freshSum();
  assert.equal(f.counter(), used);

  // Exactly the current usage: a duplicate is permitted, growth is not.
  f.options.storageQuotaBytes = used;
  assert.equal((await f.event(first)).status, 200);
  const third = definition(3);
  const refused = await f.event(third);
  assert.equal(refused.status, 503);
  const body = (await refused.json()) as any;
  assert.equal(body.code, "storage_quota");
  assert.equal(body.event, null);
  assert.equal(body.field, null);
  assert.equal(refused.headers.get("retry-after"), "3600");
  assert.equal(refused.headers.get("cache-control"), "no-store");
  assert.equal(f.coordinator.state.events[third.envelope.id], undefined);
  assert.equal(f.counter(), used);
  assert.equal(await f.freshSum(), used);

  // Room for exactly one more such record admits it, to the byte.
  f.options.storageQuotaBytes = used + growth;
  const exact = await f.measure(definition(4));
  assert.equal(exact, growth);
  assert.equal(f.counter(), used + growth);
  assert.equal(f.counter(), await f.freshSum());
});

test("7: a lowered quota still permits a change without net growth", async () => {
  const f = fixture();
  const first = definition(1);
  assert.equal((await f.event(first)).status, 201);
  const used = await f.freshSum();
  f.options.storageQuotaBytes = 1;
  assert.equal((await f.event(first)).status, 200);
  assert.equal(f.counter(), used);
  assert.equal(Object.keys(f.coordinator.state.events).length, 1);
});

test("7: the counter matches a fresh sum after sharing, late fill, batch and selection", async () => {
  const f = fixture();
  const a = definition(1);
  const b = definition(2);
  assert.equal((await f.batch([a, b])).status, 201);
  assert.equal(f.counter(), await f.freshSum());
  // A shared body counts once even under a different envelope.
  const shared = definition(3);
  shared.envelope.header.content = a.envelope.header.content;
  assert.equal((await f.event(shared)).status, 201);
  assert.equal(f.counter(), await f.freshSum());
  // A selection adds its own canonical object.
  assert.equal((await f.selection([a.envelope.id])).status, 201);
  assert.equal(f.counter(), await f.freshSum());
  const withSelection = await f.freshSum();
  // A late body fills a bodyless record and counts once.
  const pair = bodylessPair(4);
  assert.equal((await f.event(pair.empty)).status, 201);
  assert.equal(f.counter(), await f.freshSum());
  assert.equal((await f.event(pair.full)).status, 200);
  assert.equal(f.counter(), await f.freshSum());
  assert.ok((await f.freshSum()) > withSelection);
  // A restart rebuilds the same counter from authority. The selection sizes
  // are read once before writes, as the quota path does.
  const restarted = new DictionaryService(f.store, f.coordinator, {
    serverId: "write-quota",
    policyUrl: "https://example.invalid/policy",
  });
  const kept = (restarted as any).ensureKeptState(f.coordinator.state);
  await (restarted as any).learnSelectionSizes(f.coordinator.state, kept);
  assert.equal((restarted as any).keptBytes(kept), await f.freshSum());
});

test("7: a batch that would only partly fit is refused whole", async () => {
  const f = fixture();
  assert.equal((await f.event(definition(1))).status, 201);
  const used = await f.freshSum();
  f.options.storageQuotaBytes = used + 1;
  const answer = await f.batch([definition(2), definition(3)]);
  assert.equal(answer.status, 503);
  assert.equal(((await answer.json()) as any).code, "storage_quota");
  assert.equal(Object.keys(f.coordinator.state.events).length, 1);
  assert.equal(f.counter(), used);
  assert.equal(await f.freshSum(), used);
});

test("7: a failed commit leaves the counter as it was", async () => {
  const f = fixture();
  assert.equal((await f.event(definition(1))).status, 201);
  const used = await f.freshSum();
  const base = f.coordinator.applyAdmission.bind(f.coordinator);
  f.coordinator.applyAdmission = async () => null;
  const answer = await f.event(definition(2));
  assert.equal(answer.status, 503);
  assert.equal(((await answer.json()) as any).code, "busy");
  assert.equal(f.counter(), used);
  assert.equal(await f.freshSum(), used);
  f.coordinator.applyAdmission = base;
  assert.equal((await f.event(definition(3))).status, 201);
  assert.equal(f.counter(), await f.freshSum());
});

test("7: two writes race for the last bytes and the duplicate retry passes", async () => {
  const f = fixture();
  assert.equal((await f.event(definition(1))).status, 201);
  const growth = await f.measure(definition(2));
  const used = await f.freshSum();
  // Make room for exactly one more record of that size, then race two copies.
  f.options.storageQuotaBytes = used + growth;
  const third = definition(3);
  const [one, two] = await Promise.all([f.event(third), f.event(third)]);
  assert.deepEqual([one.status, two.status].sort(), [200, 201]);
  assert.equal(f.counter(), await f.freshSum());
  assert.equal(Object.keys(f.coordinator.state.events).length, 3);
});

test("7: the quota is off by default and nothing else limits the dictionary", async () => {
  const f = fixture();
  for (let i = 0; i < 12; i++)
    assert.equal((await f.event(definition(i + 1))).status, 201);
  assert.equal(f.counter(), await f.freshSum());
  assert.equal(f.options.storageQuotaBytes, undefined);
});

/** Every field of the kept state that a write can change, as plain values. */
function keptShape(f: ReturnType<typeof fixture>) {
  const kept = (f.service as any).ensureKeptState(f.coordinator.state);
  const entries = (m: Map<string, unknown>) => [...m.entries()].sort();
  return {
    bytes: (f.service as any).keptBytes(kept),
    retainedBodyBytes: kept.retainedBodyBytes,
    selectionBytes: kept.selectionBytes,
    retainedBodySizes: entries(kept.retainedBodySizes),
    bodyCounts: entries(kept.bodyCounts),
    selectionSizes: entries(kept.selectionSizes),
    missingBodyEvents: [...kept.missingBodyEvents.keys()].sort(),
    envelopeIds: [...kept.envelopes.ids],
    envelopeBytes: kept.envelopes.bytes().byteLength,
    eventIds: [...kept.eventIdsJson.ids],
    bodyIds: [...kept.bodiesJson.ids],
    snapshotIds: [...kept.snapshotEvents.sortedIds()],
    contentKey: kept.contentKey,
  };
}

test("7: a quota refusal with a distinct body leaves every kept field as it was", async () => {
  const f = fixture();
  assert.equal((await f.event(definition(1, "first body"))).status, 201);
  const used = await f.freshSum();
  const before = keptShape(f);
  f.options.storageQuotaBytes = used;
  // A distinct, larger body: the staged delta is not zero.
  const big = definition(2, "a much larger body ".repeat(200));
  const refused = await f.event(big);
  assert.equal(refused.status, 503);
  assert.equal(((await refused.json()) as any).code, "storage_quota");
  assert.deepEqual(keptShape(f), before, "a refusal changed the kept state");
  assert.equal(f.counter(), used);
  assert.equal(await f.freshSum(), used);
  // Repeating the refusal must not make room.
  for (let i = 0; i < 3; i++)
    assert.equal(
      (await f.event(definition(3 + i, "another body ".repeat(150)))).status,
      503,
    );
  assert.deepEqual(keptShape(f), before);
  // The next accepted write still fits only when the quota allows it.
  f.options.storageQuotaBytes = undefined;
  assert.equal(
    (await f.event(definition(9, "accepted after refusals"))).status,
    201,
  );
  assert.equal(f.counter(), await f.freshSum());
});

test("7: a failed commit and a lost revision leave the counter at the real sum", async () => {
  const f = fixture();
  assert.equal((await f.event(definition(1, "first body"))).status, 201);
  const used = await f.freshSum();
  const before = keptShape(f);
  const base = f.coordinator.applyAdmission.bind(f.coordinator);
  f.coordinator.applyAdmission = async () => null;
  assert.equal(
    (await f.event(definition(2, "a distinct body for the failure"))).status,
    503,
  );
  assert.deepEqual(
    keptShape(f),
    before,
    "a failed commit changed the kept state",
  );
  assert.equal(f.counter(), used);
  // A lost revision once, then the retry commits.
  let calls = 0;
  f.coordinator.applyAdmission = async (...args: Parameters<typeof base>) => {
    calls++;
    return calls === 1 ? null : base(...args);
  };
  assert.equal(
    (await f.event(definition(3, "a distinct body for the retry"))).status,
    201,
  );
  assert.equal(calls, 2);
  assert.equal(f.counter(), await f.freshSum());
  f.coordinator.applyAdmission = base;
});

test("7: a refused batch and a refused selection leave every kept field as they were", async () => {
  const f = fixture();
  assert.equal((await f.event(definition(1, "first body"))).status, 201);
  const used = await f.freshSum();
  const before = keptShape(f);
  f.options.storageQuotaBytes = used;
  const batch = await f.batch([
    definition(2, "batch body one ".repeat(80)),
    definition(3, "batch body two ".repeat(80)),
  ]);
  assert.equal(batch.status, 503);
  assert.deepEqual(
    keptShape(f),
    before,
    "a refused batch changed the kept state",
  );
  const selection = await f.selection([
    definition(4, "selection body").envelope.id,
  ]);
  assert.equal(selection.status, 503);
  assert.deepEqual(
    keptShape(f),
    before,
    "a refused selection changed the kept state",
  );
  assert.equal(f.counter(), used);
  assert.equal(await f.freshSum(), used);
  f.options.storageQuotaBytes = undefined;
  assert.equal(
    (await f.selection([definition(5, "later selection").envelope.id])).status,
    201,
  );
  assert.equal(f.counter(), await f.freshSum());
});
