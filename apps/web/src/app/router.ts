import type { ReadingManifest } from "../model/types.ts";
import { wordLink } from "./word-link.ts";
import { virtualDefinitionId, type VirtualDescriptor } from "../../../../packages/core/src/browser.ts";
/**
 * Client routing. Every route preserves browser history. Query changes while
 * typing use replace-state and a stable navigation state when selected.
 */
export interface Route {
  path: string;
  params: URLSearchParams;
  /** Named path segments. */
  segments: string[];
}
export type PageRenderer = (
  route: Route,
  context: RenderContext,
) => Promise<void> | void;
export interface PageUpdate {
  manifest: ReadingManifest;
  key?: string;
  index?: number;
  rows?: number;
  top?: number;
  depth?: Partial<Record<"lojban" | "definitions" | "meaning", number>>;
  reviewers: boolean;
}
export interface RenderContext {
  /** Container for the page. The shell replaces its children before each render. */
  main: HTMLElement;
  /** True while this render is still the current one. */
  live: () => boolean;
  signal: AbortSignal;
  /** The numbered read retry for this render, or zero for an ordinary visit. */
  readRetryAttempt?: number;
  viewRefused?: () => boolean;
  /** Back or Forward restores saved result context without repeating inference. */
  restoringHistory?: boolean;
  /** This render reads the same page again after a start of the server. */
  again?: boolean;
  samePage?: boolean;
  update?: PageUpdate;
  updateOldPage?: () => Promise<void>;
  closeReadNotice?: () => void;
  hasUnsavedChanges?: () => boolean;
  allowRedraw?: () => boolean | Promise<boolean>;
  /** Focuses a connected page control and preserves it when this render finishes.
   * Returns false for an old render, a reader's focus choice, or an open dialog.
   */
  focus: (target: HTMLElement, options?: FocusOptions) => boolean;
  /** Sets the document title. */
  title: (value: string) => void;
}
const draws = new WeakMap<HTMLElement, AbortController>();
/** Empties the page for a new draw, and ends the draw that it replaces. */
export function newDraw(page: RenderContext): RenderContext {
  draws.get(page.main)?.abort();
  const draw = new AbortController();
  draws.set(page.main, draw);
  page.main.replaceChildren();
  return {
    ...page,
    signal: AbortSignal.any([page.signal, draw.signal]),
    live: () => page.live() && !draw.signal.aborted,
  };
}
export function currentRoute(): Route {
  const url = new URL(location.href);
  return {
    path: url.pathname,
    params: url.searchParams,
    segments: url.pathname.split("/").filter(Boolean).map(decodeURIComponent),
  };
}
type Listener = (
  route: Route,
  options: { focusHeading: boolean; restoringHistory?: boolean; again?: boolean },
) => void;
const listeners = new Set<Listener>();
/**
 * A guard runs before the page changes. It receives the target URL and
 * returns false to keep the current page. The wizard uses it to keep
 * unsaved edits on screen when a draft save fails or conflicts.
 */
export type NavigationGuard = (target: string) => Promise<boolean> | boolean;
let guard: NavigationGuard | null = null;
export function setNavigationGuard(next: NavigationGuard | null) {
  guard = next;
}
/** Asks before a page goes away with a text that only its dialog holds. */
let question: (() => Promise<boolean>) | null = null;
export function setLeaveQuestion(next: (() => Promise<boolean>) | null) {
  question = next;
}
/** The last location the page showed, so a refused history move can be undone. */
let shown = { href: location.href, state: history.state as unknown };
/** Only the latest navigation can commit after an asynchronous guard. */
let navigation = 0;
function track() {
  shown = { href: location.href, state: history.state as unknown };
}
/** The latest refusal restores the page even if an older history guard still waits. */
function refuse(current: number) {
  if (current !== navigation || location.href === shown.href) return;
  history.pushState(shown.state, "", shown.href);
  track();
}
/**
 * Runs the guard. A synchronous verdict keeps navigation synchronous. A
 * guard that fails keeps the current page, because the guard exists to
 * protect it. A full page load still leaves.
 */
function allowed(target: string): boolean | Promise<boolean> {
  const guarded = () => guard?.(target) ?? true;
  try {
    const verdict = question
      ? question().then((leaves) => leaves && guarded())
      : guarded();
    return typeof verdict === "boolean"
      ? verdict
      : verdict.catch((error: unknown) => {
          console.error("The navigation guard failed.", error);
          return false;
        });
  } catch (error) {
    console.error("The navigation guard failed.", error);
    return false;
  }
}
/**
 * Counts navigation requests, history moves included. A caller compares two
 * counts to learn whether something asked for another page in between.
 */
