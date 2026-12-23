// The test rig of the delivery engine. It has a store in memory with write and
// read faults, a server with its own truth for each record and recipient, a
// clock that the test moves, and a reload.
//
// The transport checks each request against facts that the rig collects
// itself. It never asks the engine. A broken rule fails the test at its end.
// A test that breaks a rule on purpose takes it out of `violations`. The rules:
//
// - No request goes to a recipient whose outcome is not saved.
// - A POST has a send mark that its own attempt saved. No mark serves twice.
// - No request follows an acceptance that arrived in this tab.
// - No POST of a later record goes out while an earlier record of its group
//   has an unsaved outcome at that recipient. An acceptance does not hold it.
// - One explicit action makes at most one attempt for each recipient.
// - No automatic request goes out before the latest Retry-After deadline.
// - No automatic attempt starts while the browser is offline.
// - No automatic POST goes out after Stop reported success.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import type {
  LocalStore,
  OutboxItem,
  PeerDelivery,
} from "../../src/data/store.ts";
import type { Envelope, Receipt, Transport } from "../../src/model/types.ts";
import type { Session } from "../../src/app/session.ts";

/** The connection that the browser reports. */
export const nav = { onLine: true };
const PAGE_ORIGIN = "http://peer.test";
Object.defineProperties(globalThis, {
  location: { value: { origin: PAGE_ORIGIN, host: "peer.test" } },
  history: { value: { state: null } },
  navigator: { value: nav },
});

export const core = await import("../../../../packages/core/src/index.ts");
export const { DeliveryEngine, storedEnvelopeHash } =
  await import("../../src/data/delivery.ts");
const { outboxItem } = await import("../../src/data/lifecycle.ts");
const { defaultPreferences } = await import("../../src/data/store.ts");
const graph = await import("../../src/data/outbox-graph.ts");
const { Signer } = await import("../../src/app/actions.ts");
type Engine = InstanceType<typeof DeliveryEngine>;

const repository = (path: string) =>
  readFile(new URL(`../../../../${path}`, import.meta.url));
await core.initializeCore(
  await repository("packages/core/generated/jvc_runtime_bg.wasm"),
);

// ---------------------------------------------------------------------------
// Records, receipts and answers.

/** One record with two valid signatures. The rig signs none of its own. */
export const variants = JSON.parse(
  String(
    await repository("packages/service/test/fixtures/signature-variants.json"),
  ),
) as Transport[];
export const canonical = (envelope: unknown) =>
  core.canonicalize(core.utf8(JSON.stringify(envelope)));
export const variantBytes = canonical(variants[0].envelope);
export const variantHash = core.contentHash(core.utf8(variantBytes));

export const profile = (seed: number, previous: string[] = [], nonce = "1") =>
  core.createEvent(
    new Uint8Array(32).fill(seed),
    previous,
    nonce.repeat(32),
    { kind: "identity.profile" },
    { name: `Record ${seed}`, bio: [], links: [] },
  );
/** The address of a recipient. "self" is the server of the page. */
export const originOf = (peer: string) =>
  peer === "self" ? PAGE_ORIGIN : `http://${peer}.test`;
/** A saved row. `saved` replaces fields of single recipients. */
export function rowFor(
  transport: Transport,
  peers: string[] = ["self"],
  group = "g",
  order = 0,
  saved: Record<string, Partial<PeerDelivery>> = {},
): OutboxItem {
  const row = outboxItem(
    transport,
    group,
    order,
    Object.fromEntries(
      peers.map((id) => [
        id,
        { origin: originOf(id), base: "/api/v1", label: id },
      ]),
    ),
  );
  for (const [peer, values] of Object.entries(saved))
    Object.assign(row.peers[peer], values);
  return row;
}
/** A recipient after a POST whose answer was lost. */
export const SENT = {
  state: "unknown",
  attempts: 1,
  nextAttempt: 0,
  failure: "server",
  sendAttempt: "older",
  sendStarted: 1,
  attempt: "older",
} as const;
export const REFUSED = {
  state: "refused",
  attempts: 1,
  nextAttempt: null,
  failure: "refused",
  attempt: "older",
} as const;
export const VERIFYING = { ...SENT, verifyReceipt: true } as const;

