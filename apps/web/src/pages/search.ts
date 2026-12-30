import { meaningPrivacy } from "../components/meaning-privacy.ts";
import { meaningSearchGroup } from "../components/meaning-search.ts";
import {
  matchGroup,
  type SearchGroup,
} from "../../../../packages/search/src/index.ts";
import { naturalLanguageNote } from "../../../../packages/search/src/pattern.ts";
import {
  previewEntryForHit,
  searchPackage,
  PackageValidationError,
  type PackageSearchResult,
} from "../data/package-search.ts";
import { savedPackage } from "../data/saved-package.ts";
import { kindLabel } from "../model/types.ts";
import {
  isPatternQuery,
  SEARCH_QUERY_LENGTH_LIMIT,
  SearchQueryTooLongError,
} from "../../../../packages/search/src/index.ts";
/**
 * Search results. The header holds the query. The page shows a count line,
 * the definition-language select, and compact three-line rows.
 */
import {
  el,
  icon,
  link,
  p,
  text,
  button,
  checkbox,
  describe,
  append,
} from "../lib/dom.ts";
import {
  listedLanguage,
  languageName,
  placeGlyph,
  plural,
  shownValue,
} from "../lib/format.ts";
import {
  navigate,
  rememberState,
  routes,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App } from "../app/context.ts";
import {
  downloadPackage,
  isV2,
  type CachedPackage,
  type LocalHit,
} from "../data/search.ts";
import {
  getManifest,
  getPreferredView,
  getWord,
  loadDefinition,
  remoteSearch,
  retryAtOf,
  selfPeer,
  TransportError,
} from "../data/api.ts";
import type {
  DefinitionBody,
  SearchHit,
  WordResponse,
} from "../model/types.ts";
import {
  PERSONAL_NOT_READY_REASON,
  viewScores,
  wantsRankingInputs,
  type ViewScores,
} from "../components/localview.ts";
import {
  judgmentControl,
  scoreDetails,
  updateJudgmentControl,
} from "../components/judgment.ts";
import type { ChoiceTarget } from "../components/choice-description.ts";
import {
  attribution,
  identityLink,
  sourceDate,
} from "../components/attribution.ts";
import { zbalermorna } from "../lib/zbalermorna.ts";
import { placeMarker, plainText } from "../model/richtext.ts";
import { appendReadRetry } from "../components/readretry.ts";

const PAGE_SIZE = 20;
const RESULT_LIMIT = 1000;
const disclosedSearchSessions = new WeakSet<App["session"]>();
interface SearchState {
  query: string;
  language: string;
  source: "local" | "remote";
  snapshot: string;
  view: string | null;
  /**
   * The reader's view choice when the results were fetched: a signed view ID,
   * or null for the server's view. Results are restored only under the same
   * choice. Older saved state without this field is not restored.
   */
  choice?: string | null;
  groups: Record<
    SearchGroup,
    { hits: SearchHit[]; next: string | null; cursors: string[] }
  >;
  allLojban: boolean;
  complete: boolean;
  segmentation?: "complete" | "limited";
}
/**
 * Appends plain text with the query highlighted. Every character stays
 * literal. A circled numeral in plain text is text, because plain text cannot
 * say whether it was a place reference. Markers come from the signed body.
 */
function appendHighlighted(node: HTMLElement, value: string, query: string) {
  const q = query.toLocaleLowerCase("en");
  for (const part of [value]) {
    if (!part) continue;
    const lower = part.toLocaleLowerCase("en");
    let index = 0;
    for (;;) {
      const found = q ? lower.indexOf(q, index) : -1;
      if (found === -1) break;
      if (found > index)
        node.append(el("bdi", { text: part.slice(index, found) }));
      node.append(el("mark", { text: part.slice(found, found + q.length) }));
      index = found + q.length;
    }
    if (index < part.length)
      node.append(el("bdi", { text: part.slice(index) }));
  }
}
/** A preview from plain text. Literal, with the query highlighted. */
function previewText(value: string, query: string): HTMLElement {
  const node = el("p", { class: "text" });
  appendHighlighted(node, value, query);
  return node;
}
/**
 * A preview from the signed rich text. Only a structured place node becomes
 * a marker. Links, code, and operands show their text without markup.
 */
