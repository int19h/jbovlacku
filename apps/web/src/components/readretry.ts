import { navigate, rememberState, type PageUpdate, type RenderContext } from "../app/router.ts";
import { forgetHere, getManifest, RequestError, retryAtOf, serverReadEvents, type MissedRead } from "../data/api.ts";
import { button, describe, el, p } from "../lib/dom.ts";
import { confirmSheet } from "./confirm-sheet.ts";

const stateKey = "jvcReadRetry";
const currentTarget = () => location.pathname + location.search + location.hash;
const redraw = (patch: Record<string, unknown>) =>
  navigate(currentTarget(), { replace: true, state: { ...history.state, ...patch } });

/** Consume the retry marker once, so success and later visits start fresh. */
export function takeReadRetryAttempt(): number {
  const retry = history.state?.[stateKey];
  if (!retry) return 0;
  rememberState({ [stateKey]: null });
  return retry?.target === currentTarget() &&
    Number.isSafeInteger(retry.attempt) &&
    retry.attempt > 0
    ? retry.attempt
    : 0;
}

/** Retry a temporary read failure with the same route and preferences. */
export function appendReadRetry(
  container: HTMLElement,
  error: unknown,
  context: RenderContext,
  announce: (message: string) => void,
): boolean {
  const attempt = context.readRetryAttempt ?? 0;
  if (attempt > 0) {
    const message = `Still unavailable after retry ${attempt}.`;
    container.append(p(message, "notice"));
    announce(`${message} ${describe(error)}`);
  }
  if (!(error instanceof RequestError) || error.status !== 503) return false;
  container.append(retryReading(context));
  return true;
}
function retryReading(context: RenderContext): HTMLButtonElement {
  const target = currentTarget();
  const attempt = (context.readRetryAttempt ?? 0) + 1;
  return button("Retry reading", async () => {
    if ((await context.allowRedraw?.()) !== false && context.live())
      redraw({ [stateKey]: { target, attempt: Math.min(attempt, Number.MAX_SAFE_INTEGER) } });
  });
}

export function takePageUpdate(restoringHistory?: boolean): PageUpdate | undefined {
  const update = history.state?.jvcPageUpdate;
  if (update?.rows === undefined) {
    if (update && !restoringHistory) rememberState({ jvcPageUpdate: null });
    return restoringHistory ? update ?? undefined : undefined;
  }
  const { dictionarySearch: search, dictionaryMeaning: meaning } = history.state;
  update.manifest.view ??= search?.view;
  update.depth = { lojban: search?.groups?.lojban.hits.length, definitions: search?.groups?.definitions.hits.length, meaning: meaning?.count };
  forgetHere();
  rememberState({ jvcPageUpdate: { manifest: update.manifest }, dictionarySearch: null, dictionaryMeaning: null });
  return update;
}

export function watchPlace(signal: AbortSignal) {
  const moved = new AbortController();
  signal = AbortSignal.any([signal, moved.signal]);
  for (const type of ["wheel", "touchmove", "pointerdown", "keydown", "input", "focusin"])
    document.addEventListener(type, (e) => {
      if (!(e.target instanceof Element && e.target.closest("dialog[open]"))) moved.abort();
    }, { capture: true, signal });
  return moved;
}
const entries = (main: HTMLElement) =>
  [...main.querySelectorAll<HTMLElement>("[data-key]")].filter((row) => row.getClientRects().length);

