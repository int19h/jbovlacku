import { kindLabel } from "../../model/types.ts";
import {
  clearWordEvidence,
  selectWordKind,
} from "../../model/typed-headword.ts";
/** Shared wizard pieces: draft persistence, the step bar, and the action bar. */
import {
  el,
  link,
  text,
  button,
  p,
  describe,
  download,
  fieldId,
} from "../../lib/dom.ts";
import { onePress } from "../../lib/double-press.ts";
import {
  navigate,
  replaceQuery,
  routes,
  type RenderContext,
  type Route,
} from "../../app/router.ts";
import type { App } from "../../app/context.ts";
import {
  ADD_PART,
  applyPlaceNumbers,
  formationFieldsFor,
  newDraft,
  newPlace,
  normalizeDraft,
  type Draft,
} from "../../model/draft.ts";
import {
  keepTyped,
  numberAdvice,
  readNumber,
  type NumberKey,
  type TypedFields,
} from "../../model/typed-fields.ts";
import { lexicalKinds, type LexicalKind } from "../../model/types.ts";
import {
  DraftConflictError,
  SavedDraftUnavailableError,
  isUntouched,
  type ExpectedDraft,
} from "../../data/store.ts";
import { assistanceSaveKey, retainAssistance } from "../../model/assistance.ts";
export { DraftConflictError };

export const DRAFT_KEY = "current";
export const steps = [
  { number: 1, label: "Meaning", path: "/new/meaning" },
  { number: 2, label: "Type", path: "/new/type" },
  { number: 3, label: "Form", path: "/new/form" },
  { number: 4, label: "Places", path: "/new/places" },
  { number: 5, label: "Publish", path: "/new/publish" },
] as const;
/** The step 3 page for the draft's type: a builder for lujvo and gismu, else manual entry. */
export function formPath(draft: Draft): string {
  if (draft.kind === "lujvo") return "/new/lujvo";
  if (draft.kind === "gismu") return "/new/gismu";
  return "/new/form";
}
/** The page that shows the control with this label, and focuses it. */
export function rowPath(row: string): string {
  const page =
    row === ADD_PART || row.startsWith("Other ")
      ? "lujvo"
      : row.startsWith("Weight ")
        ? "gismu"
        : "editor";
  return `/new/${page}?row=${encodeURIComponent(row)}`;
}
/** Opens the section of a row and focuses its control. False if the page has no such control. */
export function focusRow(
  main: HTMLElement,
  row: string,
  focus: (control: HTMLElement) => unknown = (control) => control.focus(),
): boolean {
  const control = [
    ...main.querySelectorAll<HTMLInputElement>("input, textarea"),
  ].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.labels?.[0]?.textContent) ===
      row,
  );
  if (!control) return false;
  for (
    let details = control.closest("details");
    details;
    details = details.parentElement!.closest("details")
  )
    details.open = true;
  focus(control);
  return true;
}
/** Focuses the row that the address of the page names. */
export async function focusNamedRow(route: Route, context: RenderContext) {
  const row = route.params.get("row");
  if (!row) return;
  // The open sections add their content after this task.
  await new Promise((resolve) => setTimeout(resolve));
  if (!context.live()) return;
  focusRow(context.main, row, context.focus);
  // A reload does not move the author again.
  const params = new URLSearchParams(location.search);
  params.delete("row");
  replaceQuery(params);
}
/**
 * Makes a labeled control a number field. A text that is not a valid number
 * stays in the draft as the author typed it, and the field and Review say so.
 * A field that `waits` also keeps a valid text, until the author leaves it,
 * and says itself what is wrong. Returns the check of the text, for a caller
 * that turns the field on or off. A field that is off needs no number.
 */
