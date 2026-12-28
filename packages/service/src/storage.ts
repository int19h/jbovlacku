import { PART_SIZE, type Parts } from "./event-loop.ts";
import type {
  StoredVerifiedRecord,
  VerifiedRecordBinding,
} from "./verified-records.ts";
import type { Header } from "../../core/src/index.ts";
import type { SubmissionFact, SubmissionMember } from "./submissions.ts";
import type {
  SemanticRecordBinding,
  StoredSemanticRecord,
} from "./semantic/storage.ts";
export interface ObjectStore {
  get(hash: string): Promise<Uint8Array | null>;
  put(hash: string, bytes: Uint8Array): Promise<void>;
}
export interface PartStore {
  get(hash: string): Promise<Uint8Array | null>;
  put(hash: string, bytes: Uint8Array): Promise<void>;
  delete(hash: string): Promise<void>;
  list(): Promise<string[]>;
  size?(hash: string): Promise<number | null>;
}
export class MemoryPartStore implements PartStore {
  private parts = new Map<string, Uint8Array>();
  async get(hash: string): Promise<Uint8Array | null> {
    const bytes = this.parts.get(hash);
    return bytes ? bytes.slice() : null;
  }
  async put(hash: string, bytes: Uint8Array): Promise<void> {
    this.parts.set(hash, bytes.slice());
  }
  async delete(hash: string): Promise<void> {
    this.parts.delete(hash);
  }
  async list(): Promise<string[]> {
    return [...this.parts.keys()].sort();
  }
  async size(hash: string): Promise<number | null> {
    return this.parts.get(hash)?.byteLength ?? null;
  }
}
export interface StoredEvent {
  envelope_hash: string;
  body_hash: string | null;
  header: Header;
  signature: number[];
  position: number;
}
export interface State {
  revision: number;
  position: number;
  snapshot: string | null;
  events: Record<string, StoredEvent>;
  selections: string[];
  snapshots: string[];
  journal: { position: number; id: string }[];
  materialized_position: number;
  materialized_snapshot: string | null;
}
export type StateMetadata = Pick<
  State,
  | "revision"
  | "position"
  | "snapshot"
  | "materialized_position"
  | "materialized_snapshot"
>;
export const emptyState = (): State => ({
  revision: 0,
  position: 0,
  snapshot: null,
  events: {},
  selections: [],
  snapshots: [],
  journal: [],
  materialized_position: 0,
  materialized_snapshot: null,
});
export interface Coordinator {
  readonly contentKey: symbol;
  getSemanticRecord?(
    binding: SemanticRecordBinding,
  ): Promise<StoredSemanticRecord | null>;
  saveSemanticRecords?(records: StoredSemanticRecord[]): Promise<void>;
  getVerifiedRecord?(
    binding: VerifiedRecordBinding,
  ): Promise<StoredVerifiedRecord | null>;
  saveVerifiedRecords?(records: StoredVerifiedRecord[]): Promise<void>;
  stageVerifiedRecords?(
    stage: string,
    records: StoredVerifiedRecord[],
    semanticRecords?: StoredSemanticRecord[],
  ): Promise<void>;
  discardVerifiedRecordStage?(stage: string): Promise<void>;
  load(): Promise<State>;
  loadMetadata?(): Promise<StateMetadata>;
  getEvent?(id: string): Promise<StoredEvent | null>;
  hasSelection?(hash: string): Promise<boolean>;
  /** Moves the completed pointer forward to a retained snapshot, never back. */
  markMaterialized?(snapshot: string, position: number): Promise<boolean>;
  /** Keeps the snapshot of a running build, also when newer ones fill the retained set. */
  protectSnapshot?(id: string | null): void;
  getSnapshot(id: string): Promise<Snapshot | null>;
  /** The retained snapshot's coordinator revision also orders late-body admissions. */
  getSnapshotRevision(id: string): Promise<number | null>;
  /** The host retains at most one private checkpoint base outside public expiry. */
  getCheckpointSnapshot?(id: string): Promise<Snapshot | null>;
  compareAndSwap(
    revision: number,
    state: State,
    snapshot?: Snapshot,
    changedIds?: string[],
    verifiedRecords?: StoredVerifiedRecord[],
    verifiedStage?: string,
    semanticRecords?: StoredSemanticRecord[],
  ): Promise<boolean>;
  applyAdmission(
    revision: number,
    metadata: StateMetadata,
    changedEvents: Record<string, StoredEvent>,
    appendedJournal: readonly { position: number; id: string }[],
    snapshot: Snapshot,
    verifiedRecords: StoredVerifiedRecord[],
    semanticRecords: StoredSemanticRecord[],
    submissions?: readonly SubmissionFact[],
  ): Promise<State | null>;
  /** Indexed read of the local admission log. `below` is exclusive. */
  readSubmissions?(
    below: number | null,
    limit: number,
  ): Promise<(SubmissionFact & { number: number })[]>;
  /** Ordered member for a later backup. This is not a public route. */
  exportSubmissions?(): Promise<SubmissionMember>;
  /** Install a member into an empty log. Replay must not create these rows. */
  restoreSubmissions?(member: SubmissionMember): Promise<void>;
  /**
   * Bring derived storage to the current format before any use, if the store
   * has a derived format. An in-memory test double without one omits it.
   */
  ensureDerivedFormat?(): Promise<void>;
}
export interface Snapshot {
  snapshot: string;
  logical_inventory: string;
  manifest: FormatManifest;
  events: SnapshotEvents;
  bodies: string[];
  import_selections: string[];
}
export type SnapshotEvent = Omit<StoredEvent, "position">;

