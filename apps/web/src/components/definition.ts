/**
 * The definition block used by the word page, the definition page, and the
 * publish preview. It renders interpreted fields and keeps the original signed record.
 */
import {
  inlineProse,
  el,
  link,
  p,
  text,
  disclosure,
  append,
  button,
} from "../lib/dom.ts";
import {
  plural,
  fingerprintText,
  senseSuffix,
  shownValue,
} from "../lib/format.ts";
import {
  countNodes,
  renderRichText,
  richTextToText,
  plainText,
  visibleJson,
} from "../model/richtext.ts";
import type {
  DefinitionBody,
  Envelope,
  Place,
  RichText,
  ScoreRecord,
  SourceReference,
  Calculation,
  WordResponse,
} from "../model/types.ts";
import { attribution, identityLink, pinnedIdentity } from "./attribution.ts";
import { scoreSlot, type ScoreSlot } from "./judgment.ts";
import type { PersonalScoresNote, ViewScores } from "./localview.ts";
import { definitionTarget } from "./choice-description.ts";
import { definitionStatus } from "./status.ts";
import { cutoffOf, recordNote, unreadNote } from "./cutoff.ts";
import type { App } from "../app/context.ts";
import { routes, type RenderContext } from "../app/router.ts";
import { isZeiCompound } from "../model/builders.ts";
import type { LoadedRecord } from "../data/api.ts";
import { stripAcuteAccents } from "../../../../packages/core/src/browser.ts";

export type ConvertedContent = Pick<DefinitionBody,
  "word" | "language" | "text" | "frame" | "operands" | "glosses" | "notes">;

