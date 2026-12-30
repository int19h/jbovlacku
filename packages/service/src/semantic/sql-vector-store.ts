import { semanticProjectionVersion } from "../../../core/src/index.ts";
import {
  canonicalBytes,
  inputHash,
  parseProfile,
  profileId,
  qwenRequestRoute,
} from "./profile.ts";
import { SemanticError, type EmbeddingProfile } from "./types.ts";
import { vectorBytes, vectorFromBytes } from "./vector.ts";
import { languageTag } from "../language.ts";
import type { DocumentPage, IndexContext } from "./source.ts";
import type { EmbeddingUsage } from "../embedding.ts";
import { isEmbeddingRoute, type EmbeddingRoute } from "../inference.ts";
import { MAX_PROFILE_COOLDOWN_MS } from "./vector-store.ts";
import type {
  BackgroundRecovery,
  IndexBatch,
  IndexBatchLimits,
  IndexGeneration,
  VectorStore,
  VectorAssociation,
  ExpectedAssociation,
  IndexCoverage,
  ProbeEvidence,
} from "./vector-store.ts";

import type { SqliteConnection } from "../sqlite.ts";
export interface VectorLimits {
  associations?: number;
  vectors?: number;
  bytes?: number;
}
const fail = (code: string, message: string): never => {
  throw new SemanticError(409, code, message);
};
const hash = (value: string, prefix = "sha256:") =>
  new RegExp(`^${prefix}[a-f0-9]{64}$`).test(value);
const boundedPage = (limit: number, maximum = 128) => {
  if (!Number.isInteger(limit) || limit < 1 || limit > maximum)
    throw new SemanticError(
      400,
      "semantic_page",
      `A page permits one through ${maximum} rows.`,
    );
};

export class UnsupportedVectorStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedVectorStoreError";
  }
}

