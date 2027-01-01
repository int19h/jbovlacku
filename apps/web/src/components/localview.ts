import { allowRedraw } from "./readretry.ts";
/**
 * Scores under the selected view mode. The site mode uses the server's word
 * response. The personal mode ranks the word locally from the server's public
 * ranking inputs and reports why a score is unavailable when ranking has no
 * result.
 */
import { el, p, text, button, link } from "../lib/dom.ts";
import type { App } from "../app/context.ts";
import { navigate, type RenderContext } from "../app/router.ts";
import { forgetWord } from "../data/api.ts";
import { RankerError } from "../data/ranker.ts";
import type { Calculation, ScoreRecord, WordResponse } from "../model/types.ts";

export const RANKING_OMITTED = "Ranking was not calculated.";
export const PERSONAL_NOT_READY_REASON = "Personal scores are not ready yet.";
export const PERSONAL_RANKING_UNAVAILABLE_REASON =
  "Ranking is unavailable for this word. No score is assumed.";
const PINNED_SNAPSHOT_SUFFIX =
  " This row uses the snapshot of its search. Search again to read the current one.";

/** True when a score-bearing word request asks the home server for ranking inputs. */
export function wantsRankingInputs(app: App): boolean {
  return app.session.preferences.viewMode === "personal";
}

export interface ViewScores {
  personal: boolean;
  /** Why this view has no scores. */
  reason: string | null;
  retry?: () => void;
  snapshot: string;
  view: string;
  calculation: Calculation | null;
  scores: ScoreRecord[];
  layers: string[][];
  unavailable_scores: string[];
}

/** Scores for a word under one chosen view decision. Never substitutes site scores in the personal view. */
export async function viewScores(
  app: App,
  wordId: string,
  word: WordResponse,
  options: { personal: boolean; signal?: AbortSignal; pinned?: boolean },
): Promise<ViewScores> {
  if (!options.personal)
    return {
      personal: false,
      reason: word.ranking_failure ? RANKING_OMITTED : null,
      snapshot: word.snapshot,
      view: word.view,
      calculation: word.calculation,
      scores: word.scores,
      layers: word.layers,
      unavailable_scores: word.unavailable_scores,
    };
  try {
    const ranking = await app.ranker.rank(wordId, word, options.signal);
    return {
      personal: true,
      reason:
        ranking.calculation === null
          ? PERSONAL_RANKING_UNAVAILABLE_REASON
          : null,
      snapshot: ranking.snapshot,
      view: ranking.view,
      calculation: ranking.calculation,
      scores: ranking.scores,
      layers: ranking.layers,
      unavailable_scores: ranking.unavailable_scores,
    };
  } catch (error) {
    let reason = error instanceof Error ? error.message : String(error);
    if (
      options.pinned &&
      error instanceof RankerError &&
      (error.code === "F1" || error.code === "F3")
    )
      reason += PINNED_SNAPSHOT_SUFFIX;
    return {
      personal: true,
      reason,
      retry: error instanceof RankerError ? error.retry : undefined,
      snapshot: word.snapshot,
      view: word.view,
      calculation: null,
      scores: [],
      layers: [],
      unavailable_scores: [],
    };
  }
}

export interface PersonalScoresNote {
  /** Starts the 1-second timer for the not-ready note. */
  scheduleNotReady(): void;
  /** Cancels the timer and shows the unavailable note immediately. */
  showUnavailable(reason: string, retry?: () => void): void;
  /**
   * Cancels the timer when scores arrive. Removes the note, or keeps it with
   * completion text until focus leaves when focus is inside it.
   */
  settle(scoresShown: boolean): void;
}

/**
 * The note for personal scores that are not ready after 1 second or that are
 * unavailable, on a page of one word.
 */
