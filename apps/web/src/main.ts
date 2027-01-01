import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import { initializeCore } from "../../../packages/core/src/browser.ts";
import {
  BlockedStorageError,
  LocalStore,
  NewerVersionError,
} from "./data/store.ts";
import { DeliveryEngine } from "./data/delivery.ts";
import { forgetHere, serverReadEvents, setReadPage, shareKeyChanges, tellOtherTabs, stopPosts } from "./data/api.ts";
import { Session } from "./app/session.ts";
import { Signer } from "./app/actions.ts";
import { buildShell, syncSearchField } from "./app/shell.ts";
import {
  currentRoute,
  installRouter,
  setNavigationGuard,
  navigate,
  onNavigate,
  type RenderContext,
  type Route,
} from "./app/router.ts";
import { suspendedLink } from "./data/history.ts";
import { OwnState, type App, type OwnProgress } from "./app/context.ts";
import { applyTheme } from "./app/theme.ts";
import { button, el, p, link, describe } from "./lib/dom.ts";
import { searchPage } from "./pages/search.ts";
import { wordPage } from "./pages/word.ts";
import { definitionPage } from "./pages/definition.ts";
import { virtualDefinitionPage } from "./pages/virtual-definition.ts";
import { identityPage } from "./pages/identity.ts";
import { personPage } from "./pages/person.ts";
import { outboxPage } from "./pages/outbox.ts";
import { preferencesPage } from "./pages/preferences.ts";
import { aboutPage } from "./pages/about.ts";
import { trustPage } from "./pages/trust.ts";
import { handoverPage } from "./pages/handover.ts";
import { compromisePage } from "./pages/compromise.ts";
import { claimPage, rafsiPage, rafsiPairPage } from "./pages/rafsi.ts";
import { recentPage } from "./pages/recent.ts";
import {
  commitDraftNavigation,
  guardDraftNavigation,
} from "./pages/wizard/common.ts";
import { Ranker } from "./data/ranker.ts";
import { watchReaderFocus } from "./app/focus.ts";
import { editorLoadError } from "./components/editor-load-error.ts";
import {
  appendReadRetry,
  takeReadRetryAttempt,
  takePageUpdate,
  restorePlace,
  watchPlace,
  watchReads,
  guardRedraw,
} from "./components/readretry.ts";

