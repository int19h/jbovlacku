/**
 * Draws a part of a page again and keeps each control that still does the
 * same. A kept control never leaves the document, so the reader keeps the
 * focus, and a press that already started works once.
 *
 * Two controls do the same when they have the same key. The key of a link is
 * its first markup. If `actsOn` gives the key of a link, its content is not a
 * part of the key, and a kept link shows the new content. The key of a button
 * is its first markup too, but only inside an element whose key `actsOn`
 * gives. Any other button is replaced, because equal labels can act on
 * different things. An element that holds controls is kept too, and its
 * content is drawn again. A control stays only if each element around it in
 * the part stays. So the key of a row is only what the row is about, and a
 * button that acts on more has its own key. Siblings need different keys.
 *
 * The click of a press that started on a control acts on that control only,
 * for every time between the release and the click. The click of a press that
 * started elsewhere is ignored on a control only after a redraw in between,
 * because a tap that just misses a small link can start on the text beside it.
 */
const keys = new WeakMap<Node, string>();
const controls = "a, button";
/** A press on a summary beside a part is kept too. In a part, none is kept. */
const pressable = `${controls}, summary`;

/** Names what `node` or the controls in it act on, or what a row is about. */
export function actsOn<T extends Element>(
  node: T,
  meaning: unknown,
  keepContent = false,
): T {
  keys.set(node, JSON.stringify(meaning));
  if (!keepContent) stated.add(node);
  return node;
}
const stated = new WeakSet<Node>();
const pendingLabels = new WeakMap<HTMLAnchorElement, HTMLElement>();
/** Keeps the shown label until a new label arrives for the same link. */
export function awaitLinkText(
  link: HTMLAnchorElement,
  label: HTMLElement,
  read: Promise<string>,
) {
  watchPresses();
  pendingLabels.set(link, label);
  void read.then((value) =>
    redraw(label, [document.createTextNode(value)], () => pendingLabels.delete(link)),
  );
}
/** Gives a key to `node` and to each element in it. */
function name(node: Node, meaning = false) {
  if (!(node instanceof Element)) return;
  meaning ||= stated.has(node);
  if (!keys.has(node)) {
    if (node.matches("a") || (node.matches("button") && meaning))
      keys.set(node, node.outerHTML);
    else if (!node.matches("button") && node.querySelector(controls))
      keys.set(node, `${node.tagName} ${node.className}`);
  }
  for (const child of node.children) name(child, meaning);
}

/** The last pointer press, until its click or the end of the wait for it. */
let press: {
  control: Element | null;
  mouse: boolean;
  down: boolean;
  /** Whether a redraw changed the page since the press started. */
  drawn: boolean;
} | null = null;
/** Set from a release until the redraws that waited run. */
let release: ReturnType<typeof setTimeout> | undefined;
/** Redraws that wait for the end of the press, by the part they draw. */
const waiting = new Map<Element, () => void>();
const controlAt = (target: EventTarget | null) =>
  target instanceof Element ? target.closest(pressable) : null;
function drawSoon(delay: number) {
  clearTimeout(release);
  release = setTimeout(() => {
    release = undefined;
    // A mouse sends its click together with the release. The click of a tap
    // can come at any later time, so that press is still compared with it.
    if (press?.mouse && !press.down) press = null;
    const draws = [...waiting.values()];
    waiting.clear();
    for (const draw of draws) draw();
  }, delay);
}
/** A click can finish here or be canceled earlier by the double-press guard. */
export function finishPress() {
  if (press && !press.down) {
    press = null;
    drawSoon(0);
  }
}

