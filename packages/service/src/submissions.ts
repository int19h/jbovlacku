import { canonicalize, contentHash, utf8 } from "../../core/src/index.ts";

/** One local fact that a qualifying event first arrived through the public write route. */
export interface SubmissionFact {
  event: string;
  admitted_at: number;
  server: string;
}

/** One stored row. The number is the local arrival order. */
export interface SubmissionRow extends SubmissionFact {
  number: number;
}

/** One page shows this many matching rows. */
export const RECENT_PAGE = 20;
/** One page examines this many rows. */
export const RECENT_EXAMINE = 100;

/** Indexed range read. The first page uses the same plan with a fixed upper bound. */
export const RECENT_RANGE_SQL =
  "SELECT number, event, admitted_at, server FROM submissions WHERE number < ? ORDER BY number DESC LIMIT ?";
export const RECENT_HEAD_SQL =
  "SELECT number, event, admitted_at, server FROM submissions WHERE number < 9223372036854775807 ORDER BY number DESC LIMIT ?";
/** Rows at or below a captured list number, in admission order. */
export const SUBMISSION_EXPORT_SQL =
  "SELECT number, event, admitted_at, server FROM submissions WHERE number <= ? ORDER BY number ASC";

const SERVER_ID = /^[\x21-\x7e]{1,128}$/;
const EVENT_ID = /^jve1:[0-9a-f]{64}$/;

const RETIRED_STATUS = new Set([
  "deprecated",
  "conflicted",
  "uncertain",
  "unavailable",
]);

export class RetainedBodyError extends Error {
  constructor(public event: string) {
    super("Retained body is unavailable.");
  }
}

/** Fields the route accepts. Repeated and unknown names fail before the cursor. */
export function recentRequest(params: URLSearchParams):
  | {
      ok: true;
      retired: boolean;
      cursor: { digest: string; number: number } | null;
    }
  | { ok: false; status: number; code: string; message: string } {
  const keys = [...params.keys()];
  if (keys.length !== new Set(keys).size)
    return {
      ok: false,
      status: 400,
      code: "query",
      message: "The recent list accepts each parameter once.",
    };
  for (const key of keys)
    if (key !== "retired" && key !== "after")
      return {
        ok: false,
        status: 400,
        code: "query",
        message: "The recent list accepts only retired and after.",
      };
  const retiredFlag = params.get("retired");
  if (retiredFlag !== null && retiredFlag !== "1")
    return {
      ok: false,
      status: 400,
      code: "retired",
      message: "retired must be 1 when present.",
    };
  const after = params.get("after");
  if (after === null) return { ok: true, retired: retiredFlag === "1", cursor: null };
  const match = /^([0-9a-f]{64})\.([1-9][0-9]*)$/.exec(after);
  const number = match ? Number(match[2]) : Number.NaN;
  if (!match || !Number.isSafeInteger(number) || String(number) !== match[2])
    return {
      ok: false,
      status: 400,
      code: "bad_cursor",
      message: "Recent cursor is invalid.",
    };
  return {
    ok: true,
    retired: retiredFlag === "1",
    cursor: { digest: match[1], number },
  };
}

/** Cursor binding. The digest covers the route, snapshot, view, filter and list number. */
export function recentBinding(
  snapshot: string,
  view: string,
  retired: boolean,
  number: number,
) {
  return { route: "recent-v1", snapshot, view, retired, number };
}

/** Whether this completed snapshot shows the row. The check does not read a body. */
export function submissionVisible(
  event: { body_hash: string | null } | undefined,
  receipt: { interpretation: string; body: string } | undefined,
  publication:
    | {
        kind: string;
        content_available: boolean;
        eligible: string;
        status: string;
      }
    | undefined,
  retired: boolean,
): boolean {
  if (!event || event.body_hash === null) return false;
  if (!receipt || receipt.interpretation !== "effective") return false;
  if (receipt.body.startsWith("invalid")) return false;
  if (!publication || !publication.content_available) return false;
  if (
    publication.kind !== "definition.publish" &&
    publication.kind !== "rafsi.publish"
  )
    return false;
  if (
    publication.status !== "active" &&
    !(retired && RETIRED_STATUS.has(publication.status))
  )
    return false;
  return (
    publication.kind !== "definition.publish" || publication.eligible === "eligible"
  );
}

