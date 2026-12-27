/** The recent submissions page. One request loads one part of the list. */
import type { App } from "../app/context.ts";
import { navigate, routes, type RenderContext, type Route } from "../app/router.ts";
import { identityLink } from "../components/attribution.ts";
import { api, RequestError } from "../data/api.ts";
import { button, checkbox, el, link } from "../lib/dom.ts";
import { eventId, hashId, identityId, languageTag } from "../model/types.ts";

const LIMIT = 65536;
const CURSOR = /^[0-9a-f]{64}\.([1-9][0-9]*)$/;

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
  snapshot: string;
  view: string;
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

function cursorNumber(value: string): number | null {
  const match = CURSOR.exec(value);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && String(number) === match[1] ? number : null;
}

function controls(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/** A signed spelling. The byte limit matches the record rules. */
function spelling(value: unknown, max: number): value is string {
  if (typeof value !== "string" || controls(value) || value !== value.trim()) return false;
  let normal = value;
  try {
    normal = value.normalize("NFC");
  } catch {
    return false;
  }
  if (normal !== value) return false;
  const size = new TextEncoder().encode(value).length;
  return size > 0 && size <= max;
}

function serverName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !controls(value);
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
    !serverName(value.server)
  )
    return null;
  const claim = kind === "rafsi";
  if (claim) {
    if (value.language !== null || !spelling(value.spelling, 256) || !spelling(value.rafsi, 64))
      return null;
  } else if (
    !languageTag(value.language) ||
    value.rafsi !== null ||
    !spelling(value.spelling, 256)
  )
    return null;
  seen.add(value.event);
  return {
    event: value.event,
    kind: kind as Kind,
    spelling: value.spelling as string,
    language: claim ? null : (value.language as string),
    rafsi: claim ? (value.rafsi as string) : null,
    issuer: value.issuer,
    status: status as Status,
    admitted_at: value.admitted_at,
    server: value.server,
  };
}

function parseAnswer(value: unknown): Answer | null {
  if (
    !record(value) ||
    !hashId(value.snapshot) ||
    !eventId(value.view) ||
    !Array.isArray(value.items) ||
    value.items.length > 20 ||
    !(value.next === null || (typeof value.next === "string" && cursorNumber(value.next) !== null))
  )
    return null;
  const seen = new Set<string>();
  const items: Item[] = [];
  for (const entry of value.items) {
    const item = parseItem(entry, seen);
    if (!item) return null;
    items.push(item);
  }
  return { snapshot: value.snapshot, view: value.view, items, next: value.next };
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

function renderItem(item: Item) {
  const when = stamp(item.admitted_at);
  const heading =
    item.kind === "rafsi"
      ? el(
          "p",
          { style: "overflow-wrap:anywhere" },
          link("Rafsi claim", routes.definition(item.event)),
          " ",
          link(el("bdi", { text: item.rafsi ?? "" }), routes.rafsi(item.rafsi ?? "")),
          " for ",
          link(el("bdi", { text: item.spelling }), routes.word(item.spelling)),
        )
      : el(
          "p",
          { style: "overflow-wrap:anywhere" },
          link(
            item.kind === "revision" ? "Revision" : "New definition",
            routes.definition(item.event),
          ),
          " ",
          link(
            el("bdi", { text: item.spelling }),
            routes.word(item.spelling, item.language ?? undefined),
          ),
          " ",
          el("span", { class: "meta", text: item.language ?? "" }),
        );
  return el(
    "article",
    { style: "overflow-wrap:anywhere" },
    heading,
    item.status === "active" ? null : el("p", { class: "meta", text: STATUS[item.status] }),
    el(
      "p",
      { class: "small" },
      "Signed by ",
      identityLink(item.issuer, undefined, { resolve: false }),
    ),
    el("p", { class: "small", text: `Seen ${when.day} ${when.clock} UTC` }),
    el(
      "details",
      { class: "disclosure" },
      el("summary", { text: "Receipt details" }),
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
  const list = el("div", { class: "stack" });
  const action = el("div");
  let generation = 0;
  let busyAppend = false;
  let flight: AbortController | null = null;
  let rows: Item[] = [];
  let bound: { snapshot: string; view: string } | null = null;

  const query = (after: string | null) => {
    const params = new URLSearchParams(route.params);
    params.delete("after");
    if (after) params.set("after", after);
    const text = params.toString();
    return text ? `?${text}` : "";
  };
  const focusLost = (previous: Element | null) => {
    if (!(previous instanceof HTMLElement) || previous.isConnected) return;
    const target = action.querySelector("button") ?? status.querySelector("button") ?? status;
    if (target instanceof HTMLElement) context.focus(target);
  };
  const fail = (after: string | null, previous: Element | null) => {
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
    focusLost(previous);
  };
  const changed = (previous: Element | null) => {
    rows = [];
    bound = null;
    list.replaceChildren();
    action.replaceChildren();
    status.replaceChildren(
      el("p", { text: "The list changed. Refresh to see the latest submissions." }),
      button("Refresh", () => {
        void load(null, "replace");
      }),
    );
    focusLost(previous);
  };
  const finish = (next: string | null, added: number, previous: Element | null) => {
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
    focusLost(previous);
  };

  async function load(after: string | null, mode: "replace" | "append") {
    if (mode === "append" && busyAppend) return;
    const token = ++generation;
    if (mode === "append") busyAppend = true;
    const previous = document.activeElement;
    flight?.abort();
    const local = new AbortController();
    flight = local;
    const signal = AbortSignal.any([context.signal, local.signal]);
    if (mode === "append") {
      const pressed = action.querySelector("button");
      if (pressed instanceof HTMLButtonElement) pressed.disabled = true;
    }
    status.replaceChildren(
      el("p", {
        text: mode === "append" ? "Loading older submissions…" : "Loading recent submissions…",
      }),
    );
    if (previous instanceof HTMLElement && !previous.isConnected) context.focus(status);
    try {
      const body = await api<unknown>(`/recent${query(after)}`, { signal }, LIMIT);
      if (!context.live() || token !== generation) return;
      const parsed = parseAnswer(body);
      if (!parsed) {
        fail(after, previous);
        return;
      }
      if (mode === "append") {
        const sent = after === null ? null : cursorNumber(after);
        const next = parsed.next === null ? null : cursorNumber(parsed.next);
        const seen = new Set(rows.map((row) => row.event));
        if (!bound || parsed.snapshot !== bound.snapshot || parsed.view !== bound.view) {
          changed(previous);
          return;
        }
        if (
          parsed.items.some((row) => seen.has(row.event)) ||
          (next !== null && (sent === null || next >= sent))
        ) {
          fail(after, previous);
          return;
        }
      }
      const nodes = parsed.items.map(renderItem);
      if (mode === "replace") {
        rows = parsed.items;
        list.replaceChildren(...nodes);
      } else {
        rows = rows.concat(parsed.items);
        list.append(...nodes);
      }
      bound = { snapshot: parsed.snapshot, view: parsed.view };
      finish(parsed.next, parsed.items.length, previous);
    } catch (error) {
      if (!context.live() || token !== generation) return;
      if (stopped(error, signal)) return;
      if (error instanceof RequestError && (error.status === 409 || error.status === 410))
        changed(previous);
      else fail(after, previous);
    } finally {
      if (token === generation) busyAppend = false;
    }
  }

  main.append(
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
  await load(null, "replace");
}
