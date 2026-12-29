import { rafsiClaimKey } from "./fidelity.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  canonicalize,
  contentHash,
  isHttpsOrigin,
  prepareAdmission,
  utf8,
} from "../../core/src/index.ts";
import {
  canonical,
  type Carrier,
  type Journal,
  type Lexical,
} from "./index.ts";

export const LEDGER_FORMAT = "jbovlacku-import-ledger-v1";
const parse = <T>(text: string): T => JSON.parse(canonicalize(utf8(text))) as T;
const digest = (value: unknown) => contentHash(utf8(canonical(value)));

export function openExistingLedger(output: string): DatabaseSync | undefined {
  const refuse = () =>
    new Error(
      "The import journal uses an unsupported format, so start with a new output directory.",
    );
  for (const name of ["journal.json", "journal.json.next", "journal.json.migrated"])
    if (existsSync(join(output, name))) throw refuse();
  const path = join(output, "journal.sqlite");
  if (!existsSync(path)) return undefined;

  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map((row) => row.name),
    );
    // An interruption can leave a file before the schema transaction commits.
    if (
      tables.size === 0 ||
      (tables.size === 1 && tables.has("state") &&
        !db.prepare("SELECT 1 FROM state LIMIT 1").get())
    ) {
      db.close();
      return undefined;
    }
    const required = [
      "state", "batches", "observations", "observation_details", "rafsi_claims",
      "versions", "entries", "views", "unresolved",
    ];
    if (
      required.some((table) => !tables.has(table)) ||
      tables.has("batches_v1") ||
      db.prepare("SELECT value FROM state WHERE key='format'").get()?.value !==
        LEDGER_FORMAT ||
      !isHttpsOrigin(
        String(db.prepare("SELECT value FROM state WHERE key='source'").get()?.value),
      ) ||
      !db.prepare("PRAGMA table_info(batches)").all().some((column) => column.name === "run") ||
      db.prepare(`
        SELECT 1 FROM versions
        WHERE json_type(lexical,'$.language.known') IS NOT NULL
          AND json_type(lexical,'$.language.known.source_id') IS NULL
        UNION ALL
        SELECT 1 FROM entries
        WHERE json_type(baseline,'$.language.known') IS NOT NULL
          AND json_type(baseline,'$.language.known.source_id') IS NULL
        LIMIT 1
      `).get()
    )
      throw refuse();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Both extraction paths retain the same envelopes and signed frontier. */
function initializeRuns(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS batches(run INTEGER PRIMARY KEY AUTOINCREMENT,snapshot TEXT,manifest TEXT,report TEXT,view TEXT,selection TEXT); CREATE INDEX IF NOT EXISTS batch_snapshots ON batches(snapshot,run); CREATE TABLE IF NOT EXISTS observations(run INTEGER,record INTEGER,snapshot TEXT,digest TEXT,event TEXT,disposition TEXT,PRIMARY KEY(run,record)); CREATE TABLE IF NOT EXISTS observation_details(run INTEGER,record INTEGER,details TEXT,PRIMARY KEY(run,record)); CREATE INDEX IF NOT EXISTS observations_record ON observations(record,run);",
  );
}