export interface DefinitionBlockOptions {
  converted?: {
    descriptor: import("../../../../packages/core/src/browser.ts").VirtualDescriptor;
    snapshot: string;
    content: ConvertedContent;
    id: string;
    word: string;
    view: string;
    place: number;
  };
  score: ScoreRecord | null;
  unavailable: boolean;
  personal?: boolean;
  reason?: string;
  status?: string;
  noRank?: string;
  calculation?: Calculation | null;
  secondary?: boolean;
  /** Known revisions of this definition, as loaded records. */
  revisions?: LoadedRecord<DefinitionBody>[];
  word?: WordResponse | null;
  scrollToSource?: boolean;
  /** The page of a full card. The card then shows its status and actions. */
  context?: RenderContext;
  onChange?: () => void;
  /** Preview mode hides judgment and tools. */
  preview?: boolean;
  /** Omits the score-details disclosure until scores are known; an update adds it. */
  deferScoreDetails?: boolean;
  placeAnchorPrefix?: string;
  /**
   * When false, the byline does not read the author profile. The word page
   * reads authors in the order of the word.
   */
  resolveAuthor?: boolean;
}
export function glossNodes(gloss: Place["glosses"][number]): Node[] {
  const nodes: Node[] = [el("bdi", { lang: gloss.language, text: shownValue(gloss.text) })];
  if (gloss.sense !== null)
    nodes.push(...(gloss.sense.trim()
      ? [text(" ("), el("bdi", { lang: gloss.language, text: gloss.sense }), text(")")]
      : [text(` ${shownValue(gloss.sense)}`)]));
  return nodes;
}
export function placeGloss(place: Place, language: string): string | null {
  const gloss =
    place.glosses.find((g) => g.language === language) ?? place.glosses[0];
  if (gloss) return gloss.text;
  const description = plainText(place.description).trim();
  return description || null;
}
export function placeStrip(
  body: ConvertedContent,
  id: string,
  options: { revise?: string | null; prefix?: string } = {},
): HTMLElement | null {
  const frame = body.frame;
  if (!frame) return null;
  const prefix = options.prefix ?? `place-${id.slice(5, 13)}-`;
  const strip = el("div", { class: "place-strip", id: `${prefix}strip` });
  let missing = false;
  for (const place of frame.places) {
    const gloss = place.glosses.find((g) => g.language === body.language) ?? place.glosses[0];
    const label = gloss ? shownValue(gloss.text) : plainText(place.description).trim() || null;
    if (!label) missing = true;
    const item = el("span", { id: `${prefix}${place.index}` });
    const marker = el("span", {
      class: place.index > 20 ? "pl badge" : "pl",
      "aria-hidden": "true",
      text: String(place.index),
    });
    item.append(
      marker,
      el("span", { class: "sr", text: `place ${place.index}: ` }),
      label ? el("bdi", { lang: gloss?.language ?? body.language, text: label }) : text("no description", "meta"),
    );
    strip.append(item);
  }
  if (frame.arity.mode === "variadic" && frame.tail) {
    const tail = plainText(frame.tail.description);
    strip.append(el("span", { class: "meta" },
      text(`places ${frame.tail.from} and on: `),
      tail ? el("bdi", { lang: body.language, text: tail }) : text("repeated"),
    ));
  }
  if (!frame.places.length && frame.arity.mode === "context")
    strip.append(text("places depend on context", "meta"));
  if (
    !frame.places.length &&
    frame.arity.mode === "fixed" &&
    frame.arity.count === 0
  )
    strip.append(text("no places", "meta"));
  if (missing && options.revise)
    strip.append(link("Add descriptions", options.revise, { class: "tail" }));
  return strip;
}
export function sourceDisclosureBody(
  envelope: Envelope,
  body: DefinitionBody | null,
): Node[] {
  const nodes: Node[] = [];
  const legacy = body?.legacy as Record<string, any> | null;
  if (legacy) {
    const attributionLine = legacy.attribution ?? {};
    const account = attributionLine.author_account;
    nodes.push(
      p(
        `Imported from ${legacy.source}${account && Number.isSafeInteger(account.account) ? `, account ${account.account}` : ""}. Source record ${legacy.record?.kind ?? ""} ${legacy.record?.id ?? ""}. Position ${legacy.locator ?? "unknown"}.`,
        "small",
      ),
    );
    if (typeof attributionLine.author === "string")
      nodes.push(p(`Source author: ${attributionLine.author}.`, "small"));
    if (typeof attributionLine.editor === "string")
      nodes.push(p(`Source editor: ${attributionLine.editor}.`, "small"));
    if (account?.evidence?.kind)
      nodes.push(p(`Account evidence: ${account.evidence.kind}.`, "small"));
    const dates = attributionLine.dates ?? {};
    for (const [label, value] of Object.entries(dates))
      if (typeof value === "string")
        nodes.push(p(`Source ${label}: ${value}`, "meta"));
    const original =
      legacy.original?.definitions?.definition ??
      legacy.original?.definition ??
      legacy.original?.text;
    if (typeof original === "string") {
      const code = el("code", { text: original });
      nodes.push(el("p", { class: "small" }, text("Original text: "), code));
    }
    nodes.push(
      el(
        "p",
        { class: "small" },
        text("Importer: "),
        identityLink(envelope.header.issuer),
      ),
    );
    nodes.push(
      p(
        `Source snapshot ${legacy.snapshot}. Extraction ${legacy.extraction}.`,
        "meta",
      ),
    );
    nodes.push(
      disclosure("Original source author, account, and import evidence", () =>
        el("pre", { class: "json", text: visibleJson(legacy) }),
      ),
    );
  } else {
    nodes.push(
      el(
        "p",
        { class: "small" },
        inlineProse(
          "The signer link is part of the native publication attribution sentence.",
          text("Native publication signed by "),
          identityLink(envelope.header.issuer),
          text("."),
        ),
      ),
    );
  }
  if (body) {
    const rights = el("p", { class: "small" }, text(`Rights: ${body.license.expression}`));
    if (body.license.attribution)
      rights.append(text(" · "), el("bdi", { text: shownValue(body.license.attribution) }));
    nodes.push(rights);
    if (body.license.url)
      nodes.push(
        el(
          "p",
          { class: "meta" },
          link(body.license.url, body.license.url, {
            class: "touch-link",
            rel: "noopener noreferrer",
            target: "_blank",
          }),
        ),
      );
    const sources = sourcesList(body);
    if (sources) nodes.push(el("p", { class: "small", text: "Sources" }), sources);
  }
  return nodes;
}
/** The source list shared by the full card and the preview: label, address,
 * event ID, and locator. It reads no server record. */
