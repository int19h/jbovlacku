/**
 * Gives a double press on a marked control the result of one press. The first
 * press can put another control under the pointer, for example on a new page
 * or in a dialog, and the second press would then act on it. Mark each control
 * that must not take or start such a second press.
 */
const mark = "data-one-press";
/** Marks a control, or an element whose links and buttons are all marked. */
export const onePress = { [mark]: true };

/** The last pointer click, and whether its gesture began on a marked control. */
let last: { time: number; x: number; y: number; marked: boolean } | undefined;
window.addEventListener(
  "click",
  (event) => {
    const { pointerType } = event as Partial<PointerEvent>;
    // The keyboard has no pointer type. A script's click is not trusted.
    if (!event.isTrusted || !event.detail || pointerType === "") return;
    const { timeStamp: time, clientX: x, clientY: y } = event;
    let marked =
      event.target instanceof Element &&
      !!event.target.closest("a, button")?.closest(`[${mark}]`);
    // The browser counts the clicks of a mouse. Firefox does not count taps.
    const again =
      event.detail > 1 ||
      (pointerType === "touch" &&
        !!last &&
        time - last.time < 500 &&
        Math.hypot(x - last.x, y - last.y) < 30);
    if (again) marked ||= !!last?.marked;
    last = { time, x, y, marked };
    if (!again || !marked) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  },
  true,
);
