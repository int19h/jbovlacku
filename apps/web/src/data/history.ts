/**
 * Own history. The client remembers its own branches, unions them with the
 * server's known heads, authenticates every envelope, and derives its own
 * effective registers from the causal graph.
 */
import { utf8, verifyEnvelope } from "../../../../packages/core/src/browser.ts";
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
export const WORK_LIMIT = 4096;
const workLimit = () =>
  new Error(
    `Own history exceeds the browser work limit of ${WORK_LIMIT} events. Signing with this key is unavailable in this browser client. Export the outbox from Not delivered to keep your signed records. A larger history needs a future client without this limit.`,
  );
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
type HistoryOptions = {
  offline?: boolean;
  registers?: boolean;
  signal?: AbortSignal;
  peer?: Peer;
  probe?: boolean;
  progress?: (saved: number) => void;
};
const REQUEST_MS = 20000;
const home = new URL(selfPeer.base, location.origin || "http://localhost").href;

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

export async function loadOwnHistory(
  store: LocalStore,
  identity: string,
  options: HistoryOptions = {},
): Promise<OwnHistory> {
  const seen = new Set<string>();
  for (;;) {
    try {
      return await readOwnHistory(store, identity, options, seen);
    } catch (error) {
      if (!(error instanceof OwnHistoryChanged)) throw error;
      options.signal?.throwIfAborted();
    }
  }
}
async function readOwnHistory(
  store: LocalStore,
  identity: string,
  options: HistoryOptions,
  seen: Set<string>,
): Promise<OwnHistory> {
  const readState = () => timed(store.get<OwnLoad>("keys", ownLoadKey(identity)), storageSignal(options.signal));
  let state = (await readState()) ?? {};
  const [heads, items, branches] = await timed(Promise.all([
    store.get<string[]>("heads", identity),
    store.list<OutboxItem>("outbox"),
    store.list<CheckedOwn>("ownhistory"),
  ]), storageSignal(options.signal));
  if ((await readState())?.revision !== state.revision) throw new OwnHistoryChanged();
  const remembered = heads ?? [];
  let storedHeads = [...remembered].sort();
  if (!Array.isArray(remembered) || remembered.some((id) => !eventId(id)))
    throw new Error("Saved own-history head IDs are invalid.");
  const track = (id: string) => {
    seen.add(id);
    if (seen.size > WORK_LIMIT) throw workLimit();
  };
  const local = new Map<string, Envelope>();
  const verified = new Map<string, Envelope>();
  const invalidActions = new Set<string>();
  const unmarked = new Map<string, CheckedOwn>();
  const add = ({ checkedV1, ...envelope }: CheckedOwn) => {
    track(envelope.id);
    verified.set(envelope.id, envelope);
    if (checkedV1 === false) invalidActions.add(envelope.id);
  };
  for (const item of items)
    if (options.registers || item.identity === identity)
      local.set(item.id, (JSON.parse(item.transport) as Transport).envelope);
  for (const { checkedV1, ...envelope } of branches) {
    if (options.registers || envelope.header.issuer === identity)
      local.set(envelope.id, envelope);
    if (envelope.header.issuer === identity && checkedV1 !== undefined)
      add({ ...envelope, checkedV1 });
  }
  for (const envelope of local.values())
    if (envelope.header.issuer === identity && !verified.has(envelope.id)) {
      const checked = checkOwnRecord(identity, envelope);
      unmarked.set(envelope.id, checked);
      add(checked);
    }
  const save = async (pending: OwnCapture | undefined, rows: CheckedOwn[] = [], frontier?: string[]) => {
    const signal = storageSignal(options.signal);
    state = await timed(store.saveOwnLoad(identity, state, pending, rows, frontier, signal), signal);
  };
  const walk = (observed: string[]) => {
    const parents = new Set<string>();
    for (const record of verified.values())
      for (const id of record.header.previous) parents.add(id);
    const missing = [...new Set([...remembered, ...observed, ...parents])]
      .filter((id) => !verified.has(id));
    for (const id of missing) track(id);
    return {
      missing,
      frontier: [...verified.keys()].filter((id) => !parents.has(id)).sort(),
    };
  };
  const remote = !!options.peer;
  const beforeRemote = remote ? new Map(verified) : null;
  const invalidBeforeRemote = remote ? [...invalidActions] : [];
  const deadline = remote ? AbortSignal.timeout(120000) : undefined;
  const request = {
    peer: options.peer,
    signal: deadline && options.signal ? AbortSignal.any([deadline, options.signal]) : deadline ?? options.signal,
    timeoutMs: REQUEST_MS,
  };
  let { missing, frontier } = walk(state.pending?.observed ?? []);
  let snapshot: string | null = null;
  let complete = !state.pending && missing.length === 0 &&
    (!options.offline || !!state.complete || remembered.length > 0);
  if (!options.offline) {
    const fresh = !state.pending;
    if (!fresh && !remote) options.progress?.(verified.size);
    const warm = fresh && verified.size > 0;
    let capture: OwnCapture = state.pending ?? {
      peer: home, snapshot: null, after: null, observed: [], capturedAt: Date.now(),
    };
    let expiries = 0;
    let lastSaved = verified.size;
    let limit = 128;
    let pages = 0;
    let mayUseWarmHead = warm && missing.length === 0;
    let lastCaptureSize = verified.size;
    let resumed = !fresh && capture.snapshot !== null;
    const fetched: Envelope[] = [];
    const saveRecords = async (records: CheckedOwn[], after = capture.after) => {
      capture = { ...capture, after };
      if (remote) {
        for (const { checkedV1: _, ...record } of records) fetched.push(record);
      } else await save(capture, records);
      for (const record of records) {
        unmarked.delete(record.id);
        add(record);
      }
      options.progress?.(verified.size);
    };
    const single = async (id: string) => {
      const { envelope, actionValid } = await getCheckedEnvelope(id, capture.snapshot!, request);
      if (envelope.header.issuer !== identity)
        throw new Error("The server supplied a signed record for another key.");
      await saveRecords([{ ...envelope, checkedV1: actionValid }]);
    };
    const captureAgain = () => {
      capture = { ...capture, snapshot: null, headAfter: undefined, capturedAt: Date.now() };
      if (!remote) pages = 0;
      resumed = false;
    };
    for (;;) {
      try {
        while (!capture.snapshot || capture.headAfter !== null) {
          if (++pages > 64) throw workLimit();
          const after = capture.headAfter ?? null;
          const page = await identityHeads(identity, capture.snapshot, after, request);
          if (page.next !== null && page.next === after)
            throw new Error("Own-history pagination repeated a cursor.");
          let last = after ?? "";
          for (const id of page.heads) {
            track(id);
            if (id <= last) throw new Error("Own-history pagination did not advance in event-ID order.");
            last = id;
          }
          if (page.next !== null && (!page.heads.length || page.next !== last))
            throw new Error("Own-history pagination did not advance to its last returned head.");
          capture = { ...capture, snapshot: page.snapshot, headAfter: page.next,
            observed: [...new Set([...capture.observed, ...page.heads])] };
          const unknown = page.heads.some((id) => !verified.has(id));
          if (remote) {
            for (const id of page.heads) if (!verified.has(id)) await single(id);
          } else if (state.pending || unknown || missing.length) {
            await save(capture);
            if (unknown) options.progress?.(verified.size);
          }
        }
        ({ missing, frontier } = walk(capture.observed));
        if (missing.length && state.pending) options.progress?.(verified.size);
        if (mayUseWarmHead && missing.length === 1) {
          mayUseWarmHead = false;
          await single(missing[0]);
          ({ missing, frontier } = walk(capture.observed));
        }
        let after = capture.after;
        while (missing.length && !remote && !options.probe) {
          const page = await ownEnvelopePage(identity, capture.snapshot, after, limit, request).catch((error) => {
            if (!(error instanceof TransportError) || error.kind !== "timeout" || limit === 1) throw error;
            limit = Math.max(1, Math.floor(limit / 2));
            return null;
          });
          if (!page) continue;
          const records = [];
          for (const record of page.envelopes) {
            track(record.id);
            const old = verified.get(record.id);
            if (old && JSON.stringify(old) === JSON.stringify(record)) continue;
            records.push(checkOwnRecord(identity, record));
          }
          await saveRecords(records, page.next ?? page.envelopes.at(-1)?.id ?? after);
          if (page.next === null) break;
          after = page.next;
        }
        while (({ missing, frontier } = walk(capture.observed)).missing.length) {
          for (const id of missing) if (!verified.has(id)) await single(id);
        }
        if (!remote && (resumed ||
          (verified.size !== lastCaptureSize && Date.now() - capture.capturedAt >= REQUEST_MS))) {
          lastCaptureSize = verified.size;
          captureAgain();
          continue;
        }
        snapshot = capture.snapshot;
        if (remote) {
          const committedRevision = (revision: string) => { state = { ...state, revision }; };
          const committed = fetched.length ? await timed(Promise.resolve().then(
            () => store.restoreServerOwn(identity, fetched, committedRevision),
          )).catch(() => undefined) : undefined;
          if (committed) {
            if (committed.join(" ") !== frontier.join(" "))
              throw new Error("The local own history changed during refresh. Refresh the history before signing.");
            storedHeads = committed;
          }
        } else if (state.pending || !state.complete || unmarked.size || storedHeads.join(" ") !== frontier.join(" ")) {
          await save(undefined, [...unmarked.values()], frontier);
          storedHeads = frontier;
        } else if ((await readState())?.revision !== state.revision) throw new OwnHistoryChanged();
        complete = !state.pending;
        break;
      } catch (error) {
        if (!snapshotExpired(error)) throw error;
        expiries = !remote && verified.size > lastSaved ? 0 : expiries + 1;
        lastSaved = verified.size;
        if (expiries >= SNAPSHOT_SCAN_ATTEMPTS)
          throw new Error("Own history is incomplete because the server snapshots kept expiring. Retry before signing.");
        if (beforeRemote) {
          verified.clear();
          for (const [id, record] of beforeRemote) verified.set(id, record);
          invalidActions.clear();
          for (const id of invalidBeforeRemote) invalidActions.add(id);
          capture = { ...capture, after: null, observed: [] };
          fetched.length = 0;
        }
        captureAgain();
      }
    }
  } else if (unmarked.size) {
    await save(state.pending, [...unmarked.values()]);
  }
  if (frontier.length > 64)
    throw new Error("Own history has more than 64 branches, which is the format limit for one record. Signing with this key is unavailable here. Export the outbox from Not delivered to keep your signed records.");
  const pending = !!state.pending;
  const currentComplete = complete;
  const inherited = new Map<string, string>();
  if (options.registers && !pending) {
    const deadline = AbortSignal.timeout(120000);
    const request = { signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline };
    const read = async (id: string, issuer: string | null): Promise<Envelope | null> => {
      request.signal.throwIfAborted();
      let envelope = local.get(id) ?? null;
      if (!envelope && snapshot) envelope = await getEnvelope(id, snapshot, request);
      if (!envelope) {
        complete = false;
        return null;
      }
      if (envelope.id !== id || (issuer && envelope.header.issuer !== issuer))
        throw new Error("Own history did not match the signing identity.");
      if (!verifyEnvelope(utf8(JSON.stringify(envelope))).action_valid)
        invalidActions.add(id);
      verified.set(id, envelope);
      return envelope;
    };
    const key = `own-continuity:${identity}`;
    const saved = await timed(store.get<[string, string][]>("meta", key));
    const links = new Map(saved);
    const roots = [...verified.values()].filter(
      (event) => !event.header.previous.length,
    );
    let root = roots.length === 1 ? roots[0] : undefined;
    const issuers = new Set([identity]);
    let evaluated: ReturnType<typeof getManifest> | undefined;
    const recognized = async (
      retired: string,
      root: Envelope,
    ): Promise<"valid" | "refused" | "unknown"> => {
      const { snapshot, view } = await (evaluated ??= getManifest(request));
      // The root can precede its appearance in the evaluated snapshot.
      try {
        await getEnvelope(root.id, snapshot, request);
      } catch (error) {
        if (!(error instanceof RequestError && error.status === 404))
          throw error;
        return "unknown";
      }
      const status = await getIdentity(retired, {
        snapshot,
        view,
        ...request,
      });
      if (
        !(status.successor === null || identityId(status.successor)) ||
        typeof status.suspended !== "boolean"
      )
        throw new Error("The server returned invalid continuity state.");
      if (status.successor !== root.header.issuer) return "refused";
      return status.suspended ? "unknown" : "valid";
    };
    /**
     * Keeps a record of an earlier key at once, so a read that ends early
     * does not fetch it again. A saved record proves no link.
     */
    const keep = async (envelope: Envelope) => {
      if (snapshot && !local.has(envelope.id))
        await timed(store.rememberOwn(envelope.header.issuer, [envelope]));
    };
    while (root && !invalidActions.has(root.id) && root.header.action.kind === "identity.accept") {
      const transferId = root.header.action.transfer;
      if (!eventId(transferId)) break;
      // An offline history uses only the links that a server confirmed.
      if (!snapshot && links.get(root.id) !== transferId) {
        complete = false;
        break;
      }
      let transfer: Envelope | null;
      try {
        transfer = await read(transferId, null);
      } catch (error) {
        if (!(error instanceof RequestError && error.status === 404))
          throw error;
        complete = false;
        break;
      }
      if (!transfer) break;
      const retired = transfer.header.issuer;
      if (
        invalidActions.has(transferId) ||
        transfer.header.action.kind !== "identity.transfer" ||
        transfer.header.action.successor !== root.header.issuer ||
        issuers.has(retired)
      ) {
        verified.delete(transferId);
        break;
      }
      if (snapshot) {
        // The signed pair supplies the link. The last evaluation tells us
        // if the server still recognizes it. While the server has no
        // evaluation, a link that it confirmed before counts.
        const link = await recognized(retired, root).catch((error) => {
          if (!(error instanceof RequestError && error.status === 503))
            throw error;
          return links.get(root!.id) === transferId ? "valid" : "unknown";
        });
        if (link !== "valid") {
          verified.delete(transferId);
          if (link === "unknown") complete = false;
          break;
        }
      }
      issuers.add(retired);
      await keep(transfer);
      const seen = new Set([transferId]);
      const todo = [...transfer.header.previous];
      const branchRoots: Envelope[] = [];
      let oversized = false;
      while (todo.length) {
        const id = todo.pop()!;
        if (seen.has(id)) continue;
        // The transfer does not count, so a key can always hand over.
        oversized = seen.size > WORK_LIMIT;
        if (oversized) break;
        seen.add(id);
        const event = await read(id, retired);
        if (!event) continue;
        await keep(event);
        if (!event.header.previous.length) branchRoots.push(event);
        for (const parent of event.header.previous) todo.push(parent);
      }
      if (oversized) {
        for (const id of seen) verified.delete(id);
        complete = false;
        break;
      }
      inherited.set(root.id, transferId);
      root = branchRoots.length === 1 ? branchRoots[0] : undefined;
    }
    if (
      snapshot &&
      complete &&
      (inherited.size ||
        roots.some(
          (event) => !invalidActions.has(event.id) && event.header.action.kind === "identity.accept",
        ))
    ) {
      // Keep only proved transfer links for later offline reads.
      const proved = [...inherited];
      if (JSON.stringify(saved) !== JSON.stringify(proved))
        await timed(store.put("meta", key, proved));
    }
  }
  return {
    identity, snapshot, frontier, storedHeads,
    events: verified, inherited, invalidActions, complete, currentComplete, pending,
    revision: state.revision ?? null,
  };
}
/** Only the frontier, for signing. */
export async function ownHeads(
  store: LocalStore,
  identity: string,
  offline = false,
  signal?: AbortSignal,
): Promise<string[]> {
  return (await loadOwnHistory(store, identity, { offline, signal })).frontier;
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
  judgments: Map<string, RegisterState<JudgmentValue>>;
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
  const judgments: OwnRegisters["judgments"] = new Map();
  if (history.pending) return { judgments, complete: false };
  const groups = groupRecords(history, "judgment.set", (action) =>
    String(action.target),
  );
  for (const [target, records] of groups) {
    if (only !== undefined && target !== only) continue;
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
  }
  return {
    complete: history.complete && history.snapshot !== null,
    judgments,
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
