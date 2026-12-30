/**
 * Why a record of a stolen or transferred key does not count. The words come
 * from `model/cutoff.ts`. The facts come only from an answer of the home server
 * for the snapshot that the page shows. A failed read, a missing list entry or
 * an answer for another snapshot says nothing about a cutoff.
 */
import { applicableConversions } from "../../../../packages/core/src/browser.ts";
import { disclosure, el, link, p, text } from "../lib/dom.ts";
import { languageName } from "../lib/format.ts";
import { routes } from "../app/router.ts";
import {
  getPreferredView,
  loadEnvelope,
  loadRecord,
  RequestError,
  type LoadedRecord,
} from "../data/api.ts";
import { cutoffLines, IGNORED, type CutoffFacts } from "../model/cutoff.ts";
import { plainText } from "../model/richtext.ts";
import type {
  DefinitionBody,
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
 * disclosure. The note is only for a page that has no other answer about the
 * record, and only if the receipt is for the view that the reader chose. The
 * page can hold less than the server, so a body that did not load is unknown.
 */
export function receiptLines(
  receipt: Receipt,
  record: LoadedRecord,
  alone: boolean,
  choice: string | null = getPreferredView(),
): HTMLElement[] {
  const { header } = record.envelope;
  const body = bodyOf(record);
  const note =
    alone && receipt.view === (choice ?? receipt.view)
      ? cutoffNote({
          action: header.action,
          issuer: header.issuer,
          reasons: receipt.reasons,
          body:
            body === "unknown" && receipt.body_status !== "present"
              ? receipt.body_status
              : body,
          ignoredSafe: receipt.ignored_safe,
        })
      : null;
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
const KINDS = ["definitions", "rafsi"] as const;
type Kind = (typeof KINDS)[number];
const NAMES: Record<Kind, string> = {
  definitions: "Definition",
  rafsi: "Rafsi claim",
};
/** The records of one list, definitions first. The answer names each kind. */
const recordsOf = (word: WordResponse, reason: CutoffReason) =>
  KINDS.flatMap((kind) => word[reason][kind].map((id) => ({ id, kind })));
/** The list of this word answer that names the record, or null. */
export const cutoffOf = (word: WordResponse | null | undefined, id: string) =>
  REASONS.find((reason) =>
    KINDS.some((kind) => word?.[reason][kind].includes(id)),
  ) ?? null;
/** Whether a cutoff keeps such a record of the word from counting now. */
export const hasUncounted = (word: WordResponse, kind: Kind) =>
  REASONS.some((reason) => word[reason][kind].length > 0);

/** The body state of a verified record. A read that failed leaves it unknown. */
function bodyOf(record: LoadedRecord): CutoffFacts["body"] {
  if (record.body) return "present";
  if (!record.envelope.header.content) return "none";
  const cause = record.bodyCause;
  if (cause instanceof RequestError && cause.code === "withheld")
    return "withheld";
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
  { id, kind }: { id: string; kind: Kind },
  reason: CutoffReason,
  snapshot: string,
  conversion: string | null = null,
): { node: HTMLElement; settled: Promise<void> } {
  const open = link(NAMES[kind], routes.definition(id), {
    class: "touch-link",
    title: id,
  });
  const about = el("p", {}, open);
  const node = el("div", { class: "excluded-record" }, about);
  let note = unreadNote(reason);
  node.append(note);
  const show = (record: LoadedRecord) => {
    const { action } = record.envelope.header;
    const definition = kind === "definitions";
    const body = record.body as DefinitionBody | RafsiBody | null;
    if (definition) {
      about.append(text(` · ${languageName(String(action.language))}`, "meta"));
      const words = body ? plainText((body as DefinitionBody).text).trim() : "";
      // Cut between characters, so that no half of one is left.
      const characters = [...words];
      if (words)
        about.append(
          text(
            ` · ${characters.length > 160 ? `${characters.slice(0, 160).join("")}…` : words}`,
          ),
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
  REASONS.filter((reason) => recordsOf(word, reason).length).map((reason) =>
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
      ...recordsOf(word, reason).map(
        (item) => uncountedRecord(item, reason, word.snapshot, conversion).node,
      ),
    ),
  );

/** The spelling that such records of a word give, when one can be read. */
export async function uncountedSpelling(
  word: WordResponse,
): Promise<string | null> {
  for (const { id } of REASONS.flatMap((reason) => recordsOf(word, reason))) {
    const record = await loadRecord(id, word.snapshot).catch(() => null);
    const body = record?.body as DefinitionBody | RafsiBody | null | undefined;
    if (body) return body.word.spelling;
  }
  return null;
}

/** Says beside "no definition" that the word still has records to read. */
export const uncounted = (word: WordResponse) =>
  (recordsOf(word, "outside_retained_history").length
    ? " This word has records that do not count."
    : "") +
  (recordsOf(word, "cutoff_pending").length
    ? " This word has records that wait for a decision."
    : "") +
  (KINDS.some((kind) => hasUncounted(word, kind))
    ? " Open the word to read them."
    : "");

/** Such claims of one rafsi pair. An unread header names no pair. */
export async function uncountedClaims(
  word: WordResponse,
  pair: string,
): Promise<HTMLElement[]> {
  const found = await Promise.all(
    REASONS.flatMap((reason) =>
      word[reason].rafsi.map((id) => ({ id, reason })),
    ).map(async ({ id, reason }) => {
      const envelope = await loadEnvelope(id, word.snapshot).catch(() => null);
      if (envelope?.header.action.assignment !== pair) return null;
      const { node, settled } = uncountedRecord(
        { id, kind: "rafsi" },
        reason,
        word.snapshot,
      );
      await settled;
      return node;
    }),
  );
  return found.filter((node) => node !== null);
}

export function definitionExclusion(word: WordResponse | null, id: string) {
  if (!word || word.definitions.includes(id)) return;
  const cutoff = cutoffOf(word, id);
  return cutoff === "outside_retained_history" ? "This definition has no rank."
    : cutoff === "cutoff_pending" ? "The cutoff for this definition is still pending."
    : "This definition has no rank in this view and snapshot.";
}
