/** Shared application services handed to every page. */
import type { LocalStore } from "../data/store.ts";
import type { DeliveryEngine } from "../data/delivery.ts";
import type { Session } from "./session.ts";
import type { Signer } from "./actions.ts";
import type { Shell } from "./shell.ts";
import {
  deriveRegisters,
  loadOwnHistory,
  trustRows,
  trustSubjects,
  type OwnHistory,
  type OwnRegisters,
  type TrustRow,
} from "../data/history.ts";
import { getIdentity, getManifest } from "../data/api.ts";

/** The reader's public trust choices, one row for each person and scope. */
export interface TrustView {
  rows: TrustRow[];
  /** The person of each subject key that the home server or this browser knows. */
  actors: ReadonlyMap<string, string>;
  history: OwnHistory;
  /** True when a complete online read confirms the rows. */
  complete: boolean;
}
interface OwnRead {
  history: Promise<OwnHistory | null>;
  registers?: Promise<OwnRegisters | null>;
  trust?: Promise<TrustView | null>;
  /** The home server did not answer, so this read serves one page only. */
  fallback: boolean;
}
/**
 * The reader's own choices. Each one comes from a cached read of the
 * authenticated own history. The history saved in this browser is the only
 * memory of choices.
 */
export class OwnState {
  private cache: OwnRead | null = null;
  private listeners = new Set<() => void>();
  /** Answers of the home server for one snapshot and view. */
  private actors = { at: "", known: new Map<string, string>() };
  constructor(
    private store: LocalStore,
    private session: Session,
    private offline: () => boolean,
  ) {
    let identity = session.identity;
    session.subscribe(() => {
      if (session.identity === identity) return;
      identity = session.identity;
      this.actors = { at: "", known: new Map() };
      this.invalidate();
    });
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Returns the judgments, or null when no history can be read. */
  registers(): Promise<OwnRegisters | null> {
    return this.current((read) => {
      return (read.registers ??= read.history.then(
        (history) => history && deriveRegisters(history),
      ));
    });
  }
  /** Returns the public trust choices, or null when no history can be read. */
  trust(): Promise<TrustView | null> {
    return this.current((read) => {
      return (read.trust ??= read.history.then(
        (history) => history && this.trustView(history, read),
      ));
    });
  }
  /** A result belongs to the identity that asked for it. */
  private async current<T>(
    result: (read: OwnRead) => Promise<T | null>,
  ): Promise<T | null> {
    const identity = this.session.identity;
    if (!identity || !this.session.storageAvailable) return null;
    const value = await result((this.cache ??= this.read(identity)));
    return identity === this.session.identity ? value : null;
  }
  private read(identity: string): OwnRead {
    const load = (offline: boolean) =>
      loadOwnHistory(this.store, identity, { offline, registers: true });
    const offline = this.offline();
    const read: OwnRead = {
      history: load(offline).catch(() => {
        read.fallback = true;
        return offline ? null : load(true).catch(() => null);
      }),
      fallback: false,
    };
    return read;
  }
  private async trustView(
    history: OwnHistory,
    read: OwnRead,
  ): Promise<TrustView> {
    const actors = await this.trustActors(history, read);
    return {
      rows: trustRows(history, actors),
      actors,
      history,
      complete: history.complete && history.snapshot !== null,
    };
  }
  /** Finds the person of each subject. Missing data makes no history incomplete. */
  private async trustActors(
    history: OwnHistory,
    read: OwnRead,
  ): Promise<ReadonlyMap<string, string>> {
    const subjects = [...trustSubjects(history)];
    if (!subjects.length) return new Map();
    const key = `own-trust-actors:${history.identity}`;
    const saved = new Map(
      await this.store
        .get<[string, string][]>("meta", key)
        .catch(() => undefined),
    );
    if (!history.snapshot) return saved;
    try {
      const { snapshot, view } = await getManifest();
      const at = `${snapshot}|${view}`;
      if (this.actors.at !== at) this.actors = { at, known: new Map() };
      const { known } = this.actors;
      const missing = subjects.filter((subject) => !known.has(subject));
      for (let i = 0; i < missing.length; i += 4)
        await Promise.all(
          missing.slice(i, i + 4).map(async (subject) => {
            const { actor } = await getIdentity(subject, { snapshot, view });
            known.set(subject, actor);
          }),
        );
      const changed = subjects.filter(
        (subject) => saved.get(subject) !== known.get(subject),
      );
      for (const subject of changed) saved.set(subject, known.get(subject)!);
      if (changed.length)
        await this.store.put("meta", key, [...saved]).catch(() => {});
    } catch {
      // The next page that needs the trust view asks again.
      read.trust = undefined;
    }
    return saved;
  }
  /** Drops a read that the home server did not answer. The next page asks again. */
  navigated() {
    if (this.cache?.fallback) this.cache = null;
  }
  /** Repaints from the current read, for a change of the delivery state. */
  notify() {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {}
    }
  }
  /** Reads the history again, for a change of the saved records. */
  invalidate() {
    this.cache = null;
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
