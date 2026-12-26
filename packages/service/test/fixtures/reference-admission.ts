import assert from "node:assert/strict";
import {
  canonicalize,
  contentHash,
  utf8,
} from "../../../core/src/index.ts";
import {
  canonicalStoredEnvelope,
  type AdmissionInvariantContext,
} from "../../src/service.ts";
import {
  SnapshotEvents,
  type Snapshot,
  type SnapshotEvent,
  type State,
  type StoredEvent,
} from "../../src/storage.ts";

const sorted = (values: string[]) => [...values].sort();

function referenceHashJson(value: unknown): string {
  return contentHash(utf8(canonicalize(utf8(JSON.stringify(value)))));
}

/**
 * Whole-dictionary reference snapshot construction from main (9b738f29),
 * kept strictly as a test helper for test 7.6.9.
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

export function checkAdmissionInvariants(context: AdmissionInvariantContext): void {
  admissionInvariantCheckCount++;
  const { state, snapshot, inspectKept } = context;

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
    for (const id of context.checkedEventIds) {
      assert.equal(
        snapshot.events.has(id),
        true,
        `7.6.9 snapshot.events.has(${id}) must hold`,
      );
      assert.deepEqual(
        snapshot.events.get(id),
        reference.events[id],
        `7.6.9 event representation mismatch on ${id}`,
      );
    }
  }

  const kept = inspectKept();
  if (!kept) return;

  // Verify kept state agrees with current committed `state` on every structure and lookup!
  const reference = buildReferenceSnapshot(state);
  assert.deepEqual(
    kept.bodies,
    reference.bodies,
    "7.6.9 kept bodies mismatch against committed state",
  );
  assert.equal(
    contentHash(kept.envelopeBytes),
    reference.manifest.events.hash,
    "7.6.9 kept envelope buffer hash mismatch against committed state",
  );
  assert.equal(
    contentHash(kept.bodiesJsonBytes),
    reference.manifest.bodies.hash,
    "7.6.9 kept bodies JSON buffer hash mismatch against committed state",
  );
  assert.equal(
    kept.eventsJsonText,
    canonicalize(utf8(JSON.stringify(Object.keys(state.events).sort()))),
    "7.6.9 kept event IDs JSON buffer mismatch against committed state",
  );

  // Whole-dictionary O(N) reference maps built from scratch over state.events
  const refRetained = new Set<string>();
  const refWaiters = new Map<string, string[]>();
  const descriptors = new Map<string, { hash: string; bytes: number }>();
  for (const [id, ev] of Object.entries(state.events)) {
    if (ev.body_hash && ev.header.content) {
      refRetained.add(`${ev.body_hash}|${ev.header.content.bytes}`);
    }
    if (ev.header.content) {
      const key = `${ev.header.content.hash}|${ev.header.content.bytes}`;
      if (ev.body_hash !== ev.header.content.hash) {
        let list = refWaiters.get(key);
        if (!list) refWaiters.set(key, (list = []));
        list.push(id);
      }
      descriptors.set(key, {
        hash: ev.header.content.hash,
        bytes: ev.header.content.bytes,
      });
      const wrongKey = `${ev.header.content.hash}|${ev.header.content.bytes + 1}`;
      descriptors.set(wrongKey, {
        hash: ev.header.content.hash,
        bytes: ev.header.content.bytes + 1,
      });
    }
    if (ev.body_hash) {
      const bKey = `${ev.body_hash}|1`;
      if (!descriptors.has(bKey)) {
        descriptors.set(bKey, { hash: ev.body_hash, bytes: 1 });
      }
    }
  }
  for (const list of refWaiters.values()) list.sort();
  descriptors.set(`sha256:${"0".repeat(64)}|42`, {
    hash: `sha256:${"0".repeat(64)}`,
    bytes: 42,
  });

  for (const [dKey, { hash, bytes }] of descriptors) {
    assert.equal(
      kept.hasRetainedBody(hash, bytes),
      refRetained.has(dKey),
      `7.6.9 shared-body lookup mismatch for (${hash}, ${bytes})`,
    );
    assert.deepEqual(
      kept.missingBodyWaiters(hash, bytes),
      refWaiters.get(dKey) ?? [],
      `7.6.9 missing-body waiter lookup mismatch for (${hash}, ${bytes})`,
    );
  }
}
