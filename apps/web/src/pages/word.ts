import { kindLabel } from "../model/types.ts";
/**
 * The word page: headword, composition, rafsi line, language tabs, and one
 * block per definition in layer order under the selected view.
 */
import {
  composeSpelling,
  wordId,
} from "../../../../packages/core/src/browser.ts";
import {
  disclosure,
  el,
  link,
  p,
  text,
  button,
  describe,
  icon,
} from "../lib/dom.ts";
import {
  listedLanguage,
  languageName,
  plural,
  rationalSign,
  shortEvent,
  shortIdentity,
  shownValue,
} from "../lib/format.ts";
import { nullOnSpellingRefusal } from "../lib/core-error.ts";
import {
  navigate,
  routes,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App } from "../app/context.ts";
import {
  getWord,
  loadDefinition,
  loadEnvelope,
  loadRecord,
  releaseRecord,
  clearRecordCache,
  RequestError,
  hasPendingMaterialization,
  MaterializationPendingError,
  type LoadedRecord,
} from "../data/api.ts";
import {
  hasUncounted,
  uncountedSections,
  uncountedSpelling,
} from "../components/cutoff.ts";
import { snapshotExpired } from "../data/history.ts";
import {
  wordIdValid,
  type DefinitionBody,
  type RafsiBody,
  type WordResponse,
} from "../model/types.ts";
import {
  definitionBlock,
  refreshRevisionLinks,
  updateDefinitionScore,
} from "../components/definition.ts";
import {
  personalReasonText,
  scoreSlot,
  type ScoreSlot,
} from "../components/judgment.ts";
import { pairTarget } from "../components/choice-description.ts";
import {
  identityLink,
  identityProfile,
  profileName,
} from "../components/attribution.ts";
import { renderRichText } from "../model/richtext.ts";
import { zbalermorna } from "../lib/zbalermorna.ts";
import {
  PERSONAL_NOT_READY_REASON,
  personalScoresNote,
  provenanceLine,
  viewScores,
  wantsRankingInputs,
  type ViewScores,
} from "../components/localview.ts";
import { describeProfile } from "../model/profiles.ts";
import { appendReadRetry } from "../components/readretry.ts";
import { conversionFailure, conversionRows, derive, exactLink, groupPath } from "./virtual-definition.ts";
import { onDisconnect } from "../lib/lifetime.ts";

