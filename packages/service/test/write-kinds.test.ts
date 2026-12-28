import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import {
  createEvent,
  identityFromSeed,
  initializeCore,
  signHeader,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

const word = { language: "jbo" as const, spelling: "klama" };
const body = {
  word,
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
  license: { expression: "CC0-1.0", url: null, attribution: "kinds" },
  legacy: null,
};

let nonceCounter = 0;
const nonce = () => String(++nonceCounter).padStart(32, "0");

function valid(seedByte = 1) {
  return createEvent(
    new Uint8Array(32).fill(seedByte),
    [],
    nonce(),
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    },
    body,
  );
}

/** A signed record whose action the core does not know, or cannot validate. */
function signedAction(seedByte: number, action: unknown) {
  const seed = new Uint8Array(32).fill(seedByte);
  const header = {
    version: 1,
    issuer: identityFromSeed(seed),
    previous: [],
    nonce: nonce(),
    action,
    content: null,
  };
  return { envelope: signHeader(seed, header as any), body: null };
}

function fixture(
  rates = { minute: 30, day: 500 } as {
    minute: number | null;
    day: number | null;
  },
) {
  const objects = new Map<string, Uint8Array>();
  const puts: string[] = [];
  const coordinator = new MemoryCoordinator();
  const service = new DictionaryService(
    {
      get: async (hash) => objects.get(hash)?.slice() ?? null,
      put: async (hash, bytes) => {
        puts.push(hash);
        objects.set(hash, bytes.slice());
      },
    },
    coordinator,
    {
      serverId: "write-kinds",
      policyUrl: "https://example.invalid/policy",
      allowPrototypeBatch: true,
      writeRates: rates,
    },
  );
  const post = (path: string, text: string, type = "application/json") =>
    service.fetch(
      new Request(`http://localhost/api/v1${path}`, {
        method: "POST",
        headers: { "content-type": type },
        body: text,
      }),
      "198.51.100.1",
    );
  return {
    service,
    coordinator,
    objects,
    puts,
    event: (record: unknown) => post("/events", JSON.stringify(record)),
    batch: (records: unknown[]) =>
      post(
        "/prototype/batch",
        records.map((record) => JSON.stringify(record)).join("\n") + "\n",
        "application/x-ndjson",
      ),
    selection: (ids: string[]) =>
      post("/import-selections", JSON.stringify(ids)),
  };
}

test("4: an unknown signed kind is 422 and stores nothing", async () => {
  const f = fixture();
  const record = signedAction(1, { kind: "not.a.kind" });
  const answer = await f.event(record);
  assert.equal(answer.status, 422);
  const refusal = (await answer.json()) as any;
  assert.equal(refusal.code, "unknown_kind");
  assert.equal(refusal.field, "/envelope/header/action/kind");
  assert.equal(answer.headers.get("retry-after"), null);
  assert.deepEqual(f.puts, []);
  assert.deepEqual(f.coordinator.state.events, {});
  assert.deepEqual(f.coordinator.state.journal, []);
  // A positive control: a known kind from the same key is admitted.
  assert.equal((await f.event(valid(1))).status, 201);
});

test("4: a missing or non-string kind is also unknown_kind", async () => {
  const f = fixture();
  for (const action of [{}, { kind: 7 }, { kind: null }, { kind: [] }]) {
    const answer = await f.event(signedAction(2, action));
    assert.equal(answer.status, 422, JSON.stringify(action));
    assert.equal(((await answer.json()) as any).code, "unknown_kind");
  }
  assert.deepEqual(f.puts, []);
});

test("4: an unknown kind in a mixed batch writes no part of it", async () => {
  const f = fixture();
  const good = valid(1);
  const answer = await f.batch([good, signedAction(3, { kind: "not.a.kind" })]);
  assert.equal(answer.status, 422);
  assert.equal(((await answer.json()) as any).code, "unknown_kind");
  assert.deepEqual(f.puts, [], "no partial writes");
  assert.deepEqual(f.coordinator.state.events, {});
  // The same batch without the unknown record is admitted whole.
  const admitted = await f.batch([good, valid(2)]);
  assert.equal(admitted.status, 201);
  assert.equal(Object.keys(f.coordinator.state.events).length, 2);
});

