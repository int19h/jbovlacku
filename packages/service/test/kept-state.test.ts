import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { initializeCore } from "../../core/src/index.ts";
import { canonicalStoredEnvelope, DictionaryService } from "../src/service.ts";
import {
  emptyState,
  type ObjectStore,
  type State,
  type StoredEvent,
} from "../src/storage.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

function randomState(seed: number, count: number): State {
  let x = seed;
  const below = (n: number) => {
    x = (x + 0x6d2b79f5) >>> 0;
    let t = Math.imul(x ^ (x >>> 15), x | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  let made = 0;
  // The random start gives a random order. The suffix makes each value unique.
  const hex = () =>
    Array.from({ length: 56 }, () => below(16).toString(16)).join("") +
    (made++).toString(16).padStart(8, "0");
  const bodies = Array.from({ length: 1 + (count >> 1) }, () => ({
    hash: `sha256:${hex()}`,
    bytes: 1 + below(3000),
  }));
  const events: Record<string, StoredEvent> = {};
  for (let i = 0; i < count; i++) {
    const content = below(4) ? bodies[below(bodies.length)] : null;
    events[`jve1:${hex()}`] = {
      envelope_hash: `sha256:${hex()}`,
      body_hash: content && below(3) ? content.hash : null,
      header: {
        version: 1,
        issuer: `ed25519:${hex()}`,
        previous: [],
        nonce: i.toString(16).padStart(32, "0"),
        action: { kind: "judgment.set", value: below(2) ? "ckiku'a" : "é\n" },
        content,
      },
      signature: Array.from({ length: 64 }, () => below(256)),
      position: i + 1,
    };
  }
  assert.equal(Object.keys(events).length, count);
  return { ...emptyState(), events };
}
/** The part count of a build: four lists of records, one of issuers, and one of bodies. */
function partsOf(state: State) {
  const events = Object.values(state.events);
  const issuers = new Set(events.map((event) => event.header.issuer));
  const bodies = new Set(events.flatMap((event) => event.body_hash ?? []));
  const chunks = (count: number) => Math.ceil(count / 1024);
  // One more yield precedes the sort of the bodies. The last part returns.
  return (
    4 * chunks(events.length) + chunks(issuers.size) + 1 + chunks(bodies.size) + 1
  );
}
const open = (coordinator: MemoryCoordinator) =>
  new DictionaryService({} as ObjectStore, coordinator, {
    serverId: "test",
    policyUrl: "https://example.invalid/policy",
  }) as any;

for (const count of [0, 1, 2, 60, 1024, 1025, 4000])
  test(`the kept state of ${count} records is equal with and without turns`, async () => {
    const state = randomState(count + 7, count);
    const coordinator = new MemoryCoordinator(state);
    const direct = open(coordinator).ensureKeptState(state);
    const service = open(coordinator);
    const { kept } = await service.loadKeptState();
    if (count === 4000) assert(kept.bodiesFrozen.length > 1024);
    let parts = 1;
    const work = service.buildKeptState(state, coordinator.contentKey);
    while (!work.next().done) parts++;
    assert.equal(parts, partsOf(state));
    assert.deepEqual(kept, direct);
    const ids = Object.keys(state.events).sort();
    for (const id of ids) {
      const { issuer } = state.events[id].header;
      assert.deepEqual(kept.snapshotEvents.issuerIds(issuer), [id]);
      assert.deepEqual(kept.snapshotEvents.issuerHeads(issuer), [id]);
    }
    assert.equal(
      Buffer.from(kept.envelopes.bytes()).toString(),
      ids
        .map((id) => canonicalStoredEnvelope(id, state.events[id]) + "\n")
        .join(""),
    );
    assert.deepEqual(
      JSON.parse(Buffer.from(kept.eventIdsJson.bytes()).toString()),
      ids,
    );
    assert.deepEqual(
      JSON.parse(Buffer.from(kept.bodiesJson.bytes()).toString()),
      [
        ...new Set(
          Object.values(state.events).flatMap((e) => e.body_hash ?? []),
        ),
      ].sort(),
    );
  });

test("a state that changes during the turns is built again", async () => {
  const [old, next] = [randomState(1, 2000), randomState(2, 1500)];
  const coordinator = new MemoryCoordinator(old);
  const service = open(coordinator);
  const build = service.buildKeptState;
  const built: State[] = [];
  service.buildKeptState = function* (state: State, contentKey: symbol) {
    built.push(state);
    const parts = build.call(service, state, contentKey);
    for (let i = 0; ; i++) {
      const part = parts.next();
      if (part.done) return part.value;
      if (i === 3 && state === old)
        void coordinator.compareAndSwap(old.revision, next);
      yield;
    }
  };
  await service.prepareKeptState();
  assert.deepEqual(built, [old, next]);
  assert.equal(service.keptAdmission.contentKey, coordinator.contentKey);
  assert.deepEqual(
    service.keptAdmission.envelopes.ids,
    Object.keys(next.events).sort(),
  );
});