const SNAPSHOT_EVENT_BUCKETS = 256;
const EMPTY_EVENT_BUCKET: Readonly<Record<string, SnapshotEvent>> =
  Object.freeze({});
const sortedEventIds = new WeakMap<SnapshotEvents, readonly string[]>();

export function freezeValue<T>(value: T): T {
  if (
    !value ||
    typeof value !== "object" ||
    value instanceof SnapshotEvents ||
    Object.isFrozen(value)
  )
    return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) freezeValue(value[i]);
  } else {
    for (const key in value)
      if (Object.hasOwn(value, key))
        freezeValue((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(value);
}

function hexNibble(code: number): number {
  return code >= 0x30 && code <= 0x39
    ? code - 0x30
    : code >= 0x61 && code <= 0x66
      ? code - 0x61 + 10
      : -1;
}

function eventBucket(id: string): number {
  if (id.length >= 7 && id.startsWith("jve1:")) {
    const hi = hexNibble(id.charCodeAt(5));
    const lo = hexNibble(id.charCodeAt(6));
    if (hi >= 0 && lo >= 0) return (hi << 4) | lo;
  }
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0xff;
  return h;
}

function setBucketEntry(
  bucket: Record<string, SnapshotEvent>,
  id: string,
  event: SnapshotEvent,
) {
  if (id === "__proto__")
    Object.defineProperty(bucket, id, {
      value: event,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  else bucket[id] = event;
}

export class SnapshotEvents {
  readonly buckets: readonly Readonly<Record<string, SnapshotEvent>>[];
  readonly size: number;

  private constructor(
    buckets: readonly Readonly<Record<string, SnapshotEvent>>[],
    size: number,
    preSortedIds?: readonly string[],
  ) {
    this.buckets = Object.freeze(buckets);
    this.size = size;
    if (preSortedIds)
      sortedEventIds.set(
        this,
        Object.isFrozen(preSortedIds)
          ? preSortedIds
          : Object.freeze([...preSortedIds]),
      );
    Object.freeze(this);
  }

  static fromSortedEntries(
    entries: Iterable<readonly [string, SnapshotEvent]>,
  ): SnapshotEvents {
    const mutable: (Record<string, SnapshotEvent> | undefined)[] = new Array(
      SNAPSHOT_EVENT_BUCKETS,
    );
    const ids: string[] = [];
    for (const [id, raw] of entries) {
      const idx = eventBucket(id);
      const bucket = (mutable[idx] ??= {});
      setBucketEntry(bucket, id, freezeValue(raw));
      ids.push(id);
    }
    const buckets = Array.from({ length: SNAPSHOT_EVENT_BUCKETS }, (_, i) =>
      mutable[i] ? Object.freeze(mutable[i]!) : EMPTY_EVENT_BUCKET,
    );
    return new SnapshotEvents(buckets, ids.length, Object.freeze(ids));
  }

  static fromRecord(record: Record<string, SnapshotEvent>): SnapshotEvents {
    const ids = Object.keys(record).sort();
    return SnapshotEvents.fromSortedEntries(
      ids.map((id) => [id, record[id]] as const),
    );
  }

  static *fromStateEvents(
    events: Record<string, StoredEvent>,
    preSortedIds?: readonly string[],
  ): Parts<SnapshotEvents> {
    const ids = preSortedIds ?? Object.keys(events).sort();
    const mutable: (Record<string, SnapshotEvent> | undefined)[] = new Array(
      SNAPSHOT_EVENT_BUCKETS,
    );
    for (let i = 0; i < ids.length; i++) {
      if (i % PART_SIZE === 0) yield;
      const id = ids[i];
      const { position: _p, ...rep } = events[id];
      const idx = eventBucket(id);
      const bucket = (mutable[idx] ??= {});
      setBucketEntry(bucket, id, freezeValue(rep));
    }
    const buckets = Array.from({ length: SNAPSHOT_EVENT_BUCKETS }, (_, i) =>
      mutable[i] ? Object.freeze(mutable[i]!) : EMPTY_EVENT_BUCKET,
    );
    return new SnapshotEvents(buckets, ids.length, ids);
  }

  get(id: string): SnapshotEvent | undefined {
    const b = this.buckets[eventBucket(id)];
    return Object.hasOwn(b, id) ? b[id] : undefined;
  }

  has(id: string): boolean {
    return Object.hasOwn(this.buckets[eventBucket(id)], id);
  }

  sortedIds(): readonly string[] {
    let cached = sortedEventIds.get(this);
    if (!cached) {
      const ids: string[] = [];
      for (let i = 0; i < SNAPSHOT_EVENT_BUCKETS; i++) {
        const b = this.buckets[i];
        if (b !== EMPTY_EVENT_BUCKET) ids.push(...Object.keys(b));
      }
      ids.sort();
      cached = Object.freeze(ids);
      sortedEventIds.set(this, cached);
    }
    return cached;
  }

  *entries(): IterableIterator<[string, SnapshotEvent]> {
    for (let i = 0; i < SNAPSHOT_EVENT_BUCKETS; i++) {
      const b = this.buckets[i];
      if (b === EMPTY_EVENT_BUCKET) continue;
      for (const id in b) if (Object.hasOwn(b, id)) yield [id, b[id]];
    }
  }

  [Symbol.iterator](): IterableIterator<[string, SnapshotEvent]> {
    return this.entries();
  }

  toJSON(): Record<string, SnapshotEvent> {
    const out: Record<string, SnapshotEvent> = {};
    for (const id of this.sortedIds()) out[id] = this.get(id)!;
    return out;
  }

  withChanges(
    changes: Iterable<readonly [string, SnapshotEvent]>,
  ): SnapshotEvents {
    const grouped = new Map<number, [string, SnapshotEvent][]>();
    for (const [id, raw] of changes) {
      const idx = eventBucket(id);
      let list = grouped.get(idx);
      if (!list) grouped.set(idx, (list = []));
      list.push([id, freezeValue(raw)]);
    }
    if (!grouped.size) return this;
    const nextBuckets = this.buckets.slice();
    let nextSize = this.size;
    for (const [idx, list] of grouped) {
      const copy: Record<string, SnapshotEvent> = { ...nextBuckets[idx] };
      for (const [id, ev] of list) {
        if (!Object.hasOwn(copy, id)) nextSize++;
        setBucketEntry(copy, id, ev);
      }
      nextBuckets[idx] = Object.freeze(copy);
    }
    return new SnapshotEvents(nextBuckets, nextSize);
  }
}
export interface FormatManifest {
  version: 1;
  events: { count: number; hash: string };
  bodies: { count: number; hash: string };
  import_selections: { count: number; hash: string };
}