const root = document.querySelector<HTMLDivElement>("#app")!;
type Page = (
  route: Route,
  context: RenderContext,
  app: App,
) => Promise<void> | void;
/** Authoring routes load their editors only when a reader opens them. */
function lazyPage(load: () => Promise<Page>): Page {
  return async (route, context, app) => {
    let page: Page;
    let runDraftPage: typeof import("./pages/wizard/request.ts").runDraftPage;
    try {
      [page, { runDraftPage }] = await Promise.all([
        load(),
        import("./pages/wizard/request.ts"),
      ]);
    } catch (error) {
      if (!context.live()) return;
      context.title("This page did not load");
      const notice = editorLoadError(error, true, context);
      context.main.append(notice);
      const heading = notice.querySelector("h1")!;
      heading.tabIndex = -1;
      context.focus(heading);
      return;
    }
    if (context.live()) await runDraftPage(page, route, context, app);
  };
}
const meaningPage = lazyPage(() =>
  import("./pages/wizard/meaning.ts").then((module) => module.meaningPage),
);
const typePage = lazyPage(() =>
  import("./pages/wizard/type.ts").then((module) => module.typePage),
);
const formPage = lazyPage(() =>
  import("./pages/wizard/form.ts").then((module) => module.formPage),
);
const lujvoPage = lazyPage(() =>
  import("./pages/wizard/lujvo.ts").then((module) => module.lujvoPage),
);
const gismuPage = lazyPage(() =>
  import("./pages/wizard/gismu.ts").then((module) => module.gismuPage),
);
const placesPage = lazyPage(() =>
  import("./pages/wizard/places.ts").then((module) => module.placesPage),
);
const publishPage = lazyPage(() =>
  import("./pages/wizard/publish.ts").then((module) => module.publishPage),
);
function unavailable(title: string, message: string): Page {
  return (_route, context) => {
    context.title(title);
    context.main.className = "";
    context.main.append(
      el("h1", { class: "page", text: title }),
      p(message, "notice"),
    );
  };
}
/** Other tabs send hints. Only a read of the shared store can change this page. */
function watchTabs({ store, session, delivery, own, shell }: App, currentPage: () => number, coreReady: Promise<boolean>, getContext: () => RenderContext | undefined) {
  if (!session.storageAvailable) return () => {};
  let keyNotice: HTMLElement | undefined;
  let overlay = store.overlay().then((value) => JSON.stringify(value), () => null);
  store.onSaved = tellOtherTabs;
  store.onOverlayChange = (value) => {
    overlay = Promise.resolve(JSON.stringify(value));
    tellOtherTabs();
  };
  const check = async () => {
    if (!session.storageAvailable || document.visibilityState !== "visible") return;
    const key = session.identity;
    const page = currentPage();
    await session.refreshKey();
    if (page === currentPage() && key !== session.identity && !keyNotice &&
        /^\/(identity|claim|new\/publish|draft\/publish)(\/|$)/.test(location.pathname)) {
      keyNotice = el("section", { class: "shell-notice", role: "status" },
        p(key
          ? "Another tab changed the key in the header without changing the forms already open here."
          : "Another tab selected a key after this page opened."),
        button("Open this page again", async () => {
          const context = getContext();
          if (context && (await context.allowRedraw?.()) !== false && context.live()) navigate(location.href, { replace: true });
        }, { class: "btn" }));
      shell.notices.append(keyNotice);
    }
    const next = JSON.stringify(await store.overlay());
    const changed = (await overlay) !== next;
    await own.checkSaved(changed);
    overlay = Promise.resolve(next);
    if (await coreReady) await delivery.refreshList();
  };
  // One read after a burst. A hint during the read gets one more turn.
  let timer: ReturnType<typeof setTimeout>;
  let deadline = 0;
  let reading = false;
  let again = false;
  const schedule = () => {
    if (reading) {
      again = true;
      return;
    }
    clearTimeout(timer);
    deadline ||= performance.now() + 750;
    timer = setTimeout(async () => {
      deadline = 0;
      reading = true;
      await check().catch(() => {});
      reading = false;
      if (again) {
        again = false;
        schedule();
      }
    }, Math.min(200, deadline - performance.now()));
  };
  shareKeyChanges(schedule);
  document.addEventListener("visibilitychange", schedule);
  document.addEventListener("resume", schedule);
  window.addEventListener("pageshow", (event) => { if (event.persisted) schedule(); });
  return () => {
    keyNotice?.remove();
    keyNotice = undefined;
  };
}