let watching = false;
export function watchPresses() {
  if (watching) return;
  watching = true;
  const on = <K extends keyof DocumentEventMap>(
    type: K,
    listener: (event: DocumentEventMap[K]) => void,
  ) => document.addEventListener(type, listener, true);
  on("pointerdown", ({ target, pointerType }) => {
    clearTimeout(release);
    release = undefined;
    const mouse = pointerType === "mouse";
    press = { control: controlAt(target), mouse, down: true, drawn: false };
  });
  for (const type of ["pointerup", "contextmenu"] as const)
    on(type, () => {
      if (press) press.down = false;
      // The click ends this wait. The time is for a release with no click.
      drawSoon(500);
    });
  on("pointercancel", () => {
    press = null;
    drawSoon(0);
  });
  // A tap clicks what is under the finger at its end. That can be another
  // control than the one that the press started on. A click that no pointer
  // made is never compared. A click of a script is not trusted. A click of the
  // keyboard has an empty pointer type, or no detail in a browser without
  // that field. Firefox gives a detail to Enter on a link.
  on("click", (event) => {
    const { pointerType } = event as Partial<PointerEvent>;
    if (!press || !event.isTrusted || !event.detail || pointerType === "")
      return;
    const { control, drawn } = press;
    finishPress();
    if (controlAt(event.target) === control || (!control && !drawn)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  });
}

/**
 * Shows `nodes` as the content of `parent`, then calls `drawn`. While a
 * pointer is down on any control of the page that stays, the redraw waits for
 * the end of the press. Otherwise the control could move away from the
 * pointer and lose the click.
 */
export function redraw(
  parent: Element,
  nodes: Node[],
  drawn: () => void = () => {},
  current: () => boolean = () => true,
  focusFallback?: HTMLElement,
) {
  if (!current()) return;
  watchPresses();
  // A link can get the name of its person later. Its key is the first markup.
  for (const node of nodes) name(node, stated.has(parent));
  waiting.delete(parent);
  const held = press?.down || release ? press : null;
  const control = held?.control;
  // A late name can move the links beside it too.
  if (
    (held && parent.matches("bdi")) ||
    (control?.isConnected && (!parent.contains(control) || stays(control, parent, nodes)))
  ) {
    waiting.set(parent, () => redraw(parent, nodes, drawn, current, focusFallback));
    return;
  }
  if (press) press.drawn = true;
  const hadFocus = focusFallback && parent.contains(document.activeElement);
  merge(parent, nodes);
  if (hadFocus && document.activeElement === document.body)
    focusFallback?.focus({ preventScroll: true });
  drawn();
}
/**
 * Removes nodes at once, also while a pointer is down. It is for controls
 * that must not stay available. A control below can then lose its press.
 */
export function clear(parent: Element, nodes: Iterable<ChildNode> = [...parent.childNodes]) {
  waiting.delete(parent);
  if (press) press.drawn = true;
  for (const node of nodes) node.remove();
}
/** Whether a control in `parent` is kept when `nodes` are drawn. */
function stays(control: Element, parent: Element, nodes: Node[]): boolean {
  const child = [...parent.children].find((node) => node.contains(control));
  if (!child) return false;
  const next = nodes.find((node) => keys.get(node) === keys.get(child));
  return (
    next !== undefined &&
    keys.has(child) &&
    (child === control || stays(control, child, [...next.childNodes]))
  );
}
function merge(parent: Element, nodes: Node[]) {
  const old = new Map<string, Element>();
  for (const child of parent.children) {
    const key = keys.get(child);
    if (key !== undefined) old.set(key, child);
  }
  const next = nodes.map((node) => {
    const key = keys.get(node);
    const kept = key === undefined ? undefined : old.get(key);
    if (!kept) return node as ChildNode;
    old.delete(key!);
    if (node instanceof HTMLAnchorElement && stated.has(node)) {
      const pending = pendingLabels.get(node);
      if (pending && kept.className === node.className && kept.firstElementChild)
        pending.textContent = kept.firstElementChild.textContent;
      if (kept.className !== node.className) kept.className = node.className;
      if (kept.ariaLabel !== node.ariaLabel) kept.ariaLabel = node.ariaLabel;
      if (kept.ariaCurrent !== node.ariaCurrent) kept.ariaCurrent = node.ariaCurrent;
    }
    if (!kept.matches(controls) || (kept.matches("a") && stated.has(node)))
      merge(kept, [...node.childNodes]);
    return kept;
  });
  const stay = new Set<Node>(next);
  for (const child of [...parent.childNodes])
    if (!stay.has(child)) child.remove();
  if (!next.length) return;
  // The other nodes move around the one that has the focus.
  const focused = document.activeElement;
  const at = Math.max(
    0,
    next.findIndex((node) => node.contains(focused)),
  );
  if (next[at].parentNode !== parent) parent.prepend(next[at]);
  for (let i = at - 1; i >= 0; i--)
    if (next[i].nextSibling !== next[i + 1]) next[i + 1].before(next[i]);
  for (let i = at + 1; i < next.length; i++)
    if (next[i].previousSibling !== next[i - 1]) next[i - 1].after(next[i]);
}
