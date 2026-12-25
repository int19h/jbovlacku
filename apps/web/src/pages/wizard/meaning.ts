import { CIRCLED, circledPlace } from "../../model/place-glyphs.ts";
import {
  SEARCH_QUERY_LENGTH_LIMIT,
  SearchBudgetError,
  SearchQueryTooLongError,
} from "../../../../../packages/search/src/index.ts";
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
import { getWord, loadRecord, remoteDraftSearch } from "../../data/api.ts";
import { placeholderCount, type Draft } from "../../model/draft.ts";
import { countNodes, placeMarker } from "../../model/richtext.ts";
import {
  actionBar,
  formPath,
  DraftSaver,
  loadDraft,
  startDraft,
  stepBar,
  savedDraftLinks,
  discardDraft,
  DraftConflictError,
  convertLegacyDraft,
  exportDraft,
  pendingLegacyDraft,
  DRAFT_KEY,
} from "./common.ts";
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
  let draft = await loadDraft(app, { signal: context.signal });
  if (!context.live()) return;
  const legacy = draft ? null : pendingLegacyDraft();
  if (legacy) {
    renderLegacyDraft(app, main, route, legacy);
    return;
  }
  const params = route.params;
  const requestedWord = params.get("word")?.normalize("NFC") ?? null;
  const requestedMeaning = params.get("meaning") ?? null;
  const requestedLanguage = params.get("lang") ?? null;
  if (!draft && !requestedWord && !requestedMeaning) {
    const saved = await app.store.savedDrafts();
    if (!context.live()) return;
    if (saved.length) {
      main.append(
        el("h1", { class: "page", text: "Saved drafts" }),
        savedDraftLinks(saved),
        button(
          "Start a new definition",
          async () => {
            await startDraft(
              app,
              { language: app.session.preferences.definitionLanguage },
              "absent",
            );
            navigate("/new/meaning");
          },
          { class: "btn" },
        ),
      );
      return;
    }
  }
  if (!context.live()) return;
  // A link that names a different word than the saved draft asks before replacing it.
  const conflict =
    draft &&
    requestedWord &&
    draft.spelling &&
    draft.spelling !== requestedWord &&
    (countNodes(draft.text) || draft.meaning.trim());
  if (
    !draft ||
    (!conflict &&
      requestedWord &&
      !draft.spelling &&
      !countNodes(draft.text) &&
      !draft.meaning.trim())
  ) {
    try {
      draft = await startDraft(
        app,
        {
          spelling: requestedWord ?? "",
          meaning: requestedMeaning ?? "",
          language:
            requestedLanguage ?? app.session.preferences.definitionLanguage,
          step: 1,
        },
        draft ? { revision: draft.revision } : "absent",
      );
    } catch (error) {
      if (!(error instanceof DraftConflictError)) throw error;
      // Another tab started or changed the draft first. Show that draft once.
      // A storage row that never loads as a draft must not reload without end.
      reloadOnce(main, route);
      return;
    }
  } else if (conflict) {
    main.append(
      el("h1", { class: "page", text: "A draft is already saved" }),
      p(
        `This browser holds a draft for "${draft.spelling}". Starting a definition for "${requestedWord}" replaces it. Export the saved draft first if you want to keep it.`,
        "small",
      ),
      el(
        "div",
        { class: "actions", style: "margin-top:14px" },
        link(
          "Continue the saved draft",
          draft.step === 3
            ? formPath(draft)
            : `/new/${["meaning", "type", "form", "places", "publish"][draft.step - 1]}`,
          { class: "btn btn-primary" },
        ),
        button(
          `Start "${requestedWord}" instead`,
          async () => {
            try {
              await startDraft(
                app,
                {
                  spelling: requestedWord,
                  meaning: requestedMeaning ?? "",
                  language:
                    requestedLanguage ??
                    app.session.preferences.definitionLanguage,
                },
                { revision: draft!.revision },
              );
            } catch (error) {
              if (!(error instanceof DraftConflictError)) throw error;
              // The saved draft changed in another tab. Ask again with the current draft.
              reloadOnce(main, route);
              return;
            }
            navigate("/new/meaning");
          },
          { class: "btn" },
        ),
      ),
    );
    return;
  }
  if (!context.live()) return;
  conflictReloads = 0;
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
  for (const key of await app.store.keys("packages").catch(() => []))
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
    ) => {
      typedStatus.append(
        el(
          "p",
          { class: "small" },
          text("Already exists: "),
          link(spelling, routes.word(spelling, draft.language)),
          text(`. ${coverage}`),
        ),
      );
      // Only rendered rows are built, so initial page work stays bounded by
      // what the page shows no matter how many entries the word carries.
      const toRow = (entry: PackageEntry) =>
        el(
          "li",
          { tabindex: "-1" },
          link(
            entry.plain_text || "Open this definition",
            routes.definition(entry.event),
          ),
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
          () => {
            void renderRest();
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
      async function renderRest() {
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
          // Focus stays on the new rows without scrolling the page for
          // every batch.
          firstRow?.focus({ preventScroll: true });
          if (firstRow) lastFirst = firstRow;
          sinceYield += 1;
          if (shown < entries.length && sinceYield >= 10) {
            sinceYield = 0;
            await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }
        // The final focus target scrolls into view once rendering finishes,
        // so the focused row is visible instead of far below the viewport.
        lastFirst?.scrollIntoView({ block: "nearest" });
      }
      typedStatus.append(
        definitionsList,
        el(
          "div",
          { style: "margin-top:10px" },
          button(
            "Add a definition",
            async () => {
              continueWithWord(draft);
              if (await saver.flush()) navigate("/new/type");
            },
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
      if (entries.length)
        showExisting(
          entries,
          `Local package for ${draft.language}, snapshot ${shortSnapshot(packageData.snapshot)}.`,
        );
      else
        typedStatus.append(
          p(
            `No definition of this word is in the local package for ${draft.language}, snapshot ${shortSnapshot(packageData.snapshot)}. Other languages and servers are unknown.`,
            "meta",
          ),
        );
    } else if (!packageInvalid)
      typedStatus.append(
        p(
          "The word could not be checked. No usable local package is available for this language.",
          "small",
        ),
      );
    if (typedConsent !== key) {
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
    try {
      const result = await getWord(id, { signal: context.signal });
      if (!valid()) return;
      if (!result.definitions.length) {
        typedStatus.append(
          p(
            `This server has no definition of this word in snapshot ${shortSnapshot(result.snapshot)}. Other inventories are unknown.`,
            "meta",
          ),
        );
        return;
      }
      const definitionList = showExisting(
        [],
        `This server, snapshot ${shortSnapshot(result.snapshot)}. The list shows definitions in ${draft.language}.${result.definitions.length > 100 ? ` Only the first 100 of ${result.definitions.length} records are inspected. Open the word for the rest.` : ""}`,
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
          ),
        );
    } catch (error) {
      if (valid())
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
      "If one of these fits, add your definition to it instead of making a new word.",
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
      } else {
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
    if (!terms.length) {
      clearTimeout(slowTimer);
      local = { source, hits: [], error: "", slow: false };
      render();
      return;
    }
    if (pkg) {
      try {
        const found = await searchPackage(pkg, language, terms, {
          patterns: false,
          nearby: true,
          limit: 6,
          signal: context.signal,
        });
        if (!current()) return;
        clearTimeout(slowTimer);
        if (remote === null) nearbyLive.textContent = "";
        local = {
          source: "local",
          hits: found.hits[0],
          error: "",
          slow: false,
        };
        render();
        return;
      } catch (error) {
        if (!current()) return;
        clearTimeout(slowTimer);
        if (remote === null) nearbyLive.textContent = "";
        if (error instanceof PackageValidationError) {
          local = {
            source: localFailure(error),
            hits: [],
            error: "",
            slow: false,
          };
          render();
          return;
        }
        if (
          error instanceof SearchQueryTooLongError ||
          (error instanceof SearchBudgetError && error.phase === "search")
        ) {
          local = {
            source: "local",
            hits: [],
            error: describe(error),
            slow: false,
          };
          render();
          return;
        }
        local = {
          source: "pending",
          hits: [],
          error: describe(error),
          slow: false,
        };
        render();
        return;
      }
    }
    clearTimeout(slowTimer);
    local = {
      source,
      hits: [],
      error: tooLong(texts) ? new SearchQueryTooLongError().message : "",
      slow: false,
    };
    render();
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
        action: async () => {
          continueWithWord(draft);
          if (!(await saver.flush())) return;
          navigate("/new/type");
        },
      },
      extra: [
        button(
          "Discard draft",
          async () => {
            if (!confirm("Discard this draft? This cannot be undone.")) return;
            try {
              await discardDraft(app, draft);
            } catch (error) {
              if (!(error instanceof DraftConflictError)) throw error;
              // Another tab saved newer work. Show it, and ask again from that draft.
              saver.detach();
              navigate(route.path, { replace: true });
              app.announce(
                "The draft changed in another tab. Nothing was discarded. The newer draft is shown.",
              );
              return;
            }
            navigate("/");
          },
          { class: "btn btn-quiet" },
        ),
      ],
    }),
  );
  void highlightPlaceholders;
}

let conflictReloads = 0;
/**
 * Shows the page again after a storage conflict, at most twice in a row.
 * A row that never loads as a draft gets an explanation instead of a loop.
 */
function reloadOnce(main: HTMLElement, route: Route) {
  if (conflictReloads++ >= 2) {
    main.replaceChildren(
      el("h1", { class: "page", text: "Add a word" }),
      p(
        "The saved draft keeps changing while this page loads. Close other tabs of this site, then reload this page.",
        "notice",
      ),
    );
    return;
  }
  navigate(`${route.path}${route.params.size ? `?${route.params}` : ""}`, {
    replace: true,
  });
}
/** The choice for a draft saved by an older build: export, convert, or discard. */
function renderLegacyDraft(
  app: App,
  main: HTMLElement,
  route: Route,
  legacy: { stored: Record<string, unknown> },
) {
  const stored = legacy.stored;
  const word = typeof stored.word === "string" ? stored.word : "";
  const preview = convertLegacyDraft(stored);
  main.append(
    el("h1", { class: "page", text: "An older draft is saved" }),
    p(
      `This browser holds a draft${word ? ` for "${word}"` : ""} from an earlier version of this site. That version saved a license and an attribution of its own. New definitions now publish under CC0 1.0 without attribution text, so those two fields are not converted. Export the old draft to keep every field, convert it into a draft for this wizard, or discard it.`,
      "small",
    ),
  );
  const details = el("dl", { class: "small" });
  for (const [label, key] of [
    ["Word", "word"],
    ["Language", "language"],
    ["Definition", "text"],
    ["Places", "places"],
    ["Gloss", "gloss"],
    ["Notes", "notes"],
    ["License", "license"],
    ["Attribution", "attribution"],
    ["Type", "kind"],
  ] as const) {
    const value = stored[key];
    if (typeof value !== "string" || !value.trim()) continue;
    details.append(
      el("dt", { text: label }),
      el("dd", {
        text:
          key === "kind"
            ? kindLabel(value)
            : value.length > 400
              ? `${value.slice(0, 400)}…`
              : value,
      }),
    );
  }
  main.append(details);
  const reload = () =>
    navigate(`${route.path}${route.params.size ? `?${route.params}` : ""}`, {
      replace: true,
    });
  const notice = el("div", { role: "status", "aria-live": "polite" });
  /**
   * Another tab changed the row after this page loaded it. Nothing was
   * changed here. The old copy this page shows stays available for export,
   * and the page then shows what storage holds now.
   */
  const conflict = () => {
    notice.replaceChildren(
      el(
        "p",
        { class: "notice" },
        text(
          "The saved draft changed in another tab after this page loaded the old draft. Nothing was converted or discarded. Export the old copy shown here if you want to keep it, then continue with the current draft. ",
        ),
        button("Export the old copy", () => exportDraft(preview, stored), {
          class: "btn btn-quiet",
        }),
        text(" "),
        button("Show the current draft", reload, {
          class: "btn btn-quiet",
        }),
      ),
    );
  };
  main.append(
    notice,
    el(
      "div",
      { class: "actions", style: "margin-top:14px" },
      button("Export the old draft", () => exportDraft(preview, stored), {
        class: "btn btn-quiet",
      }),
      button(
        "Convert it into a new draft",
        async () => {
          try {
            // The exact old value is compared inside the transaction, so a
            // newer draft from another tab is never replaced.
            await app.store.replaceDraft(
              DRAFT_KEY,
              convertLegacyDraft(stored),
              stored,
            );
          } catch (error) {
            if (!(error instanceof DraftConflictError)) throw error;
            conflict();
            return;
          }
          reload();
        },
        { class: "btn btn-primary" },
      ),
      button(
        "Discard the old draft",
        async () => {
          if (!confirm("Discard the old draft? This cannot be undone.")) return;
          try {
            await app.store.replaceDraft(DRAFT_KEY, null, stored);
          } catch (error) {
            if (!(error instanceof DraftConflictError)) throw error;
            conflict();
            return;
          }
          reload();
        },
        { class: "btn btn-quiet" },
      ),
    ),
  );
}
