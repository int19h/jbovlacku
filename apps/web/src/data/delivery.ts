/**
 * Delivery of signed records to peers. Records are immutable. Retry sends the
 * identical bytes. Each peer has its own receipt and schedule. Every outcome is
 * merged into current storage so a stop or another tab's write survives.
 */
import {
  canonicalize,
  contentHash,
  utf8,
  verifyEnvelope,
} from "../../../../packages/core/src/browser.ts";
import {
  getReceipt,
  transientReceiptFailure,
  forgetMaterializedReceipt,
  MaterializationPendingError,
  receiptBindingMatches,
  receiptMaterialized,
  viewPending,
  waitForMaterialization,
  localPeer,
  objectBytes,
  postEvent,
  rememberAcceptedReceipt,
  RequestError,
  TransportError,
  type Peer,
} from "./api.ts";
import type {
  LocalStore,
  OutboxItem,
  PeerDelivery,
  PeerState,
} from "./store.ts";
import {
  GONE,
  summarize,
  type ActionResult,
  type MemberResult,
  type Obstacle,
  type PairFacts,
  type RecordSummary,
  type Work,
} from "./delivery-summary.ts";
import { notifyListener } from "../lib/notify.ts";
import type { Envelope, Receipt, Transport } from "../model/types.ts";

const REFUSAL_STATUSES = [400, 403, 404, 405, 409, 413, 422, 451];
const BASE_DELAY = 15000;
const MAX_DELAY = 30 * 60 * 1000;
const MAX_TIMER_DELAY = 2 ** 31 - 1;

/** Stop the page wait even when a storage operation stalls. */
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let aborted = () => {};
  const stopped = new Promise<never>((_, reject) => {
    aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", aborted);
  }
}

export function freshPeer(): PeerDelivery {
  return {
    state: "queued",
    attempts: 0,
    lastAttempt: null,
    nextAttempt: Date.now(),
    error: null,
    failure: null,
    receipt: null,
  };
}
/** True when the record has unfinished delivery at any selected peer and is not stopped. */
export function isActive(item: OutboxItem): boolean {
  return (
    !item.stopped &&
    Object.values(item.peers).some((p) => p.state !== "accepted")
  );
}
/** True only when the record has recipients and every one accepted it. */
export function isFinished(item: OutboxItem): boolean {
  const peers = Object.values(item.peers);
  return peers.length > 0 && peers.every((p) => p.state === "accepted");
}
/** Hash of the exact stored envelope bytes, as the server reports it. */
export function storedEnvelopeHash(transport: string): string {
  const envelope = (JSON.parse(transport) as Transport).envelope;
  return contentHash(utf8(canonicalize(utf8(JSON.stringify(envelope)))));
}
export type Classified = {
  state: PeerState;
  error: string | null;
  verifyReceipt?: true;
  /**
   * True only for positive evidence about this record: an acceptance, a
   * refusal, a missing body, or an authenticated different envelope. Only
   * such evidence can end an open verification.
   */
  proves: boolean;
};
/**
 * Interprets a receipt for an item. Delivery completes only when the receipt
 * names the stored envelope, or an authenticated equivalent variant of it, and
 * the required body hash. A receipt that cannot establish those matches leaves
 * delivery unknown. Envelope bytes that cannot be read, parsed or verified
 * leave the verification open.
 */
export async function classifyReceipt(
  item: OutboxItem,
  receipt: Receipt,
  fetchVariant: (id: string) => Promise<Uint8Array>,
): Promise<Classified> {
  if (receipt.id !== item.id)
    return {
      state: "unknown",
      error:
        "The server returned a receipt for another record. Delivery remains unknown.",
      proves: false,
    };
  if (receipt.admission === "refused")
    return {
      state: "refused",
      error: `This server refused the record: ${receipt.reasons.join(", ") || "no reason given"}.`,
      proves: true,
    };
  const transport = JSON.parse(item.transport) as Transport;
  const envelopeHash = storedEnvelopeHash(item.transport);
  if (typeof receipt.envelope_hash !== "string")
    return {
      state: "unknown",
      error:
        "The receipt does not name the stored envelope. Delivery remains unknown.",
      proves: false,
    };
  if (receipt.envelope_hash !== envelopeHash) {
    // The server can retain an equivalent valid signature variant. Fetch it and
    // require the same signed header before accepting the different hash.
    const open = {
      state: "unknown" as const,
      error:
        "The browser could not read or verify the envelope named by the receipt.",
      verifyReceipt: true as const,
      proves: false,
    };
    let bytes: Uint8Array;
    try {
      bytes = await fetchVariant(item.id);
    } catch {
      return open;
    }
    const variant = authenticatedVariant(receipt.envelope_hash, bytes);
    // Bytes that do not parse, hash or verify prove nothing.
    if (!variant) return open;
    if (!sameRecord(transport.envelope, variant))
      return {
        state: "unknown",
        error:
          "The receipt names an envelope that does not match the stored record. Delivery remains unknown.",
        proves: true,
      };
  }
  if (transport.body !== null) {
    const required = transport.envelope.header.content?.hash ?? null;
    if (receipt.body_status === "present") {
      if (
        typeof receipt.body_hash !== "string" ||
        receipt.body_hash !== required
      )
        return {
          state: "unknown",
          error:
            "The receipt does not confirm the submitted body hash. Delivery remains unknown.",
          proves: false,
        };
      return { state: "accepted", error: null, proves: true };
    }
    if (receipt.body_status === "withheld" || receipt.body_status === "invalid")
      return {
        state: "refused",
        error: `The server stored the signed header but refused its body (${receipt.body_status}).`,
        proves: true,
      };
    if (receipt.body_status !== "missing")
      return {
        state: "unknown",
        error:
          "The receipt reports an unknown body status. Delivery remains unknown.",
        proves: false,
      };
    return {
      state: "missing-body",
      error:
        "The server stored the signed header without its body. The complete record will be sent again.",
      proves: true,
    };
  }
  if (receipt.body_status !== "none")
    return {
      state: "unknown",
      error:
        "The receipt reports a body for a record that has none. Delivery remains unknown.",
      proves: false,
    };
  return { state: "accepted", error: null, proves: true };
}
/** The envelope, when the bytes parse, match the claimed hash and verify. */
function authenticatedVariant(
  claimedHash: string,
  bytes: Uint8Array,
): Envelope | null {
  try {
    if (contentHash(utf8(canonicalize(bytes))) !== claimedHash) return null;
    verifyEnvelope(bytes);
    return JSON.parse(canonicalize(bytes)) as Envelope;
  } catch {
    return null;
  }
}
function sameRecord(stored: Envelope, variant: Envelope): boolean {
  const headerOf = (envelope: Envelope) =>
    canonicalize(utf8(JSON.stringify(envelope.header)));
  return variant.id === stored.id && headerOf(variant) === headerOf(stored);
}
export function backoff(attempts: number, retryAfterMs: number | null): number {
  const exponential = Math.min(
    BASE_DELAY * 2 ** Math.max(0, attempts - 1),
    MAX_DELAY,
  );
  const delay = retryAfterMs ?? 0;
  return Number.isSafeInteger(delay) && Number.isSafeInteger(Date.now() + delay)
    ? Math.max(exponential, delay)
    : exponential;
}
/** What changed. No reader needs storage to follow it. */
export type DeliveryNews =
  /** A full read worked. These are all records, sorted. */
  | { kind: "all"; items: OutboxItem[] }
  /** This tab read, saved or deleted these records. */
  | { kind: "rows"; items: OutboxItem[]; gone: string[] }
  /** Only facts in memory changed, such as a phase or a wait. */
  | { kind: "memory" }
  /** A full read failed. A later one follows by itself. */
  | { kind: "unreadable" };
/** Gets each change, and the unfinished records that the engine knows. */
export type DeliveryListener = (
  news: DeliveryNews,
  unfinished: OutboxItem[],
) => void;
const byAge = (a: OutboxItem, b: OutboxItem) =>
  a.signedAt - b.signedAt ||
  a.group.localeCompare(b.group) ||
  a.order - b.order;
/** True for two rows of one record with the same delivery facts. */
const sameFacts = (a: OutboxItem, b: OutboxItem) =>
  a.stopped === b.stopped &&
  JSON.stringify(a.peers) === JSON.stringify(b.peers);
