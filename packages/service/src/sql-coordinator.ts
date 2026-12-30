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
  freezeValue,
  SnapshotEvents,
  type SnapshotEvent,
  type State,
  type StateMetadata,
  type StoredEvent,
  type Snapshot,
} from "./storage.ts";
import type { SqliteConnection } from "./sqlite.ts";
import { eventLoopTurn, Slices } from "./event-loop.ts";
import {
  actionKind,
  extractHostSemanticRecord,
  hostRecordVersion,
  semanticProjectionVersion,
  utf8,
} from "../../core/src/index.ts";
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
  event_revision: number;
  value: Omit<Snapshot, "events" | "bodies">;
}
/**
 * One durable number covers the public and private headers and the event
 * version rows. Bump it for a change to either stored shape. A server refuses
 * a directory with content and an absent or different number.
 */
const SNAPSHOT_STORAGE_FORMAT = 1;
const CLEANUP_PAGE_ROWS = 500;
/** A page of a read takes a few milliseconds. */
const READ_PAGE_ROWS = 256;
const VERSION_TABLE =
  "CREATE TABLE IF NOT EXISTS snapshot_event_versions (event TEXT NOT NULL, start_revision INTEGER NOT NULL, end_revision INTEGER, value TEXT NOT NULL, PRIMARY KEY(event,start_revision))";
const VERSION_INDEX =
  "CREATE INDEX IF NOT EXISTS snapshot_event_version_range ON snapshot_event_versions(end_revision,start_revision)";