export function sourcesList(body: DefinitionBody): HTMLElement | null {
  if (!body.sources.length) return null;
  const list = el("ul", { class: "small" });
  for (const source of body.sources)
    list.append(el("li", {}, ...sourceNodes(source)));
  return list;
}
function sourceNodes(source: SourceReference): Node[] {
  const nodes: Node[] = [el("bdi", { text: shownValue(source.label) })];
  if (source.url)
    nodes.push(
      text(" "),
      el(
        "bdi",
        { class: "source-address" },
        link(source.url, source.url, {
          class: "touch-link",
          rel: "noopener noreferrer",
          target: "_blank",
        }),
      ),
    );
  if (source.event)
    nodes.push(
      text(" "),
      link(source.event, routes.definition(source.event), {
        class: "touch-link",
      }),
    );
  if (source.locator !== null)
    nodes.push(text(" · "), el("bdi", { text: shownValue(source.locator) }));
  return nodes;
}
export function historyBody(
  envelope: Envelope,
  revisions: LoadedRecord<DefinitionBody>[] | undefined,
  word?: WordResponse | null,
): Node[] {
  const nodes: Node[] = [];
  const parentNote = (parent: string) => {
    const reason = cutoffOf(word, parent);
    return reason && unreadNote(reason);
  };
  const parents =
    (envelope.header.action.parents as string[] | undefined) ?? [];
  nodes.push(
    el(
      "p",
      { class: "small" },
      text("Permanent record "),
      link(envelope.id, routes.definition(envelope.id), {
        class: "fingerprint touch-link",
      }),
    ),
  );
  if (parents.length) {
    const list = el("ul", { class: "small" });
    for (const parent of parents)
      list.append(
        el(
          "li",
          {},
          text("Revises "),
          link(parent, routes.definition(parent), {
            class: "fingerprint touch-link",
          }),
          parentNote(parent),
        ),
      );
    nodes.push(list);
  } else nodes.push(p("No parent revision.", "small"));
  const children = (revisions ?? []).filter((r) =>
    ((r.envelope.header.action.parents as string[]) ?? []).includes(
      envelope.id,
    ),
  );
  if (children.length) {
    const list = el("ul", { class: "small" });
    list.dataset.revisions = "true";
    for (const child of children) list.append(revisionItem(child));
    nodes.push(list);
  }
  nodes.push(
    p(
      `Issuer ${fingerprintText(envelope.header.issuer)}. Signed headers carry no creation date.`,
      "meta",
    ),
  );
  return nodes;
}
function revisionNotice(
  issuer: string,
  child: LoadedRecord<DefinitionBody>,
  parentId: string,
  snapshot: string | undefined,
  owner?: AbortSignal,
): HTMLElement {
  const notice = el("div", { class: "revision-notice" });
  const same = child.envelope.header.issuer === issuer;
  const authorNote = text(same ? ", the author." : ", a different key.");
  if (!same && snapshot) {
    void Promise.all([
      pinnedIdentity(issuer, snapshot, undefined, owner),
      pinnedIdentity(child.envelope.header.issuer, snapshot, undefined, owner),
    ])
      .then(([original, revision]) => {
        if (
          original.snapshot !== snapshot ||
          revision.snapshot !== snapshot ||
          original.suspended ||
          revision.suspended
        )
          return;
        if (original.actor === revision.actor)
          authorNote.textContent =
            ", the author through accepted key continuity.";
      })
      .catch(() => {});
  }
  notice.append(
    el(
      "span",
      {},
      text("Revision proposed by "),
      identityLink(child.envelope.header.issuer),
      authorNote,
    ),
    link(
      "Compare",
      `${routes.definition(child.envelope.id)}?compare=${encodeURIComponent(parentId)}`,
    ),
  );
  return notice;
}
function revisionItem(child: LoadedRecord<DefinitionBody>): HTMLElement {
  return el(
    "li",
    {},
    text("Revision proposed by "),
    identityLink(child.envelope.header.issuer),
    text(": "),
    link(child.envelope.id, routes.definition(child.envelope.id), {
      class: "fingerprint touch-link",
    }),
  );
}
function sameHref(anchor: HTMLAnchorElement, href: string) {
  return anchor.getAttribute("href") === href;
}
/**
 * Adds Compare and History links for revisions that arrived after the card
 * was drawn. Existing nodes stay, including an open History and a selection.
 */
