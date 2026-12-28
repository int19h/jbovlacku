import assert from "node:assert/strict";
import { before, afterEach, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createEvent,
  createEvaluationSession,
  canonicalize,
  contentHash,
  extractHostVerifiedRecord,
  identityFromSeed,
  initializeCore,
  rafsiPairId,
  signHeader,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService, type ServiceOptions } from "../src/service.ts";
import { claimCounts, rafsiInUse, claimEvidenceMissing } from "../src/conversions.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const bangu = { language: "jbo" as const, spelling: "bangu" };
const seed = (n: number) => new Uint8Array(32).fill(n);
function compact(ev: ReturnType<typeof createEvent>, body: "present" | "missing" = "present") {
  const wireBody = body === "missing" ? null : ev.body;
  return utf8(JSON.stringify({ envelope: ev.envelope, body: wireBody }));
}
/** A claim whose body is schema-invalid; the descriptor matches the bad bytes. */
function invalidClaim(n: number, rafsi: string, smallerThan: string) {
  const badBody = { unexpected: 1 };
  const badBytes = utf8(canonicalize(utf8(JSON.stringify(badBody))));
  for (let i = 0; i < 1000; i++) {
    const envelope = signHeader(seed(n), {
      version: 1,
      issuer: identityFromSeed(seed(n)),
      previous: [],
      nonce: i.toString(16).padStart(32, "0"),
      action: { kind: "rafsi.publish", word: wordId(bangu), assignment: rafsiPairId(wordId(bangu), rafsi), origin: "native" },
      content: { hash: contentHash(badBytes), bytes: badBytes.length },
    });
    if (envelope.id < smallerThan)
      return utf8(JSON.stringify({ envelope, body: badBody }));
  }
  throw new Error("no smaller invalid claim id found");
}
function def(n: number, nonce: string) {
  return createEvent(
    seed(n),
    [],
    nonce,
    { kind: "definition.publish", word: wordId(bangu), language: "en", parents: [], origin: "native" },
    {
      word: bangu, language: "en", text: [["A language."]], frame: null, operands: [],
      glosses: [], notes: [], etymology: { text: [], formation: null, compound: null },
      examples: [], classification: { kind: "gismu", selmaho: [] }, labels: [], sources: [],
      license: { expression: "CC0-1.0", url: null, attribution: "" }, legacy: null,
    },
  );
}
function claim(n: number, rafsi: string, nonce: string, previous: string[] = []) {
  return createEvent(
    seed(n),
    previous,
    nonce,
    { kind: "rafsi.publish", word: wordId(bangu), assignment: rafsiPairId(wordId(bangu), rafsi), origin: "native" },
    { word: bangu, rafsi, rationale: [["x"]], sources: [], legacy: null },
  );
}
function compromise(n: number, previous: string[], safe: string[], nonce: string) {
  return createEvent(seed(n), previous, nonce, { kind: "identity.compromise", safe }, null);
}

async function fixture(extra: Partial<ServiceOptions> = {}) {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "rafsi-counts-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const coordinator = new SqliteCoordinator(join(directory, "coordinator.sqlite"), 16);
  cleanups.push(async () => coordinator.close());
  const view = createEvent(
    seed(31), [], "a".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "rafsi counts", description: [], notes: [], roots: [],
      rafsi_threshold: { numerator: 1, denominator: 1 }, H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 }, excluded: [], calculation: "simple-routes-bounds-v1",
      work: 1000, import_sets: [], account_witnesses: [], account_authority: false,
    },
  );
  const objects = new FileObjectStore(join(directory, "objects"));
  const options = {
    serverId: "rafsi-counts-test", selectedView: view.envelope.id,
    policyUrl: "https://example.invalid/local", asyncMaterialization: true, ...extra,
  };
  const service = new DictionaryService(objects, coordinator, options);
  await service.initialize();
  cleanups.push(() => service.flushMaterialization());
  const read = async (path: string): Promise<any> => {
    const response = await service.fetch(new Request("http://local.invalid/api/v1" + path));
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const admit = async (...records: Uint8Array[]) => {
    const admitted = await service.admitMany(records);
    assert.ok(admitted.receipts.every((r: any) => r.admission === "accepted"));
    await service.flushMaterialization();
    return admitted.snapshot as string;
  };
  const snapshot = async () => (await read("/manifest")).snapshot;
  const search = async (q: string) =>
    read(`/search?q=${encodeURIComponent(q)}&language=en&snapshot=${await snapshot()}&view=${view.envelope.id}`);
  const entries2 = async () => {
    const manifest = await read(`/packages/en?snapshot=${await snapshot()}&version=2`);
    const parts = await Promise.all(manifest.parts.map((p: any) => read("/package-parts/" + p.hash)));
    return parts.flat() as any[];
  };
  const wordRead = async () =>
    read(`/words/${wordId(bangu)}?snapshot=${await snapshot()}&view=${view.envelope.id}`);
  return { view, service, read, admit, snapshot, search, entries2, wordRead };
}

