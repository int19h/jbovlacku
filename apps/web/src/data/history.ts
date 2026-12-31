/**
 * Own history. The client remembers its own branches, unions them with the
 * server's known heads, authenticates every envelope, and derives its own
 * effective registers from the causal graph.
 */
import {
  getEnvelope,
  getCheckedEnvelope,
  ownEnvelopePage,
  TransportError,
  getManifest,
  getIdentity,
  RequestError,
  identityHeads,
  selfPeer,
  type Peer,
} from "./api.ts";
import {
  checkOwnRecord,
  ownEvidence,
  ownCheckVersion,
  ownLoadKey,
  OwnHistoryChanged,
  type CheckedOwn,
  type LocalStore,
  type OutboxItem,
  type OwnCapture,
  type OwnLoad,
} from "./store.ts";
import type { GroupItem } from "../app/actions.ts";
import type { TrustView } from "../app/context.ts";
import {
  eventId,
  identityId,
  type Envelope,
  type JudgmentValue,
  type Transport,
  type TrustScope,
  type TrustValue,
} from "../model/types.ts";

/**
 * The largest own history this client handles, in events of one key that the
 * read reaches. Each earlier key of a handover has the same limit of its own.
 * It is a capacity limit of this browser client, and the message below states
 * it. A larger history needs a client without it.
 */
export const WORK_LIMIT = 16_384;
export function requireSigningRoom(history: OwnHistory, count = 1) {
  if (history.events.size + count <= WORK_LIMIT) return;
  let remaining = WORK_LIMIT - count;
  for (const { header } of history.events.values())
    if (header.issuer === history.identity) remaining--;
  if (remaining < 0)
    throw new Error(`Signing would exceed the browser work limit of ${WORK_LIMIT} events for this key. Nothing was signed.`);
}
const workLimit = () =>
  new Error(
    `Own history exceeds the browser work limit of ${WORK_LIMIT} events. Signing with this key is unavailable in this browser client. Export the outbox from Not delivered to keep your signed records. A larger history needs a future client without this limit.`,
  );
export const suspendedLink = "The server has suspended the link to your earlier key. Its choices are unknown.";
export const unreachable = (error: unknown) => error instanceof TransportError ||
  (error instanceof RequestError && [502, 503, 504].includes(error.status));

export interface OwnHistory {
  identity: string;
  /** Snapshot that supplied server heads, or null for offline history. */
  snapshot: string | null;
  /** Maximal own event IDs. */
  frontier: string[];
  /** The exact stored heads that a lifecycle preview must compare at commit. */
  storedHeads: string[];
  revision?: string | null;
  pending?: boolean;
  serverHeads?: string[];
  earlier?: string;
  currentComplete?: boolean;
  /** Every authenticated own envelope by ID. */
  events: Map<string, Envelope>;
  /** Accepted cross-key links for register ancestry only. */
  inherited?: ReadonlyMap<string, string>;
  invalidActions?: ReadonlySet<string>;
  /** True when every reachable predecessor was loaded. */
  complete: boolean;
}
export const SNAPSHOT_SCAN_ATTEMPTS = 3;
/** Only this response means that a pinned inventory needs a new capture. */
export function snapshotExpired(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    error.status === 410 &&
    error.code === "snapshot_expired"
  );
}
export type HistoryOptions = {
  offline?: boolean;
  registers?: boolean;
  enough?: (history: OwnHistory) => boolean;
  prefix?: (history: OwnHistory) => void;
  revision?: (value: string | null) => void;
  follow?: (identity: string, transfer: string) => Promise<OwnHistory>;
  committed?: boolean;
  transfer?: string;
  signal?: AbortSignal;
  peer?: Peer;
  answered?: () => void;
  progress?: (saved: number) => void;
};
const REQUEST_MS = 20000;
export const historyPeer = (peer = selfPeer) => new URL(peer.base, location.origin || "http://localhost").href;

function storageSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(REQUEST_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
function timed<T>(read: Promise<T>, signal = storageSignal()): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    void read.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** A reported head is missing, so this read cannot fall back to saved history. */
export class OwnHistoryInterrupted extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    if (cause instanceof Error) this.name = cause.name;
  }
}