/** One value for each recipient of a record. Each change makes news. */
class PairMap<T> {
  private records = new Map<string, Map<string, T>>();
  constructor(private changed: () => void) {}
  get(id: string, peerId: string): T | undefined {
    return this.records.get(id)?.get(peerId);
  }
  has(id: string, peerId?: string): boolean {
    const peers = this.records.get(id);
    return peerId === undefined ? !!peers : peers?.has(peerId) === true;
  }
  set(id: string, peerId: string, value: T) {
    let peers = this.records.get(id);
    if (!peers) this.records.set(id, (peers = new Map()));
    peers.set(peerId, value);
    this.changed();
  }
  /** Drops one recipient, or the whole record. */
  delete(id: string, peerId?: string) {
    const peers = this.records.get(id);
    if (!peers || (peerId !== undefined && !peers.delete(peerId))) return;
    if (peerId === undefined || !peers.size) this.records.delete(id);
    this.changed();
  }
  ids() {
    return [...this.records.keys()];
  }
  entries(id: string): [string, T][] {
    return [...(this.records.get(id) ?? [])];
  }
}
/** The peer saved with the record for one recipient, or null without saved address evidence. */
export function savedPeer(item: OutboxItem, peerId: string): Peer | null {
  const saved = item.recipients?.[peerId];
  if (!saved) return null;
  return {
    id: peerId,
    base: `${saved.origin}${saved.base}`,
    label: saved.label,
  };
}
/** True when no attempt stored an outcome or a send mark since `seen` was read. */
export function unchangedSince(
  stored: PeerDelivery,
  seen: PeerDelivery,
): boolean {
  return (
    stored.attempt === seen.attempt && stored.sendAttempt === seen.sendAttempt
  );
}
/**
 * Merges the outcome of one attempt with the peer state stored meanwhile.
 * `seen` is the state the attempt read and `attempt` is its random ID. An
 * accepted state always stays. An acceptance from a valid receipt always
 * applies. Any other outcome applies only while this attempt's own send
 * mark is stored, or when no other attempt stored an outcome or a mark
 * since `seen` was read. Attempt counters never go down.
 */
export function mergePeer(
  stored: PeerDelivery,
  next: PeerDelivery,
  seen: PeerDelivery,
  attempt: string,
): PeerDelivery {
  const attempts = Math.max(stored.attempts, next.attempts);
  if (stored.state === "accepted" && next.state !== "accepted") return stored;
  if (next.state === "accepted") return { ...next, attempts };
  if (stored.sendAttempt === attempt || unchangedSince(stored, seen))
    return { ...next, attempts };
  return { ...stored, attempts };
}

/** A failed local write retries after this delay, doubled per failure up to the cap. */
const LOCAL_RETRY_DELAY = 1000;
const LOCAL_RETRY_MAX = 15000;

/**
 * An outcome that IndexedDB rejected. The outcome, the stored state that its
 * attempt read, and the attempt ID never change. A retry replays this exact
 * merge. Only the local retry time and the failure count change.
 */
type PendingWrite = {
  readonly revision: number;
  readonly outcome: Readonly<PeerDelivery>;
  readonly seen: Readonly<PeerDelivery>;
  readonly attempt: string;
  retryAt: number;
  failures: number;
  lastError: unknown;
  running?: Promise<boolean>;
};

/** What one delivery attempt for one recipient produced. */
type AttemptResult =
  | { kind: "outcome"; outcome: PeerDelivery; next?: DeferredRequest }
  | { kind: "none" }
  | { kind: "mark-failed"; error: unknown; deadline: number | null };
type DeferredRequest =
  | { kind: "envelope"; receipt: Receipt }
  | { kind: "send" };
type Continuation = { seen: PeerDelivery; request: DeferredRequest };
/** What a running attempt does now. */
type AttemptPhase = Exclude<Work, "turn">;
/** One action of the user, or one record in an automatic pass. */
type Action = {
  /** The recipients of each record that had their attempt. */
  visited: Map<string, Set<string>>;
  /** The recipients whose turn is over, also without an attempt. */
  passed: Map<string, Set<string>>;
  /** Ends the turn of a record. */
  ended: Map<string, () => void>;
  /**
   * What the action knows about its records and about the earlier records of
   * their groups. Each row comes from a read or a transaction that ended
   * during the action. A record without a value had no such read yet.
   */
  evidence: Map<string, OutboxItem | "gone" | undefined>;
  /** The records that this tab read or saved during the turn that runs. */
  recent: Set<string>;
};
const newAction = (evidence: Action["evidence"]): Action => ({
  visited: new Map(),
  passed: new Map(),
  ended: new Map(),
  evidence,
  recent: new Set(),
});
/** An action that starts with a commit. */
export type GroupAction = {
  action: Action;
  /** Gives the engine the rows that the commit saved. */
  saved: (rows: OutboxItem[]) => void;
  /** Ends the hold on automatic work. */
  release: () => void;
};
type DeliveryWork = { served: Set<string>; result: Promise<void> };
/** The state of one recipient: the facts of the summary, and its schedule. */
type PairStep = PairFacts & {
  /** The next automatic attempt. Infinite while something else must end first. */
  due: number;
};

/**
 * The next network time after a failed attempt: the later of ordinary
 * backoff from the attempt start and the server's absolute deadline.
 */