export interface RecentItem {
  event: string;
  kind: "definition" | "revision" | "rafsi";
  spelling: string;
  language: string | null;
  rafsi: string | null;
  issuer: string;
  status: "active" | "deprecated" | "conflicted" | "uncertain" | "unavailable";
  admitted_at: number;
  server: string;
}

/** Build one answer row from the retained body. A missing spelling is a storage failure. */
export function recentItem(
  row: SubmissionRow,
  header: { issuer: string; action: Record<string, unknown> },
  status: string,
  inspected: { availability: string; body?: unknown },
): RecentItem {
  const body =
    inspected.availability === "valid" &&
    inspected.body &&
    typeof inspected.body === "object"
      ? (inspected.body as Record<string, unknown>)
      : null;
  const word = body?.word as { spelling?: unknown } | undefined;
  const spelling = word?.spelling;
  const known = RETIRED_STATUS.has(status) || status === "active";
  if (!body || typeof spelling !== "string" || spelling.length === 0 || !known)
    throw new RetainedBodyError(row.event);
  const action = header.action;
  let kind: RecentItem["kind"];
  let language: string | null;
  let rafsi: string | null;
  if (action.kind === "rafsi.publish") {
    if (typeof body.rafsi !== "string" || body.rafsi.length === 0)
      throw new RetainedBodyError(row.event);
    kind = "rafsi";
    language = null;
    rafsi = body.rafsi;
  } else {
    if (typeof body.language !== "string" || body.language.length === 0)
      throw new RetainedBodyError(row.event);
    const parents = action.parents;
    kind = Array.isArray(parents) && parents.length > 0 ? "revision" : "definition";
    language = body.language;
    rafsi = null;
  }
  return {
    event: row.event,
    kind,
    spelling,
    language,
    rafsi,
    issuer: header.issuer,
    status: status as RecentItem["status"],
    admitted_at: row.admitted_at,
    server: row.server,
  };
}

/**
 * Walk newest first. Stop at 20 visible rows or 100 examined rows.
 * Read only the rows this page can still accept, then one extra row when a limit stops the page.
 */
export async function collectRecent<T>(
  read: (below: number | null, limit: number) => Promise<SubmissionRow[]>,
  below: number | null,
  accept: (row: SubmissionRow) => boolean,
  load: (row: SubmissionRow) => Promise<T>,
): Promise<{ items: T[]; next: number | null }> {
  const items: T[] = [];
  let examined = 0;
  let seek = below;
  let last: number | null = null;
  while (examined < RECENT_EXAMINE && items.length < RECENT_PAGE) {
    const need = Math.min(RECENT_EXAMINE - examined, RECENT_PAGE - items.length);
    const batch = await read(seek, need);
    if (batch.length === 0) return { items, next: null };
    for (const row of batch) {
      if (items.length === RECENT_PAGE) break;
      examined += 1;
      last = row.number;
      if (accept(row)) items.push(await load(row));
    }
    seek = last;
    if (batch.length < need) return { items, next: null };
  }
  const more = await read(last, 1);
  return { items, next: more.length > 0 && last !== null ? last : null };
}

/** Native definitions and rafsi claims qualify. The kind is derived again at read time. */
export function isSubmissionAction(
  header: { action?: Record<string, unknown> },
  actionValid: boolean,
): boolean {
  const action = header.action;
  if (!actionValid || action?.origin !== "native") return false;
  if (action.kind === "rafsi.publish") return true;
  return action.kind === "definition.publish" && Array.isArray(action.parents);
}