export function receiptFor(
  row: OutboxItem,
  over: Partial<Receipt> = {},
): Receipt {
  const body = (JSON.parse(row.transport) as Transport).envelope.header.content;
  return {
    id: row.id,
    admission: "accepted",
    interpretation: "effective",
    body_status: body ? "present" : "none",
    body_hash: body?.hash ?? null,
    envelope_hash: storedEnvelopeHash(row.transport),
    cursor: "x.1",
    snapshot: null,
    view: "jve1:" + "a".repeat(64),
    reasons: [],
    ...over,
  } as Receipt;
}
const wait = (retryAfter?: string): HeadersInit =>
  retryAfter === undefined ? {} : { "retry-after": retryAfter };
export const json = (status: number, value: unknown, retryAfter?: string) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...wait(retryAfter) },
  });
export const notFound = () => json(404, { message: "Not found" });
/** An answer whose headers arrive and whose body then breaks off. */
export const brokenBody = (status = 200, retryAfter?: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(new TypeError("interrupted"));
      },
    }),
    { status, headers: wait(retryAfter) },
  );

const quota = () =>
  new DOMException("Test storage quota.", "QuotaExceededError");
/** True for the first `count` calls. */
export const first = (count: number) => () => count-- > 0;
/** True for one call only. */
export const nth = (index: number) => () => --index === 0;
export function barrier() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** Reads a Retry-After header without the code under test. */
function observedDeadline(header: string | null, now: number): number | null {
  if (!header) return null;
  if (/^\d+$/.test(header)) {
    const at = now + Number(header) * 1000;
    return Number.isSafeInteger(at) ? at : null;
  }
  const time = "(\\d{2}):(\\d{2}):(\\d{2})";
  const read = (pattern: string) => new RegExp(`^${pattern}$`).exec(header);
  let parts = read(
    `[A-Z][a-z]{2}, (\\d{2}) ([A-Z][a-z]{2}) (\\d{4}) ${time} GMT`,
  )?.slice(1);
  const short = read(
    `[A-Z][a-z]+, (\\d{2})-([A-Z][a-z]{2})-(\\d{2}) ${time} GMT`,
  )?.slice(1);
  const asctime = read(
    `[A-Z][a-z]{2} ([A-Z][a-z]{2}) ([ \\d]\\d) ${time} (\\d{4})`,
  )?.slice(1);
  parts ??= short;
  if (asctime) {
    const [month, day, hour, minute, second, year] = asctime;
    parts = [day, month, year, hour, minute, second];
  }
  if (!parts) return null;
  const month = "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(parts[1]) / 3;
  const [day, , year, hour, minute, second] = parts.map(Number);
  if (month < 0 || hour > 23 || minute > 59 || second > 59) return null;
  const inYear = (full: number) => {
    const at = new Date(0);
    at.setUTCHours(hour, minute, second);
    at.setUTCFullYear(full, month, day);
    return at;
  };
  let at = inYear(year);
  if (short) {
    // A year of two digits is at most 50 years ahead.
    const limit = new Date(now);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    const century = Math.floor(limit.getUTCFullYear() / 100) * 100;
    at = inYear(century + year);
    if (at > limit) at = inYear(century + year - 100);
  }
  return at.getUTCMonth() === month && at.getUTCDate() === day
    ? at.getTime()
    : null;
}

// ---------------------------------------------------------------------------
// The rig.