export function navigationCount(): number {
  return navigation;
}
/**
 * The same-origin path of a page to return to, or null. Only a path that
 * starts with one "/" is accepted: "//host" and "/\host" name another host,
 * and a scheme names another page entirely.
 */
export function returnPath(value: string): string | null {
  if (!value.startsWith("/") || /^\/[/\\]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, location.origin);
  } catch {
    return null;
  }
  if (url.origin !== location.origin) return null;
  // Dot segments can collapse "/a/..//host" into "//host", so the rule
  // applies again to the normalized path.
  if (/^\/[/\\]/.test(url.pathname)) return null;
  return url.pathname + url.search + url.hash;
}
export function onNavigate(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function emit(focusHeading: boolean, restoringHistory = false, again = false) {
  track();
  const route = currentRoute();
  for (const listener of listeners)
    listener(route, { focusHeading, restoringHistory, again });
}
export function navigate(
  href: string,
  options: { replace?: boolean; state?: unknown; again?: boolean } = {},
) {
  const url = new URL(href, location.href);
  if (url.origin !== location.origin) {
    location.assign(url.href);
    return;
  }
  const source = location.href;
  const current = ++navigation;
  const commit = () => {
    if (current !== navigation || location.href !== source) return;
    if (options.replace)
      history.replaceState(
        options.state ?? history.state,
        "",
        url.pathname + url.search + url.hash,
      );
    else
      history.pushState(
        options.state ?? null,
        "",
        url.pathname + url.search + url.hash,
      );
    // A page that reads itself again takes the focus only from its heading.
    const onHeading = document.activeElement?.matches("main h1") ?? false;
    emit(!options.again || onHeading, false, options.again);
  };
  const verdict = allowed(url.href);
  if (verdict === true) commit();
  else if (verdict === false) refuse(current);
  else
    void verdict.then((ok) => {
      if (ok) commit();
      else refuse(current);
    });
}
/** Updates the query string without a new history entry or a render. */
export function replaceQuery(params: URLSearchParams) {
  const url = new URL(location.href);
  url.search = params.toString();
  history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  track();
}
export function rememberState(patch: Record<string, unknown>) {
  history.replaceState(
    { ...(history.state ?? {}), ...patch },
    "",
    location.href,
  );
  track();
}
export function installRouter() {
  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest<HTMLAnchorElement>("a[href]");
    if (
      !anchor ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      anchor.hasAttribute("download") ||
      anchor.target
    )
      return;
    const url = new URL(anchor.href);
    if (url.origin !== location.origin) return;
    if (
      url.pathname === location.pathname &&
      url.search === location.search &&
      url.hash
    )
      return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  });
  window.addEventListener("popstate", () => {
    // The browser already moved. A refused move puts the shown page back.
    const target = location.href;
    const current = ++navigation;
    const settle = (ok: boolean) => {
      if (!ok) refuse(current);
      else if (current === navigation && location.href === target)
        emit(true, true);
    };
    const verdict = allowed(target);
    if (typeof verdict === "boolean") settle(verdict);
    else void verdict.then(settle);
  });
  track();
}
export const routes = {
  search: (query: string, language?: string) => {
    const params = new URLSearchParams();
    if (query) params.set("q", query);
    if (language) params.set("lang", language);
    return `/search${params.size ? `?${params}` : ""}`;
  },
  word: wordLink,
  definition: (id: string) => `/definition/${encodeURIComponent(id)}`,
  virtualDefinition: (descriptor: VirtualDescriptor, id = virtualDefinitionId(descriptor)) =>
    `/virtual-definition/${encodeURIComponent(id)}?${new URLSearchParams({ ...descriptor })}`,
  rafsi: (spelling: string) => `/rafsi/${encodeURIComponent(spelling)}`,
  identity: (key: string) => `/identity/${encodeURIComponent(key)}`,
  localIdentity: "/identity",
  trust: "/trust",
  outbox: "/outbox",
  preferences: "/preferences",
  about: "/about",
  recent: "/recent",
  source: "/about#source",
  add: "/new/meaning",
  revise: (id: string) => `/new/editor?revise=${encodeURIComponent(id)}`,
  claim: (spelling: string) => `/claim/${encodeURIComponent(spelling)}`,
};
