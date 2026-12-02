/** Shared application services handed to every page. */
import type { LocalStore, OutboxItem } from "../data/store.ts";
import type { DeliveryEngine } from "../data/delivery.ts";
import type { Session } from "./session.ts";
import type { Signer } from "./actions.ts";
import type { Shell } from "./shell.ts";
import {
  deriveRegisters,
  loadOwnHistory,
  type OwnRegisters,
  type OwnHistory,
} from "../data/history.ts";
import type { Transport } from "../model/types.ts";
import { describe } from "../lib/dom.ts";

/** Cached own registers. Known state comes from authenticated own history only. */
export class OwnState {
  private cache: Promise<OwnRegisters | null> | null = null;
  private listeners = new Set<() => void>();
  private generation = 0;
  private known: OwnRegisters | null = null;
  constructor(
    private store: LocalStore,
    private session: Session,
    private offline: () => boolean,
  ) {
    let identity = session.identity;
    session.subscribe(() => {
      if (session.identity === identity) return;
      identity = session.identity;
      this.known = null;
      this.invalidate();
    });
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Returns the registers, or null when they cannot be established. */
  registers(): Promise<OwnRegisters | null> {
    const identity = this.session.identity;
    if (!identity || !this.session.storageAvailable)
      return Promise.resolve(null);
    if (!this.cache) {
      const offline = this.offline();
      const read = loadOwnHistory(this.store, identity, {
        offline,
        registers: true,
      })
        .then((history) => {
          if (this.cache === read && history.complete) {
            this.known = this.fromHistory(history);
            this.generation++;
          }
          return identity === this.session.identity ? this.known : null;
        })
        .catch((error) => {
          if (this.cache === read) this.lastError = describe(error);
          return identity === this.session.identity ? this.known : null;
        });
      this.cache = read;
    }
    return this.cache;
  }
  /** Identifies the state in use before a signing read starts. */
  revision() {
    return this.generation;
  }
  /** Installs the same authenticated history the signer used, plus saved records. */
  remember(
    history: OwnHistory,
    items: readonly OutboxItem[],
    revision: number,
  ) {
    if (
      history.identity !== this.session.identity ||
      !history.complete ||
      (!items.length && revision !== this.generation)
    )
      return;
    const events = new Map(history.events);
    for (const item of items)
      events.set(item.id, (JSON.parse(item.transport) as Transport).envelope);
    const next = this.fromHistory({ ...history, events });
    this.known = next;
    this.generation++;
    this.cache = Promise.resolve(next);
    this.lastError = null;
    this.notify();
  }
  private fromHistory(history: OwnHistory): OwnRegisters {
    const next = deriveRegisters({
      ...history,
      complete: history.snapshot !== null,
    });
    if (!history.snapshot && this.known) {
      for (const [id, state] of this.known.judgments)
        if (!next.judgments.has(id)) next.judgments.set(id, state);
      for (const [id, state] of this.known.trust)
        if (!next.trust.has(id)) next.trust.set(id, state);
    }
    return next;
  }
  private notify() {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {}
    }
  }
  lastError: string | null = null;
  invalidate() {
    this.generation++;
    this.cache = null;
    this.lastError = null;
    this.notify();
  }
}
export interface App {
  store: LocalStore;
  personal: import("../data/personal.ts").PersonalCalculator;
  session: Session;
  delivery: DeliveryEngine;
  signer: Signer;
  shell: Shell;
  own: OwnState;
  offlineSigning: { value: boolean };
  announce(message: string): void;
}
