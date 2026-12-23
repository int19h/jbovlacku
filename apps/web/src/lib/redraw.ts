/**
 * Draws a part of a page again and keeps each control that still does the
 * same. A kept control never leaves the document, so the reader keeps the
 * focus, and a press that already started works once.
 *
 * Two controls do the same when they have the same key. The key of a link or
 * a button is its first markup. An element that holds controls is kept too,
 * and its content is drawn again. If the markup does not say all that its
 * controls act on, `actsOn` gives it a key. Siblings need different keys.
 */
const keys = new WeakMap<Node, string>();
const controls = "a, button";

/** Names what the controls in `node` act on. */
export function actsOn<T extends Element>(node: T, meaning: unknown): T {
  keys.set(node, JSON.stringify(meaning));
  return node;
}
function key(node: Node): string | undefined {
  if (!keys.has(node) && node instanceof Element) {
    if (node.matches(controls)) keys.set(node, node.outerHTML);
    else if (node.querySelector(controls))
      keys.set(node, `${node.tagName} ${node.className}`);
  }
  return keys.get(node);
}

/** The control under a mouse button, finger or pen that is down. */
let pressed: Element | null = null;
let watching = false;
/** Redraws that wait for the end of the press, by the part they draw. */
const waiting = new Map<Element, () => void>();
function watchPresses() {
  if (watching) return;
  watching = true;
  let end: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener(
    "pointerdown",
    ({ target }) => {
      clearTimeout(end);
      pressed = target instanceof Element ? target.closest(controls) : null;
    },
    true,
  );
  for (const type of ["pointerup", "pointercancel", "contextmenu"])
    document.addEventListener(
      type,
      () => {
        clearTimeout(end);
        // The click of a tap comes a moment after the release.
        end = setTimeout(() => {
          pressed = null;
          const draws = [...waiting.values()];
          waiting.clear();
          for (const draw of draws) draw();
        }, 100);
      },
      true,
    );
  // A tap clicks what is under the finger at its end. If the control that it
  // started on is gone, that is another control.
  document.addEventListener(
    "click",
    (event) => {
      if (!event.detail || !pressed || pressed.isConnected) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    },
    true,
  );
}

/**
 * Shows `nodes` as the content of `parent`, then calls `drawn`. While a
 * pointer is down on a control that stays, the redraw waits for its release.
 * Otherwise the control could move away from the pointer and lose the click.
 */
export function redraw(
  parent: Element,
  nodes: Node[],
  drawn: () => void = () => {},
) {
  watchPresses();
  // A link can get the name of its person later. Its key is the first markup.
  for (const node of nodes) {
    key(node);
    if (node instanceof Element) node.querySelectorAll("*").forEach(key);
  }
  waiting.delete(parent);
  if (pressed && stays(pressed, parent, nodes)) {
    waiting.set(parent, () => redraw(parent, nodes, drawn));
    return;
  }
  merge(parent, nodes);
  drawn();
}
/** Whether a control of `parent` is kept when `nodes` are drawn. */
function stays(control: Element, parent: Element, nodes: Node[]): boolean {
  const child = [...parent.children].find((node) => node.contains(control));
  if (!child) return false;
  const next = nodes.find((node) => key(node) === key(child));
  return (
    next !== undefined &&
    (child === control || stays(control, child, [...next.childNodes]))
  );
}
function merge(parent: Element, nodes: Node[]) {
  const old = new Map<string, Element>();
  for (const child of parent.children) {
    const name = key(child);
    if (name !== undefined) old.set(name, child);
  }
  const next = nodes.map((node) => {
    const name = key(node);
    const kept = name === undefined ? undefined : old.get(name);
    if (!kept) return node as ChildNode;
    old.delete(name!);
    if (!kept.matches(controls)) merge(kept, [...node.childNodes]);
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
