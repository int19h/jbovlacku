import {
  type StoredVerifiedRecord,
  type VerifiedRecordBinding,
} from "./verified-records.ts";
import type {
  SemanticRecordBinding,
  StoredSemanticRecord,
} from "./semantic/storage.ts";
import {
  freezeSnapshotCache,
  serializeSnapshotCache,
  serializeSnapshotCacheValue,
} from "./snapshot-cache.ts";
import {
  emptyState,
  SnapshotEvents,
  type SnapshotEvent,
  type State,
  type StateMetadata,
  type StoredEvent,
  type Snapshot,
} from "./storage.ts";
import type { SqliteConnection } from "./sqlite.ts";
import {
  RECENT_HEAD_SQL,
  RECENT_RANGE_SQL,
  SUBMISSION_EXPORT_SQL,
  isSubmissionAction,
  parseSubmissionMember,
  submissionMember,
  SubmissionMemberError,
  type SubmissionFact,
  type SubmissionMember,
  type SubmissionRow,
} from "./submissions.ts";
interface SnapshotRow {
  cache_schema: 2;
  event_revision: number;
  value: Omit<Snapshot, "events" | "bodies">;
}
export class SqlRowsCoordinator {
  public contentKey = Symbol();
  private loaded?: State;
  private snapshotCache = new Map<string, Snapshot>();
  constructor(
    private sql: SqliteConnection,
    private retainedSnapshots = 16,
  ) {
    if (
      !Number.isInteger(retainedSnapshots) ||
      retainedSnapshots < 1 ||
      retainedSnapshots > 64
    )
      throw new Error(
        "Snapshot retention must be an integer from 1 through 64.",
      );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, state TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS verified_record_staging (stage TEXT NOT NULL, id TEXT NOT NULL, envelope_hash TEXT NOT NULL, body_hash TEXT NOT NULL, version INTEGER NOT NULL, compact TEXT NOT NULL, PRIMARY KEY(stage,id,envelope_hash,body_hash,version))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS verified_records (id TEXT NOT NULL, envelope_hash TEXT NOT NULL, body_hash TEXT NOT NULL, version INTEGER NOT NULL, compact TEXT NOT NULL, PRIMARY KEY(id,envelope_hash,body_hash,version))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS semantic_records (id TEXT NOT NULL, envelope_hash TEXT NOT NULL, body_hash TEXT NOT NULL, version INTEGER NOT NULL, projection TEXT NOT NULL, PRIMARY KEY(id,envelope_hash,body_hash,version))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS semantic_record_staging (stage TEXT NOT NULL, id TEXT NOT NULL, envelope_hash TEXT NOT NULL, body_hash TEXT NOT NULL, version INTEGER NOT NULL, projection TEXT NOT NULL, PRIMARY KEY(stage,id,envelope_hash,body_hash,version))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS receipts (position INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS submissions (number INTEGER PRIMARY KEY, event TEXT NOT NULL UNIQUE, admitted_at INTEGER NOT NULL, server TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS submission_seq (id INTEGER PRIMARY KEY CHECK (id=1), next INTEGER NOT NULL)",
    );
    sql.exec("INSERT OR IGNORE INTO submission_seq VALUES(1,1)");
    sql.exec("CREATE TABLE IF NOT EXISTS selections (hash TEXT PRIMARY KEY)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cached_snapshots (hash TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cached_snapshot_chunks (hash TEXT NOT NULL, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(hash,position))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_event_versions (event TEXT NOT NULL, start_revision INTEGER NOT NULL, end_revision INTEGER, value TEXT NOT NULL, PRIMARY KEY(event,start_revision))",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS snapshot_event_version_range ON snapshot_event_versions(end_revision,start_revision)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_cache_revisions (hash TEXT PRIMARY KEY, event_revision INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_version_state (id INTEGER PRIMARY KEY CHECK(id=1), complete_revision INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS checkpoint_snapshot (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL, event_revision INTEGER)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS checkpoint_snapshot_chunks (position INTEGER PRIMARY KEY, value TEXT NOT NULL)",
    );
    sql.exec(
      "INSERT OR IGNORE INTO metadata VALUES(1,0,?)",
      JSON.stringify(this.metadata(emptyState())),
    );
    const legacy = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='coordinator'",
    );
    if (legacy.length) {
      const row = sql.exec("SELECT state FROM coordinator WHERE id=1")[0];
      const state = JSON.parse(String(row.state)) as State;
      if (this.currentRevision() === 0 && state.revision > 0)
        sql.transaction(() => this.save(state));
      sql.exec("DROP TABLE coordinator");
    }
  }
  async getVerifiedRecord(
    binding: VerifiedRecordBinding,
  ): Promise<StoredVerifiedRecord | null> {
    const row = this.sql.exec(
      "SELECT compact FROM verified_records WHERE id=? AND envelope_hash=? AND body_hash=? AND version=?",
      binding.id,
      binding.envelope_hash,
      binding.body_hash ?? "",
      binding.version,
    )[0];
    return row ? { ...binding, compact: String(row.compact) } : null;
  }
  private writeVerifiedRecords(records: StoredVerifiedRecord[]) {
    for (const record of records) {
      this.sql.exec(
        "INSERT INTO verified_records VALUES(?,?,?,?,?) ON CONFLICT(id,envelope_hash,body_hash,version) DO UPDATE SET compact=excluded.compact",
        record.id,
        record.envelope_hash,
        record.body_hash ?? "",
        record.version,
        record.compact,
      );
    }
  }
  async saveVerifiedRecords(records: StoredVerifiedRecord[]): Promise<void> {
    this.sql.transaction(() => this.writeVerifiedRecords(records));
  }
  async getSemanticRecord(
    binding: SemanticRecordBinding,
  ): Promise<StoredSemanticRecord | null> {
    const row = this.sql.exec(
      "SELECT projection FROM semantic_records WHERE id=? AND envelope_hash=? AND body_hash=? AND version=?",
      binding.id,
      binding.envelope_hash,
      binding.body_hash ?? "",
      binding.version,
    )[0];
    return row ? { ...binding, projection: String(row.projection) } : null;
  }
  private writeSemanticRecords(records: StoredSemanticRecord[]) {
    for (const record of records)
      this.sql.exec(
        "INSERT INTO semantic_records VALUES(?,?,?,?,?) ON CONFLICT(id,envelope_hash,body_hash,version) DO UPDATE SET projection=excluded.projection",
        record.id,
        record.envelope_hash,
        record.body_hash ?? "",
        record.version,
        record.projection,
      );
  }
  async saveSemanticRecords(records: StoredSemanticRecord[]): Promise<void> {
    this.sql.transaction(() => this.writeSemanticRecords(records));
  }
  /** Only a host that holds the exclusive data directory lock can clear abandoned loader stages. */
  async discardAbandonedVerifiedRecordStages(): Promise<void> {
    this.sql.transaction(() => {
      this.sql.exec("DELETE FROM verified_record_staging");
      this.sql.exec("DELETE FROM semantic_record_staging");
    });
  }
  async stageVerifiedRecords(
    stage: string,
    records: StoredVerifiedRecord[],
    semanticRecords: StoredSemanticRecord[] = [],
  ): Promise<void> {
    this.sql.transaction(() => {
      for (const record of records)
        this.sql.exec(
          "INSERT INTO verified_record_staging VALUES(?,?,?,?,?,?) ON CONFLICT(stage,id,envelope_hash,body_hash,version) DO UPDATE SET compact=excluded.compact",
          stage,
          record.id,
          record.envelope_hash,
          record.body_hash ?? "",
          record.version,
          record.compact,
        );
      for (const record of semanticRecords)
        this.sql.exec(
          "INSERT INTO semantic_record_staging VALUES(?,?,?,?,?,?) ON CONFLICT(stage,id,envelope_hash,body_hash,version) DO UPDATE SET projection=excluded.projection",
          stage,
          record.id,
          record.envelope_hash,
          record.body_hash ?? "",
          record.version,
          record.projection,
        );
    });
  }
  async discardVerifiedRecordStage(stage: string): Promise<void> {
    this.sql.transaction(() => {
      this.sql.exec("DELETE FROM verified_record_staging WHERE stage=?", stage);
      this.sql.exec("DELETE FROM semantic_record_staging WHERE stage=?", stage);
    });
  }
  private promoteVerifiedRecordStage(stage: string) {
    this.sql.exec(
      "INSERT INTO semantic_records SELECT id,envelope_hash,body_hash,version,projection FROM semantic_record_staging WHERE stage=? ON CONFLICT(id,envelope_hash,body_hash,version) DO UPDATE SET projection=excluded.projection",
      stage,
    );
    this.sql.exec("DELETE FROM semantic_record_staging WHERE stage=?", stage);
    this.sql.exec(
      "INSERT INTO verified_records SELECT id,envelope_hash,body_hash,version,compact FROM verified_record_staging WHERE stage=? ON CONFLICT(id,envelope_hash,body_hash,version) DO UPDATE SET compact=excluded.compact",
      stage,
    );
    this.sql.exec("DELETE FROM verified_record_staging WHERE stage=?", stage);
  }
  private metadata(state: State) {
    const { events, journal, selections, snapshots, ...metadata } = state;
    return metadata;
  }
  private currentRevision() {
    return Number(
      this.sql.exec("SELECT revision FROM metadata WHERE id=1")[0].revision,
    );
  }
  private versionsComplete(revision: number): boolean {
    const row = this.sql.exec(
      "SELECT complete_revision FROM snapshot_version_state WHERE id=1",
    )[0];
    return row !== undefined && Number(row.complete_revision) === revision;
  }
  private setCompleteRevision(revision: number) {
    this.sql.exec(
      "INSERT INTO snapshot_version_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET complete_revision=excluded.complete_revision",
      revision,
    );
  }
  private clearCompleteRevision() {
    this.sql.exec("DELETE FROM snapshot_version_state");
  }
  async loadMetadata(): Promise<StateMetadata> {
    return JSON.parse(
      String(this.sql.exec("SELECT state FROM metadata WHERE id=1")[0].state),
    ) as StateMetadata;
  }
  async getEvent(id: string): Promise<StoredEvent | null> {
    const row = this.sql.exec("SELECT value FROM events WHERE id=?", id)[0];
    return row ? (JSON.parse(String(row.value)) as StoredEvent) : null;
  }
  async hasSelection(hash: string): Promise<boolean> {
    return (
      this.sql.exec("SELECT hash FROM selections WHERE hash=?", hash).length > 0
    );
  }
  private writeChangedEvents(
    previous: State | undefined,
    events: Record<string, StoredEvent>,
    ids: readonly string[],
  ) {
    for (const id of ids) {
      const event = events[id];
      if (!event)
        throw new Error("A changed event is missing from the next state.");
      if (previous?.events[id] === event) continue;
      const value = JSON.stringify(event);
      const old = previous?.events[id]
        ? JSON.stringify(previous.events[id])
        : this.sql.exec("SELECT value FROM events WHERE id=?", id)[0]?.value;
      if (old !== value)
        this.sql.exec(
          "INSERT INTO events VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
          id,
          value,
        );
    }
  }
  private save(state: State, changedIds?: string[]) {
    const previous =
      this.loaded?.revision === this.currentRevision()
        ? this.loaded
        : undefined;
    this.writeChangedEvents(
      previous,
      state.events,
      changedIds ?? Object.keys(state.events),
    );
    const oldPosition =
      previous?.position ??
      Number(
        (
          JSON.parse(
            String(
              this.sql.exec("SELECT state FROM metadata WHERE id=1")[0].state,
            ),
          ) as StateMetadata
        ).position,
      );
    for (let index = oldPosition; index < state.journal.length; index++) {
      const receipt = state.journal[index];
      this.sql.exec(
        "INSERT OR IGNORE INTO receipts VALUES(?,?)",
        receipt.position,
        receipt.id,
      );
    }
    const oldSelections = new Set(
      previous?.selections ??
        this.sql
          .exec("SELECT hash FROM selections")
          .map((row) => String(row.hash)),
    );
    for (const hash of state.selections)
      if (!oldSelections.has(hash))
        this.sql.exec("INSERT OR IGNORE INTO selections VALUES(?)", hash);
    this.sql.exec(
      "UPDATE metadata SET revision=?,state=? WHERE id=1",
      state.revision,
      JSON.stringify(this.metadata(state)),
    );
  }
  async load(): Promise<State> {
    return this.sql.transaction(() => {
      const metadata = JSON.parse(
        String(this.sql.exec("SELECT state FROM metadata WHERE id=1")[0].state),
      );
      if (this.loaded && this.loaded.revision === metadata.revision)
        return this.loaded;
      const rows = this.sql.exec("SELECT id,value FROM events ORDER BY id");
      const state: State = {
        ...metadata,
        events: Object.fromEntries(
          rows.map((row) => [
            String(row.id),
            JSON.parse(String(row.value)) as StoredEvent,
          ]),
        ),
        journal: this.sql
          .exec("SELECT position,id FROM receipts ORDER BY position")
          .map((row) => ({
            position: Number(row.position),
            id: String(row.id),
          })),
        selections: this.sql
          .exec("SELECT hash FROM selections ORDER BY hash")
          .map((row) => String(row.hash)),
        snapshots: this.sql
          .exec("SELECT hash FROM cached_snapshots ORDER BY revision,hash")
          .map((row) => String(row.hash)),
      };
      this.loaded = state;
      this.contentKey = Symbol();
      return state;
    });
  }
  private readSnapshot(id: string): Snapshot | null {
    if (
      !this.sql.exec("SELECT hash FROM cached_snapshots WHERE hash=?", id)
        .length
    ) {
      this.snapshotCache.delete(id);
      return null;
    }
    const cached = this.snapshotCache.get(id);
    if (cached) return cached;
    const text = this.sql
      .exec(
        "SELECT value FROM cached_snapshot_chunks WHERE hash=? ORDER BY position",
        id,
      )
      .map((row) => String(row.value))
      .join("");
    return this.decodeSnapshot(text);
  }
  private decodeSnapshot(text: string): Snapshot | null {
    const parsed = JSON.parse(text) as Partial<SnapshotRow>;
    // An earlier format did not prove that its version rows match the events, so
    // its snapshots count as absent.
    if (parsed.cache_schema !== 2) return null;
    const { event_revision, value } = parsed as SnapshotRow;
    const bodies = new Set<string>();
    const entries = this.sql
      .exec(
        "SELECT event,value FROM snapshot_event_versions WHERE start_revision<=? AND (end_revision IS NULL OR end_revision>?) ORDER BY event",
        event_revision,
        event_revision,
      )
      .map((row): [string, SnapshotEvent] => {
        const event = JSON.parse(String(row.value)) as SnapshotEvent;
        if (event.body_hash !== null) bodies.add(event.body_hash);
        return [String(row.event), event];
      });
    const snapshot: Snapshot = {
      ...value,
      events: SnapshotEvents.fromSortedEntries(entries),
      bodies: [...bodies].sort(),
    };
    this.rememberSnapshot(snapshot);
    return snapshot;
  }
  async getSnapshot(id: string): Promise<Snapshot | null> {
    return this.sql.transaction(() => this.readSnapshot(id));
  }
  async getSnapshotRevision(id: string): Promise<number | null> {
    const row = this.sql.exec(
      "SELECT revision FROM cached_snapshots WHERE hash=?",
      id,
    )[0];
    return row ? Number(row.revision) : null;
  }
  async getCheckpointSnapshot(id: string): Promise<Snapshot | null> {
    return this.sql.transaction(() => {
      const row = this.sql.exec(
        "SELECT hash FROM checkpoint_snapshot WHERE id=1",
      )[0];
      if (row?.hash !== id) return null;
      const text = this.sql
        .exec("SELECT value FROM checkpoint_snapshot_chunks ORDER BY position")
        .map((chunk) => String(chunk.value))
        .join("");
      return text ? this.decodeSnapshot(text) : null;
    });
  }
  protected retainCheckpointSnapshot(id: string): boolean {
    if (
      !this.sql.exec("SELECT hash FROM cached_snapshots WHERE hash=?", id)
        .length ||
      !this.sql.exec(
        "SELECT position FROM cached_snapshot_chunks WHERE hash=? LIMIT 1",
        id,
      ).length
    )
      return false;
    this.sql.exec("DELETE FROM checkpoint_snapshot_chunks");
    this.sql.exec(
      "INSERT INTO checkpoint_snapshot_chunks SELECT position,value FROM cached_snapshot_chunks WHERE hash=?",
      id,
    );
    this.sql.exec(
      "INSERT INTO checkpoint_snapshot VALUES(1,?,(SELECT event_revision FROM snapshot_cache_revisions WHERE hash=?)) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,event_revision=excluded.event_revision",
      id,
      id,
    );
    this.pruneSnapshotVersions();
    return true;
  }
  private pruneSnapshotVersions() {
    this.sql.exec(
      "DELETE FROM snapshot_event_versions AS event WHERE end_revision IS NOT NULL AND NOT EXISTS(SELECT 1 FROM snapshot_cache_revisions AS snapshot WHERE event.start_revision<=snapshot.event_revision AND event.end_revision>snapshot.event_revision) AND NOT EXISTS(SELECT 1 FROM checkpoint_snapshot AS checkpoint WHERE checkpoint.event_revision IS NOT NULL AND event.start_revision<=checkpoint.event_revision AND event.end_revision>checkpoint.event_revision)",
    );
  }
  private rememberSnapshot(snapshot: Snapshot) {
    // These private objects are immutable after publication. The service replaces changed records.
    freezeSnapshotCache(snapshot);
    this.snapshotCache.set(snapshot.snapshot, snapshot);
    while (this.snapshotCache.size > this.retainedSnapshots)
      this.snapshotCache.delete(this.snapshotCache.keys().next().value!);
  }
  private cacheSnapshot(
    snapshot: Snapshot,
    revision: number,
    changedIds: string[] | undefined,
    versionsComplete: boolean,
  ) {
    if (
      this.sql.exec(
        "SELECT hash FROM cached_snapshots WHERE hash=?",
        snapshot.snapshot,
      ).length
    ) {
      const old = this.readSnapshot(snapshot.snapshot);
      if (
        old &&
        old !== snapshot &&
        serializeSnapshotCache(old) !== serializeSnapshotCache(snapshot)
      )
        throw new Error("Snapshot cache collision.");
      this.sql.exec(
        "UPDATE cached_snapshots SET revision=? WHERE hash=?",
        revision,
        snapshot.snapshot,
      );
      if (old && versionsComplete && (!changedIds || changedIds.length === 0)) {
        this.setCompleteRevision(revision);
        return;
      }
    }
    this.writeNormalizedSnapshot(
      snapshot,
      revision,
      changedIds,
      versionsComplete,
    );
  }
  private writeNormalizedSnapshot(
    snapshot: Snapshot,
    revision: number,
    changedIds: string[] | undefined,
    versionsComplete: boolean,
  ) {
    // Only a recorded complete baseline permits a delta update; otherwise reconcile all events.
    const ids =
      versionsComplete && changedIds ? changedIds : snapshot.events.sortedIds();
    let openRows: Map<string, string> | undefined;
    if (!versionsComplete) {
      openRows = new Map();
      for (const row of this.sql.exec(
        "SELECT event,value FROM snapshot_event_versions WHERE end_revision IS NULL",
      ))
        openRows.set(String(row.event), String(row.value));
      for (const openId of openRows.keys())
        if (!snapshot.events.has(openId))
          this.sql.exec(
            "UPDATE snapshot_event_versions SET end_revision=? WHERE event=? AND end_revision IS NULL",
            revision,
            openId,
          );
    }
    for (const id of ids) {
      const event = snapshot.events.get(id);
      if (!event)
        throw new Error("A changed event is missing from the snapshot.");
      const value = JSON.stringify(event);
      const oldValue = openRows
        ? openRows.get(id)
        : (this.sql.exec(
            "SELECT value FROM snapshot_event_versions WHERE event=? AND end_revision IS NULL",
            id,
          )[0]?.value as string | undefined);
      if (oldValue === value) continue;
      this.sql.exec(
        "UPDATE snapshot_event_versions SET end_revision=? WHERE event=? AND end_revision IS NULL",
        revision,
        id,
      );
      this.sql.exec(
        "INSERT INTO snapshot_event_versions VALUES(?,?,NULL,?)",
        id,
        revision,
        value,
      );
    }
    const { events, bodies: _bodies, ...value } = snapshot;
    const serialized = serializeSnapshotCacheValue({
      cache_schema: 2,
      event_revision: revision,
      value,
    } satisfies SnapshotRow);
    this.sql.exec(
      "INSERT OR IGNORE INTO cached_snapshots VALUES(?,?)",
      snapshot.snapshot,
      revision,
    );
    this.sql.exec(
      "INSERT INTO snapshot_cache_revisions VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET event_revision=excluded.event_revision",
      snapshot.snapshot,
      revision,
    );
    this.sql.exec(
      "DELETE FROM cached_snapshot_chunks WHERE hash=?",
      snapshot.snapshot,
    );
    for (let offset = 0, position = 0; offset < serialized.length; position++) {
      let end = Math.min(offset + 200_000, serialized.length);
      if (
        end < serialized.length &&
        serialized.charCodeAt(end - 1) >= 0xd800 &&
        serialized.charCodeAt(end - 1) <= 0xdbff &&
        serialized.charCodeAt(end) >= 0xdc00 &&
        serialized.charCodeAt(end) <= 0xdfff
      )
        end--;
      this.sql.exec(
        "INSERT INTO cached_snapshot_chunks VALUES(?,?,?)",
        snapshot.snapshot,
        position,
        serialized.slice(offset, end),
      );
      offset = end;
    }
    this.setCompleteRevision(revision);
  }
  private expireSnapshots(protectedSnapshot: string | null): string[] {
    const expired: string[] = [];
    for (const row of this.sql.exec(
      "SELECT hash FROM cached_snapshots ORDER BY revision DESC,hash LIMIT -1 OFFSET ?",
      this.retainedSnapshots,
    )) {
      const id = String(row.hash);
      // Keep the last complete snapshot while accepted writes wait for evaluation.
      if (id === protectedSnapshot) continue;
      expired.push(id);
      this.sql.exec("DELETE FROM cached_snapshot_chunks WHERE hash=?", id);
      this.sql.exec("DELETE FROM cached_snapshots WHERE hash=?", id);
      this.sql.exec("DELETE FROM snapshot_cache_revisions WHERE hash=?", id);
    }
    if (expired.length) this.pruneSnapshotVersions();
    return expired;
  }
  async compareAndSwap(
    revision: number,
    state: State,
    snapshot?: Snapshot,
    changedIds?: string[],
    verifiedRecords: StoredVerifiedRecord[] = [],
    verifiedStage?: string,
    semanticRecords: StoredSemanticRecord[] = [],
  ): Promise<boolean> {
    const expiredIds: string[] = [];
    const prevSelectionsLen =
      this.loaded?.revision === revision ? this.loaded.selections.length : -1;
    let committed = false;
    try {
      committed = this.sql.transaction(() => {
        if (this.currentRevision() !== revision) return false;
        const versionsComplete = this.versionsComplete(revision);
        if (snapshot) {
          if (snapshot.snapshot !== state.snapshot)
            throw new Error("Snapshot pointer does not match cached bytes.");
          this.cacheSnapshot(
            snapshot,
            state.revision,
            changedIds,
            versionsComplete,
          );
        } else if (changedIds && changedIds.length === 0) {
          if (versionsComplete) this.setCompleteRevision(state.revision);
        } else {
          this.clearCompleteRevision();
        }
        expiredIds.push(...this.expireSnapshots(state.materialized_snapshot));
        this.save(state, changedIds);
        this.writeVerifiedRecords(verifiedRecords);
        this.writeSemanticRecords(semanticRecords);
        if (verifiedStage) this.promoteVerifiedRecordStage(verifiedStage);
        return true;
      });
    } catch (error) {
      let changed = true;
      try {
        changed = this.currentRevision() !== revision;
      } catch {}
      if (changed) {
        this.loaded = undefined;
        this.contentKey = Symbol();
      }
      throw error;
    }
    if (committed) {
      if (
        snapshot !== undefined ||
        !changedIds ||
        changedIds.length > 0 ||
        state.selections.length !== prevSelectionsLen
      )
        this.contentKey = Symbol();
      this.loaded = undefined;
      const snapshots = this.sql
        .exec("SELECT hash FROM cached_snapshots ORDER BY revision,hash")
        .map((row) => String(row.hash));
      this.loaded = {
        ...state,
        snapshots,
      };
      for (const id of expiredIds) this.snapshotCache.delete(id);
      if (snapshot) this.rememberSnapshot(snapshot);
    }
    return committed;
  }
  async applyAdmission(
    revision: number,
    metadata: StateMetadata,
    changedEvents: Record<string, StoredEvent>,
    appendedJournal: readonly { position: number; id: string }[],
    snapshot: Snapshot,
    verifiedRecords: StoredVerifiedRecord[],
    semanticRecords: StoredSemanticRecord[],
    submissions: readonly SubmissionFact[] = [],
  ): Promise<State | null> {
    const changedIds = Object.keys(changedEvents);
    const expiredIds: string[] = [];
    const prevSelectionsLen =
      this.loaded?.revision === revision ? this.loaded.selections.length : -1;
    let committed = false;
    try {
      committed = this.sql.transaction(() => {
        if (this.currentRevision() !== revision) return false;
        const versionsComplete = this.versionsComplete(revision);
        if (snapshot.snapshot !== metadata.snapshot)
          throw new Error("Snapshot pointer does not match cached bytes.");
        this.cacheSnapshot(
          snapshot,
          metadata.revision,
          changedIds,
          versionsComplete,
        );
        expiredIds.push(
          ...this.expireSnapshots(metadata.materialized_snapshot),
        );
        this.writeChangedEvents(
          this.loaded?.revision === revision ? this.loaded : undefined,
          changedEvents,
          changedIds,
        );
        for (const receipt of appendedJournal)
          this.sql.exec(
            "INSERT OR IGNORE INTO receipts VALUES(?,?)",
            receipt.position,
            receipt.id,
          );
        for (const row of submissions) {
          this.sql.exec(
            "INSERT INTO submissions(number, event, admitted_at, server) VALUES((SELECT next FROM submission_seq WHERE id=1),?,?,?)",
            row.event,
            row.admitted_at,
            row.server,
          );
          this.sql.exec("UPDATE submission_seq SET next=next+1 WHERE id=1");
        }
        this.sql.exec(
          "UPDATE metadata SET revision=?,state=? WHERE id=1",
          metadata.revision,
          JSON.stringify(metadata),
        );
        this.writeVerifiedRecords(verifiedRecords);
        this.writeSemanticRecords(semanticRecords);
        return true;
      });
    } catch (error) {
      let changed = true;
      try {
        changed = this.currentRevision() !== revision;
      } catch {}
      if (changed) {
        this.loaded = undefined;
        this.contentKey = Symbol();
      }
      throw error;
    }
    if (!committed) return null;
    this.contentKey = Symbol();
    for (const id of expiredIds) this.snapshotCache.delete(id);
    this.rememberSnapshot(snapshot);
    const prevLoaded =
      this.loaded && this.loaded.revision === revision
        ? this.loaded
        : undefined;
    this.loaded = undefined;
    const snapshots = this.sql
      .exec("SELECT hash FROM cached_snapshots ORDER BY revision,hash")
      .map((row) => String(row.hash));
    if (prevLoaded) {
      for (const id of changedIds) prevLoaded.events[id] = changedEvents[id];
      if (appendedJournal.length) prevLoaded.journal.push(...appendedJournal);
      this.loaded = {
        ...prevLoaded,
        ...metadata,
        snapshots,
      };
      return this.loaded;
    }
    return this.load();
  }
  async readSubmissions(below: number | null, limit: number): Promise<SubmissionRow[]> {
    const rows =
      below === null
        ? this.sql.exec(RECENT_HEAD_SQL, limit)
        : this.sql.exec(RECENT_RANGE_SQL, below, limit);
    return rows.map((row) => ({
      number: Number(row.number),
      event: String(row.event),
      admitted_at: Number(row.admitted_at),
      server: String(row.server),
    }));
  }
  async exportSubmissions(): Promise<SubmissionMember> {
    const rows = this.sql.readTransaction(() => {
      const next = Number(
        this.sql.exec("SELECT next FROM submission_seq WHERE id=1")[0].next,
      );
      const boundary = next - 1;
      if (!Number.isSafeInteger(boundary) || boundary < 0)
        throw new SubmissionMemberError("damaged");
      const stray = this.sql.exec(
        "SELECT number FROM submissions WHERE number > ? LIMIT 1",
        boundary,
      );
      if (stray.length > 0) throw new SubmissionMemberError("damaged");
      if (boundary === 0) return [];
      return this.sql.exec(SUBMISSION_EXPORT_SQL, boundary).map((row) => ({
        number: Number(row.number),
        event: String(row.event),
        admitted_at: Number(row.admitted_at),
        server: String(row.server),
      }));
    });
    return submissionMember(rows);
  }
  async restoreSubmissions(member: SubmissionMember): Promise<void> {
    const rows = parseSubmissionMember(member);
    this.sql.transaction(() => {
      const next = Number(
        this.sql.exec("SELECT next FROM submission_seq WHERE id=1")[0].next,
      );
      if (
        next !== 1 ||
        this.sql.exec("SELECT number FROM submissions LIMIT 1").length > 0
      )
        throw new SubmissionMemberError("occupied");
      let max = 0;
      for (const row of rows) {
        const stored = this.sql.exec(
          "SELECT value FROM events WHERE id=?",
          row.event,
        )[0];
        if (!stored) throw new SubmissionMemberError("dangling");
        let header: { action?: Record<string, unknown> };
        try {
          header = JSON.parse(String(stored.value)).header;
        } catch {
          throw new SubmissionMemberError("dangling");
        }
        // The stored header has no validity bit. This reads the saved action fields.
        if (!header || !isSubmissionAction(header, true))
          throw new SubmissionMemberError("action");
        this.sql.exec(
          "INSERT INTO submissions(number, event, admitted_at, server) VALUES(?,?,?,?)",
          row.number,
          row.event,
          row.admitted_at,
          row.server,
        );
        if (row.number > max) max = row.number;
      }
      if (max > 0)
        this.sql.exec("UPDATE submission_seq SET next=? WHERE id=1", max + 1);
    });
  }
  async markMaterialized(snapshot: string, position: number): Promise<boolean> {
    let updated: StateMetadata | undefined;
    let expired: string[] = [];
    const committed = this.sql.transaction(() => {
      const row = this.sql.exec("SELECT state FROM metadata WHERE id=1")[0];
      const metadata = JSON.parse(String(row.state)) as StateMetadata;
      if (metadata.snapshot !== snapshot || metadata.position !== position)
        return false;
      if (
        metadata.materialized_snapshot === snapshot &&
        metadata.materialized_position === position
      )
        return true;
      const wasComplete = this.versionsComplete(metadata.revision);
      metadata.revision++;
      metadata.materialized_snapshot = snapshot;
      metadata.materialized_position = position;
      this.sql.exec(
        "UPDATE metadata SET revision=?,state=? WHERE id=1",
        metadata.revision,
        JSON.stringify(metadata),
      );
      if (wasComplete) this.setCompleteRevision(metadata.revision);
      expired = this.expireSnapshots(snapshot);
      updated = metadata;
      return true;
    });
    if (
      committed &&
      updated &&
      this.loaded &&
      this.loaded.revision !== updated.revision - 1
    )
      this.loaded = undefined;
    if (committed && updated && this.loaded) {
      this.loaded = {
        ...this.loaded,
        ...updated,
        snapshots: this.sql
          .exec("SELECT hash FROM cached_snapshots ORDER BY revision,hash")
          .map((row) => String(row.hash)),
      };
    }
    for (const id of expired) this.snapshotCache.delete(id);
    return committed;
  }
}
