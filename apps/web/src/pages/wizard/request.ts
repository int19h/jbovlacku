/**
 * Links that ask the editor for one word, meaning, or parent definition.
 * Such a link never removes the author's work. The author chooses, and one
 * transaction saves the earlier draft and opens the requested one.
 */
import { button, describe, el, link, p } from "../../lib/dom.ts";
import { onePress } from "../../lib/double-press.ts";
import {
  navigate,
  replaceQuery,
  routes,
  type RenderContext,
  type Route,
} from "../../app/router.ts";
import type { App } from "../../app/context.ts";
import { loadDefinition } from "../../data/api.ts";
import {
  draftFromBody,
  newDraft,
  revisionChanges,
  type Draft,
} from "../../model/draft.ts";
import { typedWord } from "../../model/typed-headword.ts";
import {
  SavedDraftUnavailableError,
  UnreadableDraftError,
  isUntouched,
  type SavedDraftIndex,
} from "../../data/store.ts";
import {
  DRAFT_KEY,
  DraftConflictError,
  DraftOpenError,
  draftPath,
  loadDraft,
  savedDraftLinks,
} from "./common.ts";

export interface DraftRequest {
  /** The heading when no draft can be shown. */
  heading: string;
  /** The words after “Keep my draft and” on the choice that starts it. */
  action: string;
  /** The page of the definition that a revision copies. */
  original?: string;
  /** Whether the current draft already is the requested one. */
  matches: (draft: Draft) => boolean;
  /** Builds the complete requested draft before anything is written. */
  prepare: () => Draft | Promise<Draft>;
}
/** The word, translation, or meaning that a link asks for, or null for a plain visit. */
export function wordRequest(
  app: App,
  params: URLSearchParams,
): DraftRequest | null {
  const spelling = typedWord(params.get("word") ?? "");
  const meaning = params.get("meaning") ?? "";
  if (!spelling && !meaning) return null;
  const language =
    params.get("lang") || app.session.preferences.definitionLanguage;
  // A translation is always a separate definition. The link does not know its language.
  const translation = spelling !== "" && params.get("translate") === "1";
  return {
    heading: "Add a word",
    action: translation
      ? `start a translation of ‘${spelling}’`
      : `start a definition for ${spelling ? `‘${spelling}’` : `the meaning ‘${meaning}’`} (${language})`,
    matches: (draft) =>
      !translation &&
      !draft.parents.length &&
      draft.language === language &&
      typedWord(draft.spelling) === spelling &&
      (spelling !== "" || draft.meaning === meaning),
    prepare: () => newDraft({ spelling, meaning, language }),
  };
}
/** A copy of one publication with its exact parent ID. */
export function revisionRequest(parent: string): DraftRequest {
  return {
    heading: "Revise",
    action: "start a revision of the linked definition",
    original: routes.definition(parent),
    matches: (draft) => draft.parents[0] === parent,
    prepare: async () => {
      const record = await loadDefinition(parent);
      if (!record.body || record.envelope.header.action.kind !== "definition.publish")
        throw new Error(
          record.bodyError ??
            "The parent body is unavailable, so it cannot be revised.",
        );
      const origin =
        record.envelope.header.action.origin === "import" ? "import" : "native";
      const draft = draftFromBody(record.body, parent, origin, record.rawBody);
      draft.revisionNotice = revisionChanges(record.body, origin);
      return draft;
    },
  };
}
/** An ordinary visit without a current draft. */
export function emptyRequest(app: App, step: Draft["step"] = 1): DraftRequest {
  return {
    heading: "Add a word",
    action: "start a new definition",
    matches: () => true,
    prepare: () =>
      newDraft({ step, language: app.session.preferences.definitionLanguage }),
  };
}
/** Renders the same address again, so every fact is read again. */
const reopen = () =>
  navigate(location.pathname + location.search, { replace: true });
const currentLink = (current?: Draft | null) =>
  current
    ? [
        link("Open the current draft", draftPath(current), {
          class: "btn btn-primary",
        }),
      ]
    : [];
/** The status line and the buttons of a page that opens a draft. */
interface View {
  app: App;
  context: RenderContext;
  status: HTMLElement;
  actions: HTMLElement;
}
const createView = (app: App, context: RenderContext): View => ({
  app,
  context,
  status: el("div", { role: "status", "aria-live": "polite" }),
  actions: el("div", { class: "actions draft-choices", ...onePress }),
});
/**
 * Explains why the saved or the new draft did not open. Nothing was written. The
 * returned button tries again, beside `keep` when those choices still apply.
 */
function showFailure(
  view: View,
  error: unknown,
  which: "saved" | "new",
  retry: () => unknown,
  keep: HTMLElement[],
): HTMLButtonElement {
  const { app, context } = view;
  const conflict = error instanceof DraftConflictError;
  view.status.replaceChildren(
    p(
      conflict
        ? `The draft changed in another tab. Check it before ${which === "saved" ? "continuing" : "starting"}.`
        : `The ${which} draft could not be opened. ${describe(error)}`,
      "notice",
    ),
  );
  const check = async () => {
    const current = await loadDraft(app, { signal: context.signal });
    if (!context.live()) return;
    // Back returns to this request. Without a current draft it can open now.
    if (current) navigate(draftPath(current));
    else reopen();
  };
  const next = conflict
    ? button("Check the draft", () => attempt(view, check, "saved"))
    : button("Try again", retry);
  view.actions.replaceChildren(...(conflict ? [] : keep), next);
  return next;
}
/** Opens a draft after a press. A failure replaces the pressed button. */
async function attempt(
  view: View,
  open: () => Promise<unknown>,
  which: "saved" | "new",
  keep: HTMLButtonElement[] = [],
) {
  const buttons = [...view.actions.querySelectorAll("button")];
  for (const button of buttons) button.disabled = true;
  try {
    await open();
  } catch (error) {
    if (!view.context.live()) return;
    for (const button of keep) button.disabled = false;
    const retry = () => attempt(view, open, which, keep);
    const next = showFailure(view, error, which, retry, keep);
    // The pressed button is gone. Focus that the reader moved elsewhere stays there.
    if (document.activeElement === document.body) next.focus();
  }
}
/**
 * Runs an authoring page. If its draft did not open, the page says so and
 * shows the drafts that storage holds now.
 */
