import type { RenderContext } from "../app/router.ts";
import { append, button, el, p } from "../lib/dom.ts";
import { onePress } from "../lib/double-press.ts";

export interface ConfirmSheetOptions {
  title: string;
  lines: (string | HTMLElement)[];
  confirm: string;
  /** The other button. "Cancel" by default. */
  cancel?: string;
  fallbackFocus: HTMLElement;
}

let sheetCounter = 0;

/**
 * Opens an in-app confirmation dialog and resolves true only when the reader
 * chooses the confirm button while the current page render stays live.
 * Repeated Enter keydown events are ignored so holding Enter on the opener
 * cannot also accept the dialog. The mark gives a double click on the opener,
 * or on a button of the dialog, the result of one click.
 */
export function confirmSheet(
  context: Pick<RenderContext, "signal">,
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
      ...onePress,
    });
    const proceed = button(
      options.confirm,
      () => finish(true, context.signal.aborted),
      { class: "btn btn-primary" },
    );
    const cancel = button(
      options.cancel ?? "Cancel",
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
