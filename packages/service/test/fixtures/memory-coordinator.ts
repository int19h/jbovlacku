import {
  emptyState,
  type State,
  type StateMetadata,
  type StoredEvent,
  type Snapshot,
  type Coordinator,
} from "../../src/storage.ts";

export class MemoryCoordinator implements Coordinator {
  contentKey = Symbol();
  constructor(public state: State = emptyState()) {}
  snapshots = new Map<string, Snapshot>();
  snapshotRevisions = new Map<string, number>();
  async load() {
    return this.state;
  }
  async getEvent(id: string) {
    return this.state.events[id] ?? null;
  }
  async hasSelection(hash: string) {
    return this.state.selections.includes(hash);
  }
  async loadMetadata() {
    const {
      revision,
      position,
      snapshot,
      materialized_position,
      materialized_snapshot,
    } = this.state;
    return {
      revision,
      position,
      snapshot,
      materialized_position,
      materialized_snapshot,
    };
  }
  async getSnapshot(id: string) {
    return this.snapshots.get(id) ?? null;
  }
  async getSnapshotRevision(id: string) {
    return this.snapshots.has(id) ? this.snapshotRevisions.get(id)! : null;
  }
  async compareAndSwap(
    revision: number,
    state: State,
    snapshot?: Snapshot,
    changedIds?: string[],
  ) {
    if (this.state.revision !== revision) return false;
    const contentChanged =
      snapshot !== undefined ||
      !changedIds ||
      changedIds.length > 0 ||
      state.selections.length !== this.state.selections.length;
    this.state = state;
    if (contentChanged) this.contentKey = Symbol();
    if (snapshot) {
      this.snapshots.set(snapshot.snapshot, snapshot);
      this.snapshotRevisions.set(snapshot.snapshot, state.revision);
    }
    return true;
  }
  async applyAdmission(
    revision: number,
    metadata: StateMetadata,
    changedEvents: Record<string, StoredEvent>,
    appendedJournal: readonly { position: number; id: string }[],
    snapshot: Snapshot,
  ) {
    if (this.state.revision !== revision) return null;
    this.state = {
      ...this.state,
      ...metadata,
      events: { ...this.state.events, ...changedEvents },
      journal: appendedJournal.length
        ? [...this.state.journal, ...appendedJournal]
        : [...this.state.journal],
      selections: [...this.state.selections],
      snapshots: [...new Set([...this.state.snapshots, snapshot.snapshot])].sort(),
    };
    this.contentKey = Symbol();
    this.snapshots.set(snapshot.snapshot, snapshot);
    this.snapshotRevisions.set(snapshot.snapshot, metadata.revision);
    return this.state;
  }
  async markMaterialized(snapshot: string, position: number) {
    if (this.state.snapshot !== snapshot || this.state.position !== position)
      return false;
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      materialized_snapshot: snapshot,
      materialized_position: position,
    };
    return true;
  }
}