export async function restorePlace(context: RenderContext, update: PageUpdate, place: AbortSignal, announce: (text: string) => void) {
  const { main, live, focus } = context;
  const { key, index, top } = update;
  const find = () => entries(main).find((row) => row.dataset.key === key && row.dataset.state !== "pending");
  const keep = () => top !== undefined && live() && !place.aborted;
  while (key && keep() && !find() &&
      main.querySelector("[data-headers=pending], [data-state=pending]"))
    await new Promise((resolve) => setTimeout(resolve, 50));
  if (!live()) return;
  main.style.flexBasis = "";
  if (!keep() || top === undefined) return;
  const rows = entries(main);
  const same = key && find();
  const row = same || (key && rows[Math.min(index ?? 0, rows.length - 1)]);
  const details = same && update.reviewers && same.querySelector<HTMLDetailsElement>(".judgment-details");
  if (details) details.open = true;
  const target = row
    ? (details && details.querySelector<HTMLElement>("summary")) ||
      row.querySelector<HTMLElement>(".hw") || row
    : main.querySelector<HTMLElement>("h1");
  if (target) {
    if (target === row || target.matches("h1")) target.tabIndex = -1;
    if (focus(target, { preventScroll: true }))
      scrollBy(0, (row || target).getBoundingClientRect().top - top);
  }
  if (key && !same) announce("The entry you were reading is unavailable here.");
}

const GAP = "Some parts may be missing.";
const OLD = "The dictionary has changed since this page was loaded. Some parts of the page did not load.";