test("9: a known kind with an invalid action keeps its own diagnostic", async () => {
  const f = fixture();
  const answer = await f.event(signedAction(1, { kind: "definition.publish" }));
  assert.equal(answer.status, 201);
  const receipt = (await answer.json()) as any;
  assert.notEqual(receipt.code, "unknown_kind");
  assert.equal(receipt.admission, "accepted");
  // The record is retained even though its action is invalid.
  const state = f.coordinator.state;
  assert.equal(Object.keys(state.events).length, 1);
});

test("9: direct offline admission still retains an unknown signed kind", async () => {
  const f = fixture();
  const record = signedAction(1, { kind: "not.a.kind" });
  const result = await f.service.admitMany([utf8(JSON.stringify(record))]);
  assert.equal(result.receipts[0].admission, "accepted");
  const id = (record.envelope as any).id;
  assert.ok(f.coordinator.state.events[id]);
  assert.ok(f.puts.length > 0);
});

test("4: the development routes take no rate slot, in either order", async () => {
  const f = fixture({ minute: 2, day: null });
  const first = valid(1);
  assert.equal((await f.event(first)).status, 201);
  assert.equal((await f.event(valid(2))).status, 201);
  assert.equal((await f.event(valid(3))).status, 429);
  // The public allowance is spent, yet both development routes still work.
  assert.equal((await f.batch([valid(4)])).status, 201);
  assert.equal((await f.selection([first.envelope.id])).status, 201);
  // In a fresh window the development requests come first, and the whole
  // public allowance is still there afterward for the same key and network.
  const g = fixture({ minute: 2, day: null });
  const anchor = valid(1);
  assert.equal((await g.batch([anchor])).status, 201);
  assert.equal((await g.selection([anchor.envelope.id])).status, 201);
  assert.equal((await g.event(valid(1))).status, 201);
  assert.equal((await g.event(valid(1))).status, 201);
  assert.equal((await g.event(valid(1))).status, 429);
});

/** A signed envelope whose action is not an object. It still verifies. */
function signedNonObjectAction(seedByte: number, action: unknown) {
  const seed = new Uint8Array(32).fill(seedByte);
  const header = {
    version: 1,
    issuer: identityFromSeed(seed),
    previous: [],
    nonce: nonce(),
    action,
    content: null,
  };
  return { envelope: signHeader(seed, header as any), body: null };
}

test("4: a signed action that is not an object is 422, never a 5xx", async () => {
  const f = fixture();
  for (const action of [null, "definition.publish", 7, [], true]) {
    const record = signedNonObjectAction(1, action);
    const answer = await f.event(record);
    assert.equal(answer.status, 422, JSON.stringify(action));
    const body = (await answer.json()) as any;
    assert.equal(body.code, "unknown_kind");
    assert.equal(body.field, "/envelope/header/action/kind");
  }
  assert.deepEqual(f.puts, []);
  assert.deepEqual(f.coordinator.state.events, {});
  // A positive control from the same key.
  assert.equal((await f.event(valid(1))).status, 201);
});

test("4: a non-object action in a batch writes no part of it", async () => {
  const f = fixture();
  const answer = await f.batch([valid(1), signedNonObjectAction(2, null)]);
  assert.equal(answer.status, 422);
  assert.equal(((await answer.json()) as any).code, "unknown_kind");
  assert.deepEqual(f.puts, []);
  assert.deepEqual(f.coordinator.state.events, {});
});

test("9: a non-object action admitted offline does not break reads", async () => {
  const f = fixture();
  const record = signedNonObjectAction(1, null);
  const admitted = await f.service.admitMany([utf8(JSON.stringify(record))]);
  assert.equal(admitted.receipts[0].admission, "accepted");
  const issuer = (record.envelope as any).header.issuer;
  for (const path of [
    `/identities/${issuer}`,
    `/events/${(record.envelope as any).id}`,
    "/manifest",
    "/inventory?kind=events&limit=1",
  ]) {
    const answer = await f.service.fetch(
      new Request(`http://localhost/api/v1${path}`),
    );
    assert.ok(answer.status < 500, `${path} answered ${answer.status}`);
  }
});