export async function loadOwnHistory(
  store: LocalStore,
  identity: string,
  options: HistoryOptions = {},
): Promise<OwnHistory> {
  const seen = new Set<string>();
  const reported = new Set<string>();
  for (;;) {
    try {
      return await readOwnHistory(store, identity, options, seen, reported);
    } catch (error) {
      if (!(error instanceof OwnHistoryChanged)) throw error;
      if (options.signal?.aborted) throw new OwnHistoryInterrupted(options.signal.reason);
    }
  }
}
async function readOwnHistory(
  store: LocalStore,
  identity: string,
  options: HistoryOptions,
  seen: Set<string>,
  reported: Set<string>,
): Promise<OwnHistory> {
  const readState = () => timed(store.get<OwnLoad>("keys", ownLoadKey(identity)), storageSignal(options.signal));
  let state = (await readState()) ?? {};
  options.revision?.(state.revision ?? null);
  const home = !options.transfer && historyPeer(options.peer) === historyPeer();
  const scope = !options.offline && !home
    ? `own-pages:${JSON.stringify([identity, historyPeer(options.peer), options.transfer])}` : null;
  let staged = scope ? await store.get<OwnLoad>("meta", scope) ?? {} : state;
  const [heads, items, branches] = await timed(Promise.all([
    store.get<string[]>("heads", identity),
    store.list<OutboxItem>("outbox"),
    store.list<CheckedOwn>("ownhistory"),
  ]), storageSignal(options.signal));
  if ((await readState())?.revision !== state.revision) throw new OwnHistoryChanged();
  const remembered = [...heads ?? []].sort();
  if (!Array.isArray(remembered) || remembered.some((id) => !eventId(id)))
    throw new Error("Saved own-history head IDs are invalid.");
  const track = (id: string) => {
    seen.add(id);
    if (seen.size > WORK_LIMIT + Number(!!options.transfer && seen.has(options.transfer))) throw workLimit();
  };
  const local = new Map<string, Envelope>();
  let verified = new Map<string, Envelope>();
  const invalidActions = new Set<string>();
  const unmarked = new Map<string, CheckedOwn>();
  const add = ({ ownCheck, ...envelope }: CheckedOwn) => {
    track(envelope.id);
    verified.set(envelope.id, envelope);
    if (ownCheck?.valid === false) invalidActions.add(envelope.id);
  };
  for (const item of items)
    if (options.registers || item.identity === identity)
      local.set(item.id, (JSON.parse(item.transport) as Transport).envelope);
  const committed = scope || options.committed
    ? ownAncestors({ events: new Map(branches.map((row) => [row.id, row])) }, remembered)
    : null;
  const evidence = scope || options.committed || options.transfer ? await store.ownPages(ownEvidence) : [];
  for (const { id, header, signature, ownCheck } of [...branches.filter((row) => !committed || committed.has(row.id)), ...evidence]) {
    const envelope = { id, header, signature };
    if (options.registers || envelope.header.issuer === identity)
      local.set(envelope.id, envelope);
    if (envelope.header.issuer === identity && ownCheck?.version === ownCheckVersion)
      add({ ...envelope, ownCheck });
  }
  for (const envelope of local.values())
    if (envelope.header.issuer === identity && !verified.has(envelope.id)) {
      const checked = checkOwnRecord(identity, envelope);
      unmarked.set(envelope.id, checked);
      add(checked);
    }
  const base = [...verified.keys()];
  const pageRows = new Map<string, CheckedOwn>();
  for (const row of scope ? await store.ownPages(scope) : []) {
    if (verified.has(row.id)) continue;
    pageRows.set(row.id, row);
    add(row.ownCheck?.version === ownCheckVersion ? row : checkOwnRecord(identity, row));
  }
  const missingReported = (id: string) => !verified.has(id);
  const save = async (pending: OwnCapture | undefined, rows: CheckedOwn[] = [], frontier?: string[]) => {
    const signal = storageSignal(options.signal);
    if (pending) pending = { ...pending, observed: [...new Set([...pending.observed, ...[...reported].filter(missingReported)])] };
    if (scope && pending) {
      staged = await timed(store.saveOwnPages(scope, staged, pending, rows), signal);
      for (const row of rows) pageRows.set(row.id, row);
      return;
    }
    if (scope && frontier) {
      rows = [...rows, ...[...pageRows.values()].filter((row) => verified.has(row.id))];
    }
    state = await timed(store.saveOwnLoad(identity, state, scope ? state.pending : pending, rows, frontier, signal,
      scope ? { scope, revision: staged.revision } : undefined), signal);
    options.revision?.(state.revision ?? null);
    if (!scope) staged = state;
  };
  const walk = (observed: string[]) => {
    const parents = new Set<string>();
    const selected = committed
      ? ownAncestors({ events: verified }, [...base, ...remembered, ...(options.transfer ? [options.transfer] : reported)])
      : verified;
    for (const record of selected.values())
      for (const id of record.header.previous) parents.add(id);
    const tips = options.transfer ? [options.transfer] : [...reported];
    const missing = [...new Set([...remembered, ...observed, ...tips, ...parents])]
      .filter((id) => !verified.has(id));
    for (const id of missing) track(id);
    return {
      missing, selected,
      frontier: [...selected.keys()].filter((id) => !parents.has(id)).sort(),
    };
  };
  const transferReady = () => options.transfer !== undefined &&
    ownAncestors({ events: verified }, [options.transfer], true).size > 0;
  const request = { peer: options.peer, signal: options.signal, timeoutMs: REQUEST_MS, readSnapshot: null };
  const observed = () => home ? state.pending?.observed ?? [] : [];
  let { missing, frontier } = walk(observed());
  let snapshot: string | null = null;
  const serverHeads: string[] = [];
  let complete = !!state.complete && !state.pending && !missing.length;
  if (!options.offline) {
    const fresh = !staged.pending;
    let capture: OwnCapture = staged.pending ?? {
      snapshot: null, after: null, observed: [], capturedAt: Date.now(),
    };
    if (options.peer) capture = { ...capture, snapshot: null, headAfter: undefined, observed: observed() };
    let expiries = 0;
    let lastSaved = verified.size;
    let limit = 128;
    let pages = 0;
    let mayUseWarmHead = fresh && verified.size > 0 && missing.length === 0;
    let lastCaptureSize = verified.size;
    let resumed = !fresh && capture.snapshot !== null;
    if (staged.pending) options.progress?.(verified.size);
    const saveRecords = async (records: CheckedOwn[], after = capture.after) => {
      capture = { ...capture, after };
      await save(capture, records);
      for (const record of records) {
        unmarked.delete(record.id);
        add(record);
      }
      options.progress?.(verified.size);
    };
    const single = async (id: string) => {
      const { envelope, actionValid } = await getCheckedEnvelope(id, capture.snapshot!, request).catch(async (error) => {
        if (error instanceof RequestError && error.status === 404) {
          const pin = capture.snapshot;
          if (scope && staged.pending) await save({ ...staged.pending, snapshot: null, headAfter: undefined });
          while (!scope && state.pending?.snapshot === pin) {
            try {
              await save({ ...state.pending, snapshot: null, headAfter: undefined });
              break;
            } catch (conflict) {
              if (!(conflict instanceof OwnHistoryChanged)) throw conflict;
              state = (await readState()) ?? {};
            }
          }
        }
        throw error;
      });
      if (envelope.header.issuer !== identity)
        throw new Error("The server supplied a signed record for another key.");
      await saveRecords([{ ...envelope, ownCheck: { version: ownCheckVersion, valid: actionValid } }]);
    };
    const captureAgain = () => {
      capture = { ...capture, snapshot: null, headAfter: undefined, capturedAt: Date.now() };
      pages = 0;
      serverHeads.length = 0;
      resumed = false;
    };
    for (;;) {
      try {
        if (!scope && [...reported].some((id) => missingReported(id) && !state.pending?.observed.includes(id))) {
          await save(capture);
          options.progress?.(verified.size);
        }
        while (!transferReady() && (!capture.snapshot || capture.headAfter !== null)) {
          if (++pages > 64) throw workLimit();
          const after = capture.headAfter ?? null;
          const page = await identityHeads(identity, capture.snapshot, after, request);
          options.answered?.();
          if (page.next !== null && page.next === after)
            throw new Error("Own-history pagination repeated a cursor.");
          let last = after ?? "";
          for (const id of page.heads) {
            if (id <= last) throw new Error("Own-history pagination did not advance in event-ID order.");
            last = id;
          }
          if (page.next !== null && (!page.heads.length || page.next !== last))
            throw new Error("Own-history pagination did not advance to its last returned head.");
          serverHeads.push(...page.heads);
          for (const id of page.heads) reported.add(id);
          capture = { ...capture, snapshot: page.snapshot, headAfter: page.next };
          for (const id of page.heads) track(id);
          if (staged.pending || missing.length || page.heads.some(missingReported)) {
            await save(capture);
            options.progress?.(verified.size);
          }
        }
        ({ missing, frontier } = walk(observed()));
        if (mayUseWarmHead && missing.length === 1) {
          mayUseWarmHead = false;
          await single(missing[0]);
          ({ missing, frontier } = walk(observed()));
        }
        let after = capture.after;
        while (missing.length && !transferReady()) {
          const page = await ownEnvelopePage(identity, capture.snapshot!, after, limit, request).catch((error) => {
            if (!(error instanceof TransportError) || error.kind !== "timeout" || limit === 1) throw error;
            limit = Math.max(1, Math.floor(limit / 2));
            return null;
          });
          if (!page) continue;
          const records = [];
          for (const record of page.envelopes) {
            track(record.id);
            const old = verified.get(record.id);
            if (old && old.signature === record.signature) continue;
            records.push(checkOwnRecord(identity, record));
          }
          await saveRecords(records, page.next ?? page.envelopes.at(-1)?.id ?? after);
          if (page.next === null) break;
          after = page.next;
        }
        while (({ missing, frontier } = walk(observed())).missing.length && !transferReady()) {
          for (const id of missing) if (!verified.has(id)) await single(id);
        }
        if (!transferReady() && (resumed ||
          (verified.size !== lastCaptureSize && Date.now() - capture.capturedAt >= REQUEST_MS))) {
          lastCaptureSize = verified.size;
          captureAgain();
          continue;
        }
        snapshot = capture.snapshot;
        if (scope) verified = walk([]).selected;
        if (staged.pending || (home && (!state.complete || unmarked.size || remembered.join(" ") !== frontier.join(" "))))
          await save(undefined, home ? [...unmarked.values()] : [], frontier);
        complete = home && !!state.complete && !state.pending;
        break;
      } catch (error) {
        if (!snapshotExpired(error)) {
          if (error instanceof OwnHistoryChanged) throw error;
          if (!scope && reported.size && (await readState())?.revision !== state.revision)
            throw new OwnHistoryChanged();
          throw [...reported].some(missingReported) ? new OwnHistoryInterrupted(error) : error;
        }
        expiries = verified.size > lastSaved ? 0 : expiries + 1;
        lastSaved = verified.size;
        if (expiries >= SNAPSHOT_SCAN_ATTEMPTS)
          throw new Error("Own history is incomplete because the server snapshots kept expiring. Retry before signing.");
        captureAgain();
      }
    }
  } else if (!committed && unmarked.size) {
    await save(state.pending, [...unmarked.values()]);
  }
  if (!options.transfer && complete && frontier.length > 64)
    throw new Error("Own history has more than 64 branches, which is the format limit for one record. Signing with this key is unavailable here. Export the outbox from Not delivered to keep your signed records.");
  const pending = !!state.pending;
  const currentComplete = complete;
  const inherited = new Map<string, string>();
  let earlier: OwnHistory["earlier"];
  const result = () => ({
    identity, snapshot, frontier, storedHeads: home && !options.offline ? frontier : remembered, events: verified, inherited, invalidActions,
    complete, currentComplete, pending, serverHeads, earlier, revision: state.revision ?? null,
  });
  if (options.registers && !pending) {
    const rootOf = (records: Iterable<Envelope>) => {
      const roots = [...records].filter((event) => !event.header.previous.length);
      return roots.length === 1 ? roots[0] : undefined;
    };
    let root = rootOf(verified.values());
    const issuers = new Set([identity]);
    let evaluated: ReturnType<typeof getManifest> | undefined;
    const waiting = "Finish loading history from your earlier key before changing a choice from it.";
    const prefix = () => options.prefix?.({ ...result(), complete: false, events: new Map(verified),
      inherited: new Map(inherited), invalidActions: new Set(invalidActions) });
    try {
      while (root && !invalidActions.has(root.id) && root.header.action.kind === "identity.accept" && !options.enough?.(result())) {
        const transferId = root.header.action.transfer;
        if (!eventId(transferId)) break;
        // A late confirmation from another tab cannot undo a rejection.
        const rejected = `own-rejected:${root.id}`;
        if (await timed(store.get("meta", rejected))) break;
        const pair = await timed(store.get<import("./lifecycle.ts").HandoverRecord>("keys", `handover-of:${root.header.issuer}`));
        const key = `own-continuity:${root.header.issuer}`;
        const links = new Map(await timed(store.get<[string, string][]>("meta", key)));
        const saved = links.get(root.id);
        if (!snapshot && saved === "suspended") throw new Error(suspendedLink);
        const acceptedHere = saved !== "suspended" && pair?.accept === root.id && pair.transfer === transferId;
        const confirmed = acceptedHere || saved === transferId;
        if (!snapshot && !confirmed) throw new Error(waiting);
        const record: CheckedOwn | undefined = local.get(transferId) ?? (await timed(store.ownPages(ownEvidence, transferId)))[0];
        let previous = record && await loadOwnHistory(store, record.header.issuer, { offline: true, transfer: transferId, signal: options.signal });
        let ancestors = previous ? ownAncestors(previous, [transferId], true) : new Map<string, Envelope>();
        if (snapshot && !ancestors.size) prefix();
        let transfer;
        if (record) {
          const { ownCheck, ...envelope } = record;
          const checked = ownCheck ?? branches.find((row) => row.id === transferId)?.ownCheck;
          transfer = { envelope, actionValid: (checked?.version === ownCheckVersion ? checked : checkOwnRecord(envelope.header.issuer, envelope).ownCheck)?.valid };
        } else if (snapshot) transfer = await getCheckedEnvelope(transferId, snapshot, request);
        if (!transfer) throw new Error(waiting);
        const { issuer: retired, action } = transfer.envelope.header;
        if (!transfer.actionValid || action.kind !== "identity.transfer" ||
            action.successor !== root.header.issuer || issuers.has(retired)) break;
        if (snapshot) {
          let acceptanceKnown = false;
          try {
            const pin = await (evaluated ??= getManifest(request));
            const status = await getIdentity(retired, { ...request, snapshot: pin.snapshot, view: pin.view });
            if (!(status.successor === null || identityId(status.successor)) || typeof status.suspended !== "boolean")
              throw new Error("The server returned invalid continuity state.");
            if (status.compromised) {
              await timed(store.put("meta", rejected, true));
              break;
            }
            if (status.suspended) {
              if (saved !== "suspended") await timed(store.put("meta", key, [...links.set(root.id, "suspended")]));
              throw new Error(suspendedLink);
            }
            await getEnvelope(root.id, pin.snapshot, request);
            acceptanceKnown = true;
            if (status.successor !== root.header.issuer) {
              if (!status.retired) throw new Error(waiting);
              // A different transfer could have retired this key first.
              await getEnvelope(transferId, pin.snapshot, request);
              await timed(store.put("meta", rejected, true));
              break;
            }
          } catch (error) {
            if (error instanceof RequestError && error.status === 404) {
              if (acceptanceKnown || !acceptedHere) throw new Error(waiting);
            } else {
              if (!unreachable(error)) throw error;
              if (saved === "suspended") throw new Error(suspendedLink);
              if (!confirmed) throw error;
            }
          }
          if (!confirmed)
            await timed(store.put("meta", key, [...links.set(root.id, transferId)]), storageSignal(options.signal));
        }
        issuers.add(retired);
        if (!ancestors.size) {
          if (!snapshot) throw new Error(waiting);
          const read = options.follow ? options.follow(retired, transferId)
            : loadOwnHistory(store, retired, { peer: options.peer, signal: options.signal, transfer: transferId });
          previous = options.signal ? await timed(read, options.signal) : await read;
          ancestors = ownAncestors(previous, [transferId], true);
          if (!ancestors.size) throw new Error(waiting);
        }
        for (const [id, event] of ancestors) {
          verified.set(id, event);
          if (previous?.invalidActions?.has(id)) invalidActions.add(id);
        }
        inherited.set(root.id, transferId);
        root = rootOf(ancestors.values());
      }
    } catch (error) {
      complete = false;
      earlier = error instanceof Error ? error.message : String(error);
    }
  }
  if (options.signal?.aborted) throw new OwnHistoryInterrupted(options.signal.reason);
  if ((await readState())?.revision !== state.revision) throw new OwnHistoryChanged();
  return result();
}
/** Follows only the signed predecessors of the supplied tips. */
export function ownAncestors(history: Pick<OwnHistory, "events">, tips: string[], closed = false) {
  const records = new Map<string, Envelope>();
  const todo = [...tips];
  while (todo.length) {
    const id = todo.pop()!;
    if (records.has(id)) continue;
    const event = history.events.get(id);
    if (!event) {
      if (closed) return new Map<string, Envelope>();
      continue;
    }
    records.set(id, event);
    todo.push(...event.header.previous);
  }
  return records;
}
export type RegisterState<V> =
  | { known: true; value: V | null; conflicted: false; events: string[] }
  | { known: true; value: null; conflicted: true; events: string[] }
  | { known: false };