export async function wordPage(route: Route, context: RenderContext, app: App) {
  const { main } = context;
  main.className = "surface-word";
  const base = route.segments[1] ?? "";
  const prefix = route.segments[0] === "conversion" ? route.segments[2] : null;
  const key = prefix ? `${prefix} ${base}` : base;
  const isId: boolean = /^jvw1:[0-9a-f]{64}$/.test(key);
  let id: string = key;
  let spellingHint: string | null = null;
  if (!isId) {
    // The core composes the spelling, so its ID does not depend on the Unicode
    // tables of the browser. The page does not trim the spelling. Only the
    // core's spelling refusal names no word. Any other failure from the core is
    // rethrown and reported as itself.
    const resolved = nullOnSpellingRefusal(() => {
      const spelling = composeSpelling(key);
      return { spelling, id: wordId({ language: "jbo", spelling }) };
    });
    if (resolved === null) {
      main.className = "";
      context.title("Page unavailable");
      main.append(
        el("h1", { class: "page", text: "Page unavailable" }),
        p(
          "This link does not name a word. Use the search field or the links above to return to the dictionary.",
          "notice",
        ),
      );
      return;
    }
    ({ id, spelling: spellingHint } = resolved);
  }
  const requestedLanguage =
    route.params.get("lang") ?? app.session.preferences.definitionLanguage;
  // Keep the spelling (or the plain ID read) across language changes.
  const wordPath = (language: string) => {
    const path = prefix ? groupPath(base, prefix) : `/word/${encodeURIComponent(key)}`;
    return `${path}?lang=${encodeURIComponent(language)}`;
  };
  context.title(spellingHint ?? "Word");
  const waiting = route.params.has("fresh") && hasPendingMaterialization();
  const pendingNotice = waiting
    ? p("This server stored your records. Its word view is updating.", "notice")
    : null;
  const h1 = el("h1", {
    lang: spellingHint ? "jbo" : undefined,
    text: spellingHint ?? "Word",
  });
  const reading = p("Reading definitions…", "notice");
  reading.hidden = true;
  main.append(h1);
  if (pendingNotice) main.append(pendingNotice);
  const readingTimer = window.setTimeout(() => {
    if (!context.live()) return;
    reading.hidden = false;
    if (!reading.isConnected) main.append(reading);
  }, 1000);
  const stopReading = () => {
    window.clearTimeout(readingTimer);
    reading.remove();
  };
  context.signal.addEventListener("abort", stopReading, { once: true });
  // Input from the reader since the first word controls appeared. Any of
  // it means that the reader has started to read or act, so a settled
  // calculation does not move the definitions by itself. Tracking starts
  // before the word answer, so a press or key during that wait counts.
  let input = false;
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart"])
    window.addEventListener(type, () => (input = true), {
      capture: true,
      passive: true,
      signal: context.signal,
    });
  // A press in progress. An update waits for its release, so the layout
  // under the pointer does not change before the click completes. Only a
  // primary press can start a click. A press can also end without a
  // release on the page: a context menu, or a switch to another window or
  // tab. Each of those ends the press too.
  let pressed = false;
  let pressTarget: EventTarget | null = null;
  let released: (() => void)[] = [];
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0) return;
      pressed = true;
      pressTarget = event.target;
    },
    { capture: true, signal: context.signal },
  );
  const endPress = () => {
    if (!pressed) return;
    pressed = false;
    pressTarget = null;
    const waitingPress = released;
    released = [];
    // After the click that this release completes.
    setTimeout(() => waitingPress.forEach((resolve) => resolve()), 0);
  };
  for (const type of ["pointerup", "pointercancel", "contextmenu"])
    window.addEventListener(type, endPress, {
      capture: true,
      signal: context.signal,
    });
  // Only the window's own blur. A blur of an element inside the page is a
  // focus move, and a press moves focus.
  window.addEventListener(
    "blur",
    (event) => {
      if (event.target === window) endPress();
    },
    { signal: context.signal },
  );
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) endPress();
    },
    { signal: context.signal },
  );
  const pressFinished = () =>
    pressed
      ? new Promise<void>((resolve) => released.push(resolve))
      : Promise.resolve();
  const rerender = async (dropRecords = false) => {
    if ((await context.allowRedraw?.()) === false || !context.live()) return;
    if (dropRecords) clearRecordCache();
    const url = new URL(location.href);
    url.searchParams.set("fresh", "1");
    navigate(url.href, { replace: true });
  };
  const personal = wantsRankingInputs(app);
  let word: WordResponse;
  try {
    word = await getWord(id, {
      spelling: spellingHint ?? undefined,
      signal: context.signal,
      fresh: route.params.has("fresh"),
      snapshot: context.update?.manifest.snapshot,
      inputs: personal,
    });
  } catch (error) {
    if (!context.live()) return;
    stopReading();
    pendingNotice?.remove();
    if (error instanceof MaterializationPendingError) {
      main.append(p(describe(error), "notice"));
      main.append(
        button(
          "Refresh the word",
          () => void rerender(),
          { class: "btn" },
        ),
      );
      return;
    }
    main.append(p("Could not load this word.", "notice"));
    main.append(p(describe(error), "small"));
    if (appendReadRetry(main, error, context, app.announce)) return;
    main.append(
      button("Retry reading", () => void rerender()),
    );
    return;
  }
  if (!context.live()) return;
  stopReading();
  pendingNotice?.remove();
  if (waiting) app.own.invalidate();
  const virtuals = new Map(word.virtuals?.map((v) => [v.id, v]));
  const statuses = new Map(word.virtual_statuses?.map((s) => [s.id, s]));
  const targets = virtuals.size ? [...word.definitions, ...virtuals.keys()].sort() : word.definitions;
  const eventOf = (target: string) => virtuals.get(target)?.descriptor.base ?? target;
  const namedSpelling =
    word.word?.spelling ??
    spellingHint ??
    (await uncountedSpelling(word));
  if (!context.live()) return;
  const spelling = namedSpelling ?? "Word unavailable";
  context.title(spelling);
  h1.lang = "jbo";
  h1.textContent = spelling;
  const head = el("div", { class: "word-head" });
  head.append(h1);
  const conversion = route.params.get("conversion");
  if (conversion && ["se", "te", "ve", "xe"].includes(conversion))
    head.append(p(`${conversion} ${spelling}`, "hw"));
  const zb =
    app.session.preferences.orthography === "zbalermorna"
      ? zbalermorna(spelling)
      : null;
  if (zb)
    head.append(
      el("span", { class: "zbalermorna", "aria-hidden": "true", text: zb }),
    );
  const kindTag = el("span", { class: "meta", style: "font-size:15px" });
  head.append(kindTag);
  head.append(
    button(
      icon("copy", "", 17),
      async () => {
        try {
          await navigator.clipboard.writeText(spelling);
          app.announce(`Copied ${spelling}.`);
        } catch {
          app.announce("The browser did not allow copying.");
        }
      },
      {
        class: "btn btn-quiet btn-icon",
        "aria-label": `Copy ${spelling}`,
        title: "Copy the Latin spelling",
      },
    ),
  );
  main.append(head);
  if (prefix && !word.virtuals?.some((v) => v.base_word?.spelling === base))
    main.append(el("p", { class: "notice" },
      text("This view lists no conversion from that spelling. "),
      link(`Check the definitions of ${base}`, routes.word(base) + "#place-conversions")));

  const composition = el("p", {
    class: "muted composition-line",
    style: "margin-top:6px",
  });
  const rafsiLine = el("p", {
    class: "muted rafsi-line",
    style: "margin-top:4px",
  });
  main.append(composition);
  if (!/\s/.test(spelling) || word.assignments.length || hasUncounted(word, "rafsi"))
    main.append(rafsiLine);
  if (!targets.length && !hasUncounted(word, "definitions")) {
    main.append(
      p(
        "The server lists no definition of this word in this view.",
        "small",
      ),
    );
    if (spellingHint)
      main.append(
        link(
          "Add a definition",
          `${routes.add}?word=${encodeURIComponent(spellingHint)}`,
          { class: "btn", style: "margin-top:12px" },
        ),
      );
    main.append(...uncountedSections(word, conversion));
    return;
  }
  const viewPromise = viewScores(app, id, word, {
    personal,
    signal: context.signal,
  });
  // One place for each definition. Headers start now. A body starts when its
  // signed language matches the page, or when the page asks for every language.
  const records = new Map<string, LoadedRecord<DefinitionBody>>();
  const failures = new Map<string, string>();
  const failureCause = new Map<string, unknown>();
  const attempts = new Map<string, number>();
  // A retry that is still waiting. A late copy of the first failure must
  // not turn its button back on.
  const retrying = new Set<string>();
  const headerLanguage = new Map<string, string>();
  // The signer of each header that has arrived. Author reads use this order.
  const issuers = new Map<string, string>();
  const authorStarted = new Set<string>();
  const revisions: LoadedRecord<DefinitionBody>[] = [];
  let active = requestedLanguage;
  const visible = new Set(targets);
  const countsSettled = () =>
    targets.every((definition) => headerLanguage.has(definition));
  const languageMatches = (language: string) =>
    active === "all" || language === active;
  composition.hidden = true;
  const claims: {
    assignment: string;
    status: string;
    ids: string[];
    claims: (LoadedRecord<RafsiBody> | null)[];
    line: HTMLElement;
    name: HTMLElement | null;
    rows: HTMLElement[];
    failed: Set<number>;
    byline: HTMLElement | null;
    slot: ScoreSlot | null;
  }[] = [];
  rafsiLine.append(text("rafsi: "));
  if (!word.assignments.length)
    rafsiLine.append(
      text(hasUncounted(word, "rafsi") ? "none counts now" : "none listed", "meta"),
    );
  else
    word.assignments.forEach((assignment, index) => {
      if (index) rafsiLine.append(text(", "));
      const line = el("span", { text: "Loading…" });
      claims.push({
        assignment: assignment.id,
        status: assignment.status,
        ids: assignment.claims,
        claims: assignment.claims.map(() => null),
        line,
        name: null,
        rows: [],
        failed: new Set(),
        byline: null,
        slot: null,
      });
      rafsiLine.append(line);
      if (assignment.status !== "eligible")
        rafsiLine.append(text(` (${assignment.status})`, "meta"));
    });
  if (namedSpelling)
    rafsiLine.append(
      text(" · "),
      link("claim one", routes.claim(namedSpelling), {
        style: "font-size:14px",
      }),
    );
  const tabs = el("nav", {
    class: "tabs",
    "aria-label": "Definition language",
  });
  const languageTabs = new Map<string, HTMLElement>();
  const allTab = link(null, wordPath("all"), {
    class: "tab",
    "aria-current": active === "all" ? "true" : undefined,
  });
  allTab.append(
    text("All"),
    text(String(targets.length), "meta"),
  );
  tabs.append(allTab);
  tabs.hidden = !targets.length;
  main.append(tabs);
  // On a phone the tab strip scrolls sideways. Bring the selected tab into
  // the strip without moving the window or focus.
  const showCurrentTab = () => {
    const current = tabs.querySelector<HTMLElement>('[aria-current="true"]');
    if (!current || tabs.scrollWidth <= tabs.clientWidth) return;
    const strip = tabs.getBoundingClientRect();
    const tab = current.getBoundingClientRect();
    if (tab.left < strip.left) tabs.scrollLeft -= strip.left - tab.left;
    else if (tab.right > strip.right)
      tabs.scrollLeft += tab.right - strip.right;
  };
  showCurrentTab();
  requestAnimationFrame(showCurrentTab);
  // A resize or a rotation can turn the wrapped tabs into the one-row strip,
  // or make the strip narrower. Each time its width changes, a selected tab
  // outside the strip is brought into it again.
  let stripWidth = tabs.clientWidth;
  const stripWatch = new ResizeObserver(() => {
    if (tabs.clientWidth === stripWidth) return;
    stripWidth = tabs.clientWidth;
    showCurrentTab();
  });
  stripWatch.observe(tabs);
  onDisconnect(tabs, () => stripWatch.disconnect(), context.signal);
  // Scores under the selected view. In the personal view the page always
  // draws first without scores in the order of the word response. When the
  // local ranking settles, the page updates in place: every definition,
  // control and disclosure stays, and only the scores, the notes and, while
  // the reader has not started to read, the order change.
  let view: ViewScores = personal
    ? {
        personal: true,
        reason: PERSONAL_NOT_READY_REASON,
        snapshot: word.snapshot,
        view: word.view,
        calculation: null,
        scores: [],
        layers: [],
        unavailable_scores: [],
      }
    : await viewPromise;
  // The order on screen. Personal scores can change `view` before the reader
  // asks to see that order, and a late card joins the order that is on screen.
  let shown = view;
  // Score details need the personal calculation. A card drawn after that
  // calculation is known includes them. The update below adds them to a
  // card that is already on the page.
  let personalSettled = !personal;
  let chain = Promise.resolve();
  let scored: HTMLElement | null = null;
  // A press on the scored part holds layout changes until the click ends.
  // A press elsewhere, such as the copy control, does not hold them.
  const blocksLayout = () =>
    pressed &&
    pressTarget instanceof Node &&
    scored?.contains(pressTarget) === true;
  // The definition that contains a node, when it is in this list.
  const cardOf = (node: Node | null): HTMLElement | null => {
    const element = node instanceof Element ? node : node?.parentElement;
    const card = element?.closest("article.definition");
    return card instanceof HTMLElement && list.contains(card) ? card : null;
  };
  // A card the reader holds. The selection wins over the focus.
  const heldCard = (): HTMLElement | null => {
    const selection = getSelection();
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const selected = cardOf(selection.anchorNode);
      if (selected) return selected;
    }
    const focused = document.activeElement;
    return focused instanceof Node ? cardOf(focused) : null;
  };
  // The first definition that meets the screen.
  const firstVisibleCard = (): HTMLElement | null => {
    let best: HTMLElement | null = null;
    let bestTop = Infinity;
    for (const node of list.querySelectorAll("article.definition")) {
      if (!(node instanceof HTMLElement)) continue;
      const box = node.getBoundingClientRect();
      if (box.bottom <= 0 || box.top >= innerHeight) continue;
      if (box.top < bestTop) {
        best = node;
        bestTop = box.top;
      }
    }
    return best;
  };
  // 1. A held card stays where it is.
  // 2. Otherwise a page at the top stays at the top.
  // 3. Otherwise the first visible card stays where it is.
  // A row can gain its height after the change that inserted it. The
  // remembered card is what a later resize puts back.
  let place: { card: HTMLElement; top: number } | null = null;
  let restoring = false;
  const remember = () => {
    const held = heldCard();
    if (context.again && !input && !held) return;
    const card = held ?? (scrollY === 0 ? null : firstVisibleCard());
    place = card ? { card, top: card.getBoundingClientRect().top } : null;
  };
  const restore = () => {
    if (restoring || !place?.card.isConnected) return;
    // The reader moved to another card. That card stays where it is now.
    // A disclosure the reader just opened must not pull the old card back.
    const held = heldCard();
    if (held && held !== place.card) {
      place = { card: held, top: held.getBoundingClientRect().top };
      return;
    }
    const delta = place.card.getBoundingClientRect().top - place.top;
    if (Math.abs(delta) <= 1) return;
    restoring = true;
    scrollBy(0, delta);
    restoring = false;
  };
  const still = (work: () => void) => {
    chain = chain.then(async () => {
      try {
        if (!context.live() || !scored?.isConnected) return;
        if (blocksLayout()) await pressFinished();
        if (!context.live() || !scored?.isConnected) return;
        remember();
        work();
        restore();
      } catch (error) {
        console.error(error);
      }
    });
  };
  const bodyStarted = new Set<string>();
  const currentTry = (key: string, generation: number) =>
    context.live() && attempts.get(key) === generation;
  // A late copy of an older try must not turn the retry button back on.
  const acceptTry = (key: string, generation: number) => {
    retrying.delete(key);
    return currentTry(key, generation);
  };
  const readBody = (definition: string, generation: number) => {
    if (records.get(definition)?.body || bodyStarted.has(definition)) return;
    bodyStarted.add(definition);
    if (blocks.get(definition)?.dataset.state !== "ready") waitPending();
    void loadDefinition(eventOf(definition), word.snapshot).then(
      (record) => {
        const retried = retrying.has(definition);
        if (!acceptTry(definition, generation)) return;
        records.set(definition, record);
        if (!virtuals.has(definition)) {
          const at = revisions.findIndex(
            (item) => item.envelope.id === definition,
          );
          if (at >= 0) revisions[at] = record;
          else revisions.push(record);
        }
        still(() => placeRecord(definition, retried));
      },
      (error) => {
        if (!acceptTry(definition, generation)) return;
        failures.set(definition, describe(error));
        failureCause.set(definition, error);
        bodyStarted.delete(definition);
        still(() => placeFailure(definition, describe(error)));
      },
    );
  };
  // One read for the first try and every retry. A known header reads the
  // body only when its language is on the page.
  const readDefinition = (definition: string) => {
    if (!context.live()) return;
    failures.delete(definition);
    const generation = (attempts.get(definition) ?? 0) + 1;
    attempts.set(definition, generation);
    const known = headerLanguage.get(definition);
    if (known !== undefined) {
      if (languageMatches(known)) readBody(definition, generation);
      still(() => noteHeader());
      return;
    }
    void loadEnvelope(eventOf(definition), word.snapshot).then(
      (envelope) => {
        if (!acceptTry(definition, generation)) return;
        const raw = envelope.header.action.language;
        const language = typeof raw === "string" && raw ? raw : "und";
        headerLanguage.set(definition, language);
        if (!virtuals.has(definition) && !revisions.some((item) => item.envelope.id === definition))
          revisions.push({
            envelope,
            body: null,
            rawBody: null,
            bodyError: null,
          });
        issuers.set(definition, envelope.header.issuer);
        // The word order, not arrival order. A private ranking must not
        // change which author is asked, or when.
        scheduleAuthors();
        if (languageMatches(language)) readBody(definition, generation);
        still(() => noteHeader());
      },
      (error) => {
        if (!acceptTry(definition, generation)) return;
        failures.set(definition, describe(error));
        failureCause.set(definition, error);
        scheduleAuthors();
        still(() => placeFailure(definition, describe(error)));
      },
    );
  };
  const readClaim = (
    entry: (typeof claims)[number],
    index: number,
  ) => {
    const claimId = entry.ids[index];
    if (!claimId || !context.live()) return;
    const generation = (attempts.get(claimId) ?? 0) + 1;
    attempts.set(claimId, generation);
    void loadRecord<RafsiBody>(claimId, word.snapshot).then(
      (record) => {
        if (!acceptTry(claimId, generation)) return;
        entry.claims[index] = record;
        still(() => showClaim(entry, index));
      },
      (error) => {
        if (!acceptTry(claimId, generation)) return;
        failureCause.set(claimId, error);
        still(() => showClaimFailure(entry, index, describe(error)));
      },
    );
  };
  const syncVisible = () => {
    visible.clear();
    for (const definition of targets) {
      const language = headerLanguage.get(definition);
      if (language === undefined || languageMatches(language))
        visible.add(definition);
    }
  };
  const considerFallback = () => {
    if (active === "all" || !countsSettled()) return;
    if ([...headerLanguage.values()].some((language) => language === active))
      return;
    active = "all";
    for (const definition of targets) readDefinition(definition);
    startAuthors();
  };
  // Reads author profiles for texts on this page. A missing header does not
  // hold the others. Another language waits until the reader asks for it.
  // Requests go out in word order once every header has arrived, or 150 ms
  // after the first one so a held header cannot block the rest.
  let authorTimer = 0;
  const headersReady = () =>
    targets.every(
      (definition) =>
        headerLanguage.has(definition) || failures.has(definition),
    );
  const scheduleAuthors = () => {
    if (headersReady()) {
      if (authorTimer) window.clearTimeout(authorTimer);
      authorTimer = 0;
      startAuthors();
      return;
    }
    if (authorTimer) return;
    authorTimer = window.setTimeout(() => {
      authorTimer = 0;
      startAuthors();
    }, 150);
  };
  const applyAuthorName = (issuer: string) => {
    void identityProfile(issuer).then(
      (response) => {
        if (!context.live()) return;
        const known = profileName(response);
        if (!known) return;
        const href = `/identity/${encodeURIComponent(issuer)}`;
        const fallback = shortIdentity(issuer);
        for (const anchor of main.querySelectorAll<HTMLAnchorElement>(
          "a.identity-link",
        )) {
          if (anchor.getAttribute("href") !== href) continue;
          const label = anchor.querySelector("bdi");
          // A chosen label, such as "you", stays. Only the short fallback moves.
          if (label && label.textContent === fallback)
            label.textContent = known;
        }
      },
      () => {},
    );
  };
  const startAuthors = () => {
    for (const definition of targets) {
      const issuer = issuers.get(definition);
      if (!issuer) continue;
      const language = headerLanguage.get(definition);
      if (language !== undefined && !languageMatches(language)) continue;
      if (authorStarted.has(issuer)) continue;
      authorStarted.add(issuer);
      applyAuthorName(issuer);
    }
  };
  // Headers and claim records start during the register read. Bodies of
  // definitions start later, and only for a language that is on the page.
  for (const definition of targets)
    void loadEnvelope(eventOf(definition), word.snapshot).catch(() => {});
  for (const entry of claims)
    for (const claimId of entry.ids)
      if (claimId) void loadRecord(claimId, word.snapshot).catch(() => {});
  const own = app.session.preferences.myJudgmentsFirst
    ? await app.own.registers()
    : null;
  if (!context.live()) return;
  // This tab has no key, but another tab can save one after this tab
  // started. Read the saved key before saying that the browser has none.
  // Null means that the read failed.
  let keySavedLater: boolean | null = false;
  if (
    app.session.preferences.myJudgmentsFirst &&
    !own &&
    !app.session.identity &&
    app.session.storageAvailable
  ) {
    try {
      keySavedLater = Boolean(await app.store.get("keys", "selected"));
    } catch {
      keySavedLater = null;
    }
    if (!context.live()) return;
  }
  const myJudgmentsFirst = Boolean(own);
  const statusOf = (definition: string) =>
    statuses.get(definition)?.eligibility === "inactive" ? "deprecated" :
    word.statuses.find((s) => s.event === definition)?.state;
  // The part of the page that depends on scores. It is built once. A
  // settled ranking updates it in place.
  const part = el("div", { class: "word-scored" });
  scored = part;
  main.append(part);
  // The current reason for unavailable scores. Each score control
  // reads it through a getter.
  const live = { reason: view.reason ?? undefined };
  const startOrder = "a fixed order unrelated to quality";
  const orderSentence = myJudgmentsFirst
    ? `Your judgments appear first, then the rest in ${startOrder}.`
    : `Definitions appear in ${startOrder}.`;
  // A cutoff can leave a word with nothing to rank or to order.
  const ranks = targets.length + word.assignments.length > 0;
  const scoresNote = personal && ranks
    ? personalScoresNote(app, context, {
        insert: (note) => part.prepend(note),
        order: orderSentence,
        onRetry: () => void rerender(),
      })
    : null;
  scoresNote?.scheduleNotReady();
  if (ranks && !view.personal && view.calculation === null)
    part.append(
      p(
        view.reason ?? "Ranking is unavailable for this word. No score is assumed.",
        "small",
      ),
    );
  const provenance = provenanceLine(view, false);
  const sourceDetails = el(
    "details",
    { class: "disclosure word-source", "data-key": "word-source" },
    el("summary", {}, icon("chevron", "chev"), "Source and scores"),
    el("div", { class: "body" }, provenance),
  );
  // Without a calculation the server makes no ranking claim. A calculation
  // from a profile this client does not know makes none that this client can
  // show. In both cases definitions keep their starting order.
  const unknownProfileOf = (v: ViewScores) =>
    v.calculation !== null && !describeProfile(v.calculation.algorithm).known;
  const hasJudgment = (definition: string): boolean => {
    const state = own?.judgments.get(definition);
    return Boolean(
      state?.known &&
      (state.conflicted || (state.value && state.value !== "clear")),
    );
  };
  /** Definition order under one view: layers first, then unranked definitions. */
  const orderOf = (v: ViewScores) => {
    const unknownProfile = unknownProfileOf(v);
    const rankedLayers =
      v.calculation === null || unknownProfile ? [] : v.layers;
    const shown = new Set<string>();
    const ordered: { id: string; layer: number | null }[] = [];
    for (const [index, layer] of rankedLayers.entries())
      for (const definition of layer)
        if (
          targets.includes(definition) &&
          !shown.has(definition)
        ) {
          shown.add(definition);
          ordered.push({ id: definition, layer: index });
        }
    for (const definition of targets)
      if (!shown.has(definition))
        ordered.push({ id: definition, layer: null });
    if (own)
      ordered.sort(
        (a, b) =>
          (a.layer ?? rankedLayers.length) - (b.layer ?? rankedLayers.length) ||
          Number(hasJudgment(b.id)) - Number(hasJudgment(a.id)),
      );
    return {
      ordered: ordered.filter((item) => visible.has(item.id)),
      rankedLayers,
    };
  };
  const profileNote = (v: ViewScores) =>
    p(
      `Scores and order from the calculation profile ${v.calculation!.algorithm} are not shown. This client does not know its route rule. ${orderSentence}`,
      "small",
    );
  const profileSlot = el("div", { class: "word-profile-note" });
  if (unknownProfileOf(view)) profileSlot.append(profileNote(view));
  part.append(profileSlot);
  // The judgments-first note. Its last sentence describes the order on
  // screen, so it follows the view that the definitions are arranged by:
  // while the reader keeps the order from before the scores, it says event
  // order, and it names the ranking layers once they apply.
  const judgmentsNote = targets.length && app.session.preferences.myJudgmentsFirst
    ? p("", "meta")
    : null;
  // Without a key there are no judgments of yours, which is not a failure.
  const judgmentsReason = own
    ? ""
    : app.session.identity ||
        !app.session.storageAvailable ||
        keySavedLater === null
      ? "Your judgments could not be loaded."
      : keySavedLater
        ? "This tab has not loaded the key that is now saved in this browser. Reload the page to put your judgments first."
        : "You have no key in this browser, so no judgments of yours change this order.";
  // The explanation and the order sentence are separate text nodes. Only
  // the order sentence changes, and only when its wording does, so a
  // selection in the explanation stays.
  const orderText = document.createTextNode("");
  if (judgmentsNote) {
    if (judgmentsReason) judgmentsNote.append(text(`${judgmentsReason} `));
    judgmentsNote.append(orderText);
  }
  const describeOrder = (v: ViewScores) => {
    if (!judgmentsNote) return;
    const ranked = v.calculation !== null && !unknownProfileOf(v);
    const sentence = own
      ? ranked
        ? "Definitions with your judgments appear first within each ranking layer and within the unranked group. Scores and ranking layers stay the same."
        : `Definitions with your judgments appear first, then the rest in ${startOrder}.`
      : ranked
        ? `Definitions follow ranking layers. Unranked definitions appear in ${startOrder}.`
        : `Definitions appear in ${startOrder}.`;
    if (orderText.data !== sentence) orderText.data = sentence;
  };
  if (judgmentsNote) part.append(judgmentsNote);
  if (
    targets.length &&
    targets.every((d) => statusOf(d) === "deprecated")
  )
    part.append(p("No active definitions in this view.", "small"));
  // A note that offers the score order after the reader has started
  // reading, and the list of definitions with their layer notes.
  const orderSlot = el("div", { class: "word-order-note" });
  const list = el("div", { class: "definition-list" });
  // Headers are still arriving. A card can move up when a higher one arrives.
  list.dataset.headers = targets.length ? "pending" : "ready";
  part.append(orderSlot, list);
  const uncountedParts = uncountedSections(word, conversion);
  if (!targets.length) part.append(...uncountedParts);
  // A late height, such as the score offer after its line is laid out,
  // moves the remembered card. Put that card back. A new window width or
  // height remembers the place and leaves the scroll to the browser.
  let frameWidth = innerWidth;
  let frameHeight = innerHeight;
  const sizes = new ResizeObserver(() => {
    const frameChanged =
      innerWidth !== frameWidth || innerHeight !== frameHeight;
    frameWidth = innerWidth;
    frameHeight = innerHeight;
    if (frameChanged) remember();
    else restore();
  });
  sizes.observe(part);
  window.addEventListener(
    "scroll",
    () => {
      if (!restoring) remember();
    },
    { passive: true, signal: context.signal },
  );
  // Focus can move before the disclosure lays out. Remember that card then.
  window.addEventListener("focusin", () => remember(), {
    signal: context.signal,
  });
  // Chromium lays the opened disclosure out before it moves focus.
  // That control stays. Plain text at the top, and a link in it, holds nothing.
  window.addEventListener(
    "pointerdown",
    (event) => {
      const node = event.target instanceof Node ? event.target : null;
      const card = cardOf(node);
      if (!card) return;
      const host = node instanceof Element ? node : node?.parentElement;
      if (scrollY === 0 && !host?.closest("button, input, select, summary, textarea")) {
        if (!heldCard()) place = null;
        return;
      }
      if (card !== place?.card)
        place = { card, top: card.getBoundingClientRect().top };
    },
    { capture: true, signal: context.signal },
  );
  context.signal.addEventListener("abort", () => sizes.disconnect(), {
    once: true,
  });
  const refresh = () => {
    void (async () => {
      try {
        await getWord(id, {
          spelling: spellingHint ?? undefined,
          fresh: true,
          inputs: personal,
        });
      } catch {}
    })();
  };
  const scoreFor = (v: ViewScores, target: string) => {
    const score = v.scores.find((s) => s.target === target) ?? null;
    return {
      score,
      unavailable:
        v.calculation === null ||
        v.unavailable_scores.includes(target) ||
        !score,
      calculation: v.calculation,
      view: word.view,
    };
  };
  // One node per definition. A late body replaces its own node.
  const blocks = new Map<string, HTMLElement>();
  const layerNotes = new Map<number, HTMLElement>();
  const layerNote = (
    v: ViewScores,
    rankedLayers: string[][],
    layer: number,
  ): HTMLElement | null => {
    const members = rankedLayers[layer].filter((d) => visible.has(d));
    const size = members.length;
    if (size < 2) return null;
    // The ranking puts every deprecated definition into one last layer
    // without comparing them. Other layers come from pairwise comparisons:
    // either no member is certified ahead of another, or the comparisons
    // form a cycle. This client cannot tell those two apart, so it states
    // only what holds for both.
    const deprecated = rankedLayers[layer].every(
      (d) => statusOf(d) === "deprecated",
    );
    const layerScores = members
      .map((d) => v.scores.find((s) => s.target === d))
      .filter((s) => s !== undefined);
    const allZero =
      layerScores.length === size &&
      layerScores.every(
        (s) => rationalSign(s.net[0]) === 0 && rationalSign(s.net[1]) === 0,
      );
    const why = deprecated
      ? "Retired definitions are not ranked against each other."
      : `The pairwise comparisons do not put the definitions in this group in one order.${allZero ? " Every score in this group is zero." : ""}`;
    const sentence = `${plural(size, "alternative")} with unresolved order. ${why} ${myJudgmentsFirst ? "Your judgments appear first within this layer." : "The order within this group does not indicate a preference."}`;
    let node = layerNotes.get(layer);
    if (!node) {
      node = p(sentence, "meta layer-note");
      layerNotes.set(layer, node);
    } else if (node.textContent !== sentence) node.textContent = sentence;
    return node;
  };
  const currentOrder = () =>
    [...list.children]
      .map((n) => (n as HTMLElement).dataset.key)
      .filter((key): key is string => key !== undefined);
  // The focus rule when a row leaves: the row with the same key takes the
  // focus, else the nearest row that stays. Focus never moves the page.
  const carryFocus = (old: HTMLElement, rows: HTMLElement[]) => {
    const children = [...list.children];
    const at = children.indexOf(old);
    const near = (row: HTMLElement) => Math.abs(children.indexOf(row) - at);
    const next =
      rows.find((row) => row.dataset.key === old.dataset.key) ??
      [...rows].sort((a, b) => near(a) - near(b))[0];
    if (!next) return false;
    next.tabIndex = -1;
    next.focus({ preventScroll: true });
    return true;
  };
  /**
   * Puts the definitions in the order of one view, with its layer notes.
   * Existing nodes move; none is rebuilt. The node that holds focus never
   * leaves the document: the others move around it.
   */
  const arrange = (v: ViewScores) => {
    describeOrder(v);
    const { ordered, rankedLayers } = orderOf(v);
    const sequence: HTMLElement[] = [];
    let lastLayer: number | null = -1;
    for (const { id: definition, layer } of ordered) {
      if (layer !== null && layer !== lastLayer) {
        const noteNode = layerNote(v, rankedLayers, layer);
        if (noteNode) sequence.push(noteNode);
      }
      lastLayer = layer;
      const block = blocks.get(definition);
      if (!block) continue;
      block.classList.toggle("secondary", layer !== null && layer > 0);
      const needsRank = layer === null && rankedLayers.length > 0;
      const rankNote = block.querySelector(":scope > .no-rank");
      if (needsRank) {
        if (!rankNote)
          block.append(
            p(
              `No ranking position is available for this definition in the ${v.personal ? "personal view layers" : "server layers"}.`,
              "meta no-rank",
            ),
          );
      } else rankNote?.remove();
      sequence.push(block);
    }
    if (sequence.some((node) => node.classList.contains("definition")))
      reading.remove();
    const keep = new Set<Node>(sequence);
    const activeNode = document.activeElement;
    if (activeNode instanceof HTMLElement && list.contains(activeNode)) {
      const host = activeNode.closest(".definition");
      if (host instanceof HTMLElement && list.contains(host) && !keep.has(host)) {
        if (!carryFocus(host, sequence.filter((n) => n.classList.contains("definition"))))
          tabs
            .querySelector<HTMLElement>("[aria-current='true']")
            ?.focus({ preventScroll: true });
      }
    }
    for (const child of [...list.children])
      if (!keep.has(child)) child.remove();
    // No definition loaded. The list stays empty, and the failure notices
    // after it say why.
    if (!sequence.length) return;
    const focusedNode = document.activeElement;
    let at = sequence.findIndex(
      (n) => focusedNode !== null && n.contains(focusedNode),
    );
    if (at < 0) {
      at = 0;
      if (list.firstChild !== sequence[0]) list.prepend(sequence[0]);
    }
    for (let i = at - 1; i >= 0; i--)
      if (sequence[i].nextSibling !== sequence[i + 1])
        list.insertBefore(sequence[i], sequence[i + 1]);
    for (let i = at + 1; i < sequence.length; i++)
      if (sequence[i - 1].nextSibling !== sequence[i])
        list.insertBefore(sequence[i], sequence[i - 1].nextSibling);
  };
  const addLanguage = () =>
    active === "all"
      ? app.session.preferences.definitionLanguage
      : active;
  const addDefinition = link(
    "Add a definition",
    `${routes.add}?word=${encodeURIComponent(spelling)}&lang=${encodeURIComponent(addLanguage())}`,
    { class: "btn" },
  );
  const after = el("div", { class: "after-definitions" });
  after.append(
    text("Know this word better?"),
    addDefinition,
    link(
      "Add a translation",
      `${routes.add}?word=${encodeURIComponent(spelling)}&translate=1`,
      { class: "btn btn-quiet" },
    ),
  );
  const choices = el("div");
  const conversions = disclosure("Place conversions", () => {
    showConversions();
    return choices;
  }, { id: "place-conversions" });
  const showConversions = () => {
    choices.replaceChildren();
    for (const id of word.definitions) {
      const body = records.get(id)?.body;
      if (!visible.has(id) || !body?.frame) continue;
      const rows = conversionRows(id, body);
      if (rows.length)
        choices.append(link(`${body.word.spelling} · ${shortEvent(id)}`, routes.definition(id)), ...rows);
    }
    if (!choices.childElementCount)
      choices.append(p("No place conversions for the definitions shown.", "small"));
  };
  if (word.definitions.length) after.append(conversions);
  if (namedSpelling) part.append(after);
  const blockOptions = (definition: string) => ({
    ...scoreFor(view, definition),
    personal: view.personal,
    get reason() {
      return live.reason;
    },
    status: statusOf(definition),
    revisions,
    word,
    context,
    onChange: refresh,
    // Score details show reviewers, which a first personal draw does not
    // know yet. The update adds them. A later card already knows.
    deferScoreDetails: personal && !personalSettled,
  });
  const bodyMissing = (error: unknown) =>
    error instanceof RequestError && error.status === 404 && error.code === "missing";
  // Disabling the focused control drops focus. Park it on the place that
  // stays, so the card that replaces that place can take it.
  const parkFocus = (control: HTMLButtonElement) => {
    if (document.activeElement !== control) return;
    const slot = control.closest(".definition, .claim-source");
    if (!(slot instanceof HTMLElement)) return;
    carryFocus(control, [slot]);
  };
  const beginRetry = (key: string, control: HTMLButtonElement) => {
    if (!context.live()) return false;
    const cause = failureCause.get(key);
    if (snapshotExpired(cause) && context.updateOldPage) {
      void context.updateOldPage();
      return false;
    }
    if (bodyMissing(cause)) {
      void rerender(true);
      return false;
    }
    parkFocus(control);
    control.disabled = true;
    retrying.add(key);
    releaseRecord(eventOf(key), word.snapshot);
    return true;
  };
  const retryDefinition = (definition: string, control: HTMLButtonElement) => {
    if (!beginRetry(definition, control)) return;
    records.delete(definition);
    bodyStarted.delete(definition);
    readDefinition(definition);
  };
  const failureParts = (
    title: string,
    id: string,
    reason: string,
    onRetry: (control: HTMLButtonElement) => void,
  ) => {
    let retry!: HTMLButtonElement;
    retry = button("Retry reading", () => onRetry(retry));
    return [p(title, "notice"), p(shortEvent(id), "meta"), p(reason, "small"), retry];
  };
  const unavailableSlot = (definition: string, reason: string) => {
    const slot = el("div", { class: "definition" });
    slot.dataset.key = definition;
    slot.dataset.state = "failed";
    slot.append(
      ...failureParts(
        virtuals.has(definition) ? "Could not load this conversion." : "Could not load this definition.",
        definition,
        reason,
        (control) => retryDefinition(definition, control),
      ),
    );
    const ref = virtuals.get(definition);
    if (ref) slot.append(link("Base definition", routes.definition(ref.descriptor.base)));
    return slot;
  };
  const placeholder = (definition: string) => {
    const slot = el("div", { class: "definition", text: "Loading…" });
    slot.dataset.key = definition;
    slot.dataset.state = "pending";
    return slot;
  };
  // A text that is still out after 150 ms gets a row. A failed row becomes
  // that row while its retry is out. A fast word shows nothing that leaves.
  // With no row at all, one message says that the page is still reading.
  const revealPending = () => {
    for (const definition of targets) {
      if (!visible.has(definition) || !headerLanguage.has(definition)) continue;
      if (records.has(definition) || failures.has(definition)) continue;
      const block = blocks.get(definition);
      if (block && block.dataset.state !== "failed") continue;
      install(definition, block, placeholder(definition));
    }
    if (list.querySelector(".definition") || !targets.length) return;
    reading.hidden = false;
    if (!reading.isConnected) list.before(reading);
  };
  let pendingTimer = 0;
  const waitPending = () => {
    if (pendingTimer) return;
    pendingTimer = window.setTimeout(() => {
      pendingTimer = 0;
      still(revealPending);
    }, 150);
  };
  const cardFor = (
    definition: string,
    record: LoadedRecord<DefinitionBody>,
    retried: boolean,
  ) => {
    const ref = virtuals.get(definition);
    const converted = ref && derive(record, ref, word.view);
    if (ref && !converted)
      return unavailableSlot(definition, "The base does not match this conversion.");
    const block = definitionBlock(app, record, {
      converted: converted || undefined,
      ...blockOptions(definition),
      scrollToSource: retried || (!context.again && !context.update),
      resolveAuthor: false,
    });
    block.dataset.state = "ready";
    const prose = block.querySelector(":scope > .prose");
    const kind = record.body?.classification.kind;
    if (ref && converted) {
      const source = record.body!.word.spelling;
      block.prepend(el("p", { class: "meta" },
        link(converted.content.word.spelling, groupPath(source, ref.descriptor.conversion)),
        text(" · Derived from "), link(source, routes.definition(ref.descriptor.base)),
        text(" · "), link("Permanent link", exactLink(ref.descriptor))));
    } else if (virtuals.size) block.prepend(p(`Written for ${record.body!.word.spelling}`, "meta"));
    if (!ref && prose && kind) prose.after(p(kindLabel(kind), "meta definition-kind"));
    // The ordered read may already know this name. Join it. Do not start one.
    const issuer = record.envelope.header.issuer;
    if (authorStarted.has(issuer)) applyAuthorName(issuer);
    return block;
  };
  const everyBodyValid = () =>
    word.definitions.every((definition) => {
      const record = records.get(definition);
      return Boolean(record?.body) && !record?.bodyError;
    });
  const syncSummaries = () => {
    if (!word.definitions.length || !everyBodyValid()) {
      kindTag.textContent = "";
      composition.replaceChildren();
      composition.hidden = true;
      return;
    }
    const loaded = word.definitions.map(
      (definition) => records.get(definition)!,
    );
    const kinds = new Set(
      loaded
        .map((record) => record.body?.classification.kind)
        .filter((kind) => kind !== undefined),
    );
    kindTag.textContent = [...kinds].map(kindLabel).join(" · ");
    const compound = loaded
      .map((record) => record.body?.etymology.compound)
      .find((item) => item);
    composition.replaceChildren();
    if (compound) {
      const words = compound.components
        .map((component, index) => [
          index ? text(" + ") : null,
          link(component.word.spelling, routes.word(component.word.spelling), {
            lang: "jbo",
          }),
        ])
        .flat()
        .filter((node) => node !== null);
      composition.hidden = false;
      composition.append(
        ...words,
        text(
          ` · ${compound.components.map((component) => shownValue(component.rafsi)).join(" + ")}`,
        ),
      );
      return;
    }
    if (kinds.has("lujvo")) {
      const described = loaded.some(
        (record) =>
          record.body &&
          (record.body.etymology.text.length ||
            record.body.etymology.formation),
      );
      composition.hidden = false;
      composition.append(
        text(
          described
            ? "No structured composition is recorded for this lujvo. See Etymology in its definitions."
            : "No structured composition is recorded for this lujvo.",
          "meta",
        ),
      );
      return;
    }
    composition.hidden = true;
  };
  let relatedSection: HTMLElement | null = null;
  let relatedLine: HTMLElement | null = null;
  const relatedSpellings = () => {
    const related = new Set<string>();
    for (const definition of word.definitions) {
      if (!visible.has(definition)) continue;
      const body = records.get(definition)?.body;
      if (!body) continue;
      for (const component of body.etymology.compound?.components ?? [])
        related.add(component.word.spelling);
      for (const place of body.frame?.places ?? [])
        for (const derivation of place.derivation)
          related.add(derivation.word.spelling);
      for (const paragraph of body.text ?? [])
        for (const node of paragraph)
          if (typeof node === "object" && node && "word" in node)
            related.add(node.word.spelling);
    }
    related.delete(spelling);
    return [...related].sort();
  };
  const syncRelated = () => {
    const spellings = relatedSpellings();
    if (!spellings.length) {
      relatedSection?.remove();
      relatedSection = null;
      relatedLine = null;
      return;
    }
    if (!relatedSection || !relatedLine) {
      relatedSection = el("section", {
        "aria-labelledby": "rel-h",
        style: "padding-top:20px",
      });
      relatedSection.append(
        el("h2", {
          id: "rel-h",
          class: "section",
          style: "margin-top:0",
          text: "See also",
        }),
      );
      relatedLine = el("p", { class: "muted related-words" });
      relatedSection.append(relatedLine);
      part.insertBefore(relatedSection, sourceDetails);
    }
    const line = relatedLine;
    const have = new Map(
      [...line.querySelectorAll("a")].map((a) => [a.textContent ?? "", a]),
    );
    const wanted: Node[] = [];
    for (const spellingText of spellings) {
      if (wanted.length) wanted.push(text(" · "));
      wanted.push(
        have.get(spellingText) ??
          link(spellingText, routes.word(spellingText), { lang: "jbo" }),
      );
    }
    // A link that stays keeps its node, so focus and a selection in it stay.
    // Only a link that is no longer related goes, and new ones go in order.
    const keep = new Set<Node>(wanted);
    for (const child of [...line.childNodes])
      if (!keep.has(child)) child.remove();
    let at = 0;
    for (const node of wanted) {
      if (line.childNodes[at] !== node)
        line.insertBefore(node, line.childNodes[at] ?? null);
      at++;
    }
  };
  const ensureLanguageTab = (language: string) => {
    if (!language || languageTabs.has(language)) return;
    if (language !== requestedLanguage && !listedLanguage(language)) return;
    const tab = link(null, wordPath(language), { class: "tab" });
    const count = text("0", "meta");
    count.hidden = true;
    tab.append(text(languageName(language)), count);
    languageTabs.set(language, tab);
    const ordered = [...languageTabs.keys()].sort();
    const next = ordered[ordered.indexOf(language) + 1];
    tabs.insertBefore(tab, next ? languageTabs.get(next)! : allTab);
  };
  const syncTabCounts = () => {
    const settled = countsSettled();
    for (const [language, tab] of languageTabs) {
      const count = tab.querySelector<HTMLElement>(":scope > .meta");
      if (!count) continue;
      let total = 0;
      for (const value of headerLanguage.values())
        if (value === language) total += 1;
      count.textContent = String(total);
      count.hidden = !settled;
    }
  };
  const markCurrent = () => {
    for (const tab of tabs.querySelectorAll("[aria-current]"))
      tab.removeAttribute("aria-current");
    const current = active === "all" ? allTab : languageTabs.get(active);
    current?.setAttribute("aria-current", "true");
  };
  const install = (
    definition: string,
    previous: HTMLElement | undefined,
    card: HTMLElement,
  ) => {
    blocks.set(definition, card);
    if (previous?.isConnected) {
      const focused = document.activeElement;
      const hadFocus = focused !== null && previous.contains(focused);
      previous.replaceWith(card);
      if (hadFocus) carryFocus(previous, [card]);
    }
    if (conversions.open && !virtuals.has(definition)) showConversions();
    syncSummaries();
    syncRelated();
    syncRevisionLinks();
    if (visible.has(definition)) arrange(shown);
    markHeaders();
  };
  const syncRevisionLinks = () => {
    for (const [, block] of blocks) {
      if (block.dataset.state !== "ready") continue;
      if (virtuals.has(block.dataset.key!)) continue;
      const record = records.get(block.dataset.key ?? "");
      if (!record?.body) continue;
      refreshRevisionLinks(block, record, revisions, word.snapshot, context.signal);
    }
  };
  const placeRecord = (definition: string, retried: boolean) => {
    const record = records.get(definition);
    if (!record) return;
    const previous = blocks.get(definition);
    if (previous?.dataset.state === "ready") return;
    const status = statuses.get(definition);
    const problem = status && conversionFailure(record, status);
    if (!record.body || problem) {
      const reason = problem ?? record.bodyError ?? "This signed header has no available body.";
      failureCause.set(definition, record.bodyCause ?? new Error(reason));
      placeFailure(definition, reason);
      return;
    }
    install(definition, previous, cardFor(definition, record, retried));
  };
  // Ready when every header has arrived or failed, and every text on this
  // page has a row. Until then a higher text can still appear above the rest.
  const markHeaders = () => {
    const known = targets.every(
      (definition) =>
        headerLanguage.has(definition) || failures.has(definition),
    );
    const placed = [...visible].every((definition) => blocks.has(definition));
    list.dataset.headers = known && placed ? "ready" : "pending";
    if (known && placed && location.hash === "#place-conversions" && conversions.isConnected) {
      conversions.open = true;
      conversions.scrollIntoView();
    }
  };
  const placeFailure = (definition: string, reason: string) => {
    const previous = blocks.get(definition);
    if (previous?.dataset.state === "ready") {
      markHeaders();
      return;
    }
    if (previous?.dataset.state === "failed") {
      const reasonNode = previous.querySelector(":scope > p.small");
      if (reasonNode) reasonNode.textContent = reason;
      if (!retrying.has(definition)) {
        const control = previous.querySelector("button");
        if (control instanceof HTMLButtonElement) control.disabled = false;
      }
      markHeaders();
      return;
    }
    install(definition, previous, unavailableSlot(definition, reason));
    markHeaders();
  };
  const noteHeader = () => {
    considerFallback();
    syncVisible();
    for (const language of new Set(headerLanguage.values()))
      ensureLanguageTab(language);
    syncTabCounts();
    markCurrent();
    addDefinition.setAttribute(
      "href",
      `${routes.add}?word=${encodeURIComponent(spelling)}&lang=${encodeURIComponent(addLanguage())}`,
    );
    showCurrentTab();
    syncRevisionLinks();
    arrange(shown);
    markHeaders();
  };
  const claimName = (entry: (typeof claims)[number]) =>
    entry.claims.map((claim) => claim?.body?.rafsi).find(Boolean);
  const fillClaimRow = (row: HTMLElement, claim: LoadedRecord<RafsiBody>) => {
    row.replaceChildren(
      text("Claimed by "),
      identityLink(claim.envelope.header.issuer),
      text(" · "),
      link("record", routes.definition(claim.envelope.id), {
        class: "touch-link",
      }),
    );
    if (claim.body?.rationale.length)
      row.append(renderRichText(claim.body.rationale, { placeHref: null }));
    row.dataset.state = "ready";
  };
  const showRafsiName = (entry: (typeof claims)[number]) => {
    const rafsi = claimName(entry);
    if (!rafsi || !entry.name) return;
    entry.name.textContent = rafsi;
    const existing = entry.line.querySelector("a");
    if (existing) existing.textContent = rafsi;
    else
      entry.line.replaceChildren(
        link(rafsi, routes.rafsi(rafsi), { lang: "jbo", class: "rafsi" }),
      );
    if (entry.slot || !entry.byline || !namedSpelling) return;
    const pairScore = scoreFor(view, entry.assignment);
    entry.slot = scoreSlot(
      app,
      {
        id: entry.assignment,
        word: id,
        choice: pairTarget(rafsi, namedSpelling, entry.assignment),
      },
      {
        ...pairScore,
        signal: context.signal,
        unavailable: entry.status !== "eligible" || pairScore.unavailable,
        personal: view.personal,
        get reason() {
          return live.reason;
        },
        large: true,
        onChange: refresh,
      },
      entry.byline,
      // The same rule as a card: a first personal draw does not know the
      // reviewers yet. A pair that arrives after the update already knows.
      personal && !personalSettled,
    );
  };
  const retryClaim = (claimId: string, control: HTMLButtonElement) => {
    const found = claims
      .flatMap((entry) => entry.ids.map((id, index) => ({ entry, id, index })))
      .find((item) => item.id === claimId);
    if (!found || !beginRetry(claimId, control)) return;
    found.entry.claims[found.index] = null;
    found.entry.failed.delete(found.index);
    readClaim(found.entry, found.index);
  };
  const fillClaimFailure = (
    row: HTMLElement,
    claimId: string,
    reason: string,
  ) => {
    row.replaceChildren(
      ...failureParts(
        "Could not load this claim.",
        claimId,
        reason,
        (control) => retryClaim(claimId, control),
      ),
    );
    row.dataset.state = "failed";
  };
  const showClaim = (entry: (typeof claims)[number], index: number) => {
    const claim = entry.claims[index];
    const row = entry.rows[index];
    if (!claim || !row) return;
    if (!claim.body) {
      failureCause.set(
        claim.envelope.id,
        claim.bodyCause ??
          new Error(claim.bodyError ?? "The body is unavailable."),
      );
      showClaimFailure(
        entry,
        index,
        claim.bodyError ?? "The body is unavailable.",
      );
      return;
    }
    if (row.dataset.state === "ready") {
      showRafsiName(entry);
      return;
    }
    fillClaimRow(row, claim);
    showRafsiName(entry);
  };
  const showClaimFailure = (
    entry: (typeof claims)[number],
    index: number,
    reason: string,
  ) => {
    entry.failed.add(index);
    const claimId = entry.ids[index] ?? "";
    const row = entry.rows[index];
    if (row && row.dataset.state !== "ready" && !retrying.has(claimId))
      fillClaimFailure(row, claimId, reason);
    const pending = entry.ids.some(
      (_claimId, claimIndex) =>
        !entry.claims[claimIndex]?.body && !entry.failed.has(claimIndex),
    );
    if (!pending && !claimName(entry))
      entry.line.textContent = "unidentified claim";
  };
  considerFallback();
  syncVisible();
  // A row waits until its language is known and matches this page, so a
  // fast page never shows a row that then leaves.
  waitPending();
  context.signal.addEventListener(
    "abort",
    () => {
      window.clearTimeout(pendingTimer);
      window.clearTimeout(authorTimer);
    },
    { once: true },
  );
  // Rafsi claims. Each claim fills its own row. The vote waits for a name.
  if (claims.length) {
    const section = el("section", { "aria-labelledby": "rafsi-h" });
    section.append(
      el("h2", { id: "rafsi-h", class: "section", text: "Rafsi claims" }),
    );
    for (const entry of claims) {
      const card = el("div", { class: "definition" });
      card.dataset.key = entry.assignment;
      const name = el("span", {
        lang: "jbo",
        class: "rafsi",
        text: "unidentified",
      });
      entry.name = name;
      card.append(
        el("p", { class: "prose" }, name, text(` for ${spelling}`, "meta")),
      );
      const eligible = entry.status === "eligible";
      const byline = el("div", { class: "byline" });
      byline.append(
        text(
          `${eligible ? "Eligible pair" : entry.status === "inactive" ? "Inactive pair" : "Pair status unknown"} · ${plural(entry.ids.length, "claim")}`,
          "meta",
        ),
        el("span", { class: "spacer" }),
      );
      entry.byline = byline;
      card.append(byline);
      card.append(
        p(
          "One judgment applies to this word and rafsi pair across all its publishers.",
          "meta",
        ),
      );
      entry.ids.forEach((_claimId, index) => {
        const row = el("div", {
          class: "small claim-source",
          style: "margin-top:8px",
        });
        row.append(text("Loading…"));
        entry.rows[index] = row;
        card.append(row);
      });
      showRafsiName(entry);
      section.append(card);
    }
    part.append(section);
  }
  if (targets.length) part.append(...uncountedParts);
  part.append(sourceDetails);
  syncSummaries();
  syncRelated();
  /** Whether the reader has started to read or act in the scored part. */
  const readerStarted = () => {
    const selection = getSelection();
    return (
      input ||
      (document.activeElement !== null &&
        part.contains(document.activeElement)) ||
      Boolean(selection && selection.rangeCount && !selection.isCollapsed)
    );
  };
  if (personal)
    void viewPromise.then((settled) => {
      still(() => {
      personalSettled = true;
      view = settled;
      live.reason = settled.reason ?? undefined;
      // The line changes in place. Its leading parts keep their nodes
      // while their text is the same, so a selection in them stays.
      const kept = [...provenance.childNodes];
      const fresh = [...provenanceLine(settled, false).childNodes];
      let unchanged = 0;
      while (
        unchanged < kept.length &&
        unchanged < fresh.length &&
        kept[unchanged].isEqualNode(fresh[unchanged])
      )
        unchanged++;
      for (const node of kept.slice(unchanged)) node.remove();
      provenance.append(...fresh.slice(unchanged));
      profileSlot.replaceChildren(
        ...(unknownProfileOf(settled) ? [profileNote(settled)] : []),
      );
      // Scores change in place. Controls, focus and actions in flight stay.
      for (const [definition, block] of blocks)
        updateDefinitionScore(block, scoreFor(settled, definition));
      for (const entry of claims) {
        if (!entry.slot) continue;
        const scored = scoreFor(settled, entry.assignment);
        entry.slot.update({
          ...scored,
          unavailable: entry.status !== "eligible" || scored.unavailable,
        });
      }
      if (settled.reason !== null) {
        scoresNote?.showUnavailable(settled.reason, settled.retry);
        for (const reasonNode of part.querySelectorAll<HTMLElement>(
          "details.judgment-details [data-personal-reason]",
        ))
          reasonNode.textContent = personalReasonText(settled.reason);
      } else {
        scoresNote?.settle(
          part.querySelector(".judgment .score:not(.unavailable)") !== null,
        );
      }
      const started = readerStarted();
      const order = orderOf(settled).ordered.map((o) => o.id);
      const same = order.join(" ") === currentOrder().join(" ");
      if (same || !started) {
        shown = settled;
        arrange(shown);
        return;
      }
      // The reader has started to read. The definitions stay where they
      // are, and the reader can choose the score order.
      const offer = p("Personal scores changed the order. ", "small");
      offer.append(
        button(
          "Show in score order",
          () => {
            shown = view;
            arrange(shown);
            // The definition itself takes focus, so the focus ring is
            // visible. Its heading names it.
            const first = list.querySelector<HTMLElement>("article.definition");
            // A pointer click does not match :focus-visible, so a class
            // draws the ring after either kind of activation. Both end when
            // focus leaves the definition.
            if (first) {
              first.tabIndex = -1;
              first.classList.add("focus-ring");
              first.addEventListener(
                "blur",
                () => {
                  first.removeAttribute("tabindex");
                  first.classList.remove("focus-ring");
                },
                { once: true },
              );
              first.focus();
            }
            orderSlot.replaceChildren();
          },
          { class: "btn btn-quiet" },
        ),
      );
      orderSlot.replaceChildren(offer);
      });
    });
  for (const definition of targets) readDefinition(definition);
  for (const entry of claims)
    entry.ids.forEach((_claimId, index) => readClaim(entry, index));
}