test("an excluded claim counts nowhere: search, packages and the word read", async () => {
  const f = await fixture();
  const definition = def(1, "1".repeat(32));
  const excludedClaim = claim(2, "zba", "2".repeat(32));
  const notice = compromise(2, [excludedClaim.envelope.id], [], "3".repeat(32));
  await f.admit(compact(f.view), compact(definition), compact(excludedClaim), compact(notice));
  // Server search and pattern search do not match the excluded claim.
  for (const q of ["zba", "zb?"]) {
    const result = await f.search(q);
    assert.ok(
      !result.hits.some((h: any) => h.word.spelling === "bangu"),
      `search ${q} must not match bangu`,
    );
  }
  // Version-2 package rows carry no rafsi from the excluded claim.
  for (const entry of await f.entries2())
    assert.deepEqual(entry.rafsi, [], "package entry rafsi must be empty");
  // The word read lists no claim and no assignment.
  const word = await f.wordRead();
  assert.deepEqual(word.rafsi, []);
  assert.deepEqual(word.assignments, []);
});

test("an excluded invalid-body claim with a smaller ID does not hide a valid claim", async () => {
  const f = await fixture();
  const definition = def(1, "1".repeat(32));
  // Carol's valid, blessed claim 'bau'.
  const carol = claim(3, "bau", "5".repeat(32));
  const bless = createEvent(seed(4), [carol.envelope.id], "6".repeat(32),
    { kind: "judgment.set", target: carol.envelope.id, value: "bless" }, null);
  // Alice's excluded invalid-body claim 'bau' with a smaller event ID.
  const aliceInvalid = invalidClaim(2, "bau", carol.envelope.id);
  const notice = compromise(2, [], [], "3".repeat(32));
  await f.admit(compact(f.view), compact(definition), compact(carol), compact(bless),
    aliceInvalid, compact(notice));
  const result = await f.search("bangu");
  const hit = result.hits.find((h: any) => h.word.spelling === "bangu");
  assert.ok(hit, "bangu is found");
  assert.deepEqual(hit.preview.rafsi, ["bau"], "the valid claim still shows");
});

test("without any cutoff, a stranger's bodyless claim with a smaller ID does not hide a valid claim", async () => {
  const f = await fixture();
  const definition = def(1, "1".repeat(32));
  const carol = claim(3, "bau", "5".repeat(32));
  const bless = createEvent(seed(4), [carol.envelope.id], "6".repeat(32),
    { kind: "judgment.set", target: carol.envelope.id, value: "bless" }, null);
  // No cutoff: a stranger's invalid-body claim with a smaller ID must not hide
  // Carol's valid claim. This is red on main too.
  const strangerInvalid = invalidClaim(2, "bau", carol.envelope.id);
  await f.admit(compact(f.view), compact(definition), compact(carol), compact(bless),
    strangerInvalid);
  const result = await f.search("bangu");
  const hit = result.hits.find((h: any) => h.word.spelling === "bangu");
  assert.ok(hit, "bangu is found");
  assert.deepEqual(hit.preview.rafsi, ["bau"], "the valid claim still shows");
});

test("the receipt answer names the ignored safe entries in signed order", async () => {
  const f = await fixture();
  const definition = def(1, "1".repeat(32));
  const foreignA = createEvent(seed(9), [], "8".repeat(32), { kind: "identity.merge" }, null);
  const foreignB = createEvent(seed(10), [], "7".repeat(32), { kind: "identity.merge" }, null);
  const signedOrder = [foreignA.envelope.id, foreignB.envelope.id].sort();
  const notice = compromise(1, [definition.envelope.id], signedOrder, "4".repeat(32));
  await f.admit(compact(f.view), compact(definition), compact(foreignA), compact(foreignB), compact(notice));
  const receipt = await f.read(`/receipts/${notice.envelope.id}`);
  assert.equal(receipt.interpretation, "effective");
  assert.ok(receipt.reasons.includes("safe_entries_ignored"));
  assert.deepEqual(receipt.ignored_safe, signedOrder);
});

