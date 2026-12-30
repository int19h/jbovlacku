import { canonicalize, contentHash, utf8 } from "../../core/src/index.ts";
import type { Evaluation } from "../../core/src/state-export.ts";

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
  "SELECT number, event, admitted_at, server FROM submissions WHERE number > 0 ORDER BY number DESC LIMIT ?";
/** Every stored row, in admission order. A bare sort scans this table. */
export const SUBMISSION_EXPORT_SQL =
  "SELECT number, event, admitted_at, server FROM submissions WHERE number > 0 ORDER BY number ASC";

/** Printable ASCII, 1 to 128 characters, with no space. */
export const SERVER_NAME = /^[\x21-\x7e]{1,128}$/;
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

/** The list number, when `after` is present. Unknown names are ignored. */
export function recentRequest(params: URLSearchParams):
  | {
      ok: true;
      retired: boolean;
      newWords: boolean;
      unreviewed: boolean;
      after: number | null;
    }
  | { ok: false; status: number; code: string; message: string } {
  const filters = {
    retired: params.get("retired") === "1",
    newWords: params.get("new") === "1",
    unreviewed: params.get("unreviewed") === "1",
  };
  const after = params.get("after");
  if (after === null) return { ok: true, ...filters, after: null };
  const number = Number(after);
  if (!/^[1-9][0-9]*$/.test(after) || !Number.isSafeInteger(number))
    return {
      ok: false,
      status: 400,
      code: "bad_cursor",
      message: "Recent cursor is invalid.",
    };
  return { ok: true, ...filters, after: number };
}

/** The site view resolves judgments by person, before score weights apply. */
export function reviewedByOthers(
  evaluation: Evaluation,
  event: string,
  issuer: string,
): boolean {
  const author = evaluation.lifecycle.key_actor[issuer] ?? issuer;
  const judgments = evaluation.judgments as
    | Record<string, Record<string, unknown>>
    | null;
  const current = judgments?.[event];
  for (const actor in current)
    if (actor !== author && (current[actor] === "bless" || current[actor] === "curse"))
      return true;
  return false;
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
  accept: (row: SubmissionRow) => boolean | Promise<boolean>,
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
      if (await accept(row)) items.push(await load(row));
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
  constructor() {
    super("The submission member cannot be restored.");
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

function badMember(): never {
  throw new SubmissionMemberError();
}

/** Check the member. Return the rows in stored order. */
export function parseSubmissionMember(value: unknown): SubmissionRow[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) badMember();
  const member = value as Record<string, unknown>;
  if (
    Object.keys(member).sort().join(",") !== "count,digest,rows,version" ||
    member.version !== 1 ||
    !Array.isArray(member.rows) ||
    member.count !== member.rows.length
  )
    badMember();
  const rows: SubmissionRow[] = [];
  const events = new Set<string>();
  let previous = 0;
  for (const entry of member.rows) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) badMember();
    const row = entry as Record<string, unknown>;
    if (Object.keys(row).sort().join(",") !== "admitted_at,event,number,server")
      badMember();
    if (
      typeof row.number !== "number" ||
      !Number.isSafeInteger(row.number) ||
      row.number < 1 ||
      row.number <= previous ||
      typeof row.event !== "string" ||
      !EVENT_ID.test(row.event) ||
      events.has(row.event) ||
      typeof row.admitted_at !== "number" ||
      !Number.isSafeInteger(row.admitted_at) ||
      row.admitted_at < 0 ||
      typeof row.server !== "string" ||
      !SERVER_NAME.test(row.server)
    )
      badMember();
    previous = row.number;
    events.add(row.event);
    rows.push(copyRow(row as unknown as SubmissionRow));
  }
  if (typeof member.digest !== "string" || member.digest !== submissionDigest(rows))
    badMember();
  return rows;
}

/** Build a member from stored rows. */
export function submissionMember(rows: readonly SubmissionRow[]): SubmissionMember {
  const copy = rows.map(copyRow);
  return {
    version: 1,
    count: copy.length,
    digest: submissionDigest(copy),
    rows: copy,
  };
}
