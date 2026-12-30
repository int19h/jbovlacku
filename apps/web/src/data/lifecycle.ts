/**
 * Planned handover and compromise notices. Lifecycle events never pass
 * through the ordinary group signer. A handover persists the old key's
 * transfer, the successor's acceptance, and the encrypted successor key in
 * one transaction before any send. A compromise notice names a safe frontier
 * of the key's own history.
 */
import {
  canonicalize,
  finishSigning,
  prepareSigning,
  utf8,
  verifyEnvelope,
} from "../../../../packages/core/src/browser.ts";
import { RequestError, TransportError, selfPeer, type Peer } from "./api.ts";
import {
  historyPeer, loadOwnHistory, ownAncestors, OwnHistoryInterrupted, type HistoryOptions, type OwnHistory,
} from "./history.ts";
import { freshPeer } from "./delivery.ts";
import {
  discardedPredecessorReads,
  DISCARDED_PREDECESSOR,
} from "./outbox-graph.ts";
import {
  describeTransport,
  bumpOwnLoad,
  ownLoadConflict,
  ownLoadKey,
  type KeyBackup,
  type LocalStore,
  type OwnLoad,
  type OutboxItem,
  type SavedRecipient,
} from "./store.ts";
import type { Envelope, Transport } from "../model/types.ts";

export const LIFECYCLE_KINDS = [
  "identity.transfer",
  "identity.accept",
  "identity.compromise",
  "identity.merge",
];
function nonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
/** Signs one event with an explicit key. The caller chose that key on purpose. */
export async function signWith(
  key: CryptoKey,
  identity: string,
  previous: string[],
  action: Record<string, unknown>,
): Promise<Transport> {
  const prepared = prepareSigning(identity, previous, nonce(), action, null);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      "Ed25519",
      key,
      prepared.signing_bytes as BufferSource,
    ),
  );
  return finishSigning(prepared, signature) as Transport;
}
export function outboxItem(
  transport: Transport,
  group: string,
  order: number,
  recipients: Record<string, SavedRecipient>,
): OutboxItem {
  const bytes = canonicalize(utf8(JSON.stringify(transport)));
  return {
    id: transport.envelope.id,
    identity: transport.envelope.header.issuer,
    transport: bytes,
    group,
    order,
    label: describeTransport(transport),
    recipients,
    peers: Object.fromEntries(
      Object.keys(recipients).map((peer) => [peer, freshPeer()]),
    ),
    stopped: false,
    signedAt: Date.now(),
  };
}
export interface PeerKnowledge {
  peer: Peer;
  status: string;
  outcome: "complete" | "unreachable" | "partial";
  heads: string[];
  transfers: { id: string; successor: string }[];
  compromises: string[];
}

export async function readLifecycleHistory(
  store: LocalStore,
  identity: string,
  peers: Peer[],
  readHome: ((identity: string, options: HistoryOptions) => Promise<OwnHistory>) | null,
  signal: AbortSignal,
  progress: (peer: Peer, saved: number) => void,
) {
  const before = await loadOwnHistory(store, identity, { offline: true, signal });
  const pending = (await store.get<OwnLoad>("keys", ownLoadKey(identity)))?.pending;
  const configuredHome = peers.find((peer) => historyPeer(peer) === historyPeer());
  const order = readHome && !configuredHome ? [selfPeer, ...peers] : [...peers];
  const resume = order.findIndex((peer) => historyPeer(peer) === pending?.peer);
  if (resume > 0) order.unshift(...order.splice(resume, 1));
  const knowledge = new Map<Peer, PeerKnowledge>();
  let stopped: PeerKnowledge | undefined;
  for (const peer of order) {
    let answered = false;
    let changed = false;
    const result: PeerKnowledge = {
      peer, status: "answered", outcome: "complete", heads: [], transfers: [], compromises: [],
    };
    const atHome = historyPeer(peer) === historyPeer();
    try {
      const options = {
        peer, signal,
        answered: () => { answered = true; },
        progress: (saved: number) => {
          changed = true;
          progress(peer, saved);
        },
      };
      const history = atHome && readHome ? await readHome(identity, options)
        : await loadOwnHistory(store, identity, options);
      result.heads = history.serverHeads ?? [];
      for (const event of ownAncestors(history, result.heads).values()) {
        if (history.invalidActions?.has(event.id)) continue;
        const action = event.header.action;
        if (action.kind === "identity.transfer")
          result.transfers.push({ id: event.id, successor: String(action.successor) });
        if (action.kind === "identity.compromise") result.compromises.push(event.id);
      }
    } catch (error) {
      signal.throwIfAborted();
      const cause = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
      const unanswered = !answered && !(error instanceof OwnHistoryInterrupted) &&
        (error instanceof RequestError || error instanceof TransportError);
      result.outcome = unanswered ? "unreachable" : "partial";
      result.status = unanswered ? cause : `incomplete: ${cause}`;
      if (!unanswered || (readHome && atHome)) stopped ??= result;
    } finally {
      if (changed && !(atHome && readHome)) store.onOwnBranchSaved?.(identity);
    }
    knowledge.set(peer, result);
  }
  const history = await loadOwnHistory(store, identity, { offline: true, signal });
  for (const result of knowledge.values()) {
    if (result.heads.every((id) => history.events.has(id))) continue;
    result.outcome = "partial";
    result.status = "incomplete: The saved history changed during the check";
    stopped ??= result;
  }
  return {
    history, stopped, knowledge: peers.map((peer) => knowledge.get(peer)!),
    fetched: [...history.events.keys()].filter((id) => !before.events.has(id)).length,
  };
}
/** A persisted handover: both events and the successor, for status and retries. */
export interface HandoverRecord {
  old: string;
  successor: string;
  transfer: string;
  accept: string;
  signedAt: number;
}
/**
 * Persists the transfer, the acceptance, the encrypted successor key, the
 * retired old key, and both identities' heads in one transaction. Nothing is
 * sent before this transaction completes. Returns the two saved rows.
 */
