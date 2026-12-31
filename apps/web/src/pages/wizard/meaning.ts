import { conversionBases } from "../../../../../packages/morphology/src/index.ts";
import { CIRCLED, circledPlace } from "../../model/place-glyphs.ts";
import {
  SEARCH_QUERY_LENGTH_LIMIT,
  SearchBudgetError,
  SearchQueryTooLongError,
} from "../../../../../packages/search/src/index.ts";
import { uncounted } from "../../components/cutoff.ts";
import { searchPackage } from "../../data/package-search.ts";
import { kindLabel } from "../../model/types.ts";
import {
  nearbyTermText,
  nearbyTerms,
  rankNearby,
} from "../../../../../packages/service/src/nearby.ts";
import { wordId } from "../../../../../packages/core/src/browser.ts";
import {
  changeTypedWord,
  continueWithWord,
  detectWord,
  typedWord,
} from "../../model/typed-headword.ts";
/** Step 1: meaning, language, optional word, and nearby definitions from the local package. */
import {
  el,
  p,
  text,
  link,
  button,
  field,
  describe,
  disclosure,
} from "../../lib/dom.ts";
import { languageName, plural } from "../../lib/format.ts";
import {
  navigate,
  navigationCount,
  routes,
  type RenderContext,
  type Route,
} from "../../app/router.ts";
import type { App } from "../../app/context.ts";
import { packageWordEntries, type CachedPackage } from "../../data/search.ts";
import {
  INVALID_PACKAGE_MESSAGE,
  PackageValidationError,
  savedPackage,
} from "../../data/saved-package.ts";
import { places, recognized } from "../virtual-definition.ts";
import { getPreferredView, getWord, loadRecord, remoteDraftSearch } from "../../data/api.ts";
import { placeholderCount, type Draft } from "../../model/draft.ts";
import { countNodes, placeMarker } from "../../model/richtext.ts";
import {
  actionBar,
  DraftSaver,
  loadDraft,
  stepBar,
  DraftConflictError,
  DraftOpenError,
} from "./common.ts";
import { emptyRequest, openRequest, wordRequest } from "./request.ts";
import { assistanceVisibility } from "../../components/assistance.ts";
import { confirmSheet } from "../../components/confirm-sheet.ts";
import { actsOn, redraw } from "../../lib/redraw.ts";
import type {
  DefinitionBody,
  PackageEntry,
  SearchHit,
} from "../../model/types.ts";

