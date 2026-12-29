import { el, link, p } from "../lib/dom.ts";

/** Asks for a key in the place of a form whose text only a key can sign. */
export const needsKey = (need: string, next: string): HTMLElement =>
  el(
    "div",
    { class: "notice stack" },
    p(need),
    link("Your key", "/identity", { class: "touch-link" }),
    p(next),
  );