/** Versioned submission log. The digest covers version, count and rows. */
export interface SubmissionMember {
  version: 1;
  count: number;
  digest: string;
  rows: SubmissionRow[];
}

export class SubmissionMemberError extends Error {
  constructor(
    readonly code:
      | "version"
      | "missing"
      | "damaged"
      | "duplicate"
      | "disordered"
      | "dangling"
      | "action"
      | "time"
      | "server"
      | "occupied",
  ) {
    super(
      code === "occupied"
        ? "The submission log is not empty."
        : code === "dangling"
          ? "A submission event is not in the restored set."
          : code === "action"
            ? "A submission event is not a qualifying action."
            : code === "damaged"
              ? "The submission member digest does not match."
              : code === "time"
                ? "A submission time is not valid."
                : code === "server"
                  ? "A submission server is not valid."
                  : code === "duplicate"
                    ? "The submission member repeats a number or an event."
                    : code === "disordered"
                      ? "Submission numbers are not in increasing order."
                      : code === "version"
                        ? "The submission member version is not supported."
                        : "The submission member is missing a field.",
    );
  }
}

function copyRow(row: SubmissionRow): SubmissionRow {
  return {
    number: row.number,
    event: row.event,
    admitted_at: row.admitted_at,
    server: row.server,
  };
}

/** Integrity of the member body. The digest field itself stays outside this value. */
export function submissionDigest(rows: readonly SubmissionRow[]): string {
  return contentHash(
    utf8(
      canonicalize(
        utf8(
          JSON.stringify({
            version: 1,
            count: rows.length,
            rows: rows.map(copyRow),
          }),
        ),
      ),
    ),
  );
}

function memberError(code: SubmissionMemberError["code"]): never {
  throw new SubmissionMemberError(code);
}

function parseRow(value: unknown): SubmissionRow {
  if (!value || typeof value !== "object" || Array.isArray(value))
    memberError("missing");
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(",") !== "admitted_at,event,number,server")
    memberError("missing");
  if (
    !Number.isSafeInteger(row.number) ||
    typeof row.event !== "string" ||
    !Number.isSafeInteger(row.admitted_at) ||
    typeof row.server !== "string"
  )
    memberError("missing");
  return copyRow(row as unknown as SubmissionRow);
}

function assertRows(rows: readonly SubmissionRow[]) {
  const events = new Set<string>();
  const numbers = new Set<number>();
  let previous = 0;
  for (const row of rows) {
    if (row.number < 1 || !EVENT_ID.test(row.event)) memberError("missing");
    if (row.admitted_at < 0) memberError("time");
    if (!SERVER_ID.test(row.server)) memberError("server");
    if (numbers.has(row.number) || events.has(row.event)) memberError("duplicate");
    if (row.number <= previous) memberError("disordered");
    numbers.add(row.number);
    events.add(row.event);
    previous = row.number;
  }
}

/** Check the member. Return the rows in stored order. */
export function parseSubmissionMember(value: unknown): SubmissionRow[] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    memberError("missing");
  const member = value as Record<string, unknown>;
  if (Object.keys(member).sort().join(",") !== "count,digest,rows,version")
    memberError("missing");
  if (member.version !== 1) memberError("version");
  if (!Array.isArray(member.rows) || member.count !== member.rows.length)
    memberError("missing");
  const rows = member.rows.map(parseRow);
  if (typeof member.digest !== "string" || member.digest !== submissionDigest(rows))
    memberError("damaged");
  assertRows(rows);
  return rows;
}

/** Build a member from rows that already passed the same checks. */
export function submissionMember(rows: readonly SubmissionRow[]): SubmissionMember {
  const copy = rows.map(copyRow);
  assertRows(copy);
  return {
    version: 1,
    count: copy.length,
    digest: submissionDigest(copy),
    rows: copy,
  };
}