export async function queueHandover(
  store: LocalStore,
  options: {
    transfer: OutboxItem;
    accept: OutboxItem;
    successor: KeyBackup;
    old: KeyBackup;
    successorTested: boolean;
    /** The previewed frontier. The stored heads must still equal it. */
    expectedHeads: string[];
    expectedRevision?: string | null;
  },
): Promise<OutboxItem[]> {
  const { transfer, accept, successor, old } = options;
  const transferEnvelope = (JSON.parse(transfer.transport) as Transport)
    .envelope;
  const acceptEnvelope = (JSON.parse(accept.transport) as Transport).envelope;
  if (
    transferEnvelope.header.issuer !== old.identity ||
    acceptEnvelope.header.issuer !== successor.identity ||
    transferEnvelope.header.action.successor !== successor.identity ||
    acceptEnvelope.header.action.transfer !== transferEnvelope.id ||
    acceptEnvelope.header.previous.length !== 0
  )
    throw new Error("The handover events do not match the two keys.");
  const record: HandoverRecord = {
    old: old.identity,
    successor: successor.identity,
    transfer: transfer.id,
    accept: accept.id,
    signedAt: Date.now(),
  };
  const expected = [...options.expectedHeads].sort().join(" ");
  const db = await store.database;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["outbox", "heads", "keys"], "readwrite");
    const outbox = tx.objectStore("outbox");
    const heads = tx.objectStore("heads");
    const keys = tx.objectStore("keys");
    let failure: Error | undefined;
    const stop = (message: string) => {
      failure = new LifecycleConflictError(message);
      try {
        tx.abort();
      } catch {}
    };
    // Compare the current state before writing. Another tab can have retired this key meanwhile.
    const discarded = discardedPredecessorReads(keys, [
      ...transferEnvelope.header.previous,
      ...acceptEnvelope.header.previous,
    ]);
    const oldLoad = keys.get(ownLoadKey(old.identity));
    const successorLoad = keys.get(ownLoadKey(successor.identity));
    const reads = [
      keys.get("selected"),
      keys.get(`handover:${old.identity}`),
      keys.get(`compromised:${old.identity}`),
      heads.get(old.identity),
      heads.get(successor.identity),
      keys.get(`handover-of:${successor.identity}`),
      keys.get(`transfer-known:${old.identity}`),
      oldLoad,
      successorLoad,
      ...discarded,
    ] as IDBRequest[];
    let remaining = reads.length;
    const results: unknown[] = [];
    reads.forEach((request, index) => {
      request.onsuccess = () => {
        results[index] = request.result;
        if (--remaining) return;
        if (discarded.some((request) => request.result))
          return stop(DISCARDED_PREDECESSOR);
        const conflict = ownLoadConflict(oldLoad.result, options.expectedRevision) ??
          ownLoadConflict(successorLoad.result);
        if (conflict) return stop(conflict);
        const [
          selected,
          handover,
          compromised,
          oldHeads,
          successorHeads,
          successorRecord,
          knownTransfer,
        ] = results as [
          KeyBackup | undefined,
          unknown,
          unknown,
          string[] | undefined,
          string[] | undefined,
          unknown,
          unknown,
        ];
        if (selected?.identity !== old.identity)
          return stop(
            "Another tab changed the selected key. Nothing was saved or sent. Reload and review the handover again.",
          );
        if (handover || compromised || knownTransfer)
          return stop(
            "This key was retired or reported stolen meanwhile. Nothing was saved or sent.",
          );
        if ((oldHeads ?? []).slice().sort().join(" ") !== expected)
          return stop(
            "The old key's known history changed during signing. Nothing was saved or sent. Review the handover again.",
          );
        if (successorHeads || successorRecord)
          return stop(
            "The new key already has history in this browser. Nothing was saved or sent.",
          );
        outbox.put(transfer, transfer.id);
        outbox.put(accept, accept.id);
        bumpOwnLoad(keys, old.identity);
        bumpOwnLoad(keys, successor.identity);
        heads.put([transfer.id], old.identity);
        heads.put([accept.id], successor.identity);
        keys.put(successor, "selected");
        keys.put(old, `retired:${old.identity}`);
        keys.put(record, `handover:${old.identity}`);
        keys.put(record, `handover-of:${successor.identity}`);
        if (options.successorTested)
          keys.put(true, `tested:${successor.identity}`);
      };
    });
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(
        tx.error ??
          failure ??
          new Error("Local storage did not save the handover."),
      );
    tx.onerror = () => {};
  });
  return [transfer, accept];
}
/**
 * Saves one recovery acceptance and retires the old key before any send.
 * Returns the two saved rows.
 */