export const unknownRegister = { known: false } as const;
export function scopeKey(scope: TrustScope) {
  return `${scope.kind}|${scope.word}|${scope.language}`;
}
/** Confirms that the register still names the events shown to the reader. */
export function matchesRegister(
  state: RegisterState<unknown> | undefined,
  events: readonly string[],
): boolean {
  return (
    state?.known === true &&
    state.events.length === events.length &&
    state.events.every((id, index) => id === events[index])
  );
}
export interface OwnRegisters {
  /** True when a complete online read confirms that an absent judgment is absent. */
  complete: boolean;
  earlier?: boolean;
  judgments: Pick<Map<string, RegisterState<JudgmentValue>>, "get" | "has">;
}
/** The valid own records of one kind, grouped by register. */
function groupRecords(
  history: OwnHistory,
  kind: string,
  register: (action: Envelope["header"]["action"]) => string,
): Map<string, Envelope[]> {
  const groups = new Map<string, Envelope[]>();
    if (history.pending) return groups;
  for (const envelope of history.events.values()) {
    const { action } = envelope.header;
    if (history.invalidActions?.has(envelope.id) || action.kind !== kind)
      continue;
    const key = register(action);
    const group = groups.get(key);
    if (group) group.push(envelope);
    else groups.set(key, [envelope]);
  }
  return groups;
}
/**
 * The records of a register that no other record of it follows, sorted by ID.
 * One walk over the ancestors of every record finds them.
 */
