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
import {
  cutoffLines,
  EXCLUDED,
  IGNORED,
  type CutoffFacts,
} from "../model/cutoff.ts";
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

/** Whether this word answer names the record as cut off. */
export const cutOff = (word: WordResponse | null | undefined, id: string) =>
  word?.outside_retained_history.includes(id) ?? false;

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
/** The note for a record that the word answer of the page names as cut off. */
export const excludedNote = (record: LoadedRecord, conversion = false) =>
  cutoffNote({
    action: record.envelope.header.action,
    issuer: record.envelope.header.issuer,
    reasons: ["outside_retained_history"],
    body: bodyOf(record),
    conversion,
  })!;

/** Beside a link to a cut-off record that the page has not read. */
export const excludedLink = () => p(EXCLUDED, "cutoff-note meta");

/** One cut-off record: its exact link, what it is, and why it does not count. */
export function excludedRecord(
  id: string,
  snapshot: string,
  conversion: string | null = null,
): { node: HTMLElement; settled: Promise<void> } {
  const open = link(shortEvent(id), routes.definition(id), {
    class: "touch-link",
    title: id,
  });
  const about = el("p", {}, open);
  const node = el("div", { class: "excluded-record" }, about);
  let note: HTMLElement = el(
    "div",
    { class: "cutoff-note small" },
    p(EXCLUDED),
  );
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
    const next = excludedNote(
      record,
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

/** The records of a word that a cutoff leaves without a rank or a count. */
export function excludedSection(
  ids: readonly string[],
  snapshot: string,
  conversion: string | null,
): HTMLElement {
  return el(
    "section",
    { "aria-labelledby": "excluded-h", class: "excluded-records" },
    el("h2", {
      id: "excluded-h",
      class: "section",
      text: "Records that do not count",
    }),
    ...ids.map((id) => excludedRecord(id, snapshot, conversion).node),
  );
}

/** The spelling that the cut-off records of a word give, when one can be read. */
export async function excludedSpelling(
  ids: readonly string[],
  snapshot: string,
): Promise<string | null> {
  for (const id of ids) {
    const record = await loadRecord(id, snapshot).catch(() => null);
    const body = record?.body as DefinitionBody | RafsiBody | null | undefined;
    if (body) return body.word.spelling;
  }
  return null;
}

/** Says beside "no definition" that the word still has records to read. */
export const uncounted = (word: WordResponse) =>
  word.outside_retained_history.length
    ? " This word has records that no longer count. Open the word to read them."
    : "";

/** The cut-off claims of one rafsi pair. An unread header names no pair. */
export async function excludedClaims(
  word: WordResponse,
  pair: string,
): Promise<HTMLElement[]> {
  const found = await Promise.all(
    word.outside_retained_history.map(async (id) => {
      const envelope = await loadEnvelope(id, word.snapshot).catch(() => null);
      if (envelope?.header.action.assignment !== pair) return null;
      const { node, settled } = excludedRecord(id, word.snapshot);
      await settled;
      return node;
    }),
  );
  return found.filter((node) => node !== null);
}
