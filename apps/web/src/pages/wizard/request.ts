/**
 * Links that ask the editor for one word, meaning, or parent definition.
 * Such a link never replaces a saved draft by itself. The author chooses, and
 * one transaction saves the earlier draft and opens the requested one.
 */
import { button, describe, el, link, p } from "../../lib/dom.ts";
import {
  navigate,
  replaceQuery,
  type RenderContext,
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
import { DraftConflictError, draftPath, loadDraft } from "./common.ts";

export interface DraftRequest {
  /** The heading when no draft can be shown. */
  heading: string;
  /** Names the requested draft inside the question. */
  name: string;
  /** The label of the choice that starts it. */
  action: string;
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
    name: translation
      ? `a translation of ‘${spelling}’`
      : `a definition for ‘${spelling || meaning}’ (${language})`,
    action: translation ? "Start this translation" : "Start this definition",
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
    name: "a revision of this definition",
    action: "Start this revision",
    matches: (draft) => draft.parents[0] === parent,
    prepare: async () => {
      const record = await loadDefinition(parent);
      if (!record.body)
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
/** Renders the same address again, so every fact is read again. */
const reopen = () =>
  navigate(location.pathname + location.search, { replace: true });
/**
 * Explains why the requested draft did not open. Nothing was written. The
 * returned `retry` button replaces the failed one, beside `keep` when it still applies.
 */
function showFailure(
  app: App,
  context: RenderContext,
  view: { status: HTMLElement; actions: HTMLElement },
  error: unknown,
  retry: (event: MouseEvent) => unknown = reopen,
  keep: HTMLElement[] = [],
): HTMLButtonElement {
  const conflict = error instanceof DraftConflictError;
  view.status.replaceChildren(
    el("p", {
      class: "notice",
      style: "margin-top:14px",
      text: conflict
        ? "The draft changed in another tab. Check it before starting."
        : `The new draft could not be opened. ${describe(error)}`,
    }),
  );
  const next = conflict
    ? button("Check the draft", async () => {
        const current = await loadDraft(app, { signal: context.signal });
        if (!context.live()) return;
        // Back returns to this request. Without a current draft it can open now.
        if (current) navigate(draftPath(current));
        else reopen();
      })
    : button("Try again", retry);
  view.actions.replaceChildren(...(conflict ? [] : keep), next);
  return next;
}
/** The page for a request that failed without a draft to choose. */
export function requestFailed(
  app: App,
  context: RenderContext,
  request: DraftRequest,
  error: unknown,
) {
  if (!context.live()) return;
  const status = el("div", { role: "status", "aria-live": "polite" });
  const actions = el("div", { class: "actions", style: "margin-top:14px" });
  context.main.append(
    el("h1", { class: "page", text: request.heading }),
    status,
    actions,
  );
  showFailure(app, context, { status, actions }, error);
}
/**
 * Returns the draft that this request shows, with the request removed from
 * the address so that a reload cannot repeat it. Returns null when the page
 * shows a choice or a failure instead.
 */
export async function openRequest(
  app: App,
  context: RenderContext,
  request: DraftRequest,
  current: Draft | null,
): Promise<Draft | null> {
  const { main } = context;
  const address = location.href;
  /** Saves the draft that the page showed and opens the requested one. */
  const start = async () =>
    app.store.switchDraft(
      current?.revision ?? null,
      await request.prepare(),
      context.signal,
    );
  if (!current || request.matches(current)) {
    let draft: Draft;
    try {
      draft = current ?? (await start());
    } catch (error) {
      requestFailed(app, context, request, error);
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
  const spelling = typedWord(current.spelling);
  const status = el("div", { role: "status", "aria-live": "polite" });
  const actions = el("div", { class: "actions", style: "margin-top:14px" });
  const keep = link("Continue the saved draft", draftPath(current), {
    class: "btn btn-primary",
  });
  const attempt = async (event: MouseEvent) => {
    (event.currentTarget as HTMLButtonElement).disabled = true;
    try {
      await start();
    } catch (error) {
      if (!context.live()) return;
      const view = { status, actions };
      const next = showFailure(app, context, view, error, attempt, [keep]);
      // The failed button is gone. Focus that the reader moved elsewhere stays there.
      if (document.activeElement === document.body) next.focus();
      return;
    }
    if (context.live()) navigate(location.pathname, { replace: true });
  };
  actions.append(keep, button(request.action, attempt));
  main.append(
    el("h1", { class: "page", text: "A draft is already saved" }),
    p(
      `This browser has a draft for ${spelling ? `‘${spelling}’ (${current.language})` : "a new word"}. You can return to it after you start ${request.name}.`,
      "small",
    ),
    status,
    actions,
  );
  return null;
}
