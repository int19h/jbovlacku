/**
 * Signing. A group of records is signed in dependency order, persisted as one
 * local transaction, and only then dispatched. Retry never creates a new signature.
 */
import {
  canonicalize,
  finishSigning,
  prepareSigning,
  utf8,
} from "../../../../packages/core/src/browser.ts";
import { forgetWord, RequestError, TransportError } from "../data/api.ts";
import { loadOwnHistory, type OwnHistory } from "../data/history.ts";
import {
  freshPeer,
  type DeliveryEngine,
  type GroupAction,
} from "../data/delivery.ts";
import { LIFECYCLE_KINDS } from "../data/lifecycle.ts";
import {
  describeTransport,
  labelIndex,
  resolvedLabel,
  type OutboxItem,
  type OutboxLabel,
  type Publication,
  type SavedRecipient,
} from "../data/store.ts";
import type { ActionResult } from "../data/delivery-summary.ts";
import type { OwnState } from "./context.ts";
import type { Session } from "./session.ts";
import type { Transport } from "../model/types.ts";

export interface GroupItem {
  action: Record<string, unknown> & { kind: string };
  body: unknown | null;
  /** Checks the approved action against the history that supplies the parents. */
  checkHistory?: (history: OwnHistory) => void | Promise<void>;
  /**
   * One synchronous check after the history read and the key check.
   * It runs before the first signature. A throw signs nothing.
   */
  confirm?: () => void;
  /** Fills references to earlier items of the group, by index. */
  dependsOn?: (ids: string[]) => Record<string, unknown>;
  label?: Partial<OutboxLabel>;
}
export interface SignedGroup {
  group: string;
  items: OutboxItem[];
  ids: string[];
  /** The delivery of the group. The caller runs it, then releases it. */
  action: GroupAction;
}
export class Signer {
  constructor(
    private session: Session,
    private delivery: DeliveryEngine,
    private offlineSigning: () => boolean,
    private own?: Pick<OwnState, "invalidate">,
  ) {}
  /** True when this browser already holds at least one own event for the key. */
  private async hasLocalHistory(identity: string): Promise<boolean> {
    const store = this.session.store;
    const heads = await store.get<string[]>("heads", identity);
    if (Array.isArray(heads) && heads.length) return true;
    if (
      (await store.list<OutboxItem>("outbox")).some(
        (item) => item.identity === identity,
      )
    )
      return true;
    return (
      await store.list<{ header?: { issuer?: string } }>("ownhistory")
    ).some((envelope) => envelope?.header?.issuer === identity);
  }
  private pending = 0;
  get signing(): boolean {
    return this.pending > 0;
  }
  /** Signs and persists a group. Does not send. */
  async sign(
    items: GroupItem[],
    peerIds: string[] = this.session.preferences.peers.map((peer) => peer.id),
    publication?: Publication,
  ): Promise<SignedGroup> {
    this.pending++;
    try {
      return await this.signGroup(items, peerIds, publication);
    } finally {
      this.pending--;
    }
  }
  private async signGroup(
    items: GroupItem[],
    peerIds: string[],
    publication?: Publication,
  ): Promise<SignedGroup> {
    const session = this.session;
    if (!session.storageAvailable)
      throw new Error(
        "Restore browser storage access and reload before signing.",
      );
    if (!session.backup || !session.workingKey)
      throw new Error("Unlock your key before signing.");
    const identity = session.backup.identity;
    const signingKey = session.workingKey;
    for (const item of items)
      if (LIFECYCLE_KINDS.includes(String(item.action.kind)))
        throw new Error(
          "Lifecycle events are signed only through the handover or compromise flow.",
        );
    const disabled = await session.signingDisabled(identity);
    if (disabled) throw new Error(disabled);
    // Resolve every recipient address now. Retries never consult later preferences.
    const recipients: Record<string, SavedRecipient> = {};
    for (const peerId of peerIds) {
      const configured = session.preferences.peers.find(
        (peer) => peer.id === peerId,
      );
      if (!configured)
        throw new Error(
          `Recipient "${peerId}" is not configured in this browser.`,
        );
      const url = new URL(configured.base, location.origin);
      recipients[peerId] = {
        origin: url.origin,
        base: url.pathname.replace(/\/$/, ""),
        label: configured.label === "this server" ? url.host : configured.label,
      };
    }
    const firstTime = this.offlineSigning()
      ? "Publishing needs a connection the first time this key publishes in this browser. Clear “Sign from history saved in this browser only” and publish with a connection. Nothing was signed."
      : "Publishing needs a connection the first time this key publishes in this browser. Nothing was signed.";
    // Signing from the history saved in this browser needs an own event for
    // the key there and a parent list that is not empty. Otherwise the
    // record would be a new first event for a key that may already have
    // history on a server. Both offline paths use this rule.
    const checked = items.some((item) => item.checkHistory);
    const localParents = async () => {
      if (!(await this.hasLocalHistory(identity))) throw new Error(firstTime);
      const history = await loadOwnHistory(session.store, identity, {
        offline: true,
        registers: checked,
      });
      if (!history.frontier.length) throw new Error(firstTime);
      return history;
    };
    let history: OwnHistory;
    if (this.offlineSigning()) history = await localParents();
    else
      try {
        history = await loadOwnHistory(session.store, identity, {
          registers: checked,
        });
      } catch (error) {
        // A lost connection must not block signing. Sign from the history
        // saved in this browser. Delivery keeps the group for retry.
        const unreachable =
          error instanceof TransportError ||
          (error instanceof RequestError &&
            [502, 503, 504].includes(error.status));
        if (!unreachable) throw error;
        history = await localParents();
      }
    const learnedRestriction = await session.signingDisabled(identity);
    if (learnedRestriction) throw new Error(learnedRestriction);
    const requireKey = () => {
      if (
        session.workingKey !== signingKey ||
        session.backup?.identity !== identity
      )
        throw new Error("Unlock this identity again before signing.");
    };
    requireKey();
    try {
      for (const item of items) await item.checkHistory?.(history);
    } catch (error) {
      this.own?.invalidate();
      throw error;
    }
    // A check can read from the server, and the key can change meanwhile.
    requireKey();
    // The page confirms the preview it still shows. This is not a history read.
    for (const item of items) item.confirm?.();
    let previous = history.frontier;
    const group = crypto.randomUUID();
    const signed: OutboxItem[] = [];
    const ids: string[] = [];
    const judged = new Set<string>();
    const restated = new Set<string>();
    for (const [order, item] of items.entries()) {
      const nonce = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (n) => n.toString(16).padStart(2, "0"),
      ).join("");
      const action = {
        ...item.action,
        ...(item.dependsOn ? item.dependsOn(ids) : {}),
      };
      const prepared = prepareSigning(
        identity,
        previous,
        nonce,
        action,
        item.body,
      );
      const signature = new Uint8Array(
        await crypto.subtle.sign(
          "Ed25519",
          signingKey,
          prepared.signing_bytes as BufferSource,
        ),
      );
      if (session.workingKey !== signingKey)
        throw new Error(
          "The key was locked before the signed group was saved. Sign again.",
        );
      const transport = finishSigning(prepared, signature) as Transport;
      const bytes = canonicalize(utf8(JSON.stringify(transport)));
      const label = { ...describeTransport(transport), ...(item.label ?? {}) };
      signed.push({
        id: transport.envelope.id,
        identity,
        transport: bytes,
        group,
        order,
        label,
        recipients,
        peers: Object.fromEntries(peerIds.map((peer) => [peer, freshPeer()])),
        stopped: false,
        signedAt: Date.now(),
      });
      ids.push(transport.envelope.id);
      if (action.kind === "judgment.set")
        judged.add(String((action as Record<string, unknown>).target));
      if (action.kind === "status.set")
        restated.add(String((action as Record<string, unknown>).target));
      previous = [transport.envelope.id];
    }
    const signedLabels = labelIndex(signed);
    for (const item of signed) item.label = resolvedLabel(item, signedLabels);
    // The turns of the group exist before a reader can see its records.
    const action = this.delivery.holdAutomatic(ids);
    try {
      await session.store.queueGroup(
        signed,
        publication,
        checked ? history.storedHeads : undefined,
      );
    } catch (error) {
      action.release();
      if (checked) this.own?.invalidate();
      throw error;
    }
    // The commit is the boundary. A failure after it never reports an unsaved group.
    // From here on every page shows the new records, also while delivery is open.
    action.saved(signed);
    this.own?.invalidate({ judged, restated });
    session.touch();
    return { group, items: signed, ids, action };
  }
  /**
   * Signs, persists, then dispatches the group in order. Reports on every
   * record after the last one had its turn. The group is saved then, so no
   * later error rejects. The records stay in the outbox, where the retry loop
   * continues, and the caller does not offer to sign the same change again.
   */
  async publish(
    items: GroupItem[],
    peerIds: string[] = this.session.preferences.peers.map((peer) => peer.id),
  ): Promise<ActionResult> {
    const { ids, action } = await this.sign(items, peerIds);
    try {
      return await this.delivery.deliverGroup(ids, action);
    } finally {
      action.release();
      for (const item of items)
        if (typeof item.action.word === "string") forgetWord(item.action.word);
    }
  }
}
