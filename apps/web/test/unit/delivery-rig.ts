// The test rig of the delivery engine. It has a store in memory with write and
// read faults, a server with its own truth for each record and recipient, a
// clock that the test moves, a reload, and a second tab on the same store.
//
// The rig gives one answer of the store or of the transport in one task. All
// microtasks of that answer end before the next one. `control.observe` gets
// the start and the end of each request and of each transaction.
//
// The transport checks each request against facts that the rig collects
// itself. It never asks the engine. A broken rule fails the test at its end.
// A test that breaks a rule on purpose takes it out of `violations`. The rules
// hold in each tab for the facts of that tab:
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
// - No automatic request goes to a member of a signing action before that
//   action ends.
// - A POST of a row that needs a lookup first follows that lookup.
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createPrivateKey,
  sign as signBytes,
  type KeyObject,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
  LocalStore,
  OutboxItem,
  OwnCapture,
  OwnLoad,
  CheckedOwn,
  PeerDelivery,
} from "../../src/data/store.ts";
import type { ActionResult } from "../../src/data/delivery-summary.ts";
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
/** One explicit action: its records, what it can contact, and its requests. */
export type Action = {
  kind: string;
  tab: string;
  ids: string[];
  allowed: Set<string>;
  made: Map<string, Set<Kind>>;
};

export const pair = (id: string, peer: string) => `${id}|${peer}`;
/** A write of one row, named by what it changes. */
export type Change = {
  kind: "mark" | "outcome" | "other" | "none";
  /** The recipient of a mark or an outcome, with its states. */
  peer?: string;
  before?: PeerDelivery;
  after?: PeerDelivery;
};
/** A request or a transaction, first open and then ended. */
export type Work = {
  tab: string;
  id?: string;
  open: boolean;
  action?: Action;
} & (
  | { type: "request"; request: Request }
  | { type: "read" | "list" | "history" | "commit"; failed?: boolean }
  | { type: "write"; change: Change; failed?: boolean }
);
/** The version of a row, and the row. A discarded row is absent. */
export type Seen = [id: string, version: number, row: OutboxItem | undefined][];
type Facts = {
  unsaved: Map<string, PeerDelivery>;
  deadlines: Map<string, number>;
  accepted: Set<string>;
  /** Receipts that name the other signature. Its bytes complete the proof. */
  named: Set<string>;
  stopped: Set<string>;
  /** Members of running signing actions. */
  signing: Set<string>;
  /** Pairs with a lookup in the attempt that runs. */
  asked: Set<string>;
};
type Tab = {
  name: string;
  open: boolean;
  window: EventTarget;
  facts: Facts;
};
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Closes the page of the last rig. A test can use one rig after another. */
let closePage = () => {};

/** Gives the error that an action reports as a rejection. */
export const reported = (work: Promise<ActionResult>) =>
  work.then(({ error }) => {
    if (error) throw error.error;
  });

