import { el, inlineProse, link, text } from "../lib/dom.ts";
import { CC0_LICENSE } from "../model/draft.ts";

export const CC0_NOTICE_TEXT =
  "By publishing, you release your own text under CC0 1.0.";

/** Shared CC0 1.0 notice shown before signing any submission of own text. */
export function cc0Notice(): HTMLParagraphElement {
  return el(
    "p",
    { class: "small", style: "margin-top:8px" },
    inlineProse(
      "The license link is part of the contribution rights sentence.",
      text("By publishing, you release your own text under "),
      link("CC0 1.0", CC0_LICENSE.url, {
        rel: "noopener noreferrer",
        target: "_blank",
      }),
      text("."),
    ),
  );
}
