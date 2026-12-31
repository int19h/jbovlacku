/** Small DOM helpers. Every page builds elements through these functions. */
export type Child = Node | string | null | undefined | false;

function isMultilineField(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as Partial<HTMLElement>;
  return element.tagName === "TEXTAREA" || element.isContentEditable === true;
}

/**
 * Ignores repeated Enter presses inside a dialog so holding Enter on the
 * control that opens the dialog cannot accept, close, submit, or insert into
 * it. Holding Enter that starts inside a multiline editor still makes new
 * lines.
 */
function guardDialogEnter(dialog: HTMLDialogElement): void {
  let newlineTarget: EventTarget | null = null;
  dialog.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter") {
        if (event.key !== "Shift") newlineTarget = null;
        return;
      }
      if (!event.repeat) {
        newlineTarget = isMultilineField(event.target) ? event.target : null;
        return;
      }
      if (newlineTarget && newlineTarget === event.target) return;
      event.preventDefault();
      event.stopPropagation();
    },
    true,
  );
  dialog.addEventListener("focusout", () => {
    newlineTarget = null;
  });
  dialog.addEventListener("close", () => {
    newlineTarget = null;
  });
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | number | boolean | undefined> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (tag === "dialog") guardDialogEnter(node as HTMLDialogElement);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === false) continue;
    if (name === "class") node.className = String(value);
    else if (name === "text") node.textContent = String(value);
    else if (name === "html") throw new Error("Raw HTML is not permitted.");
    // Apply trusted app styles through the style API. The browser policy blocks style attributes.
    else if (name === "style") node.style.cssText = String(value);
    else if (value === true) node.setAttribute(name, "");
    else node.setAttribute(name, String(value));
  }
  append(node, ...children);
  return node;
}
export function append(parent: Node, ...children: Child[]) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(
      typeof child === "string" ? document.createTextNode(child) : child,
    );
  }
  return parent;
}
export function text(value: string, className?: string): HTMLSpanElement {
  return el("span", { class: className, text: value });
}
export function p(value: string, className?: string): HTMLParagraphElement {
  return el("p", { class: className, text: value });
}
/** A notice and the control beside it, with space between them. */
export function noticeAction(message: string, action: HTMLElement): HTMLDivElement {
  return el("div", { class: "stack", style: "margin-top:12px" }, p(message, "notice"), action);
}
export function link(
  label: Child,
  href: string,
  attributes: Record<string, string | undefined> = {},
): HTMLAnchorElement {
  const node = el("a", { href, ...attributes });
  append(node, label);
  return node;
}
/** Marks a complete sentence whose direct links stay within the prose line. */
export function inlineProse(
  reason: string,
  ...children: Child[]
): HTMLSpanElement {
  if (!reason.trim()) throw new Error("Inline prose needs a reason.");
  return el(
    "span",
    { class: "inline-prose", "data-inline-prose-reason": reason },
    ...children,
  );
}
/** Each link needs its own complete sentence with visible words outside all links. */
export function sentenceLinks(
  source: string,
  links: { start: number; end: number }[],
): boolean {
  const surrounding = source.split("");
  for (const { start, end } of links) surrounding.fill(" ", start, end);
  const prose = surrounding.join("");
  const abbreviation = (end: number) =>
    /\b(?:e\.g|cf)\.\s*$/iu.test(source.slice(0, end));
  const boundaries = new Set([0, source.length]);
  for (const sentence of new Intl.Segmenter("en", {
    granularity: "sentence",
  }).segment(source))
    if (!abbreviation(sentence.index)) boundaries.add(sentence.index);
  // A lowercase link cannot borrow words from the sentence before it.
  for (const match of source.matchAll(/[.!?]["')\]]?\s+/gu)) {
    const end = match.index + match[0].length;
    if (!abbreviation(end)) boundaries.add(end);
  }
  const starts = [...boundaries].sort((a, b) => a - b);
  const sentences = starts.slice(0, -1).map((index, i) => ({
    index,
    segment: source.slice(index, starts[i + 1]),
  }));
  return (
    links.length > 0 &&
    links.every(({ start, end }) => {
      const sentence = sentences.find(
        (item) =>
          item.index <= start && item.index + item.segment.length >= end,
      );
      if (!sentence || !/[.!?]["')\]]?\s*$/.test(sentence.segment))
        return false;
      const outside = prose.slice(
        sentence.index,
        sentence.index + sentence.segment.length,
      );
      const afterLabel = outside
        .slice(outside.lastIndexOf(":") + 1)
        .replace(/\be\.g\./giu, "example");
      return (
        (afterLabel.match(/\p{L}{2,}/gu)?.length ?? 0) >= 2 &&
        !/·/.test(outside)
      );
    })
  );
}
/** Rich paragraphs use the exception only when every direct link belongs to prose. */
export function markRichProse(row: HTMLElement, reason: string): void {
  if (!reason.trim()) throw new Error("Inline prose needs a reason.");
  if ([...row.children].some((node) => !node.matches("a,bdi,span,code,mark")))
    return;
  let source = "";
  const links: { start: number; end: number }[] = [];
  const visibleText = (node: Node): string => {
    if (
      node instanceof Element &&
      node.matches('.sr,[hidden],[aria-hidden="true"]')
    )
      return "";
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    return [...node.childNodes].map(visibleText).join("");
  };
  for (const child of row.childNodes) {
    if (child instanceof HTMLAnchorElement) {
      if (child.matches(".pl")) {
        source += " ";
        continue;
      }
      const start = source.length;
      source += "link";
      links.push({ start, end: source.length });
    } else source += visibleText(child);
  }
  if (!sentenceLinks(source, links)) return;
  row.classList.add("inline-prose");
  row.dataset.inlineProseReason = reason;
}
const USABLE =
  "input:not(:disabled), button:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]";

function shownControl(item: Element): boolean {
  return item.isConnected && !item.closest("[hidden]") && item.getClientRects().length > 0;
}

function placeFocus(node: HTMLElement): HTMLElement | null {
  if (node.matches(USABLE) && shownControl(node)) return node;
  for (const item of node.querySelectorAll<HTMLElement>(USABLE))
    if (shownControl(item)) return item;
  return shownControl(node) && node.hasAttribute("tabindex") ? node : null;
}

/** Restores focus when the former control is gone or hidden. */
export function focusIfBody(...nodes: Array<HTMLElement | null | undefined>) {
  const active = document.activeElement;
  if (active && active !== document.body && shownControl(active)) return;
  for (const node of nodes) {
    const target = node && placeFocus(node);
    if (!target) continue;
    target.focus({ preventScroll: true });
    if (document.activeElement === target) return;
  }
}
export function button(
  label: Child,
  action: (event: MouseEvent) => unknown,
  attributes: Record<string, string | boolean | undefined> = {},
): HTMLButtonElement {
  const node = el("button", { type: "button", class: "btn", ...attributes });
  append(node, label);
  node.addEventListener("click", (event) => {
    void action(event);
  });
  return node;
}
export function sr(value: string): HTMLSpanElement {
  return text(value, "sr");
}
let fieldCounter = 0;
export function fieldId(prefix = "f") {
  return `${prefix}-${++fieldCounter}`;
}
export interface FieldOptions {
  hint?: string;
  value?: string;
  type?: string;
  required?: boolean;
  placeholder?: string;
  autocomplete?: string;
  multiline?: boolean;
  rows?: number;
  options?: { value: string; label: string }[];
  suggestions?: string[];
  labelClass?: string;
  wrapperClass?: string;
  spellcheck?: boolean;
  lang?: string;
}
export interface Field<T extends HTMLElement> {
  wrapper: HTMLDivElement;
  input: T;
  label: HTMLLabelElement;
}
/** A labeled input, select, or textarea. The label is always visible unless labelClass hides it. */
export function field(
  label: string,
  options: FieldOptions & { options: { value: string; label: string }[] },
): Field<HTMLSelectElement>;
export function field(
  label: string,
  options: FieldOptions & { multiline: true },
): Field<HTMLTextAreaElement>;
export function field(
  label: string,
  options?: FieldOptions,
): Field<HTMLInputElement>;
export function field(
  label: string,
  options: FieldOptions = {},
): Field<HTMLElement> {
  const id = fieldId();
  const labelNode = el("label", {
    for: id,
    class: options.labelClass ?? "field-label",
    text: label,
  });
  let input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  if (options.options) {
    input = el("select", { id, class: "field" });
    for (const option of options.options)
      input.append(
        el("option", {
          value: option.value,
          text: option.label,
          selected: option.value === options.value,
        }),
      );
  } else if (
    options.multiline ||
    // A one-line control would drop the line breaks of a value on the first edit.
    (!options.type && /[\r\n]/.test(options.value ?? ""))
  ) {
    input = el("textarea", {
      id,
      class: "field",
      rows: options.rows ?? (options.multiline ? 4 : 2),
    });
    input.value = options.value ?? "";
  } else {
    input = el("input", { id, class: "field", type: options.type ?? "text" });
    input.value = options.value ?? "";
  }
  if (options.required) input.required = true;
  if (options.placeholder && "placeholder" in input)
    input.placeholder = options.placeholder;
  if (options.autocomplete)
    input.setAttribute("autocomplete", options.autocomplete);
  if (options.spellcheck === false) input.spellcheck = false;
  if (options.lang) input.lang = options.lang;
  const suggestionsNode =
    options.suggestions && input instanceof HTMLInputElement
      ? el(
          "datalist",
          { id: `${id}-list` },
          ...options.suggestions.map((value) => el("option", { value })),
        )
      : null;
  if (suggestionsNode && input instanceof HTMLInputElement)
    input.setAttribute("list", `${id}-list`);
  const wrapper = el(
    "div",
    { class: options.wrapperClass ?? "field-group" },
    labelNode,
    input,
    suggestionsNode,
    options.hint ? el("p", { class: "hint", text: options.hint }) : null,
  );
  return { wrapper, input, label: labelNode };
}
/** A one-line cell. A value with a line break gets a control that keeps it. */
export function lineInput(
  attributes: Record<string, string | boolean | undefined>,
) {
  const value = String(attributes.value);
  const input = el(/[\r\n]/.test(value) ? "textarea" : "input", attributes);
  input.value = value;
  return input;
}
export function checkbox(
  label: string,
  checked: boolean,
  onChange: (checked: boolean) => unknown,
): HTMLLabelElement {
  const input = el("input", { type: "checkbox" });
  input.checked = checked;
  input.addEventListener("change", () => void onChange(input.checked));
  return el("label", { class: "check" }, input, text(label));
}
export function switchControl(
  label: string,
  checked: boolean,
  onChange: (checked: boolean) => unknown,
): HTMLButtonElement {
  const node = el(
    "button",
    {
      type: "button",
      role: "switch",
      class: "switch",
      "aria-checked": String(checked),
      "aria-label": label,
    },
    el("span", { class: "track", "aria-hidden": "true" }),
    text(checked ? "On" : "Off", "small state"),
  );
  node.addEventListener("click", () => {
    const next = node.getAttribute("aria-checked") !== "true";
    node.setAttribute("aria-checked", String(next));
    node.querySelector(".state")!.textContent = next ? "On" : "Off";
    void onChange(next);
  });
  return node;
}
/** A named disclosure with a chevron and a 44px summary. */
export function disclosure(
  label: Child,
  body: () => Child | Child[] | Promise<Child | Child[]>,
  attributes: Record<string, string | undefined> = {},
): HTMLDetailsElement {
  const details = el("details", { class: "disclosure", ...attributes });
  const summary = el("summary", {}, icon("chevron", "chev"), label);
  const container = el("div", { class: "body" });
  details.append(summary, container);
  let loaded = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || (loaded && container.childElementCount)) return;
    loaded = true;
    try {
      const result = await body();
      container.replaceChildren();
      append(container, ...(Array.isArray(result) ? result : [result]));
    } catch (error) {
      container.replaceChildren(
        p(error instanceof Error ? error.message : String(error), "notice"),
      );
      loaded = false;
    }
  });
  return details;
}
const icons: Record<string, string> = {
  search:
    '<circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path>',
  close: '<path d="M18 6 6 18M6 6l12 12"></path>',
  plus: '<path d="M12 5v14M5 12h14"></path>',
  warn: '<path d="M12 3 2 21h20L12 3z"></path><path d="M12 10v5"></path><path d="M12 18h.01"></path>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path>',
  unlock:
    '<rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 7.6-1.7"></path>',
  up: '<path d="m6 14 6-6 6 6"></path>',
  down: '<path d="m6 10 6 6 6-6"></path>',
  chevron: '<path d="m9 6 6 6-6 6"></path>',
  check: '<path d="m5 12 5 5L20 7"></path>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"></rect><path d="M5 15V5a1 1 0 0 1 1-1h10"></path>',
};
export function icon(name: keyof typeof icons, className = "", size = 18) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  // The icon paths are fixed strings from this module, not dictionary content.
  svg.innerHTML = icons[name];
  return svg;
}
export function download(
  filename: string,
  content: string,
  type = "application/json;charset=utf-8",
) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export { describe } from "./format.ts";