export function numberField(
  { input, wrapper }: { input: HTMLInputElement; wrapper: HTMLElement },
  owner: TypedFields,
  key: NumberKey,
  /** Takes the value. Undefined for a text that is not one. */
  edited: (value: number | null | undefined) => unknown,
  waits?: () => string | null,
): () => void {
  const label =
    input.getAttribute("aria-label") ??
    wrapper.querySelector("label")!.textContent;
  // A field of the type "number" would hide a text that it cannot read.
  input.inputMode = "numeric";
  input.size = 6;
  const kept = owner.typed?.[key];
  if (kept) {
    kept.label = label;
    input.value = kept.text;
  }
  const note = p("", "notice small");
  note.id = fieldId("advice");
  note.setAttribute("aria-live", "polite");
  wrapper.append(note);
  const check = () => {
    const advice = input.disabled
      ? null
      : waits
        ? waits()
        : numberAdvice(key, { text: input.value, label });
    note.textContent = advice;
    note.hidden = !advice;
    input.setAttribute("aria-invalid", String(!!advice));
    input.setAttribute("aria-describedby", advice ? note.id : "");
  };
  input.addEventListener("input", () => {
    const text = input.value;
    const value = readNumber(key, text);
    const keeps = value === undefined || waits;
    keepTyped(owner, key, keeps ? { text, label } : undefined);
    edited(value);
    check();
  });
  check();
  return check;
}
export function stepPath(step: number): string {
  return steps.find((s) => s.number === step)?.path ?? "/new/meaning";
}
/** The page that continues a saved draft at its own step. */
export function draftPath(draft: Draft): string {
  return draft.step === 3 ? formPath(draft) : stepPath(draft.step);
}
/**
 * A draft that an older build of this client saved. It is kept as it is
 * until the author exports, converts, or discards it.
 */
export interface LegacyDraft {
  stored: Record<string, unknown>;
}
let legacyDraft: LegacyDraft | null = null;
/** The old draft found by the last load, when the wizard has none to show. */
export function pendingLegacyDraft(): LegacyDraft | null {
  return legacyDraft;
}
/** Converts an old prototype draft into the current shape. Nothing is dropped from the export. */
export function convertLegacyDraft(stored: Record<string, unknown>): Draft {
  const str = (key: string) =>
    typeof stored[key] === "string" ? (stored[key] as string) : "";
  const kind = str("kind");
  const places = str("places")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const draft = newDraft({
    spelling: str("word"),
    language: str("language") || "en",
    meaning: str("text"),
    text: str("text"),
    structured: stored.structured === true,
    notes: str("notes"),
    kind: (lexicalKinds as readonly string[]).includes(kind)
      ? (kind as LexicalKind)
      : null,
    glosses: str("gloss").trim()
      ? [
          {
            language: str("language") || "en",
            text: str("gloss").trim(),
            sense: null,
          },
        ]
      : [],
    places: places.map((description, i) => ({
      ...newPlace(i + 1),
      description,
    })),
    frameMode: places.length ? "fixed" : "none",
    step: 1,
  });
  return draft;
}
/** Storage could not open the requested draft. It never means that no draft exists. */
export class DraftOpenError extends Error {
  constructor(public reason: unknown) {
    super(describe(reason));
  }
}
/** The last saved draft that this page opened, for a second press on its link. */
let resumed: { key: string; revision: string } | null = null;
/**
 * Reads the current draft, after it opens the saved draft that the address
 * names. Null means that storage holds no draft. Every failure throws a
 * DraftOpenError and leaves the address and the stored drafts as they were.
 */
export async function loadDraft(
  app: App,
  options: { signal?: AbortSignal } = {},
): Promise<Draft | null> {
  if (!app.session.storageAvailable) return null;
  legacyDraft = null;
  const url = new URL(location.href);
  const { signal } = options;
  try {
    signal?.throwIfAborted();
    const resume = url.searchParams.get("resume");
    if (resume !== null) {
      const current = await app.store.get<Draft>("drafts", DRAFT_KEY);
      if (resumed?.key !== resume || resumed.revision !== current?.revision) {
        const { revision } = await app.store.switchDraft(
          current?.revision ?? null,
          { resume },
          signal,
        );
        resumed = { key: resume, revision };
      }
      signal?.throwIfAborted();
      if (location.href === url.href) {
        url.searchParams.delete("resume");
        replaceQuery(url.searchParams);
      }
    }
    const savedDrafts = await app.store.savedDrafts();
    const stored = await app.store.get<Draft>("drafts", DRAFT_KEY);
    signal?.throwIfAborted();
    if (stored && stored.version !== 2) {
      // An old draft stays untouched. The meaning page offers export, conversion, or discard.
      legacyDraft = { stored: stored as unknown as Record<string, unknown> };
      return null;
    }
    if (stored && stored.version === 2) {
      stored.savedDrafts = savedDrafts;
      stored.lujvo ??= null;
      stored.gismu ??= null;
      if (!stored.revision) {
        // An older draft gets a revision, so a publication can name it exactly.
        // Another tab can do the same first. Its revision wins.
        // Migrate private logs before IndexedDB clones an older draft.
        const revised = normalizeDraft({
          ...stored,
          revision: crypto.randomUUID(),
        });
        retainAssistance(revised);
        try {
          await app.store.saveDraft(DRAFT_KEY, revised, "unversioned");
        } catch (error) {
          if (!(error instanceof DraftConflictError)) throw error;
          return loadDraft(app, options);
        }
        return revised;
      }
      const normalized = normalizeDraft(stored);
      // The page went away while the author typed the number.
      applyPlaceNumbers(normalized);
      retainAssistance(normalized);
      return normalized;
    }
    return null;
  } catch (error) {
    if (signal?.aborted) return null;
    throw new DraftOpenError(error);
  }
}
let pendingSaver: DraftSaver | null = null;
/** Stops the old editor's saver only after the router commits a page change. */
export function commitDraftNavigation() {
  pendingSaver?.detach();
}
/** A one-line field with an edit that no change event reported yet. */
let editedField: HTMLInputElement | null = null;
window.addEventListener(
  "input",
  ({ target }) => {
    editedField = target instanceof HTMLInputElement ? target : null;
  },
  true,
);
window.addEventListener("change", () => (editedField = null), true);
/**
 * Some fields act only when the author leaves them, because each step of the
 * typing would rebuild or renumber rows. Leaving the page counts as leaving.
 */
