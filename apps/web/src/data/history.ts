/**
 * Own history. The client remembers its own branches, unions them with the
 * server's known heads, authenticates every envelope, and derives its own
 * effective registers from the causal graph.
 */
import { utf8, verifyEnvelope } from "../../../../packages/core/src/browser.ts";
import {
  getEnvelope,
  getManifest,
  getIdentity,
  RequestError,
  identityHeads,
  selfPeer,
  type Peer,
  type IdentityHeadsPage,
} from "./api.ts";
import type { LocalStore, OutboxItem } from "./store.ts";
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
  /** Every authenticated own envelope by ID. */
  events: Map<string, Envelope>;
  /** Accepted cross-key links for register ancestry only. */
  inherited?: ReadonlyMap<string, string>;
  invalidActions?: ReadonlySet<string>;
  /** True when every reachable predecessor was loaded. */
  complete: boolean;
  continuityFailure?: unknown;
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
export async function loadOwnHistory(
  store: LocalStore,
  identity: string,
  options: {
    offline?: boolean;
    registers?: boolean;
    signal?: AbortSignal;
    peer?: Peer;
  } = {},
): Promise<OwnHistory> {
  if (options.registers && options.peer)
    throw new Error("Register history needs the home server.");
  const peer = options.peer ?? selfPeer;
  const historyTimeout = AbortSignal.timeout(120000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, historyTimeout])
    : historyTimeout;
  const request = { signal, peer };
  const check = () => signal.throwIfAborted();
  // A browser storage read that never finishes still ends at the deadline or on cancellation.
  const timed = <T>(read: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const stop = () => reject(signal.reason);
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      read
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", stop));
    });
  const readHeads = async () => {
    const heads = (await timed(store.get<string[]>("heads", identity))) ?? [];
    if (!Array.isArray(heads) || heads.some((id) => !eventId(id)))
      throw new Error("Saved own-history head IDs are invalid.");
    return heads;
  };
  let remembered = await readHeads();
  let items: OutboxItem[];
  let branches: Envelope[];
  // Another page or tab can save records between these reads. Then the old
  // heads do not belong to the records, so the reads start again.
  for (;;) {
    items = await timed(store.list<OutboxItem>("outbox"));
    branches = await timed(store.list<Envelope>("ownhistory"));
    const now = await readHeads();
    if (now.join(" ") === remembered.join(" ")) break;
    remembered = now;
  }
  if (remembered.length > WORK_LIMIT) throw workLimit();
  const localHeads = new Set(remembered);
  const local = new Map<string, Envelope>();
  for (const item of items)
    if (options.registers || item.identity === identity)
      local.set(item.id, (JSON.parse(item.transport) as Transport).envelope);
  // Branches fetched and verified from other peers during a handover. They
  // are known history, so traversal starts from them as well as from the heads.
  for (const envelope of branches)
    if (envelope?.header && !local.has(envelope.id)) {
      if (options.registers || envelope.header.issuer === identity)
        local.set(envelope.id, envelope);
      if (envelope.header.issuer === identity) localHeads.add(envelope.id);
    }
  // Attempts share the deadline and work budget. Failed captures never enter local storage.
  let work = 0;
  let totalPages = 0;
  let returned = 0;
  for (let attempt = 0; ; attempt++) {
    const known = new Set(localHeads);
    try {
      // The accepted records, and no evaluation, decide the next parents.
      const firstPage = options.offline
        ? null
        : await identityHeads(identity, null, null, request);
      const snapshot = firstPage?.snapshot ?? null;
      const verified = new Map<string, Envelope>();
      const invalidActions = new Set<string>();
      /** Envelopes fetched from the server in this load. They are kept locally afterwards. */
      const fetched: Envelope[] = [];
      let complete = true;
      let continuityFailure: unknown;
      const read = async (
        id: string,
        issuer: string | null = identity,
      ): Promise<Envelope | null> => {
        check();
        const cached = verified.get(id);
        if (cached && (!issuer || cached.header.issuer === issuer))
          return cached;
        if (issuer === identity && ++work > WORK_LIMIT) throw workLimit();
        let envelope = local.get(id) ?? null;
        const fromServer = !envelope && Boolean(snapshot);
        if (!envelope && snapshot)
          envelope = await getEnvelope(id, snapshot, request);
        if (!envelope) {
          complete = false;
          return null;
        }
        const action = verifyEnvelope(utf8(JSON.stringify(envelope)));
        if (!action.action_valid) invalidActions.add(id);
        if (envelope.id !== id || (issuer && envelope.header.issuer !== issuer))
          throw new Error("Own history did not match the signing identity.");
        verified.set(id, envelope);
        if (fromServer && issuer === identity) fetched.push(envelope);
        return envelope;
      };
      if (snapshot) {
        let after: string | null = null;
        const cursors = new Set<string>();
        let pages = 0;
        do {
          check();
          pages++;
          if (++totalPages > 64) throw workLimit();
          const page: IdentityHeadsPage =
            pages === 1
              ? firstPage!
              : await identityHeads(identity, snapshot, after, request);
          if (page.next !== null && cursors.has(page.next))
            throw new Error(
              "Own-history pagination repeated a cursor. Export the outbox or retry with another server.",
            );
          let previous: string = after ?? "";
          for (const id of page.heads) {
            if (id <= previous)
              throw new Error(
                "Own-history pagination did not advance in event-ID order.",
              );
            previous = id;
          }
          if (
            page.next !== null &&
            (!page.heads.length || page.next !== previous)
          )
            throw new Error(
              "Own-history pagination did not advance to its last returned head.",
            );
          returned += page.heads.length;
          if (returned > WORK_LIMIT) throw workLimit();
          for (const id of page.heads) {
            if (!(await read(id)))
              throw new Error(
                "The server listed an own head that it cannot supply.",
              );
            known.add(id);
            if (known.size > WORK_LIMIT) throw workLimit();
          }
          after = page.next;
          if (after !== null) cursors.add(after);
        } while (after !== null);
      }
      const ancestors = new Set<string>();
      const pending = [...known];
      const visited = new Set<string>();
      while (pending.length) {
        check();
        const id = pending.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const envelope = await read(id);
        if (!envelope) {
          if (!snapshot) continue;
          throw new Error(
            "This browser has no signed record for a remembered history reference. Connect to retrieve it.",
          );
        }
        for (const previous of envelope.header.previous) {
          ancestors.add(previous);
          if (!snapshot && !local.has(previous)) {
            complete = false;
            continue;
          }
          pending.push(previous);
        }
      }
      const frontier = [...known].filter((id) => !ancestors.has(id)).sort();
      if (frontier.length > 64)
        throw new Error(
          "Own history has more than 64 branches, which is the format limit for one record. Signing with this key is unavailable here. Export the outbox from Not delivered to keep your signed records.",
        );
      const inherited = new Map<string, string>();
      if (options.registers) {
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
        while (root?.header.action.kind === "identity.accept") {
          const transferId = root.header.action.transfer;
          if (!eventId(transferId) || invalidActions.has(root.id)) break;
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
              if (links.get(root!.id) === transferId) return "valid";
              continuityFailure = error;
              return "unknown";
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
              (event) => event.header.action.kind === "identity.accept",
            ))
        ) {
          // Keep only proved transfer links for later offline reads.
          const proved = [...inherited];
          if (JSON.stringify(saved) !== JSON.stringify(proved))
            await timed(store.put("meta", key, proved));
        }
      }
      // Every ancestor was walked, so the fetched records are authenticated
      // history. Restore server evidence and any matching discard markers together.
      // A failed restore leaves those markers in place, so saving a descendant still fails safely.
      let storedHeads = [...remembered].sort();
      let committedHeads: string[] | undefined;
      if (fetched.length)
        try {
          committedHeads = await timed(
            store.restoreServerOwn(identity, fetched),
          );
        } catch {}
      if (committedHeads) {
        if (committedHeads.join(" ") !== frontier.join(" "))
          throw new Error(
            "The local own history changed during refresh. Refresh the history before signing.",
          );
        storedHeads = committedHeads;
      }
      // Older browser caches can contain lifecycle evidence without its signing restriction.
      const lifecycle = [...verified.values()].filter(
        (envelope) =>
          envelope.header.issuer === identity &&
          ["identity.transfer", "identity.compromise"].includes(
            envelope.header.action.kind,
          ),
      );
      if (lifecycle.length) await timed(store.rememberOwn(identity, lifecycle));
      return {
        identity,
        snapshot,
        frontier,
        storedHeads,
        events: verified,
        inherited,
        invalidActions,
        complete,
        continuityFailure,
      };
    } catch (error) {
      if (options.offline || !snapshotExpired(error)) throw error;
      if (attempt + 1 >= SNAPSHOT_SCAN_ATTEMPTS)
        throw new Error(
          "Own history is incomplete because the server snapshots kept expiring. Retry before signing.",
        );
    }
  }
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
  for (const envelope of history.events.values()) {
    const { action } = envelope.header;
    if (action.kind !== kind || history.invalidActions?.has(envelope.id))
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
