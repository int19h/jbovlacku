import assert from "node:assert/strict";
import {
  canonicalize,
  contentHash,
  utf8,
} from "../../../core/src/index.ts";
import {
  DictionaryService,
  canonicalStoredEnvelope,
} from "../../src/service.ts";
import {
  SnapshotEvents,
  type Snapshot,
  type SnapshotEvent,
  type State,
  type StoredEvent,
} from "../../src/storage.ts";

const sorted = (values: string[]) => [...values].sort();
const decoder = new TextDecoder();

function referenceHashJson(value: unknown): string {
  return contentHash(utf8(canonicalize(utf8(JSON.stringify(value)))));
}

/**
 * Whole-dictionary reference snapshot construction from main,
 * kept strictly as a test helper for test 7.6.9 and invariant mode.
 */
export function buildReferenceSnapshot(
  state: State,
): Omit<Snapshot, "events"> & { events: Record<string, SnapshotEvent> } {
  const ids = sorted(Object.keys(state.events));
  let lines = "";
  for (const id of ids) {
    lines += canonicalStoredEnvelope(id, state.events[id]) + "\n";
  }
  const bodies = sorted([
    ...new Set(
      ids
        .map((id) => state.events[id].body_hash)
        .filter((h): h is string => h !== null),
    ),
  ]);
  const selections = sorted(state.selections);
  const manifest = {
    version: 1 as const,
    events: { count: ids.length, hash: contentHash(utf8(lines)) },
    bodies: { count: bodies.length, hash: referenceHashJson(bodies) },
    import_selections: {
      count: selections.length,
      hash: referenceHashJson(selections),
    },
  };
  const snapshot = referenceHashJson(manifest);
  return {
    snapshot,
    logical_inventory: referenceHashJson({
      events: ids,
      bodies,
      import_selections: selections,
    }),
    manifest,
    events: Object.fromEntries(
      ids.map((id) => {
        const { position, ...representation } = state.events[id];
        return [id, representation];
      }),
    ),
    bodies,
    import_selections: selections,
  };
}

export function referenceHasSharedBody(
  events: Record<string, StoredEvent>,
  hash: string,
  bytes: number,
): boolean {
  return Object.values(events).some(
    (e) => e.body_hash === hash && e.header.content?.bytes === bytes,
  );
}

export function referenceMissingBodyWaiters(
  events: Record<string, StoredEvent>,
  hash: string,
  bytes: number,
): string[] {
  const out: string[] = [];
  for (const [id, retained] of Object.entries(events)) {
    if (
      retained.header.content?.hash === hash &&
      retained.header.content.bytes === bytes &&
      retained.body_hash !== hash
    ) {
      out.push(id);
    }
  }
  return out.sort();
}

export let admissionInvariantCheckCount = 0;
let invariantsSuspendedDepth = 0;
let invariantsInstalled = false;

export async function withAdmissionInvariantsSuspended<T>(
  operation: () => Promise<T>,
): Promise<T> {
  invariantsSuspendedDepth++;
  try {
    return await operation();
  } finally {
    invariantsSuspendedDepth--;
  }
}