function previewRich(
  node: HTMLElement,
  paragraphs: DefinitionBody["text"],
  query: string,
) {
  node.replaceChildren();
  paragraphs.forEach((paragraph, index) => {
    if (index) node.append(text(" "));
    for (const item of paragraph) {
      if (typeof item === "string") appendHighlighted(node, item, query);
      else if (typeof item === "number") node.append(placeMarker(item, null));
      else if ("label" in item) appendHighlighted(node, item.label, query);
      else if ("code" in item) node.append(el("code", { text: item.code }));
      else if ("operand" in item)
        node.append(el("span", { class: "operand", text: item.operand }));
    }
  });
}
export async function searchPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  const personal = wantsRankingInputs(app);
  const choice = getPreferredView();
  const query = route.params.get("q") ?? "";
  const language =
    route.params.get("lang") ??
    route.params.get("language") ??
    app.session.preferences.definitionLanguage;
  const includeRetired = route.params.get("retired") === "1";
  context.title(query ? `Search: ${query}` : "Search");
  main.className = "surface-search";
  main.append(
    el("h1", { class: "sr", text: query ? `Search: ${query}` : "Search" }),
  );
  const countLine = el("div", { class: "count-line" });
  const count = el("p", {
    class: query ? "count sr" : "count",
    "aria-live": "polite",
    text: "",
  });
  const languageSelect = el("select", {
    class: "inline-select",
    "aria-label": "Definition language",
  });
  countLine.append(
    count,
    el(
      "label",
      {},
      el("span", { class: "sr", text: "Definition language" }),
      languageSelect,
    ),
  );
  const results = el("section", { "aria-label": "Search results" });
  const missing = el("div", { class: "missing-line" });
  // A pending note for the wait before the result groups exist. The groups
  // replace it with their own "Searching…" status once they render.
  const searching = p("Searching…", "meta");
  if (query) results.append(searching);
  main.append(countLine, results, missing);
  // Language options come from the manifest and the cached packages.
  const languages = new Set<string>([language, "en"]);
  const packageKeys = app.session.storageAvailable
    ? await app.store.keys("packages").catch(() => [])
    : [];
  for (const key of packageKeys) languages.add(key);
  const fillLanguages = () => {
    languageSelect.replaceChildren();
    for (const tag of [...languages]
      .filter((tag) => tag === language || listedLanguage(tag))
      .sort())
      languageSelect.append(
        el("option", {
          value: tag,
          text: languageName(tag),
          selected: tag === language,
        }),
      );
  };
  fillLanguages();
  let languageRequest = 0;
  languageSelect.addEventListener("change", async () => {
    const request = ++languageRequest;
    const value = languageSelect.value;
    try {
      await app.session.setPreferences({
        definitionLanguage: value,
      });
    } catch {
      if (context.live() && request === languageRequest)
        languageSelect.value = app.session.preferences.definitionLanguage;
      return;
    }
    if (context.live() && request === languageRequest)
      navigate(routes.search(query, value));
  });
  if (query.length > SEARCH_QUERY_LENGTH_LIMIT) {
    searching.remove();
    results.append(p(new SearchQueryTooLongError().message, "notice"));
    return;
  }
  const punctuationNote = naturalLanguageNote(query);
  if (punctuationNote) main.append(p(punctuationNote, "meta"));
  // Search source: the downloaded package in local mode, otherwise this server.
  let cached: CachedPackage | undefined;
  let packageProblem: "storage" | "unreadable" | "invalid" | undefined =
    app.session.storageAvailable ? undefined : "storage";
  let initialLocal: PackageSearchResult | undefined;
  if (
    app.session.preferences.searchMode === "local" &&
    app.session.storageAvailable
  ) {
    let stored: unknown;
    try {
      stored = await app.store.get("packages", language);
    } catch {
      packageProblem = "unreadable";
    }
    if (packageProblem === undefined) {
      try {
        cached = savedPackage(stored, language) ?? undefined;
      } catch (error) {
        if (!(error instanceof PackageValidationError)) throw error;
        if (!context.live()) return;
        packageProblem = "invalid";
        app.announce(describe(error));
      }
    }
  }
  if (cached) {
    try {
      initialLocal = await searchPackage(
        cached,
        language,
        query ? [query] : [],
        {
          signal: context.signal,
          view: choice,
          includeRetired,
          ...(query && isPatternQuery(query)
            ? { group: "lojban" as const }
            : { grouped: true }),
        },
      );
    } catch (error) {
      if (!context.live()) return;
      if (error instanceof PackageValidationError) {
        cached = undefined;
        packageProblem = "invalid";
        app.announce(describe(error));
      } else {
        searching.remove();
        results.append(p(describe(error), "notice"));
        return;
      }
    }
  }
  if (!context.live()) return;
  if (query && isPatternQuery(query))
    results.before(
      p(
        cached && cached.version !== 2
          ? "This package has no rafsi data. Pattern results cover headwords only."
          : "Pattern results match headwords first, then retained rafsi claims. Each word lists at most 64 rafsi.",
        "meta",
      ),
    );
  if (!cached)
    getManifest({ signal: context.signal })
      .then((manifest) => {
        if (!context.live()) return;
        for (const pkg of manifest.packages) languages.add(pkg.language);
        fillLanguages();
      })
      .catch(() => {});
  countLine.before(meaningPrivacy(app, language, context));
  if (cached && query) {
    let missingEvidence = false;
    let differentView =
      !!choice && !!cached.search_view && cached.search_view !== choice;
    // Compact packages name the view once. The older form names it per entry.
    if (!cached.search_view)
      for (const entry of cached.entries) {
        const view =
          typeof entry.search_status === "object"
            ? entry.search_status.view
            : undefined;
        if (!view) missingEvidence = true;
        else if (choice && view !== choice) differentView = true;
      }
    if (missingEvidence || differentView)
      results.before(
        el(
          "p",
          { class: "notice" },
          text(
            "This package cannot tell you which definitions are retired in this view. ",
          ),
          text(
            differentView
              ? "Use server search for this view in "
              : "Download a new package in ",
          ),
          link("Settings", routes.preferences),
          text(
            !isPatternQuery(query) && !initialLocal?.allLojban
              ? ". Definitions comes first."
              : ".",
          ),
        ),
      );
  }

  const provenanceBody = el("div", {
    class: "body",
    style: "overflow-wrap:anywhere",
  });
  const provenance = el(
    "details",
    { class: "disclosure small" },
    el("summary", {}, icon("chevron", "chev"), "Search source and snapshot"),
    provenanceBody,
  );
  if (query || cached) results.before(provenance);
  if (!query) {
    searching.remove();
    count.textContent = "Type a word or a meaning to search.";
    results.append(el("p", {}, link("Recent submissions", routes.recent)));
    if (app.session.preferences.searchMode === "local" && !cached) {
      const note =
        packageProblem === "invalid"
          ? p(
              `The saved search package for ${languageName(language)} is invalid. Searches use this server.`,
              "small",
            )
          : packageProblem === "unreadable"
            ? p(
                `The saved search package for ${languageName(language)} could not be read. Searches use this server.`,
                "small",
              )
            : packageProblem === "storage"
              ? p(
                  "Browser storage is unavailable. Searches use this server.",
                  "small",
                )
              : el(
                  "p",
                  { class: "small" },
                  text(
                    `No downloaded search package for ${languageName(language)}. Searches use this server until one is downloaded in `,
                  ),
                  link("Settings", routes.preferences),
                  text("."),
                );
      results.append(note);
    } else if (cached)
      provenanceBody.append(
        p(`Local search package from snapshot ${cached.snapshot}.`, "meta"),
      );
    missing.append(
      p("Missing a word for this?"),
      link("Add it", routes.add, { class: "btn" }),
    );
    return;
  }
  results.setAttribute("aria-busy", "true");
  const remoteSource = p(
    `Search sends this query to ${selfPeer.label}.`,
    "meta",
  );
  remoteSource.hidden = true;
  if (!cached) results.before(remoteSource);
  let disclosed =
    app.session.preferences.remoteSearchDisclosed ||
    disclosedSearchSessions.has(app.session);
  const discloseRemote = async () => {
    if (disclosed) return;
    remoteSource.hidden = false;
    // Let the visible statement reach the screen before the first query leaves.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    if (!context.live()) return;
    disclosed = true;
    disclosedSearchSessions.add(app.session);
    if (app.session.storageAvailable) {
      try {
        await app.session.setPreferences({ remoteSearchDisclosed: true });
      } catch {
        // Reading stays available when this preference cannot be saved.
      }
    }
  };
  const saved = history.state?.dictionarySearch as SearchState | undefined;
  let snapshot = cached?.snapshot ?? context.update?.manifest.snapshot ?? "";
  let view = choice ?? context.update?.manifest.view ?? null;
  let allLojban = initialLocal?.allLojban ?? false;
  let segmentation = initialLocal?.segmentation;
  let expanding = !!context.update?.depth;
  const pattern = isPatternQuery(query);
  const segmentationNote = p(
    "Word segmentation reached a limit. Some sequence matches or word cards can be missing. Ordinary text matching remains available.",
    "notice",
  );
  segmentationNote.hidden = true;
  results.before(segmentationNote);
  const groups = {} as Record<
    SearchGroup,
    {
      node: HTMLElement;
      rows: HTMLElement;
      status: HTMLElement;
      end: HTMLElement;
      hits: SearchHit[];
      next: string | null;
      cursors: Set<string>;
      stopped: boolean;
      total: number;
      initial: LocalHit[];
      loaded: boolean;
      failed: boolean;
    }
  >;
  for (const [index, key] of (["lojban", "definitions"] as const).entries()) {
    const label = key === "lojban" ? "Lojban words" : "Definitions";
    const heading = el("h2", {
      id: `search-${key}`,
      text: label,
    });
    const status = el("span", {
      class: "count",
      text: "Searching…",
      tabindex: "-1",
    });
    const rows = el("div");
    const end = el("div", { class: "end-line" });
    const node = el(
      "section",
      { class: "result-group", "aria-labelledby": heading.id },
      el("div", { class: "result-group-heading" }, heading, status),
      rows,
      end,
    );
    node.hidden = pattern && key === "definitions";
    groups[key] = {
      node,
      rows,
      status,
      end,
      hits: [],
      next: null,
      cursors: new Set(),
      stopped: false,
      total: initialLocal?.totals[index] ?? 0,
      initial: initialLocal?.hits[index] ?? [],
      loaded: false,
      failed: false,
    };
  }
  const remember = () => {
    if (!context.live()) return;
    const state: SearchState = {
      query,
      language,
      source: cached ? "local" : "remote",
      snapshot,
      view,
      choice,
      segmentation,
      allLojban,
      complete: groups.lojban.loaded && (pattern || groups.definitions.loaded),
      groups: Object.fromEntries(
        Object.entries(groups).map(([key, group]) => [
          key,
          {
            hits: group.hits,
            next: group.next,
            cursors: [...group.cursors],
          },
        ]),
      ) as SearchState["groups"],
    };
    rememberState({ dictionarySearch: state });
  };
  const appendHits = (key: SearchGroup, hits: SearchHit[]) => {
    const group = groups[key];
    group.loaded = true;
    for (const hit of hits) {
      group.hits.push(hit);
      group.rows.append(
        hitRow(
          app,
          hit,
          query,
          language,
          cached ? null : { snapshot, view: view! },
          context,
          personal,
        ),
      );
    }
  };
  let initialized = false;
  let meaningCount = "";
  let lexicalCount = "";
  let initialBlock: HTMLElement | null = null;
  let retryCount = context.readRetryAttempt ?? 0;
  let retrying = false;
  const orderedGroups = () =>
    allLojban || pattern
      ? [groups.lojban, groups.definitions]
      : [groups.definitions, groups.lojban];
  const groupSummary = (group: typeof groups.lojban) => {
    const label = group === groups.lojban ? "Lojban" : "definition";
    if (!group.loaded)
      return `${label === "Lojban" ? label : "Definition"} results are unavailable.`;
    const total = cached ? group.total : group.hits.length;
    const amount = cached ? total.toLocaleString("en-US") : String(total);
    const shown =
      cached && total !== group.hits.length
        ? `, ${group.hits.length.toLocaleString("en-US")} shown`
        : "";
    return `${amount}${!cached && group.next ? " or more" : ""} ${label} ${total === 1 && (cached || !group.next) ? "result" : "results"}${shown}.`;
  };
  const announceCounts = () => {
    if (!initialized || expanding || !context.live()) return;
    const message = initialBlock
      ? "Results are unavailable."
      : orderedGroups()
          .filter((group) => !group.node.hidden)
          .map(groupSummary)
          .join(" ");
    lexicalCount = message;
    if (count.textContent !== message) count.textContent = message;
  };
  const announceMeaning = () => {
    if (!initialized || !context.live()) return;
    if (!meaningCount) {
      announceCounts();
      return;
    }
    // Keep the last settled lexical counts when meaning finishes in the same
    // task, or while a lexical expansion still waits for its remaining rows.
    const message = `${lexicalCount} ${meaningCount}`;
    if (count.textContent !== message) count.textContent = message;
  };
  const refresh = () => {
    provenanceBody.replaceChildren(
      p(
        cached
          ? `Source: the downloaded ${languageName(language)} package in this browser.`
          : Object.values(groups).some((group) => group.loaded)
            ? `Searched on ${selfPeer.label}.`
            : `Search server: ${selfPeer.label}.`,
        "meta",
      ),
      p(
        cached
          ? `Local search package from snapshot ${snapshot}.`
          : `Snapshot: ${snapshot || "unknown"}`,
        "meta",
      ),
      p(
        `View: ${cached ? "not evaluated in the local index" : (view ?? "unknown")}`,
        "meta",
      ),
    );
    segmentationNote.hidden = segmentation !== "limited";
    const ordered = orderedGroups();
    // Keep the DOM order equal to the reading and keyboard order.
    const before = results.firstElementChild;
    if (!initialBlock && before !== ordered[0].node) {
      const [first, second] = ordered.map((group) => group.node);
      // Moving an element drops its focus, and the groups are on the page
      // before the first response. When both groups are already here, move
      // only the one that does not hold the reader's focus.
      const present =
        first.parentElement === results && second.parentElement === results;
      if (!present) results.prepend(first, second);
      else if (
        !(
          first.compareDocumentPosition(second) &
          Node.DOCUMENT_POSITION_FOLLOWING
        )
      ) {
        if (second.contains(document.activeElement)) second.before(first);
        else first.after(second);
      }
    }
    for (const [key, group] of Object.entries(groups) as [
      SearchGroup,
      typeof groups.lojban,
    ][]) {
      const remaining = cached
        ? group.total - group.hits.length
        : group.next
          ? null
          : 0;
      const statusText = !group.loaded
        ? group.failed
          ? "Results are unavailable."
          : "Searching…"
        : `· ${group.hits.length}${remaining === null ? "+" : cached && remaining > 0 ? ` of ${group.total}` : ""}`;
      if (group.status.textContent !== statusText)
        group.status.textContent = statusText;
      group.status.setAttribute(
        "aria-label",
        group.loaded || group.failed ? groupSummary(group) : statusText,
      );
      group.end.replaceChildren();
      if (remaining === null || remaining > 0) {
        group.end.append(
          text(remaining === null ? "More results… " : `${remaining} more… `),
        );
        for (const [label, all] of [
          ["Show more", false],
          ["Show all", true],
        ] as const) {
          const more = button(
            label,
            async () => {
              if (expanding || group.stopped || !context.live()) return;
              const firstNew = group.hits.length;
              expanding = true;
              refresh();
              try {
                do {
                  await loadNext(key, all && !!cached);
                } while (
                  all &&
                  !cached &&
                  context.live() &&
                  !group.stopped &&
                  group.next &&
                  group.hits.length < RESULT_LIMIT
                );
              } catch (error) {
                if (context.live()) showError(key, error);
              } finally {
                expanding = false;
                if (context.live()) {
                  refresh();
                  const target =
                    group.rows.querySelectorAll<HTMLElement>("article .hw")[
                      firstNew
                    ] ??
                    group.rows.querySelector<HTMLElement>(
                      ".read-error button",
                    ) ??
                    group.end.querySelector<HTMLElement>(
                      "button:not(:disabled)",
                    ) ??
                    group.status;
                  target.focus();
                  announceCounts();
                }
              }
            },
            { class: "btn btn-quiet" },
          );
          more.disabled =
            expanding || group.stopped || group.hits.length >= RESULT_LIMIT;
          group.end.append(more);
        }
        if (group.hits.length >= RESULT_LIMIT)
          group.end.append(
            p("The browser limit is reached. Refine your search.", "meta"),
          );
      }
    }
    for (const control of results.querySelectorAll<HTMLButtonElement>(
      "section[aria-labelledby=meaning-heading] .end-line button",
    ))
      control.disabled =
        expanding ||
        control.closest("section")?.getAttribute("aria-busy") === "true";
  };
  const errorReason = (error: unknown) =>
    error instanceof TransportError && !cached
      ? {
          key: `transport:${error.message}`,
          node: el(
            "p",
            { class: "notice" },
            text(`${error.message} Download a search package in `),
            link("Settings", routes.preferences),
            text(" to search without a connection."),
          ),
        }
      : { key: `text:${describe(error)}`, node: p(describe(error), "notice") };
  const showError = (key: SearchGroup, error: unknown) => {
    const group = groups[key];
    group.failed = true;
    const notice = el("div", { class: "read-error", tabindex: "-1" });
    notice.append(errorReason(error).node);
    appendReadRetry(notice, error, context, app.announce);
    group.rows.append(notice);
  };
  const loadNext = async (key: SearchGroup, all = false, depth = RESULT_LIMIT) => {
    const group = groups[key];
    if (!context.live() || group.stopped || group.hits.length >= RESULT_LIMIT)
      return;
    const limit = Math.min(
      all ? RESULT_LIMIT : PAGE_SIZE,
      depth - group.hits.length,
      cached ? Math.max(0, group.total - group.hits.length) : RESULT_LIMIT,
    );
    if (cached) {
      let hits = group.initial;
      if (group.hits.length || limit > hits.length) {
        const page = await searchPackage(cached, language, [query], {
          group: key,
          offset: group.hits.length,
          limit,
          signal: context.signal,
          view: choice,
          includeRetired,
        });
        if (!context.live()) return;
        hits = page.hits[0];
        group.total = page.totals[0];
        if (page.segmentation === "limited") segmentation = "limited";
      }
      appendHits(key, hits.slice(0, limit));
    } else {
      await discloseRemote();
      if (!context.live()) return;
      const page = await remoteSearch(
        query,
        language,
        limit,
        snapshot ? { snapshot, view: view! } : null,
        group.next,
        {
          signal: context.signal,
          retired: includeRetired,
          group: key,
          view: choice,
        },
      );
      if (!context.live()) return;
      if (page.hits.length > limit) {
        group.stopped = true;
        throw new Error(
          "Search pagination returned too many results. Start a new search to retry.",
        );
      }
      if (
        (page.next !== null &&
          (group.cursors.has(page.next) || !page.hits.length)) ||
        page.hits.some(
          (hit, index) =>
            group.hits.some((prior) => prior.word_id === hit.word_id) ||
            page.hits
              .slice(0, index)
              .some((prior) => prior.word_id === hit.word_id),
        )
      ) {
        group.stopped = true;
        throw new Error(
          "Search pagination repeated a cursor or result. Start a new search to retry.",
        );
      }
      if (
        page.next &&
        page.hits.every((hit) => matchGroup(hit.match) !== key)
      ) {
        group.stopped = true;
        throw new Error(
          "Search pagination returned no matches for this group. Start a new search to retry.",
        );
      }
      snapshot = page.snapshot;
      view = page.view;
      group.next = page.next;
      allLojban = page.all_lojban ?? allLojban;
      if (page.segmentation === "limited") segmentation = "limited";
      if (group.next) group.cursors.add(group.next);
      appendHits(
        key,
        page.hits.filter((hit) => matchGroup(hit.match) === key),
      );
    }
    remember();
    refresh();
  };
  // Show the groups with their "Searching…" status before the first
  // lexical request waits, so a slow server search never leaves an empty
  // body. A local search first waits for the package worker above, with
  // the single "Searching…" note, and shows the groups after that.
  searching.remove();
  results.append(...orderedGroups().map((group) => group.node));
  const restorable =
    !context.readRetryAttempt && !context.update?.depth &&
    saved &&
    saved.complete === true &&
    saved.query === query &&
    saved.language === language &&
    saved.source === (cached ? "local" : "remote") &&
    "choice" in saved &&
    (saved.choice ?? null) === choice &&
    saved.groups &&
    (["lojban", "definitions"] as const).every((key) => {
      const group = saved.groups[key];
      return (
        group &&
        Array.isArray(group.hits) &&
        group.hits.length <= RESULT_LIMIT &&
        Array.isArray(group.cursors) &&
        group.cursors.length <= RESULT_LIMIT
      );
    }) &&
    (cached
      ? saved.snapshot === cached.snapshot
      : /^sha256:[0-9a-f]{64}$/.test(saved.snapshot) &&
        typeof saved.view === "string");
  const finishLoad = () => {
    expanding = false;
    results.setAttribute("aria-busy", "false");
    if (Object.values(groups).some((group) => group.loaded))
      remoteSource.hidden = true;
    refresh();
    for (const group of Object.values(groups))
      if (
        group.loaded &&
        !group.hits.length &&
        !group.rows.querySelector(".notice")
      )
        group.rows.append(p("No matches in this group.", "small"));
  };
  const activeKeys = pattern
    ? (["lojban"] as const)
    : (["lojban", "definitions"] as const);
  const loadInitial = async () => {
    const initialErrors: unknown[] = [];
    for (const key of activeKeys) {
      try {
        const depth = Math.min(RESULT_LIMIT, context.update?.depth?.[key] ?? 0);
        await loadNext(key, !!cached, Math.max(PAGE_SIZE, depth));
        while (context.live() && groups[key].next && groups[key].hits.length < depth)
          await loadNext(key, false, depth);
      } catch (error) {
        if (context.live()) {
          initialErrors.push(error);
          showError(key, error);
          groups[key].failed = true;
          refresh();
        }
      }
      if (!context.live()) return;
    }
    if (
      activeKeys.every((key) => groups[key].failed && !groups[key].loaded && !groups[key].hits.length)
    ) {
      for (const group of Object.values(groups)) group.node.remove();
      const block = el(
        "div",
        { class: "read-error", tabindex: "-1" },
        el("h2", { class: "section", text: "Results are unavailable." }),
      );
      const seen = new Set<string>();
      for (const error of initialErrors) {
        const reason = errorReason(error);
        if (!seen.has(reason.key)) {
          seen.add(reason.key);
          block.append(reason.node);
        }
      }
      if (retryCount > 0) {
        const message = `Still unavailable after retry ${retryCount}.`;
        block.append(p(message, "notice"));
        app.announce(`${message} ${describe(initialErrors[0])}`);
      }
      const retryAt = initialErrors.reduce<number | null>((max, err) => {
        const at = retryAtOf(err);
        return at !== null && (max === null || at > max) ? at : max;
      }, null);
      const retryBtn = button("Retry search", async () => {
        if (retrying || expanding || !context.live()) return;
        if ((await context.allowRedraw?.()) === false || !context.live()) return;
        retrying = true;
        expanding = true;
        retryBtn.disabled = true;
        try {
          if (retryAt !== null && retryAt > Date.now())
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, retryAt - Date.now());
              context.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
            });
          if (!context.live()) return;
          retryCount++;
          snapshot = cached?.snapshot ?? context.update?.manifest.snapshot ?? "";
          view = choice ?? context.update?.manifest.view ?? null;
          for (const key of activeKeys) {
            const g = groups[key];
            g.loaded = g.failed = g.stopped = false;
            g.next = null;
            g.hits = [];
            g.cursors.clear();
            g.rows.replaceChildren();
            g.end.replaceChildren();
          }
          results.setAttribute("aria-busy", "true");
          await loadInitial();
        } finally {
          retrying = false;
          if (context.live()) {
            finishLoad();
            announceCounts();
          }
        }
      });
      block.append(retryBtn);
      const focused = initialBlock?.contains(document.activeElement);
      if (initialBlock) initialBlock.replaceWith(block);
      else results.prepend(block);
      initialBlock = block;
      if (focused) block.focus({ preventScroll: true });
    } else if (initialBlock) {
      initialBlock.remove();
      initialBlock = null;
      results.prepend(...orderedGroups().map((group) => group.node));
    }
  };
  if (restorable) {
    snapshot = saved.snapshot;
    view = saved.view;
    allLojban = cached ? (initialLocal?.allLojban ?? false) : saved.allLojban;
    segmentation = cached ? initialLocal?.segmentation : saved.segmentation;
    for (const key of activeKeys) {
      const group = groups[key];
      group.next = saved.groups[key].next;
      group.cursors = new Set(saved.groups[key].cursors);
      try {
        if (cached) {
          const page = await searchPackage(cached, language, [query], {
            group: key,
            limit: saved.groups[key].hits.length,
            signal: context.signal,
            view: choice,
            includeRetired,
          });
          if (!context.live()) return;
          group.total = page.totals[0];
          appendHits(key, page.hits[0]);
        } else appendHits(key, saved.groups[key].hits);
      } catch (error) {
        if (context.live()) showError(key, error);
      }
    }
  } else {
    await loadInitial();
  }
  if (!context.live()) return;
  finishLoad();
  initialized = true;
  announceCounts();
  const retired = el("span", { class: "meta" });
  retired.append(
    checkbox("Include retired results", includeRetired, (checked) => {
      const params = new URLSearchParams(route.params);
      if (checked) params.set("retired", "1");
      else params.delete("retired");
      navigate(`/search?${params}`);
    }),
  );
  missing.append(
    p("Missing a word for this?"),
    link(
      "Add it",
      `${routes.add}?meaning=${encodeURIComponent(query)}&lang=${encodeURIComponent(language)}`,
      { class: "btn" },
    ),
    retired,
  );
  if (!pattern) {
    const meanings = meaningSearchGroup(
      results,
      query,
      language,
      cached || !snapshot || !view ? null : { snapshot, view },
      choice,
      app,
      context,
      (hit, source) =>
        hitRow(app, hit, query, language, source, context, personal),
      {
        busy: () => expanding,
        changed: announceMeaning,
        summary: (message) => {
          meaningCount = message;
        },
        async run(work) {
          if (expanding || !context.live()) return;
          expanding = true;
          refresh();
          try {
            await work();
          } finally {
            expanding = false;
            if (context.live()) {
              refresh();
              announceMeaning();
            }
          }
        },
      },
    ).catch(() => {});
    if (context.update?.key?.startsWith("meaning:")) await meanings;
  }
}