test("a claim with a missing body makes rafsi_complete false, then true when the body arrives", async () => {
  const f = await fixture();
  const definition = def(1, "1".repeat(32));
  const claimEv = claim(2, "ban", "2".repeat(32));
  const complete = async () => {
    const entries = await f.entries2();
    return entries.find((e: any) => e.event === definition.envelope.id).rafsi_complete;
  };
  await f.admit(compact(f.view), compact(definition), compact(claimEv, "missing"));
  assert.equal(await complete(), false, "missing body leaves the list incomplete");
  // Supplying the body to the already-admitted envelope counts the claim and
  // completes the list again. The envelope is a duplicate; only the body is new.
  await f.service.admitMany([compact(claimEv)]);
  await f.service.flushMaterialization();
  assert.equal(await complete(), true, "the arrived body completes the list");
});

test("an excluded claim with a missing body leaves rafsi_complete true", async () => {
  const f = await fixture();
  const definition = def(1, "1".repeat(32));
  const claimEv = claim(2, "ban", "2".repeat(32));
  const notice = compromise(2, [], [], "3".repeat(32));
  await f.admit(compact(f.view), compact(definition), compact(claimEv, "missing"), compact(notice));
  const entries = await f.entries2();
  const entry = entries.find((e: any) => e.event === definition.envelope.id);
  assert.equal(entry.rafsi_complete, true, "an excluded claim is not missing evidence");
  assert.deepEqual(entry.rafsi, [], "and it indexes no spelling");
});

test("the three questions about a claim have distinct answers", async () => {
  const view = createEvent(seed(31), [], "a".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "three questions", description: [], notes: [], roots: [],
      rafsi_threshold: { numerator: 1, denominator: 1 }, H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 }, excluded: [], calculation: "simple-routes-bounds-v1",
      work: 1000, import_sets: [], account_witnesses: [], account_authority: false,
    });
  const definition = def(1, "1".repeat(32));
  const active = claim(3, "ban", "5".repeat(32));
  const retired = claim(4, "ba", "6".repeat(32));
  const retire = createEvent(seed(4), [retired.envelope.id], "6b".padEnd(32, "0"),
    { kind: "status.set", target: retired.envelope.id, value: "deprecated" }, null);
  const bodyless = claim(5, "bau", "7".repeat(32));
  const excluded = claim(6, "be", "8".repeat(32));
  const notice = compromise(6, [], [], "9".repeat(32));
  const wire = (ev: ReturnType<typeof createEvent>, body: "present" | "missing" = "present") => {
    const envBytes = utf8(canonicalize(utf8(JSON.stringify(ev.envelope))));
    const bodyBytes = body === "missing" || ev.body === null ? undefined
      : utf8(canonicalize(utf8(JSON.stringify(ev.body))));
    return extractHostVerifiedRecord(envBytes, bodyBytes);
  };
  const session = createEvaluationSession({ selected_view: view.envelope.id, import_selections: {} });
  for (const r of [wire(view), wire(definition), wire(active), wire(retired), wire(retire),
    wire(bodyless, "missing"), wire(excluded, "missing"), wire(notice)])
    session.addHostVerifiedRecord(r);
  const handle = session.finish();
  const evaluation = handle.state;
  const id = (ev: ReturnType<typeof createEvent>) => ev.envelope.id;
  // Active: counts, in use, no missing evidence.
  assert.ok(claimCounts(evaluation, id(active)));
  assert.ok(rafsiInUse(evaluation, id(active)));
  assert.ok(!claimEvidenceMissing(evaluation, id(active)));
  // Retired: still counts, but not in use now.
  assert.ok(claimCounts(evaluation, id(retired)));
  assert.ok(!rafsiInUse(evaluation, id(retired)));
  assert.ok(!claimEvidenceMissing(evaluation, id(retired)));
  // Bodyless and unexcluded: does not count, not in use, evidence missing.
  assert.ok(!claimCounts(evaluation, id(bodyless)));
  assert.ok(!rafsiInUse(evaluation, id(bodyless)));
  assert.ok(claimEvidenceMissing(evaluation, id(bodyless)));
  // Excluded and bodyless: does not count, not in use, but not missing evidence.
  assert.ok(!claimCounts(evaluation, id(excluded)));
  assert.ok(!rafsiInUse(evaluation, id(excluded)));
  assert.ok(!claimEvidenceMissing(evaluation, id(excluded)));
  handle.free();
});
