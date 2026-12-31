import { watchPresses } from "./redraw.ts";

/**
 * Gives a double press on a marked control the result of one press. The first
 * press can put another control under the pointer, for example on a new page
 * or in a dialog, and the second press would then act on it. Mark each control
 * that must not take or start such a second press.
 */
const mark = "data-one-press";
/** Marks a control, or an element whose links, buttons and checkboxes are all marked. */
export const onePress = { [mark]: true };

/** The last pointer click, and whether its gesture began on a marked control. */
let last: { touch: boolean; time: number; x: number; y: number; marked: boolean } | undefined;
// Finish the redraw tracker’s press before a canceled click stops propagation.
watchPresses();
// Firefox can send a second touch click from a label to its checkbox.
// A direct tap on the checkbox always has its own pointerdown.
let forwarded: HTMLElement | null = null;
document.addEventListener("pointerdown", () => { forwarded = null; }, true);
document.addEventListener(
  "click",
  (event) => {
    const { pointerType } = event as Partial<PointerEvent>;
    // The keyboard has no pointer type. A script's click is not trusted.
    if (!event.isTrusted || !event.detail || pointerType === "") return;
    const target = event.target;
    if (!(target instanceof Element) || target === forwarded) return;
    const touch = pointerType === "touch";
    const control = target.closest("a, button, input[type=checkbox], label:has(input[type=checkbox])");
    forwarded = control instanceof HTMLLabelElement ? control.control : null;
    const { timeStamp: time, clientX: x, clientY: y } = event;
    let marked = !!control?.closest(`[${mark}]`);
    // The browser counts the clicks of a mouse. Firefox does not count taps.
    const again =
      event.detail > 1 ||
      (touch && last?.touch &&
        time - last.time < 500 &&
        Math.hypot(x - last.x, y - last.y) < 30);
    if (again) marked ||= !!last?.marked;
    last = { touch, time, x, y, marked };
    if (!again || !marked) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);