function finishField() {
  const field = editedField;
  editedField = null;
  if (pendingSaver && field?.isConnected)
    field.dispatchEvent(new Event("change", { bubbles: true }));
}
// A phone can end a hidden page without another event. The author can also come
// back, so this only saves. Such a field keeps its typed text in the draft.
window.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") void pendingSaver?.flush();
});
/**
 * A page unload cannot be refused by the router. The browser asks before
 * it leaves while the active saver holds edits that storage did not take.
 */
window.addEventListener("beforeunload", (event) => {
  if (pendingSaver?.hasUnsaved) {
    void pendingSaver.flush();
    event.preventDefault();
    event.returnValue = "";
  }
});
/**
 * The router's guard. Before the page changes, the active saver writes the
 * draft. A failed or conflicting save keeps the current page, with its
 * unsaved copy, its export control, and a choice to leave anyway.
 */
export function guardDraftNavigation(
  target: string,
): boolean | Promise<boolean> {
  const saver = pendingSaver;
  // Without a saver the verdict is synchronous, so ordinary navigation stays synchronous.
  if (!saver) return true;
  const path = new URL(target, location.href).pathname;
  const forward = [
    "/new/lujvo",
    "/new/gismu",
    "/new/form",
    "/new/places",
    "/new/publish",
    "/new/editor",
  ].includes(path);
  if (forward && saver.draft.autoDetectedKind !== undefined) {
    const kind =
      path === "/new/lujvo"
        ? "lujvo"
        : path === "/new/gismu"
          ? "gismu"
          : saver.draft.kind;
    if (!saver.autosave(() => confirmKindChange(saver.draft, kind)))
      return false;
  }
  if (saver.leaving === target) return true;
  const settle = async () => {
    if (!(await saver.flush())) return false;
    // Only a page that can go away finishes its field.
    finishField();
    return saver.flush();
  };
  return settle().then(
    (ok) => {
      // The flush settles the latest content. A check here covers an edit
      // that arrived in the same turn, before this page is taken down.
      if (ok && !saver.hasUnsaved) return true;
      saver.blocked(target);
      return false;
    },
    (error: unknown) => {
      // An unexpected failure never removes an editor with unsaved edits.
      saver.unexpected(error);
      saver.blocked(target);
      return false;
    },
  );
}
/** The fields that make two draft copies the same for saving. */
export function contentKey(draft: Draft): string {
  const { revision, updatedAt, ai, untouched, ...rest } = draft;
  void revision;
  void updatedAt;
  void untouched;
  return JSON.stringify([rest, isUntouched(draft), assistanceSaveKey(ai)]);
}
/**
 * Saves the draft and reports the outcome through the save indicator.
 *
 * Every save names the revision it expects in storage, so a stale page never
 * replaces a newer draft and never recreates a published or discarded one.
 * The in-memory revision advances only after storage commits the save.
 */