function registerHeads(history: OwnHistory, records: Envelope[]): Envelope[] {
  if (records.length < 2) return records;
  const parents = (id: string) => {
    const previous = history.events.get(id)?.header.previous ?? [];
    const transfer = history.inherited?.get(id);
    return transfer ? [...previous, transfer] : previous;
  };
  const reached = new Set<string>();
  const stack = records.flatMap((record) => parents(record.id));
  while (stack.length) {
    const next = stack.pop()!;
    if (reached.has(next)) continue;
    reached.add(next);
    for (const previous of parents(next)) stack.push(previous);
  }
  return records
    .filter((record) => !reached.has(record.id))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}
/** Resolves this identity's own judgments, or the judgment of one target. */
export function deriveRegisters(
  history: OwnHistory,
  only?: string,
): OwnRegisters {
  const judgments = new Map<string, RegisterState<JudgmentValue>>();
  if (history.pending) return { judgments, complete: false };
  const groups = groupRecords(history, "judgment.set", (action) =>
    String(action.target),
  );
  const has = (id: string) => (only === undefined || id === only) && groups.has(id);
  const get = (target: string) => {
    if (!has(target)) return;
    const saved = judgments.get(target);
    if (saved) return saved;
    const records = groups.get(target)!;
    const heads = registerHeads(history, records);
    const events = heads.map((head) => head.id);
    const [value, ...others] = new Set(
      heads.map((head) => head.header.action.value as JudgmentValue),
    );
    judgments.set(
      target,
      others.length
        ? { known: true, value: null, conflicted: true, events }
        : { known: true, value, conflicted: false, events },
    );
    return judgments.get(target);
  };
  return {
    complete: history.complete && history.snapshot !== null,
    ...(history.currentComplete && !history.complete && { earlier: true }),
    judgments: { get, has },
  };
}
/**
 * The keys of the reader: the signing key, then each earlier key that proved
 * transfer links reach, in order.
 */
