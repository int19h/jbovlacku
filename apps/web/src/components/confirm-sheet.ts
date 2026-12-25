import type { RenderContext } from "../app/router.ts";
import { append, button, el, p } from "../lib/dom.ts";

export interface ConfirmSheetOptions {
  title: string;
  lines: string[];
  confirm: string;
  fallbackFocus: HTMLElement;
}

let sheetCounter = 0;
const heldKeys = new Set<string>();
let pointerButtonsDown = 0;

function keyToken(event: KeyboardEvent): string {
  return event.code || event.key;
}

if (typeof window !== "undefined") {
  window.addEventListener(
    "keydown",
    (event) => {
      heldKeys.add(keyToken(event));
    },
    true,
  );
  window.addEventListener(
    "keyup",
    (event) => {
      heldKeys.delete(keyToken(event));
    },
    true,
  );
  const syncButtons = (event: MouseEvent) => {
    pointerButtonsDown = event.buttons;
  };
  window.addEventListener("pointerdown", syncButtons, true);
  window.addEventListener("mousedown", syncButtons, true);
  window.addEventListener("pointerup", syncButtons, true);
  window.addEventListener("mouseup", syncButtons, true);
  window.addEventListener(
    "pointercancel",
    () => {
      pointerButtonsDown = 0;
    },
    true,
  );
  window.addEventListener("blur", () => {
    heldKeys.clear();
    pointerButtonsDown = 0;
  });
}

/**
 * Opens an in-app confirmation dialog and resolves true only when the reader
 * chooses the confirm button while the current page render stays live.
 * Any key or pointer press that is already down when the dialog opens cannot
 * decide the dialog through repeats or release.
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
    const openingKeys = new Set(heldKeys);
    let openingPointerDown = pointerButtonsDown !== 0;
    let sawDialogPointerDown = false;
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
        ...options.lines.map((line) => p(line)),
      ),
      el(
        "div",
        { class: "actions", style: "margin-top:14px" },
        proceed,
        cancel,
      ),
    );
    const onWindowKeyUp = (event: KeyboardEvent) => {
      const token = keyToken(event);
      if (openingKeys.delete(token) && dialog.contains(event.target as Node)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onWindowPointerUp = (event: MouseEvent) => {
      if (event.buttons === 0) openingPointerDown = false;
    };
    const onWindowPointerCancel = () => {
      openingPointerDown = false;
    };
    const onWindowBlur = () => {
      openingKeys.clear();
      openingPointerDown = false;
    };
    window.addEventListener("keyup", onWindowKeyUp, true);
    window.addEventListener("pointerup", onWindowPointerUp, true);
    window.addEventListener("mouseup", onWindowPointerUp, true);
    window.addEventListener("pointercancel", onWindowPointerCancel, true);
    window.addEventListener("blur", onWindowBlur);
    dialog.addEventListener(
      "keydown",
      (event) => {
        const token = keyToken(event);
        if (
          openingKeys.has(token) ||
          (event.repeat && (event.key === "Enter" || event.key === " "))
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      true,
    );
    dialog.addEventListener(
      "pointerdown",
      () => {
        if (!openingPointerDown) sawDialogPointerDown = true;
      },
      true,
    );
    dialog.addEventListener(
      "mousedown",
      () => {
        if (!openingPointerDown) sawDialogPointerDown = true;
      },
      true,
    );
    dialog.addEventListener(
      "click",
      (event) => {
        if ((event.detail > 0 && !sawDialogPointerDown) || openingPointerDown) {
          event.preventDefault();
          event.stopPropagation();
        }
      },
      true,
    );
    let settled = false;
    const finish = (accepted: boolean, aborted: boolean) => {
      if (settled) return;
      settled = true;
      context.signal.removeEventListener("abort", onAbort);
      window.removeEventListener("keyup", onWindowKeyUp, true);
      window.removeEventListener("pointerup", onWindowPointerUp, true);
      window.removeEventListener("mouseup", onWindowPointerUp, true);
      window.removeEventListener("pointercancel", onWindowPointerCancel, true);
      window.removeEventListener("blur", onWindowBlur);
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