export type Kind = "post" | "receipt" | "envelope";
/** One request. `at` counts milliseconds from the start of the test. */
export type Request = {
  peer: string;
  kind: Kind;
  id: string;
  at: number;
  online: boolean;
};
export type Answer = () => Response | Promise<Response>;
/** What the server knows about one record, and how it answers. */
export type ServerPair = {
  holds: "none" | "header" | "full";
  refuse: boolean;
  /** The server keeps the other signature of the stored record. */
  variant: boolean;
  /** Answers that replace the next default answers. */
  script: Partial<Record<Kind, Answer[]>>;
  /** How long each request of a kind stays open. */
  hold: Partial<Record<Kind, number>>;
};
/** One explicit action: what it can contact, and the requests it made. */
type Action = { allowed: Set<string>; made: Map<string, Set<Kind>> };

export const pair = (id: string, peer: string) => `${id}|${peer}`;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Closes the page of the last rig. A test can use one rig after another. */
let closePage = () => {};

export function rig(t: TestContext, options: { now?: number } = {}) {
  closePage();
  nav.onLine = true;
  t.after(() => {
    nav.onLine = true;
    assert.deepEqual(violations, [], `the requests were ${trace()}`);
  });
  const start = options.now ?? 10_000;
  const at = () => Date.now() - start;
  /** A new page starts with no timer and no listener of an older page. */
  const clearPage = (now: number) => {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: new EventTarget() },
      document: { configurable: true, value: new EventTarget() },
    });
  };
  clearPage(start);

  const records = new Map<string, OutboxItem>();
  const heads = new Map<string, string[]>();
  const history: Envelope[] = [];
  /** Each record as it was signed. The server knows it after a Discard too. */
  const signed = new Map<string, OutboxItem>();
  const servers = new Map<string, ServerPair>();
  const requests: Request[] = [];
  const violations: string[] = [];
  const writes: { id: string; next: OutboxItem; failed: boolean }[] = [];
  const reads = { list: 0, get: 0 };
  // Facts of the open tab. A reload loses them.
  const unsaved = new Map<string, PeerDelivery>();
  const deadlines = new Map<string, number>();
  const accepted = new Set<string>();
  /** Receipts that name the other signature. Its bytes complete the proof. */
  const named = new Set<string>();
  // Facts that a reload keeps.
  const marks = new Map<string, "saved" | "used">();
  const stopped = new Set<string>();
  const actions = new AsyncLocalStorage<Action>();
  let activity = 0;

  const control = {
    /** Answers every request instead of the server. */
    respond: undefined as
      | ((request: Request) => Response | Promise<Response>)
      | undefined,
    /** Fails a write by the row that it would save. */
    failWrite: (_id: string, _next: OutboxItem): boolean => false,
    /** Fails the save of an outcome, or of a send mark. */
    failOutcome: (_id: string, _peer: string, _next: PeerDelivery): boolean =>
      false,
    failMark: (_id: string, _peer: string): boolean => false,
    failRead: (_id: string): boolean => false,
    failList: (): boolean => false,
    beforeMerge: async (_id: string): Promise<void> => {},
    observeMerge: (
      _next: OutboxItem,
      _merge: (row: OutboxItem) => OutboxItem,
    ): void => {},
  };

  /** Rows of the same group that go before a row. */
  const earlierThan = (row: OutboxItem) =>
    [...records.values()].filter(
      (other) => other.group === row.group && other.order < row.order,
    );
  const server = (id: string, peer: string): ServerPair => {
    const key = pair(id, peer);
    let known = servers.get(key);
    if (!known)
      servers.set(
        key,
        (known = {
          holds: "none",
          refuse: false,
          variant: false,
          script: {},
          hold: {},
        }),
      );
    return known;
  };
  function serverAnswer({ id, peer, kind }: Request): ReturnType<Answer> {
    const known = server(id, peer);
    const scripted = known.script[kind]?.shift();
    if (scripted) return scripted();
    if (kind === "envelope") return new Response(variantBytes);
    if (kind === "post") {
      if (known.refuse)
        return json(422, { code: "refused", message: "Refused" });
      known.holds = "full";
    }
    if (known.holds === "none" && !known.refuse) return notFound();
    return json(
      kind === "post" ? 201 : 200,
      receiptFor(signed.get(id)!, {
        ...(known.variant ? { envelope_hash: variantHash } : {}),
        ...(known.holds === "header"
          ? { body_status: "missing", body_hash: null }
          : known.holds === "none"
            ? { admission: "refused", reasons: ["test"] }
            : {}),
      }),
    );
  }

  /** Checks one request against the facts that the rig collected. */
  function guard(request: Request, body: unknown) {
    const { id, peer, kind, online } = request;
    const key = pair(id, peer);
    const row = records.get(id);
    const broken = (rule: string) =>
      violations.push(`${at()}: ${kind} to ${peer} ${rule}`);
    const action = actions.getStore();
    const explicit = action?.allowed.has(key) === true;
    if (unsaved.has(key)) broken("while its outcome is not saved");
    if (accepted.has(key)) broken("after an acceptance arrived");
    if (!explicit && (deadlines.get(key) ?? 0) > Date.now())
      broken("before the server's Retry-After deadline");
    if (explicit) {
      const made = action!.made.get(key) ?? new Set();
      action!.made.set(key, made);
      if (made.has(kind) || (kind === "receipt" && made.size))
        broken("in a second attempt of one action");
      made.add(kind);
    }
    if (!explicit && !online && kind !== "envelope") {
      // An attempt that started with a connection can finish without it.
      const last = requests.findLast(
        (other) => other !== request && other.id === id && other.peer === peer,
      );
      if (kind === "receipt" || last?.kind === "post" || !last?.online)
        broken("while the browser is offline");
    }
    if (kind !== "post") return;
    assert.equal(body, row?.transport, "a POST sends the stored bytes");
    const mark = `${key}|${row!.peers[peer].sendAttempt}`;
    if (marks.get(mark) !== "saved") broken("without its own committed mark");
    marks.set(mark, "used");
    if (!explicit && stopped.has(id)) broken("after Stop resolved");
    for (const earlier of earlierThan(row!)) {
      const outcome = unsaved.get(pair(earlier.id, peer));
      if (outcome && outcome.state !== "accepted" && !earlier.stopped)
        broken("before an earlier record's outcome is saved");
    }
  }
  /** Records an answer that proves acceptance, without the code under test. */
  async function observe({ id, peer, kind }: Request, response: Response) {
    const text = await response.text();
    const key = pair(id, peer);
    if (kind === "envelope") {
      if (named.has(key) && text === variantBytes) accepted.add(key);
      return;
    }
    const proof = receiptFor(signed.get(id)!);
    const receipt = JSON.parse(text) as Receipt;
    if (
      !response.ok ||
      !["accepted", "duplicate"].includes(receipt.admission) ||
      receipt.id !== proof.id ||
      receipt.body_status !== proof.body_status ||
      receipt.body_hash !== proof.body_hash
    )
      return;
    if (receipt.envelope_hash === proof.envelope_hash) accepted.add(key);
    else if (receipt.envelope_hash === variantHash) named.add(key);
  }

  /** One open page. A closed page gets no further answer. */
  function openTab() {
    const tab = { open: true };
    const alive = async <T>(work: Promise<T>): Promise<T> => {
      try {
        return await work;
      } finally {
        activity++;
        if (!tab.open) await new Promise(() => {});
      }
    };
    /** A transaction runs in a later task, and its commit in another one. */
    const transaction = <T>(run: () => T): Promise<T> =>
      alive(
        (async () => {
          activity++;
          await turn();
          if (!tab.open) return undefined as T;
          try {
            return run();
          } finally {
            await turn();
          }
        })(),
      );
    const fetch = (url: string, init?: RequestInit) => {
      const { hostname, pathname } = new URL(url);
      const kind: Kind =
        init?.method === "POST"
          ? "post"
          : pathname.includes("/receipts/")
            ? "receipt"
            : "envelope";
      const id =
        kind === "post"
          ? (JSON.parse(init!.body as string) as Transport).envelope.id
          : decodeURIComponent(pathname.split("/").at(-1)!);
      const host = hostname.replace(/\.test$/, "");
      const peer = host === "peer" ? "self" : host;
      const request = { peer, kind, id, at: at(), online: nav.onLine };
      if (!signed.has(id)) signed.set(id, records.get(id)!);
      requests.push(request);
      activity++;
      guard(request, init?.body);
      return alive(
        (async () => {
          const held = server(id, peer).hold[kind];
          if (held) await new Promise((resolve) => setTimeout(resolve, held));
          await turn();
          let response: Response;
          try {
            response = await (control.respond ?? serverAnswer)(request);
          } catch (error) {
            // A lost connection is a TypeError. All else is a broken script.
            if (!(error instanceof TypeError))
              violations.push(`the answer failed: ${error}`);
            throw error;
          }
          if (!tab.open) return response;
          const deadline = observedDeadline(
            response.headers.get("retry-after"),
            Date.now(),
          );
          const key = pair(id, peer);
          if (deadline !== null)
            deadlines.set(key, Math.max(deadlines.get(key) ?? 0, deadline));
          void observe(request, response.clone()).catch(() => {});
          return response;
        })(),
      );
    };
    const copy = <T>(value: T): T => structuredClone(value);
    const store = {
      get: (table: string, id: string) =>
        transaction<unknown>(() => {
          if (table === "heads") return copy(heads.get(id));
          if (table !== "outbox") return undefined;
          reads.get++;
          if (control.failRead(id)) throw quota();
          return copy(records.get(id));
        }),
      list: (table = "outbox") =>
        transaction<unknown[]>(() => {
          if (table === "ownhistory") return copy(history);
          if (table !== "outbox") return [];
          reads.list++;
          if (control.failList()) throw quota();
          return copy([...records.values()]);
        }),
      queueGroup: (rows: OutboxItem[]) =>
        transaction(() => {
          for (const row of rows) add(copy(row));
          const known = graph.ownGraph(
            [...records.values()],
            history,
            rows[0].identity,
          );
          heads.set(rows[0].identity, graph.remainingHeads(known, []));
        }),
      mergeOutbox: async (
        id: string,
        merge: (row: OutboxItem, group: OutboxItem[]) => OutboxItem,
        predecessors: readonly string[] = [],
      ) => {
        await control.beforeMerge(id);
        return transaction(() => {
          const stored = records.get(id);
          if (!stored) return undefined;
          const current = copy(stored);
          const earlier = earlierThan(current)
            .filter((row) => predecessors.includes(row.id))
            .map(copy);
          const next = merge(current, earlier);
          control.observeMerge(next, (row) => merge(row, earlier));
          // A transaction that changes nothing writes nothing.
          if (next === current) return current;
          save(id, current, copy(next));
          return next;
        });
      },
      discardOutbox: (id: string) =>
        transaction(() => {
          const row = records.get(id);
          if (!row)
            throw new Error(
              "This record is no longer in this browser's outbox.",
            );
          if (Object.values(row.peers).every((p) => p.state === "accepted"))
            throw new Error("This record was delivered to every recipient.");
          if (graph.requiresLifecycleDelivery(row))
            throw new Error("This lifecycle record must be delivered.");
          if (!row.stopped)
            throw new Error("Stop retrying before you discard this record.");
          const known = graph.ownGraph(
            [...records.values()],
            history,
            row.identity,
          );
          if (graph.hasOwnDependent(known, id))
            throw new Error("Later records depend on this record.");
          records.delete(id);
        }),
    };
    const engine = explicitActions(
      new DeliveryEngine(store as unknown as LocalStore),
    );
    return { tab, store, engine, fetch };
  }
  /** Saves a row, or fails and remembers the outcome that is not saved. */
  function save(id: string, before: OutboxItem, next: OutboxItem) {
    const changed = Object.entries(next.peers).filter(
      ([peer, after]) =>
        JSON.stringify(after) !== JSON.stringify(before.peers[peer]),
    );
    const isMark = ([peer, after]: [string, PeerDelivery]) =>
      after.sendAttempt !== undefined &&
      after.sendAttempt !== before.peers[peer]?.sendAttempt;
    const outcomes = changed.filter(
      ([peer, after]) =>
        after.attempt !== undefined &&
        after.attempt !== before.peers[peer]?.attempt,
    );
    const failed =
      control.failWrite(id, next) ||
      changed.some(
        (entry) => isMark(entry) && control.failMark(id, entry[0]),
      ) ||
      outcomes.some(([peer, after]) => control.failOutcome(id, peer, after));
    writes.push({ id, next, failed });
    if (failed) {
      for (const [peer, after] of outcomes) unsaved.set(pair(id, peer), after);
      throw quota();
    }
    records.set(id, next);
    if (!next.stopped) stopped.delete(id);
    for (const entry of changed)
      if (isMark(entry))
        marks.set(`${pair(id, entry[0])}|${entry[1].sendAttempt}`, "saved");
    for (const [peer, after] of outcomes)
      if (unsaved.get(pair(id, peer))?.attempt === after.attempt)
        unsaved.delete(pair(id, peer));
  }

  /** Names the requests of explicit actions, so the guards can tell them. */
  function explicitActions(engine: Engine): Engine {
    const { tryNow, resume, deliver, deliverGroup, stop } = engine;
    engine.tryNow = (id) => explicitly([id], () => tryNow.call(engine, id));
    engine.resume = (id) => explicitly([id], () => resume.call(engine, id));
    engine.deliver = (id, explicit, ...rest) => {
      const run = () => deliver.call(engine, id, explicit, ...rest);
      return explicit ? explicitly([id], run) : run();
    };
    engine.deliverGroup = (rows, ...rest) =>
      explicitly(
        rows.map(({ id }) => id),
        () => deliverGroup.call(engine, rows, ...rest),
      );
    engine.stop = async (id) => {
      await stop.call(engine, id);
      stopped.add(id);
    };
    return engine;
  }
  /** Runs an explicit action for records and the earlier records of each. */
  async function explicitly<T>(ids: string[], run: () => Promise<T>) {
    const allowed = new Set<string>();
    for (const id of ids) {
      const row = records.get(id);
      if (!row) continue;
      for (const { id } of [row, ...earlierThan(row)])
        for (const peer of Object.keys(row.peers)) allowed.add(pair(id, peer));
    }
    try {
      return await actions.run({ allowed, made: new Map() }, run);
    } finally {
      // Later automatic work can inherit this context. It gets no permission.
      allowed.clear();
    }
  }

  let page = openTab();
  closePage = () => {
    page.tab.open = false;
  };
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) =>
    page.fetch(url, init),
  );
  function add<T extends OutboxItem[]>(...rows: T): T {
    for (const row of rows) {
      records.set(row.id, row);
      signed.set(row.id, row);
    }
    return rows;
  }
  const trace = () =>
    requests
      .map((r) => `${r.at}:${r.peer}:${r.kind}:${r.id.slice(5, 9)}`)
      .join(" ");
  const main = () => signed.keys().next().value!;
  /** Lets all work settle. Open requests and barriers stay open. */
  async function flush() {
    let turns = 0;
    for (let quiet = 0; quiet < 10; quiet++) {
      assert.ok(++turns < 20_000, "the engine does not come to rest");
      const before = activity;
      await turn();
      if (activity !== before) quiet = 0;
    }
  }
  /** Moves the clock in one step. */
  async function advance(ms: number) {
    await flush();
    t.mock.timers.tick(ms);
    await flush();
  }
  return {
    records,
    requests,
    violations,
    writes,
    reads,
    unsaved,
    control,
    server,
    add,
    at,
    flush,
    advance,
    explicitly,
    get engine() {
      return page.engine;
    },
    get store() {
      return page.store;
    },
    /** Moves the clock in steps of one second, so each timer gets its turn. */
    async run(ms: number) {
      for (let elapsed = 0; elapsed < ms; elapsed += 1000)
        await advance(Math.min(1000, ms - elapsed));
    },
    setOnline(online: boolean) {
      nav.onLine = online;
      window.dispatchEvent(new Event(online ? "online" : "offline"));
    },
    /** Closes the page and opens a new one on the same store. */
    reload() {
      closePage();
      for (const facts of [unsaved, deadlines, accepted, named]) facts.clear();
      clearPage(Date.now());
      return (page = openTab()).engine;
    },
    /** Another tab saves a newer state of one recipient. */
    otherTab(id: string, peer: string, change: Partial<PeerDelivery>) {
      const row = records.get(id)!;
      const before = row.peers[peer];
      const after = { ...before, ...change };
      records.set(id, { ...row, peers: { ...row.peers, [peer]: after } });
      if (change.sendAttempt)
        marks.set(`${pair(id, peer)}|${change.sendAttempt}`, "saved");
      // The merge keeps a newer row, except against an unsaved acceptance.
      const newer =
        after.attempt !== before.attempt ||
        after.sendAttempt !== before.sendAttempt;
      if (
        after.state === "accepted" ||
        (newer && unsaved.get(pair(id, peer))?.state !== "accepted")
      )
        unsaved.delete(pair(id, peer));
    },
    /** A signer with a saved key and history, on the open page. */
    async signer(peers: string[] = ["self"]) {
      const seed = new Uint8Array(32).fill(77);
      const der = "302e020100300506032b657004220420";
      const workingKey = await crypto.subtle.importKey(
        "pkcs8",
        Buffer.concat([Buffer.from(der, "hex"), seed]),
        "Ed25519",
        false,
        ["sign"],
      );
      const identity = core.identityFromSeed(seed);
      if (!heads.has(identity)) {
        const { envelope } = profile(77, [], "0");
        history.push(envelope);
        heads.set(identity, [envelope.id]);
      }
      const session = {
        store: page.store,
        storageAvailable: true,
        backup: {
          format: "jbovlacku-key-backup",
          version: 1,
          identity,
          jwe: "",
        },
        identity,
        workingKey,
        preferences: {
          ...defaultPreferences,
          peers: peers.map((id) => ({
            id,
            base: `${originOf(id)}/api/v1`,
            label: id,
          })),
        },
        subscribe: () => () => {},
        signingDisabled: async () => null,
        touch() {},
      } as unknown as Session;
      return { session, signer: new Signer(session, page.engine, () => true) };
    },
    /** One saved row. The default is the first record of the test. */
    row: (id = main()) => records.get(id)!,
    peer: (peer = "self", id = main()) => records.get(id)!.peers[peer],
    /** The requests in order, for one recipient or for all. */
    log: (peer?: string) =>
      requests
        .filter((request) => !peer || request.peer === peer)
        .map((request) => `${request.at}:${request.kind}`),
    trace,
    posts: (id?: string, peer?: string) =>
      requests.filter(
        (request) =>
          request.kind === "post" &&
          (!id || request.id === id) &&
          (!peer || request.peer === peer),
      ).length,
    /** Compares every recipient with what its server holds. */
    settled() {
      for (const [id, row] of records)
        for (const [peer, { state }] of Object.entries(row.peers)) {
          const { holds, refuse } = server(id, peer);
          const expected =
            holds === "full"
              ? "accepted"
              : holds === "header"
                ? "missing-body"
                : refuse
                  ? "refused"
                  : "unknown";
          if (state !== expected)
            violations.push(
              `${pair(id, peer)} ends ${state}, the server says ${expected}`,
            );
        }
      for (const key of unsaved.keys())
        violations.push(`${key} keeps an unsaved outcome`);
    },
  };
}
export type Rig = ReturnType<typeof rig>;