export const keyChain = (history: OwnHistory): string[] => [
  history.identity,
  ...[...(history.inherited?.values() ?? [])].map(
    (transfer) => history.events.get(transfer)!.header.issuer,
  ),
];
export type StatusValue = "active" | "deprecated";
export interface StatusChoice {
  id: string;
  value: StatusValue;
}
/**
 * The reader's own status choices for one definition, sorted by ID. No later
 * own choice follows one of them.
 */
export function statusChoices(
  history: OwnHistory,
  target: string,
): StatusChoice[] {
  const records = groupRecords(history, "status.set", (action) =>
    String(action.target),
  ).get(target);
  return registerHeads(history, records ?? []).map(({ id, header }) => ({
    id,
    value: header.action.value as StatusValue,
  }));
}
export interface TrustHead {
  id: string;
  /** The key that the reader signed. */
  subject: string;
  value: TrustValue;
}
/** The public trust register of one person and one exact scope. */
export interface TrustRow {
  /** The actor when it is known, or the subject key. */
  person: string;
  scope: TrustScope;
  /** Sorted by ID. */
  heads: TrustHead[];
  /** Null for a conflict. */
  value: TrustValue | null;
  conflicted: boolean;
}
/** The person that a trust rule names. A subject without an actor is its own person. */
const trustPerson = (
  action: Envelope["header"]["action"],
  actors: ReadonlyMap<string, string>,
) => actors.get(String(action.subject)) ?? String(action.subject);
/** Groups the own trust rules by person. */
export function trustRows(
  history: OwnHistory,
  actors: ReadonlyMap<string, string>,
): TrustRow[] {
  const groups = groupRecords(
    history,
    "trust.set",
    (action) =>
      `${trustPerson(action, actors)}|${scopeKey(action.scope as TrustScope)}`,
  );
  return [...groups.values()].map((records) => {
    const { action } = records[0].header;
    const heads = registerHeads(history, records).map(({ id, header }) => ({
      id,
      subject: String(header.action.subject),
      value: header.action.value as TrustValue,
    }));
    const conflicted = heads.some((head) => head.value !== heads[0].value);
    return {
      person: trustPerson(action, actors),
      scope: action.scope as TrustScope,
      heads,
      value: conflicted ? null : heads[0].value,
      conflicted,
    };
  });
}
/** The subject keys with a valid own trust rule in each scope, by scope key. */
export function trustSubjects(history: OwnHistory): Map<string, Set<string>> {
  const groups = groupRecords(history, "trust.set", (action) =>
    scopeKey(action.scope as TrustScope),
  );
  return new Map(
    [...groups].map(([scope, records]) => [
      scope,
      new Set(records.map(({ header }) => String(header.action.subject))),
    ]),
  );
}
/**
 * Confirms that a history still has the trust row that a page drew. A rule
 * for a subject that the page did not know can belong to the same person.
 */