export class DraftSaver {
  private timer: ReturnType<typeof setTimeout> | undefined;
  readonly indicator = el("span", {
    ...onePress,
    class: "meta",
    role: "status",
    "aria-live": "polite",
    text: "",
  });
  private failed = false;
  private detached = false;
  /** The revision this page last saw in storage. */
  private savedRevision: string;
  /** The content of the last successful save, for the unchanged check. */
  private savedContent: string;
  /** The content that the app itself last left in the draft. */
  private ownContent: string;
  /** What storage held when the last save conflicted, for an explicit choice. */
  private conflict: ExpectedDraft | null = null;
  private saving: Promise<boolean> | null = null;
  constructor(
    private app: App,
    public draft: Draft,
  ) {
    this.savedRevision = draft.revision;
    this.savedContent = this.ownContent = contentKey(draft);
    pendingSaver?.detach();
    pendingSaver = this;
  }
  /** Records an edit by the author, also one that the author takes back. */
  touch() {
    delete this.draft.untouched;
    this.schedule();
    // The page can still draw its rows after this.
    if (this.touched) queueMicrotask(this.touched);
  }
  /** What the page shows again after each edit. */
  touched?: () => void;
  /**
   * Makes and saves a change of the app itself, such as an automatic detection.
   * An untouched draft stays untouched only if nothing else changed it before.
   */
  autosave<T>(change: () => T): T {
    const own = this.ownContent === contentKey(this.draft);
    const result = change();
    if (own) this.ownContent = contentKey(this.draft);
    this.schedule();
    return result;
  }
  /** Schedules a save after changes settle. */
  private schedule() {
    if (this.detached) return;
    this.draft.updatedAt = Date.now();
    // After a conflict the message and its controls stay while edits continue.
    if (!this.conflict) this.indicator.textContent = "Saving…";
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), 300);
  }
  /** The target of a navigation the user chose to make without saving. */
  leaving: string | null = null;
  /** Reports a refused navigation. The page keeps the unsaved copy. */
  blocked(target: string) {
    this.report(target);
  }
  /** Stops pending saves. The page's copy stays available for export. */
  detach() {
    this.detached = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (pendingSaver === this) pendingSaver = null;
  }
  /**
   * Writes until the current content is the stored content. Edits that
   * arrive during a write are written next. Returns true only when the
   * latest content reached storage, and false after a failure or conflict.
   */
  async flush(): Promise<boolean> {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (;;) {
      if (this.saving) {
        await this.saving;
        continue;
      }
      if (this.conflict) {
        // The page copy is stale. Only an explicit choice makes it current.
        this.report();
        return false;
      }
      if (!this.hasUnsaved) {
        // Nothing changed since the last save. Navigation writes nothing.
        if (this.indicator.textContent === "Saving…")
          this.indicator.textContent = "Saved in this browser";
        return true;
      }
      if (!(await this.run(this.write({ revision: this.savedRevision }))))
        return false;
    }
  }
  /** Tracks one write as the active save. */
  private run(write: Promise<boolean>): Promise<boolean> {
    this.saving = write.finally(() => {
      this.saving = null;
    });
    return this.saving;
  }
  /** Reports a failure outside the save itself, such as a guard error. */
  unexpected(error: unknown) {
    this.failed = true;
    this.failure = `Not saved: ${describe(error)}.`;
  }
  private async write(expected: ExpectedDraft): Promise<boolean> {
    let revision: string = crypto.randomUUID();
    // The write commits and compares exactly this copy, nested values too.
    // Later edits stay unsaved until their own write, whatever this one reports.
    const snapshot: Draft = structuredClone({ ...this.draft, revision });
    // Only the app's own content renews the proof that no author changed it.
    if (isUntouched(this.draft) && contentKey(this.draft) === this.ownContent)
      snapshot.untouched = revision;
    else delete snapshot.untouched;
    let content = contentKey(snapshot);
    try {
      if (this.conflict && typeof expected === "object") {
        // The version of the other tab becomes a saved draft in the same transaction.
        const kept = await this.app.store.switchDraft(
          expected.revision,
          snapshot,
          undefined,
          true,
        );
        this.draft.savedDrafts = kept.savedDrafts;
        ({ revision } = kept);
        content = contentKey(kept);
        if (!this.detached)
          document
            .querySelector(".saved-drafts")
            ?.replaceWith(savedDraftLinks(kept.savedDrafts ?? []));
      } else await this.app.store.saveDraft(DRAFT_KEY, snapshot, expected);
      this.draft.revision = revision;
      // An edit during the write already removed the mark.
      if (this.draft.untouched) this.draft.untouched = snapshot.untouched;
      this.savedRevision = revision;
      this.savedContent = content;
      this.conflict = null;
      this.failed = false;
      this.indicator.replaceChildren(
        text(this.hasUnsaved ? "Saving…" : "Saved in this browser"),
      );
      return true;
    } catch (error) {
      this.failed = true;
      if (error instanceof DraftConflictError) {
        this.conflict = error.storedRevision
          ? { revision: error.storedRevision }
          : "absent";
        this.failure = `Not saved: ${error.message}`;
      } else {
        this.failure = `Not saved: ${describe(error)}.`;
      }
      this.report();
      return false;
    }
  }
  /** The last failure message, kept while the edits stay unsaved. */
  private failure = "";
  /** Shows the failure with its recovery controls. */
  private report(blockedTarget?: string) {
    const small = { class: "btn btn-quiet", style: "font-size:14px" };
    const parts: (string | Node)[] = [text(`${this.failure} `)];
    if (blockedTarget) {
      this.leaving = null;
      parts.push(
        text(
          "Your unsaved edits stay on this page. Export this copy, retry, or ",
        ),
        button(
          "leave without saving",
          () => {
            this.leaving = blockedTarget;
            navigate(blockedTarget);
          },
          small,
        ),
        text("."),
      );
    } else if (this.conflict) {
      parts.push(
        text(
          this.conflict === "absent"
            ? "Export this copy, or keep this copy."
            : "Export this copy, or keep both. The other one becomes a saved draft.",
        ),
      );
    } else {
      parts.push(text("Export the draft."));
    }
    if (this.conflict)
      parts.push(
        text(" "),
        button(
          this.conflict === "absent" ? "keep this copy" : "Keep both copies",
          () => void this.keepThisCopy(),
          small,
        ),
      );
    else if (blockedTarget)
      parts.push(
        text(" "),
        button("retry", () => void this.flush(), small),
      );
    this.indicator.replaceChildren(...parts);
  }
  /**
   * Makes this page's copy current after an explicit choice. A stored draft of
   * another tab stays as a saved draft. A new conflict or a failure keeps the choice.
   */
  async keepThisCopy(): Promise<boolean> {
    while (this.saving) await this.saving;
    const expected = this.conflict;
    if (!expected) return this.flush();
    delete this.draft.untouched;
    if (!(await this.run(this.write(expected)))) return false;
    // Edits made while that write ran are written next.
    return this.flush();
  }
  /**
   * Deletes the draft of this page, with its unsaved edits. A running save ends
   * first, and a navigation waits. Newer work that another tab saved stays.
   */
  async discard(): Promise<void> {
    while (this.saving) await this.saving;
    clearTimeout(this.timer);
    let failure: unknown;
    const removed = this.app.store
      .deleteDraft(DRAFT_KEY, { revision: this.savedRevision })
      .then(
        () => {
          this.detach();
          return true;
        },
        (error: unknown) => {
          failure = error;
          return false;
        },
      );
    if (await this.run(removed)) return;
    // The edits stay. Their save shows the state and the choices.
    if (this.hasUnsaved) void this.flush();
    throw failure;
  }
  get hasFailed() {
    return this.failed;
  }
  /**
   * Whether the current content differs from the content that storage
   * holds: before the timer runs, during a write, and after a failure.
   */
  get hasUnsaved() {
    return !this.detached && contentKey(this.draft) !== this.savedContent;
  }
}
export function exportDraft(draft: Draft, legacy?: Record<string, unknown>) {
  download(
    `jbovlacku-draft-${draft.spelling || "new"}-${Date.now()}.json`,
    JSON.stringify(legacy ? { ...draft, legacy } : draft, null, 2),
  );
}
/** The step bar with numbered circles, completion state, and the full editor link. */
export function stepBar(draft: Draft, current: number): HTMLElement {
  const bar = el("div", { class: "step-bar" });
  const inner = el("div", { class: "step-bar-inner" });
  const list = el("ol", { "aria-label": "Steps", class: "steps" });
  for (const step of steps) {
    const done =
      step.number < current ||
      (step.number < draft.step && step.number !== current);
    const anchor = link(null, step.number === 3 ? formPath(draft) : step.path, {
      class: `step${done ? " done" : ""}`,
    });
    if (step.number === current) anchor.setAttribute("aria-current", "step");
    anchor.append(
      el("span", {
        class: "n",
        "aria-hidden": "true",
        text: String(step.number),
      }),
      text(step.label),
    );
    if (done) anchor.append(el("span", { class: "sr", text: ", completed" }));
    list.append(el("li", {}, anchor));
  }
  inner.append(
    list,
    link("Skip to the full editor", "/new/editor", { class: "meta step-skip" }),
  );
  bar.append(inner);
  bar.append(savedDraftLinks(draft.savedDrafts ?? []));
  return bar;
}
/** The independent saved index also supplies links when there is no current draft. */
export function savedDraftLinks(
  entries: NonNullable<Draft["savedDrafts"]>,
): HTMLElement {
  const links = el("div", { class: "saved-drafts", ...onePress });
  for (const [index, saved] of entries.entries())
    links.append(
      link(
        index === entries.length - 1
          ? "Return to the saved draft"
          : `Open saved draft: ${saved.label}`,
        `/new/meaning?resume=${encodeURIComponent(saved.key)}`,
        { class: "touch-link" },
      ),
    );
  return links;
}
export interface ActionBarOptions {
  back?: { label: string; href: string } | null;
  primary: { label: string; action: () => unknown; disabled?: boolean };
  extra?: HTMLElement[];
}
/** The bottom action bar in ordinary flow, so it never hides a field. */
export function actionBar(
  saver: DraftSaver,
  options: ActionBarOptions,
): HTMLElement {
  const bar = el("div", { class: "action-bar" });
  const left = el("div", { class: "actions" });
  if (options.back)
    left.append(
      link(options.back.label, options.back.href, { class: "btn btn-quiet" }),
    );
  left.append(
    saver.indicator,
    button("Export draft", () => exportDraft(saver.draft), {
      class: "btn btn-quiet",
      style: "font-size:14px",
    }),
  );
  const right = el("div", { class: "actions" });
  if (options.extra) right.append(...options.extra);
  const primary = button(options.primary.label, options.primary.action, {
    class: "btn btn-primary",
  });
  primary.disabled = Boolean(options.primary.disabled);
  right.append(primary);
  bar.append(left, right);
  return bar;
}
const PACKAGE_CHANGE_MESSAGE =
  "The saved search packages changed in another tab. This step still uses the packages from when it opened.";