export function refreshRevisionLinks(
  article: HTMLElement,
  record: LoadedRecord<DefinitionBody>,
  revisions: LoadedRecord<DefinitionBody>[] | undefined,
  snapshot: string | undefined,
  owner?: AbortSignal,
) {
  const id = record.envelope.id;
  const children = (revisions ?? []).filter((item) =>
    ((item.envelope.header.action.parents as string[]) ?? []).includes(id),
  );
  const tools = article.querySelector(":scope > .tools");
  if (!tools) return;
  for (const child of children) {
    const compareHref = `${routes.definition(child.envelope.id)}?compare=${encodeURIComponent(id)}`;
    const present = [...article.querySelectorAll("a")].some((anchor) =>
      sameHref(anchor, compareHref),
    );
    if (!present)
      tools.before(
        revisionNotice(record.envelope.header.issuer, child, id, snapshot, owner),
      );
  }
  const history = [...tools.querySelectorAll(":scope > details")].find(
    (details) => details.querySelector("summary")?.textContent?.includes("History"),
  );
  if (!(history instanceof HTMLDetailsElement) || !history.open) return;
  const body = history.querySelector(":scope > .body");
  if (!body) return;
  let list = body.querySelector<HTMLElement>(":scope > ul[data-revisions]");
  for (const child of children) {
    const href = routes.definition(child.envelope.id);
    const present = [...body.querySelectorAll("a")].some((anchor) =>
      sameHref(anchor, href),
    );
    if (present) continue;
    if (!list) {
      list = el("ul", { class: "small" });
      list.dataset.revisions = "true";
      const issuerLine = body.querySelector(":scope > p.meta");
      if (issuerLine) issuerLine.before(list);
      else body.append(list);
    }
    list.append(revisionItem(child));
  }
}
/** The score slot of each definition block, for a page that updates scores in place. */
const slots = new WeakMap<HTMLElement, ScoreSlot>();
/**
 * Shows new scores in a definition block that is already on the page. The
 * block, its content, and its disclosures stay; only the score changes.
 */
