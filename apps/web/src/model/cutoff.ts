/**
 * The plain words for a record that a key transfer or a compromise notice
 * touches. This is the only place that maps the reason codes to them.
 */
import type { Receipt } from "./types.ts";

export const EXCLUDED =
  "This record falls outside the history kept after a key transfer or a compromise notice.";
const DEFINITION =
  "You can still read this definition and its reviews. It has no rank.";
const CLAIM =
  "You can still read this claim. It does not count toward the rafsi assignment.";
const CONVERSION =
  "The source definition has no rank, so this conversion has no rank.";
const MISSING = "The body of this record is unavailable.";
const PENDING =
  "The server needs more records to decide which history to keep.";
export const IGNORED =
  "This notice took effect. It skipped the listed IDs because they do not belong to the history leading to this notice.";
const NOTHING_KEPT = "No record from this key keeps its authority.";
const SELF_TRANSFER =
  "Choose a different key. A key cannot take over from itself.";

export interface CutoffFacts {
  /** The signed action, or null while the record has not been read. */
  action: ({ kind: string } & Record<string, unknown>) | null;
  issuer: string;
  /** The reasons in the server's answer about this record. */
  reasons: readonly string[];
  /** Whether a reader can open the body. `unknown` promises nothing. */
  body: Receipt["body_status"] | "unknown";
  ignoredSafe?: readonly string[];
  /** The page shows a place conversion of this definition. */
  conversion?: boolean;
}

/** The sentences for one record, or none when no cutoff touches it. */
export function cutoffLines(facts: CutoffFacts): string[] {
  const { action, reasons, body } = facts;
  const has = (reason: string) => reasons.includes(reason);
  if (has("outside_retained_history")) {
    if (body === "missing" || body === "invalid" || body === "withheld")
      return [EXCLUDED, MISSING];
    if (body !== "present") return [EXCLUDED];
    if (action?.kind === "definition.publish")
      return [EXCLUDED, facts.conversion ? CONVERSION : DEFINITION];
    return action?.kind === "rafsi.publish" ? [EXCLUDED, CLAIM] : [EXCLUDED];
  }
  if (
    has("cutoff_pending") ||
    (action?.kind === "identity.compromise" && has("own_history_pending"))
  )
    return [PENDING];
  if (
    action?.kind === "identity.transfer" &&
    action.successor === facts.issuer &&
    has("invalid_action")
  )
    return [SELF_TRANSFER];
  const ignored = facts.ignoredSafe ?? [];
  if (!has("safe_entries_ignored") || !ignored.length) return [];
  const safe = action?.safe;
  return Array.isArray(safe) && safe.length === ignored.length
    ? [IGNORED, NOTHING_KEPT]
    : [IGNORED];
}