export function openLedger(
  path: string,
  source: string,
  importer: string,
): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=-8192; CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY,value TEXT NOT NULL)",
    );
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const [key, value] of [
        ["format", LEDGER_FORMAT],
        ["source", source],
        ["importer", importer],
      ]) {
        db.prepare("INSERT OR IGNORE INTO state VALUES(?,?)").run(key, value);
        if (
          db.prepare("SELECT value FROM state WHERE key=?").get(key)?.value !==
          value
        )
          throw new Error(
            "The ledger belongs to another format, source, or importer.",
          );
      }
      db.exec(
        "CREATE TABLE IF NOT EXISTS versions(record INTEGER,digest TEXT,lexical TEXT,carrier TEXT,event TEXT PRIMARY KEY); CREATE INDEX IF NOT EXISTS versions_record ON versions(record,digest); CREATE TABLE IF NOT EXISTS entries(record INTEGER PRIMARY KEY,selected TEXT,baseline TEXT); CREATE TABLE IF NOT EXISTS views(event TEXT PRIMARY KEY,body TEXT,carrier TEXT); CREATE TABLE IF NOT EXISTS unresolved(snapshot TEXT,record INTEGER,locator TEXT,reason TEXT);",
      );
      db.exec(
        "CREATE TABLE IF NOT EXISTS rafsi_claims(event TEXT PRIMARY KEY,claim_key TEXT UNIQUE NOT NULL,carrier TEXT NOT NULL)",
      );
      initializeRuns(db);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function validateLedger(
  db: DatabaseSync,
  source: string,
  importer: string,
): void {
  for (const [key, value] of [
    ["format", LEDGER_FORMAT],
    ["source", source],
    ["importer", importer],
  ])
    if (
      db.prepare("SELECT value FROM state WHERE key=?").get(key)?.value !==
      value
    )
      throw new Error(
        "The ledger belongs to another format, source, or importer.",
      );
  const ids = new Set<string>(),
    previous: string[] = [];
  for (const item of db
    .prepare(
      "SELECT record,digest,lexical,carrier,event,NULL AS view_body,NULL AS claim_key FROM versions UNION ALL SELECT NULL,NULL,NULL,carrier,event,body,NULL FROM views UNION ALL SELECT NULL,NULL,NULL,carrier,event,NULL,claim_key FROM rafsi_claims",
    )
    .iterate()) {
    const text = item.carrier as string,
      carrier = parse<Carrier>(text);
    const admission = prepareAdmission(utf8(text));
    if (
      !admission.action_valid ||
      admission.body_status !== "present" ||
      carrier.envelope.header.issuer !== importer ||
      carrier.envelope.id !== item.event ||
      canonical(carrier) !== text
    )
      throw new Error("The ledger contains an invalid signed carrier.");
    ids.add(carrier.envelope.id);
    previous.push(...carrier.envelope.header.previous);
    if (item.record !== null) {
      if (
        digest(parse(item.lexical as string)) !== item.digest ||
        carrier.body.legacy?.source !== source ||
        carrier.body.legacy?.record?.id !== item.record ||
        carrier.envelope.header.action.kind !== "definition.publish"
      )
        throw new Error(
          "The ledger source record or lexical digest is inconsistent.",
        );
    } else if (item.claim_key !== null) {
      if (
        carrier.envelope.header.action.kind !== "rafsi.publish" ||
        carrier.envelope.header.action.origin !== "import" ||
        carrier.body.legacy?.source !== source ||
        rafsiClaimKey(carrier.body) !== item.claim_key
      )
        throw new Error("The ledger contains an invalid imported rafsi claim.");
    } else if (
      carrier.envelope.header.action.kind !== "view.publish" ||
      item.view_body !== canonical(carrier.body)
    )
      throw new Error("The ledger contains an invalid view record.");
  }
  if (previous.some((id) => !ids.has(id)))
    throw new Error("The ledger lacks a retained predecessor envelope.");
  const head = db
    .prepare("SELECT value FROM state WHERE key='head'")
    .get()?.value;
  const predecessors = new Set(previous),
    maxima = [...ids].filter((id) => !predecessors.has(id));
  if (
    maxima.length !== (ids.size ? 1 : 0) ||
    (maxima.length && maxima[0] !== head)
  )
    throw new Error(
      "The ledger head does not name its complete signed frontier.",
    );
  if (
    db
      .prepare(
        "SELECT entries.record FROM entries LEFT JOIN versions ON entries.selected=versions.event WHERE versions.event IS NULL OR entries.record<>versions.record LIMIT 1",
      )
      .get()
  )
    throw new Error("The ledger selection lacks its original source envelope.");
}

export function journalFromLedger(
  db: DatabaseSync,
  source: string,
  importer: string,
): Journal {
  validateLedger(db, source, importer);
  const journal: Journal = {
    format: "jbovlacku-import-journal-v1",
    source,
    importer,
    head:
      (db.prepare("SELECT value FROM state WHERE key='head'").get()
        ?.value as string) ?? null,
    entries: {},
    views: [],
  };
  for (const row of db
    .prepare("SELECT * FROM entries ORDER BY record")
    .iterate()) {
    const versions = db
      .prepare("SELECT * FROM versions WHERE record=? ORDER BY rowid")
      .all(row.record)
      .map((version) => ({
        lexical: parse<Lexical>(version.lexical as string),
        digest: version.digest as string,
        carrier: parse<Carrier>(version.carrier as string),
      }));
    journal.entries[String(row.record)] = {
      selected: row.selected as string,
      baseline: parse<Lexical>(row.baseline as string),
      versions,
      observations: db
        .prepare(
          "SELECT observations.*,observation_details.details FROM observations LEFT JOIN observation_details USING(run,record) WHERE record=? ORDER BY run",
        )
        .all(row.record)
        .map((observation) => parse(observation.details as string)),
    };
  }
  journal.views = db
    .prepare("SELECT carrier FROM views ORDER BY rowid")
    .all()
    .map((row) => parse<Carrier>(row.carrier as string));
  const claims = db
    .prepare("SELECT carrier FROM rafsi_claims ORDER BY rowid")
    .all()
    .map((row) => parse<Carrier>(row.carrier as string));
  if (claims.length) journal.rafsi_claims = claims;
  return journal;
}
