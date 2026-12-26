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
    x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
    return (x >>> 8) % n;
  };
  const hex = () =>
    Array.from({ length: 64 }, () => below(16).toString(16)).join("");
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
        issuer: `ed25519:${hex()}`,
        action: { kind: "judgment.set", value: below(2) ? "ckiku'a" : "é\n" },
        content,
      } as unknown as StoredEvent["header"],
      signature: Array.from({ length: 64 }, () => below(256)),
      position: i + 1,
    };
  }
  return { ...emptyState(), events };
}
const open = (coordinator: MemoryCoordinator) =>
  new DictionaryService({} as ObjectStore, coordinator, {
    serverId: "test",
    policyUrl: "https://example.invalid/policy",
  }) as any;

for (const count of [0, 1, 2, 60, 1024, 1025, 2500])
  test(`the kept state of ${count} records is equal with and without turns`, async () => {
    const state = randomState(count + 7, count);
    const coordinator = new MemoryCoordinator(state);
    const direct = open(coordinator).ensureKeptState(state);
    const { kept } = await open(coordinator).loadKeptState();
    assert.deepEqual(kept, direct);
    const ids = Object.keys(state.events).sort();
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