export class SqlRowsCoordinator {
  public contentKey = Symbol();
  private loaded?: State;
  // Only snapshots that `cached_snapshots` holds. `expireSnapshots` bounds both and
  // keeps the last completed one, because a second read from the rows is slow.
  private snapshotCache = new Map<string, Snapshot>();
  private snapshotReads = new Map<string, Promise<Snapshot | null>>();
  private loading?: Promise<State>;
  private derivedFormat?: Promise<void>;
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
    // Refuse the legacy single-table blob. This build does not convert it.
    // The authority tables below are the only supported layout.
    if (
      sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='coordinator'",
      ).length
    )
      throw new Error(
        "This data directory uses the legacy coordinator blob, which is no longer supported.",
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
    sql.exec("CREATE TABLE IF NOT EXISTS selections (hash TEXT PRIMARY KEY)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cached_snapshots (hash TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS cached_snapshot_chunks (hash TEXT NOT NULL, position INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(hash,position))",
    );
    sql.exec(VERSION_TABLE);
    sql.exec(VERSION_INDEX);
    sql.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_cache_revisions (hash TEXT PRIMARY KEY, event_revision INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_format (id INTEGER PRIMARY KEY CHECK(id=1), format INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS checkpoint_snapshot (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL, event_revision INTEGER)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS checkpoint_snapshot_chunks (position INTEGER PRIMARY KEY, value TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS projection_cleanup (id INTEGER PRIMARY KEY CHECK(id=1), host_version INTEGER NOT NULL, semantic_version INTEGER NOT NULL)",
    );
    sql.exec(
      "INSERT OR IGNORE INTO metadata VALUES(1,0,?)",
      JSON.stringify(this.metadata(emptyState())),
    );
    this.requireSnapshotFormat();
    this.prepareFirstDefinitions();
  }
  /** Build the index once for stores that already have accepted records. */
  private prepareFirstDefinitions() {
    const exists = () =>
      this.sql.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='first_definitions'",
      ).length > 0;
    if (exists()) return;
    this.sql.transaction(() => {
      if (exists()) return;
      this.sql.exec(
        "CREATE TABLE first_definitions (word TEXT PRIMARY KEY, event TEXT NOT NULL, position INTEGER NOT NULL)",
      );
      let last = 0;
      for (;;) {
        const rows = this.sql.exec(
          "SELECT rowid, id, value FROM events WHERE rowid>? ORDER BY rowid LIMIT ?",
          last,
          READ_PAGE_ROWS,
        );
        if (!rows.length) break;
        for (const row of rows)
          this.indexFirstDefinition(String(row.id), JSON.parse(String(row.value)));
        last = Number(rows[rows.length - 1].rowid);
      }
    });
  }
  private indexFirstDefinition(id: string, event: StoredEvent) {
    const { header, position } = event;
    if (actionKind(header) !== "definition.publish") return;
    // The header names the word even if its body arrived late or was removed.
    const record = extractHostSemanticRecord(
      utf8(JSON.stringify({ id, header, signature: "" })),
    );
    if (!JSON.parse(record).action_valid) return;
    this.sql.exec(
      "INSERT INTO first_definitions VALUES(?,?,?) ON CONFLICT(word) DO UPDATE SET event=excluded.event, position=excluded.position WHERE excluded.position < first_definitions.position",
      header.action.word as string,
      id,
      position,
    );
  }
  async firstDefinition(word: string): Promise<string | undefined> {
    const row = this.sql.exec("SELECT event FROM first_definitions WHERE word=?", word)[0];
    return row ? String(row.event) : undefined;
  }
  /**
   * A new directory gets the number of the snapshot format. A directory with
   * content and another number is refused, because this build cannot read it.
   */
  private requireSnapshotFormat() {
    this.sql.exec(
      "INSERT OR IGNORE INTO snapshot_format SELECT 1,? WHERE NOT EXISTS(SELECT 1 FROM events) AND NOT EXISTS(SELECT 1 FROM cached_snapshots)",
      SNAPSHOT_STORAGE_FORMAT,
    );
    const row = this.sql.exec(
      "SELECT format FROM snapshot_format WHERE id=1",
    )[0];
    if (row === undefined || Number(row.format) !== SNAPSHOT_STORAGE_FORMAT)
      throw new Error(
        "This data directory uses another snapshot format, which this server does not support.",
      );
  }
  /**
   * Bring the derived storage to the current core version before any use, under
   * the directory lock. Projection rows of an older core version go in pages
   * with a turn of the event loop between them, so the startup gate stays live
   * and a stop signal can end the start. No page yields inside its transaction.
   * One coordinator does the work once. A failed attempt is not remembered.
   */
  async ensureDerivedFormat(): Promise<void> {
    // A turn first lets a stop signal end the start, as the other startup
    // steps do, even when this coordinator already did the work.
    await eventLoopTurn();
    await (this.derivedFormat ??= this.bringDerivedFormatCurrent().catch(
      (error) => {
        this.derivedFormat = undefined;
        throw error;
      },
    ));
  }
  private async bringDerivedFormatCurrent(): Promise<void> {
    const host = hostRecordVersion();
    const semantic = semanticProjectionVersion();
    const row = this.sql.exec(
      "SELECT host_version,semantic_version FROM projection_cleanup WHERE id=1",
    )[0];
    // The marker is the only read of a current directory. Neither projection
    // table is scanned once the pair matches.
    if (
      row !== undefined &&
      Number(row.host_version) === host &&
      Number(row.semantic_version) === semantic
    )
      return;
    await this.deleteOldProjections("verified_records", host);
    await this.deleteOldProjections("semantic_records", semantic);
    this.sql.transaction(() => {
      this.sql.exec(
        "INSERT INTO projection_cleanup VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET host_version=excluded.host_version,semantic_version=excluded.semantic_version",
        host,
        semantic,
      );
    });
  }
  /**
   * Delete the rows of one projection table that are not at the current core
   * version. Pages are fixed rowid ranges up to the highest rowid, so a page
   * visits a bounded number of rows and no page visits a cleaned row again.
   * The whole pass is linear, and it needs no final scan to learn that it is
   * done. The marker is written only after both tables are clean, so a stop
   * between pages leaves the rest for the next start.
   */
  private async deleteOldProjections(table: string, version: number) {
    const highest = Number(
      this.sql.exec(`SELECT max(rowid) AS last FROM ${table}`)[0]?.last ?? 0,
    );
    for (let last = 0; last < highest; last += CLEANUP_PAGE_ROWS) {
      await eventLoopTurn();
      this.sql.transaction(() => {
        this.sql.exec(
          `DELETE FROM ${table} WHERE version<>? AND rowid>? AND rowid<=?`,
          version,
          last,
          last + CLEANUP_PAGE_ROWS,
        );
      });
    }
  }
  /** Delete each stored snapshot and projection that can show these bodies. */
  removeBodyCopies(ids: readonly string[]) {
    this.sql.transaction(() => {
      for (const table of [
        "cached_snapshots",
        "cached_snapshot_chunks",
        "snapshot_cache_revisions",
        "checkpoint_snapshot",
        "checkpoint_snapshot_chunks",
        "snapshot_event_versions WHERE end_revision IS NOT NULL",
      ])
        this.sql.exec(`DELETE FROM ${table}`);
      for (const id of ids) {
        this.sql.exec("DELETE FROM verified_records WHERE id=?", id);
        this.sql.exec("DELETE FROM semantic_records WHERE id=?", id);
      }
      // The next publication starts from the rows, as after an offline load.
      this.sql.exec(
        "UPDATE metadata SET revision=revision+1, state=json_set(state,'$.revision',revision+1,'$.snapshot',NULL,'$.materialized_snapshot',NULL,'$.materialized_position',0) WHERE id=1",
      );
    });
    this.forgetLoaded();
  }
  /** Drop the references to removed bodies. They ask each start for the removal. */
  removeBodyReferences(ids: readonly string[]) {
    this.sql.transaction(() => {
      for (const [table, key] of [
        ["events", "id"],
        ["snapshot_event_versions", "event"],
      ])
        for (const id of ids)
          this.sql.exec(
            `UPDATE ${table} SET value=json_set(value,'$.body_hash',NULL) WHERE ${key}=?`,
            id,
          );
    });
    this.forgetLoaded();
  }
  private forgetLoaded() {
    this.loaded = undefined;
    this.snapshotCache.clear();
    this.contentKey = Symbol();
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
    revision: number,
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
      if (old === value) continue;
      this.sql.exec(
        "INSERT INTO events VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
        id,
        value,
      );
      if (old === undefined) this.indexFirstDefinition(id, event);
      // The version row is the event without its local journal position. The
      // same commit closes the prior open row and opens the new one, so the
      // open rows always equal the accepted events and no read reconciles them.
      const { position: _position, ...version } = event;
      this.sql.exec(
        "UPDATE snapshot_event_versions SET end_revision=? WHERE event=? AND end_revision IS NULL",
        revision,
        id,
      );
      this.sql.exec(
        "INSERT INTO snapshot_event_versions VALUES(?,?,NULL,?)",
        id,
        revision,
        JSON.stringify(version),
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
      state.revision,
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
  /** Concurrent calls share one read, so they get the same state object. */
  load(): Promise<State> {
    return (this.loading ??= this.readState().finally(() => {
      this.loading = undefined;
    }));
  }
  /**
   * Reads the accepted state in pages, with turns between them. A commit in a
   * turn changes the revision. The read then starts again, and it finds the
   * state that the commit left in memory.
   */
  private async readState(): Promise<State> {
    for (;;) {
      const metadata = await this.loadMetadata();
      if (this.loaded && this.loaded.revision === metadata.revision)
        return this.loaded;
      const slices = new Slices();
      const events: Record<string, StoredEvent> = {};
      await this.readPages(
        slices,
        "",
        (last) =>
          this.sql.exec(
            "SELECT id,value FROM events WHERE id>? ORDER BY id LIMIT ?",
            last,
            READ_PAGE_ROWS,
          ),
        (row) => {
          const id = String(row.id);
          events[id] = JSON.parse(String(row.value)) as StoredEvent;
          return id;
        },
      );
      const journal: State["journal"] = [];
      await this.readPages(
        slices,
        -1,
        (last) =>
          this.sql.exec(
            "SELECT position,id FROM receipts WHERE position>? ORDER BY position LIMIT ?",
            last,
            READ_PAGE_ROWS,
          ),
        (row) => {
          const position = Number(row.position);
          journal.push({ position, id: String(row.id) });
          return position;
        },
      );
      if (this.currentRevision() !== metadata.revision) continue;
      const state: State = {
        ...metadata,
        events,
        journal,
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
    }
  }
  /** Reads rows in the order of a key. `take` returns the key of its row. */
  private async readPages<K>(
    slices: Slices,
    last: K,
    page: (last: K) => Record<string, unknown>[],
    take: (row: Record<string, unknown>) => K,
  ): Promise<void> {
    for (;;) {
      const rows = page(last);
      for (const row of rows) last = take(row);
      if (rows.length < READ_PAGE_ROWS) return;
      await slices.pause();
    }
  }
  private hasSnapshot(id: string): boolean {
    return (
      this.sql.exec("SELECT hash FROM cached_snapshots WHERE hash=?", id)
        .length > 0
    );
  }
  /**
   * Reads one stored header and the event rows of its revision in pages, with
   * turns between them. A commit in a turn closes a row only at a later
   * revision, so the rows of a retained header do not change. They can go when
   * the header expires, so the same header must still be there at the end.
   */
  private async decodeSnapshot(header: () => string): Promise<Snapshot | null> {
    const slices = new Slices();
    for (;;) {
      const text = header();
      if (!text) return null;
      // The format number gates these tables on open, so a stored header here is
      // always in the current shape.
      const { event_revision, value } = JSON.parse(text) as SnapshotRow;
      const bodies = new Set<string>();
      const entries: [string, SnapshotEvent][] = [];
      await this.readPages(
        slices,
        "",
        (last) =>
          this.sql.exec(
            "SELECT event,value FROM snapshot_event_versions WHERE event>? AND start_revision<=? AND (end_revision IS NULL OR end_revision>?) ORDER BY event LIMIT ?",
            last,
            event_revision,
            event_revision,
            READ_PAGE_ROWS,
          ),
        (row) => {
          const id = String(row.event);
          const event = freezeValue(
            JSON.parse(String(row.value)) as SnapshotEvent,
          );
          if (event.body_hash !== null) bodies.add(event.body_hash);
          entries.push([id, event]);
          return id;
        },
      );
      if (header() !== text) continue;
      const events = SnapshotEvents.fromSortedEntries(entries);
      await slices.pause();
      const snapshot: Snapshot = {
        ...value,
        events,
        bodies: [...bodies].sort(),
      };
      freezeSnapshotCache(snapshot);
      return snapshot;
    }
  }
  /** Concurrent calls for one snapshot share its read. */
  async getSnapshot(id: string, memoryOnly = false): Promise<Snapshot | null> {
    if (!this.hasSnapshot(id)) {
      this.snapshotCache.delete(id);
      return null;
    }
    const cached = this.snapshotCache.get(id);
    if (cached) return cached;
    if (memoryOnly) return null;
    let read = this.snapshotReads.get(id);
    if (!read) {
      read = this.decodeSnapshot(() =>
        this.sql
          .exec(
            "SELECT value FROM cached_snapshot_chunks WHERE hash=? ORDER BY position",
            id,
          )
          .map((row) => String(row.value))
          .join(""),
      )
        .then((snapshot) => {
          // It can expire in the last turn. The cache holds retained ones only.
          if (snapshot && this.hasSnapshot(id))
            this.snapshotCache.set(id, snapshot);
          return snapshot;
        })
        .finally(() => this.snapshotReads.delete(id));
      this.snapshotReads.set(id, read);
    }
    return read;
  }
  async getSnapshotRevision(id: string): Promise<number | null> {
    const row = this.sql.exec(
      "SELECT revision FROM cached_snapshots WHERE hash=?",
      id,
    )[0];
    return row ? Number(row.revision) : null;
  }
  /** This private snapshot does not enter the memory cache of the public ones. */
  async getCheckpointSnapshot(id: string): Promise<Snapshot | null> {
    return this.decodeSnapshot(() => {
      const row = this.sql.exec(
        "SELECT hash FROM checkpoint_snapshot WHERE id=1",
      )[0];
      if (row?.hash !== id) return "";
      return this.sql
        .exec("SELECT value FROM checkpoint_snapshot_chunks ORDER BY position")
        .map((chunk) => String(chunk.value))
        .join("");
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
  }
  private cacheSnapshot(snapshot: Snapshot, revision: number) {
    if (this.hasSnapshot(snapshot.snapshot)) {
      // Only a copy in memory is compared. A read of all rows takes too long
      // inside the transaction of a write.
      const old = this.snapshotCache.get(snapshot.snapshot);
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
      return;
    }
    this.writeSnapshotHeader(snapshot, revision);
  }
  /**
   * The event writer already stores the version rows in the same commit, so a
   * publication writes only the header here. A publication that changes no
   * event writes no version row.
   */
  private writeSnapshotHeader(snapshot: Snapshot, revision: number) {
    const { events: _events, bodies: _bodies, ...value } = snapshot;
    const serialized = serializeSnapshotCacheValue({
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
  }
  private buildTarget: string | null = null;
  protectSnapshot(id: string | null) {
    this.buildTarget = id;
  }
  private expireSnapshots(protectedSnapshot: string | null): string[] {
    const expired: string[] = [];
    for (const row of this.sql.exec(
      "SELECT hash FROM cached_snapshots ORDER BY revision DESC,hash LIMIT -1 OFFSET ?",
      this.retainedSnapshots,
    )) {
      const id = String(row.hash);
      // Keep the last complete snapshot while accepted writes wait for evaluation.
      if (id === protectedSnapshot || id === this.buildTarget) continue;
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
        if (snapshot) {
          if (snapshot.snapshot !== state.snapshot)
            throw new Error("Snapshot pointer does not match cached bytes.");
          this.cacheSnapshot(snapshot, state.revision);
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
        if (snapshot.snapshot !== metadata.snapshot)
          throw new Error("Snapshot pointer does not match cached bytes.");
        this.cacheSnapshot(snapshot, metadata.revision);
        expiredIds.push(
          ...this.expireSnapshots(metadata.materialized_snapshot),
        );
        this.writeChangedEvents(
          this.loaded?.revision === revision ? this.loaded : undefined,
          changedEvents,
          changedIds,
          metadata.revision,
        );
        for (const receipt of appendedJournal)
          this.sql.exec(
            "INSERT OR IGNORE INTO receipts VALUES(?,?)",
            receipt.position,
            receipt.id,
          );
        for (const row of submissions) {
          this.sql.exec(
            "INSERT INTO submissions(event, admitted_at, server) VALUES(?,?,?)",
            row.event,
            row.admitted_at,
            row.server,
          );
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
    const rows = this.sql.readTransaction(() =>
      this.sql.exec(SUBMISSION_EXPORT_SQL).map((row) => ({
        number: Number(row.number),
        event: String(row.event),
        admitted_at: Number(row.admitted_at),
        server: String(row.server),
      })),
    );
    return submissionMember(rows);
  }
  async restoreSubmissions(member: SubmissionMember): Promise<void> {
    const rows = parseSubmissionMember(member);
    this.sql.transaction(() => {
      if (this.sql.exec("SELECT number FROM submissions LIMIT 1").length > 0)
        throw new SubmissionMemberError();
      for (const row of rows) {
        const stored = this.sql.exec(
          "SELECT value FROM events WHERE id=?",
          row.event,
        )[0];
        if (!stored) throw new SubmissionMemberError();
        let header: { action?: Record<string, unknown> };
        try {
          header = JSON.parse(String(stored.value)).header;
        } catch {
          throw new SubmissionMemberError();
        }
        // The stored header has no validity bit. This reads the saved action fields.
        if (!header || !isSubmissionAction(header, true))
          throw new SubmissionMemberError();
        this.sql.exec(
          "INSERT INTO submissions(number, event, admitted_at, server) VALUES(?,?,?,?)",
          row.number,
          row.event,
          row.admitted_at,
          row.server,
        );
      }
    });
  }
  async markMaterialized(snapshot: string, position: number): Promise<boolean> {
    let updated: StateMetadata | undefined;
    let expired: string[] = [];
    const committed = this.sql.transaction(() => {
      const row = this.sql.exec("SELECT state FROM metadata WHERE id=1")[0];
      const metadata = JSON.parse(String(row.state)) as StateMetadata;
      if (
        metadata.materialized_snapshot === snapshot &&
        metadata.materialized_position === position
      )
        return true;
      // A late body changes the snapshot at the same position, so the stored
      // revisions decide which one is newer.
      const revision = (id: string | null) =>
        Number(
          this.sql.exec("SELECT revision FROM cached_snapshots WHERE hash=?", id)[0]
            ?.revision ?? -1,
        );
      if (revision(snapshot) <= revision(metadata.materialized_snapshot))
        return false;
      metadata.revision++;
      metadata.materialized_snapshot = snapshot;
      metadata.materialized_position = position;
      this.sql.exec(
        "UPDATE metadata SET revision=?,state=? WHERE id=1",
        metadata.revision,
        JSON.stringify(metadata),
      );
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