/** Short snapshot label used across the wizard: `6bcfa3cf6336…`. */
function shortSnapshot(snapshot: string): string {
  return `${snapshot.slice(7, 19)}…`;
}
function highlightPlaceholders(meaning: string): HTMLElement {
  const node = el("p", { style: "margin-top:4px" });
  for (const part of meaning.split(/(_{2,})/)) {
    if (!part) continue;
    if (/^_{2,}$/.test(part))
      node.append(
        el("span", {
          class: "blank",
          "aria-label": "placeholder",
          text: "___",
        }),
      );
    else node.append(el("bdi", { text: part }));
  }
  return node;
}
export async function meaningPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  context.title("Add a word: Meaning");
  main.className = "surface-wizard";
  if (!app.session.storageAvailable) {
    main.append(
      el("h1", { class: "page", text: "Add a word" }),
      p(
        "Browser storage is unavailable, so drafts cannot be saved. Restore storage access and reload.",
        "notice",
      ),
    );
    return;
  }
  const request = wordRequest(app, route.params);
  let draft = await loadDraft(app, { signal: context.signal });
  if (!context.live()) return;
  const saved =
    draft || request
      ? []
      : await app.store.savedDrafts().catch((error: unknown) => {
          throw new DraftOpenError(error);
        });
  if (!context.live()) return;
  draft = await openRequest(
    app,
    context,
    request ?? emptyRequest(app),
    draft,
    saved,
  );
  if (!draft) return;
  const saver = new DraftSaver(app, draft);
  main.append(stepBar(draft, 1));
  const columns = el("div", { class: "two-col" });
  const left = el("section", {
    "aria-labelledby": "h1",
    class: "main-col",
    style: "flex:1 1 360px",
  });
  left.append(
    el("h1", { id: "h1", class: "page", text: "What does the word mean?" }),
    el(
      "p",
      { class: "muted", style: "margin:8px 0 20px" },
      text("Plain words are fine. Use "),
      el("span", { class: "blank", text: "___" }),
      text(
        " for each thing the word talks about. Each semicolon restarts numbering at 1. You can also use ① through ㊿ or {place N}. You approve numbering in the Places step.",
      ),
    ),
  );
  left.append(
    disclosure("Help with literal circled characters", () =>
      p(
        "Only a backslash before a circled character is an escape. It keeps that character literal. Every other backslash stays as typed.",
        "small",
      ),
    ),
  );
  const meaning = field("Meaning", {
    multiline: true,
    rows: 4,
    value: draft.meaning,
    labelClass: "sr",
  });
  meaning.input.style.fontSize = "18px";
  left.append(meaning.wrapper);
  const languages = new Set<string>([
    "en",
    app.session.preferences.definitionLanguage,
  ]);
  for (const key of await app.store.packageLanguages().catch(() => []))
    languages.add(key);
  if (!context.live()) return;
  const language = field("Language", {
    options: [...languages]
      .sort()
      .map((tag) => ({ value: tag, label: languageName(tag) }))
      .concat({ value: "other", label: "Other" }),
    value: languages.has(draft.language) ? draft.language : "other",
    wrapperClass: "",
  });
  const custom = field("Other language tag", {
    value: languages.has(draft.language) ? "" : draft.language,
    placeholder: "for example fr",
    wrapperClass: "",
    hint: "Use a lowercase BCP 47 language tag, for example fr.",
  });
  custom.wrapper.hidden = language.input.value !== "other";
  const word = field("Lojban word", {
    value: draft.spelling,
    placeholder: "if you have one",
    spellcheck: false,
    lang: "jbo",
    wrapperClass: "",
  });
  const row = el("div", {
    style:
      "margin-top:16px;display:flex;flex-wrap:wrap;gap:12px 16px;align-items:flex-start",
  });
  for (const f of [language, custom, word]) {
    f.wrapper.style.flex = "1 1 160px";
    row.append(f.wrapper);
  }
  left.append(row);
  const placeholders = el("p", { class: "meta", style: "margin-top:8px" });
  const updatePlaceholders = () => {
    const count = placeholderCount(meaning.input.value);
    placeholders.textContent = count
      ? `${plural(count, "placeholder")} found. They become numbered places only after you approve the numbering.`
      : "";
  };
  updatePlaceholders();
  left.append(placeholders);
  meaning.input.addEventListener("input", () => {
    draft.meaning = meaning.input.value;
    updatePlaceholders();
    saver.touch();
    scheduleNearby();
  });
  const syncLanguage = () => {
    const other = language.input.value === "other";
    if (!other && custom.wrapper.contains(document.activeElement))
      language.input.focus();
    custom.wrapper.hidden = !other;
    const tag = other ? custom.input.value.trim() : language.input.value;
    if (other && !tag) return;
    if (tag !== draft.language) {
      if (draft.glosses.length || countNodes(draft.text))
        draft.review = [...new Set([...draft.review, "language"])];
      draft.language = tag;
    }
    saver.touch();
    scheduleNearby();
    void checkTypedWord();
  };
  language.input.addEventListener("change", syncLanguage);
  custom.input.addEventListener("input", syncLanguage);
  word.input.addEventListener("input", () => {
    changeTypedWord(draft, word.input.value);
    saver.touch();
    void checkTypedWord();
  });
  const typedStatus = el("div", {
    role: "region",
    "aria-label": "Typed word",
    "aria-live": "polite",
    tabindex: "-1",
  });
  left.append(typedStatus);
  let typedConsent: string | null = null;
  let typedRequest = 0;
  const typedKey = () =>
    JSON.stringify([typedWord(draft.spelling), draft.language]);
  const writeMeaning = async () => {
    saver.autosave(() => continueWithWord(draft));
    if (await saver.flush()) navigate("/new/type");
  };
  const conversionOffer = (base: string, spelling: string, conversion: keyof typeof places) => {
    const name = conversion + " " + spelling;
    return el("div", { class: "actions" },
      link("Use " + name, routes.virtualDefinition({ base, conversion, rule: "place-conversion-v1" }),
        { class: "btn" }),
      link("Edit base places",
        `/new/editor?revise=${encodeURIComponent(base)}&focus_place=${places[conversion]}`,
        { class: "btn btn-quiet" }),
    );
  };
  const checkTypedWord = async () => {
    const request = ++typedRequest;
    const key = typedKey();
    const language = draft.language;
    if (typedConsent !== key) typedConsent = null;
    if (
      typedStatus.contains(document.activeElement) &&
      document.activeElement !== typedStatus
    )
      typedStatus.focus();
    typedStatus.replaceChildren();
    const spelling = typedWord(draft.spelling);
    if (!spelling) return;
    const analysis = detectWord(spelling);
    typedStatus.append(
      p(`Detected form: ${kindLabel(analysis.kind)}.`, "small"),
    );
    for (const diagnostic of analysis.diagnostics)
      typedStatus.append(p(diagnostic, "meta"));
    const valid = () =>
      context.live() && request === typedRequest && key === typedKey();
    let typedPackage: CachedPackage | null | "invalid" = null;
    try {
      const stored = await app.store
        .get("packages", language)
        .catch(() => undefined);
      typedPackage = savedPackage(stored, language);
    } catch (error) {
      if (!(error instanceof PackageValidationError)) throw error;
      typedPackage = "invalid";
    }
    if (!valid()) return;
    // An unusable package shows the message and counts as no package, so
    // the server check below stays available.
    let packageInvalid = typedPackage === "invalid";
    let packageData = typedPackage === "invalid" ? null : typedPackage;
    let id: string;
    try {
      id = wordId({ language: "jbo", spelling });
    } catch {
      typedStatus.append(
        p(
          "The word could not be checked. Correct its spelling first.",
          "small",
        ),
      );
      return;
    }
    // The status area renders at most this many existing definitions up
    // front. A word can carry entries for the whole package, so longer
    // lists offer the rest on demand and build only the rows they render.
    // Further rows render in the app's usual 50-row batches.
    const MAX_SHOWN_DEFINITIONS = 100;
    const SHOW_BATCH = 50;
    const showExisting = (
      entries: readonly PackageEntry[],
      coverage: string,
      retired: ReadonlySet<string>,
      active: number,
      serverTotal?: number,
    ) => {
      const category = serverTotal === undefined;
      const label = category ? (retired.size === 1 ? "retired result" : "retired results") : "retired";
      const counts = retired.size ? ` (${active ? `${active} active, ` : ""}${retired.size} ${label})` : "";
      typedStatus.append(el("p", { class: "small" },
        text(retired.size && retired.size === serverTotal ? "All definitions written for this word are retired: " : "Already exists: "),
        link(spelling, routes.word(spelling, draft.language)), text(`${counts}. ${coverage}`)));
      // Only rendered rows are built, so initial page work stays bounded by
      // what the page shows no matter how many entries the word carries.
      const toRow = (entry: PackageEntry) =>
        el(
          "li",
          { tabindex: "-1" },
          link(entry.plain_text || "Open this definition", routes.definition(entry.event)),
          retired.has(entry.event) ? text(" · Retired result", "meta") : null,
        );
      const definitionsList = el("ul", {
        class: "small",
        style:
          "display:flex;flex-direction:column;gap:6px;margin:8px 0;padding-left:1.2em",
      });
      let shown = 0;
      for (const entry of entries.slice(0, MAX_SHOWN_DEFINITIONS)) {
        definitionsList.append(toRow(entry));
        shown += 1;
      }
      if (entries.length > MAX_SHOWN_DEFINITIONS) {
        const showAll = button(
          `Show all ${entries.length} definitions`,
          (event) => {
            void renderRest(event.currentTarget);
          },
          { class: "btn btn-quiet" },
        );
        definitionsList.append(el("li", { class: "small" }, showAll));
      }
      // One activation renders everything that is left in the app's usual
      // 50-row batches. Each batch lands in one fragment append, and the
      // first new row of each batch takes focus — including the final
      // batch — so keyboard activation never leaves focus on the removed
      // button or the body. Tasks yield every few batches: yielding after
      // every batch would pay a paint and layout pass per 50 rows, which
      // turns a hundred-thousand-row render quadratic.
      let expanding = false;
      async function renderRest(control: EventTarget | null) {
        if (expanding) return;
        expanding = true;
        const at = (node: Element | null | undefined) => {
          const active = document.activeElement;
          return active === node || !(active instanceof Element) || active === document.body;
        };
        let keep = control instanceof HTMLElement && at(control);
        const holder = definitionsList.querySelector(":scope > li:last-child");
        let opened = false;
        let sinceYield = 0;
        let lastFirst: HTMLElement | undefined;
        while (shown < entries.length) {
          if (!valid()) return;
          const fragment = document.createDocumentFragment();
          let firstRow: HTMLElement | undefined;
          for (const entry of entries.slice(shown, shown + SHOW_BATCH)) {
            const row = toRow(entry);
            if (!firstRow) firstRow = row;
            fragment.append(row);
            shown += 1;
          }
          definitionsList.append(fragment);
          if (!opened) {
            opened = true;
            holder?.remove();
          }
          keep = keep && (at(control as Element) || at(lastFirst));
          // Focus stays on the new rows without scrolling the page for
          // every batch.
          if (keep) firstRow?.focus({ preventScroll: true });
          if (firstRow) lastFirst = firstRow;
          sinceYield += 1;
          if (shown < entries.length && sinceYield >= 10) {
            sinceYield = 0;
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }
        // The final focus target scrolls into view once rendering finishes,
        // so the focused row is visible instead of far below the viewport.
        if (keep && at(lastFirst)) lastFirst?.scrollIntoView({ block: "nearest" });
      }
      typedStatus.append(
        definitionsList,
        el(
          "div",
          { style: "margin-top:10px" },
          button(
            "Add a definition",
            writeMeaning,
            { class: "btn" },
          ),
        ),
      );
      return definitionsList;
    };
    // The word index reads every row through the shared row check and the
    // core. A row that fails either makes the package unusable, as on the
    // other pages.
    const entries = packageData
      ? packageWordEntries(packageData, draft.language, id)
      : [];
    if (
      packageData &&
      packageWordEntries.invalidEntryCount(packageData, draft.language) > 0
    ) {
      packageInvalid = true;
      packageData = null;
    }
    if (packageInvalid)
      typedStatus.append(p(INVALID_PACKAGE_MESSAGE, "notice"));
    if (packageData) {
      if (entries.length) {
        const view = getPreferredView();
        const known = !view || packageData.search_view === view ? entries : [];
        showExisting(
          entries,
          `Local package for ${draft.language}, snapshot ${shortSnapshot(packageData.snapshot)}.`,
          new Set(known.filter((e) => e.search_status === "retired").map((e) => e.event)),
          known.filter((e) => e.search_status === "active").length,
        );
      } else
        typedStatus.append(
          p(
            `No definition written for this word is in the local package for ${draft.language}, snapshot ${shortSnapshot(packageData.snapshot)}. Other languages and servers are unknown.`,
            "meta",
          ),
        );
    } else if (!packageInvalid)
      typedStatus.append(
        p("No usable local package is available for this language.", "small"),
      );
    const conversion = recognized(spelling);
    const candidates = new Map<string, { event: string; base: string; lang: string }>();
    const choose = (event: string, base: string, lang = language) => {
      const id = wordId({ language: "jbo", spelling: base });
      const prior = candidates.get(id);
      if (!prior || (prior.lang !== language && lang === language))
        candidates.set(id, { event, base, lang });
    };
    const offer = ({ event, base, lang }: { event: string; base: string; lang: string }) => {
      if (!conversion) return;
      typedStatus.append(
        p(`Place ${places[conversion.conversion]} of ${base} gives this form. ${lang === language ? "" : "This definition is in " + languageName(lang) + ". "}Check whether it fits your meaning.`, "small"),
        conversionOffer(event, base, conversion.conversion),
        button("Write a different meaning for " + spelling, writeMeaning, { class: "btn btn-quiet" }),
      );
    };
    if (typedConsent !== key) {
      if (conversion) {
        const view = getPreferredView();
        if (packageData && (!view || packageData.search_view === view) && !conversion.rafsi) {
          for (const base of conversionBases(conversion, spelling)) {
            const key = wordId({ language: "jbo", spelling: base });
            const rows = packageWordEntries(packageData, language, key);
            const row = rows.find(entry =>
              entry.search_status === "active" && entry.conversions?.[conversion.conversion]);
            if (row) choose(row.event, row.word.spelling);
          }
          candidates.forEach(offer);
          if (!candidates.size) typedStatus.append(p("The local package lists no active conversion for this spelling.", "small"));
        } else typedStatus.append(p(conversion.rafsi
          ? "Only the server can check the short rafsi in this spelling."
          : "A server check can look for this place conversion.", "small"));
      }
      typedStatus.append(
        button(
          "Check this word on the server",
          async () => {
            if (key !== typedKey()) return;
            const ok = await confirmSheet(context, {
              title: "Check this word on this server?",
              lines: [
                `This asks ${location.host} for the word ${JSON.stringify(spelling)}.`,
                "The request sends this word. It does not send your meaning text or the definition language.",
                `The page then loads up to 100 definitions of the word from the server and shows those in ${languageName(language)}.`,
              ],
              confirm: "Check",
              fallbackFocus: typedStatus,
            });
            if (
              !ok ||
              !context.live() ||
              key !== typedKey() ||
              typedConsent === key
            )
              return;
            typedConsent = key;
            await checkTypedWord();
          },
          { class: "btn btn-quiet" },
        ),
      );
      return;
    }
    const checking = p("Checking this word on the server…", "small");
    typedStatus.append(checking);
    try {
      const result = await getWord(id, {
        signal: context.signal, draftSpelling: conversion ? spelling : undefined,
      });
      if (!valid()) return;
      if (conversion) {
        const statuses = new Map(result.virtual_statuses?.map(s => [s.id, s]));
        for (const v of result.virtuals ?? [])
          if (v.base_word && statuses.get(v.id)?.eligibility === "eligible")
            choose(v.descriptor.base, v.base_word.spelling, result.languages[v.descriptor.base]);
        candidates.forEach(offer);
        if (!candidates.size)
          typedStatus.append(p(result.virtual_statuses?.some(s => s.eligibility === "inactive")
            ? "The server lists a retired base but no active conversion."
            : "The server found no active conversion in this view.", "small"));
      }
      if (!result.definitions.length) {
        typedStatus.append(
          p(
            `The server lists no definition written for this word in this view, snapshot ${shortSnapshot(result.snapshot)}.${uncounted(result)} Other inventories are unknown.`,
            "meta",
          ),
        );
        return;
      }
      const retiredIds = new Set(result.statuses.filter((s) => s.state === "deprecated").map((s) => s.event));
      const definitionList = showExisting(
        [],
        `This server, snapshot ${shortSnapshot(result.snapshot)}. The list shows definitions written for this word in ${draft.language}.${result.definitions.length > 100 ? ` Only the first 100 of ${result.definitions.length} records are inspected. Open the word for the rest.` : ""}`,
        retiredIds,
        result.statuses.filter((s) => s.state === "active").length,
        result.definitions.length,
      );
      const records = await Promise.all(
        result.definitions.slice(0, 100).map(async (event) => {
          try {
            const record = await loadRecord<DefinitionBody>(
              event,
              result.snapshot,
              { signal: context.signal },
            );
            if (record.body && record.body.language !== draft.language)
              return null;
            return {
              event,
              text: record.body
                ? record.body.text
                    .flat()
                    .map((node) =>
                      typeof node === "string"
                        ? node
                        : typeof node === "number"
                          ? `place ${node}`
                          : "",
                    )
                    .join("")
                : "Definition unavailable. Open its record.",
            };
          } catch {
            return { event, text: "Definition unavailable. Open its record." };
          }
        }),
      );
      if (!valid()) return;
      for (const definition of records.filter((record) => record !== null))
        definitionList.append(
          el(
            "li",
            {},
            link(
              definition.text || "Open this definition",
              routes.definition(definition.event),
            ),
            retiredIds.has(definition.event) ? text(" · Retired", "meta") : null,
          ),
        );
    } catch (error) {
      if (valid() && !context.viewRefused?.())
        typedStatus.append(
          p(
            `The word could not be checked on this server: ${describe(error)}`,
            "small",
          ),
          button(
            "Check the server again",
            () => {
              void checkTypedWord();
            },
            { class: "btn btn-quiet" },
          ),
        );
    } finally {
      checking.remove();
    }
  };
  // Nearby definitions from the local package. No private text leaves the browser by default.
  const right = el("section", {
    "aria-labelledby": "similar-h",
    class: "side-col",
    style: "flex:1 1 360px",
  });
  const head = el("div", {
    style:
      "display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:8px",
  });
  const modeLabel = actsOn(el("span", { class: "meta" }), "nearby-mode");
  const similarHeading = el("h2", {
    id: "similar-h",
    class: "section",
    style: "margin:0",
    tabindex: "-1",
    text: "Close in meaning",
  });
  head.append(similarHeading, modeLabel);
  right.append(
    head,
    p(
      "Check whether an existing word fits your meaning.",
      "meta",
    ),
  );
  const list = el("ol", { class: "similar" });
  const note = actsOn(el("p", { class: "meta" }), "nearby-note");
  const nearbyLive = el("p", {
    class: "sr",
    role: "status",
    "aria-live": "polite",
    "aria-atomic": "true",
  });
  right.append(list, note, nearbyLive);
  const currentTexts = () =>
    nearbyTerms(meaning.input.value).map(nearbyTermText);
  const makeKey = (texts = currentTexts(), lang = draft.language) =>
    JSON.stringify([texts, lang]);
  const tooLong = (texts: readonly string[]) =>
    texts.some((term) => term.length > SEARCH_QUERY_LENGTH_LIMIT);
  type LocalState = {
    source: "pending" | "local" | "missing" | "invalid" | "unavailable";
    hits: SearchHit[] | null;
    error: string;
    slow: boolean;
  };
  type RemoteRun = {
    key: string;
    texts: string[];
    language: string;
    state: "running" | "done" | "failed";
    hits: SearchHit[];
    error: string;
    controller: AbortController;
  };
  let key = makeKey();
  let local: LocalState = {
    source: "pending",
    hits: null,
    error: "",
    slow: false,
  };
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let remote: RemoteRun | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nearbyRequest = 0;
  let invalidAnnounced = false;
  context.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      clearTimeout(slowTimer);
      remote?.controller.abort();
      remote = null;
    },
    { once: true },
  );
  const useWord = (spelling: string) => {
    changeTypedWord(draft, spelling);
    word.input.value = spelling;
    void checkTypedWord();
    saver.touch();
    app.announce(
      `Adding a definition to ${spelling}. Continue with the word type.`,
    );
  };
  const buildHitRow = (hit: SearchHit, index: number, lang: string) => {
    const item = actsOn(el("li", { class: "similar-item" }), hit.word_id);
    if (hit.derived) {
      const { base, base_word, conversion } = hit.derived;
      item.append(p("Made from a definition of " + base_word.spelling + ".", "small"),
        conversionOffer(base, base_word.spelling, conversion));
      return item;
    }
    item.append(
      link(hit.word.spelling, routes.word(hit.word.spelling, lang), {
        class: "hw",
        lang: "jbo",
      }),
      text(kindLabel(hit.preview?.word_kind ?? ""), "meta"),
    );
    const preview = el("span", { style: "flex-basis:100%" });
    for (const part of (hit.preview?.plain_text ?? "").split(CIRCLED)) {
      if (!part) continue;
      const code = circledPlace(part);
      if (code !== null) preview.append(placeMarker(code, null));
      else preview.append(el("bdi", { text: part }));
    }
    item.append(preview);
    const actions = el("span", {
      style:
        "flex-basis:100%;display:flex;gap:8px;margin-top:6px;flex-wrap:wrap",
    });
    if (index === 0) {
      actions.append(
        button("Add a definition", () => useWord(hit.word.spelling), {
          class: "btn",
        }),
        link(
          "Revise this one",
          `/new/editor?revise=${encodeURIComponent(hit.preview?.event ?? hit.definitions[0])}`,
          { class: "btn btn-quiet" },
        ),
      );
    } else
      actions.append(
        button("Use this word", () => useWord(hit.word.spelling), {
          class: "btn btn-quiet",
        }),
      );
    item.append(actions);
    return item;
  };
  const startRemoteRun = async (
    runKey: string,
    texts: string[],
    lang: string,
  ) => {
    remote?.controller.abort();
    const controller = new AbortController();
    const run: RemoteRun = {
      key: runKey,
      texts,
      language: lang,
      state: "running",
      hits: [],
      error: "",
      controller,
    };
    remote = run;
    nearbyLive.textContent = "";
    render();
    try {
      const first = await remoteDraftSearch(texts[0], lang, 10, {
        signal: controller.signal,
      });
      if (remote !== run || !context.live()) return;
      const pinned = { snapshot: first.snapshot, view: first.view };
      const rest = await Promise.all(
        texts
          .slice(1)
          .map((term) =>
            remoteDraftSearch(
              term,
              lang,
              10,
              { signal: controller.signal },
              pinned,
            ),
          ),
      );
      if (remote !== run || !context.live()) return;
      run.hits = rankNearby([first, ...rest].map((answer) => answer.hits));
      run.state = "done";
      render();
      const shown = run.hits.slice(0, 6);
      nearbyLive.textContent = shown.length
        ? `${plural(shown.length, "close definition")} found. Results from ${location.host}: ${shown.map((hit) => hit.word.spelling).join(", ")}.`
        : `No close definitions found on ${location.host}. A new word is fine.`;
    } catch (error) {
      controller.abort();
      if (remote !== run || !context.live()) return;
      run.state = "failed";
      run.hits = [];
      run.error = describe(error);
      render();
      const trimmed = run.error.trimEnd();
      if (!context.viewRefused?.())
        nearbyLive.textContent = `${trimmed}${/[.!?]$/.test(trimmed) ? "" : "."} You can retry server search.`;
    }
  };
  const allowButtonStyle = {
    class: "btn btn-quiet",
    style: "padding:0 6px;font-size:13px",
  };
  const canOfferServer = (texts: readonly string[]) =>
    remote === null &&
    texts.length > 0 &&
    !tooLong(texts) &&
    (local.slow ||
      local.source === "missing" ||
      local.source === "invalid" ||
      local.source === "unavailable" ||
      (local.source === "pending" && Boolean(local.error)));
  const render = () => {
    const [texts, lang] = JSON.parse(key) as [string[], string];
    const modeNodes: Node[] = [];
    const listNodes: Node[] = [];
    const noteNodes: Node[] = [];
    const sourceLabel =
      local.source === "local"
        ? "by words, from the downloaded package"
        : local.source === "invalid"
          ? "saved package is invalid"
          : local.source === "missing"
            ? "no local package"
            : local.source === "unavailable"
              ? "local package unavailable"
              : "by words";
    if (remote !== null) {
      if (remote.state === "running") {
        modeNodes.push(
          text(`${sourceLabel} · `),
          actsOn(el("span", { text: "searching this server" }), "searching"),
        );
      } else if (remote.state === "done") {
        modeNodes.push(
          text(`${sourceLabel} · `),
          actsOn(el("span", { text: "searched this server" }), "searched"),
        );
        if (remote.hits.length) {
          listNodes.push(
            ...remote.hits
              .slice(0, 6)
              .map((hit, index) => buildHitRow(hit, index, remote!.language)),
          );
          noteNodes.push(text(`Results from ${location.host}.`));
        } else {
          noteNodes.push(
            text(
              `No close definitions found on ${location.host}. A new word is fine.`,
            ),
          );
        }
      } else if (!context.viewRefused?.()) {
        modeNodes.push(
          text(`${sourceLabel} · `),
          button(
            "retry server search",
            () => {
              if (!remote || remote.state !== "failed") return;
              void startRemoteRun(remote.key, remote.texts, remote.language);
            },
            allowButtonStyle,
          ),
        );
        noteNodes.push(text(remote.error));
      }
    } else if (canOfferServer(texts)) {
      modeNodes.push(
        text(`${sourceLabel} · `),
        button(
          "allow server search",
          async () => {
            const askKey = key;
            const [askTexts, askLanguage] = JSON.parse(askKey) as [
              string[],
              string,
            ];
            if (!canOfferServer(askTexts)) return;
            const ok = await confirmSheet(context, {
              title: "Search this server?",
              lines: [
                `This sends these words to ${location.host}: ${askTexts.join(", ")}.`,
                `Definition language: ${languageName(askLanguage)}.`,
                "One request is sent for each word. Nothing else from your draft is sent.",
              ],
              confirm: "Search",
              fallbackFocus: similarHeading,
            });
            if (
              !ok ||
              !context.live() ||
              key !== askKey ||
              !canOfferServer(askTexts)
            )
              return;
            void startRemoteRun(askKey, askTexts, askLanguage);
          },
          allowButtonStyle,
        ),
      );
      if (local.slow) {
        noteNodes.push(
          text(
            "The local search is slow. You can wait, or allow a search on this server.",
          ),
        );
      } else if (local.error) {
        noteNodes.push(text(local.error));
      } else {
        noteNodes.push(
          text("Download a search package in "),
          actsOn(link("Settings", routes.preferences), "settings"),
          text(" for local nearby search, or allow a search on this server."),
        );
      }
    } else if (local.source === "local") {
      modeNodes.push(text(sourceLabel));
      if (local.error) {
        noteNodes.push(text(local.error));
      } else if (texts.length && local.hits !== null) {
        if (!local.hits.length) {
          noteNodes.push(
            text(
              "No close definitions found in the local package. A new word is fine.",
            ),
          );
        } else {
          noteNodes.push(
            text(
              "Similarity is a suggestion, not proof that the meaning already exists.",
            ),
          );
          listNodes.push(
            ...local.hits
              .slice(0, 6)
              .map((hit, index) => buildHitRow(hit, index, lang)),
          );
        }
      }
    } else {
      modeNodes.push(text(sourceLabel));
      if (texts.length && tooLong(texts)) {
        noteNodes.push(
          text(local.error || new SearchQueryTooLongError().message),
        );
      } else if (local.error) {
        noteNodes.push(text(local.error));
      }
    }
    if (assistanceVisibility(app, context).enabled)
      modeNodes.push(
        text(" · "),
        link("by meaning: not configured", routes.preferences, {
          class: "meta touch-link",
        }),
      );
    const activeBefore = document.activeElement;
    const hadPanelFocus =
      activeBefore instanceof HTMLElement && right.contains(activeBefore);
    redraw(modeLabel, modeNodes);
    redraw(list, listNodes);
    redraw(note, noteNodes);
    if (hadPanelFocus && !activeBefore.isConnected) {
      similarHeading.focus();
    }
  };
  const unsubscribeAssistance = assistanceVisibility(app, context).subscribe(
    render,
  );
  context.signal.addEventListener("abort", unsubscribeAssistance, {
    once: true,
  });
  const scheduleNearby = () => {
    nearbyRequest++;
    clearTimeout(slowTimer);
    const [, prevLanguage] = JSON.parse(key) as [string[], string];
    const nextKey = makeKey();
    if (nextKey !== key) {
      remote?.controller.abort();
      remote = null;
      key = nextKey;
      local = {
        source: prevLanguage === draft.language ? local.source : "pending",
        hits: null,
        error: "",
        slow: false,
      };
      nearbyLive.textContent = "";
      render();
    }
    clearTimeout(timer);
    timer = setTimeout(() => void nearby(), 400);
  };
  const nearby = async () => {
    const request = ++nearbyRequest;
    const language = draft.language;
    const terms = nearbyTerms(meaning.input.value);
    const texts = terms.map(nearbyTermText);
    const startedKey = makeKey(texts, language);
    const current = () =>
      context.live() && request === nearbyRequest && key === startedKey;
    clearTimeout(slowTimer);
    slowTimer = setTimeout(() => {
      if (!current()) return;
      const wasOffering = canOfferServer(texts);
      local.slow = true;
      render();
      if (!wasOffering && canOfferServer(texts)) {
        nearbyLive.textContent =
          "The local search is slow. You can wait, or allow a search on this server.";
      }
    }, 5000);
    const localFailure = (error: unknown): LocalState["source"] => {
      const invalid = error instanceof PackageValidationError;
      if (invalid && !invalidAnnounced) {
        invalidAnnounced = true;
        app.announce(error.message);
      }
      return invalid ? "invalid" : "unavailable";
    };
    let pkg: CachedPackage | null = null;
    let source: LocalState["source"] = "pending";
    let read = true;
    try {
      const stored = await app.store.get("packages", language).catch(() => {
        read = false;
        return undefined;
      });
      if (!current()) return;
      pkg = savedPackage(stored, language);
      source = pkg
        ? local.source === "local" || local.source === "invalid"
          ? local.source
          : "pending"
        : read
          ? "missing"
          : "unavailable";
    } catch (error) {
      if (!current()) return;
      source = localFailure(error);
    }
    const finishLocal = (
      nextSource: LocalState["source"],
      hits: SearchHit[] = [],
      error = "",
    ) => {
      clearTimeout(slowTimer);
      if (remote === null) nearbyLive.textContent = "";
      local = { source: nextSource, hits, error, slow: false };
      render();
    };
    if (!terms.length) {
      finishLocal(source);
      return;
    }
    if (pkg) {
      try {
        const found = await searchPackage(pkg, language, terms, {
          patterns: false,
          nearby: true, conversions: true, view: getPreferredView(),
          limit: 6,
          signal: context.signal,
        });
        if (!current()) return;
        finishLocal("local", found.hits[0]);
        return;
      } catch (error) {
        if (!current()) return;
        if (error instanceof PackageValidationError) {
          finishLocal(localFailure(error));
          return;
        }
        if (
          error instanceof SearchQueryTooLongError ||
          (error instanceof SearchBudgetError && error.phase === "search")
        ) {
          finishLocal("local", [], describe(error));
          return;
        }
        finishLocal("pending", [], describe(error));
        return;
      }
    }
    finishLocal(
      source,
      [],
      tooLong(texts) ? new SearchQueryTooLongError().message : "",
    );
  };
  render();
  void nearby();
  void checkTypedWord();
  columns.append(left, right);
  main.append(columns);
  main.append(
    actionBar(saver, {
      back: null,
      primary: {
        label: "New word",
        action: writeMeaning,
      },
      extra: [
        button(
          "Discard draft",
          async () => {
            if (!confirm("Discard this draft? This cannot be undone.")) return;
            const before = navigationCount();
            // Another page that the author asked for since then goes first.
            const stays = () =>
              context.live() && navigationCount() === before;
            // A text typed from here on would go away with the draft.
            columns.inert = true;
            try {
              await saver.discard();
            } catch (error) {
              columns.inert = false;
              if (!(error instanceof DraftConflictError)) {
                app.announce(
                  `The draft could not be discarded. ${describe(error)} It is still saved. Try again.`,
                );
                return;
              }
              if (!stays()) return;
              if (saver.hasUnsaved) {
                app.announce(
                  "The draft changed in another tab. Nothing was discarded. Your unsaved edits stay on this page.",
                );
                return;
              }
              // Another tab saved newer work. Show it, and ask again from that draft.
              saver.detach();
              navigate(route.path, { replace: true });
              app.announce(
                "The draft changed in another tab. Nothing was discarded. The newer draft is shown.",
              );
              return;
            }
            if (stays()) navigate("/");
          },
          { class: "btn btn-quiet" },
        ),
      ],
    }),
  );
  void highlightPlaceholders;
}
