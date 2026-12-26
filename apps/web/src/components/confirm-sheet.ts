import type { RenderContext } from "../app/router.ts";
import { append, button, el, p } from "../lib/dom.ts";

export interface ConfirmSheetOptions {
  title: string;
  lines: (string | HTMLElement)[];
  confirm: string;
  fallbackFocus: HTMLElement;
}

let sheetCounter = 0;

/** The second click of a double click does nothing on the page below. */
const ignoreRepeat = (event: MouseEvent) => {
  if (event.detail < 2) return;
  event.preventDefault();
  event.stopImmediatePropagation();
};
const repeats = ["mousedown", "click"] as const;

/**
 * Opens an in-app confirmation dialog and resolves true only when the reader
 * chooses the confirm button while the current page render stays live.
 * Repeated Enter keydown events are ignored so holding Enter on the opener
 * cannot also accept the dialog.
 */
export function confirmSheet(
  context: RenderContext,
  options: ConfirmSheetOptions,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (context.signal.aborted) {
      resolve(false);
      return;
    }
    const opener = document.activeElement as HTMLElement | null;
    const titleId = `confirm-sheet-title-${++sheetCounter}`;
    const dialog = el("dialog", {
      class: "sheet",
      "aria-labelledby": titleId,
    });
    const proceed = button(
      options.confirm,
      () => finish(true, context.signal.aborted),
      { class: "btn btn-primary" },
    );
    const cancel = button(
      "Cancel",
      () => finish(false, context.signal.aborted),
      { class: "btn btn-quiet" },
    );
    append(
      dialog,
      el("h2", { id: titleId, text: options.title }),
      el(
        "div",
        { class: "stack small" },
        ...options.lines.map((line) =>
          typeof line === "string" ? p(line) : line,
        ),
      ),
      el(
        "div",
        { class: "actions", style: "margin-top:14px" },
        proceed,
        cancel,
      ),
    );
    let settled = false;
    const finish = (accepted: boolean, aborted: boolean) => {
      if (settled) return;
      settled = true;
      context.signal.removeEventListener("abort", onAbort);
      dialog.remove();
      for (const type of repeats)
        document.addEventListener(type, ignoreRepeat, true);
      setTimeout(() => {
        for (const type of repeats)
          document.removeEventListener(type, ignoreRepeat, true);
      }, 500);
      if (!aborted) {
        if (!accepted && opener?.isConnected) opener.focus();
        else if (options.fallbackFocus.isConnected)
          options.fallbackFocus.focus();
      }
      resolve(accepted);
    };
    const onAbort = () => finish(false, true);
    context.signal.addEventListener("abort", onAbort, { once: true });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false, context.signal.aborted);
    });
    dialog.addEventListener(
      "close",
      () => finish(dialog.returnValue === "ok", context.signal.aborted),
      { once: true },
    );
    document.body.append(dialog);
    dialog.showModal();
    proceed.focus();
  });
}