export async function runDraftPage(
  page: (
    route: Route,
    context: RenderContext,
    app: App,
  ) => Promise<void> | void,
  route: Route,
  context: RenderContext,
  app: App,
) {
  try {
    await page(route, context, app);
  } catch (error) {
    if (!(error instanceof DraftOpenError)) throw error;
    let { reason } = error;
    let saved: SavedDraftIndex["entries"] = [];
    let current: Draft | undefined;
    try {
      saved = await app.store.savedDrafts();
      current = await app.store.get<Draft>("drafts", DRAFT_KEY);
    } catch (failure) {
      // A list that cannot be read never means that a draft is gone.
      reason = failure;
    }
    if (!context.live()) return;
    const view = createView(app, context);
    context.main.replaceChildren(
      el("h1", { class: "page", text: "Saved drafts" }),
      view.status,
      view.actions,
      savedDraftLinks(saved),
    );
    if (reason instanceof UnreadableDraftError) {
      view.status.append(p(reason.message, "notice"));
      if (route.params.has("resume"))
        view.actions.append(...currentLink(current));
    } else if (
      reason instanceof DraftConflictError ||
      reason instanceof SavedDraftUnavailableError
    ) {
      view.status.append(
        p(
          saved.some((entry) => entry.key === route.params.get("resume"))
            ? "The current draft changed before the saved draft opened. Choose the draft to open."
            : "That saved draft is no longer available at this link.",
          "notice",
        ),
      );
      view.actions.append(...currentLink(current));
    } else showFailure(view, reason, "saved", reopen, currentLink(current));
  }
}
/**
 * Returns the draft that this request shows, with the request removed from
 * the address so that a reload cannot repeat it. Returns null when the page
 * shows a choice or a failure instead. A draft that its author never changed
 * gives way without a choice. `saved` rows also ask first.
 */
export async function openRequest(
  app: App,
  context: RenderContext,
  request: DraftRequest,
  current: Draft | null,
  saved: SavedDraftIndex["entries"] = [],
): Promise<Draft | null> {
  const { main } = context;
  const address = location.href;
  const view = createView(app, context);
  /** Opens the requested draft in place of the draft that the page showed. */
  const start = async () => {
    const next = await request.prepare();
    next.untouched = next.revision;
    return app.store.switchDraft(
      current?.revision ?? null,
      next,
      context.signal,
    );
  };
  const matching = current && request.matches(current) ? current : null;
  if (matching || (current ? isUntouched(current) : !saved.length)) {
    let draft: Draft;
    try {
      draft = matching ?? (await start());
    } catch (error) {
      if (!context.live()) return null;
      main.append(
        el("h1", { class: "page", text: request.heading }),
        view.status,
        view.actions,
      );
      showFailure(view, error, "new", reopen, currentLink(current));
      return null;
    }
    if (!context.live()) return null;
    if (location.href === address) {
      const params = new URLSearchParams(location.search);
      for (const key of ["word", "meaning", "lang", "translate", "revise"])
        params.delete(key);
      replaceQuery(params);
    }
    return draft;
  }
  const begin = button(
    current ? `Keep my draft and ${request.action}` : "Start a new definition",
    () =>
      attempt(
        view,
        async () => {
          await start();
          if (context.live()) {
            const focus = new URL(address).searchParams.get("focus_place");
            navigate(location.pathname + (focus ? "?focus_place=" + encodeURIComponent(focus) : ""), { replace: true });
          }
        },
        "new",
        keep,
      ),
  );
  const keep: HTMLButtonElement[] = [];
  if (current) {
    const spelling = typedWord(current.spelling);
    /** The label names the draft of this page, so only that revision opens. */
    const proceed = async () => {
      const stored = await app.store.get<Draft>("drafts", DRAFT_KEY);
      if (stored?.revision !== current.revision)
        throw new DraftConflictError(
          stored ? "changed" : "removed",
          stored?.revision ?? null,
        );
      if (context.live()) navigate(draftPath(current));
    };
    keep.push(
      button(
        `Continue my draft for ${spelling ? `‘${spelling}’` : "a new word"} (${current.language})`,
        () => attempt(view, proceed, "saved", [begin]),
        { class: "btn btn-primary" },
      ),
    );
  }
  view.actions.append(...keep, begin);
  main.append(
    el("h1", {
      class: "page",
      text: current ? "A draft is already saved" : "Saved drafts",
    }),
    current
      ? p("Both choices keep your saved draft in this browser.", "small")
      : savedDraftLinks(saved),
  );
  if (request.original)
    main.append(
      link("View the original definition", request.original, {
        class: "touch-link",
      }),
    );
  main.append(view.status, view.actions);
  return null;
}