function hitRow(
  app: App,
  hit: SearchHit,
  query: string,
  language: string,
  remote: { snapshot: string; view: string } | null,
  context: RenderContext,
  personal: boolean,
): HTMLElement {
  const row = el("article", { class: "hit", "data-key": `${matchGroup(hit.match)}:${hit.word_id}` });
  const line1 = el("div", { class: "line1" });
  const headword = link(
    hit.word.spelling,
    routes.word(hit.word.spelling, language),
    { class: "hw", lang: "jbo" },
  );
  if (hit.match === "rafsi-pattern" && !isPatternQuery(query))
    line1.append(text(`${query} ← `, "meta"));
  line1.append(headword);
  const zb =
    app.session.preferences.orthography === "zbalermorna"
      ? zbalermorna(hit.word.spelling)
      : null;
  if (zb)
    line1.append(
      el("span", { class: "zbalermorna", "aria-hidden": "true", text: zb }),
    );
  const kind = hit.preview?.word_kind;
  const rafsiSpan = el("span", { class: "rafsi", lang: "jbo" });
  rafsiSpan.hidden = true;
  line1.append(rafsiSpan);
  if (kind && kind !== "unknown") line1.append(text(kindLabel(kind), "meta"));
  const status = hit.preview?.status;
  const retired = status === "retired" || status === "deprecated";
  if (retired || (remote && status && status !== "active"))
    line1.append(
      el("span", {
        class: "meta",
        text: retired ? "Retired result" : `status: ${status}`,
        title: remote
          ? "The status of this publication in this view."
          : "This package lists the definition under retired results.",
      }),
    );
  const selmaho = el("span", { class: "meta", lang: "jbo" });
  selmaho.hidden = true;
  line1.append(selmaho);
  row.append(line1);
  const previewId = hit.preview?.event ?? hit.definitions[0];
  const textNode = hit.preview
    ? previewText(hit.preview.plain_text, query)
    : p("Preview unavailable.", "small");
  textNode.lang = language;
  row.append(textNode);
  const line3 = el("div", { class: "line3" });
  const meta = el("span", { class: "meta attribution-line" });
  const attributionSlot = el("div", { class: "hit-attribution" }, meta);
  const controlSlot = el("div", { class: "hit-judgment" });
  line3.append(attributionSlot, controlSlot);
  row.append(line3);
  const count = hit.definition_count ?? 0;
  const wordLinks =
    count > 1
      ? el(
          "div",
          { class: "meta hit-links" },
          link(
            plural(count, "definition") + (remote ? "" : " in this download"),
            routes.word(hit.word.spelling, language),
          ),
        )
      : null;
  if (wordLinks) row.append(wordLinks);
  // The server preview already carries the bounded row fields, so the row
  // shows them at once. The signed record read below then upgrades the
  // attribution line to its full form, with the author link and the profile
  // name where the record and the profile have them. If that read fails or
  // returns no body, the preview line stays. Older
  // responses without the fields keep the backfill below.
  const preview = hit.preview;
  if (preview) {
    if (preview.rafsi?.length) {
      rafsiSpan.textContent = preview.rafsi.join(", ");
      rafsiSpan.hidden = false;
    }
    if (preview.selmaho?.length) {
      selmaho.textContent = preview.selmaho.map(shownValue).join(", ");
      selmaho.hidden = false;
    }
    if (preview.issuer) {
      if (preview.attribution) {
        const author = preview.attribution.author;
        meta.append(
          author
            ? el("bdi", {
                text: author,
                title: `${preview.attribution.source} source author`,
              })
            : text(`${preview.attribution.source} author unknown`),
        );
        meta.append(
          text(" · imported by "),
          identityLink(preview.issuer, null, { resolve: false }),
        );
        const date = sourceDate({
          legacy: { attribution: { dates: preview.attribution.dates } },
        } as never);
        if (date) meta.append(text(` · ${date}`));
      } else
        meta.append(identityLink(preview.issuer, null, { resolve: false }));
      if (preview.notes)
        meta.append(
          text(" · "),
          link("notes", `${routes.definition(previewId)}#notes`),
        );
    }
  }
  const choice: ChoiceTarget = {
    name: `${hit.word.spelling} · ${languageName(language)}`,
    sentence: hit.preview?.full_text ?? hit.preview?.plain_text ?? null,
    unavailable: !hit.preview,
    shortened: !!hit.preview && hit.preview.full_text === undefined,
    details: [["Record", previewId]],
  };
  const target = {
    id: previewId,
    word: hit.word_id,
    spelling: hit.word.spelling,
    choice,
  };
  let latestOptions: Parameters<typeof judgmentControl>[2] | null = null;
  let currentControl: HTMLElement | null = null;
  const paintControl = (options: Parameters<typeof judgmentControl>[2]) => {
    latestOptions = options;
    if (choice.unavailable) {
      const open = controlSlot.querySelector<HTMLDetailsElement>("details.judgment-details");
      if (!open?.open)
        controlSlot.replaceChildren(
          scoreDetails(app, target, {
            ...options,
            view: remote?.view,
            signal: context.signal,
          }),
        );
      currentControl = null;
    } else if (currentControl) {
      updateJudgmentControl(currentControl, options);
    } else {
      currentControl = judgmentControl(app, target, options);
      controlSlot.replaceChildren(currentControl);
    }
  };
  // Scores and attribution need the word response and the definition envelope.
  if (remote) {
    void (async () => {
      let word: WordResponse | null = null;
      try {
        word = await getWord(hit.word_id, {
          snapshot: remote.snapshot,
          view: remote.view,
          signal: context.signal,
          inputs: personal,
        });
      } catch {}
      if (!context.live()) return;
      const applyView = (view: ViewScores) => {
        const first = view.calculation ? view.layers[0] : null;
        if (wordLinks && first?.length === 1 && first[0] !== previewId)
          wordLinks.append(
            link("See first", routes.definition(first[0]), {
              "aria-label": "See the first definition in this view",
            }),
          );
        const score = view.scores.find((s) => s.target === previewId) ?? null;
        paintControl({
          score,
          unavailable:
            view.calculation === null ||
            view.unavailable_scores.includes(previewId) ||
            !score,
          personal,
          ...(personal ? { reason: view.reason ?? undefined } : {}),
          calculation: view.calculation,
        });
      };
      if (!word) {
        paintControl({ score: null, unavailable: true });
      } else if (personal) {
        paintControl({
          score: null,
          unavailable: true,
          personal: true,
          reason: PERSONAL_NOT_READY_REASON,
        });
        void viewScores(app, hit.word_id, word, {
          personal: true,
          signal: context.signal,
          pinned: true,
        }).then((view) => {
          if (context.live() && controlSlot.isConnected) applyView(view);
        });
      } else {
        const view = await viewScores(app, hit.word_id, word, {
          personal: false,
        });
        if (!context.live()) return;
        applyView(view);
        if (view.reason) controlSlot.append(p(view.reason, "small"));
      }
      if (word?.assignments.length && preview?.rafsi === undefined) {
        void loadRafsiSpellings(word, remote.snapshot, context).then(
          (spellings) => {
            if (!context.live() || !spellings.length) return;
            rafsiSpan.textContent = spellings.join(", ");
            rafsiSpan.hidden = false;
          },
        );
      }
      try {
        const record = await loadDefinition(previewId, remote.snapshot);
        if (!context.live()) return;
        if (record.body) {
          previewRich(textNode, record.body.text, query);
          // The row now holds the whole text, so the choice names it in full.
          choice.sentence = plainText(record.body.text).trim();
          choice.shortened = false;
          choice.unavailable = false;
          if (latestOptions && !currentControl) paintControl(latestOptions);
        }
        // The signed record gives the full attribution line, as on a row
        // without preview fields. Without its body, the record line would
        // lose the source author, date, and notes link, so a row whose
        // preview drew the line keeps it. A failed read never clears it.
        if (record.body || !preview?.issuer) {
          // A reader may have focused a link of the preview line. The new
          // line has links to the same places, so focus moves to the one
          // with the same destination, without scrolling.
          const focused =
            document.activeElement instanceof HTMLAnchorElement &&
            meta.contains(document.activeElement)
              ? document.activeElement.getAttribute("href")
              : null;
          const attributed = attribution(record.envelope, record.body);
          meta.replaceChildren(attributed.node);
          if (attributed.date) meta.append(text(` · ${attributed.date}`));
          if (record.body?.notes.length)
            meta.append(
              text(" · "),
              link("notes", `${routes.definition(previewId)}#notes`),
            );
          if (focused !== null)
            [...meta.querySelectorAll("a")]
              .find((anchor) => anchor.getAttribute("href") === focused)
              ?.focus({ preventScroll: true });
        }
        if (
          preview?.selmaho === undefined &&
          record.body?.classification.selmaho.length
        ) {
          selmaho.textContent =
            record.body.classification.selmaho.map(shownValue).join(", ");
          selmaho.hidden = false;
        }
      } catch {
        // The preview text and row fields stay as the server sent them.
      }
    })();
  } else {
    // Local grouping keeps the preview entry first, so the row reads it in
    // O(1) instead of scanning every entry of the hit.
    const entry = previewEntryForHit(hit as LocalHit, previewId);
    // A local entry holds the whole text (v1 and v2), so the choice names it in full.
    if (entry) {
      choice.sentence = entry.plain_text;
      choice.shortened = false;
      choice.unavailable = false;
    }
    paintControl({ score: null, unavailable: true });
    if (entry && isV2(entry)) {
      if (entry.attribution) {
        const author = entry.attribution.author;
        meta.append(
          author
            ? el("bdi", {
                text: author,
                title: `${entry.attribution.source} source author`,
              })
            : text(`${entry.attribution.source} author unknown`),
        );
        meta.append(
          text(" · imported by "),
          identityLink(entry.issuer, null, { resolve: false }),
        );
        const date = sourceDate({
          legacy: { attribution: { dates: entry.attribution.dates } },
        } as never);
        if (date) meta.append(text(` · ${date}`));
      } else meta.append(identityLink(entry.issuer, null, { resolve: false }));
      if (entry.notes)
        meta.append(
          text(" · "),
          link("notes", `${routes.definition(previewId)}#notes`),
        );
      if (entry.rafsi.length) {
        rafsiSpan.textContent = entry.rafsi.join(", ");
        rafsiSpan.hidden = false;
      }
    } else meta.append(text("Author unavailable in this package"));
    if (entry?.classification.selmaho.length) {
      selmaho.textContent = entry.classification.selmaho
        .map(shownValue)
        .join(", ");
      selmaho.hidden = false;
    }
  }
  void placeGlyph;
  void append;
  return row;
}
const rafsiCache = new Map<string, Promise<string[]>>();
export function loadRafsiSpellings(
  word: WordResponse,
  snapshot: string,
  context: RenderContext,
): Promise<string[]> {
  const key = `${snapshot}|${word.assignments.map((a) => a.id).join(",")}`;
  let pending = rafsiCache.get(key);
  if (!pending) {
    pending = (async () => {
      const spellings = new Set<string>();
      for (const assignment of word.assignments) {
        if (assignment.status === "inactive") continue;
        for (const claim of assignment.claims.slice(0, 1)) {
          try {
            const record = await loadDefinition(claim, snapshot);
            const body = record.body as unknown as { rafsi?: string } | null;
            if (!body) throw new Error("The claim is unavailable.");
            if (body.rafsi) spellings.add(body.rafsi);
          } catch {
            // The next visit asks again.
            rafsiCache.delete(key);
          }
        }
      }
      return [...spellings].sort();
    })();
    rafsiCache.set(key, pending);
  }
  void context;
  return pending;
}