function mapToSortedObject(map: Map<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    [...map.entries()]
      .map(([k, v]) => [k, v instanceof Set ? [...v].sort() : v] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

export function checkKeptAdmissionAgainstState(kept: any, state: State): void {
  const ids = sorted(Object.keys(state.events));
  const lines = ids.map(
    (id) => canonicalStoredEnvelope(id, state.events[id]) + "\n",
  );
  assert.equal(
    decoder.decode(kept.envelopes.bytes()),
    lines.join(""),
    "7.6.9 kept envelope bytes mismatch against committed state",
  );
  assert.deepEqual(
    [...kept.envelopes.ids],
    ids,
    "7.6.9 kept envelope IDs mismatch against committed state",
  );
  assert.equal(
    decoder.decode(kept.eventIdsJson.bytes()),
    canonicalize(utf8(JSON.stringify(ids))),
    "7.6.9 kept event IDs JSON buffer mismatch against committed state",
  );
  const bodies = sorted([
    ...new Set(
      ids
        .map((id) => state.events[id].body_hash)
        .filter((h): h is string => h !== null),
    ),
  ]);
  assert.equal(
    decoder.decode(kept.bodiesJson.bytes()),
    canonicalize(utf8(JSON.stringify(bodies))),
    "7.6.9 kept bodies JSON buffer mismatch against committed state",
  );
  assert.deepEqual(
    [...kept.bodiesFrozen],
    bodies,
    "7.6.9 kept frozen bodies mismatch against committed state",
  );

  const counts = new Map<string, number>();
  const sizes = new Map<string, number>();
  const missing = new Map<string, string[]>();
  for (const id of ids) {
    const e = state.events[id];
    if (e.body_hash !== null) {
      counts.set(e.body_hash, (counts.get(e.body_hash) ?? 0) + 1);
      if (e.header.content) {
        const k = `${e.body_hash}|${e.header.content.bytes}`;
        sizes.set(k, (sizes.get(k) ?? 0) + 1);
      }
    }
    if (e.header.content && e.body_hash !== e.header.content.hash) {
      const k = `${e.header.content.hash}|${e.header.content.bytes}`;
      let list = missing.get(k);
      if (!list) missing.set(k, (list = []));
      list.push(id);
    }
  }
  assert.deepEqual(
    mapToSortedObject(kept.bodyCounts),
    mapToSortedObject(counts),
    "7.6.9 kept body counts mismatch against committed state",
  );
  assert.deepEqual(
    mapToSortedObject(kept.retainedBodySizes),
    mapToSortedObject(sizes),
    "7.6.9 kept retained body sizes mismatch against committed state",
  );
  assert.deepEqual(
    mapToSortedObject(kept.missingBodyEvents),
    mapToSortedObject(missing),
    "7.6.9 kept missing body waiters mismatch against committed state",
  );

  for (const list of [kept.envelopes, kept.eventIdsJson, kept.bodiesJson]) {
    const raw = list.bytes() as Uint8Array;
    for (let i = 0; i < list.ids.length; i++) {
      const slice = decoder.decode(
        raw.subarray(list.offsets[i], list.offsets[i] + list.lengths[i]),
      );
      assert.ok(
        slice.includes(list.ids[i]),
        `7.6.9 kept offset ${i} does not point at entry ${list.ids[i]}`,
      );
    }
  }

  assert.equal(
    kept.snapshotEvents instanceof SnapshotEvents,
    true,
    "7.6.9 kept.snapshotEvents must be SnapshotEvents",
  );
  assert.deepEqual(
    kept.snapshotEvents.sortedIds(),
    ids,
    "7.6.9 kept.snapshotEvents keys mismatch against committed state",
  );
  for (const id of ids) {
    const { position: _p, ...expected } = state.events[id];
    assert.deepEqual(
      kept.snapshotEvents.get(id),
      expected,
      `7.6.9 kept.snapshotEvents entry mismatch on ${id}`,
    );
  }
}

export async function checkServiceAdmissionInvariants(
  service: DictionaryService,
  checkSnapshot: boolean,
): Promise<void> {
  if (invariantsSuspendedDepth > 0) return;
  const coordinator = service.coordinator as {
    load?: () => Promise<State>;
    getSnapshot?: (id: string) => Promise<Snapshot | null>;
    contentKey?: symbol;
  };
  if (typeof coordinator?.load !== "function") return;
  const state = await coordinator.load();
  const kept = (service as any).keptAdmission;
  admissionInvariantCheckCount++;

  const cKey = coordinator.contentKey;
  const keptIsCurrent =
    kept !== undefined &&
    (cKey !== undefined
      ? kept.contentKey === cKey
      : kept.revision === state.revision);

  if (keptIsCurrent) {
    checkKeptAdmissionAgainstState(kept, state);
  }

  if (
    checkSnapshot &&
    state.snapshot !== null &&
    typeof coordinator.getSnapshot === "function"
  ) {
    const snapshot = await coordinator.getSnapshot(state.snapshot);
    if (snapshot) {
      const reference = buildReferenceSnapshot(state);
      assert.deepEqual(
        snapshot.manifest,
        reference.manifest,
        "7.6.9 manifest mismatch against whole-dictionary build",
      );
      assert.equal(
        snapshot.snapshot,
        reference.snapshot,
        "7.6.9 snapshot ID mismatch against whole-dictionary build",
      );
      assert.equal(
        snapshot.logical_inventory,
        reference.logical_inventory,
        "7.6.9 logical_inventory mismatch against whole-dictionary build",
      );
      assert.deepEqual(
        snapshot.bodies,
        reference.bodies,
        "7.6.9 bodies list mismatch against whole-dictionary build",
      );
      assert.deepEqual(
        snapshot.import_selections,
        reference.import_selections,
        "7.6.9 import_selections mismatch against whole-dictionary build",
      );
      assert.equal(
        snapshot.events instanceof SnapshotEvents,
        true,
        "7.6.9 snapshot.events must be a SnapshotEvents instance",
      );
      const refIds = Object.keys(reference.events).sort();
      assert.equal(
        snapshot.events.size,
        refIds.length,
        "7.6.9 snapshot.events.size mismatch against whole-dictionary build",
      );
      assert.deepEqual(
        snapshot.events.sortedIds(),
        refIds,
        "7.6.9 event keys mismatch against whole-dictionary build",
      );
    }
  }
}

export function installAdmissionInvariants(): void {
  if (invariantsInstalled) return;
  invariantsInstalled = true;

  const proto = DictionaryService.prototype as any;
  const origWithAdmissionLock = proto.withAdmissionLock;
  proto.withAdmissionLock = function <T>(
    this: DictionaryService,
    op: () => Promise<T>,
  ): Promise<T> {
    return origWithAdmissionLock.call(this, async () => {
      let beforeSnapshot: string | null | undefined;
      if (
        invariantsSuspendedDepth === 0 &&
        typeof this.coordinator?.load === "function"
      ) {
        const meta = await (this.coordinator.loadMetadata?.() ??
          this.coordinator.load());
        beforeSnapshot = meta.snapshot;
      }
      let failed = false;
      try {
        return await op();
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (
          invariantsSuspendedDepth === 0 &&
          typeof this.coordinator?.load === "function"
        ) {
          let checkErr: unknown;
          try {
            const afterMeta = await (this.coordinator.loadMetadata?.() ??
              this.coordinator.load());
            const snapshotPublished =
              afterMeta.snapshot !== null &&
              afterMeta.snapshot !== beforeSnapshot;
            await checkServiceAdmissionInvariants(
              this,
              !failed || snapshotPublished,
            );
          } catch (e) {
            if (!failed || (e instanceof Error && e.name === "AssertionError"))
              checkErr = e;
          }
          if (checkErr) throw checkErr;
        }
      }
    });
  };

  const origInitCheckpoint = proto.initializeCheckpoint;
  proto.initializeCheckpoint = async function (this: DictionaryService) {
    await origInitCheckpoint.call(this);
    if ((this as any).keptAdmission && invariantsSuspendedDepth === 0) {
      await origWithAdmissionLock.call(this, () =>
        checkServiceAdmissionInvariants(this, true),
      );
    }
  };
}
