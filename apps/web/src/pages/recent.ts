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
  const retired = route.params.get("retired") === "1";
  context.title("Recent submissions");
  main.className = "surface-search";
  const status = el("div", {
    class: "meta",
    role: "status",
    "aria-live": "polite",
    tabindex: "-1",
  });
  const list = el("div");
  const action = el("div");
  let generation = 0;
  let busyAppend = false;
  let flight: AbortController | null = null;
  let rows: Item[] = [];

  const query = (after: string | null) => {
    const params = new URLSearchParams();
    if (retired) params.set("retired", "1");
    if (after) params.set("after", after);
    const text = params.toString();
    return text ? `?${text}` : "";
  };
  let focusedBefore: Element | null = null;
  // The reader moved to another control during the wait. The page keeps that focus.
  const readerLeft = () => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active === document.body) return false;
    if (active === focusedBefore) return false;
    return !status.contains(active) && !action.contains(active);
  };
  const fail = (after: string | null, append: boolean) => {
    action.replaceChildren();
    status.replaceChildren(
      el("p", {
        text:
          after === null
            ? "Could not load recent submissions. Try again."
            : "Could not load older submissions. Try again.",
      }),
      button("Try again", () => {
        void load(after, after === null ? "replace" : "append");
      }),
    );
    const retry = status.querySelector("button");
    const target = retry instanceof HTMLElement ? retry : null;
    if (!target || (append && readerLeft())) return;
    if (append) context.focus(target, { preventScroll: true });
    else context.focus(target);
  };
  const finish = (
    next: string | null,
    added: number,
    first: HTMLElement | null,
    append: boolean,
    previous: Element | null,
  ) => {
    action.replaceChildren();
    if (rows.length === 0 && next === null)
      status.replaceChildren(el("p", { text: "No submissions match this filter." }));
    else if (added === 0 && next !== null)
      status.replaceChildren(
        el("p", { text: "No matching submissions in this part of the list." }),
      );
    else if (next === null) status.replaceChildren(el("p", { text: "End of the list." }));
    else status.replaceChildren();
    if (next !== null)
      action.append(
        button("Show older submissions", () => {
          void load(next, "append");
        }),
      );
    const fallback = action.querySelector("button") ?? status;
    const target = first ?? (fallback instanceof HTMLElement ? fallback : null);
    if (append) {
      if (target && !readerLeft()) context.focus(target, { preventScroll: true });
    } else if (
      target &&
      previous instanceof HTMLElement &&
      !previous.isConnected
    )
      context.focus(target);
  };

  async function load(after: string | null, mode: "replace" | "append") {
    if (mode === "append" && busyAppend) return;
    const token = ++generation;
    if (mode === "append") busyAppend = true;
    const previous = document.activeElement;
    focusedBefore = previous;
    const append = mode === "append";
    flight?.abort();
    const local = new AbortController();
    flight = local;
    const signal = AbortSignal.any([context.signal, local.signal]);
    if (append) {
      const pressed = action.querySelector("button");
      if (pressed instanceof HTMLButtonElement) pressed.disabled = true;
    }
    status.replaceChildren(
      el("p", {
        text: append ? "Loading older submissions…" : "Loading recent submissions…",
      }),
    );
    if (!append && previous instanceof HTMLElement && !previous.isConnected)
      context.focus(status);
    try {
      const body = await api<unknown>(`/recent${query(after)}`, { signal }, LIMIT);
      if (!context.live() || token !== generation) return;
      const parsed = parseAnswer(body);
      if (!parsed) {
        fail(after, append);
        return;
      }
      if (append) {
        const sent = after === null ? null : listNumber(after);
        const next = parsed.next === null ? null : listNumber(parsed.next);
        const seen = new Set(rows.map((row) => row.event));
        if (
          sent === null ||
          parsed.items.some((row) => seen.has(row.event)) ||
          (next !== null && next >= sent)
        ) {
          fail(after, append);
          return;
        }
      }
      const nodes = parsed.items.map(renderItem);
      if (append) {
        rows = rows.concat(parsed.items);
        list.append(...nodes);
      } else {
        rows = parsed.items;
        list.replaceChildren(...nodes);
      }
      finish(parsed.next, parsed.items.length, nodes[0] ?? null, append, previous);
    } catch (error) {
      if (!context.live() || token !== generation) return;
      if (stopped(error, signal)) return;
      fail(after, append);
    } finally {
      if (token === generation) busyAppend = false;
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
    el(
      "div",
      { style: "display:flex;flex-wrap:wrap;gap:12px;align-items:center" },
      checkbox("Include retired results", retired, (on) => {
        navigate(on ? "/recent?retired=1" : "/recent");
      }),
      button("Refresh", () => {
        void load(null, "replace");
      }),
    ),
    list,
    status,
    action,
  );
  main.append(column);
  await load(null, "replace");
}