async function start() {
  const store = new LocalStore();
  const session = new Session(store);
  const delivery = new DeliveryEngine(store);
  const offlineSigning = { value: false };
  const sessionLoad = session.load();
  let coreError: string | null = null;
  const coreReady = initializeCore().then(
    () => true,
    (error) => {
      coreError = describe(error);
      return false;
    },
  );
  await sessionLoad;
  applyTheme(session.preferences.theme);
  const shell = buildShell(root, session, delivery);
  const historyText = el("p");
  const historyLive = el("p", { class: "sr", "aria-live": "polite" });
  let historyTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreFocus = false;
  const historyAction = button("Retry", () => own.retry());
  const historyNotice = el("section", { class: "shell-notice", "aria-label": "Signing history", hidden: true }, historyText, historyAction);
  shell.notices.prepend(historyNotice);
  shell.notices.after(historyLive);
  const showHistory = (status: OwnProgress) => {
    const messages = [status.earlier
      ? status.cause ? "Earlier key history load stopped." : "Loading history from your earlier key."
      : status.cause ? "History load stopped." : "Loading your signing history."];
    if (status.saved !== undefined)
      messages.push(`Saved ${status.saved} ${status.saved === 1 ? "record" : "records"}.`);
    if (status.cause) messages.push(status.cause);
    if (status.earlier) messages.push("Choices from this key wait until its history is ready.");
    else if (status.saved !== undefined) messages.push("Signing waits until your history is ready.");
    const suspended = status.cause === suspendedLink;
    historyText.textContent = suspended ? suspendedLink : messages.join(" ");
    if (status.cause || historyNotice.hidden) historyLive.textContent = historyText.textContent;
    historyAction.hidden = !status.cause || suspended;
    historyNotice.hidden = false;
    if (!historyAction.hidden && restoreFocus && document.activeElement === document.body) historyAction.focus();
    if (status.cause) restoreFocus = false;
  };
  const own: OwnState = new OwnState(store, session, () => offlineSigning.value, (status, previous) => {
    if (!status || status.cause) {
      clearTimeout(historyTimer);
      historyTimer = undefined;
      if (status) return showHistory(status);
      restoreFocus = false;
    } else {
      if (!historyNotice.hidden && !previous?.cause) return showHistory(status);
      restoreFocus ||= document.activeElement === historyAction;
      historyTimer ??= setTimeout(() => {
        historyTimer = undefined;
        if (own.loadStatus) showHistory(own.loadStatus);
      }, 1000);
    }
    historyNotice.hidden = true;
    historyLive.textContent = "";
  });
  const signer = new Signer(session, delivery, () => offlineSigning.value, own);
  const ranker = new Ranker(store, session);
  let preferenceMessage: string | undefined;
  const app: App = {
    store,
    ranker,
    session,
    delivery,
    signer,
    shell,
    own,
    offlineSigning,
    announce: (message, live) => {
      preferenceMessage = undefined;
      session.announcements++;
      shell.announce(message, live);
    },
  };
  session.announce = app.announce;
  session.subscribePreferenceStatus((message) => {
    app.announce(message);
    preferenceMessage = message;
  });
  const updateViewLabel = () =>
    shell.setViewLabel(
      session.preferences.viewMode === "personal"
        ? "Trust: personal view"
        : "Trust: site view",
    );
  session.subscribe(updateViewLabel);
  updateViewLabel();
  const warning = el("p", {
    class: "notice",
    role: "alert",
    style: "max-width:64rem;margin:12px auto 0;padding:12px 20px",
  });
  const warn = (message: string) => {
    warning.textContent = message;
    shell.main.before(warning);
  };
  void store.replaced.then((error) => {
    session.storageAvailable = false;
    stopPosts(error);
    session.lock();
    warn(
      "A newer version of this app opened in another tab. This tab no longer saves, signs or sends anything, and it starts no AI help or search by meaning. Text that is not saved stays on this page until you leave it. Export the text that you need, then reload this page.",
    );
  });
  if (session.storageError instanceof NewerVersionError) {
    stopPosts(session.storageError);
    warn(session.storageError.message);
  } else if (session.storageError instanceof BlockedStorageError) {
    warn(session.storageError.message);
  } else if (!session.storageAvailable) {
    warn(
      "Browser storage is unavailable. You can read online. Drafts, keys, signing, and downloaded search are disabled. Restore storage access and reload this page.",
    );
  } else
    void coreReady.then((ok) => {
      if (ok) delivery.start();
    });
  const pages: Record<string, Page> = {
    "": searchPage,
    search: searchPage,
    conversion: wordPage,
    word: wordPage,
    words: wordPage,
    definition: definitionPage,
    "virtual-definition": virtualDefinitionPage,
    definitions: definitionPage,
    outbox: outboxPage,
    preferences: preferencesPage,
    about: aboutPage,
    trust: trustPage,
    rafsi: rafsiPage,
    "rafsi-pair": rafsiPairPage,
    claim: claimPage,
    recent: recentPage,
    review: unavailable("Review queue", "This server has no review queue."),
  };
  const readingPages = new Set<Page>([
    searchPage,
    wordPage,
    definitionPage,
    virtualDefinitionPage,
    rafsiPage,
    recentPage,
    personPage,
    trustPage,
  ]);
  let revision = 0;
  let activeContext: RenderContext | undefined;
  const clearKeyNotice = watchTabs(app, () => revision, coreReady, () => activeContext);
  let lastAddress: string | undefined;
  let controller = new AbortController();
  const render = async (
    route: Route,
    options: Parameters<Parameters<typeof onNavigate>[0]>[1],
  ) => {
    clearKeyNotice();
    const current = ++revision;
    controller.abort();
    controller = new AbortController();
    const signal = controller.signal;
    setReadPage(signal);
    const { again } = options;
    const update = takePageUpdate(options.restoringHistory);
    if (!again && !update?.depth) shell.resetNoticeSpace();
    const readRetryAttempt = takeReadRetryAttempt();
    // Keep save outcomes visible when a waiting navigation replaces the page.
    // A resumed action that returns the reader to its page also keeps its
    // announcement for that one render.
    const preserveStatus = session.preserveStatusOnce;
    session.preserveStatusOnce = false;
    if (!preserveStatus && shell.status.textContent !== preferenceMessage)
      shell.announce(again ? "The server is ready. This page reads again." : "");
    const address = new URL(location.href);
    address.searchParams.delete("fresh");
    const samePage = lastAddress === address.href;
    lastAddress = address.href;
    if (!samePage) syncSearchField(shell, route);
    if (session.storageAvailable)
      void coreReady.then((ok) => {
        if (ok && current === revision) void delivery.invalidate();
      });
    const main = shell.main;
    // A dialog belongs to the page that opened it.
    for (const dialog of document.querySelectorAll("dialog")) dialog.close();
    // The reader's focus choices during this render. It starts before the old
    // content leaves the page, and it ends with this render or on abort.
    const readerFocus = watchReaderFocus(main, signal);
    const place = update?.depth && watchPlace(signal);
    // The page keeps its height and its scroll position while it reads again.
    document.documentElement.style.overflowAnchor = place ? "none" : "";
    main.style.flexBasis = again || place ? `${main.offsetHeight}px` : "";
    main.replaceChildren();
    main.className = "";
    let viewNotice: HTMLElement | undefined;
    const context: RenderContext = {
      main,
      live: () => current === revision,
      signal,
      readRetryAttempt,
      viewRefused: () => Boolean(viewNotice),
      restoringHistory: options.restoringHistory,
      again,
      samePage,
      update,
      focus: (target, options) =>
        current === revision && readerFocus.focus(target, options),
      title: (value) => {
        if (current === revision) document.title = `${value} · jbovlacku`;
      },
    };
    if (route.segments[0] === "identity") context.hasUnsavedChanges = () => [...main.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("form input, form textarea")].some((field) => field.value !== field.defaultValue);
    activeContext = context;
    guardRedraw(context, () => signer.signing > 0);
    serverReadEvents.addEventListener("unoffered-view", (event) => {
      const view = (event as CustomEvent<string>).detail;
      if (!context.live() || route.segments[0] === "trust" || viewNotice) return;
      const back = button("Back to the server's view", async () => {
        if ((await context.allowRedraw?.()) === false || !context.live()) return;
        try {
          if (session.preferences.view) await session.setPreferences({ view: null });
        } catch {
          return;
        }
        if (!context.live()) return;
        const target = new URL(location.href);
        target.searchParams.delete("after");
        forgetHere();
        navigate(target.href, { replace: true, state: {} });
      }, { class: "btn" });
      viewNotice = el(
        "section",
        { class: "shell-notice", "aria-label": "View unavailable" },
        p(`This server does not offer view ${view}.`),
        back,
      );
      shell.notices.append(viewNotice);
    }, { signal });
    signal.addEventListener("abort", () => viewNotice?.remove(), { once: true });
    const renderCoreUnavailable = () => {
      main.replaceChildren();
      main.className = "";
      context.title("Core unavailable");
      main.append(
        el("h1", { class: "page", text: "Shared core unavailable" }),
        p(`The WebAssembly core did not load: ${coreError}`, "notice"),
      );
    };
    try {
      const head = route.segments[0] ?? "";
      if (head === "rafsi-pair") {
        if (coreError) {
          renderCoreUnavailable();
          return;
        }
        watchReads(context, shell.notices, () => signer.signing > 0);
        const pairController = new AbortController();
        const abortPair = () => pairController.abort();
        signal.addEventListener("abort", abortPair, { once: true });
        const pairContext: RenderContext = {
          ...context,
          live: () => current === revision && !pairController.signal.aborted,
          signal: pairController.signal,
        };
        const pageDone = rafsiPairPage(route, pairContext, app, coreReady);
        // Prevent an unhandled rejection if the page rejects before coreReady settles.
        pageDone.catch(() => {});
        const ok = await coreReady;
        if (!ok) {
          pairController.abort();
          signal.removeEventListener("abort", abortPair);
          if (current === revision) renderCoreUnavailable();
          return;
        }
        try {
          await pageDone;
        } finally {
          signal.removeEventListener("abort", abortPair);
        }
        return;
      }
      await coreReady;
      if (current !== revision) return;
      if (coreError) {
        renderCoreUnavailable();
        return;
      }
      let page: Page | undefined = pages[head];
      // These pages have no sub-paths. An extra segment names no page.
      if (
        route.segments.length > 1 &&
        [
          "search",
          "outbox",
          "preferences",
          "about",
          "trust",
          "review",
          "recent",
        ].includes(head)
      )
        page = undefined;
      if (head === "new" || head === "draft") {
        const step = route.segments[1] ?? "meaning";
        page =
          step === "type"
            ? typePage
            : step === "form"
              ? formPage
              : step === "lujvo"
                ? lujvoPage
                : step === "gismu"
                  ? gismuPage
                  : step === "places" || step === "editor"
                    ? placesPage
                    : step === "publish"
                      ? publishPage
                      : meaningPage;
        if (route.segments.length === 1 && route.params.has("revise")) {
          navigate(
            `/new/editor?revise=${encodeURIComponent(route.params.get("revise")!)}`,
            { replace: true },
          );
          return;
        }
      }
      if (head === "identity")
        page =
          route.segments.length > 1
            ? route.segments[1] === "transfer"
              ? handoverPage
              : route.segments[1] === "compromise"
                ? compromisePage
                : personPage
            : identityPage;
      if (!page)
        page = unavailable(
          "Page unavailable",
          "Use the search field or the links above to return to the dictionary.",
        );
      if (
        !session.storageAvailable &&
        ["identity", "outbox", "new", "draft"].includes(head) &&
        route.segments.length === 1
      ) {
        context.title("Browser storage unavailable");
        main.append(
          el("h1", { class: "page", text: "Browser storage unavailable" }),
          p(
            "Restore browser storage access and reload before using drafts, keys, or delivery.",
            "notice",
          ),
          link("Back to search", "/", { class: "touch-link" }),
        );
        return;
      }
      if (readingPages.has(page)) watchReads(context, shell.notices, () => signer.signing > 0, page !== recentPage);
      await page(route, context, app);
    } catch (error) {
      if (current === revision) {
        main.append(p(describe(error), "notice"));
        appendReadRetry(main, error, context, app.announce);
      }
    } finally {
      if (update && place && context.live()) await restorePlace(context, update, place.signal, app.announce);
      place?.abort();
      readerFocus.stop();
      const inDialog = document.activeElement?.closest("dialog[open]");
      if (
        current === revision &&
        options.focusHeading && !place &&
        !readerFocus.keeps() &&
        !inDialog
      ) {
        const heading = main.querySelector<HTMLElement>("h1");
        if (heading) {
          heading.tabIndex = -1;
          heading.focus({ preventScroll: Boolean(again) });
        }
      }
    }
  };
  onNavigate((route, options) => {
    // Leaving the key page without resuming abandons the waiting action.
    if (route.path !== "/identity" && session.pending) session.pending = null;
    commitDraftNavigation();
    own.navigated();
    void render(route, options);
  });
  if (session.storageAvailable)
    setNavigationGuard((target) =>
      session.preferencesSaving
        ? session.waitForPreferences().then(() => guardDraftNavigation(target))
        : guardDraftNavigation(target),
    );
  installRouter();
  await render(currentRoute(), {
    focusHeading: false,
    restoringHistory:
      (
        performance.getEntriesByType("navigation")[0] as
          | PerformanceNavigationTiming
          | undefined
      )?.type === "back_forward",
  });
}
void start();
