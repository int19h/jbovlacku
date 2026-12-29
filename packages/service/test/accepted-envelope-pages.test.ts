import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import {
  canonicalize,
  createEvent,
  identityFromSeed,
  initializeCore,
  prepareAdmission,
  signHeader,
  utf8,
} from "../../core/src/index.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import { DictionaryService } from "../src/service.ts";
import { SnapshotEvents, type SnapshotEvent } from "../src/storage.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);
const seed = new Uint8Array(32).fill(71);
const hex = (n: number, width = 64) => n.toString(16).padStart(width, "0");
const id = (n: number) => "jve1:" + hex(n);
const key = (n: number) => "ed25519:" + hex(n);
const record = (
  n: number,
  previous: string[] = [],
  note = "",
  signer = seed,
) => ({
  envelope: signHeader(signer, {
    version: 1,
    issuer: identityFromSeed(signer),
    previous: [...previous].sort(),
    nonce: hex(n, 32),
    action: { kind: "unknown", note },
    content: null,
  }),
  body: null,
});
const profile = () =>
  createEvent(
    seed,
    [],
    hex(1, 32),
    { kind: "identity.profile" },
    {
      name: "Reader",
      bio: [],
      links: [],
    },
  );
const options = {
  serverId: "history-test",
  policyUrl: "https://example.invalid",
};
const bytes = (value: unknown) => utf8(JSON.stringify(value));
const send = (service: DictionaryService, path: string) =>
  service.fetch(new Request("http://localhost/api/v1" + path));
const pin = (snapshot: string) => "snapshot=" + snapshot;
const history = (key: string, snapshot: string, query = "") =>
  `/identities/${key}/activity?accepted=1&envelopes=1&${pin(snapshot)}${query}`;
const heads = (key: string, snapshot: string, query = "") =>
  `/identity-heads/${key}?${pin(snapshot)}${query}`;
async function ok(service: DictionaryService, path: string): Promise<any> {
  const response = await send(service, path);
  assert.equal(response.status, 200, path);
  return response.json();
}

test("pinned envelopes keep forks, invalid actions and missing parent edges across writes and restart", async (t) => {
  const directory = await mkdtemp(
    join(process.env.JVC_TEST_ROOT ?? tmpdir(), "accepted-pages-"),
  );
  const objects = new FileObjectStore(join(directory, "objects"));
  const db = join(directory, "coordinator.sqlite");
  let coordinator = new SqliteCoordinator(db, 3);
  let open = true;
  t.after(async () => {
    if (open) coordinator.close();
    await rm(directory, { recursive: true, force: true });
  });
  const service = new DictionaryService(objects, coordinator, options);
  const issuer = identityFromSeed(seed);
  const parent = profile();
  const child = record(2, [parent.envelope.id]);
  const fork = record(3, [parent.envelope.id]);
  assert.equal(prepareAdmission(bytes(child)).action_valid, false);
  const old = (await service.admitMany([child, fork].map(bytes))).snapshot;
  const expected = [child.envelope, fork.envelope].sort((a, b) =>
    a.id < b.id ? -1 : 1,
  );
  const first = await ok(service, history(issuer, old, "&limit=1"));
  assert.deepEqual(first, {
    identity: issuer,
    snapshot: old,
    history: "accepted",
    envelopes: expected.slice(0, 1),
    next: expected[0].id,
  });
  const missingPin = await send(
    service,
    `/identities/${issuer}/activity?accepted=1&envelopes=1`,
  );
  assert.equal(missingPin.status, 400);
  const badCursor = await send(service, history(issuer, old, "&after=bad"));
  assert.equal(badCursor.status, 400);

  const newer = (await service.admitMany([bytes(parent)])).snapshot;
  const last = await ok(service, history(issuer, old, "&after=" + first.next));
  assert.deepEqual(last.envelopes, expected.slice(1));
  assert.equal(last.next, null);
  for (const snapshot of [old, newer]) {
    assert.deepEqual(
      (await ok(service, heads(issuer, snapshot))).heads,
      expected.map((e) => e.id),
    );
    const next = await ok(
      service,
      heads(issuer, snapshot, "&limit=1&after=" + expected[0].id),
    );
    assert.deepEqual(next.heads, [expected[1].id]);
    assert.equal(next.next, null);
  }
  const all = [...expected, parent.envelope].sort((a, b) =>
    a.id < b.id ? -1 : 1,
  );
  assert.deepEqual((await ok(service, history(issuer, newer))).envelopes, all);
  const later = (await service.admitMany([bytes(record(4))])).snapshot;
  coordinator.close();
  open = false;

  coordinator = new SqliteCoordinator(db, 3);
  open = true;
  const restarted = new DictionaryService(objects, coordinator, options);
  await restarted.initialize();
  assert.equal(
    (await ok(restarted, history(issuer, later))).envelopes.length,
    4,
  );
  const cold = await send(restarted, history(issuer, newer));
  assert.equal(cold.status, 410);
  assert.equal((await cold.json()).code, "snapshot_expired");
  assert.deepEqual(
    (await ok(restarted, heads(issuer, newer))).heads,
    expected.map((e) => e.id),
  );

  await restarted.admitMany([bytes(record(5))]);
  await restarted.admitMany([bytes(record(6))]);
  const expired = await send(restarted, history(issuer, newer));
  assert.equal(expired.status, 410);
  assert.equal((await expired.json()).code, "snapshot_expired");
});