export function updateDefinitionScore(
  block: HTMLElement,
  patch: Parameters<ScoreSlot["update"]>[0],
) {
  slots.get(block)?.update(patch);
}
export function applyPersonalScore(
  block: HTMLElement,
  id: string,
  settled: ViewScores,
  note: PersonalScoresNote,
  setReason: (reason: string | undefined) => void,
) {
  const score = settled.scores.find((s) => s.target === id) ?? null;
  const unavailable = settled.calculation === null || settled.unavailable_scores.includes(id) || !score;
  setReason(settled.reason ?? undefined);
  updateDefinitionScore(block, { score, unavailable, calculation: settled.calculation });
  if (settled.reason !== null) note.showUnavailable(settled.reason, settled.retry);
  else note.settle(!unavailable);
}
export function definitionBlock(
  app: App,
  record: LoadedRecord<DefinitionBody>,
  options: DefinitionBlockOptions,
): HTMLElement {
  const { envelope } = record;
  const { converted } = options;
  const body = converted?.content ?? record.body;
  const id = converted?.id ?? envelope.id;
  const article = el("article", {
    class: `definition${options.secondary ? " secondary" : ""}`,
    "aria-labelledby": `def-${id.slice(5, 17)}`,
    "data-key": id,
  });
  const prefix = options.placeAnchorPrefix ?? `place-${id.slice(5, 13)}-`;
  const author = attribution(envelope, record.body, undefined, {
    resolve: options.resolveAuthor,
  });
  article.append(
    el("h2", {
      id: `def-${id.slice(5, 17)}`,
      class: "sr",
      text: converted
        ? `${converted.content.word.spelling}, derived from ${record.body!.word.spelling}`
        : `Definition by ${author.node.textContent}`,
    }),
  );
  if (body) {
    if (stripAcuteAccents(body.word.spelling) !== body.word.spelling)
      article.append(p(body.word.spelling, "meta definition-spelling"));
    const prose = renderRichText(body.text, {
      language: body.language,
      className: "prose",
      placeHref: (n) => `#${prefix}${n}`,
    });
    article.append(prose);
    if (body.glosses.length) {
      const glosses = el("p", { class: "glosses" });
      for (const [index, gloss] of body.glosses.entries()) {
        if (index) glosses.append(text(", "));
        glosses.append(...glossNodes(gloss));
        if (options.preview && gloss.language !== body.language)
          glosses.append(text(` · ${gloss.language}`, "meta"));
      }
      article.append(glosses);
    }
  } else
    article.append(
      p(
        record.bodyError ?? "This signed header has no available body.",
        "notice",
      ),
    );
  const byline = el("div", { class: "byline" });
  const metaLine = el("span", { class: "meta", style: "font-size:14px" });
  if (converted) metaLine.append(text("Base author · "));
  metaLine.append(author.node);
  if (author.date) metaLine.append(text(` · ${author.date}`));
  // A preview has no record yet, so it has no address.
  if (!options.preview && !converted)
    metaLine.append(
      text(" · "),
      link("This definition", routes.definition(id), {
        title: id,
        "aria-label": `This definition, ${(body && Array.from(richTextToText(body.text)).slice(0, 60).join("")) || id}`,
      }),
    );
  byline.append(metaLine, el("span", { class: "spacer" }));
  if (options.status === "deprecated")
    byline.append(text("Retired", "meta"));
  // A card with no definition text draws no Endorse or Oppose: there is no
  // sentence to judge. Clear stays for a judgment of one's own, so taking back
  // stays possible even when the body cannot be read.
  if (!options.preview) {
    const choice = definitionTarget(body, id);
    if (converted) {
      choice.name = converted.content.word.spelling;
      choice.publicJudgment = () =>
        `This judgment is public. “${choice.name}” is derived from the definition of “${record.body!.word.spelling}” by \u2068${author.node.textContent}\u2069.`;
      choice.details = [];
    }
    const target = {
      id,
      word: converted?.word ?? envelope.header.action.word as string,
      spelling: body?.word.spelling,
      converted,
      choice,
    };
    const judgmentOptions = {
      score: options.score,
      unavailable: options.unavailable,
      personal: options.personal,
      // Read when used, so the score title and details follow a page that
      // updates the reason.
      get reason() {
        return options.reason;
      },
      status: options.status,
      get noRank() { return options.noRank; },
      calculation: options.calculation,
      view: converted?.view ?? options.word?.view,
      conversionSpelling: converted?.content.word.spelling,
      signal: options.context?.signal,
      large: true,
      onChange: options.onChange,
    };
    slots.set(article, scoreSlot(app, target, judgmentOptions, byline, options.deferScoreDetails, !body));
  }
  article.append(byline);
  const status =
    !converted && options.context && envelope.header.action.origin === "native"
      ? definitionStatus(
          app,
          article,
          record,
          options.word ?? null,
          options.context,
        )
      : null;
  const cutoff = cutoffOf(options.word, id);
  if (cutoff) article.append(recordNote(record, cutoff));
  else if (status) article.append(status.notes);
  if (body) {
    const reviseHref = routes.revise(id);
    const strip = placeStrip(body, id, {
      revise: options.preview || converted ? null : reviseHref,
      prefix,
    });
    if (strip) article.append(strip);
    if (
      body.frame &&
      (options.preview || converted ||
        (envelope.header.action.origin === "native" && body.frame.arity.mode === "context") ||
        body.frame.constraints.length ||
        body.frame.tail ||
        body.frame.places.some(
          (place) =>
            place.description.length ||
            place.type_hints.length ||
            place.defaults.length ||
            place.derivation.length ||
            place.constraints.length ||
            place.glosses.length,
        ))
    ) {
      article.append(
        disclosure("Places in detail", () => placeTable(body, prefix, converted?.place, record.body?.word.spelling)),
      );
    }
    if (body.notes.length)
      article.append(
        disclosure(
          "Notes",
          () =>
            renderRichText(body.notes, {
              language: body.language,
              placeHref: (n) => `#${prefix}${n}`,
            }),
          { id: options.preview ? undefined : "notes" },
        ),
      );
  }
  if (record.body && !converted) {
    const body = record.body;
    if (body.examples.length)
      article.append(
        disclosure(plural(body.examples.length, "example"), () =>
          body.examples.map((example) =>
            el(
              "div",
              { class: "small", style: "margin-bottom:8px" },
              el("p", { lang: example.language, text: shownValue(example.text) }),
              example.language === "jbo" ? null : p(example.language, "meta"),
              renderRichText(example.translation, {
                language: body.language,
                placeHref: null,
              }),
              renderRichText(example.notes, {
                language: body.language,
                placeHref: null,
              }),
            ),
          ),
        ),
      );
    if (
      body.etymology.text.length ||
      body.etymology.formation ||
      body.etymology.compound
    )
      article.append(disclosure("Etymology", () => etymologyNodes(body)));
  }
  if (body) {
    if (body.operands.length)
      article.append(
        disclosure("Grammatical operands", () =>
          body.operands.map((operand) =>
            el(
              "p",
              { class: "small" },
              el("code", { text: operand.id }),
              text(" "),
              el("bdi", { text: shownValue(operand.category) }),
              text(
                `, ${operand.cardinality.minimum} to ${operand.cardinality.maximum ?? "any"}: `,
              ),
              renderRichText(operand.description, {
                paragraph: "span",
                placeHref: null,
              }),
            ),
          ),
        ),
      );
    if (converted) {
      article.append(disclosure("Base definition", () => [
        p("The browser computed this conversion. The base author did not sign the converted text.", "small"),
        p(`Conversion ${id}`, "small fingerprint"),
        p(`Base definition ${envelope.id}`, "small fingerprint"),
        ...sourceDisclosureBody(envelope, record.body),
      ]));
      return article;
    }
  }
  if (record.body) {
    const body = record.body;
    if (body.labels.length)
      article.append(
        p(`Labels: ${body.labels.map(shownValue).join(", ")}`, "meta"),
      );
    // The preview shows the sources too, without the full card's record tools.
    if (options.preview && body.sources.length)
      article.append(disclosure("Sources", () => sourcesList(body)!));
  }
  if (!options.preview) {
    const children = (options.revisions ?? []).filter((r) =>
      ((r.envelope.header.action.parents as string[]) ?? []).includes(id),
    );
    for (const child of children)
      article.append(
        revisionNotice(
          envelope.header.issuer,
          child,
          id,
          options.word?.snapshot,
          options.context?.signal,
        ),
      );
    const source = disclosure(
      "Source",
      () => sourceDisclosureBody(envelope, record.body),
      { id: `source-${id}` },
    );
    if (
      location.hash === `#source-${id}` ||
      location.hash === `#${encodeURIComponent(`source-${id}`)}`
    ) {
      source.open = true;
      if (options.scrollToSource ?? (!options.context?.again && !options.context?.update))
        requestAnimationFrame(() => {
          if (source.isConnected) source.scrollIntoView();
        });
    }
    const tools = el("div", { class: "tools" });
    tools.append(
      source,
      disclosure("History", () =>
        historyBody(envelope, options.revisions, options.word),
      ),
      disclosure("Signed record", () =>
        el("pre", {
          class: "json",
          text: visibleJson({
            envelope,
            body: record.rawBody,
          }),
        }),
      ),
    );
    if (body)
      tools.append(
        link("Revise", routes.revise(id), {
          class: "btn btn-quiet",
          style: "font-size:14px",
        }),
      );
    if (status) {
      tools.append(status.actions);
      article.append(status.own);
    }
    article.append(tools);
  }
  void button;
  void append;
  return article;
}
export function placeTable(body: ConvertedContent, prefix: string, swapped?: number, base?: string): HTMLElement {
  const frame = body.frame;
  const href = (n: number) => `#${prefix}${n}`;
  const rich = (value: Parameters<typeof renderRichText>[0], local = true) =>
    renderRichText(value, {
      language: body.language,
      className: "small",
      placeHref: local ? href : null,
    });
  const wrap = el("div", {
    class: "table-scroll place-detail",
    tabindex: "0",
    role: "region",
    "aria-label": "Place table",
  });
  if (frame)
    wrap.append(
      p(`Frame: ${frame.role}, ${describeArity(frame.arity)}.`, "small"),
    );
  const constraint = (value: RichText) =>
    countNodes(value) ? rich(value) : p(shownValue(""), "small");
  const hintNodes = (hints: Place["type_hints"]): Node[] => {
    const nodes: Node[] = [];
    for (const hint of hints) {
      for (const alternative of hint.alternatives) {
        const parts = [...alternative.tags];
        if (alternative.abstractor) parts.push(alternative.abstractor);
        if (alternative.relation_arity)
          parts.push(`relation ${describeArity(alternative.relation_arity)}`);
        nodes.push(p(parts.join(" "), "small"));
      }
      if (countNodes(hint.note)) nodes.push(rich(hint.note));
    }
    return nodes;
  };
  const table = el("table", { class: "places-table small" });
  table.append(
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", { scope: "col", text: "Place" }),
        el("th", { scope: "col", text: "Description" }),
        el("th", { scope: "col", text: "Gloss, kind, and source" }),
      ),
    ),
  );
  const tbody = el("tbody");
  for (const place of frame?.places ?? []) {
    const third = el("td", { class: "meta" });
    for (const gloss of place.glosses)
      third.append(
        el(
          "p",
          { style: "margin:0" },
          ...glossNodes(gloss),
          text(` · ${gloss.language}`),
        ),
      );
    third.append(...hintNodes(place.type_hints));
    for (const derivation of place.derivation) {
      const line = el(
        "p",
        { style: "margin:0" },
        text(`from ${derivation.word.spelling} place ${derivation.place}`),
      );
      if (derivation.definition)
        line.append(
          text(" · "),
          link(derivation.definition, routes.definition(derivation.definition), {
            class: "touch-link",
          }),
        );
      third.append(line);
      if (countNodes(derivation.explanation))
        third.append(rich(derivation.explanation, false));
    }
    for (const d of place.defaults) {
      third.append(el("p", { class: "small" },
        text(`${d.kind} default: `),
        el("bdi", { lang: d.value.format === "prose" ? d.value.language : "jbo", text: shownValue(d.value.text) }),
        d.value.format === "prose" ? text(` (${d.value.language})`) : null,
      ));
      if (countNodes(d.condition)) third.append(rich(d.condition));
      if (countNodes(d.explanation)) third.append(rich(d.explanation));
    }
    third.append(...place.constraints.map(constraint));
    const row = el("tr", swapped ? {} : { id: `${prefix}${place.index}` });
    row.append(
      el(
        "td",
        {},
        el("span", {
          class: "pl",
          "aria-hidden": "true",
          text: String(place.index),
        }),
        el("span", { class: "sr", text: `place ${place.index}` }),
        swapped ? el("div", { class: "meta" },
          text(`${base} `), el("span", { class: "sr", text: "place " }),
          text(String(place.index === 1 ? swapped : place.index === swapped ? 1 : place.index)),
        ) : null,
      ),
      el(
        "td",
        {},
        renderRichText(place.description, {
          language: body.language,
          paragraph: "span",
          placeHref: href,
        }),
      ),
      third,
    );
    tbody.append(row);
  }
  table.append(tbody);
  if (frame?.places.length) wrap.append(table);
  if (frame?.tail) {
    wrap.append(
      el("h3", { class: "section", style: "margin:8px 0 4px", text: "Repeated places" }),
      rich(frame.tail.description),
      ...hintNodes(frame.tail.type_hints),
    );
  }
  if (frame?.constraints.length)
    wrap.append(...frame.constraints.map(constraint));
  return wrap;
}
export function describeArity(arity: {
  mode: string;
  count?: number;
  minimum?: number;
}): string {
  if (arity.mode === "fixed") return `exactly ${arity.count}`;
  if (arity.mode === "variadic") return `${arity.minimum} or more`;
  return "depends on context";
}
export function etymologyNodes(body: DefinitionBody): Node[] {
  const nodes: Node[] = [];
  const e = body.etymology;
  if (e.text.length)
    nodes.push(
      renderRichText(e.text, { language: body.language, placeHref: null }),
    );
  if (e.compound) {
    const zei = isZeiCompound(e.compound);
    const parts = e.compound.components
      .map((c) => c.word.spelling + (zei ? "" : senseSuffix(c.rafsi)))
      .join(zei ? " zei " : " + ");
    nodes.push(
      p(
        `${parts}${!zei && e.compound.score !== null ? ` · score ${e.compound.score}` : ""}`,
        "small",
      ),
    );
    nodes.push(
      p(
        `Morphology ${e.compound.morphology.id} ${shownValue(e.compound.morphology.version)}. Scoring ${e.compound.scoring.id} ${shownValue(e.compound.scoring.version)}.`,
        "meta",
      ),
    );
    const defined = e.compound.components.filter((c) => c.definition);
    if (defined.length)
      nodes.push(
        el(
          "ul",
          { class: "small" },
          ...defined.map((c) =>
            el(
              "li",
              {},
              el("bdi", { lang: "jbo", text: c.word.spelling }),
              text(" · "),
              link(c.definition!, routes.definition(c.definition!), {
                class: "touch-link",
              }),
            ),
          ),
        ),
      );
    if (countNodes(e.compound.notes))
      nodes.push(
        renderRichText(e.compound.notes, {
          language: body.language,
          placeHref: null,
        }),
      );
  }
  if (e.formation) {
    const f = e.formation;
    nodes.push(
      p(
        `Formation: ${f.method}${f.generated !== null ? `, generated ${shownValue(f.generated)}` : ""}${f.selected_score ? `, score ${f.selected_score.numerator}/${f.selected_score.denominator}` : ""}${f.selected_rank ? `, rank ${f.selected_rank}` : ""}.`,
        "small",
      ),
    );
    if (f.sources.length) {
      const list = el("ul", { class: "small" });
      for (const s of f.sources) {
        const source = el(
          "li",
          {},
          el("bdi", { text: `${s.language}: ${shownValue(s.word)}` }),
          text(
            `${s.input ? ` → ${shownValue(s.input.text)} (${s.input.format})` : ""}${s.weight ? ` · weight ${s.weight.numerator}/${s.weight.denominator}` : ""}`,
          ),
        );
        if (s.word_ipa)
          source.append(p(`Said: ${shownValue(s.word_ipa)}`, "meta"));
        if (s.notes.length) {
          const notes = renderRichText(s.notes, {
            placeHref: null,
            className: "source-notes",
          });
          notes.style.whiteSpace = "pre-wrap";
          source.append(notes);
        }
        list.append(source);
      }
      nodes.push(list);
    }
    if (f.weights_profile)
      nodes.push(
        el(
          "p",
          { class: "meta" },
          text(`Weights profile: ${shownValue(f.weights_profile.name ?? "unnamed")}`),
          ...(f.weights_profile.source
            ? [text(" · "), ...sourceNodes(f.weights_profile.source)]
            : []),
        ),
      );
    if (f.algorithm) {
      nodes.push(
        p(`Algorithm ${f.algorithm.id} ${shownValue(f.algorithm.version)}.`, "meta"),
      );
      const params = f.algorithm.parameters;
      nodes.push(
        p(
          `Weighting ${shownValue(params.weighting)}; matching ${shownValue(params.matching)}; transliteration ${shownValue(params.transliteration)}; candidates ${shownValue(params.candidates)}; aggregation ${shownValue(params.aggregation)}.`,
          "meta",
        ),
      );
      if (f.algorithm.implementation)
        nodes.push(
          el(
            "p",
            { class: "meta" },
            text("Implementation: "),
            ...sourceNodes(f.algorithm.implementation),
          ),
        );
    } else if (f.method === "algorithmic")
      nodes.push(
        p(
          "Algorithm unresolved. This run is descriptive evidence and not labeled reproducible.",
          "meta",
        ),
      );
    if (f.candidates.length) {
      const list = el("ul", { class: "small" });
      for (const candidate of f.candidates)
        list.append(
          el(
            "li",
            {},
            el("bdi", { lang: "jbo", text: shownValue(candidate.form) }),
            text(
              `${candidate.score ? ` · score ${candidate.score.numerator}/${candidate.score.denominator}` : ""}${candidate.rank !== null ? ` · rank ${candidate.rank}` : ""}`,
            ),
          ),
        );
      nodes.push(p("Candidates", "small"), list);
    }
    if (f.conflicts.length)
      nodes.push(
        p(
          `Acknowledged conflicts: ${f.conflicts.map((c) => `${c.rule} with ${c.word} in ${c.snapshot}`).join("; ")}.`,
          "meta",
        ),
      );
    if (countNodes(f.selection_reason)) {
      nodes.push(p("Why this form", "small"));
      nodes.push(
        renderRichText(f.selection_reason, {
          language: body.language,
          placeHref: null,
        }),
      );
    }
  }
  return nodes;
}