export function nextNetworkTime(
  started: number,
  attempts: number,
  retryAt: number | null,
): number {
  return Math.max(started + backoff(attempts, null), retryAt ?? 0);
}
export class DeliveryEngine {
  private profileCompletions?: Set<string>;
  private profileSkipped?: Set<string>;
  private profileWarnings?: Set<string>;
  /**
   * The working set: every unfinished record that this tab knows. Only
   * `install`, `learn` and `forget` change it. A full read and a commit both
   * hold whole groups, so it has every unfinished member of a group.
   */
  private open = new Map<string, OutboxItem>();
  private groups = new Map<string, Map<string, OutboxItem>>();
  /** The full read that runs now, and the one that must follow it. */
  private reading: Promise<boolean> | undefined;
  private following: Promise<boolean> | undefined;
  /** Rows since the start of the full read. An absent record is undefined. */
  private newer: Map<string, OutboxItem | undefined> | undefined;
  /** Set after a failed full read. Automatic work waits for the next one. */
  private listRetryAt = 0;
  /** What the next microtask tells the listeners. */
  private news:
    | {
        all?: OutboxItem[];
        unreadable?: boolean;
        rows: Map<string, OutboxItem | undefined>;
      }
    | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** An automatic pass runs. The network timer waits for its end. */
  private passing = false;
  /** A failed read of one record delays that record alone. */
  private recordRetryAt = new Map<string, number>();
  /** Local read or send-mark backoff can clear on Resume. Server waits cannot. */
  private peerWaits = new PairMap<number>(() => this.touch());
  private serverWaits = new PairMap<number>(() => this.touch());
  /** Evidence for the next request, bound to the saved recipient version. */
  private continuations = new Map<string, Map<string, Continuation>>();
  /** Records whose last failure came from a recipient, not from the record. */
  private recipientFailed = new Set<string>();
  private pendingRevision = 0;
  private readRevision = new WeakMap<PeerDelivery, number>();
  private pendingWrites = new PairMap<PendingWrite>(() => this.touch());
  /** Recipients with an attempt running in this tab, and its phase. */
  private activePeers = new PairMap<{ id: string; phase: AttemptPhase }>(() =>
    this.touch(),
  );
  /** Attempts between their send-mark transaction and the POST dispatch. */
  private marking = new Map<string, Set<Promise<void>>>();
  /** The timer for local writes. It never waits for network work. */
  private localTimer: ReturnType<typeof setTimeout> | undefined;
  /** Record commands in order. A queued command goes before new automatic work. */
  private commands = new Map<string, Promise<unknown>>();
  /** How many commands are queued or running for each record. */
  private busy = new Map<string, number>();
  /** Records that a Discard is about to delete. No new attempt starts. */
  private locked = new Set<string>();
  private listeners = new Set<DeliveryListener>();
  private inFlight = new Map<string, DeliveryWork>();
  /** Newly saved groups take their first turn through the signing action. */
  private initialDelivery = new Map<string, number>();
  /** The actions that still collect evidence. */
  private actions = new Set<Action>();
  /** Records in actions, with the recipients whose turn there is over. */
  private groupTurns = new Map<string, Set<ReadonlySet<string>>>();
  constructor(private store: LocalStore) {
    for (const change of ["online", "offline"])
      window.addEventListener(change, () => void this.tick());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void this.tick();
    });
  }
  /** Adds a listener and starts one full read for it. */
  subscribe(listener: DeliveryListener): () => void {
    this.listeners.add(listener);
    void this.readList();
    return () => this.listeners.delete(listener);
  }
  /**
   * Keeps the rows of a page and draws after each change. While a full read
   * fails, `unreadable` is true, and the rows are the last known ones. No
   * draw comes before the first full read ended, unless the page has rows.
   */
  watch(
    draw: (
      rows: OutboxItem[],
      unreadable: boolean,
      kind: DeliveryNews["kind"],
    ) => void,
    initial?: OutboxItem[],
  ): () => void {
    let rows = new Map(initial?.map((row) => [row.id, row]));
    let started = initial !== undefined;
    let unreadable = false;
    return this.subscribe((news) => {
      if (news.kind === "all")
        rows = new Map(news.items.map((row) => [row.id, row]));
      if (news.kind === "rows") {
        for (const row of news.items) rows.set(row.id, row);
        for (const id of news.gone) rows.delete(id);
      }
      if (news.kind === "all" || news.kind === "unreadable") {
        started = true;
        unreadable = news.kind === "unreadable";
      }
      if (started) draw([...rows.values()].sort(byAge), unreadable, news.kind);
    });
  }
  /** A fact in memory changed. The timers and the readers follow it. */
  private touch() {
    if (this.news) return;
    this.news = { rows: new Map() };
    queueMicrotask(() => this.tell());
  }
  /** Sends what one synchronous block changed. */
  private tell() {
    const { all, unreadable, rows } = this.news!;
    this.news = undefined;
    this.arm();
    const news: DeliveryNews[] = [];
    if (all) news.push({ kind: "all", items: all });
    if (unreadable) news.push({ kind: "unreadable" });
    if (rows.size)
      news.push({
        kind: "rows",
        items: [...rows.values()].filter((row) => row !== undefined),
        gone: [...rows].flatMap(([id, row]) => (row ? [] : [id])),
      });
    if (!news.length) news.push({ kind: "memory" });
    const unfinished = [...this.open.values()];
    for (const item of news)
      for (const listener of this.listeners)
        notifyListener((news) => listener(news, unfinished), item);
  }
  private place(row: OutboxItem) {
    const members = this.groups.get(row.group) ?? new Map();
    if (isFinished(row)) {
      this.open.delete(row.id);
      members.delete(row.id);
    } else {
      this.open.set(row.id, row);
      members.set(row.id, row);
    }
    if (members.size) this.groups.set(row.group, members);
    else this.groups.delete(row.group);
  }
  /** Takes in a row that this tab read or saved. */
  private learn(row: OutboxItem, revision = this.pendingRevision) {
    const known = this.open.get(row.id);
    if (known && sameFacts(known, row)) {
      // The readers hold the known row. The read can still show that an
      // older pending write is superseded.
      this.newer?.set(row.id, known);
      this.stamp(known, revision);
      this.note(row.id, known);
      if (this.pendingWrites.has(row.id)) this.touch();
      return;
    }
    this.newer?.set(row.id, row);
    this.stamp(row, revision);
    this.note(row.id, row);
    this.place(row);
    this.touch();
    this.news!.rows.set(row.id, row);
  }
  /** Drops a record that a read or a transaction did not find. */
  private forget(id: string) {
    this.newer?.set(id, undefined);
    this.note(id, "gone");
    const known = this.open.get(id);
    this.open.delete(id);
    if (known) this.groups.get(known.group)?.delete(id);
    this.dropFacts(id);
    this.touch();
    this.news!.rows.set(id, undefined);
  }
  /** Each running action keeps the newest row of the records that it needs. */
  private note(id: string, row: OutboxItem | "gone") {
    for (const { evidence, recent } of this.actions)
      if (evidence.has(id)) {
        evidence.set(id, row);
        recent.add(id);
      }
  }
  private learnOrForget(
    id: string,
    row: OutboxItem | undefined,
    revision?: number,
  ) {
    if (row) this.learn(row, revision);
    else this.forget(id);
  }
  /** Takes in a full read. Rows that this tab got meanwhile are newer. */
  private install(rows: OutboxItem[], revision: number) {
    const newer = this.newer!;
    const items = rows.flatMap((row) => {
      if (!newer.has(row.id)) this.stamp(row, revision);
      const latest = newer.has(row.id) ? newer.get(row.id) : row;
      newer.delete(row.id);
      return latest ? [latest] : [];
    });
    // A record that this tab committed during the read is not in the list.
    for (const row of newer.values()) if (row) items.push(row);
    items.sort(byAge);
    this.open.clear();
    this.groups.clear();
    for (const row of items) this.place(row);
    const present = new Set(items.map(({ id }) => id));
    for (const id of new Set([
      ...this.recordRetryAt.keys(),
      ...this.peerWaits.ids(),
      ...this.serverWaits.ids(),
      ...this.continuations.keys(),
      ...this.pendingWrites.ids(),
    ])) {
      if (!present.has(id)) this.dropFacts(id);
      else if (!this.open.has(id)) this.dropWaits(id);
    }
    if (this.actions.size) {
      const rows = new Map(items.map((row) => [row.id, row]));
      for (const { evidence } of this.actions)
        for (const id of evidence.keys())
          evidence.set(id, rows.get(id) ?? "gone");
    }
    this.listRetryAt = 0;
    this.touch();
    this.news!.all = items;
  }
  private dropWaits(id: string) {
    this.recordRetryAt.delete(id);
    this.peerWaits.delete(id);
    this.serverWaits.delete(id);
    this.continuations.delete(id);
  }
  private dropFacts(id: string) {
    this.dropWaits(id);
    this.pendingWrites.delete(id);
  }
  private stamp(row: OutboxItem, revision: number) {
    for (const peer of Object.values(row.peers))
      this.readRevision.set(
        peer,
        Math.max(this.readRevision.get(peer) ?? 0, revision),
      );
  }
  /** One full read at a time, for every caller. True when it worked. */
  private readList(): Promise<boolean> {
    return (this.reading ??= this.readNow());
  }
  private async readNow(): Promise<boolean> {
    const revision = this.pendingRevision;
    this.newer = new Map();
    try {
      this.install(await this.items(), revision);
      return true;
    } catch {
      this.listRetryAt = Date.now() + BASE_DELAY;
      this.touch();
      this.news!.unreadable = true;
      return false;
    } finally {
      this.newer = this.reading = undefined;
    }
  }
  /** Every record, for a caller that needs the records and not their state. */
  async items(): Promise<OutboxItem[]> {
    return (await this.store.list<OutboxItem>("outbox")).sort(byAge);
  }
  /** True means that the next profile read needs current server data. */
  async restorePendingProfileReceipts(
    identity: string,
    options: {
      signal?: AbortSignal;
      checking?: () => void;
      pending?: () => void;
      invalidate?: () => void;
      unconfirmable?: () => void;
    } = {},
  ): Promise<boolean> {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15000),
      ...(options.signal ? [options.signal] : []),
    ]);
    let current = false;
    const seen = (this.profileCompletions ??= new Set<string>());
    const skipped = (this.profileSkipped ??= new Set<string>());
    const warned = (this.profileWarnings ??= new Set<string>());
    const keys = new Map<string, { receipt: Receipt; key: string }>();
    const observe = (key: string, receipt: Receipt, newlyChecked = false) => {
      forgetMaterializedReceipt(receipt);
      if (newlyChecked || !seen.has(key)) {
        current = true;
        options.invalidate?.();
      }
      seen.add(key);
    };
    const finish = async (
      receipt: Receipt,
      key: string,
      unconfirmable = false,
    ) => {
      signal.throwIfAborted();
      try {
        await this.store.put(
          "prefs",
          key,
          unconfirmable ? "unconfirmable" : true,
        );
      } catch {
        signal.throwIfAborted();
        // Retry the same evidence. A failed write does not change the outcome.
        skipped.add(key);
        try {
          await this.store.put(
            "prefs",
            key,
            unconfirmable ? "unconfirmable" : true,
          );
        } catch {
          /* Skip in this session if storage cannot retain the marker. */
        }
      }
      signal.throwIfAborted();
      observe(key, receipt, true);
      if (unconfirmable && !warned.has(key)) {
        warned.add(key);
        options.unconfirmable?.();
      }
    };
    const restore = async () => {
      let items: OutboxItem[];
      try {
        items = await this.items();
      } catch {
        signal.throwIfAborted();
        return false;
      }
      const candidates = items.flatMap((item) => {
        // Filter saved issuer and action before decoding potentially large bodies.
        if (!item || item.identity !== identity) return [];
        if (typeof item.transport !== "string") return [];
        if (!item.transport.includes('"identity.profile"')) return [];
        try {
          const transport = JSON.parse(item.transport) as Transport;
          if (!transport || !Object.hasOwn(transport, "body"))
            throw new Error("The stored profile has no body field.");
          const { envelope } = transport;
          if (
            envelope.header.issuer !== identity ||
            envelope.header.action.kind !== "identity.profile"
          )
            return [];
          return Object.entries(item.peers).flatMap(([id, peer]) => {
            const target = savedPeer(item, id);
            return target &&
              localPeer(target) &&
              peer.state === "accepted" &&
              peer.receipt &&
              viewPending(peer.receipt)
              ? [{ item, target, receipt: peer.receipt }]
              : [];
          });
        } catch {
          return [];
        }
      });
      signal.throwIfAborted();
      if (candidates.length) options.checking?.();
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, candidates.length) }, async () => {
          for (;;) {
            signal.throwIfAborted();
            const candidate = candidates[next++];
            if (!candidate) return;
            const { item, target, receipt } = candidate;
            let key: string;
            try {
              key =
                "profile-materialized:" +
                contentHash(
                  utf8(
                    JSON.stringify([
                      new URL(target.base, location.origin).href.replace(
                        /\/$/,
                        "",
                      ),
                      receipt.id,
                      receipt.envelope_hash,
                      receipt.body_hash ?? null,
                      receipt.body_status,
                      receipt.cursor,
                      storedEnvelopeHash(item.transport),
                      (JSON.parse(item.transport) as Transport).envelope.header
                        .content?.hash ?? null,
                    ]),
                  ),
                );
            } catch {
              continue;
            }
            if (skipped.has(key)) {
              observe(key, receipt);
              continue;
            }
            let marker: unknown;
            try {
              marker = await this.store.get<unknown>("prefs", key);
            } catch {
              signal.throwIfAborted();
              skipped.add(key);
              observe(key, receipt);
              continue;
            }
            signal.throwIfAborted();
            if (marker === true || marker === "unconfirmable") {
              observe(key, receipt);
              continue;
            }
            let classified: Classified;
            for (;;) {
              let variantError: unknown;
              classified = await classifyReceipt(
                item,
                receipt,
                async (event) => {
                  try {
                    return await objectBytes(
                      `/events/${encodeURIComponent(event)}`,
                      20480,
                      { peer: target, signal },
                    );
                  } catch (error) {
                    variantError = error;
                    throw error;
                  }
                },
              );
              signal.throwIfAborted();
              if (!variantError) break;
              if (!transientReceiptFailure(variantError)) break;
              await abortable(
                new Promise<void>((resolve) => setTimeout(resolve, 200)),
                signal,
              );
            }
            signal.throwIfAborted();
            if (classified.state !== "accepted") {
              await finish(receipt, key, true);
              continue;
            }
            keys.set(receipt.id, { receipt, key });
            let live: Receipt;
            try {
              live = await getReceipt(item.id, {
                peer: target,
                signal,
                cache: "no-store",
              });
            } catch (error) {
              signal.throwIfAborted();
              if (!transientReceiptFailure(error)) {
                await finish(receipt, key, true);
                continue;
              }
              rememberAcceptedReceipt(receipt, target);
              current = true;
              continue;
            }
            if (receiptMaterialized(live, receipt)) await finish(receipt, key);
            else if (
              !receiptBindingMatches(live, receipt) ||
              !viewPending(live)
            )
              await finish(receipt, key, true);
            else {
              rememberAcceptedReceipt(receipt, target);
              current = true;
              options.pending?.();
            }
          }
        }),
      );
      const terminal = async (accepted: Receipt, unconfirmable = false) => {
        const saved = keys.get(accepted.id);
        if (saved && receiptBindingMatches(accepted, saved.receipt))
          await finish(accepted, saved.key, unconfirmable);
      };
      await waitForMaterialization(
        { signal },
        {
          signal,
          receipts: new Set([...keys.values()].map(({ receipt }) => receipt)),
          completed: (accepted) => terminal(accepted),
          unconfirmable: (accepted) => terminal(accepted, true),
        },
      );
      signal.throwIfAborted();
      return current;
    };
    try {
      return await abortable(restore(), signal);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (signal.aborted || transientReceiptFailure(error))
        throw new MaterializationPendingError();
      return current;
    } finally {
      controller.abort();
    }
  }
  /**
   * Reads one record. The readers and the scheduler learn the result. A
   * failed read delays the record, and later records of its group wait.
   */
  private async fresh(id: string): Promise<OutboxItem | undefined> {
    const revision = this.pendingRevision;
    const row = await this.store
      .get<OutboxItem>("outbox", id)
      .catch((error) => {
        this.waitRecord(id);
        throw error;
      });
    if (this.recordRetryAt.delete(id)) this.touch();
    this.learnOrForget(id, row, revision);
    return row;
  }
  /**
   * Reads the list after a change from outside the engine, and gives each
   * due record its turn. A read that already runs can be older than the
   * change, so one more follows it.
   */
  async invalidate() {
    if (this.reading)
      this.following ??= this.reading.then(() => {
        this.following = undefined;
        return this.readList();
      });
    if (await (this.following ?? this.readList())) void this.deliverDue();
  }
  /**
   * Starts an action that saves new records first. Its turns exist before a
   * reader can see the records. Automatic work waits until the release.
   * Local saves still run.
   */
  holdAutomatic(ids: string[]): GroupAction {
    const action = this.beginAction(ids);
    this.beginTurns(ids, action);
    for (const id of ids)
      this.initialDelivery.set(id, (this.initialDelivery.get(id) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.actions.delete(action);
      for (const end of action.ended.values()) end();
      for (const id of ids) {
        const remaining = (this.initialDelivery.get(id) ?? 1) - 1;
        if (remaining) this.initialDelivery.set(id, remaining);
        else this.initialDelivery.delete(id);
      }
      this.touch();
    };
    return {
      action,
      saved: (rows) => {
        for (const row of rows) this.learn(row);
      },
      release,
    };
  }
  /** Starts to collect evidence for the records that a caller named. */
  private beginAction(ids: string[]): Action {
    const action = newAction(new Map(ids.map((id) => [id, undefined])));
    this.actions.add(action);
    return action;
  }
  /**
   * Runs one turn for each named record, and then reports on all of them.
   * After the last turn it reads each record again that still lacks an
   * acceptance, because another tab can have saved one. A record that this
   * tab read or saved during the last turn needs no such read. A failed read
   * keeps what the action knows.
   */
  private async report(
    ids: string[],
    action: Action,
    turn: (id: string) => Promise<unknown>,
  ): Promise<ActionResult> {
    const errors: { id: string; error: unknown }[] = [];
    const run = (id: string, work: Promise<unknown>) =>
      work.catch((error) => errors.push({ id, error }));
    const { evidence, recent } = action;
    for (const id of ids) {
      recent.clear();
      await run(id, turn(id));
    }
    await Promise.all(
      ids.map(async (id) => {
        const row = evidence.get(id);
        const known = row === "gone" || (row && isFinished(row));
        if (!known && !recent.has(id)) await run(id, this.fresh(id));
      }),
    );
    this.actions.delete(action);
    const members = ids.map((id): MemberResult => {
      const row = evidence.get(id) ?? "not read";
      if (typeof row === "string")
        return { id, record: row, saving: this.pendingWrites.has(id) };
      const record = this.summary(row);
      return { id, record, saving: record.saving };
    });
    return { members, error: errors[0] };
  }
  /** Starts the retry loop. Called after the app has storage. */
  start() {
    void this.tick();
  }

  /**
   * The pending write that still stands for a saved recipient. A saved
   * acceptance, or a newer send mark or outcome from another attempt,
   * supersedes a pending write that is not an acceptance, by the same rule
   * as the merge. A superseded write only waits for its local transaction,
   * which changes nothing and retires it.
   */
  private liveWrite(id: string, peerId: string, stored?: PeerDelivery) {
    const write = this.pendingWrites.get(id, peerId);
    if (!write || !stored) return write;
    if (stored.state === "accepted") return undefined;
    if (write.outcome.state === "accepted") return write;
    // An older snapshot cannot prove that a later pending outcome was superseded.
    if ((this.readRevision.get(stored) ?? Infinity) < write.revision)
      return write;
    return stored.sendAttempt === write.attempt ||
      unchangedSince(stored, write.seen)
      ? write
      : undefined;
  }
  /**
   * The unfinished records of the group that come before this one. A stopped
   * record counts too, because a Resume can give it work again.
   */
  private earlier(item: OutboxItem): OutboxItem[] {
    return [...(this.groups.get(item.group)?.values() ?? [])].filter(
      (other) => other.order < item.order,
    );
  }
  /**
   * Group order for one recipient. Only an earlier record that has this
   * recipient and has not delivered to it can hold the child there. A
   * pending result that is not an acceptance holds it until that write
   * resolves; its local retry wakes the timer. A failed read of the earlier
   * record holds it until that read retries. Nothing is copied into the
   * child, so the wait ends with its cause.
   */
  private holdUntil(
    earlier: OutboxItem[],
    peerId: string,
    now = Date.now(),
  ): number {
    let until = 0;
    for (const parent of earlier) {
      if (parent.stopped) continue;
      const stored = parent.peers[peerId];
      if (!stored || stored.state === "accepted") continue;
      const write = this.liveWrite(parent.id, peerId, stored);
      if (write?.outcome.state === "accepted") continue;
      if (write) return Infinity;
      const read = this.recordRetryAt.get(parent.id) ?? 0;
      if (read > now) until = Math.max(until, read);
    }
    return until;
  }
  /**
   * Gives each unfinished earlier record of the group its turn at one
   * recipient. The action needs a row that it saw itself, because another
   * tab can have stopped, resumed or tried that record before. A failed read
   * holds the later record until that read retries. True when this took
   * time, so the row of the later record can be old.
   */
  private async serveEarlier(
    item: OutboxItem,
    peerId: string,
    explicit: boolean,
    action: Action,
    since: number,
  ): Promise<boolean> {
    /** The newest row of an earlier record, unless it is done here. */
    const waiting = (id: string) => {
      const row = this.open.get(id);
      const peer = row?.peers[peerId];
      return peer && peer.state !== "accepted" ? { row, peer } : undefined;
    };
    const earlier = this.earlier(item).map(({ id }) => id);
    const unseen = earlier.filter(
      (id) => waiting(id) && !action.evidence.get(id),
    );
    await Promise.all(
      unseen.map((id) => {
        action.evidence.set(id, undefined);
        return this.fresh(id).catch(() => {});
      }),
    );
    let worked = unseen.length > 0;
    for (const id of earlier) {
      const { row, peer } = waiting(id) ?? {};
      if (!peer || row?.stopped) continue;
      if (this.peersIn(action.visited, id).has(peerId)) continue;
      const write = this.liveWrite(id, peerId, peer);
      // A result from this traversal already took a turn.
      if (
        write &&
        (write.outcome.state === "accepted" || write.revision > since)
      )
        continue;
      if (!explicit && (this.recordRetryAt.get(id) ?? 0) > Date.now()) continue;
      worked = true;
      await this.commands.get(id);
      await this.deliverWithTurns(
        id,
        explicit,
        action,
        new Set([peerId]),
      ).catch(() => {});
    }
    return worked;
  }
  /**
   * The state of one recipient. The timer, the automatic pass, the record's
   * own turn and the pages all read this answer. `inTurn` asks for the record
   * whose turn runs, so its own work does not hold it.
   */
  private step(
    item: OutboxItem,
    peerId: string,
    earlier: OutboxItem[],
    inTurn = false,
  ): PairStep {
    const { id } = item;
    const peer = item.peers[peerId];
    const now = Date.now();
    // A pending write suppresses network work for its own recipient.
    const write = this.liveWrite(id, peerId, peer);
    const hold = this.holdUntil(earlier, peerId, now);
    const wait = Math.max(
      Number.isFinite(peer.nextAttempt) ? peer.nextAttempt! : 0,
      this.recordRetryAt.get(id) ?? 0,
      this.networkWait(id, peerId),
      inTurn ? 0 : this.listRetryAt,
    );
    // Only a user, a connection or a new record ends one of these.
    const barred: Obstacle | undefined =
      peer.failure === "unresolved"
        ? { kind: "no address" }
        : item.stopped
          ? { kind: "stopped" }
          : peer.state === "refused" || peer.nextAttempt === null
            ? { kind: "refused" }
            : navigator.onLine
              ? undefined
              : { kind: "connection" };
    const obstacle: Obstacle | undefined = write
      ? { kind: "save", at: write.retryAt }
      : hold > now
        ? { kind: "earlier record", at: hold }
        : (barred ?? (wait > now ? { kind: "wait", at: wait } : undefined));
    const running = inTurn ? undefined : this.activePeers.get(id, peerId);
    // A turn that is still to come waits for nothing else than these two.
    const turn =
      !inTurn &&
      peer.state !== "accepted" &&
      [...(this.groupTurns.get(id) ?? [])].some((done) => !done.has(peerId));
    const work =
      running?.phase ??
      (turn && obstacle?.kind !== "save" && obstacle?.kind !== "earlier record"
        ? "turn"
        : undefined);
    // Work for another recipient, a command or the signing action.
    const held =
      turn ||
      this.initialDelivery.has(id) ||
      (!inTurn && (this.activePeers.has(id) || this.busy.has(id)));
    return {
      ...(write ? { unsaved: write.outcome } : {}),
      ...(running ? { attempt: running.id } : {}),
      ...(work ? { work } : {}),
      ...(obstacle ? { obstacle } : {}),
      held: held && !work,
      waited:
        this.recordRetryAt.has(id) ||
        this.peerWaits.has(id, peerId) ||
        this.serverWaits.has(id, peerId),
      next: {
        kind:
          this.continuation(id, peerId, peer)?.kind ??
          (this.looksUpFirst(peer) ? "receipt" : "send"),
        at: wait,
      },
      // The end of a hold is a time too. The page then shows the next
      // obstacle, also when no attempt follows.
      due:
        hold > now
          ? hold
          : held || (!inTurn && this.inFlight.has(id)) || write || barred
            ? Infinity
            : wait,
    };
  }
  /** The earliest automatic network time of a record. */
  private dueFor(item: OutboxItem): number {
    let due = Infinity;
    const earlier = this.earlier(item);
    for (const [peerId, peer] of Object.entries(item.peers))
      if (peer.state !== "accepted")
        due = Math.min(due, this.step(item, peerId, earlier).due);
    return due;
  }
  private continuation(id: string, peerId: string, peer: PeerDelivery) {
    const saved = this.continuations.get(id)?.get(peerId);
    return saved && unchangedSince(peer, saved.seen)
      ? saved.request
      : undefined;
  }
  private rememberRequest(
    id: string,
    peerId: string,
    seen: PeerDelivery,
    request?: DeferredRequest,
  ) {
    let requests = this.continuations.get(id);
    if (!request) {
      requests?.delete(peerId);
      if (!requests?.size) this.continuations.delete(id);
      return;
    }
    if (!requests) this.continuations.set(id, (requests = new Map()));
    requests.set(peerId, { seen, request });
  }
  private networkWait(id: string, peerId: string) {
    return Math.max(
      this.peerWaits.get(id, peerId) ?? 0,
      this.serverWaits.get(id, peerId) ?? 0,
    );
  }
  /** True when the next attempt for this saved row asks for the receipt first. */
  private looksUpFirst(peer: PeerDelivery): boolean {
    return (
      peer.verifyReceipt === true ||
      peer.state !== "queued" ||
      peer.sendStarted !== undefined ||
      !navigator.onLine
    );
  }
  /** The one delivery summary for a record. Every page draws from it. */
  summary(row: OutboxItem): RecordSummary {
    const earlier = this.earlier(row);
    return summarize(
      row,
      Object.fromEntries(
        Object.keys(row.peers).map((peerId) => [
          peerId,
          this.step(row, peerId, earlier),
        ]),
      ),
      Date.now(),
    );
  }
  /**
   * Arms both timers from the facts in memory. Each change of a fact ends
   * here. The local timer never waits for network work.
   */
  private arm() {
    // The end of a full read, and of a pass, arms the timer again.
    let due = (!this.reading && this.listRetryAt) || Infinity;
    if (!this.reading && !this.passing)
      for (const row of this.open.values())
        due = Math.min(due, this.dueFor(row));
    clearTimeout(this.timer);
    this.timer = this.alarm(due, 250, () => void this.tick());
    let local = Infinity;
    for (const id of this.pendingWrites.ids())
      for (const [, write] of this.pendingWrites.entries(id))
        if (!write.running) local = Math.min(local, write.retryAt);
    clearTimeout(this.localTimer);
    this.localTimer = this.alarm(local, 0, () => void this.commitDueWrites());
  }
  private alarm(at: number, soonest: number, run: () => void) {
    return Number.isFinite(at)
      ? setTimeout(
          run,
          Math.min(Math.max(soonest, at - Date.now()), MAX_TIMER_DELAY),
        )
      : undefined;
  }
  /** Retries every local write that is due. No network request runs. */
  private async commitDueWrites() {
    const now = Date.now();
    for (const id of this.pendingWrites.ids())
      for (const [peerId, write] of this.pendingWrites.entries(id))
        if (write.retryAt <= now) await this.commitWrite(id, peerId);
  }
  /** Saves what is due, reads the list and gives each due record its turn. */
  async tick() {
    // A time came. The pages show it before the reads end.
    this.touch();
    await this.commitDueWrites();
    if (await this.readList()) await this.deliverDue();
  }
  /**
   * Gives each due record its turn, in group order. One pass runs at a time.
   * The timer comes back for the records that it did not reach.
   */
  private async deliverDue() {
    if (this.passing) return;
    this.passing = true;
    // The full read that starts the pass saw each of these rows.
    const evidence = new Map(this.open);
    try {
      for (const { id } of [...evidence.values()].sort(byAge)) {
        const row = this.open.get(id);
        // A failed record delays its own group. The other groups stay due.
        if (row && this.dueFor(row) <= Date.now())
          await this.deliverWithTurns(id, false, newAction(evidence)).catch(
            () => {},
          );
      }
    } finally {
      this.passing = false;
      this.touch();
    }
  }
  private peersIn(turns: Map<string, Set<string>>, id: string): Set<string> {
    let peers = turns.get(id);
    if (!peers) turns.set(id, (peers = new Set()));
    return peers;
  }
  /**
   * Registers the turns of a user's action, before its work starts. The
   * start and the end of the action call `touch`.
   */
  private beginTurns(ids: string[], action: Action) {
    for (const id of ids) {
      const passed = this.peersIn(action.passed, id);
      let turns = this.groupTurns.get(id);
      if (!turns) this.groupTurns.set(id, (turns = new Set()));
      turns.add(passed);
      action.ended.set(id, () => {
        turns.delete(passed);
        if (!turns.size && this.groupTurns.get(id) === turns)
          this.groupTurns.delete(id);
      });
    }
  }
  /**
   * Delivers one record. Automatic delivery follows each peer's own schedule
   * and skips stopped records, unresolved peers and peers with a pending
   * local write. An explicit attempt first retries pending writes once, then
   * runs now for every other recipient.
   */
  private async deliverWithTurns(
    id: string,
    explicit: boolean,
    action: Action,
    recipients?: ReadonlySet<string>,
  ): Promise<void> {
    const visited = this.peersIn(action.visited, id);
    if (recipients) {
      recipients = new Set(
        [...recipients].filter((peer) => !visited.has(peer)),
      );
      if (!recipients.size) return;
    }
    const running = this.inFlight.get(id);
    if (running) {
      if (!recipients) return running.result;
      // Joining counts only the recipients that the running attempt served.
      await running.result.catch(() => {});
      for (const peer of running.served)
        if (recipients.has(peer)) visited.add(peer);
      return this.deliverWithTurns(id, explicit, action, recipients);
    }
    // Discard joins work that already started. Only new work waits behind it.
    if (this.locked.has(id)) {
      await this.commands.get(id);
      return this.deliverWithTurns(id, explicit, action, recipients);
    }
    const served = new Set<string>();
    const result = this.deliverNow(
      id,
      explicit,
      action,
      visited,
      served,
      recipients,
    )
      .catch((error) => {
        // A recipient failure already has its own wait or pending write.
        // Only a failure outside the recipient loop delays the record.
        if (!this.recipientFailed.delete(id)) this.waitRecord(id);
        throw error;
      })
      // The end of the command or of the pass sends the news.
      .finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, { served, result });
    return result;
  }
  private async deliverNow(
    id: string,
    explicit: boolean,
    action: Action,
    visited: Set<string>,
    served: Set<string>,
    recipients?: ReadonlySet<string>,
  ): Promise<void> {
    const since = this.pendingRevision;
    /** The row for the next attempt. Other work in between makes it old. */
    let next = await this.fresh(id);
    if (!next || (recipients && next.stopped)) return;
    let storageFailure: { error: unknown } | undefined;
    const { peers } = next;
    const selected = Object.keys(peers).filter(
      (peerId) =>
        peers[peerId].state !== "accepted" &&
        (!recipients || recipients.has(peerId)) &&
        !visited.has(peerId),
    );
    const passed = this.peersIn(action.passed, id);
    const pass = (peerId: string) => {
      if (passed.has(peerId)) return;
      passed.add(peerId);
      this.touch();
    };
    // Retry local writes before a slow network request can hold this turn.
    for (const peerId of selected) {
      const pendingWrite = this.pendingWrites.get(id, peerId);
      if (pendingWrite && (explicit || pendingWrite.retryAt <= Date.now())) {
        served.add(peerId);
        visited.add(peerId);
        pass(peerId);
        next = undefined;
        if (!(await this.commitWrite(id, peerId)))
          storageFailure ??= { error: pendingWrite.lastError };
      }
    }
    for (const [index, peerId] of selected.entries()) {
      // A turn can end without an attempt, for example behind a hold.
      if (index) pass(selected[index - 1]);
      let current = next ?? (await this.fresh(id));
      next = undefined;
      // An automatic attempt runs only when this recipient is due.
      // Eligibility can change between recipients.
      const eligible = (row: OutboxItem) => {
        const peer = row.peers[peerId];
        if (!peer || peer.state === "accepted") return false;
        const pending = this.liveWrite(id, peerId, peer);
        if (pending && explicit)
          storageFailure ??= { error: pending.lastError };
        return (
          !pending &&
          (explicit || this.step(row, peerId, [], true).due <= Date.now())
        );
      };
      if (!current) return;
      if (!eligible(current)) continue;
      if (await this.serveEarlier(current, peerId, explicit, action, since)) {
        current = await this.fresh(id);
        if (!current) return;
        if (!eligible(current)) continue;
      }
      const row = current;
      const groupHeld = () =>
        this.holdUntil(this.earlier(row), peerId) > Date.now();
      if (groupHeld()) continue;
      const peer = row.peers[peerId];
      served.add(peerId);
      visited.add(peerId);
      pass(peerId);
      const started = Date.now();
      // Random, so two attempts that start in the same millisecond differ.
      const attemptId = crypto.randomUUID();
      const phase = (phase: AttemptPhase) =>
        this.activePeers.set(id, peerId, { id: attemptId, phase });
      phase(this.looksUpFirst(peer) ? "lookup" : "mark");
      try {
        const result = await this.attempt(
          row,
          peerId,
          peer,
          started,
          attemptId,
          explicit,
          groupHeld,
          phase,
        );
        if (result.kind === "mark-failed") {
          // The mark failed before the POST. Keep any wait from the lookup.
          const retryAt = this.waitPeer(id, peerId);
          if (result.deadline !== null && peer.nextAttempt !== null) {
            await this.saveOutcome(
              id,
              peerId,
              peer,
              {
                ...peer,
                attempt: attemptId,
                nextAttempt: Math.max(
                  peer.nextAttempt ?? 0,
                  result.deadline,
                  retryAt,
                ),
              },
              attemptId,
            );
          }
          storageFailure ??= { error: result.error };
        } else if (result.kind === "outcome") {
          const { outcome, next } = result;
          const failure = await this.saveOutcome(
            id,
            peerId,
            peer,
            outcome,
            attemptId,
            () => {
              this.rememberRequest(id, peerId, outcome, next);
              // The outcome holds the time of both waits. A server deadline
              // that is still ahead also binds a later outcome.
              this.peerWaits.delete(id, peerId);
              if (
                outcome.state === "accepted" ||
                (this.serverWaits.get(id, peerId) ?? 0) <= Date.now()
              )
                this.serverWaits.delete(id, peerId);
            },
          );
          if (failure) storageFailure ??= failure;
        }
      } catch (error) {
        // Other recipients of this record can still have work due.
        this.waitPeer(id, peerId);
        storageFailure ??= { error };
      } finally {
        this.activePeers.delete(id, peerId);
      }
    }
    if (storageFailure) {
      this.recipientFailed.add(id);
      throw storageFailure.error;
    }
  }
  private waitPeer(
    id: string,
    peerId: string,
    until = Date.now() + BASE_DELAY,
  ) {
    const next = Math.max(this.peerWaits.get(id, peerId) ?? 0, until);
    this.peerWaits.set(id, peerId, next);
    return next;
  }
  private waitRecord(id: string) {
    this.recordRetryAt.set(id, Date.now() + BASE_DELAY);
    this.touch();
  }
  /**
   * Merges one outcome. A failed write becomes a pending write in this tab.
   * The attempt ends together with the new state, so no reader sees the
   * outcome of an attempt that still seems to run.
   */
  private async saveOutcome(
    id: string,
    peerId: string,
    seen: PeerDelivery,
    outcome: PeerDelivery,
    attempt: string,
    ended = () => {},
  ): Promise<{ error: unknown } | undefined> {
    try {
      const saved = await this.mergeWrite(id, peerId, outcome, seen, attempt);
      this.learnOrForget(id, saved);
      return undefined;
    } catch (error) {
      this.pendingWrites.set(id, peerId, {
        revision: ++this.pendingRevision,
        outcome: Object.freeze({ ...outcome }),
        seen: Object.freeze({ ...seen }),
        attempt,
        retryAt: Date.now() + LOCAL_RETRY_DELAY,
        failures: 1,
        lastError: error,
      });
      return { error };
    } finally {
      ended();
      this.activePeers.delete(id, peerId);
    }
  }
  /**
   * One transaction rereads the record and merges only this recipient. It
   * keeps the stop flag and every sibling. A removed record or recipient
   * stays removed. A merge that keeps every saved fact writes nothing, so a
   * superseded write retires without a put.
   */
  private mergeWrite(
    id: string,
    peerId: string,
    outcome: PeerDelivery,
    seen: PeerDelivery,
    attempt: string,
  ) {
    return this.store.mergeOutbox(id, (stored) => {
      const current = stored.peers[peerId];
      if (!current) return stored;
      const merged = mergePeer(current, outcome, seen, attempt);
      if (JSON.stringify(merged) === JSON.stringify(current)) return stored;
      return {
        ...stored,
        peers: { ...stored.peers, [peerId]: merged },
      };
    });
  }
  /**
   * Replays one pending write with its original outcome and merge identity.
   * True when it committed, was superseded by the merge, or found its record
   * or recipient removed.
   */
  private commitWrite(id: string, peerId: string): Promise<boolean> {
    const write = this.pendingWrites.get(id, peerId);
    if (!write) return Promise.resolve(true);
    if (write.running) return write.running;
    const running = (async () => {
      try {
        const saved = await this.mergeWrite(
          id,
          peerId,
          write.outcome,
          write.seen,
          write.attempt,
        );
        // Only this entry retires. A newer one stays.
        if (this.pendingWrites.get(id, peerId) === write)
          this.pendingWrites.delete(id, peerId);
        this.learnOrForget(id, saved);
        return true;
      } catch (error) {
        write.failures++;
        write.lastError = error;
        write.retryAt =
          Date.now() +
          Math.min(
            LOCAL_RETRY_DELAY * 2 ** (write.failures - 1),
            LOCAL_RETRY_MAX,
          );
        return false;
      } finally {
        write.running = undefined;
        this.touch();
      }
    })();
    write.running = running;
    return running;
  }
  /** Retries every pending write of a record once. Throws the last storage error. */
  private async commitPending(id: string) {
    let failure: { error: unknown } | undefined;
    for (const [peerId, write] of this.pendingWrites.entries(id))
      if (!(await this.commitWrite(id, peerId)))
        failure ??= { error: write.lastError };
    if (failure) throw failure.error;
  }
  /**
   * A command retains its turn until it finishes or registers its explicit
   * attempt. No timer runs for its record meanwhile, so its end arms the next
   * one, also after a failure.
   */
  private command<T>(
    id: string,
    run: (release: () => void) => Promise<T>,
    ended?: () => void,
  ): Promise<T> {
    const before = this.commands.get(id) ?? Promise.resolve();
    let release!: () => void;
    const decision = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.busy.set(id, (this.busy.get(id) ?? 0) + 1);
    this.touch();
    const next = before
      .then(() => run(release))
      .finally(() => {
        const left = (this.busy.get(id) ?? 1) - 1;
        if (left) this.busy.set(id, left);
        else this.busy.delete(id);
        release();
        ended?.();
        this.touch();
      });
    const tracked = decision.then(() => {
      if (this.commands.get(id) === tracked) this.commands.delete(id);
    });
    this.commands.set(id, tracked);
    return next;
  }
  /** Waits until no attempt runs for the record. */
  private async settle(id: string) {
    for (;;) {
      const running = this.inFlight.get(id);
      if (!running) return;
      await running.result.catch(() => {});
    }
  }
  private async attempt(
    item: OutboxItem,
    peerId: string,
    peer: PeerDelivery,
    started: number,
    attemptId: string,
    explicit: boolean,
    groupHeld: () => boolean,
    phase: (phase: AttemptPhase) => void,
  ): Promise<AttemptResult> {
    const done = (outcome: PeerDelivery, next?: DeferredRequest) => {
      if (outcome.nextAttempt != null)
        outcome.nextAttempt = Math.max(
          outcome.nextAttempt,
          this.networkWait(item.id, peerId),
        );
      return { kind: "outcome" as const, outcome, next };
    };
    const target = savedPeer(item, peerId);
    if (!target)
      return done({
        ...peer,
        nextAttempt: null,
        error: `Recipient "${peerId}" is not configured in this record. The record saved no address for it, and current preferences never replace a missing address. Nothing was sent.`,
        failure: "unresolved",
        attempt: attemptId,
      });
    const attempts = peer.attempts + 1;
    let deadline: number | null = null;
    const request = {
      peer: target,
      onRetryAfter: (at: number) => {
        // A later storage error or a superseded mark cannot shorten this wait.
        const known = this.serverWaits.get(item.id, peerId) ?? 0;
        this.serverWaits.set(item.id, peerId, Math.max(known, at));
        deadline = Math.max(deadline ?? 0, at);
      },
    };
    const offlineRead = (): AttemptResult =>
      deadline === null
        ? { kind: "none" }
        : done({
            ...peer,
            attempt: attemptId,
            nextAttempt: Math.max(peer.nextAttempt ?? 0, deadline),
          });
    const verifying = peer.verifyReceipt === true;
    const neverSent = peer.state === "queued" && peer.sendStarted === undefined;
    const message = (error: unknown) =>
      error instanceof RequestError
        ? `${error.message}${error.code ? ` (${error.code})` : ""}`
        : error instanceof Error
          ? error.message
          : "Delivery is unknown.";
    // A failed request before the POST. It proves nothing about admission.
    const failedBefore = (
      error: unknown,
      state: PeerState,
      keepVerification: boolean,
    ) =>
      done({
        state,
        attempts,
        lastAttempt: started,
        nextAttempt: nextNetworkTime(started, attempts, deadline),
        error: message(error),
        failure: error instanceof TransportError ? error.kind : "server",
        receipt: peer.receipt,
        attempt: attemptId,
        ...(keepVerification ? { verifyReceipt: true } : {}),
      });
    const classify = async (receipt: Receipt) => {
      let envelopeError: unknown;
      let postponed = false;
      const classified = await classifyReceipt(item, receipt, async (id) => {
        try {
          if (
            (!explicit && this.networkWait(item.id, peerId) > Date.now()) ||
            groupHeld()
          ) {
            postponed = true;
            throw new Error("Delivery waits before reading the envelope.");
          }
          return await objectBytes(
            `/events/${encodeURIComponent(id)}`,
            20480,
            request,
          );
        } catch (error) {
          envelopeError = error;
          throw error;
        }
      });
      return { classified, envelopeError, postponed };
    };
    // The outcome of a completed receipt classification. Only this
    // classification decides whether verification stays open.
    const settled = (
      receipt: Receipt,
      classified: Classified,
    ): PeerDelivery => {
      const { state, error, verifyReceipt } = classified;
      if (state === "accepted") rememberAcceptedReceipt(receipt, target);
      return {
        state,
        attempts,
        lastAttempt: started,
        nextAttempt:
          state === "accepted" || state === "refused"
            ? null
            : nextNetworkTime(started, attempts, deadline),
        error,
        failure:
          state === "refused"
            ? "refused"
            : state === "unknown"
              ? "server"
              : null,
        receipt,
        attempt: attemptId,
        ...(verifyReceipt ? { verifyReceipt: true } : {}),
      };
    };
    // What the lookup learned when it permits the repair POST. If no send
    // mark can be saved, this evidence is saved instead, so it is not lost.
    let evidence: PeerDelivery | undefined;
    const next = this.continuation(item.id, peerId, peer);
    const defer = (outcome: PeerDelivery, next: DeferredRequest) =>
      done({ ...outcome, nextAttempt: Date.now() }, next);
    // Lookup phase. After an unknown or refused outcome, an open
    // verification, or a send mark, ask whether the record arrived before
    // sending again. While the browser reports offline, a queued record is
    // looked up first too, so that a failed lookup shows that the POST was
    // never sent. No peer is rewritten first.
    if (next?.kind !== "send" && (next || this.looksUpFirst(peer))) {
      phase("lookup");
      let receipt = next?.receipt;
      try {
        receipt ??= await getReceipt(item.id, request);
      } catch (error) {
        // Offline, a network failure before the POST adds no evidence. The
        // saved outcome stays. Headers can still extend its deadline.
        if (error instanceof TransportError && !navigator.onLine)
          return offlineRead();
        // An open check stays open. A 404, a malformed answer or a failed
        // GET cannot grant a POST.
        if (verifying) return failedBefore(error, "unknown", true);
        const notFound = error instanceof RequestError && error.status === 404;
        // A queued record was never sent, so its lookup only checks the
        // connection. An error answer, or an answer without a usable
        // receipt, lets the POST go ahead.
        const answered =
          neverSent &&
          !(error instanceof TransportError) &&
          !(error instanceof DOMException && error.name === "AbortError");
        const later =
          peer.state === "refused" || peer.sendStarted !== undefined
            ? "unknown"
            : peer.state;
        if (!notFound && !answered)
          return failedBefore(
            error,
            error instanceof RequestError ? later : "unknown",
            false,
          );
        // A 404 permits the repair, but a Retry-After with it still holds
        // automatic requests. A manual action may override it.
        if (!explicit && this.networkWait(item.id, peerId) > Date.now()) {
          const outcome = failedBefore(error, later, false).outcome;
          return defer(outcome, { kind: "send" });
        }
      }
      if (receipt) {
        // Envelope phase.
        const { classified, envelopeError, postponed } =
          await classify(receipt);
        if (postponed)
          return defer(settled(receipt, classified), {
            kind: "envelope",
            receipt,
          });
        if (classified.state === "accepted" || classified.state === "refused")
          return done(settled(receipt, classified));
        if (classified.verifyReceipt) {
          if (envelopeError instanceof TransportError && !navigator.onLine) {
            // An open check learned nothing new.
            if (verifying) return offlineRead();
            // The receipt is new safety evidence. Keep it, with any future
            // deadline, or retry when the connection returns.
            const outcome = settled(receipt, classified);
            outcome.nextAttempt = Math.max(
              peer.nextAttempt ?? 0,
              Date.now(),
              deadline ?? 0,
            );
            return done(outcome);
          }
          return done(settled(receipt, classified));
        }
        // Only positive evidence about this record ends an open check: a
        // missing body or an authenticated different envelope. An unusable
        // receipt keeps it open.
        if (verifying && !classified.proves)
          return failedBefore(
            new Error(classified.error ?? ""),
            "unknown",
            true,
          );
        // A completed check that proves a missing body or a mismatch, or
        // an unusable receipt without an open check, permits the identical
        // retry below.
        evidence = settled(receipt, classified);
        if (!explicit && this.networkWait(item.id, peerId) > Date.now())
          return classified.proves || neverSent
            ? defer(evidence, { kind: "send" })
            : done(evidence);
      }
    }
    // Store that delivery is uncertain before the POST starts. If the page
    // closes while the request is open, the next attempt in any tab then
    // asks for the receipt before it sends again. A first send stays
    // queued, so it shows neutral progress. Any other outcome becomes
    // unknown with an attempt due, so a refusal does not stay on view
    // for a record that may have arrived. The merge keeps an accepted
    // state and any state from a later attempt.
    //
    // The same transaction decides whether this attempt may send. It may
    // not when the record is accepted, when another attempt stored an
    // outcome or its own send mark since this attempt read the record, or,
    // for an automatic attempt, when the record is stopped. That other
    // attempt then owns the outcome, and this one sends nothing.
    phase("mark");
    let maySend = false;
    let blocked = false;
    const dispatched = this.beginMarking(item.id);
    try {
      let marked: OutboxItem | undefined;
      try {
        marked = await this.store.mergeOutbox(
          item.id,
          (stored, parents = []) => {
            maySend = false;
            blocked = false;
            const current = stored.peers[peerId];
            if (
              !current ||
              current.state === "accepted" ||
              !unchangedSince(current, peer)
            )
              return stored;
            if (
              (!explicit && stored.stopped) ||
              this.holdUntil(parents, peerId) > Date.now()
            ) {
              blocked = true;
              return stored;
            }
            maySend = true;
            const priorTime =
              current.state === "queued" ? current.nextAttempt : started;
            const floor = this.networkWait(item.id, peerId);
            const mark = {
              sendAttempt: attemptId,
              sendStarted: started,
              nextAttempt: floor ? Math.max(priorTime ?? 0, floor) : priorTime,
            };
            // A send starts only after verification ended or never began.
            const { verifyReceipt: _ended, ...base } = current;
            return {
              ...stored,
              peers: {
                ...stored.peers,
                [peerId]:
                  current.state === "queued"
                    ? { ...base, ...mark }
                    : {
                        ...base,
                        state: "unknown",
                        attempts: Math.max(current.attempts, attempts),
                        lastAttempt: started,
                        error: "A send started. Its outcome is unknown.",
                        failure: null,
                        ...mark,
                      },
              },
            };
          },
          this.earlier(item).map(({ id }) => id),
        );
      } catch (error) {
        // A failed mark grants no send, but the receipt's evidence stays.
        return evidence
          ? done(evidence, { kind: "send" })
          : { kind: "mark-failed", error, deadline };
      }
      // The mark, the send phase and the start of the request are one block
      // without an await. Readers see all three together, and the request
      // starts before Stop can report success.
      this.learnOrForget(item.id, marked);
      if (blocked && evidence) return done(evidence, { kind: "send" });
      if (!maySend) {
        this.activePeers.delete(item.id, peerId);
        return { kind: "none" };
      }
      // POST phase. Its own answer decides the outcome.
      phase("send");
      const posting = postEvent(item.transport, request);
      dispatched();
      let receipt: Receipt;
      try {
        receipt = await posting;
      } catch (error) {
        if (
          error instanceof RequestError &&
          REFUSAL_STATUSES.includes(error.status)
        )
          return done({
            state: "refused",
            attempts,
            lastAttempt: started,
            nextAttempt: null,
            error: message(error),
            failure: "refused",
            receipt: peer.receipt,
            attempt: attemptId,
          });
        // Fetch gives the same network error for a connection that was never
        // made and for one that dropped after the server took the request, so
        // the error cannot show whether a POST arrived. The outcome is
        // unknown, and the next attempt asks for a receipt first. A damaged
        // body keeps the server's deadline.
        return done({
          state: "unknown",
          attempts,
          lastAttempt: started,
          nextAttempt: nextNetworkTime(started, attempts, deadline),
          error: message(error),
          failure: error instanceof TransportError ? error.kind : "server",
          receipt: peer.receipt,
          attempt: attemptId,
        });
      }
      const { classified, postponed } = await classify(receipt);
      const outcome = settled(receipt, classified);
      if (postponed) return defer(outcome, { kind: "envelope", receipt });
      if (
        classified.state === "missing-body" &&
        !explicit &&
        this.networkWait(item.id, peerId) > Date.now()
      )
        return defer(outcome, { kind: "send" });
      return done(outcome);
    } finally {
      dispatched();
    }
  }
  /**
   * Registers an attempt that is about to save its send mark. The returned
   * function ends the registration once the POST starts or the attempt
   * gives up. Stop waits for these, so it reports success only when no
   * further automatic POST can start.
   */
  private beginMarking(id: string): () => void {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    let set = this.marking.get(id);
    if (!set) this.marking.set(id, (set = new Set()));
    set.add(ended);
    return () => {
      end();
      const current = this.marking.get(id);
      current?.delete(ended);
      if (current?.size === 0) this.marking.delete(id);
    };
  }
  /**
   * Stops future automatic attempts for every unfinished selected peer of
   * one record. It runs in the record's command order. When it returns, no
   * automatic POST can start: an attempt that saved its send mark first has
   * already started its POST, and every later one sees the stop flag.
   */
  async stop(id: string): Promise<ActionResult> {
    return this.report([id], this.beginAction([id]), () =>
      this.command(id, async () => {
        // Local writes keep running while the record is stopped.
        const saved = await this.store.mergeOutbox(id, (item) => ({
          ...item,
          stopped: true,
        }));
        this.learnOrForget(id, saved);
        await Promise.all([...(this.marking.get(id) ?? [])]);
        if (!saved) throw new Error(GONE);
      }),
    );
  }
  /**
   * Deletes a stopped leaf after storage checks its current dependencies.
   * Pending writes resolve first, so the storage guard sees every
   * acceptance. No new attempt starts for the record meanwhile.
   */
  async discard(id: string): Promise<ActionResult> {
    return this.report([id], this.beginAction([id]), () =>
      this.command(id, async () => {
        this.locked.add(id);
        try {
          await this.settle(id);
          try {
            await this.commitPending(id);
          } catch {
            throw new Error(
              "This browser could not save a delivery result for this record yet. Discard did not run. Try again later.",
            );
          }
          try {
            await this.store.discardOutbox(id);
          } catch (error) {
            // The refusal shows that the rows of this tab can be old.
            void this.invalidate();
            throw error;
          }
          this.forget(id);
        } finally {
          this.locked.delete(id);
        }
      }),
    );
  }
  /**
   * Resumes delivery with the same bytes and recipients. Pending writes must
   * commit first. If one still fails, the stop flag stays as it was.
   */
  async resume(id: string): Promise<ActionResult> {
    const action = this.beginAction([id]);
    this.beginTurns([id], action);
    return this.report([id], action, () =>
      this.command(
        id,
        async (release) => {
          await this.settle(id);
          await this.commitPending(id);
          const saved = await this.store.mergeOutbox(id, (item) => ({
            ...item,
            stopped: false,
            peers: Object.fromEntries(
              Object.entries(item.peers).map(([peerId, peer]) => [
                peerId,
                peer.state === "accepted"
                  ? peer
                  : peer.state === "refused"
                    ? // Resume retries a refused record, so its outcome is unknown
                      // until the attempt asks for the receipt.
                      ({
                        ...peer,
                        state: "unknown",
                        nextAttempt: Math.max(
                          Date.now(),
                          this.serverWaits.get(id, peerId) ?? 0,
                        ),
                        error:
                          "A server refused this record before. Resume retries it.",
                        failure: null,
                      } as PeerDelivery)
                    : // Every other outcome stays, also an open verification. The
                      // attempt asks for the receipt first after an unknown or
                      // header-only outcome.
                      ({
                        ...peer,
                        nextAttempt: Math.max(
                          Date.now(),
                          this.serverWaits.get(id, peerId) ?? 0,
                        ),
                        failure:
                          peer.failure === "unresolved" ? null : peer.failure,
                      } as PeerDelivery),
              ]),
            ),
          }));
          this.recordRetryAt.delete(id);
          this.peerWaits.delete(id);
          this.learnOrForget(id, saved);
          if (!saved) throw new Error(GONE);
          const work = this.deliverWithTurns(id, true, action);
          release();
          await work;
        },
        action.ended.get(id),
      ),
    );
  }
  /** Immediate explicit attempt. Follows the receipt lookup and immutable retry rules. */
  async tryNow(id: string): Promise<ActionResult> {
    return this.deliverGroup([id]);
  }
  /**
   * Gives each record one turn, in the order of the caller. No peer is
   * rewritten before the attempt. A turn runs after any attempt in progress,
   * so joining an older automatic attempt never consumes it. Pending writes
   * retry once first. The attempt itself asks for a receipt first where the
   * saved row needs one.
   */
  async deliverGroup(
    ids: string[],
    started?: GroupAction,
  ): Promise<ActionResult> {
    const action = started?.action ?? this.beginAction(ids);
    if (!started) this.beginTurns(ids, action);
    return this.report(ids, action, (id) =>
      this.command(
        id,
        async (release) => {
          await this.settle(id);
          const work = this.deliverWithTurns(id, true, action);
          release();
          return work;
        },
        action.ended.get(id),
      ),
    );
  }
  /** Signed records and their bodies as JSON lines, for export. */
  async exportLines(items: OutboxItem[]): Promise<string> {
    return (
      items.map((item) => item.transport).join("\n") +
      (items.length ? "\n" : "")
    );
  }
}