test("caps pages by count and by UTF-8 bytes including JSON framing", async (t) => {
  const directory = await mkdtemp(
    join(process.env.JVC_TEST_ROOT ?? tmpdir(), "accepted-bytes-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const service = new DictionaryService(
    new FileObjectStore(directory),
    new MemoryCoordinator(),
    options,
  );
  const issuer = identityFromSeed(seed);
  const items = Array.from({ length: 129 }, (_, n) => record(n));
  const count = (await service.admitMany(items.map(bytes))).snapshot;
  const first = await ok(service, history(issuer, count));
  assert.equal(first.envelopes.length, 128);
  assert.equal(first.next, first.envelopes[127].id);
  const last = await ok(
    service,
    history(issuer, count, "&after=" + first.next),
  );
  assert.equal(last.envelopes.length, 1);
  assert.equal(last.next, null);
  assert.deepEqual(
    [...first.envelopes, ...last.envelopes].map((e) => e.id),
    items.map((item) => item.envelope.id).sort(),
  );

  const signer = new Uint8Array(32).fill(72);
  const largeIssuer = identityFromSeed(signer);
  const baseline = utf8(
    canonicalize(bytes(record(0, [], "", signer).envelope)),
  ).length;
  const cap = 512 * 1024;
  const padding = cap - 32 * baseline - 31 - 100;
  const large = Array.from({ length: 32 }, (_, n) => {
    const length = Math.floor(padding / 32) + Number(n < padding % 32);
    return record(
      n,
      [],
      "é".repeat(Math.floor(length / 2)) + "a".repeat(length % 2),
      signer,
    );
  });
  const snapshot = (await service.admitMany(large.map(bytes))).snapshot;
  const expected = large
    .map((r) => r.envelope)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const reads = t.mock.method(SnapshotEvents.prototype, "get");
  const response = await send(service, history(largeIssuer, snapshot));
  const raw = await response.text();
  const page = JSON.parse(raw);
  assert.equal(response.status, 200);
  assert.equal(page.envelopes.length, 31);
  assert.equal(
    reads.mock.callCount(),
    32,
    "the byte cap reads at most one extra envelope",
  );
  assert.equal(page.next, expected[30].id);
  assert.deepEqual(page.envelopes, expected.slice(0, 31));
  const next = await ok(
    service,
    history(largeIssuer, snapshot, "&after=" + page.next),
  );
  assert.deepEqual(next.envelopes, expected.slice(31));
  assert.equal(next.next, null);
  assert(utf8(raw).length <= cap);
  assert(
    utf8(JSON.stringify({ ...page, next: null, envelopes: expected })).length >
      cap,
  );
  assert.equal(
    utf8(expected.map((e) => canonicalize(bytes(e))).join(",")).length,
    cap - 100,
  );
  assert(raw.includes(canonicalize(bytes(expected[0]))));
});

test("head parity and per-page event visits with many keys before and after a change", async (t) => {
  const prepared = prepareAdmission(bytes(record(0)));
  const event: SnapshotEvent = {
    header: prepared.header,
    signature: prepared.signature_bytes,
    envelope_hash: prepared.envelope_hash,
    body_hash: null,
  };
  const make = (issuer: string, previous: string[]): SnapshotEvent => ({
    ...event,
    header: { ...event.header, issuer, previous },
  });
  const coordinator = new MemoryCoordinator();
  const storage = {
    async get() {
      throw new Error("No object reads");
    },
    async put() {},
  };
  const service = new DictionaryService(storage, coordinator, options);
  const entries = Array.from(
    { length: 2400 },
    (_, n) =>
      [id(n), make(key(n % 600), n >= 600 ? [id(n - 600)] : [])] as const,
  );
  let events = SnapshotEvents.fromSortedEntries(entries);
  const originalEntries = SnapshotEvents.prototype.entries;
  const originalGet = SnapshotEvents.prototype.get;
  let scans = 0,
    reads = 0;
  t.mock.method(
    SnapshotEvents.prototype,
    "entries",
    function* (this: SnapshotEvents) {
      for (const entry of originalEntries.call(this)) {
        scans++;
        yield entry;
      }
    },
  );
  t.mock.method(
    SnapshotEvents.prototype,
    "get",
    function (this: SnapshotEvents, id: string) {
      reads++;
      return originalGet.call(this, id);
    },
  );
  for (const round of [1, 2]) {
    const snapshot = "sha256:" + hex(round);
    coordinator.snapshots.set(snapshot, {
      snapshot,
      logical_inventory: snapshot,
      events,
      bodies: [],
      import_selections: [],
      manifest: {
        version: 1,
        events: { count: events.size, hash: snapshot },
        bodies: { count: 0, hash: snapshot },
        import_selections: { count: 0, hash: snapshot },
      },
    });
    for (let n = 0; n <= 600; n++) {
      const issuer = key(n);
      const own = [...originalEntries.call(events)].filter(
        ([, e]) => e.header.issuer === issuer,
      );
      const parents = new Set(own.flatMap(([, e]) => e.header.previous));
      const found = own
        .map(([id]) => id)
        .filter((id) => !parents.has(id))
        .sort();
      const page = await ok(service, heads(issuer, snapshot, "&limit=1"));
      assert.deepEqual(page.heads, found.slice(0, 1));
      assert.equal(page.next, found.length > 1 ? found[0] : null);
    }
    assert.equal(scans, 0, "head requests must visit no event entries");
    reads = 0;
    const absent = await ok(service, history(key(600), snapshot));
    assert.deepEqual(absent.envelopes, []);
    assert.equal(reads, 0, "an absent key must read no events");
    const one = await ok(
      service,
      history(key(0), snapshot, "&limit=1&after=" + id(100)),
    );
    assert.deepEqual(
      one.envelopes.map((e: { id: string }) => e.id),
      [id(600)],
    );
    assert.equal(
      reads,
      1,
      "a count-limited page needs only the returned envelope",
    );
    assert.equal(scans, 0, "no history request may scan event entries");
    if (round === 1) {
      const unrelated = Array.from(
        { length: 1200 },
        (_, n) => [id(2402 + n), make(key(601 + n), [id(1800)])] as const,
      );
      // Admission limits envelopes to 20 KiB. Use a synthetic snapshot event
      // to exercise the single-envelope exception to the page byte cap.
      const oversized = make(key(601), []);
      oversized.header.action = { note: "é".repeat((512 * 1024) / 2) };
      events = events.withChanges([
        [id(2400), make(key(0), [])],
        [id(2401), make(key(1), [id(1801)])],
        [id(2402), oversized],
        [id(9999), make(key(601), [])],
        ...unrelated.slice(1),
      ]);
      assert.equal(scans, 0, "updating the index must visit no event entries");
    } else {
      const response = await send(service, history(key(601), snapshot));
      const raw = await response.text();
      const large = JSON.parse(raw);
      assert(utf8(raw).length > 512 * 1024);
      assert.deepEqual(
        large.envelopes.map((e: { id: string }) => e.id),
        [id(2402)],
      );
      assert.equal(large.next, id(2402));
    }
  }
});
