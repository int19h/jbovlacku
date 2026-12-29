import { navigate, rememberState, type RenderContext } from "../app/router.ts";
import { getManifest, RequestError, retryAtOf } from "../data/api.ts";
import { button, describe, el, p } from "../lib/dom.ts";
import { confirmSheet } from "./confirm-sheet.ts";

const stateKey = "jvcReadRetry";
const currentTarget = () => location.pathname + location.search + location.hash;

/** Consume the retry marker once, so success and later visits start fresh. */
export function takeReadRetryAttempt(): number {
  const state = history.state;
  if (!state || typeof state !== "object" || !(stateKey in state)) return 0;
  const retry = state[stateKey];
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
      navigate(target, {
        replace: true,
        state: {
          ...history.state,
          [stateKey]: {
            target,
            attempt: Math.min(attempt, Number.MAX_SAFE_INTEGER),
          },
        },
      });
  });
}

const GAP = "Some parts may be missing.";

/**
 * The one notice of a page that lacks a part because the server starts, and the
 * one way to read that page again. A starting server has no manifest, so one
 * poll asks for it. Then the page reads itself again, one time and only if that
 * takes nothing from the reader. The notice always offers the press.
 */
export function watchReads(
  context: RenderContext,
  signing: () => boolean,
): RenderContext["missed"] {
  const { main } = context;
  const opening = new AbortController();
  const signal = AbortSignal.any([context.signal, opening.signal]);
  context.clearMissed = () => opening.abort();
  let notice: HTMLElement | undefined;
  let used = false;
  context.allowRedraw = async () => {
    if (signing() || document.querySelector("dialog[open]")) return false;
    if (!context.hasUnsavedText?.()) return true;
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
    const line = el("p", { "aria-live": "polite" });
    notice = el(
      "section",
      { class: "page-status", "aria-label": "Page status" },
      line,
      retryReading(context),
      button("Close notice", context.clearMissed!),
    );
    main.after(notice);
    const keepVisible = () => {
      const active = document.activeElement;
      if (signal.aborted || !active || active === document.body || notice!.contains(active) ||
          active.matches("h1") || getComputedStyle(notice!).position !== "fixed") return;
      const { top, bottom } = active.getBoundingClientRect();
      const overlap = bottom - notice!.getBoundingClientRect().top;
      if (overlap > 0 && top > 0) scrollBy(0, Math.min(top, overlap));
    };
    let height = 0;
    const size = new ResizeObserver(() => {
      const nextHeight = notice!.offsetHeight;
      root.style.setProperty("--page-status", `${nextHeight}px`);
      if (nextHeight > height) keepVisible();
      height = nextHeight;
    });
    main.addEventListener("focusin", () => requestAnimationFrame(keepVisible), { signal });
    size.observe(notice);
    signal.addEventListener("abort", () => {
      size.disconnect();
      notice!.remove();
      root.style.removeProperty("--page-status");
    });
    // A screen reader reads a change of a region that it already knows.
    setTimeout(() => {
      if (!signal.aborted) line.textContent = `The server is starting. ${GAP}`;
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
      !used &&
      !signing() &&
      !context.again &&
      // The reader can copy a selected text.
      getSelection()?.isCollapsed !== false &&
      !document.querySelector("dialog[open]") &&
      // A meaning search can have a price.
      !main.querySelector("#meaning-heading") &&
      !notice?.contains(active) &&
      (!main.contains(active) || active!.matches("h1"))
    );
  };
  const poll = async (at: number, line: HTMLElement) => {
    for (;;) {
      const wait = Math.max(1000, at - Date.now());
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (signal.aborted || !context.live()) return;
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
      if (signal.aborted || !context.live()) return;
      if (!reason && free())
        navigate(currentTarget(), { replace: true, again: true });
      else line.textContent = `The server was starting when this page opened. ${GAP}${reason}`;
      return;
    }
  };
  return (error) => {
    if (notice || signal.aborted || !context.live() || !isStarting(error)) return;
    void poll(startAt(error), show());
  };
}
const isStarting = (error: unknown) =>
  error instanceof RequestError && error.code === "starting";
const startAt = (error: unknown) => retryAtOf(error) ?? Date.now() + 5000;