export async function queueRecoveryAcceptance(
  store: LocalStore,
  transfer: Envelope,
  accept: OutboxItem,
  old: KeyBackup,
  successor: KeyBackup,
  expectedRevision?: string | null,
  successorRevision?: string | null,
): Promise<OutboxItem[]> {
  verifyEnvelope(utf8(JSON.stringify(transfer)));
  const acceptance = (JSON.parse(accept.transport) as Transport).envelope;
  verifyEnvelope(utf8(JSON.stringify(acceptance)));
  if (
    transfer.header.issuer !== old.identity ||
    transfer.header.action.kind !== "identity.transfer" ||
    transfer.header.action.successor !== successor.identity ||
    acceptance.header.issuer !== successor.identity ||
    acceptance.header.action.kind !== "identity.accept" ||
    acceptance.header.action.transfer !== transfer.id ||
    acceptance.header.previous.length !== 0
  )
    throw new Error(
      "The recovery acceptance does not match the transfer and keys.",
    );
  const transferItem = outboxItem(
    { envelope: transfer, body: null },
    accept.group,
    0,
    accept.recipients ?? {},
  );
  accept = { ...accept, order: 1 };
  const record: HandoverRecord = {
    old: old.identity,
    successor: successor.identity,
    transfer: transfer.id,
    accept: accept.id,
    signedAt: Date.now(),
  };
  const db = await store.database;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(
      ["keys", "outbox", "heads", "ownhistory"],
      "readwrite",
    );
    const keys = tx.objectStore("keys");
    const heads = tx.objectStore("heads");
    const oldLoad = keys.get(ownLoadKey(old.identity));
    const successorLoad = keys.get(ownLoadKey(successor.identity));
    const reads = [
      keys.get("selected"),
      keys.get(`handover:${old.identity}`),
      keys.get(`recovery:${transfer.id}`),
      keys.get(`compromised:${old.identity}`),
      heads.get(successor.identity),
      keys.get(`handover-of:${successor.identity}`),
      keys.get(`transfer-known:${old.identity}`),
      heads.get(old.identity),
      oldLoad,
      successorLoad,
    ];
    let remaining = reads.length;
    let failure: Error | undefined;
    for (const read of reads)
      read.onsuccess = () => {
        if (--remaining) return;
        const conflict = ownLoadConflict(oldLoad.result, expectedRevision) ??
          ownLoadConflict(successorLoad.result, successorRevision);
        if (
          conflict ||
          (reads[0].result as KeyBackup | undefined)?.identity !==
            old.identity ||
          reads.slice(1, 4).some((r) => r.result) ||
          (reads[4].result as string[] | undefined)?.length ||
          reads[5].result ||
          reads[6].result !== transfer.id
        ) {
          failure = new LifecycleConflictError(
            conflict ?? "The recovery state changed or an acceptance is already saved. Nothing was saved or sent. Reload and search again.",
          );
          try {
            tx.abort();
          } catch {}
          return;
        }
        keys.put(accept.id, `recovery:${transfer.id}`);
        bumpOwnLoad(keys, old.identity);
        bumpOwnLoad(keys, successor.identity);
        keys.put(record, `handover:${old.identity}`);
        keys.put(record, `handover-of:${successor.identity}`);
        keys.put(old, `retired:${old.identity}`);
        keys.put(successor, "selected");
        keys.put(true, `tested:${successor.identity}`);
        tx.objectStore("outbox").put(transferItem, transferItem.id);
        tx.objectStore("outbox").put(accept, accept.id);
        tx.objectStore("ownhistory").put(transfer, transfer.id);
        // Keep every remembered old branch and add the original transfer as a known reference.
        heads.put(
          [
            ...new Set([
              ...((reads[7].result as string[] | undefined) ?? []),
              transfer.id,
            ]),
          ].sort(),
          old.identity,
        );
        heads.put([accept.id], successor.identity);
      };
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(
        tx.error ??
          failure ??
          new Error("Local storage did not save the recovery acceptance."),
      );
    tx.onerror = () => {};
  });
  return [transferItem, accept];
}
/**
 * Persists a compromise notice and marks the key, before any send. Returns the
 * saved row.
 */
