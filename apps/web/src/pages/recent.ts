/** The recent submissions page. One request loads one part of the list. */
import type { App } from "../app/context.ts";
import { navigate, routes, type RenderContext, type Route } from "../app/router.ts";
import { identityLink } from "../components/attribution.ts";
import { api } from "../data/api.ts";
import { button, checkbox, disclosure, el, link } from "../lib/dom.ts";
import { eventId, identityId, languageTag } from "../model/types.ts";

const LIMIT = 65536;
const LIST_NUMBER = /^[1-9][0-9]*$/;

type Kind = "definition" | "revision" | "rafsi";
type Status = "active" | "deprecated" | "conflicted" | "uncertain" | "unavailable";

interface Item {
  event: string;
  kind: Kind;
  spelling: string;
  language: string | null;
  rafsi: string | null;
  issuer: string;
  status: Status;
  admitted_at: number;
  server: string;
}

interface Answer {
  items: Item[];
  next: string | null;
}

const STATUS: Record<Exclude<Status, "active">, string> = {
  deprecated: "Retired",
  conflicted: "Status conflict",
  uncertain: "Status uncertain",
  unavailable: "Status unavailable",
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listNumber(value: string): number | null {
  if (!LIST_NUMBER.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

function text(value: unknown): value is string {
  return typeof value === "string";
}

function parseItem(value: unknown, seen: Set<string>): Item | null {
  if (!record(value)) return null;
  const { kind, status } = value;
  if (
    !eventId(value.event) ||
    seen.has(value.event) ||
    (kind !== "definition" && kind !== "revision" && kind !== "rafsi") ||
    (status !== "active" &&
      status !== "deprecated" &&
      status !== "conflicted" &&
      status !== "uncertain" &&
      status !== "unavailable") ||
    !identityId(value.issuer) ||
    typeof value.admitted_at !== "number" ||
    !Number.isSafeInteger(value.admitted_at) ||
    value.admitted_at < 0 ||
    !text(value.server) ||
    !text(value.spelling)
  )
    return null;
  const claim = kind === "rafsi";
  let language: string | null = null;
  let rafsi: string | null = null;
  if (claim) {
    if (value.language !== null || !text(value.rafsi)) return null;
    rafsi = value.rafsi;
  } else if (!languageTag(value.language) || value.rafsi !== null) return null;
  else language = value.language;
  seen.add(value.event);
  return {
    event: value.event,
    kind,
    spelling: value.spelling,
    language,
    rafsi,
    issuer: value.issuer,
    status,
    admitted_at: value.admitted_at,
    server: value.server,
  };
}

function parseAnswer(value: unknown): Answer | null {
  if (
    !record(value) ||
    !Array.isArray(value.items) ||
    value.items.length > 20 ||
    !(value.next === null || (typeof value.next === "string" && listNumber(value.next) !== null))
  )
    return null;
  const seen = new Set<string>();
  const items: Item[] = [];
  for (const entry of value.items) {
    const item = parseItem(entry, seen);
    if (!item) return null;
    items.push(item);
  }
  return { items, next: typeof value.next === "string" ? value.next : null };
}

function pad(value: number, width = 2) {
  return String(value).padStart(width, "0");
}

function stamp(ms: number) {
  const date = new Date(ms);
  const day = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  const clock = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  const seconds = `${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}`;
  return { day, clock, seconds };
}

function stopped(error: unknown, signal: AbortSignal) {
  const name =
    typeof error === "object" && error !== null ? (error as { name?: string }).name : "";
  return signal.aborted || name === "AbortError";
}

function wordLink(spelling: string, language?: string) {
  return link(el("bdi", { text: spelling }), routes.word(spelling, language), {
    lang: "jbo",
  });
}

function renderItem(item: Item) {
  const when = stamp(item.admitted_at);
  const heading =
    item.kind === "rafsi"
      ? el(
          "p",
          { style: "overflow-wrap:anywhere" },
          link("Rafsi claim", routes.definition(item.event)),
          " ",
          link(el("bdi", { text: item.rafsi ?? "" }), routes.rafsi(item.rafsi ?? ""), {
            lang: "jbo",
          }),
          " for ",
          wordLink(item.spelling),
        )
      : el(
          "p",
          { style: "overflow-wrap:anywhere" },
          link(
            item.kind === "revision" ? "Revision" : "New definition",
            routes.definition(item.event),
          ),
          " ",
          wordLink(item.spelling, item.language ?? undefined),
          " ",
          el("span", { class: "meta", text: item.language ?? "" }),
        );
  return el(
    "article",
    { class: "hit", tabindex: "-1", style: "overflow-wrap:anywhere" },
    heading,
    item.status === "active" ? null : el("p", { class: "meta", text: STATUS[item.status] }),
    el(
      "p",
      { class: "small" },
      "Signed by ",
      identityLink(item.issuer, undefined, { resolve: false }),
    ),
    el("p", { class: "small", text: `Seen ${when.day} ${when.clock} UTC` }),
    disclosure("Receipt details", () =>
      el(
        "p",
        { class: "small", style: "overflow-wrap:anywhere" },
        "Received by ",
        el("bdi", { text: item.server }),
        ` at ${when.day} ${when.clock}:${when.seconds} UTC.`,
      ),
    ),
  );
}

export async function recentPage(route: Route, context: RenderContext, _app: App) {
  const { main } = context;
  const filters = [
    ["retired", "Include retired results"],
    ["new", "New words"],
    ["unreviewed", "Not yet reviewed by others"],
  ] as const;
  const enabled = filters.filter(([name]) => route.params.get(name) === "1");
  context.title("Recent submissions");
  main.className = "surface-search";
  const above = el("div", { class: "meta", role: "status", "aria-live": "polite" });
  const below = el("div", {
    class: "meta recent-pagination",
    role: "status",
    "aria-live": "polite",
  });
  const list = el("div");
  let generation = 0;
  let busyAppend = false;
  let flight: AbortController | null = null;
  let pressed: HTMLElement | null = null;
  /** Takes away the loading state of the request in flight. */
  let stopWaiting = () => {};
  const shown = new Set<string>();

  const query = (after: string | null) => {
    const params = new URLSearchParams();
    for (const [name] of enabled) params.set(name, "1");
    if (after) params.set("after", after);
    const text = params.toString();
    return text ? `?${text}` : "";
  };
  const note = (node: EventTarget | null) => {
    pressed = node instanceof HTMLElement && document.activeElement === node ? node : null;
  };
  const moved = () => {
    const active = document.activeElement;
    const keep =
      pressed !== null &&
      (active === pressed || !(active instanceof Element) || active === document.body);
    pressed = null;
    return keep;
  };
  const fail = (after: string | null) => {
    const keep = moved();
    const again = button("Try again", (event) => {
      note(event.currentTarget);
      void load(after, after === null ? "replace" : "append");
    });
    const message = el("p", {
      text:
        after === null
          ? "Could not load recent submissions. Try again."
          : "Could not load older submissions. Try again.",
    });
    const host = after === null ? above : below;
    if (after === null) host.replaceChildren(message, again);
    else host.replaceChildren(again, message);
    if (keep) context.focus(again, { preventScroll: true });
  };
  const finish = (
    next: string | null,
    added: number,
    first: HTMLElement | null,
    none: boolean,
  ) => {
    const keep = moved();
    const empty = shown.size === 0 && next === null;
    const gap = added === 0 && next !== null;
    const notice = el("p", {
      text: empty
        ? none
          ? "There are no submissions yet."
          : "No submissions match this filter."
        : gap
          ? "No matching submissions in this part of the list."
          : "End of the list.",
    });
    if (empty) above.replaceChildren(notice);
    else above.replaceChildren();
    if (!empty && (gap || next === null)) below.replaceChildren(notice);
    else below.replaceChildren();
    const older =
      next === null
        ? null
        : button("Show older submissions", (event) => {
            note(event.currentTarget);
            void load(next, "append");
          });
    if (older) below.append(older);
    const target = first ?? older;
    if (!target) notice.tabIndex = -1;
    if (keep) context.focus(target ?? notice, { preventScroll: true });
  };

  async function load(after: string | null, mode: "replace" | "append") {
    if (mode === "append" && busyAppend) return;
    const token = ++generation;
    const append = mode === "append";
    const priorBottomHeight = append ? below.offsetHeight : 0;
    busyAppend = append;
    flight?.abort();
    stopWaiting();
    const local = new AbortController();
    flight = local;
    const signal = AbortSignal.any([context.signal, local.signal]);
    const host = append ? below : above;
    const before = [...host.childNodes];
    const control = below.querySelector("button");
    stopWaiting = () => {
      host.replaceChildren(...before);
      if (append && control) control.disabled = false;
    };
    if (append) {
      if (control) control.disabled = true;
      const loading = el("p", { text: "Loading older submissions…" });
      const prior = below.querySelector("p");
      if (prior) prior.replaceWith(loading);
      else below.append(loading);
    } else above.replaceChildren(el("p", { text: "Loading recent submissions…" }));
    try {
      const body = await api<unknown>(`/recent${query(after)}`, { signal }, LIMIT);
      if (!context.live() || token !== generation) return;
      const parsed = parseAnswer(body);
      if (!parsed) {
        fail(after);
        return;
      }
      if (append) {
        const sent = after === null ? null : listNumber(after);
        const next = parsed.next === null ? null : listNumber(parsed.next);
        if (
          sent === null ||
          parsed.items.some((row) => shown.has(row.event)) ||
          (next !== null && next >= sent)
        ) {
          fail(after);
          return;
        }
      }
      // Retired entries alone also give an empty list without the box.
      const all =
        enabled.length === 0 &&
        (!append || !shown.size) &&
        !parsed.items.length &&
        parsed.next === null
          ? await api<unknown>("/recent?retired=1", { signal }, LIMIT)
              .then(parseAnswer)
              .catch(() => null)
          : undefined;
      const none = !!all && !all.items.length && all.next === null;
      if (!context.live() || token !== generation) return;
      const nodes = parsed.items.map(renderItem);
      if (append) list.append(...nodes);
      else {
        if (all !== null) context.closeReadNotice?.();
        shown.clear();
        list.replaceChildren(...nodes);
      }
      for (const row of parsed.items) shown.add(row.event);
      // Keep the reading place when the last page replaces the older button.
      below.style.setProperty(
        "--recent-pagination-height",
        append && shown.size && !nodes.length && parsed.next === null
          ? `${priorBottomHeight}px`
          : "",
      );
      finish(parsed.next, parsed.items.length, nodes[0] ?? null, none);
    } catch (error) {
      if (!context.live() || token !== generation) return;
      if (stopped(error, signal)) return;
      fail(after);
    } finally {
      if (token === generation) {
        busyAppend = false;
        stopWaiting = () => {};
      }
    }
  }

  const column = el("div", { class: "stack" });
  column.append(
    el("h1", { class: "page", text: "Recent submissions" }),
    el("p", {
      text: "This list shows new definitions, revisions and rafsi claims in all languages. The newest arrivals appear first.",
    }),
    el("p", {
      text: "Seen shows when this server first accepted the record. The list does not use a date from the author. Bulk loads do not appear here.",
    }),
    el("p", { text: "New submissions can take time to appear." }),
    el("p", { text: "A word is new if this server had no definition of it before." }),
    el(
      "div",
      { style: "display:flex;flex-wrap:wrap;gap:12px;align-items:center" },
      ...filters.map(([name, label]) =>
        checkbox(label, route.params.get(name) === "1", (on) => {
          const params = new URLSearchParams(route.params);
          if (on) params.set(name, "1");
          else params.delete(name);
          const query = params.toString();
          navigate(query ? `/recent?${query}` : "/recent");
        }),
      ),
      button("Refresh", () => {
        void load(null, "replace");
      }),
    ),
    above,
    list,
    below,
  );
  main.append(column);
  await load(null, "replace");
}