export function personalScoresNote(
  app: App,
  context: RenderContext,
  options: {
    insert: (note: HTMLElement) => void;
    order?: string;
    onRetry: () => void;
  },
): PersonalScoresNote {
  const note = p("", "small");
  const noteText = document.createTextNode("");
  note.append(noteText);
  let tryGap: Text | null = null;
  let tryAgain: HTMLButtonElement | null = null;
  let siteGap: Text | null = null;
  let useSite: HTMLButtonElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  context.signal.addEventListener("abort", clearTimer, { once: true });
  const ensureUseSite = (): Text => {
    if (siteGap) return siteGap;
    siteGap = document.createTextNode(" ");
    useSite = button(
      "Use the site view",
      async () => {
        try {
          await app.session.setPreferences({ viewMode: "site" });
        } catch {
          return;
        }
        if (!note.isConnected || !context.live()) return;
        navigate(location.pathname + location.search, { replace: true });
      },
      { class: "btn" },
    );
    note.append(siteGap, useSite);
    return siteGap;
  };
  return {
    scheduleNotReady() {
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        if (finished || !context.live() || context.viewRefused?.()) return;
        noteText.data = options.order
          ? `${PERSONAL_NOT_READY_REASON} ${options.order}`
          : PERSONAL_NOT_READY_REASON;
        ensureUseSite();
        if (!note.isConnected) options.insert(note);
      }, 1000);
    },
    showUnavailable(reason, retry) {
      finished = true;
      clearTimer();
      if (context.viewRefused?.()) note.remove();
      if (!context.live() || context.viewRefused?.()) return;
      const orderPart = options.order ? ` ${options.order}` : "";
      noteText.data = retry
        ? `${reason}${orderPart}`
        : `Personal scores are unavailable: ${reason}${orderPart} No numeric score is assumed.`;
      const gap = ensureUseSite();
      if (!tryAgain) {
        tryGap = document.createTextNode(" ");
        tryAgain = button(
          retry ? "Retry" : "Try again",
          () => {
            if (!note.isConnected || !context.live()) return;
            retry?.();
            options.onRetry();
          },
          { class: "btn btn-quiet" },
        );
        note.insertBefore(tryGap, gap);
        note.insertBefore(tryAgain, gap);
      }
      if (!note.isConnected) options.insert(note);
    },
    settle(scoresShown) {
      finished = true;
      clearTimer();
      if (!note.isConnected) return;
      if (
        document.activeElement !== null &&
        note.contains(document.activeElement)
      ) {
        tryGap?.remove();
        tryAgain?.remove();
        noteText.data = scoresShown
          ? "Personal scores are shown."
          : "The personal ranking finished.";
        const onFocusOut = (event: FocusEvent) => {
          if (
            event.relatedTarget instanceof Node &&
            note.contains(event.relatedTarget)
          )
            return;
          note.removeEventListener("focusout", onFocusOut);
          note.remove();
        };
        note.addEventListener("focusout", onFocusOut);
      } else note.remove();
    },
  };
}

/** A short line that states where the shown scores come from. */
export function provenanceLine(
  view: ViewScores,
  includeAvailability = true,
): HTMLElement {
  const line = el("p", { class: "meta", style: "margin-top:8px" });
  line.append(
    text(
      `Snapshot ${view.snapshot.slice(7, 19)}… · view ${view.view.slice(5, 17)}…`,
    ),
  );
  if (view.personal && !view.reason)
    line.append(
      text(
        ` · personal view calculated in this browser · overlay ${view.calculation?.overlay.slice(7, 19) ?? "unknown"}…`,
      ),
    );
  if (includeAvailability && view.personal && view.reason)
    line.append(text(" · personal scores unavailable", "meta"));
  if (includeAvailability && !view.personal && view.calculation === null)
    line.append(
      text(
        " · ranking unavailable for this word. No score is assumed.",
        "meta",
      ),
    );
  return line;
}
export const trustLink = () => link("Trust page", "/trust");
export const noScoresNote = () => p("No numeric score is assumed.", "meta");

/** Search rows and rafsi pairs keep their pinned inputs on retry. */
export function offerRankingRetry(parent: HTMLElement, view: ViewScores, run: () => void) {
  const { reason, retry } = view;
  if (!retry || !reason) return;
  const note = p(reason, "small");
  note.append(" ", button("Retry", () => {
    retry();
    note.remove();
    run();
  }));
  parent.append(note);
}

export const inactivePair = "This pair is inactive because all claims or all definitions are retired.";

export const retryWordScores = (context: RenderContext, wordKey: () => string | undefined) => async () => {
  if (!(await allowRedraw(context))) return;
  const key = wordKey();
  if (key) forgetWord(key);
  navigate(location.href, { replace: true });
};