/** Shows one notice with a reopen button when another tab changes saved search packages. */
export function packageChangeNotice(
  app: App,
  context: RenderContext,
  saver: DraftSaver,
): HTMLElement {
  const box = el("div");
  let shown = false;
  let running = false;
  const stop = app.store.onPackagesChanged(() => {
    if (shown || !context.live()) return;
    shown = true;
    stop();
    const reopen = async () => {
      if (running || !context.live()) return;
      running = true;
      (document.activeElement as HTMLElement | null)?.blur();
      if (!(await saver.flush()) || !context.live()) {
        running = false;
        return;
      }
      saver.detach();
      const params = new URLSearchParams(location.search);
      params.delete("resume");
      navigate(`${location.pathname}${params.size ? `?${params}` : ""}`, {
        replace: true,
      });
    };
    box.append(
      p(PACKAGE_CHANGE_MESSAGE, "notice"),
      button("Use the current packages", reopen, { class: "btn btn-quiet" }),
    );
    app.announce(PACKAGE_CHANGE_MESSAGE);
  });
  context.signal.addEventListener("abort", stop, { once: true });
  return box;
}
export function wizardTitle(route: Route): string {
  const step = steps.find((s) => s.path === route.path);
  return step ? `Add a word: ${step.label}` : "Add a word";
}
export { p, navigate, routes };
/**
 * Changes the word type after an explicit choice when formation fields no
 * longer apply. Returns false when the author keeps the current type.
 */
export function confirmKindChange(
  draft: Draft,
  kind: LexicalKind | null,
): boolean {
  const dropping = formationFieldsFor(kind, draft);
  if (dropping.length && draft.kind !== kind) {
    const ok = confirm(
      `Changing the type to ${kindLabel(kind ?? "none")} no longer uses: ${dropping.join(", ")}. Remove those fields? The prose and annotations stay.`,
    );
    if (!ok) return false;
    delete draft.untouched;
  }
  selectWordKind(draft, kind);
  return true;
}
/** Removes structured evidence only after the author confirms the exact loss. */
export function removeFormationEvidence(draft: Draft): boolean {
  if (!draft.compound && !draft.formation) return false;
  if (
    !confirm(
      "Remove the compound and generation evidence from this draft? The spelling, builder inputs, prose, and annotations stay.",
    )
  )
    return false;
  clearWordEvidence(draft);
  return true;
}
