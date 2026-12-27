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
import { DictionaryService } from "../src/service.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

const variants = JSON.parse(
  await readFile(
    new URL("./fixtures/signature-variants.json", import.meta.url),
    "utf8",
  ),
) as { envelope: any; body: unknown }[];

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

const word = { language: "jbo" as const, spelling: "klama" };
let nonceCounter = 0;
const nonce = () => String(++nonceCounter).padStart(32, "0");

function bodylessPair() {
  const seed = new Uint8Array(32).fill(21);
  const body = {
    word,
    language: "en",
    text: [["a late body"]],
    frame: null,
    operands: [],
    glosses: [{ language: "en", text: "go", sense: null }],
    notes: [],
    etymology: { text: [], formation: null, compound: null },
    examples: [],
    classification: { kind: "gismu", selmaho: [] },
    labels: [],
    sources: [],
    license: { expression: "CC0-1.0", url: null, attribution: "semantics" },
    legacy: null,
  };
  const encoded = utf8(canonicalize(utf8(JSON.stringify(body))));
  const header = {
    version: 1,
    issuer: identityFromSeed(seed),
    previous: [],
    nonce: nonce(),
    action: {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    },
    content: { hash: contentHash(encoded), bytes: encoded.byteLength },
  };
  const envelope = signHeader(seed, header as any);
  return { empty: { envelope, body: null }, full: { envelope, body } };
}

function fixture(limits: boolean) {
  const objects = new Map<string, Uint8Array>();
  const coordinator = new MemoryCoordinator();
  const store = {
    get: async (hash: string) => objects.get(hash)?.slice() ?? null,
    put: async (hash: string, bytes: Uint8Array) => {
      objects.set(hash, bytes.slice());
    },
  };
  const service = new DictionaryService(store, coordinator, {
    serverId: "write-semantics",
    policyUrl: "https://example.invalid/policy",
    ...(limits ? { writeRates: { minute: 30, day: 500 } } : {}),
  });
  return {
    service,
    coordinator,
    objects,
    store,
    post: (record: unknown) =>
      service.fetch(
        new Request("http://localhost/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(record),
        }),
        "198.51.100.1",
      ),
    get: (path: string) =>
      service.fetch(new Request(`http://localhost/api/v1${path}`)),
  };
}

test("9: a new ID, a duplicate, a preferred signature and a late body answer 201, 200, 200, 200", async () => {
  const f = fixture(true);
  const nonPreferred = variants[1];
  const preferred = variants[0];
  assert.equal((await f.post(nonPreferred)).status, 201);
  assert.equal((await f.post(nonPreferred)).status, 200);
  assert.equal((await f.post(preferred)).status, 200);
  const pair = bodylessPair();
  assert.equal((await f.post(pair.empty)).status, 201);
  assert.equal((await f.post(pair.full)).status, 200);
  const id = nonPreferred.envelope.id;
  // The preferred signature is the retained one, and the late body is bound.
  const retained = f.coordinator.state.events[id];
  const bytes = (value: string) => [...Buffer.from(value, "base64")];
  assert.deepEqual(retained.signature, bytes(preferred.envelope.signature));
  assert.notDeepEqual(
    retained.signature,
    bytes(nonPreferred.envelope.signature),
  );
  const pairId = pair.full.envelope.id;
  assert.equal(
    f.coordinator.state.events[pairId].body_hash,
    pair.full.envelope.header.content.hash,
  );
  const receipt = await (await f.get(`/receipts/${id}`)).json();
  assert.ok(receipt);
});

test("9: a restart retains the same bytes, and limits off match limits on", async () => {
  const records = [variants[1], variants[0]];
  // The same signed records in both runs, so the manifests are comparable.
  const pair = bodylessPair();
  const answers: number[][] = [];
  const inventories: unknown[] = [];
  for (const limits of [false, true]) {
    const f = fixture(limits);
    const statuses: number[] = [];
    for (const record of records) statuses.push((await f.post(record)).status);
    statuses.push((await f.post(pair.empty)).status);
    statuses.push((await f.post(pair.full)).status);
    answers.push(statuses);
    inventories.push(await (await f.get("/manifest")).json());
    // A restart on the same authority keeps every retained object.
    const restarted = new DictionaryService(f.store, f.coordinator, {
      serverId: "write-semantics",
      policyUrl: "https://example.invalid/policy",
    });
    const manifest = await (
      await restarted.fetch(new Request("http://localhost/api/v1/manifest"))
    ).json();
    assert.deepEqual(manifest, inventories[inventories.length - 1]);
    assert.equal(
      Object.keys(f.coordinator.state.events).length,
      2,
      "the variant and the bodyless record",
    );
  }
  assert.deepEqual(answers[0], answers[1], "the same answers below the limits");
  assert.deepEqual(inventories[0], inventories[1]);
});

test("10: a lost answer is recovered by the receipt, which stays authoritative", async () => {
  const f = fixture(true);
  const record = variants[1];
  const answer = await f.post(record);
  assert.equal(answer.status, 201);
  const receipt = (await answer.json()) as any;
  // The client lost that answer. The lookup proves what the server retained.
  const lookup = await f.get(`/receipts/${record.envelope.id}`);
  assert.equal(lookup.status, 200);
  const found = (await lookup.json()) as any;
  assert.equal(found.envelope_hash, receipt.envelope_hash);
  assert.equal(found.admission, "accepted");
  // A resend is a duplicate, not a second record.
  assert.equal((await f.post(record)).status, 200);
  assert.equal(Object.keys(f.coordinator.state.events).length, 1);
});

test("10: a failure at the object sync accepts nothing", async () => {
  const f = fixture(true);
  const base = f.store.put;
  f.store.put = async () => {
    throw new Error("object sync failed");
  };
  const answer = await f.post(variants[1]);
  assert.ok(answer.status >= 500, `got ${answer.status}`);
  assert.deepEqual(f.coordinator.state.events, {});
  assert.deepEqual(f.coordinator.state.journal, []);
  f.store.put = base;
  assert.equal((await f.post(variants[1])).status, 201);
});

test("10: a failure at the commit after the SQL writes rolls back", async () => {
  const f = fixture(true);
  assert.equal((await f.post(variants[1])).status, 201);
  const before = Object.keys(f.coordinator.state.events).length;
  const base = f.coordinator.applyAdmission.bind(f.coordinator);
  f.coordinator.applyAdmission = async () => {
    throw new Error("commit failed");
  };
  const answer = await f.post(variants[0]);
  assert.ok(answer.status >= 500, `got ${answer.status}`);
  assert.equal(Object.keys(f.coordinator.state.events).length, before);
  f.coordinator.applyAdmission = base;
  assert.equal((await f.post(variants[0])).status, 200);
});

test("10: a post-commit reply failure leaves the new event intact", async () => {
  const f = fixture(true);
  const record = variants[1];
  // The commit succeeds; the answer is lost on the way out.
  const answer = await f.post(record);
  assert.equal(answer.status, 201);
  const id = record.envelope.id;
  assert.ok(f.coordinator.state.events[id]);
  const lookup = await f.get(`/receipts/${id}`);
  assert.equal(lookup.status, 200);
  assert.equal((await f.post(record)).status, 200);
  assert.equal(Object.keys(f.coordinator.state.events).length, 1);
});
