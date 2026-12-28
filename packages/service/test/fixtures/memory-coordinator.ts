import {
  emptyState,
  type State,
  type StateMetadata,
  type StoredEvent,
  type Snapshot,
  type Coordinator,
} from "../../src/storage.ts";
import {
  isSubmissionAction,
  parseSubmissionMember,
  submissionMember,
  SubmissionMemberError,
  type SubmissionFact,
  type SubmissionMember,
  type SubmissionRow,
} from "../../src/submissions.ts";

export type { SubmissionRow };

export class MemoryCoordinator implements Coordinator {
  contentKey = Symbol();
  submissionRows: SubmissionRow[] = [];
  private nextSubmission = 1;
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
    _verified?: unknown,
    _semantic?: unknown,
    submissions: readonly SubmissionFact[] = [],
  ) {
    if (this.state.revision !== revision) return null;
    const seen = new Set(this.submissionRows.map((row) => row.event));
    for (const row of submissions) {
      if (seen.has(row.event))
        throw new Error("UNIQUE constraint failed: submissions.event");
      seen.add(row.event);
    }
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
    for (const row of submissions)
      this.submissionRows.push({ ...row, number: this.nextSubmission++ });
    return this.state;
  }
  async readSubmissions(below: number | null, limit: number): Promise<SubmissionRow[]> {
    return this.submissionRows
      .filter((row) => below === null || row.number < below)
      .sort((left, right) => right.number - left.number)
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }
  async exportSubmissions(): Promise<SubmissionMember> {
    return submissionMember(
      [...this.submissionRows]
        .sort((left, right) => left.number - right.number)
        .map((row) => ({ ...row })),
    );
  }
  async restoreSubmissions(member: SubmissionMember): Promise<void> {
    const rows = parseSubmissionMember(member);
    if (this.submissionRows.length > 0) throw new SubmissionMemberError();
    for (const row of rows) {
      const stored = this.state.events[row.event];
      if (!stored) throw new SubmissionMemberError();
      if (!isSubmissionAction(stored.header, true))
        throw new SubmissionMemberError();
    }
    this.submissionRows = rows.map((row) => ({ ...row }));
    this.nextSubmission =
      rows.reduce((max, row) => Math.max(max, row.number), 0) + 1;
  }
  async markMaterialized(snapshot: string, position: number) {
    const current = this.state.materialized_snapshot;
    if (current === snapshot && this.state.materialized_position === position)
      return true;
    const revision = (id: string | null) =>
      this.snapshotRevisions.get(id ?? "") ?? -1;
    if (revision(snapshot) <= revision(current)) return false;
    this.state = {
      ...this.state,
      revision: this.state.revision + 1,
      materialized_snapshot: snapshot,
      materialized_position: position,
    };
    return true;
  }
}