export class SqlVectorStore implements VectorStore {
  private readers = new Map<string, number>();
  private operationGuards = new Set<(operation: string) => boolean>();
  registerOperationGuard(pending: (operation: string) => boolean) {
    this.operationGuards.add(pending);
  }
  private operationPending(operation: string) {
    return [...this.operationGuards].some((pending) => pending(operation));
  }
  private generationOperationPending(generation: IndexGeneration) {
    return this.sql
      .exec(
        `SELECT operation FROM semantic_batches WHERE generation=? AND operation IS NOT NULL
      UNION SELECT json_extract(value,'$.operation') FROM semantic_background_recovery WHERE generation=?
      UNION SELECT b.operation FROM semantic_background_inputs h
      JOIN semantic_batches b ON b.id=h.previous
      WHERE h.profile=? AND EXISTS(SELECT 1 FROM semantic_associations a WHERE a.generation=? AND a.input=h.input)`,
        generation.id,
        generation.id,
        generation.profile,
        generation.id,
      )
      .some(
        (row) => row.operation && this.operationPending(String(row.operation)),
      );
  }
  private retirements = new Map<string, Promise<void>>();
  async retainGeneration(id: string): Promise<() => void> {
    this.active(id);
    this.readers.set(id, (this.readers.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = this.readers.get(id)! - 1;
      if (remaining) this.readers.set(id, remaining);
      else this.readers.delete(id);
    };
  }
  constructor(
    private sql: SqliteConnection,
    private limits: VectorLimits = {},
  ) {
    if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 1))
      throw new Error("The vector store limits are invalid.");
    const version = Number(
      sql.exec("PRAGMA user_version")[0]?.user_version ?? 0,
    );
    if (version === 1) return;
    const existing = sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    // An unmarked or unknown layout is paid data. Leave it unchanged.
    if (version !== 0 || existing.length > 0)
      throw new UnsupportedVectorStoreError(
        version === 0
          ? "The meaning index has no layout version. This program will not change it. Meaning search stays off."
          : `The meaning index layout version ${version} is not supported. This program will not change it. Meaning search stays off.`,
      );
    sql.transaction(() => {
    for (const statement of [
      "CREATE TABLE semantic_profiles(id TEXT PRIMARY KEY, value BLOB NOT NULL)",
      "CREATE TABLE semantic_profile_suspensions(profile TEXT PRIMARY KEY, reason TEXT NOT NULL)",
      "CREATE TABLE semantic_probe_evidence(profile TEXT PRIMARY KEY,value TEXT NOT NULL)",
      "CREATE TABLE semantic_profile_backoff(profile TEXT NOT NULL, route TEXT NOT NULL, retry_after INTEGER NOT NULL, PRIMARY KEY(profile,route))",
      "CREATE TABLE semantic_generations(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, view TEXT NOT NULL, profile TEXT NOT NULL, eligible INTEGER NOT NULL, state TEXT NOT NULL, cursor TEXT, source_done INTEGER NOT NULL DEFAULT 0, error TEXT, claim_cursor TEXT NOT NULL DEFAULT '')",
      "CREATE INDEX semantic_generation_scope ON semantic_generations(profile,view,id)",
      "CREATE TABLE semantic_associations(generation TEXT NOT NULL, event TEXT NOT NULL, envelope TEXT NOT NULL, body TEXT NOT NULL, extraction_version INTEGER NOT NULL, word TEXT NOT NULL, language TEXT NOT NULL, input TEXT, error TEXT, PRIMARY KEY(generation,event))",
      "CREATE INDEX semantic_association_inputs ON semantic_associations(generation,input)",
      "CREATE INDEX semantic_association_input_lookup ON semantic_associations(input,generation)",
      "CREATE INDEX semantic_association_language ON semantic_associations(generation,language,event)",
      "CREATE TABLE semantic_inputs(profile TEXT NOT NULL, input TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(profile,input))",
      "CREATE TABLE semantic_vectors(profile TEXT NOT NULL, input TEXT NOT NULL, bytes BLOB NOT NULL, operation TEXT NOT NULL, PRIMARY KEY(profile,input))",
      "CREATE TABLE semantic_batches(id TEXT PRIMARY KEY, generation TEXT NOT NULL, state TEXT NOT NULL, operation TEXT, route TEXT, previous TEXT, inputs TEXT NOT NULL, error TEXT, usage TEXT, retry INTEGER NOT NULL DEFAULT 0)",
      "CREATE INDEX semantic_batch_generation ON semantic_batches(generation,id)",
      "CREATE INDEX semantic_batch_retry ON semantic_batches(generation,retry,id)",
      "CREATE INDEX semantic_batch_active ON semantic_batches(generation,id) WHERE state IN ('prepared','sent')",
      "CREATE TABLE semantic_batch_inputs(generation TEXT NOT NULL, input TEXT NOT NULL, batch TEXT NOT NULL, PRIMARY KEY(generation,input))",
      "CREATE TABLE semantic_capacity_reservations(batch TEXT PRIMARY KEY, vectors INTEGER NOT NULL, bytes INTEGER NOT NULL)",
      "CREATE TABLE semantic_coverage_progress(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL)",
      "CREATE TABLE semantic_retirements(generation TEXT PRIMARY KEY)",
      "CREATE TABLE semantic_background_recovery(generation TEXT PRIMARY KEY, value TEXT NOT NULL)",
      "CREATE TABLE semantic_background_waits(profile TEXT NOT NULL, view TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(profile,view))",
      "CREATE TABLE semantic_background_inputs(profile TEXT NOT NULL, input TEXT NOT NULL, previous TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(profile,input))",
      "CREATE INDEX semantic_background_input_deadline ON semantic_background_inputs(profile,json_extract(value,'$.next_attempt'),input)",
      "CREATE TABLE semantic_background_owned(generation TEXT PRIMARY KEY)",
      "CREATE TABLE semantic_background(profile TEXT NOT NULL, view TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(profile,view))",
      "CREATE TABLE semantic_current(profile TEXT NOT NULL, view TEXT NOT NULL, generation TEXT NOT NULL, rollback TEXT, PRIMARY KEY(profile,view))",
      "CREATE TABLE semantic_usage(id INTEGER PRIMARY KEY CHECK(id=1), associations INTEGER NOT NULL, vectors INTEGER NOT NULL, bytes INTEGER NOT NULL)",
      "INSERT INTO semantic_usage VALUES(1,0,0,0)",
    ])
      sql.exec(statement);
    // Transactional counters also see writes from another connection. No payload scan is needed.
    for (const [table, operation, owner, scope] of [
      ["semantic_background_inputs", "INSERT", "NEW.profile", "profile"],
      ["semantic_background_inputs", "UPDATE", "NEW.profile", "profile"],
      ["semantic_background_inputs", "DELETE", "OLD.profile", "profile"],
      ["semantic_associations", "INSERT", "NEW.generation", "generation"],
      ["semantic_associations", "UPDATE", "NEW.generation", "generation"],
      ["semantic_associations", "DELETE", "OLD.generation", "generation"],
      ["semantic_batches", "INSERT", "NEW.generation", "generation"],
      ["semantic_batches", "UPDATE", "NEW.generation", "generation"],
      ["semantic_vectors", "INSERT", "NEW.profile", "profile"],
      ["semantic_vectors", "DELETE", "OLD.profile", "profile"],
    ]) {
      sql.exec(`CREATE TRIGGER ${table}_${operation.toLowerCase()}_coverage
        AFTER ${operation} ON ${table} BEGIN
        INSERT INTO semantic_coverage_progress VALUES('${scope}:' || ${owner},1)
        ON CONFLICT(scope) DO UPDATE SET revision=revision+1;
        END`);
    }
    sql.exec("PRAGMA user_version=1");
    });
  }
  private generationRow(id: string): IndexGeneration {
    const row = this.sql.exec(
      "SELECT * FROM semantic_generations WHERE id=?",
      id,
    )[0];
    if (!row)
      return fail(
        "semantic_generation",
        "The index generation is unavailable.",
      );
    const recovery = this.sql.exec(
      "SELECT value FROM semantic_background_recovery WHERE generation=?",
      id,
    )[0];
    return {
      ...(recovery
        ? {
            background_recovery: JSON.parse(
              String(recovery.value),
            ) as BackgroundRecovery,
          }
        : {}),
      id,
      snapshot: String(row.snapshot),
      view: String(row.view),
      profile: String(row.profile),
      eligible: Number(row.eligible),
      state: row.state as IndexGeneration["state"],
      cursor: row.cursor === null ? null : String(row.cursor),
      source_done: Boolean(row.source_done),
      error: row.error === null ? null : String(row.error),
    };
  }
  async setBackgroundRecovery(id: string, recovery: BackgroundRecovery | null) {
    this.active(id);
    if (recovery === null) {
      this.sql.exec(
        "DELETE FROM semantic_background_recovery WHERE generation=?",
        id,
      );
    } else {
      this.sql.exec(
        "INSERT INTO semantic_background_recovery VALUES(?,?) ON CONFLICT(generation) DO UPDATE SET value=excluded.value",
        id,
        JSON.stringify(recovery),
      );
    }
  }
  async recoverBackground(id: string) {
    const generation = this.active(id);
    if (
      generation.state === "running" ||
      this.sql.exec(
        "SELECT 1 FROM semantic_batches WHERE generation=? AND state IN ('prepared','sent') LIMIT 1",
        id,
      ).length
    )
      await this.recover(id);
  }
  /** Select only a failed attempt that still owns all its inputs. History size does not limit recovery. */
  async retryableBatch(id: string) {
    this.active(id);
    const row = this.sql.exec(
      `SELECT b.id FROM semantic_batch_inputs i JOIN semantic_batches b ON b.id=i.batch
       JOIN semantic_generations g ON g.id=i.generation
       LEFT JOIN semantic_vectors v ON v.profile=g.profile AND v.input=i.input
       WHERE i.generation=? AND b.state IN ('failed','ambiguous') AND v.input IS NULL
       AND NOT EXISTS (SELECT 1 FROM semantic_background_inputs h WHERE h.profile=g.profile AND h.input=i.input)
       AND NOT EXISTS (SELECT 1 FROM json_each(b.inputs) j
         LEFT JOIN semantic_batch_inputs owner ON owner.generation=b.generation AND owner.input=j.value
         WHERE owner.batch IS NULL OR owner.batch!=b.id)
       LIMIT 1`,
      id,
    )[0];
    return row ? this.batch(String(row.id)) : null;
  }
  async backgroundWait(
    profile: string,
    view: string,
  ): Promise<BackgroundRecovery | null> {
    const row = this.sql.exec(
      "SELECT value FROM semantic_background_waits WHERE profile=? AND view=?",
      profile,
      view,
    )[0];
    return row ? JSON.parse(String(row.value)) : null;
  }
  async setBackgroundWait(
    profile: string,
    view: string,
    recovery: BackgroundRecovery | null,
  ) {
    if (recovery)
      this.sql.exec(
        "INSERT INTO semantic_background_waits VALUES(?,?,?) ON CONFLICT(profile,view) DO UPDATE SET value=excluded.value",
        profile,
        view,
        JSON.stringify(recovery),
      );
    else
      this.sql.exec(
        "DELETE FROM semantic_background_waits WHERE profile=? AND view=?",
        profile,
        view,
      );
  }
  async backgroundInputRecovery(
    batch: IndexBatch,
  ): Promise<BackgroundRecovery | null> {
    const profile = this.generationRow(batch.generation).profile;
    const row = this.sql.exec(
      "SELECT value FROM semantic_background_inputs WHERE profile=? AND input=?",
      profile,
      batch.inputs[0],
    )[0];
    return row ? JSON.parse(String(row.value)) : null;
  }
  async holdBackgroundInputs(
    batch: IndexBatch,
    recovery: BackgroundRecovery,
    split: boolean,
    now: number,
  ) {
    const profile = this.active(batch.generation).profile;
    this.sql.transaction(() => {
      for (const input of batch.inputs) {
        if (
          this.sql.exec(
            "SELECT 1 FROM semantic_vectors WHERE profile=? AND input=?",
            profile,
            input,
          ).length
        )
          continue;
        const value = split
          ? {
              ...recovery,
              sent_attempts: 0,
              refusals: 0,
              exhausted: false,
              next_attempt: Math.max(now, recovery.not_before),
            }
          : recovery;
        this.sql.exec(
          "INSERT INTO semantic_background_inputs VALUES(?,?,?,?) ON CONFLICT(profile,input) DO UPDATE SET previous=excluded.previous,value=excluded.value",
          profile,
          input,
          batch.id,
          JSON.stringify(value),
        );
      }
      this.sql.exec("UPDATE semantic_batches SET retry=0 WHERE id=?", batch.id);
    });
  }
  /** Only inputs in this generation can become due. A removed definition never dispatches. */
  async backgroundSchedule(
    id: string,
    now: number,
    pending?: (operation: string) => boolean,
  ): Promise<number | null> {
    const generation = this.active(id);
    // finish() proves that a completed pass has no fresh eligible inputs.
    const fresh =
      generation.state !== "completed" &&
      this.sql.exec(
        `SELECT 1 FROM semantic_associations a
      LEFT JOIN semantic_vectors v ON v.profile=? AND v.input=a.input
      LEFT JOIN semantic_background_inputs h ON h.profile=? AND h.input=a.input
      LEFT JOIN semantic_batch_inputs b ON b.generation=a.generation AND b.input=a.input
      WHERE a.generation=? AND a.error IS NULL AND v.input IS NULL AND h.input IS NULL AND b.input IS NULL LIMIT 1`,
        generation.profile,
        generation.profile,
        id,
      ).length;
    if (fresh) return now;
    // This is the same bounded candidate set as claim(). Pending parents cannot wake a completed pass.
    const held = this.heldCandidates(id, generation.profile, now);
    if (held.some((row) => !row.operation || !pending?.(String(row.operation))))
      return now;
    // This deadline is only a hint. The next cycle checks transport settlement again.
    const next = this.sql.exec(
      `SELECT json_extract(value,'$.next_attempt') AS deadline FROM semantic_background_inputs
      WHERE profile=? AND json_extract(value,'$.next_attempt')>?
      ORDER BY json_extract(value,'$.next_attempt'),input LIMIT 1`,
      generation.profile,
      now,
    )[0];
    return next ? Number(next.deadline) : null;
  }
  async resumeBackground(id: string) {
    this.active(id);
    this.sql.exec(
      "UPDATE semantic_generations SET state='paused',error=NULL WHERE id=? AND state='completed' AND EXISTS(SELECT 1 FROM semantic_background_owned WHERE generation=?)",
      id,
      id,
    );
  }
  async backgroundGeneration(profile: string, view: string) {
    const row = this.sql.exec(
      "SELECT generation FROM semantic_background WHERE profile=? AND view=?",
      profile,
      view,
    )[0];
    return row ? this.generation(String(row.generation), true) : null;
  }
  async setBackgroundGeneration(id: string) {
    const generation = this.active(id);
    this.sql.exec(
      "INSERT OR IGNORE INTO semantic_background_owned VALUES(?)",
      id,
    );
    this.sql.exec(
      "INSERT INTO semantic_background VALUES(?,?,?) ON CONFLICT(profile,view) DO UPDATE SET generation=excluded.generation",
      generation.profile,
      generation.view,
      id,
    );
  }
  private generationHasPointer(id: string) {
    return Boolean(
      this.sql.exec(
        `SELECT 1 FROM semantic_current WHERE generation=? OR rollback=?
      UNION SELECT 1 FROM semantic_background WHERE generation=?`,
        id,
        id,
        id,
      ).length,
    );
  }
  async pruneBackgroundGenerations(profile: string, view: string) {
    const rows = this.sql.exec(
      `SELECT g.id FROM semantic_generations g
      JOIN semantic_background_owned o ON o.generation=g.id
      WHERE g.profile=? AND g.view=? AND (g.state!='retired'
      OR EXISTS(SELECT 1 FROM semantic_retirements r WHERE r.generation=g.id))
      AND NOT EXISTS(SELECT 1 FROM semantic_current c WHERE c.generation=g.id OR c.rollback=g.id)
      AND NOT EXISTS(SELECT 1 FROM semantic_background b WHERE b.generation=g.id)`,
      profile,
      view,
    );
    for (const row of rows) {
      const id = String(row.id);
      // Earlier retirements yield. Recheck pointers before recovering this exact orphan.
      if (this.readers.has(id) || this.generationHasPointer(id)) continue;
      const generation = this.generationRow(id);
      if (this.generationOperationPending(generation)) continue;
      try {
        if (generation.state !== "retired") await this.recoverBackground(id);
        // Recovery yields too. Explicit retirement can clear a restored background pointer.
        if (this.readers.has(id) || this.generationHasPointer(id)) continue;
        await this.retire(id);
      } catch (failure) {
        // A new reader, transport, or publication defers retirement until a later pass.
        if (
          !(failure instanceof SemanticError) ||
          failure.code !== "semantic_retirement"
        )
          throw failure;
      }
    }
  }
  async generations(
    profile: string,
    view: string,
    after: string | null = null,
    limit = 64,
  ): Promise<IndexGeneration[]> {
    boundedPage(limit, 64);
    return this.sql
      .exec(
        "SELECT id FROM semantic_generations WHERE profile=? AND view=? AND id>? ORDER BY id LIMIT ?",
        profile,
        view,
        after ?? "",
        limit,
      )
      .map((row) => this.generationRow(String(row.id)));
  }
  async listGenerations(): Promise<
    Array<{
      id: string;
      state: string;
      entries: number;
      current: boolean;
      previous: boolean;
      built_by: "server" | "operator";
    }>
  > {
    return this.sql
      .exec(
        `SELECT g.id, g.state,
        (SELECT COUNT(*) FROM semantic_associations a WHERE a.generation=g.id) AS entries,
        EXISTS(SELECT 1 FROM semantic_current c WHERE c.generation=g.id) AS current,
        EXISTS(SELECT 1 FROM semantic_current c WHERE c.rollback=g.id) AS previous,
        EXISTS(SELECT 1 FROM semantic_background_owned o WHERE o.generation=g.id) AS owned
       FROM semantic_generations g ORDER BY g.id`,
      )
      .map((row) => ({
        id: String(row.id),
        state: String(row.state),
        entries: Number(row.entries),
        current: Number(row.current) === 1,
        previous: Number(row.previous) === 1,
        built_by: Number(row.owned) === 1 ? "server" : "operator",
      }));
  }
  async published(view: string): Promise<IndexGeneration[]> {
    return this.sql
      .exec(
        "SELECT generation FROM semantic_current WHERE view=? ORDER BY profile LIMIT 64",
        view,
      )
      .map((row) => this.generationRow(String(row.generation)));
  }
  async recordProbe(profile: string, evidence: ProbeEvidence) {
    if (
      !hash(profile) ||
      !evidence.operation.startsWith("embedding:probe:") ||
      (evidence.route !== undefined && !isEmbeddingRoute(evidence.route)) ||
      !Number.isSafeInteger(evidence.checked_at) ||
      !Number.isFinite(evidence.tolerance) ||
      evidence.tolerance <= 0 ||
      evidence.tolerance > 0.001 ||
      !evidence.references.length ||
      evidence.references.length > 2 ||
      evidence.references.some(
        (r) =>
          !hash(r.input) ||
          !Number.isFinite(r.distance) ||
          r.distance < 0 ||
          r.distance > 2,
      )
    )
      fail("semantic_probe", "The compatibility probe evidence is invalid.");
    this.sql.exec(
      "INSERT INTO semantic_probe_evidence VALUES(?,?) ON CONFLICT(profile) DO UPDATE SET value=excluded.value",
      profile,
      JSON.stringify(evidence),
    );
  }
  async probeEvidence(profile: string): Promise<ProbeEvidence | null> {
    const row = this.sql.exec(
      "SELECT value FROM semantic_probe_evidence WHERE profile=?",
      profile,
    )[0];
    return row ? JSON.parse(String(row.value)) : null;
  }
  async coverageRevision(id: string): Promise<string> {
    const generation = this.active(id);
    return ["generation:" + id, "profile:" + generation.profile]
      .map(
        (scope) =>
          this.sql.exec(
            "SELECT revision FROM semantic_coverage_progress WHERE scope=?",
            scope,
          )[0]?.revision ?? 0,
      )
      .join(":");
  }
  /** Current evaluation can exclude associations retained by an older evaluator. Prove every required binding without reading vector payloads. */
  async coverageFor(id: string, expected: ExpectedAssociation[]) {
    const generation = this.active(id);
    const empty = (): IndexCoverage => ({
      eligible: 0,
      indexed: 0,
      pending: 0,
      failed: 0,
    });
    const all = empty();
    const languages: Record<string, IndexCoverage> = Object.create(null);
    for (let offset = 0; offset < expected.length; offset += 128) {
      // Yield between bounded metadata pages so cold coverage leaves HTTP work runnable.
      if (offset) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      const page = expected.slice(offset, offset + 128);
      const rows = this.sql.exec(
        `SELECT a.*,v.input IS NOT NULL AS indexed,b.state AS batch_state,h.input AS held FROM semantic_associations a
        LEFT JOIN semantic_vectors v ON v.profile=? AND v.input=a.input
        LEFT JOIN semantic_background_inputs h ON h.profile=? AND h.input=a.input
        LEFT JOIN semantic_batch_inputs bi ON bi.generation=a.generation AND bi.input=a.input
        LEFT JOIN semantic_batches b ON b.id=bi.batch
        WHERE a.generation=? AND a.event IN (${page.map(() => "?").join(",")})`,
        generation.profile,
        generation.profile,
        id,
        ...page.map((row) => row.event),
      );
      const byEvent = new Map(rows.map((row) => [String(row.event), row]));
      for (const binding of page) {
        const row = byEvent.get(binding.event);
        const mismatch =
          row &&
          (row.envelope !== binding.envelope ||
            row.body !== binding.body ||
            row.word !== binding.word ||
            row.language !== binding.language ||
            row.extraction_version !== binding.extraction_version);
        const language = (languages[binding.language] ??= empty());
        const status = mismatch
          ? "pending"
          : row?.indexed && !row.error
            ? "indexed"
            : row &&
                (row.error ||
                  row.held ||
                  ["failed", "ambiguous"].includes(String(row.batch_state)))
              ? "failed"
              : "pending";
        all.eligible++;
        language.eligible++;
        all[status]++;
        language[status]++;
      }
    }
    return { all, languages };
  }
  async profileReferences(identity: string) {
    this.compatible(identity);
    return this.sql
      .exec(
        `SELECT i.bytes AS input,v.bytes AS vector FROM semantic_vectors v
      JOIN semantic_inputs i ON i.profile=v.profile AND i.input=v.input
      WHERE v.profile=? ORDER BY v.input LIMIT 2`,
        identity,
      )
      .map((row) => ({
        input: row.input as Uint8Array,
        vector: row.vector as Uint8Array,
      }));
  }
  async references(id: string) {
    const generation = this.active(id);
    this.compatible(generation.profile);
    return this.sql
      .exec(
        `SELECT i.bytes AS input,v.bytes AS vector FROM semantic_associations a
      JOIN semantic_inputs i ON i.profile=? AND i.input=a.input
      JOIN semantic_vectors v ON v.profile=i.profile AND v.input=i.input
      WHERE a.generation=? AND a.error IS NULL ORDER BY a.event LIMIT 2`,
        generation.profile,
        id,
      )
      .map((row) => ({
        input: row.input as Uint8Array,
        vector: row.vector as Uint8Array,
      }));
  }
  private active(id: string): IndexGeneration {
    const generation = this.generationRow(id);
    if (generation.state === "retired")
      fail("semantic_retired", "The index generation is retired.");
    return generation;
  }
  private capacity(associations: number, vectors: number, bytes: number) {
    const row = this.sql.exec("SELECT * FROM semantic_usage WHERE id=1")[0];
    const reserved = this.sql.exec(
      "SELECT COALESCE(SUM(vectors),0) AS vectors,COALESCE(SUM(bytes),0) AS bytes FROM semantic_capacity_reservations",
    )[0];
    const room = (used: number, add: number, limit: number | undefined) =>
      limit === undefined || used + add <= limit;
    return (
      room(Number(row.associations), associations, this.limits.associations) &&
      room(
        Number(row.vectors) + Number(reserved.vectors),
        vectors,
        this.limits.vectors,
      ) &&
      room(
        Number(row.bytes) + Number(reserved.bytes),
        bytes,
        this.limits.bytes,
      )
    );
  }
  /** Free the inputs of deleted associations that no other one needs. */
  private release(rows: Record<string, unknown>[], profile: string) {
    let vectors = 0;
    let bytes = 0;
    for (const input of new Set(
      rows.flatMap((row) =>
        row.input === null ? [] : [String(row.input)],
      ),
    )) {
      if (
        this.sql.exec(
          "SELECT 1 FROM semantic_associations a JOIN semantic_generations g ON g.id=a.generation WHERE a.input=? AND g.profile=? LIMIT 1",
          input,
          profile,
        ).length
      )
        continue;
      const vector = this.sql.exec(
        "SELECT length(bytes) AS bytes FROM semantic_vectors WHERE profile=? AND input=?",
        profile,
        input,
      )[0];
      const text = this.sql.exec(
        "SELECT length(bytes) AS bytes FROM semantic_inputs WHERE profile=? AND input=?",
        profile,
        input,
      )[0];
      vectors += Number(Boolean(vector));
      bytes += Number(vector?.bytes ?? 0) + Number(text?.bytes ?? 0);
      this.sql.exec(
        "DELETE FROM semantic_vectors WHERE profile=? AND input=?",
        profile,
        input,
      );
      this.sql.exec(
        "DELETE FROM semantic_background_inputs WHERE profile=? AND input=?",
        profile,
        input,
      );
      this.sql.exec(
        "DELETE FROM semantic_inputs WHERE profile=? AND input=?",
        profile,
        input,
      );
    }
    this.allocation(-rows.length, -vectors, -bytes);
  }
  /** Delete all paid rows of records whose bodies the operator refuses. */
  removeRecords(ids: readonly string[]) {
    this.sql.transaction(() => {
      for (const { id, profile } of this.sql.exec(
        "SELECT id,profile FROM semantic_generations",
      )) {
        const generation = String(id);
        const removed = [];
        for (const event of ids)
          removed.push(
            ...this.sql.exec(
              "DELETE FROM semantic_associations WHERE generation=? AND event=? RETURNING input",
              generation,
              event,
            ),
          );
        if (!removed.length) continue;
        this.release(removed, String(profile));
        this.sql.exec(
          "UPDATE semantic_generations SET eligible=eligible-? WHERE id=?",
          removed.length,
          generation,
        );
        const unbound = this.sql.exec(
          `DELETE FROM semantic_batch_inputs WHERE generation=?
           AND NOT EXISTS (SELECT 1 FROM semantic_associations a
             WHERE a.generation=semantic_batch_inputs.generation AND a.input=semantic_batch_inputs.input)
           RETURNING input`,
          generation,
        );
        if (!unbound.length) continue;
        const gone = new Set(unbound.map((row) => row.input));
        // Completed batches count past work. Only the other batches can retry.
        for (const batch of this.sql.exec(
          "SELECT id,inputs FROM semantic_batches WHERE generation=? AND state!='completed'",
          generation,
        )) {
          const inputs = JSON.parse(String(batch.inputs)) as string[];
          const remaining = inputs.filter((input) => !gone.has(input));
          if (remaining.length === inputs.length) continue;
          this.sql.exec(
            "UPDATE semantic_batches SET inputs=?,retry=CASE WHEN ?=0 THEN 0 ELSE retry END WHERE id=?",
            JSON.stringify(remaining),
            remaining.length,
            String(batch.id),
          );
          this.sql.exec(
            "UPDATE semantic_capacity_reservations SET bytes=bytes/vectors*?,vectors=? WHERE batch=?",
            remaining.length,
            remaining.length,
            String(batch.id),
          );
          if (!remaining.length)
            this.sql.exec(
              "DELETE FROM semantic_background_recovery WHERE generation=? AND json_extract(value,'$.batch')=?",
              generation,
              String(batch.id),
            );
        }
      }
    });
  }
  private allocation(associations: number, vectors: number, bytes: number) {
    if (
      (associations > 0 || vectors > 0 || bytes > 0) &&
      !this.capacity(associations, vectors, bytes)
    )
      fail(
        "semantic_capacity",
        "The document vector store reached its capacity. Retire an unused generation before another attempt.",
      );
    this.sql.exec(
      "UPDATE semantic_usage SET associations=associations+?, vectors=vectors+?, bytes=bytes+? WHERE id=1",
      associations,
      vectors,
      bytes,
    );
  }
  async create(
    context: IndexContext,
    profile: EmbeddingProfile,
  ): Promise<IndexGeneration> {
    const identity = profileId(profile);
    if (
      identity !== context.profile ||
      !hash(context.snapshot) ||
      !hash(context.view, "jve1:") ||
      !Number.isInteger(context.eligible) ||
      context.eligible < 0 ||
      (this.limits.associations !== undefined &&
        context.eligible > this.limits.associations)
    )
      fail("semantic_context", "The indexing context is invalid.");
    const id = crypto.randomUUID();
    this.sql.transaction(() => {
      const count = Number(
        this.sql.exec(
          "SELECT COUNT(*) AS n FROM semantic_generations WHERE state!='retired'",
        )[0].n,
      );
      if (count >= 64)
        fail(
          "semantic_capacity",
          "Retire an unused generation before creating another.",
        );
      this.sql.exec(
        "INSERT OR IGNORE INTO semantic_profiles VALUES(?,?)",
        identity,
        canonicalBytes(profile),
      );
      this.sql.exec(
        "INSERT INTO semantic_generations(id,snapshot,view,profile,eligible,state) VALUES(?,?,?,?,?,'paused')",
        id,
        context.snapshot,
        context.view,
        identity,
        context.eligible,
      );
    });
    return this.generationRow(id);
  }
  async generation(id: string, includeBackgroundInputs = false) {
    const generation = this.generationRow(id);
    if (!includeBackgroundInputs) return generation;
    let after = "";
    let count = 0;
    let next = Infinity;
    for (;;) {
      // Read at most 128 profile holds before yielding, even when none belong to this generation.
      const rows = this.sql.exec(
        `SELECT h.input,json_extract(h.value,'$.next_attempt') AS next_attempt,
        EXISTS(SELECT 1 FROM semantic_associations a WHERE a.generation=? AND a.input=h.input AND a.error IS NULL)
        AND NOT EXISTS(SELECT 1 FROM semantic_vectors v WHERE v.profile=h.profile AND v.input=h.input) AS held
        FROM semantic_background_inputs h WHERE h.profile=? AND h.input>?
        ORDER BY h.input LIMIT 128`,
        id,
        generation.profile,
        after,
      );
      for (const row of rows) {
        if (row.held) {
          count++;
          next = Math.min(next, Number(row.next_attempt));
        }
      }
      if (rows.length < 128) break;
      after = String(rows.at(-1)!.input);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (count) generation.background_inputs = { count, next_attempt: next };
    return generation;
  }
  async compatibility(profile: string): Promise<string | null> {
    return (
      (this.sql.exec(
        "SELECT reason FROM semantic_profile_suspensions WHERE profile=?",
        profile,
      )[0]?.reason as string) ?? null
    );
  }
  async suspend(profile: string, reason: string): Promise<void> {
    if (!hash(profile) || !reason)
      fail("semantic_profile", "The profile suspension is invalid.");
    this.sql.exec(
      "INSERT INTO semantic_profile_suspensions VALUES(?,?) ON CONFLICT(profile) DO NOTHING",
      profile,
      reason,
    );
  }
  private async requestRoute(profile: string, route?: EmbeddingRoute) {
    const selected = qwenRequestRoute(await this.storedProfile(profile), route);
    if (!selected)
      fail(
        "semantic_profile",
        "The request route is incompatible with the profile.",
      );
    return selected!;
  }
  async defer(
    profile: string,
    until: number,
    now = Date.now(),
    route?: EmbeddingRoute,
  ): Promise<void> {
    if (
      !hash(profile) ||
      !Number.isSafeInteger(until) ||
      until < 0 ||
      !Number.isSafeInteger(now) ||
      now < 0
    )
      fail("semantic_backoff", "The embedding retry deadline is invalid.");
    const maximum = Math.min(
      Number.MAX_SAFE_INTEGER,
      now + MAX_PROFILE_COOLDOWN_MS,
    );
    this.sql.exec(
      "INSERT INTO semantic_profile_backoff VALUES(?,?,?) ON CONFLICT(profile,route) DO UPDATE SET retry_after=MIN(MAX(retry_after,excluded.retry_after),?)",
      profile,
      await this.requestRoute(profile, route),
      Math.min(until, maximum),
      maximum,
    );
  }
  async clearCooldown(profile: string, route?: EmbeddingRoute): Promise<void> {
    if (!hash(profile))
      fail("semantic_profile", "The embedding profile is invalid.");
    this.sql.exec(
      "DELETE FROM semantic_profile_backoff WHERE profile=? AND route=?",
      profile,
      await this.requestRoute(profile, route),
    );
  }
  async retryAfter(
    profile: string,
    route?: EmbeddingRoute,
  ): Promise<number | null> {
    const row = this.sql.exec(
      "SELECT retry_after FROM semantic_profile_backoff WHERE profile=? AND route=?",
      profile,
      await this.requestRoute(profile, route),
    )[0];
    return row ? Number(row.retry_after) : null;
  }
  private compatible(profile: string) {
    if (
      this.sql.exec(
        "SELECT 1 FROM semantic_profile_suspensions WHERE profile=?",
        profile,
      ).length
    )
      fail(
        "semantic_profile_suspended",
        "The embedding profile is suspended. Create a fresh profile and generation after repairing the provider.",
      );
  }
  async profile(id: string): Promise<EmbeddingProfile> {
    const profile = this.sql.exec(
      "SELECT value FROM semantic_profiles WHERE id=?",
      this.active(id).profile,
    )[0];
    if (!profile)
      return fail("semantic_profile", "The generation profile is unavailable.");
    return parseProfile(profile.value as Uint8Array);
  }
  async storedProfile(identity: string): Promise<EmbeddingProfile> {
    const row = this.sql.exec(
      "SELECT value FROM semantic_profiles WHERE id=?",
      identity,
    )[0];
    if (!row)
      return fail(
        "semantic_profile",
        "The stored embedding profile is unavailable.",
      );
    const profile = parseProfile(row.value as Uint8Array);
    if (profileId(profile) !== identity)
      return fail(
        "semantic_profile",
        "The stored embedding profile identity differs.",
      );
    return profile;
  }
  async reusableInputs(id: string): Promise<number> {
    const generation = this.active(id);
    return Number(
      this.sql.exec(
        `SELECT COUNT(DISTINCT a.input) AS count FROM semantic_associations a
      JOIN semantic_vectors v ON v.profile=? AND v.input=a.input
      WHERE a.generation=? AND a.error IS NULL`,
        generation.profile,
        id,
      )[0].count,
    );
  }
  async stage(
    id: string,
    after: string | null,
    page: DocumentPage,
  ): Promise<void> {
    boundedPage(Math.max(1, page.documents.length));
    this.sql.transaction(() => {
      const generation = this.active(id);
      if (
        generation.source_done ||
        generation.cursor !== after ||
        generation.state !== "paused"
      )
        fail(
          "semantic_progress",
          "The source cursor changed or preparation is complete.",
        );
      const profile = parseProfile(
        this.sql.exec(
          "SELECT value FROM semantic_profiles WHERE id=?",
          generation.profile,
        )[0].value as Uint8Array,
      );
      let cursor = after;
      for (const document of page.documents) {
        if (
          !hash(document.event, "jve1:") ||
          !hash(document.envelope) ||
          !hash(document.body) ||
          !hash(document.word, "jvw1:") ||
          !Number.isInteger(document.extraction_version) ||
          document.extraction_version < 1 ||
          !languageTag(document.language) ||
          (cursor !== null && document.event <= cursor)
        )
          fail(
            "semantic_binding",
            "The source page has an invalid or unordered association.",
          );
        cursor = document.event;
        if (document.input !== null) {
          if (
            document.error !== null ||
            document.input_hash !== inputHash(document.input) ||
            !document.input.byteLength ||
            document.input.byteLength >
              Number(profile.parameters.maximum_input_bytes)
          )
            fail("semantic_input", "The source input binding is invalid.");
          new TextDecoder("utf-8", { fatal: true }).decode(document.input);
          const old = this.sql.exec(
            "SELECT bytes FROM semantic_inputs WHERE profile=? AND input=?",
            generation.profile,
            document.input_hash,
          )[0];
          if (old) {
            const bytes = old.bytes as Uint8Array;
            if (
              bytes.length !== document.input.length ||
              bytes.some((n, i) => n !== document.input![i])
            )
              fail("semantic_input", "The input hash has conflicting bytes.");
          } else {
            this.allocation(0, 0, document.input.byteLength);
            this.sql.exec(
              "INSERT INTO semantic_inputs VALUES(?,?,?)",
              generation.profile,
              document.input_hash,
              document.input,
            );
          }
        } else if (document.input_hash !== null || !document.error)
          fail("semantic_input", "A failed source input needs a reason.");
        this.allocation(1, 0, 0);
        this.sql.exec(
          "INSERT INTO semantic_associations VALUES(?,?,?,?,?,?,?,?,?)",
          id,
          document.event,
          document.envelope,
          document.body,
          document.extraction_version,
          document.word,
          document.language,
          document.input_hash,
          document.error,
        );
      }
      if (
        page.next !== cursor ||
        (!page.done && (!page.documents.length || cursor === after))
      )
        fail(
          "semantic_progress",
          "The source page did not advance its cursor.",
        );
      const count = Number(
        this.sql.exec(
          "SELECT COUNT(*) AS n FROM semantic_associations WHERE generation=?",
          id,
        )[0].n,
      );
      if (
        count > generation.eligible ||
        (page.done && count !== generation.eligible)
      )
        fail(
          "semantic_progress",
          "The prepared source count differs from its eligible count.",
        );
      this.sql.exec(
        "UPDATE semantic_generations SET cursor=?,source_done=? WHERE id=?",
        cursor,
        Number(page.done),
        id,
      );
    });
  }
  async needsEmbedding(id: string): Promise<boolean> {
    const generation = this.active(id);
    return (
      this.sql.exec(
        `SELECT 1 FROM semantic_associations a
      LEFT JOIN semantic_vectors v ON v.profile=? AND v.input=a.input
      WHERE a.generation=? AND a.error IS NULL AND a.input IS NOT NULL AND v.input IS NULL LIMIT 1`,
        generation.profile,
        id,
      ).length > 0
    );
  }
  async coverage(
    id: string,
    language?: string,
    expected?: ExpectedAssociation[],
  ) {
    if (expected) {
      const selected =
        language === undefined
          ? expected
          : expected.filter((row) => row.language === language);
      return (await this.coverageFor(id, selected)).all;
    }
    const generation = this.active(id);
    const row = this.sql.exec(
      `SELECT COUNT(*) AS eligible,
      COALESCE(SUM(a.extraction_version=? AND a.error IS NULL AND v.input IS NOT NULL),0) AS indexed,
      COALESCE(SUM(a.extraction_version=? AND (a.error IS NOT NULL OR (v.input IS NULL AND (h.input IS NOT NULL OR b.state IN ('failed','ambiguous'))))),0) AS failed
      FROM semantic_associations a LEFT JOIN semantic_vectors v ON v.profile=? AND v.input=a.input
      LEFT JOIN semantic_background_inputs h ON h.profile=? AND h.input=a.input
      LEFT JOIN semantic_batch_inputs bi ON bi.generation=a.generation AND bi.input=a.input
      LEFT JOIN semantic_batches b ON b.id=bi.batch WHERE a.generation=? ${language === undefined ? "" : "AND a.language=?"}`,
      semanticProjectionVersion(),
      semanticProjectionVersion(),
      generation.profile,
      generation.profile,
      id,
      ...(language === undefined ? [] : [language]),
    )[0];
    const eligible =
      language === undefined ? generation.eligible : Number(row.eligible);
    return {
      eligible,
      indexed: Number(row.indexed),
      failed: Number(row.failed),
      pending: eligible - Number(row.indexed) - Number(row.failed),
    };
  }
  async summary(id: string) {
    this.generationRow(id);
    const row = this.sql.exec(
      `SELECT COUNT(*) AS batches,
      COALESCE(SUM(operation IS NOT NULL),0) AS dispatch_intents,
      COALESCE(SUM(state='completed'),0) AS completed_batches,
      COALESCE(SUM(CASE WHEN state='completed' THEN json_array_length(inputs) ELSE 0 END),0) AS completed_inputs,
      COALESCE(SUM(state='failed'),0) AS failed_batches,
      COALESCE(SUM(state='ambiguous'),0) AS ambiguous_batches,
      COALESCE(SUM(json_extract(usage,'$.inputTokens')),0) AS known_input_tokens,
      COALESCE(SUM(operation IS NOT NULL AND json_extract(usage,'$.inputTokens') IS NULL),0) AS unknown_token_batches,
      COALESCE(SUM(json_extract(usage,'$.costUsd')),0) AS reported_cost_usd,
      COALESCE(SUM(operation IS NOT NULL AND json_extract(usage,'$.costUsd') IS NULL),0) AS unknown_cost_batches
      FROM semantic_batches WHERE generation=?`,
      id,
    )[0];
    return {
      batches: Number(row.batches),
      dispatch_intents: Number(row.dispatch_intents),
      completed_batches: Number(row.completed_batches),
      completed_inputs: Number(row.completed_inputs),
      failed_batches: Number(row.failed_batches),
      ambiguous_batches: Number(row.ambiguous_batches),
      known_input_tokens: Number(row.known_input_tokens),
      unknown_token_batches: Number(row.unknown_token_batches),
      reported_cost_usd: Number(row.reported_cost_usd),
      unknown_cost_batches: Number(row.unknown_cost_batches),
    };
  }
  async page(
    id: string,
    after: string | null = null,
    limit = 128,
    language?: string,
  ) {
    boundedPage(limit);
    const generation = this.active(id);
    this.compatible(generation.profile);
    if (!generation.source_done)
      fail("semantic_preparing", "The generation source is incomplete.");
    // Read one extra row to establish the end without allocating the full vector set.
    const rows = this.sql.exec(
      `SELECT a.*,v.bytes AS vector FROM semantic_associations a
      LEFT JOIN semantic_vectors v ON v.profile=? AND v.input=a.input
      WHERE a.generation=? AND a.event>? ${language === undefined ? "" : "AND a.language=?"}
      ORDER BY a.event LIMIT ?`,
      generation.profile,
      id,
      after ?? "",
      ...(language === undefined ? [] : [language]),
      limit + 1,
    );
    const more = rows.length > limit;
    const result: VectorAssociation[] = rows.slice(0, limit).map((row) => ({
      event: String(row.event),
      envelope: String(row.envelope),
      body: String(row.body),
      extraction_version: Number(row.extraction_version),
      word: String(row.word),
      language: String(row.language),
      input_hash: row.input === null ? null : String(row.input),
      error: row.error === null ? null : String(row.error),
      vector: row.vector === null ? null : (row.vector as Uint8Array),
    }));
    return { rows: result, next: more ? result.at(-1)!.event : null };
  }
  async start(id: string) {
    this.sql.transaction(() => {
      const generation = this.active(id);
      this.compatible(generation.profile);
      if (!generation.source_done || generation.state !== "paused")
        fail(
          "semantic_progress",
          "Prepare or recover this generation before running it.",
        );
      this.sql.exec(
        "UPDATE semantic_generations SET state='running',error=NULL WHERE id=?",
        id,
      );
    });
  }
  async pause(id: string, error?: string) {
    this.active(id);
    this.sql.exec(
      "UPDATE semantic_generations SET state='paused',error=? WHERE id=? AND state!='completed'",
      error ?? null,
      id,
    );
  }
  /** The host calls this only after it excludes another live owner of this job. */
  async recover(id: string) {
    this.sql.transaction(() => {
      this.active(id);
      this.sql.exec(
        "DELETE FROM semantic_capacity_reservations WHERE batch IN (SELECT id FROM semantic_batches WHERE generation=? AND state IN ('prepared','sent'))",
        id,
      );
      this.sql.exec(
        "UPDATE semantic_batches SET state=CASE WHEN state='sent' THEN 'ambiguous' ELSE 'failed' END,error='index_interrupted' WHERE generation=? AND state IN ('prepared','sent')",
        id,
      );
      this.sql.exec(
        "UPDATE semantic_generations SET state='paused',error='index_interrupted' WHERE id=? AND state!='completed'",
        id,
      );
    });
  }
  private batch(id: string): IndexBatch {
    const row = this.sql.exec(
      "SELECT * FROM semantic_batches WHERE id=?",
      id,
    )[0];
    if (!row)
      return fail("semantic_batch", "The indexing batch is unavailable.");
    return {
      id,
      generation: String(row.generation),
      state: row.state as IndexBatch["state"],
      operation: row.operation === null ? null : String(row.operation),
      route: row.route === null ? null : (row.route as EmbeddingRoute),
      previous: row.previous === null ? null : String(row.previous),
      inputs: JSON.parse(String(row.inputs)),
      error: row.error === null ? null : String(row.error),
      usage: row.usage === null ? null : JSON.parse(String(row.usage)),
    };
  }
  private heldCandidates(id: string, profile: string, now: number) {
    return this.sql.exec(
      `SELECT h.input,h.previous,b.operation FROM semantic_background_inputs h
          JOIN semantic_batches b ON b.id=h.previous AND b.state IN ('failed','ambiguous')
          WHERE h.profile=? AND json_extract(h.value,'$.next_attempt')<=?
          AND EXISTS(SELECT 1 FROM semantic_associations a WHERE a.generation=? AND a.input=h.input AND a.error IS NULL)
          AND NOT EXISTS(SELECT 1 FROM semantic_vectors v WHERE v.profile=h.profile AND v.input=h.input)
          ORDER BY json_extract(h.value,'$.next_attempt'),h.input LIMIT 128`,
      profile,
      now,
      id,
    );
  }
  async claim(
    id: string,
    background?: { now: number; pending(operation: string): boolean },
    limits: IndexBatchLimits = { batchSize: 8, batchBytes: 32768 },
  ): Promise<IndexBatch | null> {
    if (
      !Number.isInteger(limits.batchSize) ||
      limits.batchSize < 1 ||
      limits.batchSize > 128 ||
      !Number.isInteger(limits.batchBytes) ||
      limits.batchBytes < 1 ||
      limits.batchBytes > 524288
    )
      throw new SemanticError(
        400,
        "semantic_limit",
        "The indexing batch limits are invalid.",
      );
    return this.sql.transaction(() => {
      const generation = this.active(id);
      this.compatible(generation.profile);
      if (generation.state !== "running") return null;
      let inputs: string[] = [];
      let previous: string | null = null;
      let retryRemainder = false;
      for (;;) {
        const retry = this.sql.exec(
          "SELECT id FROM semantic_batches WHERE generation=? AND retry=1 ORDER BY id LIMIT 1",
          id,
        )[0];
        if (!retry) break;
        previous = String(retry.id);
        inputs = this.batch(previous).inputs.filter(
          (input) =>
            this.sql.exec(
              "SELECT batch FROM semantic_batch_inputs WHERE generation=? AND input=?",
              id,
              input,
            )[0]?.batch === previous &&
            !this.sql.exec(
              "SELECT 1 FROM semantic_vectors WHERE profile=? AND input=?",
              generation.profile,
              input,
            ).length &&
            (!background ||
              !this.sql.exec(
                "SELECT 1 FROM semantic_background_inputs WHERE profile=? AND input=?",
                generation.profile,
                input,
              ).length),
        );
        if (inputs.length) {
          if (background) {
            // Keep the remainder owned and selected until every bounded child is claimed.
            let bytes = 0;
            const bounded: string[] = [];
            for (const input of inputs) {
              const size = Number(
                this.sql.exec(
                  "SELECT length(bytes) AS size FROM semantic_inputs WHERE profile=? AND input=?",
                  generation.profile,
                  input,
                )[0].size,
              );
              if (
                bounded.length >= limits.batchSize ||
                bytes + size > limits.batchBytes
              ) {
                if (!bounded.length)
                  throw new SemanticError(
                    400,
                    "semantic_limit",
                    "An input exceeds the indexing batch byte limit.",
                  );
                break;
              }
              bounded.push(input);
              bytes += size;
            }
            retryRemainder = bounded.length < inputs.length;
            inputs = bounded;
          }
          break;
        }
        // Another generation can finish every input while this retry waits.
        this.sql.exec(
          "UPDATE semantic_batches SET retry=0 WHERE id=?",
          previous,
        );
        previous = null;
      }
      // Operator retries keep their groups. Background retries also obey the caller limits.
      if (previous === null) {
        const cursor = String(
          this.sql.exec(
            "SELECT claim_cursor FROM semantic_generations WHERE id=?",
            id,
          )[0].claim_cursor,
        );
        const candidates = this.sql.exec(
          `SELECT DISTINCT a.input,length(i.bytes) AS input_bytes FROM semantic_associations a
          JOIN semantic_inputs i ON i.profile=?1 AND i.input=a.input
          LEFT JOIN semantic_vectors v ON v.profile=?1 AND v.input=a.input
          LEFT JOIN semantic_batch_inputs b ON b.generation=a.generation AND b.input=a.input
          WHERE a.generation=? AND a.input>? AND a.error IS NULL AND v.input IS NULL AND b.input IS NULL
          ${background ? "AND NOT EXISTS(SELECT 1 FROM semantic_background_inputs h WHERE h.profile=? AND h.input=a.input)" : ""}
          ORDER BY a.input LIMIT ${limits.batchSize}`,
          generation.profile,
          id,
          cursor,
          ...(background ? [generation.profile] : []),
        );
        let inputBytes = 0;
        for (const row of candidates) {
          const bytes = Number(row.input_bytes);
          // Advance the seek cursor only through the prefix that fits.
          if (inputBytes + bytes > limits.batchBytes) {
            if (!inputs.length)
              throw new SemanticError(
                400,
                "semantic_limit",
                "An input exceeds the indexing batch byte limit.",
              );
            break;
          }
          inputs.push(String(row.input));
          inputBytes += bytes;
        }
      }
      if (!inputs.length && background) {
        const held = this.heldCandidates(
          id,
          generation.profile,
          background.now,
        );
        const ready = held.find(
          (row) => !row.operation || !background.pending(String(row.operation)),
        );
        if (ready) {
          inputs = [String(ready.input)];
          previous = String(ready.previous);
        }
      }
      if (!inputs.length) return null;
      const profile = parseProfile(
        this.sql.exec(
          "SELECT value FROM semantic_profiles WHERE id=?",
          generation.profile,
        )[0].value as Uint8Array,
      );
      const bytes = inputs.length * profile.dimension * 4;
      if (!this.capacity(0, inputs.length, bytes)) {
        this.sql.exec(
          "UPDATE semantic_generations SET state='paused',error='semantic_capacity' WHERE id=?",
          id,
        );
        return null;
      }
      const batch = crypto.randomUUID();
      this.sql.exec(
        "INSERT INTO semantic_batches(id,generation,state,previous,inputs) VALUES(?,?,'prepared',?,?)",
        batch,
        id,
        previous,
        JSON.stringify(inputs),
      );
      this.sql.exec(
        "INSERT INTO semantic_capacity_reservations VALUES(?,?,?)",
        batch,
        inputs.length,
        bytes,
      );
      if (previous === null)
        this.sql.exec(
          "UPDATE semantic_generations SET claim_cursor=? WHERE id=?",
          inputs.at(-1)!,
          id,
        );
      else if (!retryRemainder)
        this.sql.exec(
          "UPDATE semantic_batches SET retry=0 WHERE id=?",
          previous,
        );
      for (const input of inputs)
        this.sql.exec(
          "INSERT INTO semantic_batch_inputs VALUES(?,?,?) ON CONFLICT(generation,input) DO UPDATE SET batch=excluded.batch",
          id,
          input,
          batch,
        );
      if (background && previous) {
        for (const input of inputs)
          this.sql.exec(
            "UPDATE semantic_background_inputs SET previous=? WHERE profile=? AND input=?",
            batch,
            generation.profile,
            input,
          );
      }
      return this.batch(batch);
    });
  }
  async inputs(id: string): Promise<Uint8Array[]> {
    const batch = this.batch(id);
    const generation = this.active(batch.generation);
    return batch.inputs.map(
      (input) =>
        this.sql.exec(
          "SELECT bytes FROM semantic_inputs WHERE profile=? AND input=?",
          generation.profile,
          input,
        )[0].bytes as Uint8Array,
    );
  }
  async sent(id: string, operation: string, route?: EmbeddingRoute) {
    const selected = await this.requestRoute(
      this.active(this.batch(id).generation).profile,
      route,
    );
    this.sql.transaction(() => {
      const batch = this.batch(id);
      this.compatible(this.active(batch.generation).profile);
      if (
        batch.state !== "prepared" ||
        !operation.startsWith("embedding:index:")
      )
        fail("semantic_batch", "The batch cannot enter the sent state.");
      this.sql.exec(
        "UPDATE semantic_batches SET state='sent',operation=?,route=? WHERE id=?",
        operation,
        selected,
        id,
      );
    });
  }
  async complete(
    id: string,
    operation: string,
    vectors: Float32Array[],
    usage: EmbeddingUsage,
  ) {
    const batch = this.batch(id);
    const generation = this.active(batch.generation);
    const profile = await this.profile(generation.id);
    if (
      batch.state !== "sent" ||
      batch.operation !== operation ||
      vectors.length !== batch.inputs.length
    )
      fail(
        "semantic_batch",
        "The vector result differs from the dispatched batch.",
      );
    const encoded = vectors.map((vector) =>
      vectorBytes(vector, profile.dimension),
    );
    this.sql.transaction(() => {
      this.sql.exec(
        "DELETE FROM semantic_capacity_reservations WHERE batch=?",
        id,
      );
      // Validate every result before the first write. A conflict rolls back the whole batch.
      for (let i = 0; i < encoded.length; i++) {
        vectorFromBytes(encoded[i], profile.dimension);
        const old = this.sql.exec(
          "SELECT bytes FROM semantic_vectors WHERE profile=? AND input=?",
          generation.profile,
          batch.inputs[i],
        )[0];
        if (old) {
          const bytes = old.bytes as Uint8Array;
          if (
            bytes.length !== encoded[i].length ||
            bytes.some((n, j) => n !== encoded[i][j])
          )
            fail(
              "semantic_vector_conflict",
              "The profile and input already have a different vector.",
            );
        } else {
          this.allocation(0, 1, encoded[i].length);
          this.sql.exec(
            "INSERT INTO semantic_vectors VALUES(?,?,?,?)",
            generation.profile,
            batch.inputs[i],
            encoded[i],
            operation,
          );
        }
      }
      this.sql.exec(
        "UPDATE semantic_batches SET state='completed',usage=?,error=NULL WHERE id=?",
        JSON.stringify(usage),
        id,
      );
      for (const input of batch.inputs)
        this.sql.exec(
          "DELETE FROM semantic_background_inputs WHERE profile=? AND input=?",
          generation.profile,
          input,
        );
      // Reset recovery in the vector transaction so that a crash cannot restore the old failure streak.
      this.sql.exec(
        "DELETE FROM semantic_background_recovery WHERE generation=?",
        generation.id,
      );
    });
  }
  async fail(id: string, error: string, usage?: EmbeddingUsage) {
    this.sql.transaction(() => {
      const batch = this.batch(id);
      if (!["prepared", "sent"].includes(batch.state)) return;
      this.sql.exec(
        "DELETE FROM semantic_capacity_reservations WHERE batch=?",
        id,
      );
      this.sql.exec(
        "UPDATE semantic_batches SET state=?,error=?,usage=? WHERE id=?",
        batch.state === "sent" ? "ambiguous" : "failed",
        error,
        usage === undefined ? null : JSON.stringify(usage),
        id,
      );
    });
  }
  async hasProviderPressure(id: string): Promise<boolean> {
    const generation = this.generationRow(id);
    return Boolean(
      this.sql.exec(
        `SELECT 1 FROM semantic_batches b
      JOIN semantic_batch_inputs i ON i.batch=b.id AND i.generation=b.generation
      LEFT JOIN semantic_vectors v ON v.profile=? AND v.input=i.input
      WHERE b.generation=? AND v.input IS NULL
      AND (b.state='ambiguous' OR (b.retry=1 AND b.error='embedding_rate_limited'))
      LIMIT 1`,
        generation.profile,
        id,
      ).length,
    );
  }
  async batches(id: string, after: string | null = null, limit = 64) {
    this.generationRow(id);
    boundedPage(limit);
    return this.sql
      .exec(
        "SELECT id FROM semantic_batches WHERE generation=? AND id>? ORDER BY id LIMIT ?",
        id,
        after ?? "",
        limit,
      )
      .map((row) => this.batch(String(row.id)));
  }
  async retry(id: string) {
    this.sql.transaction(() => {
      const batch = this.batch(id);
      const generation = this.active(batch.generation);
      if (
        generation.state !== "paused" ||
        !["failed", "ambiguous"].includes(batch.state)
      )
        fail(
          "semantic_retry",
          "Pause the generation and select a failed or ambiguous batch for retry.",
        );
      if (!batch.inputs.length)
        fail("semantic_retry", "This batch has no remaining inputs to retry.");
      // A later explicit attempt owns these inputs. Never replay an older attempt again.
      if (
        batch.inputs.some(
          (input) =>
            this.sql.exec(
              "SELECT batch FROM semantic_batch_inputs WHERE generation=? AND input=?",
              generation.id,
              input,
            )[0]?.batch !== id,
        )
      )
        fail("semantic_retry", "A later attempt already owns these inputs.");
      this.sql.exec("UPDATE semantic_batches SET retry=1 WHERE id=?", id);
    });
  }
  async finish(id: string) {
    this.sql.transaction(() => {
      const generation = this.active(id);
      const inFlight = Number(
        this.sql.exec(
          "SELECT COUNT(*) AS n FROM semantic_batches WHERE generation=? AND state IN ('prepared','sent')",
          id,
        )[0].n,
      );
      if (generation.state !== "running" || inFlight) return;
      const missing = Number(
        this.sql.exec(
          `SELECT COUNT(*) AS n FROM semantic_associations a LEFT JOIN semantic_vectors v ON v.profile=? AND v.input=a.input
          WHERE a.generation=? AND a.error IS NULL AND v.input IS NULL
          AND NOT (EXISTS(SELECT 1 FROM semantic_background_owned WHERE generation=a.generation)
            AND EXISTS(SELECT 1 FROM semantic_background_inputs h WHERE h.profile=? AND h.input=a.input))`,
          generation.profile,
          id,
          generation.profile,
        )[0].n,
      );
      this.sql.exec(
        "UPDATE semantic_generations SET state=?,error=? WHERE id=?",
        missing ? "paused" : "completed",
        missing ? "index_incomplete" : null,
        id,
      );
    });
  }
  async current(profile: string, view: string) {
    return (
      (this.sql.exec(
        "SELECT generation FROM semantic_current WHERE profile=? AND view=?",
        profile,
        view,
      )[0]?.generation as string) ?? null
    );
  }
  async publish(id: string, expected: string | null) {
    return this.sql.transaction(() => {
      const generation = this.active(id);
      this.compatible(generation.profile);
      if (!generation.source_done)
        fail("semantic_preparing", "The generation source is incomplete.");
      const old = this.sql.exec(
        "SELECT generation,rollback FROM semantic_current WHERE profile=? AND view=?",
        generation.profile,
        generation.view,
      )[0];
      if ((old?.generation ?? null) !== expected) return false;
      if (old?.generation === id) return true;
      const background =
        this.sql.exec(
          "SELECT 1 FROM semantic_background_owned WHERE generation=?",
          id,
        ).length > 0;
      if (
        background &&
        this.sql.exec(
          "SELECT generation FROM semantic_background WHERE profile=? AND view=?",
          generation.profile,
          generation.view,
        )[0]?.generation !== id
      )
        return false;
      if (!background) {
        // A new operator publication supersedes unfinished background work for this view.
        this.sql.exec(
          "DELETE FROM semantic_background WHERE profile=? AND view=?",
          generation.profile,
          generation.view,
        );
        this.sql.exec(
          "DELETE FROM semantic_background_waits WHERE profile=? AND view=?",
          generation.profile,
          generation.view,
        );
      }
      this.sql.exec(
        "INSERT INTO semantic_current VALUES(?,?,?,?) ON CONFLICT(profile,view) DO UPDATE SET generation=excluded.generation,rollback=excluded.rollback",
        generation.profile,
        generation.view,
        id,
        (old?.generation as string) ?? null,
      );
      return true;
    });
  }
  async rollback(profile: string, view: string, expected: string) {
    return this.sql.transaction(() => {
      const row = this.sql.exec(
        "SELECT * FROM semantic_current WHERE profile=? AND view=?",
        profile,
        view,
      )[0];
      if (row?.generation !== expected || !row.rollback)
        return fail(
          "semantic_publication",
          "The publication changed or no rollback generation remains.",
        );
      this.active(String(row.rollback));
      this.sql.exec(
        "UPDATE semantic_current SET generation=?,rollback=? WHERE profile=? AND view=?",
        String(row.rollback),
        expected,
        profile,
        view,
      );
      return String(row.rollback);
    });
  }
  /** Remove only this exact current pointer. A separate retirement removes derived bytes. */
  async unpublish(profile: string, view: string, expected: string) {
    return this.sql.transaction(() => {
      const row = this.sql.exec(
        "SELECT generation FROM semantic_current WHERE profile=? AND view=?",
        profile,
        view,
      )[0];
      if (row?.generation !== expected) return false;
      this.sql.exec(
        "DELETE FROM semantic_current WHERE profile=? AND view=? AND generation=?",
        profile,
        view,
        expected,
      );
      return true;
    });
  }
  retire(id: string): Promise<void> {
    const old = this.retirements.get(id);
    if (old) return old;
    const work = this.retirePages(id).finally(() =>
      this.retirements.delete(id),
    );
    this.retirements.set(id, work);
    return work;
  }
  private async retirePages(id: string) {
    if (this.readers.has(id))
      fail(
        "semantic_retirement",
        "An active search still uses this generation.",
      );
    const profile = this.sql.transaction(() => {
      const generation = this.generationRow(id);
      if (
        this.sql.exec(
          "SELECT 1 FROM semantic_retirements WHERE generation=?",
          id,
        ).length
      )
        return generation.profile;
      this.active(id);
      if (
        generation.state === "running" ||
        this.sql.exec(
          "SELECT 1 FROM semantic_current WHERE generation=? OR rollback=?",
          id,
          id,
        ).length ||
        this.sql.exec(
          "SELECT 1 FROM semantic_batches WHERE generation=? AND state IN ('prepared','sent')",
          id,
        ).length
      )
        fail(
          "semantic_retirement",
          "Pause the job and remove its current or rollback reference before retirement.",
        );
      if (this.generationOperationPending(generation))
        fail(
          "semantic_retirement",
          "An active provider transport still uses this generation.",
        );
      // Release only this idle job. A later host cannot recover it after the tombstone.
      this.sql.exec("DELETE FROM semantic_background WHERE generation=?", id);
      // This durable tombstone rejects readers and publication before the first yield.
      this.sql.exec(
        "UPDATE semantic_generations SET state='retired' WHERE id=?",
        id,
      );
      this.sql.exec("INSERT INTO semantic_retirements VALUES(?)", id);
      return generation.profile;
    });
    for (;;) {
      const more = this.sql.transaction(() => {
        const rows = this.sql.exec(
          "SELECT event,input FROM semantic_associations WHERE generation=? ORDER BY event LIMIT 128",
          id,
        );
        if (!rows.length) return false;
        for (const row of rows)
          this.sql.exec(
            "DELETE FROM semantic_associations WHERE generation=? AND event=?",
            id,
            String(row.event),
          );
        this.release(rows, profile);
        return true;
      });
      if (!more) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    for (;;) {
      const more = this.sql.transaction(() => {
        const rows = this.sql.exec(
          "SELECT input FROM semantic_batch_inputs WHERE generation=? ORDER BY input LIMIT 128",
          id,
        );
        for (const row of rows)
          this.sql.exec(
            "DELETE FROM semantic_batch_inputs WHERE generation=? AND input=?",
            id,
            String(row.input),
          );
        return rows.length > 0;
      });
      if (!more) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    this.sql.exec("DELETE FROM semantic_retirements WHERE generation=?", id);
  }
}
