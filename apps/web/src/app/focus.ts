/**
 * The reader's own focus choices while a page renders. The page renderer
 * moves the focus to the new heading when the page finishes, unless the
 * reader chose another element during the load or the page explicitly gave
 * a control the focus. These actions count as the reader's choice:
 *
 * - an element that the reader edits: input, or a key or pointer action on
 *   an editable element, such as typing, caret movement, or selection in a
 *   field that already has the focus;
 * - an editable element inside the changing page content that receives the
 *   focus, also without key or pointer events, as a screen reader can move
 *   it. A page that moves the focus to a field itself uses the explicit
 *   focus helper, so a bare focus move to a field is the reader's;
 * - an element outside the changing page content that receives the focus,
 *   also without key or pointer events, as a screen reader can move it;
 * - an element inside the page content that receives the focus in the same
 *   task as a reader key, pointer, or mouse event, such as Tab, a click, or
 *   a touch tap.
 *
 * A focus move to the element that had the focus when the render started is
 * not a new choice. A key that only scrolls changes no focus, so the heading
 * still receives it. A focus inside an open dialog is not a reader choice
 * here; the renderer keeps it with its own dialog guard. A page's own focus
 * on a non-editable element inside the content is not a reader choice
 * either. A page must use the explicit focus helper to keep its own control
 * focused when it finishes.
 */
const NON_TEXT_INPUTS = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "reset",
  "submit",
]);
/** True for an element that the reader can type into or select in. */
export function isEditable(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return true;
  return (
    target instanceof HTMLInputElement && !NON_TEXT_INPUTS.has(target.type)
  );
}
export interface ReaderFocus {
  /** Ends the observation. The abort signal also ends it. */
  stop(): void;
  /** True when the active element was chosen by the reader or the page. */
  keeps(): boolean;
  /** Focuses a page control unless the reader chose another element or opened a dialog. */
  focus(target: HTMLElement, options?: FocusOptions): boolean;
}
/**
 * Starts to observe the reader's focus choices for one render of `main`.
 * Call it when the render starts, before the old content is removed.
 */
export function watchReaderFocus(
  main: HTMLElement,
  signal: AbortSignal,
): ReaderFocus {
  const start = document.activeElement;
  const chosen = new Set<Element>();
  const intended = new Set<Element>();
  const activeChosen = (elements: Set<Element>) => {
    const active = document.activeElement;
    return (
      active instanceof HTMLElement &&
      active !== document.body &&
      active.isConnected &&
      elements.has(active)
    );
  };
  // True from a reader key, pointer, or mouse event until the end of its
  // task. A focus move by Tab, by a click, or by the mousedown of a touch tap
  // happens in that same task.
  let readerEvent = false;
  let clearReaderEvent: ReturnType<typeof setTimeout> | undefined;
  const onReader = (event: Event) => {
    if (event.type !== "input") {
      readerEvent = true;
      clearTimeout(clearReaderEvent);
      clearReaderEvent = setTimeout(() => (readerEvent = false), 0);
    }
    if (
      (event.type === "input" || isEditable(event.target)) &&
      event.target instanceof Element
    )
      chosen.add(event.target);
  };
  // Focus moves made by focus() below are the page's own choice, not the
  // reader's. Their focusin arrives while focus() runs, so mark the target
  // first and let onFocus consume the mark instead of recording a choice.
  const helperFocus = new Set<Element>();
  const onFocus = (event: FocusEvent) => {
    const target = event.target;
    if (
      !(target instanceof Element) ||
      target === start ||
      target.closest("dialog[open]")
    )
      return;
    if (helperFocus.delete(target)) return;
    if (!main.contains(target) || readerEvent || isEditable(target))
      chosen.add(target);
  };
  // A touch tap sends pointerdown when the touch starts, but the emulated
  // mousedown and its focus move come later, in another task. The mousedown
  // therefore opens the reader-event window too. It moves no focus by itself.
  const readerTypes = ["keydown", "pointerdown", "mousedown", "input"];
  for (const type of readerTypes)
    document.addEventListener(type, onReader, { capture: true, signal });
  document.addEventListener("focusin", onFocus, { capture: true, signal });
  return {
    stop() {
      for (const type of readerTypes)
        document.removeEventListener(type, onReader, { capture: true });
      document.removeEventListener("focusin", onFocus, { capture: true });
      clearTimeout(clearReaderEvent);
    },
    keeps() {
      return activeChosen(chosen) || activeChosen(intended);
    },
    focus(target, options) {
      if (
        signal.aborted ||
        !target.isConnected ||
        !main.contains(target) ||
        activeChosen(chosen) ||
        document.activeElement?.closest("dialog[open]")
      )
        return false;
      // No focusin fires when the target already has the focus, so only
      // mark a target that the call will actually move the focus to.
      if (document.activeElement !== target) helperFocus.add(target);
      target.focus(options);
      if (document.activeElement !== target) {
        helperFocus.delete(target);
        return false;
      }
      intended.add(target);
      return true;
    },
  };
}

/** Keeps footer height when no row arrives and moves focus without scrolling unless the reader moved elsewhere. */
export function expandFocus(
  control: EventTarget | null,
  footer: HTMLElement,
  focus: (target: HTMLElement, options?: FocusOptions) => void = (target, options) => target.focus(options),
): (target: HTMLElement | null, holdHeight?: boolean) => void {
  const at = (el: HTMLElement) => {
    const active = document.activeElement;
    return active === el || !(active instanceof Element) || active === document.body;
  };
  let pressed = control instanceof HTMLElement && at(control) ? control : null;
  const height = footer.offsetHeight;
  return (target, holdHeight = false) => {
    footer.style.setProperty("--pagination-height", holdHeight && height ? `${height}px` : "");
    if (!pressed || !target) return;
    const keep = at(pressed);
    pressed = null;
    if (keep) focus(target, { preventScroll: true });
  };
}