export function trustRowCurrent(
  history: OwnHistory,
  drawn: TrustRow,
  { actors, subjects }: Pick<TrustView, "actors" | "subjects">,
): boolean {
  if (!history.complete) return false;
  const scope = scopeKey(drawn.scope);
  const records =
    groupRecords(history, "trust.set", (action) =>
      scopeKey(action.scope as TrustScope),
    ).get(scope) ?? [];
  const known = subjects.get(scope);
  if (records.some(({ header }) => !known?.has(String(header.action.subject))))
    return false;
  const heads = registerHeads(
    history,
    records.filter(
      ({ header }) => trustPerson(header.action, actors) === drawn.person,
    ),
  );
  return (
    heads.map((head) => head.id).join() ===
    drawn.heads.map((head) => head.id).join()
  );
}
/** The literal clears that undo a drawn row. One check covers the group. */
export function undoTrust(
  row: TrustRow,
  view: Pick<TrustView, "actors" | "subjects">,
): GroupItem[] {
  return [...new Set(row.heads.map((head) => head.subject))].map(
    (subject, index) => ({
      action: { kind: "trust.set", subject, scope: row.scope, value: "clear" },
      body: null,
      checkHistory: index
        ? undefined
        : (history) => {
            if (!trustRowCurrent(history, row, view))
              throw new Error(
                "Your public trust changed or is unknown here. Nothing was signed.",
              );
          },
    }),
  );
}
