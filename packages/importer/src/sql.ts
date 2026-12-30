import { lockDataDirectory } from "./load-lock.ts";
import { DETAIL_EXTRACTION, parseDetailManifest, sourceSummary, stageDetails, type DetailRow } from "./detail.ts";
import { LENSISKU_LICENSE, LENSISKU_NOTICE, LENSISKU_ORIGIN } from "../../core/src/lensisku-rights.ts";
import {
  ambiguousReturn,
  checkDefinition,
  coverage,
  decidePublication,
  revisionParents,
  type Comparison,
  type Lexical,
} from "./decision.ts";
import { convertPlaces } from "./places.ts";
import {
  displayUsername,
  invalidSourceRafsi,
  importedRafsiClaims,
  emptyFidelity,
  countFidelity,
} from "./fidelity.ts";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  composeSpelling,
  contentHash,
  createEvent,
  identityFromSeed,
  isHttpsAddress,
  prepareAdmission,
  prepareSelection,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { canonical, type Carrier, type Roots } from "./index.ts";
import { immutableFile, parseProtocolJson, syncDirectory } from "./storage.ts";
import { encodeOriginal, parseSourceJson } from "./source-json.ts";
import { hashFile, readCopyRows, type CopyRow } from "./sql-copy.ts";
import {
  openExistingLedger,
  openLedger as openJournal,
  validateLedger as validateJournal,
} from "./ledger.ts";
import {
  compareImportSize,
  estimateImportArtifacts,
  type ImportSizeEstimate,
} from "./import-estimate.ts";

export const SQL_EXTRACTION = "lensisku-sql-fidelity-v3";
export const SQL_SOURCE = LENSISKU_ORIGIN;
export const SQL_ACCOUNT_ORIGIN = LENSISKU_ORIGIN;
export interface SqlManifest {
  source: string;
  url: string;
  account_origin: string;
  retrieved_at: string;
  sha256: string;
  bytes: number;
  extraction: typeof SQL_EXTRACTION;
  recipe: "lensisku-sql-copy-v1";
  expected_rows: Record<string, number>;
  notes: string[];
}
type SqlRunManifest = SqlManifest & RightsChoice;
type RightsChoice = {
  lensisku_public_domain: boolean;
  notice_sha256: string;
};
const reusedRights = "Reused definitions keep their original rights. Changing the notice option does not create a revision.";
interface Unresolved {
  record: number | null;
  locator: string;
  reason: string;
}
export interface SqlReport {
  fidelity: ReturnType<typeof emptyFidelity>;
  source_rows: number;
  added: number;
  revised: number;
  reused: number;
  reverted: number;
  rights_preserved: number;
  enriched: number;
  duplicates: number;
  conflicts: number[];
  incomplete: boolean;
  unresolved: Unresolved[];
  unresolved_by_reason: Record<string, number>;
  omitted: number[];
  notices: string[];
  table_rows: Record<string, number>;
  logical_table_rows: Record<string, number>;
  declared_rows: Record<string, number>;
  languages: Record<string, number>;
}
export interface SqlImportOptions {
  sourcePath: string;
  manifestPath: string;
  output: string;
  seed: Uint8Array;
  roots: Roots;
  lensiskuPublicDomain?: boolean;
  /** Reparse an existing ledger without signing any publication or view. */
  checkExisting?: boolean;
  /** Optional estimate budget in bytes. Absent means no budget refusal. */
  budgetBytes?: number;
  /** This test hook runs after durable state changes. */
  checkpoint?: (
    stage: "source-durable" | "journal-durable" | "carriers-written",
  ) => Promise<void>;
  estimate?: (value: ImportSizeEstimate) => void;
  measurement?: (value: ReturnType<typeof compareImportSize>) => void;
}
const TABLES = new Set([
  "languages",
  "valsitypes",
  "valsi",
  "definitions",
  "definition_versions",
  "natlangwords",
  "keywordmapping",
  "natlangwordbestplaces",
  "etymology",
  "example",
]);
type Row = Record<string, any>;
export class SourceRowError extends Error {}
class OutsideLexicalScope extends SourceRowError {}
export const excludedType = (kind: unknown) => kind === "wiki" || kind === "phrase" || kind === "nalvla";
const omittedColumn = (key: string) =>
  key === "embedding" ||
  key === "metadata" ||
  key === "canonical_word" ||
  (key.startsWith("cached_") && key !== "cached_username");
function retainedRow(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => !omittedColumn(key)),
  );
}
const numeric = new Set([
  "langid",
  "valsiid",
  "typeid",
  "userid",
  "time",
  "source_langid",
  "cached_source_langid",
  "cached_typeid",
  "definitionnum",
  "definitionid",
  "version_id",
  "definition_id",
  "user_id",
  "mw_revid",
  "wordid",
  "meaningnum",
  "natlangwordid",
  "place",
  "score",
  "etymologyid",
  "exampleid",
  "examplenum",
]);
const bools = new Set(["owner_only"]);
const jsonFields = new Set(["metadata", "gloss_keywords", "place_keywords"]);
const known = (value: unknown) => ({ known: value });
const digest = (value: unknown) => contentHash(utf8(canonical(value)));
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
export const text = (value: unknown): string | null => {
  if (value === null) return null;
  if (typeof value !== "string")
    throw new SourceRowError(
      "A source text field must contain a string or null.",
    );
  return value;
};
export const integer = (value: any, positive = true): number => {
  const token = value?.$source_number;
  if (typeof token !== "string" || !/^-?(0|[1-9][0-9]*)$/.test(token))
    throw new SourceRowError(
      "A source integer field lacks an exact integer token.",
    );
  const result = Number(token);
  if (!Number.isSafeInteger(result) || (positive && result <= 0))
    throw new SourceRowError(
      "A source integer is outside the supported range.",
    );
  return result;
};
const literal = (value: string | null) =>
  value === null || value === "" ? [] : [[value]];
const sorted = <T>(items: T[]) =>
  items.sort((a, b) =>
    Buffer.compare(Buffer.from(canonical(a)), Buffer.from(canonical(b))),
  );
export const tokens = (value: unknown) =>
  [
    ...new Set((text(value) ?? "").split(/[\t\n\r\f\v ]+/).filter(Boolean)),
  ].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

function validateManifest(value: unknown): SqlManifest {
  const keys = [
    "source",
    "url",
    "account_origin",
    "retrieved_at",
    "sha256",
    "bytes",
    "extraction",
    "recipe",
    "expected_rows",
    "notes",
  ];
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("The SQL manifest must be an object.");
  const manifest = value as Row;
  if (
    keys.some((key) => !Object.hasOwn(manifest, key)) ||
    Object.keys(manifest).some((key) => !keys.includes(key))
  )
    throw new Error("The SQL manifest has missing or unknown fields.");
  if (
    [
      "source",
      "url",
      "account_origin",
      "retrieved_at",
      "sha256",
      "extraction",
      "recipe",
    ].some((key) => typeof manifest[key] !== "string")
  )
    throw new Error("The SQL manifest text fields must contain strings.");
  // A file address stays archive metadata. An HTTPS address is signed as written.
  if (
    !isHttpsAddress(manifest.url) &&
    !(/^file:/i.test(manifest.url) && URL.canParse(manifest.url))
  )
    throw new Error(
      "The SQL manifest URL must identify an HTTPS or local file source.",
    );
  if (
    !Array.isArray(manifest.notes) ||
    manifest.notes.some((note: unknown) => typeof note !== "string")
  )
    throw new Error("The SQL manifest notes must be an array of strings.");
  if (
    manifest.expected_rows === null ||
    typeof manifest.expected_rows !== "object" ||
    Array.isArray(manifest.expected_rows) ||
    Object.entries(manifest.expected_rows).some(
      ([key, count]) =>
        !/^[a-z_]+$/.test(key) ||
        !Number.isSafeInteger(count) ||
        (count as number) < 0,
    )
  )
    throw new Error(
      "The SQL manifest expected_rows must contain table names and nonnegative safe integers.",
    );
  if (
    !/^sha256:[0-9a-f]{64}$/.test(manifest.sha256) ||
    !Number.isSafeInteger(manifest.bytes) ||
    manifest.bytes <= 0 ||
    !Number.isFinite(Date.parse(manifest.retrieved_at))
  )
    throw new Error(
      "The SQL manifest digest, size, or retrieval date is invalid.",
    );
  if (
    manifest.source !== SQL_SOURCE ||
    manifest.account_origin !== SQL_ACCOUNT_ORIGIN ||
    manifest.extraction !== SQL_EXTRACTION ||
    manifest.recipe !== "lensisku-sql-copy-v1"
  )
    throw new Error(
      "The SQL manifest extraction recipe or source identity is unsupported.",
    );
  return manifest as SqlManifest;
}

