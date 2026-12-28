/**
 * Why a record of a stolen or transferred key does not count. The words come
 * from `model/cutoff.ts`. The facts come only from an answer of the home server
 * for the snapshot that the page shows. A failed read, a missing list entry or
 * an answer for another snapshot says nothing about a cutoff.
 */
import { applicableConversions } from "../../../../packages/core/src/browser.ts";
import { disclosure, el, link, p, text } from "../lib/dom.ts";
import { languageName, shortEvent } from "../lib/format.ts";
import { routes } from "../app/router.ts";
import {
  loadEnvelope,
  loadRecord,
  RequestError,
  type LoadedRecord,
} from "../data/api.ts";
import { cutoffLines, IGNORED, type CutoffFacts } from "../model/cutoff.ts";
import { plainText } from "../model/richtext.ts";
import type {
  DefinitionBody,
  Envelope,
  RafsiBody,
  Receipt,
  WordResponse,
} from "../model/types.ts";

/** The sentences as one note, with the skipped IDs of a notice, or null. */
export function cutoffNote(facts: CutoffFacts): HTMLElement | null {
  const lines = cutoffLines(facts);
  if (!lines.length) return null;
  const note = el("div", { class: "cutoff-note small" }, p(lines.join(" ")));
  if (lines[0] === IGNORED)
    note.append(
      el(
        "ul",
        { "aria-label": "Skipped IDs" },
        ...facts.ignoredSafe!.map((id) =>
          el(
            "li",
            {},
            link(id, routes.definition(id), {
              class: "fingerprint touch-link",
            }),
          ),
        ),
      ),
    );
  return note;
}

/**
 * What one receipt says about its record. The raw reason codes stay in a
 * disclosure. `explained` is true when the page already shows the note.
 */
export function receiptLines(
  receipt: Receipt,
  { header }: Envelope,
  explained = false,
): HTMLElement[] {
  const note = explained
    ? null
    : cutoffNote({
        action: header.action,
        issuer: header.issuer,
        reasons: receipt.reasons,
        body: receipt.body_status,
        ignoredSafe: receipt.ignored_safe,
      });
  return [
    note,
    p(
      `This server: admission ${receipt.admission}, interpretation ${receipt.interpretation}, body ${receipt.body_status}.`,
      "meta",
    ),
    receipt.reasons.length
      ? disclosure("Reason codes", () => p(receipt.reasons.join(", "), "meta"))
      : null,
  ].filter((node) => node !== null);
}

type CutoffReason = "outside_retained_history" | "cutoff_pending";
const REASONS: CutoffReason[] = ["outside_retained_history", "cutoff_pending"];
/** The list of this word answer that names the record, or null. */
export const cutoffOf = (word: WordResponse | null | undefined, id: string) =>
  REASONS.find((reason) => word?.[reason].includes(id)) ?? null;
/** Whether the word has records that a cutoff keeps from counting now. */
export const hasUncounted = (word: WordResponse) =>
  REASONS.some((reason) => word[reason].length > 0);

/** The body state of a verified record. A read that failed leaves it unknown. */
function bodyOf(record: LoadedRecord): CutoffFacts["body"] {
  if (record.body) return "present";
  if (!record.envelope.header.content) return "none";
  const cause = record.bodyCause;
  return cause instanceof RequestError &&
    cause.status === 404 &&
    cause.code === "missing"
    ? "missing"
    : "unknown";
}
/** The note for a record that the word answer of the page names. */
export const recordNote = (
  record: LoadedRecord,
  reason: CutoffReason,
  conversion = false,
) =>
  cutoffNote({
    action: record.envelope.header.action,
    issuer: record.envelope.header.issuer,
    reasons: [reason],
    body: bodyOf(record),
    conversion,
  })!;

/** The note for a record that the page has not read. */
export const unreadNote = (reason: CutoffReason) =>
  cutoffNote({ action: null, issuer: "", reasons: [reason], body: "unknown" })!;

