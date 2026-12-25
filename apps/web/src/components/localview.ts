/**
 * Scores under the selected view mode. The site mode uses the server's word
 * response. The personal mode ranks the word locally from the server's public
 * ranking inputs and reports why a score is unavailable when ranking has no
 * result.
 */
import { el, p, text, button, link } from "../lib/dom.ts";
import { plural } from "../lib/format.ts";
import type { App } from "../app/context.ts";
import { navigate, type RenderContext } from "../app/router.ts";
import type { PersonalStatus } from "../data/personal.ts";
import { RankerError } from "../data/ranker.ts";
import { onDisconnect } from "../lib/lifetime.ts";
import type { Calculation, ScoreRecord, WordResponse } from "../model/types.ts";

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
  /** Why the personal ranking has no scores, when it failed or returned no calculation. */
  reason: string | null;
  snapshot: string;
  view: string;
  calculation: Calculation | null;
  scores: ScoreRecord[];
  layers: string[][];
  unavailable_scores: string[];
}

/** Scores for a word under the selected view mode. Never substitutes site scores in the personal view. */
export async function viewScores(
  app: App,
  wordId: string,
  word: WordResponse,
  options?: { signal?: AbortSignal; pinned?: boolean },
): Promise<ViewScores> {
  if (!wantsRankingInputs(app))
    return {
      personal: false,
      reason: null,
      snapshot: word.snapshot,
      view: word.view,
      calculation: word.calculation,
      scores: word.scores,
      layers: word.layers,
      unavailable_scores: word.unavailable_scores,
    };
  try {
    const ranking = await app.ranker.rank(wordId, word, options?.signal);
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
      options?.pinned &&
      error instanceof RankerError &&
      (error.code === "F1" || error.code === "F3")
    )
      reason += PINNED_SNAPSHOT_SUFFIX;
    return {
      personal: true,
      reason,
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
  showUnavailable(reason: string): void;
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
        if (finished || !context.live()) return;
        noteText.data = options.order
          ? `${PERSONAL_NOT_READY_REASON} ${options.order}`
          : PERSONAL_NOT_READY_REASON;
        ensureUseSite();
        if (!note.isConnected) options.insert(note);
      }, 1000);
    },
    showUnavailable(reason) {
      finished = true;
      clearTimer();
      if (!context.live()) return;
      const orderPart = options.order ? ` ${options.order}` : "";
      noteText.data = `Personal scores are unavailable: ${reason}${orderPart} No numeric score is assumed.`;
      const gap = ensureUseSite();
      if (!tryAgain) {
        tryGap = document.createTextNode(" ");
        tryAgain = button(
          "Try again",
          () => {
            if (note.isConnected && context.live()) options.onRetry();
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

export function statusText(
  status: PersonalStatus,
  includeSnapshot = true,
): string {
  switch (status.state) {
    case "idle":
      return "No local calculation yet.";
    case "downloading": {
      const pr = status.progress;
      if (pr.phase === "inventory")
        return "Downloading the snapshot inventory…";
      if (pr.phase === "records")
        return `Downloading records: ${pr.loaded} of ${pr.total} verified…`;
      if (pr.phase === "bodies")
        return `Fetching bodies that became available: ${pr.loaded} of ${pr.total}…`;
      if (pr.phase === "selections")
        return `Downloading import selections: ${pr.loaded} of ${pr.total}…`;
      return "Download complete.";
    }
    case "evaluating":
      return `Calculating the ${status.mode} view from ${plural(status.events, "verified record")}…`;
    case "ready":
      return `${status.mode === "personal" ? "Personal" : "Site"} view calculated in this browser from ${plural(status.events, "verified record")}${includeSnapshot ? ` of snapshot ${status.snapshot.slice(7, 19)}…` : "."}${status.available ? "" : ` The evaluation reports: ${status.reasons.join("; ")}.`}`;
    case "failed":
      return status.message;
  }
}
/**
 * A live status region for the local calculation with Cancel, Try again, and
 * the explicit switch to the site view.
 */
export function calculationPanel(
  app: App,
  options: {
    label: string;
    includeSnapshot?: boolean;
    onRefresh?: () => void;
    /**
     * The snapshot and view of the content beside this panel, when the page
     * has one. A ready calculation for another snapshot or view is reported
     * as unavailable for this content, never as the content's calculation.
     */
    expected?: { snapshot: string; view: string };
    /** The text for a page where no calculation has started yet. */
    idleText?: string;
  } & (
    | { mode: "personal"; context: RenderContext }
    | { mode: "site"; context?: RenderContext }
  ),
): HTMLElement {
  // Amber marks only a failure or scores that are unavailable. Progress and
  // a finished calculation use the quiet surface. Both have the same box, so
  // a change of state does not move the controls.
  const region = el("div", {
    class: "calc-panel sunk",
    role: "region",
    "aria-label": options.label,
    style: "margin-top:12px",
  });
  const line = el("p", {
    class: "small",
    "aria-live": "polite",
    style: "margin:0",
  });
  const actions = el("div", {
    style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:8px",
  });
  const cancel = button("Cancel", () => app.personal.cancel(), {
    class: "btn btn-quiet",
  });
  const retry = button(
    "Recompute from records",
    () => {
      void app.personal
        .ensure({ mode: options.mode, refresh: true })
        .then((status) => {
          // A failed refresh keeps its message. Only a ready calculation re-renders the page.
          if (
            status.state === "ready" &&
            region.isConnected &&
            (!options.context || options.context.live())
          )
            options.onRefresh?.();
        });
    },
    { class: "btn btn-quiet" },
  );
  const useSite = button(
    "Use the site view",
    async () => {
      try {
        await app.session.setPreferences({ viewMode: "site" });
      } catch {
        return;
      }
      if (!region.isConnected || (options.context && !options.context.live()))
        return;
      navigate(location.pathname + location.search, { replace: true });
    },
    { class: "btn" },
  );
  actions.append(cancel, retry);
  if (options.mode === "personal") actions.append(useSite);
  region.append(line, actions);
  const update = (status: PersonalStatus) => {
    // One state for the whole page: a calculation that is ready for another
    // snapshot or view does not score this content, so the panel says so
    // instead of presenting that calculation as this page's.
    const expected = options.expected;
    const differs =
      status.state === "ready" && expected
        ? status.snapshot !== expected.snapshot && status.view !== expected.view
          ? "snapshot and view"
          : status.snapshot !== expected.snapshot
            ? "snapshot"
            : status.view !== expected.view
              ? "view"
              : null
        : null;
    // A previous calculation is named by the mode that produced it.
    line.textContent =
      status.state === "ready" && differs
        ? `${status.mode === "personal" ? "Personal" : "Site"} view calculated in this browser from ${plural(status.events, "verified record")} for another ${differs}. Personal scores are unavailable for this ${differs}.`
        : status.state === "idle" && options.idleText
          ? options.idleText
          : statusText(status, options.includeSnapshot);
    const busy =
      status.state === "downloading" || status.state === "evaluating";
    cancel.hidden = !busy;
    retry.disabled = busy;
    const warning =
      status.state === "failed" ||
      Boolean(differs) ||
      (status.state === "ready" && !status.available);
    region.classList.toggle("notice", warning);
    region.classList.toggle("sunk", !warning);
    region.classList.toggle(
      "error",
      status.state === "failed" && status.kind !== "cancelled",
    );
  };
  onDisconnect(region, app.personal.subscribe(update));
  return region;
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
