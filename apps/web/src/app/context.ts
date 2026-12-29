/** Shared application services handed to every page. */
import { notifyListener } from "../lib/notify.ts";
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
  /** The known subject keys of each scope, by scope key. */
  subjects: ReadonlyMap<string, ReadonlySet<string>>;
  /** The person of each subject key that the home server or this browser knows. */
  actors: ReadonlyMap<string, string>;
  history: OwnHistory;
  /** True when a complete online read confirms the rows. */
  complete: boolean;
}
type Missed = (error: unknown) => void;
interface TrustOptions {
  missed?: Missed;
  /** Ask the home server for the person of each key that has no saved answer. */
  ask?: boolean;
  /** Keys with their person, from an answer that the caller already holds. */
  hints?: readonly (readonly [key: string, person: string])[];
}
/** What a listener learns when the own history changed. */
export interface OwnChange {
  /** The targets of the judgments that this tab just saved. */
  judged?: ReadonlySet<string>;
  /** The targets of the status choices that this tab just saved. */
  restated?: ReadonlySet<string>;
}
interface OwnRead {
  failure?: unknown;
  history: Promise<OwnHistory | null>;
  registers?: Promise<OwnRegisters | null>;
  /** The server did not confirm the whole history, so the next page reads again. */
  onePage: boolean;
}
/**
 * The reader's own choices. Each one comes from a cached read of the
 * authenticated own history. The history saved in this browser is the only
 * memory of choices.
 */
export class OwnState {
  private cache: OwnRead | null = null;
  private listeners = new Set<(change: OwnChange) => void>();
  constructor(
    private store: LocalStore,
    private session: Session,
    private offline: () => boolean,
  ) {
    let identity = session.identity;
    session.subscribe(() => {
      if (session.identity === identity) return;
      identity = session.identity;
      this.invalidate();
    });
  }
  subscribe(listener: (change: OwnChange) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Returns the authenticated history, or null when it cannot be read. */
  history(missed?: Missed): Promise<OwnHistory | null> {
    return this.current((read) => read.history, missed);
  }
  /** Returns the judgments, or null when no history can be read. */
  registers(missed?: Missed): Promise<OwnRegisters | null> {
    return this.current((read) => {
      return (read.registers ??= read.history.then(
        (history) => history && deriveRegisters(history),
      ));
    }, missed);
  }
  /**
   * Returns the public trust choices, or null when no history can be read.
   * Only the option `ask` lets it ask the home server for the person of a key.
   */
  trust(options: TrustOptions = {}): Promise<TrustView | null> {
    return this.current(async (read) => {
      const history = await read.history;
      if (!history) return null;
      const subjects = trustSubjects(history);
      const actors = await this.trustActors(history, subjects, options);
      return {
        rows: trustRows(history, actors),
        subjects,
        actors,
        history,
        complete: history.complete && history.snapshot !== null,
      };
    }, options.missed);
  }
  /** A result belongs to the identity that asked for it. */
  private async current<T>(
    result: (read: OwnRead) => Promise<T | null>,
    missed?: Missed,
  ): Promise<T | null> {
    const identity = this.session.identity;
    if (!identity || !this.session.storageAvailable) return null;
    const read = (this.cache ??= this.read(identity));
    const value = await result(read);
    if (read.failure && identity === this.session.identity) missed?.(read.failure);
    return identity === this.session.identity ? value : null;
  }
  private read(identity: string): OwnRead {
    const load = (offline: boolean) =>
      loadOwnHistory(this.store, identity, { offline, registers: true });
    const offline = this.offline();
    const read: OwnRead = {
      history: load(offline).then(
        (history) => {
          read.onePage = !offline && !history.complete;
          read.failure = history.continuityFailure;
          return history;
        },
        (failure) => {
          read.failure = failure;
          read.onePage = true;
          return offline ? null : load(true).catch(() => null);
        },
      ),
      onePage: false,
    };
    return read;
  }
  /**
   * Finds the person of each subject. The first key of a person never changes,
   * so one answer for each key is enough. Missing data makes no history incomplete.
   */
  private async trustActors(
    history: OwnHistory,
    scopes: ReadonlyMap<string, ReadonlySet<string>>,
    { ask = false, hints = [], missed }: TrustOptions,
  ): Promise<ReadonlyMap<string, string>> {
    const key = `own-trust-actors:${history.identity}`;
    const saved = new Map(
      await this.store
        .get<[string, string][]>("meta", key)
        .catch(() => undefined),
    );
    const actors = new Map([...saved, ...hints]);
    const subjects = [
      ...new Set([...scopes.values()].flatMap((keys) => [...keys])),
    ];
    const missing =
      ask && history.snapshot
        ? subjects.filter((subject) => !actors.has(subject))
        : [];
    if (missing.length)
      try {
        const { snapshot, view } = await getManifest();
        for (let i = 0; i < missing.length; i += 4) {
          const answers = await Promise.allSettled(
            missing
              .slice(i, i + 4)
              .map((subject) => getIdentity(subject, { snapshot, view })),
          );
          for (const answer of answers)
            if (answer.status === "fulfilled")
              actors.set(answer.value.identity, answer.value.actor);
            else missed?.(answer.reason);
          if (answers.some((answer) => answer.status === "rejected")) break;
        }
      } catch (error) {
        missed?.(error);
      }
    const learned = subjects.filter(
      (subject) =>
        actors.has(subject) && actors.get(subject) !== saved.get(subject),
    );
    for (const subject of learned) saved.set(subject, actors.get(subject)!);
    if (learned.length)
      await this.store.put("meta", key, [...saved]).catch(() => {});
    return actors;
  }
  /** Drops a read that serves one page. The next page asks the server again. */
  navigated() {
    if (this.cache?.onePage) this.cache = null;
  }
  /** Reads the history again, for a change of the saved records. */
  invalidate(change: OwnChange = {}) {
    this.cache = null;
    for (const listener of [...this.listeners])
      notifyListener(listener, change);
  }
}
export interface App {
  store: LocalStore;
  ranker: import("../data/ranker.ts").Ranker;
  session: Session;
  delivery: DeliveryEngine;
  signer: Signer;
  shell: Shell;
  own: OwnState;
  offlineSigning: { value: boolean };
  announce(message: string): void;
}