/** One such record: its exact link, what it is, and why it does not count now. */
function uncountedRecord(
  id: string,
  reason: CutoffReason,
  snapshot: string,
  conversion: string | null = null,
): { node: HTMLElement; settled: Promise<void> } {
  const open = link(shortEvent(id), routes.definition(id), {
    class: "touch-link",
    title: id,
  });
  const about = el("p", {}, open);
  const node = el("div", { class: "excluded-record" }, about);
  let note = unreadNote(reason);
  node.append(note);
  const show = (record: LoadedRecord) => {
    const { action } = record.envelope.header;
    const definition = action.kind === "definition.publish";
    const body = record.body as DefinitionBody | RafsiBody | null;
    open.textContent = definition ? "Definition" : "Rafsi claim";
    if (definition) {
      about.append(text(` · ${languageName(String(action.language))}`, "meta"));
      const words = body ? plainText((body as DefinitionBody).text).trim() : "";
      if (words)
        about.append(
          text(` · ${words.length > 160 ? `${words.slice(0, 160)}…` : words}`),
        );
    } else if (body)
      about.append(
        text(" · "),
        el("span", { lang: "jbo", text: (body as RafsiBody).rafsi }),
      );
    const next = recordNote(
      record,
      reason,
      conversion !== null &&
        definition &&
        body !== null &&
        applicableConversions(body).some((name) => name === conversion),
    );
    note.replaceWith(next);
    note = next;
    if (bodyOf(record) === "unknown") unread();
  };
  const unread = () =>
    node.append(
      p("Could not load this record. Open its link to try again.", "meta"),
    );
  return { node, settled: loadRecord(id, snapshot).then(show, unread) };
}

/**
 * One section for each list of the word answer that names a record. A record
 * that waits can still count later, so its section says only that it waits.
 */
export const uncountedSections = (
  word: WordResponse,
  conversion: string | null,
): HTMLElement[] =>
  REASONS.filter((reason) => word[reason].length).map((reason) =>
    el(
      "section",
      { "aria-labelledby": reason, class: "excluded-records" },
      el("h2", {
        id: reason,
        class: "section",
        text:
          reason === "cutoff_pending"
            ? "Records that wait for a decision"
            : "Records that do not count",
      }),
      ...word[reason].map(
        (id) => uncountedRecord(id, reason, word.snapshot, conversion).node,
      ),
    ),
  );

/** The spelling that such records of a word give, when one can be read. */
export async function uncountedSpelling(
  word: WordResponse,
): Promise<string | null> {
  for (const id of REASONS.flatMap((reason) => word[reason])) {
    const record = await loadRecord(id, word.snapshot).catch(() => null);
    const body = record?.body as DefinitionBody | RafsiBody | null | undefined;
    if (body) return body.word.spelling;
  }
  return null;
}

/** Says beside "no definition" that the word still has records to read. */
export const uncounted = (word: WordResponse) =>
  (word.outside_retained_history.length
    ? " This word has records that do not count."
    : "") +
  (word.cutoff_pending.length
    ? " This word has records that wait for a decision."
    : "") +
  (hasUncounted(word) ? " Open the word to read them." : "");

/** Such claims of one rafsi pair. An unread header names no pair. */
export async function uncountedClaims(
  word: WordResponse,
  pair: string,
): Promise<HTMLElement[]> {
  const found = await Promise.all(
    REASONS.flatMap((reason) => word[reason].map((id) => ({ id, reason }))).map(
      async ({ id, reason }) => {
        const envelope = await loadEnvelope(id, word.snapshot).catch(
          () => null,
        );
        if (envelope?.header.action.assignment !== pair) return null;
        const { node, settled } = uncountedRecord(id, reason, word.snapshot);
        await settled;
        return node;
      },
    ),
  );
  return found.filter((node) => node !== null);
}