export function rig(
  t: TestContext,
  /** With `early`, each third timer runs 1 ms early, as some do in Firefox. */
  options: { now?: number; early?: boolean } = {},
) {
  closePage();
  nav.onLine = true;
  t.after(() => {
    nav.onLine = true;
    assert.deepEqual(violations, [], `the requests were ${trace()}`);
  });
  const start = options.now ?? 10_000;
  const at = () => Date.now() - start;
  /** Each tab runs in its own context. */
  const context = new AsyncLocalStorage<Tab>();
  const timers = new Map<number, { at: number; run: () => void; tab: Tab }>();
  let timer = 0;
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(globalThis, "setTimeout", (run: () => void, ms = 0) => {
    const tab = context.getStore() ?? page.tab;
    timer++;
    const early = options.early && ms > 1 && timer % 3 === 0 ? 1 : 0;
    const at = Date.now() + Math.max(1, ms) - early;
    if (tab.open) timers.set(timer, { at, run, tab });
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (id: number) => timers.delete(id));
  /** The next timer that is due at a time. */
  const nextTimer = (until = Infinity) => {
    let next: [number, { at: number; run: () => void; tab: Tab }] | undefined;
    for (const entry of timers)
      if (entry[1].at <= until && (!next || entry[1].at < next[1].at))
        next = entry;
    return next;
  };
  const fire = ([id, { run, tab }]: NonNullable<
    ReturnType<typeof nextTimer>
  >) => {
    timers.delete(id);
    if (tab.open) context.run(tab, run);
  };

  const records = new Map<string, OutboxItem>();
  const versions = new Map<string, number>();
  const heads = new Map<string, string[]>();
  const loads = new Map<string, OwnLoad>();
  const history: Envelope[] = [];
  /** Each record as it was signed. The server knows it after a Discard too. */
  const signed = new Map<string, OutboxItem>();
  const servers = new Map<string, ServerPair>();
  /** The transactions of all tabs that did not end, in order. */
  const transactions = new Map<
    Work,
    { tab: Tab; ended: Promise<void>; done: () => void }
  >();
  const isWrite = ({ type }: Work) => type === "write" || type === "commit";
  /** A closed page loses its timers and its open transactions. */
  const close = (tab: Tab) => {
    tab.open = false;
    for (const [id, timer] of timers) if (timer.tab === tab) timers.delete(id);
    for (const [work, other] of transactions)
      if (other.tab === tab) {
        transactions.delete(work);
        other.done();
      }
  };
  const requests: Request[] = [];
  const violations: string[] = [];
  const writes: { id: string; next: OutboxItem; failed: boolean }[] = [];
  const reads = { list: 0, get: 0 };
  // Facts that a reload keeps.
  const marks = new Map<string, "saved" | "used">();
  /** The marks whose transaction started while the browser had a connection. */
  const connected = new Set<string | undefined>();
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
    failHistory: (): boolean => false,
    /** Fails the commit of a signed group, or of a Discard. */
    failCommit: (): boolean => false,
    /** Keeps one request or one transaction open. A read has its rows then. */
    hold: (_work: Work): Promise<void> | undefined => undefined,
    /**
     * Gets each request and each transaction, at its start and at its end.
     * A transaction that worked ends with the rows that it read or saved.
     */
    observe: undefined as ((work: Work, seen: Seen) => void) | undefined,
    /** Gets each explicit action, at its start and at its end. */
    action: undefined as ((action: Action, runs: boolean) => void) | undefined,
    /** Runs before each answer, after all work of the last one. */
    step: undefined as (() => void) | undefined,
    observeMerge: (
      _next: OutboxItem,
      _merge: (row: OutboxItem) => OutboxItem,
    ): void => {},
  };

  /** Saves a row or removes it. Each change has the next version. */
  const put = (id: string, row: OutboxItem | undefined) => {
    versions.set(id, (versions.get(id) ?? 0) + 1);
    if (row) records.set(id, row);
    else records.delete(id);
  };
  const see = (...ids: string[]): Seen =>
    ids.map((id) => [id, versions.get(id) ?? 0, records.get(id)]);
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
  function guard(request: Request, body: unknown, facts: Facts) {
    const { id, peer, kind, online } = request;
    const { unsaved, accepted, deadlines, stopped, signing, asked } = facts;
    const key = pair(id, peer);
    const row = records.get(id);
    const broken = (rule: string) =>
      violations.push(`${at()}: ${kind} to ${peer} ${rule}`);
    const action = actions.getStore();
    const explicit = action?.allowed.has(key) === true;
    if (unsaved.has(key)) broken("while its outcome is not saved");
    if (accepted.has(key)) broken("after an acceptance arrived");
    // A deadline binds the start of an attempt, and not its later requests.
    const starts = kind === "receipt" || (kind === "post" && !asked.has(key));
    if (starts && !explicit && (deadlines.get(key) ?? 0) > Date.now())
      broken("before the server's Retry-After deadline");
    if (!explicit && signing.has(id)) broken("during its signing action");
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
      const mark = row?.peers[peer].sendAttempt;
      if (
        !(kind === "post" && connected.has(mark)) &&
        (kind === "receipt" || last?.kind === "post" || !last?.online)
      )
        broken("while the browser is offline");
    }
    if (kind !== "envelope" && !explicit && stopped.has(id))
      broken("after Stop resolved");
    if (kind !== "post") return;
    if (!row) return broken("of a record that is gone");
    if (body !== row.transport) broken("with other bytes than the stored ones");
    const mark = `${key}|${row.peers[peer].sendAttempt}`;
    if (marks.get(mark) !== "saved") broken("without its own committed mark");
    marks.set(mark, "used");
    const { state, verifyReceipt } = row.peers[peer];
    if ((state !== "queued" || verifyReceipt) && !asked.has(key))
      broken("without a lookup before it");
    asked.delete(key);
    for (const earlier of earlierThan(row)) {
      const outcome = unsaved.get(pair(earlier.id, peer));
      if (outcome && outcome.state !== "accepted" && !earlier.stopped)
        broken("before an earlier record's outcome is saved");
    }
  }
  /** Records an answer that proves acceptance, without the code under test. */
  async function observe(
    { id, peer, kind }: Request,
    response: Response,
    { accepted, named }: Facts,
  ) {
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
  function openTab(name = "page") {
    const facts: Facts = {
      unsaved: new Map(),
      deadlines: new Map(),
      accepted: new Set(),
      named: new Set(),
      stopped: new Set(),
      signing: new Set(),
      asked: new Set(),
    };
    const window = Object.assign(new EventTarget(), {
      visibilityState: "visible",
    });
    const tab: Tab = { name, open: true, window, facts };
    /** The next task. The work of the last answer ended before it. */
    const next = async () => {
      activity++;
      await turn();
      control.step?.();
    };
    const held = async (work: Work) => {
      const released = control.hold(work);
      if (!released) return;
      await released;
      await next();
    };
    const never = new Promise<never>(() => {});
    /**
     * Transactions run as in IndexedDB. A write waits for each earlier
     * transaction, and a read waits for each earlier write. A commit covers
     * the outbox and the history. The other work covers one of the two.
     */
    const transaction = async <T>(
      work: Work,
      run: () => T,
      seen: () => Seen = () => (work.id ? see(work.id) : []),
    ): Promise<T> => {
      if (!tab.open) return never;
      const reads = !isWrite(work);
      const earlier = [...transactions].flatMap(([other, { ended }]) =>
        (isWrite(work) || isWrite(other)) &&
        (work.type === "commit" ||
          other.type === "commit" ||
          (work.type === "history") === (other.type === "history"))
          ? [ended]
          : [],
      );
      let done!: () => void;
      const ended = new Promise<void>((resolve) => (done = resolve));
      transactions.set(work, { tab, done, ended });
      const end = (failed: boolean, rows: Seen = []) => {
        activity++;
        transactions.delete(work);
        done();
        Object.assign(work, { open: false, failed });
        control.observe?.(work, rows);
      };
      work.action = actions.getStore();
      control.observe?.(work, []);
      await next();
      if (earlier.length) {
        await Promise.all(earlier);
        await next();
      }
      if (!reads) await held(work);
      if (!tab.open) return never;
      let result: { value: T; rows: Seen } | { error: unknown };
      try {
        result = { value: run(), rows: seen() };
      } catch (error) {
        result = { error };
      }
      if (reads) {
        await held(work);
        await next();
        if (!tab.open) return never;
      }
      end("error" in result, "rows" in result ? result.rows : []);
      if ("error" in result) throw result.error;
      return result.value;
    };
    const fetch = async (url: string, init?: RequestInit) => {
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
      const key = pair(id, peer);
      const request = { peer, kind, id, at: at(), online: nav.onLine };
      const work: Work = {
        tab: name,
        type: "request",
        id,
        request,
        open: true,
        action: actions.getStore(),
      };
      if (!signed.has(id)) signed.set(id, records.get(id)!);
      requests.push(request);
      guard(request, init?.body, facts);
      control.observe?.(work, []);
      const ms = server(id, peer).hold[kind];
      if (ms) await new Promise<void>((resolve) => setTimeout(resolve, ms));
      await next();
      let answer: Response | { error: unknown };
      try {
        answer = await (control.respond ?? serverAnswer)(request);
      } catch (error) {
        // A lost connection is a TypeError. All else is a broken script.
        if (!(error instanceof TypeError))
          violations.push(`the answer failed: ${error}`);
        answer = { error };
      }
      await held(work);
      activity++;
      if (!tab.open) return never;
      if (kind === "receipt") facts.asked.add(key);
      work.open = false;
      control.observe?.(work, []);
      if ("error" in answer) throw answer.error;
      const deadline = observedDeadline(
        answer.headers.get("retry-after"),
        Date.now(),
      );
      if (deadline !== null) {
        facts.deadlines.set(
          key,
          Math.max(facts.deadlines.get(key) ?? 0, deadline),
        );
      }
      void observe(request, answer.clone(), facts).catch(() => {});
      return answer;
    };
    const copy = <T>(value: T): T => structuredClone(value);
    const started = (
      type: "read" | "list" | "history" | "commit",
      id?: string,
    ) => ({ tab: name, type, ...(id ? { id } : {}), open: true }) as const;
    const store = {
      get: (table: string, id: string) =>
        table !== "outbox"
          ? transaction<unknown>(started("history"), () =>
              table === "heads" ? copy(heads.get(id)) : copy(loads.get(id)),
            )
          : transaction<unknown>(started("read", id), () => {
              reads.get++;
              if (control.failRead(id)) throw quota();
              return copy(records.get(id));
            }),
      list: (table = "outbox") =>
        table !== "outbox"
          ? transaction<unknown[]>(started("history"), () => {
              if (control.failHistory()) throw quota();
              return table === "ownhistory" ? copy(history) : [];
            })
          : transaction<unknown[]>(
              started("list"),
              () => {
                reads.list++;
                if (control.failList()) throw quota();
                return copy([...records.values()]);
              },
              () => see(...versions.keys()),
            ),
      queueGroup: (rows: OutboxItem[]) =>
        transaction(
          started("commit"),
          () => {
            if (control.failCommit()) throw quota();
            const { identity } = rows[0];
            add(...copy(rows));
            for (const { transport } of rows)
              history.push((JSON.parse(transport) as Transport).envelope);
            const known = graph.ownGraph([], history, identity);
            heads.set(identity, graph.remainingHeads(known, []));
          },
          () => see(...rows.map(({ id }) => id)),
        ),
      saveOwnLoad: (identity: string, state: OwnLoad, pending: OwnCapture | undefined, records: CheckedOwn[]) =>
        transaction(started("history"), () => {
          for (const record of records) {
            const index = history.findIndex((event) => event.id === record.id);
            if (index < 0) history.push(record);
            else history[index] = record;
          }
          const next = { ...state, pending, revision: crypto.randomUUID() };
          loads.set(`own-load:${identity}`, next);
          return copy(next);
        }),
      requireOwnRevision: async () => {},
      mergeOutbox: async (
        id: string,
        merge: (row: OutboxItem, group: OutboxItem[]) => OutboxItem,
        predecessors: readonly string[] = [],
      ) => {
        const run = () => {
          const stored = records.get(id);
          if (!stored) return undefined;
          const current = copy(stored);
          const earlier = earlierThan(current)
            .filter((row) => predecessors.includes(row.id))
            .map(copy);
          return { current, earlier, next: merge(current, earlier) };
        };
        const planned = run();
        const work: Work = {
          tab: name,
          type: "write",
          id,
          change: planned
            ? changeOf(planned.current, planned.next)
            : { kind: "none" },
          open: true,
        };
        if (nav.onLine) connected.add(work.change.after?.sendAttempt);
        return transaction(work, () => {
          const made = run();
          if (!made) return undefined;
          const { current, earlier, next } = made;
          work.change = changeOf(current, next);
          control.observeMerge(next, (row) => merge(row, earlier));
          // A transaction that changes nothing writes nothing.
          if (next === current) return current;
          save(id, current, copy(next), facts);
          return next;
        });
      },
      discardOutbox: (id: string) =>
        transaction(started("commit", id), () => {
          if (control.failCommit()) throw quota();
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
          known.delete(id);
          heads.set(row.identity, graph.remainingHeads(known, [], id));
          const own = history.findIndex((envelope) => envelope.id === id);
          if (own >= 0) history.splice(own, 1);
          put(id, undefined);
        }),
    };
    showTab(tab);
    const engine = context.run(tab, () =>
      explicitActions(
        new DeliveryEngine(store as unknown as LocalStore),
        name,
        facts,
      ),
    );
    return { tab, store, engine, fetch };
  }
  /** The page scripts of a tab see its window and its document. */
  function showTab({ window }: Tab) {
    Object.defineProperties(globalThis, {
      window: { configurable: true, value: window },
      document: { configurable: true, value: window },
    });
  }
  const isMark = (after: PeerDelivery, before?: PeerDelivery) =>
    after.sendAttempt !== undefined &&
    after.sendAttempt !== before?.sendAttempt;
  const changedPeers = (before: OutboxItem, next: OutboxItem) =>
    Object.entries(next.peers).filter(
      ([peer, after]) =>
        JSON.stringify(after) !== JSON.stringify(before.peers[peer]),
    );
  /** Names a write by the row that it would save. */
  function changeOf(before: OutboxItem, next: OutboxItem): Change {
    if (next === before) return { kind: "none" };
    const changed = changedPeers(before, next);
    if (next.stopped !== before.stopped || changed.length !== 1)
      return { kind: "other" };
    const [peer, after] = changed[0];
    return {
      kind: isMark(after, before.peers[peer])
        ? "mark"
        : after.attempt !== before.peers[peer]?.attempt
          ? "outcome"
          : "other",
      peer,
      before: before.peers[peer],
      after,
    };
  }
  /** Saves a row, or fails and remembers the outcome that is not saved. */
  function save(
    id: string,
    before: OutboxItem,
    next: OutboxItem,
    { unsaved, asked }: Facts,
  ) {
    const changed = changedPeers(before, next);
    const marked = changed.filter(([peer, after]) =>
      isMark(after, before.peers[peer]),
    );
    const outcomes = changed.filter(
      ([peer, after]) =>
        after.attempt !== undefined &&
        after.attempt !== before.peers[peer]?.attempt,
    );
    const failed =
      control.failWrite(id, next) ||
      marked.some(([peer]) => control.failMark(id, peer)) ||
      outcomes.some(([peer, after]) => control.failOutcome(id, peer, after));
    writes.push({ id, next, failed });
    // An outcome ends an attempt, and so does a mark that fails.
    for (const [peer] of failed ? [...outcomes, ...marked] : outcomes)
      asked.delete(pair(id, peer));
    if (failed) {
      for (const [peer, after] of outcomes) unsaved.set(pair(id, peer), after);
      throw quota();
    }
    put(id, next);
    for (const [peer, { sendAttempt }] of marked)
      marks.set(`${pair(id, peer)}|${sendAttempt}`, "saved");
    for (const { facts } of tabs()) {
      if (!next.stopped) facts.stopped.delete(id);
      for (const [peer, after] of changed)
        supersede(facts, id, peer, before.peers[peer], after);
    }
  }
  /** A newer row ends an unsaved outcome, except an acceptance. */
  function supersede(
    { unsaved }: Facts,
    id: string,
    peer: string,
    before: PeerDelivery | undefined,
    after: PeerDelivery,
  ) {
    const waiting = unsaved.get(pair(id, peer));
    if (!waiting) return;
    const newer =
      after.attempt !== before?.attempt ||
      after.sendAttempt !== before?.sendAttempt;
    if (
      after.state === "accepted" ||
      waiting.attempt === after.attempt ||
      (newer && waiting.state !== "accepted")
    )
      unsaved.delete(pair(id, peer));
  }

  /** Names the requests of explicit actions, so the guards can tell them. */
  function explicitActions(engine: Engine, name: string, facts: Facts): Engine {
    const { resume, deliverGroup, stop, holdAutomatic } = engine;
    engine.holdAutomatic = (ids) => {
      const action = holdAutomatic.call(engine, ids);
      for (const id of ids) facts.signing.add(id);
      return {
        ...action,
        release() {
          for (const id of ids) facts.signing.delete(id);
          action.release();
        },
      };
    };
    engine.resume = (id) =>
      explicitly([id], () => resume.call(engine, id), "Resume", name);
    // Try now on a record is a group of one.
    engine.deliverGroup = (ids, ...rest) =>
      explicitly(
        ids,
        () => deliverGroup.call(engine, ids, ...rest),
        "Try now",
        name,
      );
    engine.stop = async (id) => {
      const result = await stop.call(engine, id);
      if (records.get(id)?.stopped) facts.stopped.add(id);
      return result;
    };
    return engine;
  }
  /** Runs an explicit action for records and the earlier records of each. */
  async function explicitly<T>(
    ids: string[],
    run: () => Promise<T>,
    kind = "test",
    tab = "page",
  ) {
    const allowed = new Set<string>();
    for (const id of ids) {
      const row = records.get(id);
      if (!row) continue;
      for (const { id } of [row, ...earlierThan(row)])
        for (const peer of Object.keys(row.peers)) allowed.add(pair(id, peer));
    }
    const action: Action = { kind, tab, ids, allowed, made: new Map() };
    control.action?.(action, true);
    try {
      return await actions.run(action, run);
    } finally {
      control.action?.(action, false);
      // Later automatic work can inherit this context. It gets no permission.
      allowed.clear();
    }
  }

  /** The page runs in the context of the test itself. */
  const openPage = () => {
    const opened = openTab();
    context.enterWith(opened.tab);
    return opened;
  };
  let page = openPage();
  let second: ReturnType<typeof openTab> | undefined;
  const tabs = () => [page.tab, ...(second ? [second.tab] : [])];
  closePage = () => {
    for (const tab of tabs()) close(tab);
  };
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) =>
    (context.getStore() === second?.tab ? (second ?? page) : page).fetch(
      url,
      init,
    ),
  );
  function add<T extends OutboxItem[]>(...rows: T): T {
    for (const row of rows) {
      put(row.id, row);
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
    const until = Date.now() + ms;
    t.mock.timers.setTime(until);
    for (let due = nextTimer(until); due; due = nextTimer(until)) fire(due);
    await flush();
  }
  return {
    records,
    requests,
    violations,
    writes,
    reads,
    versions,
    history,
    control,
    answer: serverAnswer,
    /** What the rig knows about the open page. */
    get facts() {
      return page.tab.facts;
    },
    get unsaved() {
      return page.tab.facts.unsaved;
    },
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
      for (const tab of tabs())
        context.run(tab, () =>
          tab.window.dispatchEvent(new Event(online ? "online" : "offline")),
        );
    },
    /** Closes the page and opens a new one on the same store. */
    reload() {
      close(page.tab);
      return (page = openPage()).engine;
    },
    /** A second tab on the same store. It keeps its own memory. */
    openSecond() {
      const opened = (second = openTab("second"));
      showTab(page.tab);
      return {
        engine: opened.engine,
        store: opened.store,
        run: <T>(work: () => T): T => context.run(opened.tab, work),
        close: () => close(opened.tab),
      };
    },
    /** The page comes to the front. */
    show() {
      page.tab.window.dispatchEvent(new Event("visibilitychange"));
    },
    /** A page opens and reads the list. No delivery starts. */
    async open() {
      page.engine.subscribe(() => {});
      await flush();
    },
    /** Runs the next timer at its exact time, if it is due by then. */
    tick(until: number): boolean {
      const due = nextTimer(until);
      t.mock.timers.setTime(due ? Math.max(Date.now(), due[1].at) : until);
      if (due) fire(due);
      return due !== undefined;
    },
    get timers() {
      return timers.size;
    },
    /** True when a later own record needs this one, by the store alone. */
    hasDependent(id: string) {
      const { identity } = records.get(id)!;
      return graph.hasOwnDependent(
        graph.ownGraph([...records.values()], history, identity),
        id,
      );
    },
    /** True while a delivery result of a record still needs saving. */
    saving: (id: string) => page.engine.summary(records.get(id)!).saving,
    /** Another tab saves a newer state of one recipient. */
    otherTab(id: string, peer: string, change: Partial<PeerDelivery>) {
      const row = records.get(id)!;
      const before = row.peers[peer];
      const after = { ...before, ...change };
      put(id, { ...row, peers: { ...row.peers, [peer]: after } });
      if (change.sendAttempt)
        marks.set(`${pair(id, peer)}|${change.sendAttempt}`, "saved");
      supersede(page.tab.facts, id, peer, before, after);
    },
    /** A signer with a saved key and history, on the open page. */
    signer(
      peers: string[] = ["self"],
      { store, engine }: Pick<typeof page, "store" | "engine"> = page,
    ) {
      const seed = new Uint8Array(32).fill(77);
      const der = "302e020100300506032b657004220420";
      const workingKey = createPrivateKey({
        key: Buffer.concat([Buffer.from(der, "hex"), seed]),
        format: "der",
        type: "pkcs8",
      });
      // The key signs at once. The browser's own key would use a thread.
      t.mock.method(
        crypto.subtle,
        "sign",
        async (_name: string, key: KeyObject, bytes: Uint8Array) =>
          signBytes(null, bytes, key),
      );
      const identity = core.identityFromSeed(seed);
      if (!heads.has(identity)) {
        const { envelope } = profile(77, [], "0");
        history.push(envelope);
        heads.set(identity, [envelope.id]);
        loads.set(`own-load:${identity}`, { complete: true });
      }
      const session = {
        // The signer reads the outbox for the own history alone.
        store: {
          ...store,
          list: (table: string) =>
            table === "outbox"
              ? Promise.resolve([...records.values()])
              : store.list(table),
        },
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
      return { session, signer: new Signer(session, engine, () => true) };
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
      for (const key of page.tab.facts.unsaved.keys())
        violations.push(`${key} keeps an unsaved outcome`);
    },
  };
}
export type Rig = ReturnType<typeof rig>;