/** Read the pinned archive manifest without treating TOML as executable input. */
export function parseSqlManifest(
  bytes: Uint8Array,
  sourcePath: string,
): SqlManifest {
  const input = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (input.trimStart().startsWith("{"))
    return validateManifest(parseProtocolJson<unknown>(bytes));
  const required = (pattern: RegExp) => {
    const match = pattern.exec(input);
    if (!match)
      throw new Error("The SQL archive manifest lacks a required field.");
    return match[1];
  };
  const counts: Record<string, number> = {};
  const section = required(/\[coverage\.counts\]([^]*?)(?=\n\[|$)/);
  for (const line of section.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const match = /^"([a-z_]+)"\s*=\s*(\d+)\s*$/.exec(line);
    if (!match)
      throw new Error(
        "The SQL archive manifest contains an unsupported count.",
      );
    counts[match[1]] = Number(match[2]);
  }
  return validateManifest({
    source: SQL_SOURCE,
    url: `file://${resolve(sourcePath)}`,
    account_origin: SQL_ACCOUNT_ORIGIN,
    retrieved_at: required(/^fetched_at\s*=\s*(\S+)\s*$/m),
    sha256: `sha256:${required(/^sha256\s*=\s*"([0-9a-f]{64})"\s*$/m)}`,
    bytes: Number(required(/^bytes\s*=\s*(\d+)\s*$/m)),
    extraction: SQL_EXTRACTION,
    recipe: "lensisku-sql-copy-v1",
    expected_rows: counts,
    notes: [required(/^notes\s*=\s*"(.*)"\s*$/m)],
  });
}

function originalRow(row: CopyRow): Row {
  const result: Row = Object.create(null);
  for (let i = 0; i < row.columns.length; i++) {
    const key = row.columns[i];
    const value = row.values[i];
    if (
      omittedColumn(key) &&
      !(row.table === "definitions" && key === "cached_username")
    )
      continue;
    if (value === null) result[key] = null;
    else if (numeric.has(key)) {
      if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(value))
        throw new SourceRowError(
          `The numeric SQL column ${key} contains an invalid number token.`,
        );
      result[key] = { $source_number: value };
    } else if (bools.has(key)) {
      if (value !== "t" && value !== "f")
        throw new SourceRowError(`The SQL boolean ${key} is invalid.`);
      result[key] = value === "t";
    } else if (jsonFields.has(key)) {
      try {
        result[key] = encodeOriginal(parseSourceJson(value));
      } catch (error) {
        throw new SourceRowError(
          `Invalid SQL JSON column ${key}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else result[key] = value;
  }
  return result;
}

function report(): SqlReport {
  return {
    fidelity: emptyFidelity(),
    source_rows: 0,
    added: 0,
    revised: 0,
    reused: 0,
    reverted: 0,
    rights_preserved: 0,
    enriched: 0,
    duplicates: 0,
    conflicts: [],
    incomplete: false,
    unresolved: [],
    unresolved_by_reason: {},
    omitted: [],
    notices: [],
    table_rows: {},
    logical_table_rows: {},
    declared_rows: {},
    languages: {},
  };
}
export function unresolved(
  report: SqlReport,
  record: number | null,
  locator: string,
  reason: string,
) {
  report.incomplete = true;
  report.unresolved.push({ record, locator, reason });
  report.unresolved_by_reason[reason] =
    (report.unresolved_by_reason[reason] ?? 0) + 1;
}

function reportOpenDefinitions(db: DatabaseSync, result: SqlReport, seen: Set<number>, outside: Set<number>) {
  const selected = new Set(db.prepare("SELECT record FROM entries").all().map(({ record }) => record as number));
  result.unresolved = result.unresolved.filter(({ record, reason }) => {
    if (record === null || !outside.has(record) || selected.has(record)) return true;
    if (--result.unresolved_by_reason[reason] === 0) delete result.unresolved_by_reason[reason];
    return false;
  });
  const reported = new Set(result.unresolved.map(({ record }) => record));
  const pending = db.prepare("SELECT record FROM pending_details").all();
  const forget = db.prepare("DELETE FROM pending_details WHERE record=?");
  for (const record of outside) forget.run(record);
  const tracked = new Set([...selected, ...pending.map(({ record }) => record as number)]);
  for (const record of [...tracked].sort((a, b) => a - b)) {
    const locator = `definition/${record}`;
    if (outside.has(record)) {
      if (selected.has(record)) unresolved(result, record, locator, "The definition is outside the lexical import.");
    } else if (!seen.has(record)) {
      result.omitted.push(record);
      if (!reported.has(record)) unresolved(result, record, locator, "The definition is absent from this capture.");
    }
  }
  if (result.omitted.length)
    result.notices.push("Absent source rows remain selected. Absence does not prove source deletion.");
  const remember = db.prepare("INSERT OR IGNORE INTO pending_details VALUES(?)");
  for (const { record } of result.unresolved)
    if (record !== null && !outside.has(record)) remember.run(record);
}

function initializeStage(db: DatabaseSync) {
  db.exec(
    "PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA cache_size=-16384; PRAGMA temp_store=FILE; CREATE TABLE rows (table_name TEXT, source_id INTEGER, owner INTEGER, language INTEGER, position INTEGER, data TEXT); CREATE INDEX by_id ON rows(table_name,source_id); CREATE INDEX by_owner ON rows(table_name,owner,language); CREATE TABLE issues(table_name TEXT,source_key INTEGER,locator TEXT,reason TEXT); CREATE INDEX issue_keys ON issues(table_name,source_key); CREATE TABLE incomplete_tables(table_name TEXT PRIMARY KEY,reason TEXT); CREATE TABLE seen_definitions(record INTEGER PRIMARY KEY);",
  );
}
const stageId = (table: string, row: Row) => {
  const key = (
    {
      languages: "langid",
      valsitypes: "typeid",
      valsi: "valsiid",
      definitions: "definitionid",
      definition_versions: "version_id",
      natlangwords: "wordid",
      keywordmapping: "natlangwordid",
      natlangwordbestplaces: "wordid",
      etymology: "etymologyid",
      example: "exampleid",
    } as Record<string, string>
  )[table];
  return integer(row[key], false);
};
function ownerId(table: string, row: Row): number {
  const key = (
    {
      definitions: "valsiid",
      definition_versions: "definition_id",
      keywordmapping: "definitionid",
      natlangwordbestplaces: "definitionid",
      etymology: "valsiid",
      example: "definitionid",
    } as Record<string, string>
  )[table];
  return key ? integer(row[key], false) : 0;
}
function recoveredId(copy: CopyRow, key: string): number | null {
  const index = copy.columns.indexOf(key);
  // A numeric value in a continuation fragment does not establish row identity.
  for (let position = 0; position < index; position++) {
    if (!numeric.has(copy.columns[position])) continue;
    const prefix = copy.values[position];
    if (
      typeof prefix !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(prefix) ||
      !Number.isSafeInteger(Number(prefix))
    )
      return null;
  }
  const value = index < 0 ? undefined : copy.values[index];
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value))
    return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}
const issueKey = (table: string) =>
  (
    ({
      languages: "langid",
      valsitypes: "typeid",
      valsi: "valsiid",
      definitions: "definitionid",
      definition_versions: "definition_id",
      natlangwords: "wordid",
      keywordmapping: "definitionid",
      natlangwordbestplaces: "definitionid",
      etymology: "valsiid",
      example: "definitionid",
    }) as Record<string, string>
  )[table];
function assertComplete(stage: DatabaseSync, table: string, key: number) {
  const coverage = stage
    .prepare("SELECT reason FROM incomplete_tables WHERE table_name=?")
    .get(table);
  if (coverage) throw new SourceRowError(coverage.reason as string);
  const lookup = [
    "definitions",
    "languages",
    "valsitypes",
    "valsi",
    "natlangwords",
  ].includes(table);
  const issue = stage
    .prepare(
      `SELECT locator FROM issues WHERE table_name=? AND (source_key=?${lookup ? "" : " OR source_key IS NULL"}) LIMIT 1`,
    )
    .get(table, key);
  if (issue)
    throw new SourceRowError(
      `The ${table} source evidence is incomplete because a related row is malformed at ${issue.locator}.`,
    );
}
async function stageSource(path: string, db: DatabaseSync, output: SqlReport) {
  initializeStage(db);
  const insert = db.prepare("INSERT INTO rows VALUES(?,?,?,?,?,?)");
  db.exec("BEGIN");
  let count = 0;
  const nonlexical = new Set<number>();
  try {
    for await (const copy of readCopyRows(path, TABLES, (table, rows) => {
      output.table_rows[table] = rows;
      if (TABLES.has(table)) output.logical_table_rows[table] ??= 0;
    })) {
      // A grouped malformed record is one source row, even across line breaks.
      output.logical_table_rows[copy.table] =
        (output.logical_table_rows[copy.table] ?? 0) + 1;
      const locator = (copy.fragments ?? [copy])
        .map(({ row, line }) => `${copy.table}/COPY-row=${row}/line=${line}`)
        .join(" + ");
      // A line break or extra tab can turn a partial owner into another captured definition ID.
      const recovered =
        copy.table === "keywordmapping" &&
        (copy.values.length !== copy.columns.length || copy.fragments)
          ? null
          : recoveredId(copy, issueKey(copy.table));
      const definitionId =
        copy.table === "definitions" ? recoveredId(copy, "definitionid") : null;
      if (definitionId !== null && definitionId > 0)
        db.prepare("INSERT OR IGNORE INTO seen_definitions VALUES(?)").run(
          definitionId,
        );
      try {
        if (copy.error) throw new SourceRowError(copy.error);
        const row = originalRow(copy);
        const id = stageId(copy.table, row);
        if (copy.table === "definitions") {
          const word = getRows(
            db,
            "valsi",
            "source_id",
            integer(row.valsiid),
          )[0];
          const type =
            word &&
            getRows(
              db,
              "valsitypes",
              "source_id",
              integer(word.typeid, false),
            )[0];
          if (type && excludedType(type.descriptor))
            nonlexical.add(id);
        }
        if (
          copy.table === "definition_versions" &&
          nonlexical.has(integer(row.definition_id))
        )
          continue;
        insert.run(
          copy.table,
          id,
          ownerId(copy.table, row),
          row.langid == null ? 0 : integer(row.langid, false),
          copy.row,
          JSON.stringify(row),
        );
      } catch (error) {
        if (!(error instanceof SourceRowError)) throw error;
        db.prepare("INSERT INTO issues VALUES(?,?,?,?)").run(
          copy.table,
          recovered,
          locator,
          error.message,
        );
        const direct = [
          "definitions",
          "definition_versions",
          "keywordmapping",
          "natlangwordbestplaces",
          "example",
        ].includes(copy.table);
        unresolved(
          output,
          direct && recovered !== null && recovered > 0 ? recovered : null,
          locator,
          error.message,
        );
      }
      if (++count % 1000 === 0) db.exec("COMMIT; BEGIN");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function getRows(
  stage: DatabaseSync,
  table: string,
  column: "source_id" | "owner",
  value: number,
  language?: number,
): Row[] {
  const sql = `SELECT data FROM rows WHERE table_name=? AND ${column}=?${language === undefined ? "" : " AND language=?"} ORDER BY position`;
  const args =
    language === undefined ? [table, value] : [table, value, language];
  return stage
    .prepare(sql)
    .all(...args)
    .map((item) => JSON.parse(item.data as string));
}
function one(stage: DatabaseSync, table: string, id: number): Row {
  const rows = getRows(stage, table, "source_id", id);
  if (rows.length !== 1)
    throw new SourceRowError(
      `The ${table} reference ${id} has ${rows.length} source rows.`,
    );
  return rows[0];
}
function language(row: Row): string {
  const tag = text(row.tag);
  if (tag === null || tag === "")
    throw new SourceRowError("The source language lacks a language tag.");
  return tag.toLowerCase();
}

const rightsNote = (manifest: RightsChoice) => manifest.lensisku_public_domain
  ? "The importer cites Lensisku's public-domain notice for the definition and its text fields. This does not establish historical consent."
  : "The source contains no rights statement. Rights remain unknown.";

function importSources(sources: Row[], rights: RightsChoice) {
  return rights.lensisku_public_domain ? [...sources, LENSISKU_NOTICE] : sources;
}

function definitionWarnings(lexical: Lexical, conversionWarnings: string[]) {
  const warnings = [...conversionWarnings];
  for (const field of ["official_rafsi", "experimental_rafsi"] as const) {
    const value = lexical[field];
    if (
      "known" in value &&
      (value.known as string[]).some((token) =>
        /[\p{White_Space}\ufeff]/u.test(token),
      )
    )
      warnings.push(
        `${field} contains non-ASCII whitespace inside a preserved source token.`,
      );
  }
  return warnings;
}

function definitionFields(kind: string, spelling: string, row: Row, manifest: RightsChoice, username: string | null) {
  const rawKind = kind.replace(/^(experimental|obsolete) /, "");
  const mapped =
    (
      {
        "cmavo-compound": "compound",
        "bu-letteral": "letteral",
        "fu'ivla": "fuhivla",
        "zei-lujvo": "lujvo",
        "non-canonical lujvo": "lujvo",
      } as Record<string, string>
    )[rawKind] ?? rawKind;
  const supported = new Set([
    "gismu",
    "cmavo",
    "lujvo",
    "fuhivla",
    "cmevla",
    "compound",
    "letteral",
    "other",
  ]);
  const mappedKind = supported.has(mapped) ? mapped : "other";
  return {
    word: {
      language: "jbo",
      spelling: sourceSpelling(() => composeSpelling(spelling)),
    },
    ...(row.notes === null || row.notes === ""
      ? {}
      : { notes: literal(text(row.notes)) }),
    ...(row.etymology === null || row.etymology === ""
      ? {}
      : {
          etymology: {
            text: literal(text(row.etymology)),
            formation: null,
            compound: null,
          },
        }),
    classification: {
      kind: mappedKind,
      selmaho:
        row.selmaho === null || row.selmaho === "" ? [] : [text(row.selmaho)],
    },
    labels: [
      ...(kind.startsWith("experimental ") ? ["experimental"] : []),
      ...(kind.startsWith("obsolete ") ? ["obsolete"] : []),
      ...(rawKind === "non-canonical lujvo" ? ["non-canonical"] : []),
      ...(rawKind === "zei-lujvo" ? ["zei-lujvo"] : []),
    ].sort(),
    license: {
      expression: manifest.lensisku_public_domain ? LENSISKU_LICENSE : "unknown",
      url: manifest.lensisku_public_domain ? LENSISKU_NOTICE.url : null,
      attribution:
        username === null
          ? "Lensisku source author unknown"
          : `Lensisku source author: ${username}`,
    },
  };
}

function extractSql(
  stage: DatabaseSync,
  row: Row,
  manifest: SqlRunManifest,
  output: SqlReport,
) {
  const id = integer(row.definitionid);
  assertComplete(stage, "valsi", integer(row.valsiid));
  const word = one(stage, "valsi", integer(row.valsiid));
  assertComplete(stage, "valsitypes", integer(word.typeid, false));
  assertComplete(stage, "languages", integer(word.source_langid, false));
  const type = one(stage, "valsitypes", integer(word.typeid, false));
  const kind = text(type.descriptor);
  if (kind === null || kind === "")
    throw new SourceRowError("The source grammatical class is unavailable.");
  if (excludedType(kind)) throw new OutsideLexicalScope();
  const sourceLang = one(
    stage,
    "languages",
    integer(word.source_langid, false),
  );
  if (language(sourceLang) !== "jbo") throw new OutsideLexicalScope();
  assertComplete(stage, "definitions", id);
  for (const table of [
    "definition_versions",
    "keywordmapping",
    "example",
    "natlangwordbestplaces",
  ])
    assertComplete(stage, table, id);
  assertComplete(stage, "etymology", integer(row.valsiid));
  assertComplete(stage, "languages", integer(row.langid, false));
  assertComplete(stage, "natlangwords", -1);
  const lang = one(stage, "languages", integer(row.langid, false));
  const spelling = text(word.word);
  if (spelling === null)
    throw new SourceRowError("The source spelling is unavailable.");
  const definitionLanguage = language(lang);
  const mappingRows = getRows(stage, "keywordmapping", "owner", id);
  if (mappingRows.length === 0) {
    const issue = stage
      .prepare(
        "SELECT locator FROM issues WHERE table_name='keywordmapping' LIMIT 1",
      )
      .get();
    if (issue)
      throw new SourceRowError(
        `The keywordmapping source evidence is incomplete. This definition has no well-formed mapping rows, and the table has a malformed row at ${issue.locator}.`,
      );
  }
  const mappings = mappingRows.map((mapping) => {
    assertComplete(
      stage,
      "natlangwords",
      integer(mapping.natlangwordid, false),
    );
    const keyword = one(
      stage,
      "natlangwords",
      integer(mapping.natlangwordid, false),
    );
    assertComplete(stage, "languages", integer(keyword.langid, false));
    const keywordLanguage = one(
      stage,
      "languages",
      integer(keyword.langid, false),
    );
    const place = integer(mapping.place, false);
    if (place < 0)
      throw new SourceRowError("A SQL place keyword has a negative index.");
    const value = text(keyword.word);
    if (value === null) throw new SourceRowError("A SQL keyword lacks a word.");
    return {
      mapping,
      keyword,
      language: language(keywordLanguage),
      place,
      word: value,
      meaning: text(keyword.meaning),
    };
  });
  const glosses = sorted(
    mappings
      .filter((item) => item.place === 0)
      .map(({ word, meaning }) => ({ word, meaning })),
  );
  const places = sorted(
    mappings
      .filter((item) => item.place > 0)
      .map(({ word, meaning }) => ({ word, meaning })),
  );
  const indices = mappings
    .filter((item) => item.place > 0)
    .map(({ place, word, meaning }) => ({ place, word, meaning }))
    .sort(
      (a, b) =>
        a.place - b.place ||
        Buffer.compare(Buffer.from(canonical(a)), Buffer.from(canonical(b))),
    );
  const lexical: Lexical = {
    word: known(word.word),
    language: known({ source_id: row.langid, tag: definitionLanguage }),
    text: known(row.definition),
    notes: known(row.notes),
    etymology: known(row.etymology),
    classification: known({ kind, selmaho: row.selmaho }),
    labels: known(row.jargon),
    glosses: known(glosses),
    place_keywords: known(places),
    place_keyword_indices: known(indices),
    official_rafsi: known(tokens(word.rafsi)),
    experimental_rafsi: known(tokens(row.rafsi)),
  };
  const rafsiError = invalidSourceRafsi(lexical);
  if (rafsiError) {
    output.notices.push(`Definition ${id}: ${rafsiError}`);
    throw new SourceRowError(rafsiError);
  }
  const history = getRows(stage, "definition_versions", "owner", id);
  const wordEtymology = getRows(
    stage,
    "etymology",
    "owner",
    integer(row.valsiid),
    integer(row.langid, false),
  );
  const scores = getRows(stage, "natlangwordbestplaces", "owner", id);
  const examples = getRows(stage, "example", "owner", id);
  const locator = `definitions/definitionid=${id}`;
  const source = {
    label: "Pinned Lensisku SQL snapshot",
    url: isHttpsAddress(manifest.url) ? manifest.url : null,
    event: null,
    locator,
  };
  const username = displayUsername(row.cached_username);
  const converted = convertPlaces(
    text(row.definition),
    "/definitions/definition",
  );
  const account = row.userid === null ? null : integer(row.userid, false);
  const fields = definitionFields(kind, spelling, row, manifest, username);
  const limitations = [
    "Only the main definition receives place annotations. Notes, etymology, examples, and source history remain literal.",
    "This SQL file omits definition aggregate scores and authenticated individual votes. Keyword best-place scores remain distinct source evidence.",
    "Available version rows identify editors. They do not establish original authors or complete historical coverage.",
    "Explicit x-place forms use a context frame. SQL keyword indices remain source evidence without a fixed arity claim.",
    "Official word-level and experimental definition-level rafsi produce separate unreviewed imported claims.",
    rightsNote(manifest),
    "The exact source remains at the verified external archive path. Keep that file and the original manifest available.",
    "Derived source columns are excluded from published rows: embedding, metadata (including processed_text), cached_* except cached_username, canonical_word, and cached_decomposition. Their exact values remain in the source archive. The cached_username source field supplies display evidence only. Numeric author evidence comes from definitions.userid.",
    ...manifest.notes,
  ];
  if (fields.classification.kind !== kind)
    limitations.push(`Source classification ${kind} maps to ${fields.classification.kind}.`);
  const warnings = definitionWarnings(lexical, converted.conversion.warnings);
  output.notices.push(
    ...warnings.map((warning) => `Definition ${id}: ${warning}`),
  );
  const body: Row = {
    language: definitionLanguage,
    text: converted.text,
    frame: converted.frame,
    operands: [],
    examples: [],
    glosses: [],
    notes: [],
    etymology: { text: [], formation: null, compound: null },
    ...fields,
    ...(glosses.length
      ? {
          glosses: mappings
            .filter((item) => item.place === 0)
            .map((item) => ({
              language: item.language,
              text: item.word,
              sense: item.meaning,
            })),
        }
      : {}),
    sources: importSources([
      source,
      ...(username
        ? [
            {
              ...source,
              label: "Cached Lensisku username for display only",
              locator: `${locator}/cached_username`,
            },
          ]
        : []),
    ], manifest),
    legacy: {
      source: manifest.source,
      snapshot: manifest.sha256,
      extraction: manifest.extraction,
      record: { kind: "definition", id },
      locator,
      original: {
        definitions: retainedRow(row),
        valsi: retainedRow(word),
        valsitypes: type,
        languages: lang,
        source_language: sourceLang,
        keywordmapping: mappings.map(({ mapping, keyword }) => ({
          ...mapping,
          natlangword: keyword,
        })),
        definition_versions: history.map(retainedRow),
        etymology: wordEtymology,
        examples,
        scores,
      },
      attribution: {
        author: username,
        editor: null,
        author_account:
          account === null || account <= 0
            ? null
            : {
                origin: manifest.account_origin,
                account,
                username,
                evidence: { kind: "source-id", source },
              },
        dates: {
          ...(row.time?.$source_number !== undefined
            ? { time: row.time.$source_number }
            : {}),
          ...(typeof row.created_at === "string"
            ? { created_at: row.created_at }
            : {}),
        },
      },
      conversion: { ...converted.conversion, warnings },
      limitations,
    },
  };
  return {
    body,
    valsiid: row.valsiid,
    time: row.time ?? null,
    summary: sourceSummary({
      ...row, valsiword: word.word, type_name: kind,
      time: row.time ?? null,
    }, definitionLanguage),
    comparison: {
      lexical,
      sqlKeywords: {
        values: sorted(mappings.map(({ place, word, meaning, language }) => ({
          place, word, meaning, language,
        }))),
        snapshot: manifest.sha256,
      },
    },
  };
}

function extractDetail(detail: DetailRow, manifest: RightsChoice, result: SqlReport) {
  const { row, summary, official, experimental, glosses, places, snapshot, url } = detail;
  const id = integer(row.definitionid);
  const comparison: Comparison = { lexical: {
    word: known(summary.valsiword),
    language: known({ source_id: { $source_number: String(summary.langid) }, tag: summary.tag }),
    text: known(summary.definition),
    notes: known(summary.notes),
    etymology: known(summary.etymology),
    classification: known({ kind: summary.type_name, selmaho: summary.selmaho }),
    labels: known(summary.jargon),
    glosses: known(sorted([...glosses])),
    place_keywords: known(sorted([...places])),
    place_keyword_indices: { unknown: true },
    official_rafsi: known(official),
    experimental_rafsi: known(experimental),
  } };
  const problem = invalidSourceRafsi(comparison.lexical);
  if (problem) throw new SourceRowError(problem);
  const username = displayUsername(row.username);
  const converted = convertPlaces(summary.definition, "/definition");
  const locator = `definition/${id}`;
  const fields = definitionFields(summary.type_name!, summary.valsiword!, row, manifest, username);
  const warnings = definitionWarnings(comparison.lexical, converted.conversion.warnings);
  const body = {
    ...fields,
    language: summary.tag,
    text: converted.text,
    frame: converted.frame,
    glosses: glosses.map(({ word, meaning }) => ({ language: summary.tag, text: word, sense: meaning })),
    sources: importSources([{ label: "Pinned Lensisku definition detail", url, event: null, locator }], manifest),
    legacy: {
      source: SQL_SOURCE, snapshot, extraction: DETAIL_EXTRACTION, record: { kind: "definition", id }, locator,
      original: Object.fromEntries(Object.entries(row).filter(([key]) =>
        !omittedColumn(key) && !["rafsi", "user_vote", "owner_only", "can_edit", "userid", "user_id"].includes(key))),
      attribution: {
        author: username, editor: null, author_account: null,
        dates: { time: row.time.$source_number, ...(typeof row.created_at === "string" ? { created_at: row.created_at } : {}) },
      },
      conversion: { ...converted.conversion, warnings },
      limitations: [
        "Public detail supplies no source account number, place indices or keyword languages.",
        "Gloss language is inferred from the definition language. The original keywords remain in source order.",
        rightsNote(manifest),
        ...(fields.classification.kind === summary.type_name ? [] :
          [`Source classification ${summary.type_name} maps to ${fields.classification.kind}.`]),
      ],
    },
  };
  result.notices.push(...warnings.map((warning) => `Definition ${id}: ${warning}`));
  return { body, comparison, summary, valsiid: row.valsiid, time: row.time };
}

/** Run a core spelling rule. The core throws a string if it refuses the source text. */
function sourceSpelling(rule: () => string): string {
  try {
    return rule();
  } catch (error) {
    if (typeof error === "string")
      throw new SourceRowError(`Invalid source spelling: ${error}`);
    throw error;
  }
}
function* observedPublications(db: DatabaseSync, record: number) {
  for (const version of db
    .prepare(
      "SELECT versions.carrier FROM observations JOIN versions ON observations.event=versions.event WHERE observations.record=? ORDER BY observations.run DESC",
    )
    .iterate(record))
    yield JSON.parse(version.carrier as string) as Carrier;
}

/** Use the same source checks and reuse rules before the budget and signing. */
function selectedClaim(journal: DatabaseSync, claim: ReturnType<typeof importedRafsiClaims>[number]) {
  if (claim.authority !== "official") return true;
  const active = journal.prepare("SELECT tokens FROM official_words WHERE word=?").get(claim.body.legacy.record.id);
  return !active || (JSON.parse(String(active.tokens)) as string[]).includes(claim.body.rafsi);
}

function selectedDefinitions(journal: DatabaseSync) {
  return journal
    .prepare(
      "SELECT entries.record,versions.carrier,versions.lexical FROM entries JOIN versions ON entries.selected=versions.event ORDER BY entries.record",
    )
    .iterate();
}

function readSqlDefinition(stage: DatabaseSync, id: number, manifest: SqlRunManifest, result: SqlReport) {
  const rows = getRows(stage, "definitions", "source_id", id);
  if (rows.length > 1) {
    if (!rows.every((row) => same(row, rows[0]))) {
      result.conflicts.push(id);
      throw new SourceRowError(
        "Conflicting duplicate source rows share this definition ID.",
      );
    }
    result.duplicates += rows.length - 1;
  }
  return extractSql(stage, rows[0], manifest, result);
}

type Extracted = ReturnType<typeof readSqlDefinition> | ReturnType<typeof extractDetail>;
function planDefinition(
  extracted: Extracted,
  journal: DatabaseSync,
  id: number,
  importer: string,
  result: SqlReport,
) {
  const { body, comparison } = extracted;
  const word = sourceSpelling(() => wordId(body.word));
  const lexical = comparison.lexical;
  const lexicalDigest = digest(lexical);
  const selected = journal
    .prepare("SELECT selected FROM entries WHERE record=?")
    .get(id)?.selected as string | undefined;
  const current = selected && journal
    .prepare("SELECT carrier FROM versions WHERE event=?")
    .get(selected);
  const history = journal
    .prepare("SELECT event,comparison FROM versions WHERE record=?")
    .all(id)
    .map((row) => ({
      event: row.event as string,
      comparison: JSON.parse(row.comparison as string) as Comparison,
    }));
  const decision = decidePublication(comparison, selected, history);
  if (decision.kind === "ambiguous") throw new SourceRowError(ambiguousReturn);
  if (
    current &&
    !same(
      body.legacy.attribution,
      JSON.parse(current.carrier as string).body.legacy.attribution,
    )
  )
    result.notices.push(
      `Definition ${id}: attribution or source dates changed. This provenance observation does not create a lexical edit.`,
    );
  if (decision.kind === "publish" && current)
    body.sources.push({
      label: "Prior imported source version",
      url: null,
      event: selected,
      locator: body.legacy.locator,
    });
  try {
    checkDefinition(body, word, importer);
  } catch (error) {
    throw new SourceRowError(error instanceof Error ? error.message : String(error));
  }
  return { ...extracted, word, lexicalDigest, prior: selected, decision };
}

async function requireCheckScratch(output: string) {
  for (const name of ["carriers.jsonl", "source-archive"]) {
    const existing = await lstat(join(output, name)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (existing)
      throw new Error(
        "The proposal check requires a scratch output directory without carriers.jsonl or source-archive. Copy only the retained journal into a new scratch directory.",
      );
  }
}

function sign(
  db: DatabaseSync,
  seed: Uint8Array,
  action: Row,
  body: Row,
  checkExisting = false,
): Carrier {
  if (checkExisting)
    throw new Error(
      "The proposal check cannot sign a new publication or view. Compare the changed source or extraction before another import.",
    );
  const head = (
    db.prepare("SELECT value FROM state WHERE key='head'").get() as any
  )?.value;
  let carrier: Carrier;
  try {
    carrier = createEvent(
      seed,
      head ? [head] : [],
      randomBytes(16).toString("hex"),
      action,
      body,
    ) as Carrier;
  } catch (error) {
    // The core throws a string for a bad header or size, and the facade throws for a bad body.
    throw new SourceRowError(
      `The extracted publication failed core validation: ${error instanceof Error ? error.message : error}`,
    );
  }
  const prepared = prepareAdmission(utf8(canonical(carrier)));
  if (!prepared.action_valid || prepared.body_status !== "present")
    throw new SourceRowError(
      "The extracted publication failed the core schema.",
    );
  db.prepare("INSERT OR REPLACE INTO state VALUES('head',?)").run(
    carrier.envelope.id,
  );
  return carrier;
}
function publishView(
  db: DatabaseSync,
  options: SqlImportOptions,
  manifest: { source: string; extraction: string },
  importer: string,
  selection: string,
): string {
  const sql = manifest.extraction === SQL_EXTRACTION;
  const body = {
    name: sql ? "Pinned Lensisku SQL import" : "Pinned Lensisku detail import",
    description: [
      [sql ? "Attributed extraction from the pinned local SQL snapshot." : "Attributed extraction from the pinned public details."],
    ],
    roots: [...options.roots].sort((a, b) =>
      a.identity < b.identity ? -1 : 1,
    ),
    rafsi_threshold: { numerator: 1, denominator: 1 },
    H: { numerator: 3, denominator: 1 },
    alpha: { numerator: 1, denominator: 2 },
    excluded: [],
    calculation: "simple-routes-shun-v1",
    work: 200_000,
    import_sets: [{ source: manifest.source, importer, selection }],
    account_witnesses: [],
    account_authority: false,
    notes: [
      ["The operator chose these roots. Legacy scores grant no influence."],
    ],
  };
  const bodyText = canonical(body);
  const oldView = db
    .prepare("SELECT * FROM views WHERE body=?")
    .get(bodyText) as any;
  if (oldView) return oldView.event;
  const prior = db
    .prepare("SELECT value FROM state WHERE key='view'")
    .get() as any;
  const carrier = sign(
    db,
    options.seed,
    { kind: "view.publish", parents: prior ? [prior.value] : [] },
    body,
    options.checkExisting,
  );
  db.prepare("INSERT INTO views VALUES(?,?,?)").run(
    carrier.envelope.id,
    bodyText,
    canonical(carrier),
  );
  db.prepare("INSERT OR REPLACE INTO state VALUES('view',?)").run(
    carrier.envelope.id,
  );
  return carrier.envelope.id;
}
async function writeDerived(output: string, name: string, value: unknown) {
  const temporary = join(output, `${name}.next`);
  await writeFile(temporary, canonical(value));
  await rename(temporary, join(output, name));
}
async function exportProposal(
  db: DatabaseSync,
  output: string,
  run: number,
  importer: string,
  checkpoint?: SqlImportOptions["checkpoint"],
) {
  const batch = db.prepare("SELECT * FROM batches WHERE run=?").get(run) as any;
  if (!batch) throw new Error("The committed SQL batch is missing.");
  const handle = await open(join(output, "carriers.jsonl.next"), "w");
  try {
    for (const row of db
      .prepare(
        "SELECT event,carrier FROM versions UNION ALL SELECT event,carrier FROM views UNION ALL SELECT event,carrier FROM rafsi_claims ORDER BY event",
      )
      .iterate())
      await handle.write(`${row.carrier}\n`);
  } finally {
    await handle.close();
  }
  await rename(
    join(output, "carriers.jsonl.next"),
    join(output, "carriers.jsonl"),
  );
  await checkpoint?.("carriers-written");
  await writeDerived(
    output,
    "import-selection.json",
    JSON.parse(batch.selection),
  );
  const selected = db
    .prepare("SELECT carrier FROM views WHERE event=?")
    .get(batch.view) as any;
  await writeDerived(
    output,
    "selected-view.json",
    JSON.parse(selected.carrier),
  );
  const selection = prepareSelection(utf8(batch.selection));
  const parsedReport = JSON.parse(batch.report) as SqlReport;
  const manifest = JSON.parse(batch.manifest) as SqlManifest;
  await writeDerived(output, "proposal.json", {
    source: manifest.source,
    importer,
    selected_view: batch.view,
    import_selection: selection.hash,
    report: parsedReport,
  });
  return {
    output,
    view: batch.view as string,
    selection: selection.hash,
    report: parsedReport,
  };
}

async function allocatedProposalBytes(
  directory: string,
  excluded: Set<string>,
): Promise<number> {
  let bytes = 0;
  const visit = async (path: string) => {
    if (excluded.has(path)) return;
    const current = await lstat(path);
    bytes += current.blocks * 512;
    if (current.isDirectory())
      for (const name of await readdir(path)) await visit(join(path, name));
  };
  await visit(directory);
  return bytes;
}

/** Stage joins on disk, retain signed envelopes, then write one carrier at a time. */
async function stageSql(sourcePath: string, stage: DatabaseSync, manifest: SqlManifest, result: SqlReport) {
  result.declared_rows = manifest.expected_rows;
  await stageSource(sourcePath, stage, result);
  // Missing rows have no reliable owner. Keep dependent selections unchanged.
  // Extra logical rows still use the existing checks for malformed rows.
  for (const table of new Set([
    ...TABLES,
    ...Object.keys(manifest.expected_rows),
  ])) {
    const expected = manifest.expected_rows[table];
    const actual = TABLES.has(table)
      ? result.logical_table_rows[table]
      : result.table_rows[table];
    const units = TABLES.has(table) ? "logical" : "physical";
    if (expected === undefined && actual !== undefined) {
      result.notices.push(
        `Manifest row count is unknown for ${table}: declared unknown, ${units} COPY rows ${actual}${TABLES.has(table) ? `, physical COPY rows ${result.table_rows[table]}` : ""}. The present COPY table was accepted without a declared count. No source repair was inferred.`,
      );
      continue;
    }
    if (
      expected === undefined ||
      actual === undefined ||
      actual !== expected
    ) {
      result.incomplete = true;
      if (
        expected === undefined ||
        actual === undefined ||
        actual < expected
      ) {
        const reason = `The ${table} source evidence is incomplete. ${expected === undefined ? "The manifest row count is unknown." : `The manifest declares ${expected} rows.`} The COPY table ${actual === undefined ? "is absent" : `contains ${actual} ${units} rows`}.`;
        stage
          .prepare("INSERT INTO incomplete_tables VALUES(?,?)")
          .run(table, reason);
      }
      result.notices.push(
        `Manifest row count ${expected === undefined ? "is unknown" : "differs"} for ${table}: declared ${expected ?? "unknown"}, ${units} COPY rows ${actual ?? "absent"}${TABLES.has(table) ? `, physical COPY rows ${result.table_rows[table] ?? "absent"}` : ""}. No source repair was inferred.`,
      );
    }
  }
  const unownedMapping = stage
    .prepare(
      "SELECT locator FROM issues AS issue WHERE table_name='keywordmapping' AND (source_key IS NULL OR NOT EXISTS (SELECT 1 FROM rows WHERE table_name='definitions' AND source_id=issue.source_key)) LIMIT 1",
    )
    .get();
  if (unownedMapping) {
    result.incomplete = true;
    stage
      .prepare("INSERT OR IGNORE INTO incomplete_tables VALUES(?,?)")
      .run(
        "keywordmapping",
        `The keywordmapping source evidence is incomplete. A malformed row at ${unownedMapping.locator} has no reliable captured definition owner.`,
      );
  }
}

export const importSqlSnapshot = (options: SqlImportOptions) => importSnapshot(options, false);
export const importDetailCapture = (options: Omit<SqlImportOptions, "sourcePath" | "checkExisting">) =>
  importSnapshot({ ...options, sourcePath: options.manifestPath }, true);

async function importSnapshot(options: SqlImportOptions, detail: boolean) {
  const output = resolve(options.output);
  const sourcePath = resolve(options.sourcePath);
  const manifestPath = resolve(options.manifestPath);
  const journalPath = join(output, "journal.sqlite");
  const manifestBytes = await readFile(manifestPath);
  const detailManifest = detail ? parseDetailManifest(manifestBytes) : undefined;
  const sqlManifest = detail ? undefined : parseSqlManifest(manifestBytes, sourcePath);
  const sourceManifest = detailManifest ?? sqlManifest!;
  const manifest = {
    ...sourceManifest,
    lensisku_public_domain: options.lensiskuPublicDomain ?? false,
    notice_sha256: contentHash(utf8(LENSISKU_NOTICE.label)),
  };
  openExistingLedger(output)?.close();
  if (options.checkExisting) {
    await requireCheckScratch(output);
    const existing = await stat(journalPath).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (!existing?.isFile() || existing.size === 0)
      throw new Error(
        "The proposal check requires an existing SQL journal. Copy the retained journal before the check.",
      );
  }
  if (sqlManifest && (
    sqlManifest.extraction !== SQL_EXTRACTION ||
    sqlManifest.recipe !== "lensisku-sql-copy-v1" ||
    sqlManifest.source !== SQL_SOURCE ||
    sqlManifest.account_origin !== SQL_ACCOUNT_ORIGIN
  ))
    throw new Error(
      "The SQL extraction recipe or source identity is unsupported.",
    );
  if (sqlManifest && (
    !Number.isSafeInteger(sqlManifest.bytes) ||
    sqlManifest.bytes <= 0 ||
    !Number.isFinite(Date.parse(sqlManifest.retrieved_at))
  ))
    throw new Error("The SQL manifest size or retrieval date is invalid.");
  const sourceStat = sqlManifest && await stat(sourcePath);
  const pinned = sqlManifest && await hashFile(sourcePath);
  if (pinned && (pinned.sha256 !== sqlManifest!.sha256 || pinned.bytes !== sqlManifest!.bytes))
    throw new Error(
      "The SQL source does not match the pinned digest and byte length.",
    );
  const importer = identityFromSeed(options.seed);
  const release = await lockDataDirectory(output, "import");
  let journal: DatabaseSync | undefined;
  let stage: DatabaseSync | undefined;
  const stagePath = join(output, ".sql-stage.sqlite");
  const discardStage = async () => {
    await rm(stagePath, { force: true });
    await rm(`${stagePath}-journal`, { force: true });
  };
  try {
    await discardStage();
    if (options.checkExisting) await requireCheckScratch(output);
    let exists = false;
    try {
      await access(journalPath);
      exists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!exists) {
      for (const name of [
        "carriers.jsonl",
        "selected-view.json",
        "proposal.json",
        "import-selection.json",
        "source-archive",
      ]) {
        let leftover = false;
        try {
          await access(join(output, name));
          leftover = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (leftover)
          throw new Error(
            "The SQL journal is missing. Recover the retained journal and envelopes before another import.",
          );
      }
    }
    journal = openJournal(journalPath, manifest.source, importer);
    validateJournal(journal, manifest.source, importer);
    let sizeEstimate: ImportSizeEstimate;
    const estimateSize = async (
      stageBytes: number,
      definitionRows: number,
      newPublications: number,
      reuseCommitted = false,
      newRafsiClaims = 0,
    ) => {
      const retained = journal!
        .prepare(
          "SELECT COUNT(*) AS count,COALESCE(SUM(length(CAST(carrier AS BLOB))+1),0) AS bytes FROM (SELECT carrier FROM versions UNION ALL SELECT carrier FROM views UNION ALL SELECT carrier FROM rafsi_claims)",
        )
        .get()!;
      const oldCarriers = await stat(join(output, "carriers.jsonl")).catch(
        (error) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return undefined;
          throw error;
        },
      );
      sizeEstimate = estimateImportArtifacts({
        stage_bytes: stageBytes,
        definition_rows: definitionRows,
        new_publication_count: newPublications,
        new_rafsi_claim_count: newRafsiClaims,
        existing_journal_bytes: (await stat(journalPath)).size,
        retained_carrier_bytes: Number(retained.bytes),
        retained_carrier_count: Number(retained.count),
        existing_output_carrier_bytes: oldCarriers?.size ?? 0,
        check_existing: options.checkExisting,
        reuse_committed_snapshot: reuseCommitted,
        budget_bytes: options.budgetBytes,
      });
      options.estimate?.(sizeEstimate);
      if (!sizeEstimate.within_budget)
        throw new Error(
          `The estimated ${sizeEstimate.scope} artifacts exceed the ${sizeEstimate.budget_bytes} byte limit. No publications were signed.`,
        );
    };
    const finish = async (run: number) => {
      const result = await exportProposal(
        journal!,
        output,
        run,
        importer,
        options.checkpoint,
      );
      const measurement = compareImportSize(sizeEstimate, {
        proposal_bytes: await allocatedProposalBytes(
          output,
          new Set([
            stagePath,
            `${stagePath}-journal`,
          ]),
        ),
        stage_bytes: sizeEstimate.stage_bytes,
      });
      options.measurement?.(measurement);
      return {
        ...result,
        size_estimate: sizeEstimate,
        size_measurement: measurement,
      };
    };
    const currentRun = journal
      .prepare("SELECT value FROM state WHERE key='run'")
      .get()?.value;
    const committed = currentRun
      ? (journal
          .prepare("SELECT * FROM batches WHERE run=?")
          .get(currentRun) as any)
      : undefined;
    const captureHash = contentHash(manifestBytes);
    if (detailManifest && detailManifest.journal_run !== Number(currentRun ?? 0)) {
      const previous = committed && JSON.parse(committed.manifest);
      if (previous?.capture_sha256 === captureHash &&
          previous.lensisku_public_domain === manifest.lensisku_public_domain) {
        await estimateSize(0, JSON.parse(committed.report).source_rows, 0, true);
        return await finish(Number(currentRun));
      }
      throw new Error("The detail capture pins a stale journal run. Capture against the last commit.");
    }
    const archive = join(output, "source-archive");
    await mkdir(archive, { recursive: true });
    if (pinned) {
      for (const name of await readdir(archive)) {
        if (!name.endsWith(".reference.json")) continue;
        const prior = parseProtocolJson<Row>(await readFile(join(archive, name)));
        if (prior.path === sourcePath && prior.snapshot !== pinned.sha256)
          throw new Error(
            "The SQL source path already names a different archived snapshot. Use immutable source files at distinct paths.",
          );
      }
      const manifestHash = contentHash(manifestBytes);
      const originalManifest = join(
        archive,
        `${manifest.sha256.slice(7)}.${manifestHash.slice(7)}.manifest`,
      );
      await immutableFile(originalManifest, manifestBytes);
      const archiveRecord = {
        format: "jbovlacku-external-source-reference-v1",
        source: manifest.source,
        snapshot: pinned.sha256,
        bytes: pinned.bytes,
        path: sourcePath,
        manifest: {
          path: manifestPath,
          sha256: manifestHash,
          archived: originalManifest,
        },
        availability:
          "The operator must retain the exact external source file. This reference does not contain the source bytes.",
      };
      const archivePath = join(
        archive,
        `${manifest.sha256.slice(7)}.reference.json`,
      );
      const previous = await readFile(archivePath).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
      if (previous) {
        const saved = parseProtocolJson<Row>(previous);
        if (saved.snapshot !== pinned.sha256 || saved.bytes !== pinned.bytes || saved.manifest.sha256 !== manifestHash)
          throw new Error("The existing SQL archive reference differs from the verified source.");
      } else {
        await immutableFile(archivePath, utf8(canonical(archiveRecord)));
      }
    } else {
      await immutableFile(join(archive, `${captureHash.slice(7)}.manifest`), manifestBytes);
    }
    const batchManifest = detail ? { ...manifest, capture_sha256: captureHash } : manifest;
    const runManifestBytes = utf8(canonical(batchManifest));
    await immutableFile(
      join(archive, `${manifest.sha256.slice(7)}.${contentHash(runManifestBytes).slice(7)}.manifest.json`),
      runManifestBytes,
    );
    await syncDirectory(archive);
    await syncDirectory(output);
    if (!detail) await options.checkpoint?.("source-durable");
    // A verified repeated capture records a new observation without new definitions.
    if (!detail && committed?.snapshot === manifest.sha256) {
      const { lensisku_public_domain, notice_sha256, ...oldSource } = JSON.parse(committed.manifest);
      if (canonical(oldSource) !== canonical(sourceManifest))
        throw new Error(
          "The committed SQL batch uses different manifest evidence. Reuse its original manifest.",
        );
    }
    if (
      !detail && committed &&
      committed.snapshot === manifest.sha256 &&
      !options.checkExisting
    ) {
      await estimateSize(0, JSON.parse(committed.report).source_rows, 0, true);
      journal.exec("BEGIN IMMEDIATE");
      let run: number;
      try {
        const selection = prepareSelection(utf8(committed.selection));
        const view = publishView(
          journal,
          options,
          manifest,
          importer,
          selection.hash,
        );
        const repeated: SqlReport = JSON.parse(committed.report);
        repeated.added = 0;
        repeated.revised = 0;
        repeated.reverted = 0;
        repeated.enriched = 0;
        repeated.reused = Number(
          journal
            .prepare("SELECT COUNT(*) AS count FROM observations WHERE run=?")
            .get(committed.run)?.count ?? 0,
        );
        repeated.rights_preserved = repeated.reused;
        if (repeated.rights_preserved && !repeated.notices.includes(reusedRights))
          repeated.notices.push(reusedRights);
        run = Number(
          journal
            .prepare(
              "INSERT INTO batches(snapshot,manifest,report,view,selection) VALUES(?,?,?,?,?)",
            )
            .run(
              manifest.sha256,
              canonical(manifest),
              canonical(repeated),
              view,
              committed.selection,
            ).lastInsertRowid,
        );
        journal
          .prepare(
            "INSERT INTO observations SELECT ?,record,snapshot,digest,event,'reused' FROM observations WHERE run=?",
          )
          .run(run, committed.run);
        for (const old of journal
          .prepare("SELECT record,details FROM observation_details WHERE run=?")
          .all(committed.run)) {
          const details = JSON.parse(old.details as string);
          details.disposition = "reused";
          journal
            .prepare("INSERT INTO observation_details VALUES(?,?,?)")
            .run(run, old.record, canonical(details));
        }
        journal
          .prepare("INSERT OR REPLACE INTO state VALUES('run',?)")
          .run(String(run));
        journal.exec("COMMIT");
      } catch (error) {
        journal.exec("ROLLBACK");
        throw error;
      }
      await syncDirectory(output);
      await options.checkpoint?.("journal-durable");
      return await finish(run!);
    }
    const result = report();
    let stagedDetails: Awaited<ReturnType<typeof stageDetails>> | undefined;
    if (detailManifest) {
      stagedDetails = await stageDetails(detailManifest, manifestPath, archive, journal, result, (id, row) => {
        planDefinition(extractDetail(row, manifest, report()), journal!, id, importer, report());
      });
      await syncDirectory(archive);
      await options.checkpoint?.("source-durable");
    } else {
      stage = new DatabaseSync(stagePath);
      await stageSql(sourcePath, stage, sqlManifest!, result);
    }
    const idsToPlan = stagedDetails ? [...stagedDetails.accepted.keys()].sort((a, b) => a - b) : stage!
      .prepare("SELECT DISTINCT source_id FROM rows WHERE table_name='definitions' ORDER BY source_id")
      .all().map((entry) => entry.source_id as number);
    const seen = stagedDetails?.seen ?? new Set<number>(
      stage!.prepare("SELECT record FROM seen_definitions").all().map((entry) => entry.record as number),
    );
    const outside = stagedDetails?.outside ?? new Set<number>();
    const plan = (id: number, output: SqlReport) => planDefinition(
      stagedDetails
        ? extractDetail(stagedDetails.accepted.get(id)!, manifest, output)
        : readSqlDefinition(stage!, id, manifest as SqlRunManifest, output),
      journal!, id, importer, output,
    );
    const stageBytes = stage ? (await stat(stagePath)).size : 0;
    const definitionRows = stage
      ? Number(stage.prepare("SELECT COUNT(*) AS count FROM rows WHERE table_name='definitions'").get()?.count)
      : idsToPlan.length;
    let newPublications = 0;
    const newClaims = new Set<string>();
    const plannedRecords = new Set<number>();
    const planClaims = (definition: Carrier, lexical: Lexical) => {
      for (const claim of importedRafsiClaims(definition, lexical, () => {}))
        if (
          !journal!
            .prepare("SELECT 1 FROM rafsi_claims WHERE claim_key=?")
            .get(claim.key)
        )
          newClaims.add(claim.key);
    };
    for (const id of idsToPlan) {
      try {
        const planned = plan(id, report());
        plannedRecords.add(id);
        if (planned.decision.kind === "publish") newPublications++;
        const retainedVersion = planned.decision.kind !== "publish"
          ? journal
              .prepare("SELECT carrier,lexical FROM versions WHERE event=?")
              .get(planned.decision.event)
          : undefined;
        const selectedBody = retainedVersion
          ? JSON.parse(retainedVersion.carrier as string)
          : { body: planned.body };
        const selectedLexical = retainedVersion
          ? JSON.parse(retainedVersion.lexical as string)
          : planned.comparison.lexical;
        planClaims(selectedBody as Carrier, selectedLexical);
      } catch (error) {
        if (!(error instanceof SourceRowError)) throw error;
      }
    }
    // Failed or absent source rows keep their prior selection, as signing does.
    for (const selected of selectedDefinitions(journal))
      if (!plannedRecords.has(selected.record as number))
        planClaims(
          JSON.parse(selected.carrier as string),
          JSON.parse(selected.lexical as string),
        );
    await estimateSize(
      stageBytes,
      definitionRows,
      newPublications,
      false,
      newClaims.size,
    );
    if (!detail) result.source_rows = result.table_rows.definitions ?? 0;
    const currentStat = sourceStat && await stat(sourcePath);
    if (sourceStat && currentStat && (
      sourceStat.dev !== currentStat.dev ||
      sourceStat.ino !== currentStat.ino ||
      sourceStat.size !== currentStat.size ||
      sourceStat.mtimeMs !== currentStat.mtimeMs ||
      sourceStat.ctimeMs !== currentStat.ctimeMs
    ))
      throw new Error("The SQL source changed during extraction.");
    journal.exec("BEGIN IMMEDIATE");
    let run: number;
    try {
      run = Number(
        journal
          .prepare(
            "INSERT INTO batches(snapshot,manifest,report,view,selection) VALUES(?,?,?,NULL,NULL)",
          )
          .run(manifest.sha256, canonical(batchManifest), canonical(result))
          .lastInsertRowid,
      );
      for (const id of idsToPlan) {
        seen.add(id);
        journal.exec("SAVEPOINT source_row");
        try {
          const planned = plan(id, result);
          const { body, word, comparison, lexicalDigest, prior, decision, valsiid, time, summary } = planned;
          let selected: string;
          let disposition: "added" | "revised" | "reused" | "reverted";
          if (decision.kind !== "publish") {
            selected = decision.event;
            disposition = decision.kind;
            result[decision.kind]++;
            journal.prepare("UPDATE versions SET comparison=? WHERE event=?")
              .run(canonical(decision.comparison), selected);
          } else {
            const carrier = sign(
              journal,
              options.seed,
              {
                kind: "definition.publish",
                word,
                language: body.language,
                parents: revisionParents(word, body.language, observedPublications(journal, id)),
                origin: "import",
              },
              body,
              options.checkExisting,
            );
            selected = carrier.envelope.id;
            journal
              .prepare("INSERT INTO versions VALUES(?,?,?,?,?,?)")
              .run(
                id,
                lexicalDigest,
                canonical(comparison.lexical),
                canonical(carrier),
                selected,
                canonical(comparison),
              );
            disposition = prior ? "revised" : "added";
            result[disposition]++;
          }
          journal.prepare("INSERT OR REPLACE INTO entries VALUES(?,?)").run(id, selected);
          journal
            .prepare("INSERT INTO observations VALUES(?,?,?,?,?,?)")
            .run(
              run,
              id,
              body.legacy.snapshot,
              lexicalDigest,
              selected,
              disposition,
            );
          journal.prepare("INSERT INTO observation_details VALUES(?,?,?)").run(
            run,
            id,
            canonical({
              snapshot: body.legacy.snapshot,
              lexical_digest: lexicalDigest,
              coverage: coverage(comparison.lexical),
              publication: selected,
              disposition,
              extraction: manifest.extraction,
              source_values: { valsiid, time, summary },
              original: {
                archive: body.legacy.snapshot,
                locator: body.legacy.locator,
              },
            }),
          );
          journal.prepare("DELETE FROM pending_details WHERE record=?").run(id);
          journal.prepare("INSERT OR REPLACE INTO official_words VALUES(?,?)")
            .run(summary.valsiid, canonical((comparison.lexical.official_rafsi as { known: unknown }).known));
          result.languages[body.language] =
            (result.languages[body.language] ?? 0) + 1;
          journal.exec("RELEASE source_row");
        } catch (error) {
          journal.exec("ROLLBACK TO source_row; RELEASE source_row");
          if (error instanceof OutsideLexicalScope) {
            outside.add(id);
            continue;
          }
          if (!(error instanceof SourceRowError)) throw error;
          unresolved(
            result,
            id,
            detail ? `definition/${id}` : `definitions/definitionid=${id}`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      const ids: string[] = [];
      const claims = new Set<string>();
      const byAuthority = {
        official: new Set<string>(),
        experimental: new Set<string>(),
      };
      for (const selected of selectedDefinitions(journal)) {
        const definition = JSON.parse(selected.carrier as string) as Carrier;
        ids.push(definition.envelope.id);
        countFidelity(result.fidelity, definition);
        for (const claim of importedRafsiClaims(
          definition,
          JSON.parse(selected.lexical as string),
          (reason) => {
            const legacy = definition.body.legacy;
            result.notices.push(
              `Retained definition ${legacy.record.id}: ${reason}`,
            );
            if (
              !result.unresolved.some(
                (issue) =>
                  issue.record === legacy.record.id && issue.reason === reason,
              )
            )
              unresolved(result, legacy.record.id, legacy.locator, reason);
          },
        )) {
          if (!selectedClaim(journal, claim)) continue;
          let retained = journal
            .prepare("SELECT event FROM rafsi_claims WHERE claim_key=?")
            .get(claim.key);
          if (!retained) {
            const carrier = sign(
              journal,
              options.seed,
              claim.action,
              claim.body,
              options.checkExisting,
            );
            journal
              .prepare("INSERT INTO rafsi_claims VALUES(?,?,?)")
              .run(carrier.envelope.id, claim.key, canonical(carrier));
            retained = { event: carrier.envelope.id };
          }
          claims.add(retained.event as string);
          byAuthority[claim.authority].add(retained.event as string);
        }
      }
      result.fidelity.official_rafsi_claims = byAuthority.official.size;
      result.fidelity.experimental_rafsi_claims = byAuthority.experimental.size;
      ids.push(...claims);
      ids.sort();
      const selection = prepareSelection(utf8(canonical(ids)));
      const view = publishView(
        journal,
        options,
        manifest,
        importer,
        selection.hash,
      );
      reportOpenDefinitions(journal, result, seen, outside);
      const addUnresolved = journal.prepare(
        "INSERT INTO unresolved VALUES(?,?,?,?)",
      );
      for (const issue of result.unresolved)
        addUnresolved.run(
          manifest.sha256,
          issue.record,
          issue.locator,
          issue.reason,
        );
      result.rights_preserved = result.reused + result.reverted + (stagedDetails?.unchanged ?? 0);
      if (result.rights_preserved) result.notices.push(reusedRights);
      journal
        .prepare("UPDATE batches SET report=?,view=?,selection=? WHERE run=?")
        .run(canonical(result), view, selection.canonical, run);
      journal
        .prepare("INSERT OR REPLACE INTO state VALUES('snapshot',?)")
        .run(manifest.sha256);
      journal
        .prepare("INSERT OR REPLACE INTO state VALUES('run',?)")
        .run(String(run));
      journal.exec("COMMIT");
    } catch (error) {
      journal.exec("ROLLBACK");
      throw error;
    }
    await syncDirectory(output);
    await options.checkpoint?.("journal-durable");
    return await finish(run!);
  } finally {
    try {
      stage?.close();
      journal?.close();
      await discardStage();
    } finally {
      await release();
    }
  }
}