/** Watch for startup answers while this opening can show a notice. */
export function watchReads(context: RenderContext, signing: () => boolean, includeOld = true) {
  const { main } = context;
  let opening = new AbortController();
  const noticeSignal = () => AbortSignal.any([context.signal, opening.signal]);
  let notice: HTMLElement | undefined;
  let old = false;
  let probe: ReturnType<typeof getManifest> | undefined;
  let updating = false;
  let last: Element | null = null;
  let opened = performance.now();
  const closeNotice = () => {
    opening.abort();
    opening = new AbortController();
    notice = undefined;
    old = false;
    context.updateOldPage = undefined;
  };
  context.closeReadNotice = () => {
    if (context.update) rememberState({ jvcPageUpdate: null });
    closeNotice();
    opened = performance.now();
  };
  let used = false;
  context.allowRedraw = async () => {
    if (signing() || document.querySelector("dialog[open]")) return false;
    if (!context.hasUnsavedChanges?.()) return true;
    return await confirmSheet(context, {
      title: "Leave without saving?",
      lines: ["This page will read again. Unsaved changes will be lost."],
      confirm: "Leave without saving",
      cancel: "Keep editing",
      fallbackFocus: main,
    }) && !signing();
  };
  const root = document.documentElement;
  const show = () => {
    if (notice) return notice.querySelector("p")!;
    const signal = noticeSignal();
    const line = el("p", { "aria-live": "polite" });
    const section = notice = el(
      "section",
      { class: "page-status", "aria-label": "Page status" },
      line,
      retryReading(context),
      button("Close notice", closeNotice),
    );
    main.after(section);
    const keepVisible = () => {
      const active = document.activeElement;
      if (signal.aborted || !active || active === document.body || section.contains(active) ||
          active.matches("h1") || getComputedStyle(section).position !== "fixed") return;
      const { top, bottom } = active.getBoundingClientRect();
      const overlap = bottom - section.getBoundingClientRect().top;
      if (overlap > 0 && top > 0) scrollBy(0, Math.min(top, overlap));
    };
    let height = 0;
    const size = new ResizeObserver(() => {
      const nextHeight = section.offsetHeight;
      root.style.setProperty("--page-status", `${nextHeight}px`);
      if (nextHeight > height) keepVisible();
      height = nextHeight;
    });
    main.addEventListener("focusin", () => requestAnimationFrame(keepVisible), { signal });
    size.observe(section);
    signal.addEventListener("abort", () => {
      size.disconnect();
      section.remove();
      root.style.removeProperty("--page-status");
    });
    // A screen reader reads a change of a region that it already knows.
    setTimeout(() => {
      if (!signal.aborted) line.textContent = old ? OLD : `The server is starting. ${GAP}`;
    }, 50);
    return line;
  };
  for (const kind of ["input", "click"])
    main.addEventListener(
      kind,
      ({ type, target }) => {
        used ||=
          type === "input" ||
          (target as Element).closest("button, summary") !== null;
      },
      { signal: context.signal, capture: true },
    );
  /** True if a redraw takes nothing from the reader and repeats no action. */
  const free = () => {
    const active = document.activeElement;
    return (
      !used && !probe &&
      !signing() &&
      !context.again &&
      // The reader can copy a selected text.
      getSelection()?.isCollapsed !== false &&
      !document.querySelector("dialog[open]") &&
      // A meaning search can have a price.
      !main.querySelector("#meaning-heading") &&
      !active?.closest(".page-status") &&
      (!main.contains(active) || active!.matches("h1"))
    );
  };
  const poll = async (at: number, line: HTMLElement, signal: AbortSignal) => {
    for (;;) {
      const wait = Math.max(1000, at - Date.now());
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (old || signal.aborted || !context.live()) return;
      let reason = "";
      try {
        await getManifest({ signal });
      } catch (error) {
        if (isStarting(error)) {
          at = startAt(error);
          continue;
        }
        reason = ` ${describe(error)}`;
      }
      if (old || signal.aborted || !context.live()) return;
      if (!reason && free())
        navigate(currentTarget(), { replace: true, again: true });
      else line.textContent = `The server reported that it was starting. ${GAP}${reason}`;
      return;
    }
  };
  const startupSignal = noticeSignal();
  serverReadEvents.addEventListener("starting", (event) => {
    if (notice || used) return;
    void poll(startAt((event as CustomEvent<RequestError>).detail), show(), startupSignal);
  }, { signal: startupSignal });
  if (!includeOld) return;
  main.addEventListener("focusin", ({ target }) => { last = target as Element; }, { signal: context.signal });
  const showOld = () => {
    old = true;
    const signal = noticeSignal();
    const line = show();
    if (line.textContent) line.textContent = OLD;
    const updatePage = context.updateOldPage = async () => {
      if (updating || signing() || document.querySelector("dialog[open]")) return;
      updating = true;
      const moved = watchPlace(signal);
      try {
        const { snapshot, view, packages, packages_available, package_versions } = await getManifest({ signal });
        const preservePlace = !moved.signal.aborted;
        if (signal.aborted || (await context.allowRedraw?.()) === false || signal.aborted) return;
        const rows = entries(main);
        const visible = (row: Element) => {
          const { top, bottom } = row.getBoundingClientRect();
          return bottom > 0 && top < innerHeight;
        };
        const held = last?.closest<HTMLElement>("[data-key]");
        const row = held && visible(held) ? held
          : rows.find((entry) => visible(entry) && entry.querySelector(".judgment-details[open]"))
          ?? (scrollY > 0 ? rows.find(visible) : undefined);
        const place: PageUpdate = {
          manifest: { snapshot, view, packages, packages_available, package_versions },
          rows: rows.length, key: row?.dataset.key,
          index: row ? rows.indexOf(row) : 0,
          reviewers: Boolean(row?.querySelector(".judgment-details[open]")),
          top: !preservePlace ? undefined : row?.getBoundingClientRect().top ?? main.querySelector("h1")?.getBoundingClientRect().top ?? 0,
        };
        redraw({ jvcPageUpdate: place });
      } catch (error) {
        if (!signal.aborted) line.textContent = `${OLD} ${describe(error)}`;
      } finally {
        moved.abort();
        updating = false;
      }
    };
    const update = button("Update this page", updatePage);
    const hadFocus = notice!.contains(document.activeElement);
    notice!.replaceChildren(line, update);
    if (hadFocus) update.focus({ preventScroll: true });
  };
  serverReadEvents.addEventListener("missed", async (event) => {
    const { snapshot, started, expired } = (event as CustomEvent<MissedRead>).detail;
    if (old || started < opened) return;
    if (expired) return showOld();
    const signal = noticeSignal();
    try {
      probe ??= getManifest({ signal }).finally(() => { probe = undefined; });
      const latest = await probe;
      if (!old && !signal.aborted && latest.snapshot !== snapshot) showOld();
    } catch {
      // Keep the message at the failed part when its snapshot is still current or unknown.
    }
  }, { signal: context.signal });
}
const isStarting = (error: unknown) =>
  error instanceof RequestError && error.code === "starting";
const startAt = (error: unknown) => retryAtOf(error) ?? Date.now() + 5000;