export async function queueCompromise(
  store: LocalStore,
  item: OutboxItem,
  expectedHeads: string[],
  expectedRevision?: string | null,
): Promise<OutboxItem[]> {
  const envelope = (JSON.parse(item.transport) as Transport).envelope;
  if (envelope.header.action.kind !== "identity.compromise")
    throw new Error("The record is not a compromise notice.");
  const expected = [...expectedHeads].sort().join(" ");
  const db = await store.database;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["outbox", "heads", "keys"], "readwrite");
    const heads = tx.objectStore("heads");
    const keys = tx.objectStore("keys");
    let failure: Error | undefined;
    const abort = () => {
      try {
        tx.abort();
      } catch {}
    };
    const headsRequest = heads.get(item.identity);
    const markRequest = keys.get(`compromised:${item.identity}`);
    const load = keys.get(ownLoadKey(item.identity));
    const discarded = discardedPredecessorReads(keys, envelope.header.previous);
    let remaining = 3 + discarded.length;
    const proceed = () => {
      if (--remaining) return;
      const conflict = ownLoadConflict(load.result, expectedRevision);
      if (conflict) {
        failure = new LifecycleConflictError(conflict);
        return abort();
      }
      if (discarded.some((request) => request.result)) {
        failure = new LifecycleConflictError(DISCARDED_PREDECESSOR);
        return abort();
      }
      const current = (headsRequest.result as string[] | undefined) ?? [];
      if (markRequest.result) {
        failure = new LifecycleConflictError(
          "This key already has a compromise notice in this browser. Nothing was saved or sent.",
        );
        return abort();
      }
      if (current.slice().sort().join(" ") !== expected) {
        failure = new LifecycleConflictError(
          "The key's known history changed during signing. Nothing was saved or sent. Review the frontier again.",
        );
        return abort();
      }
      tx.objectStore("outbox").put(item, item.id);
      bumpOwnLoad(keys, item.identity);
      heads.put([item.id], item.identity);
      keys.put(item.id, `compromised:${item.identity}`);
    };
    for (const request of discarded) request.onsuccess = proceed;
    headsRequest.onsuccess = proceed;
    markRequest.onsuccess = proceed;
    load.onsuccess = proceed;
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(
        tx.error ??
          failure ??
          new Error("Local storage did not save the notice."),
      );
    tx.onerror = () => {};
  });
  return [item];
}
/** A lifecycle write that found a different stored state than its preview. */
export class LifecycleConflictError extends Error {}
/** The own events in causal order, oldest first, without recursive traversal. */
export function causalOrder(history: OwnHistory): { order: Envelope[] } {
  const done = new Set<string>();
  const active = new Set<string>();
  const order: Envelope[] = [];
  for (const id of [...history.events.keys()].sort()) {
    const stack: { id: string; exit: boolean }[] = [{ id, exit: false }];
    while (stack.length) {
      const next = stack.pop()!;
      if (done.has(next.id)) continue;
      const envelope = history.events.get(next.id);
      if (!envelope) continue;
      if (next.exit) {
        active.delete(next.id);
        done.add(next.id);
        order.push(envelope);
        continue;
      }
      if (active.has(next.id))
        throw new Error("The known history contains a causal cycle.");
      active.add(next.id);
      stack.push({ id: next.id, exit: true });
      for (const previous of [...envelope.header.previous].reverse())
        stack.push({ id: previous, exit: false });
    }
  }
  return { order };
}
/** The retained and excluded sets for a chosen safe frontier. */
export function cutoffPreview(
  history: OwnHistory,
  safe: string[],
): { retained: string[]; excluded: string[] } {
  const { order } = causalOrder(history);
  const retained = new Set<string>();
  const pending = [...safe];
  while (pending.length) {
    const id = pending.pop()!;
    if (retained.has(id)) continue;
    const event = history.events.get(id);
    if (!event) continue;
    retained.add(id);
    pending.push(...event.header.previous);
  }
  return {
    retained: order.map((e) => e.id).filter((id) => retained.has(id)),
    excluded: order.map((e) => e.id).filter((id) => !retained.has(id)),
  };
}
