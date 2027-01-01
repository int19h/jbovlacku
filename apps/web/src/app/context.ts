/** Shared application services handed to every page. */
import { notifyListener } from "../lib/notify.ts";
import { type LocalStore, type OwnLoad, ownLoadKey } from "../data/store.ts";
import type { DeliveryEngine } from "../data/delivery.ts";
import type { Session } from "./session.ts";
import type { Signer } from "./actions.ts";
import type { Shell } from "./shell.ts";
import {
  deriveRegisters,
  loadOwnHistory,
  unreachable,
  trustRows,
  trustSubjects,
  OwnHistoryInterrupted,
  type HistoryOptions,
  type OwnHistory,
  type OwnRegisters,
  type TrustRow,
} from "../data/history.ts";
import { getIdentity, getManifest } from "../data/api.ts";
import { describe } from "../lib/dom.ts";

export type OwnProgress = { saved?: number; cause?: string; earlier?: boolean };
const historyBlocked = (status: OwnProgress | null) => !status?.earlier && status?.saved !== undefined;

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
interface TrustOptions {
  /** Ask the home server for the person of each key that has no saved answer. */
  ask?: boolean;
  /** Keys with their person, from an answer that the caller already holds. */
  hints?: readonly (readonly [key: string, person: string])[];
}
/** What a listener learns when the own history changed. */
export interface OwnChange {
  privateOnly?: boolean;
  /** The targets of the judgments that this tab just saved. */
  judged?: ReadonlySet<string>;
  /** The targets of the status choices that this tab just saved. */
  restated?: ReadonlySet<string>;
}
interface OwnRead {
  revision?: string | null;
  controller: AbortController;
  finished: Promise<OwnHistory | null>;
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
  private ancestor: { transfer: string; controller: AbortController; result: Promise<OwnHistory> } | null = null;
  private listeners = new Set<(change: OwnChange) => void>();
  constructor(
    private store: LocalStore,
    private session: Session,
    private offline: () => boolean,
    private progress?: (status: OwnProgress | null, previous: OwnProgress | null) => void,
  ) {
    store.onOwnBranchSaved = (identity) => {
      if (identity === session.identity) this.invalidate();
    };
    let identity = session.identity;
    session.subscribe(() => {
      if (session.identity === identity) return;
      identity = session.identity;
      this.reset();
    });
  }
  subscribe(listener: (change: OwnChange) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Returns the authenticated history, or null when it cannot be read. */
  history(earlier: boolean): Promise<OwnHistory | null> {
    return this.current((read) => earlier ? read.finished : read.history);
  }
  /** Returns the judgments, or null when no history can be read. */
  registers(): Promise<OwnRegisters | null> {
    return this.current((read) => read.registers ??= read.history.then(
      (history) => history && deriveRegisters(history),
    ));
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
    });
  }
  /** A result belongs to the identity that asked for it. */
  private async current<T>(
    result: (read: OwnRead) => Promise<T | null>,
  ): Promise<T | null> {
    const identity = this.session.identity;
    if (!identity || !this.session.storageAvailable || (!this.cache && historyBlocked(this.loadStatus))) return null;
    const read = this.cache ??= this.read(identity);
    const history = read.history;
    const value = await result(read);
    if (identity !== this.session.identity) return null;
    return read === this.cache && history === read.history ? value : this.current(result);
  }
  private read(identity: string, offline = this.offline()): OwnRead {
    let resolve!: (history: OwnHistory | null) => void;
    const first = new Promise<OwnHistory | null>((done) => { resolve = done; });
    const controller = new AbortController();
    const read: OwnRead = { controller, history: first, finished: first, onePage: false };
    let published = false;
    const publish = (history: OwnHistory | null) => {
      if (!published) {
        published = true;
        return resolve(history);
      }
      read.history = Promise.resolve(history);
      read.registers = undefined;
      if (this.cache === read)
        this.invalidate({}, read);
    };
    const load = (offline: boolean) =>
      this.load(identity, {
        offline, registers: true, signal: controller.signal, prefix: publish,
        revision: (value) => { read.revision = value; },
      }, read);
    read.finished = Promise.resolve().then(() => load(offline)).then(
      (history) => {
        read.onePage ||= !offline && !history.complete;
        return history;
      },
      (error) => {
        read.onePage = true;
        return offline || controller.signal.aborted || error instanceof OwnHistoryInterrupted ? null : load(true).catch(() => null);
      },
    ).then((history) => {
      publish(history);
      return history;
    });
    return read;
  }
  private reads = new Map<AbortController, OwnProgress>();
  loadStatus: OwnProgress | null = null;
  private stopAncestor() {
    this.ancestor?.controller.abort();
    this.ancestor = null;
  }
  private follow(identity: string, transfer: string) {
    if (this.ancestor?.transfer === transfer) return this.ancestor.result;
    this.stopAncestor();
    const controller = new AbortController();
    const progress = (saved: number) => {
      if (this.ancestor?.result !== result) return;
      this.showProgress({ saved, earlier: true }, this.cache ?? undefined);
    };
    const result = loadOwnHistory(this.store, identity, { transfer, signal: controller.signal, progress });
    void result.catch(() => {
      if (this.ancestor?.result === result) this.ancestor = null;
    });
    this.ancestor = { transfer, controller, result };
    progress(0);
    return result;
  }
  private showProgress(status: OwnProgress | null, owner?: OwnRead) {
    const previous = this.loadStatus;
    this.loadStatus = status;
    this.progress?.(status, previous);
    if (historyBlocked(previous) !== historyBlocked(status)) this.invalidate({}, owner);
    else if (status?.earlier && !previous?.earlier && this.cache) this.invalidate({}, this.cache);
  }
  async load(identity: string, options: HistoryOptions, owner?: OwnRead) {
    if (identity !== this.session.identity) return loadOwnHistory(this.store, identity, options);
    const controller = owner?.controller ?? new AbortController();
    const signal = options.signal && !owner ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const visible = () => (!owner || this.cache === owner) &&
      (options.offline ? identity === this.session.identity : this.reads.has(controller));
    const progress = (saved?: number) => {
      const status = { saved };
      this.reads.set(controller, status);
      if (!this.ancestor) this.showProgress(status, owner);
    };
    if (!options.offline) progress();
    let end: OwnProgress | null = null;
    try {
      const history = await loadOwnHistory(this.store, identity, {
        ...options, signal,
        follow: options.registers && !options.offline ? (key, transfer) => this.follow(key, transfer) : undefined,
        progress: (saved) => { if (visible()) progress(saved); },
      });
      if (!owner && visible() && (history.earlier || history.pending)) this.invalidate();
      if (history.earlier)
        end = { cause: history.earlier, saved: this.loadStatus?.earlier ? this.loadStatus.saved : undefined, earlier: true };
      else if (history.pending && this.offline())
        end = { saved: history.events.size, cause: "Connect to finish loading your history." };
      else if (options.offline && !history.currentComplete) end = this.loadStatus;
      return history;
    } catch (error) {
      if (!owner && visible() && !unreachable(error)) this.invalidate();
      end = { saved: this.reads.get(controller)?.saved,
        cause: signal.aborted ? "You left before the read finished."
          : (error as Error)?.name === "QuotaExceededError" ? "This browser is out of storage space." : describe(error) };
      throw error;
    } finally {
      const current = visible();
      this.reads.delete(controller);
      if (current && !this.reads.size) this.stopAncestor();
      if (current && !this.ancestor)
        this.showProgress(this.reads.values().next().value ?? end, owner);
    }
  }
  reset() {
    for (const controller of this.reads.keys()) controller.abort();
    this.reads.clear();
    this.stopAncestor();
    this.showProgress(null);
    this.invalidate();
  }
  retry(savedOnly = false) {
    const identity = this.session.identity;
    if (!identity) return;
    this.cache?.controller.abort();
    this.stopAncestor();
    this.cache = this.read(identity, savedOnly || this.offline());
    if (savedOnly) this.cache.onePage = true;
    for (const listener of this.listeners) notifyListener(listener, {});
  }
  /**
   * Finds the person of each subject. The first key of a person never changes,
   * so one answer for each key is enough. Missing data makes no history incomplete.
   */
  private async trustActors(
    history: OwnHistory,
    scopes: ReadonlyMap<string, ReadonlySet<string>>,
    { ask = false, hints = [] }: TrustOptions,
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
          if (answers.some((answer) => answer.status === "rejected")) break;
        }
      } catch {
        // The next view that asks tries these keys again.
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
  async checkSaved(privateChanged: boolean) {
    const identity = this.session.identity;
    const read = this.cache;
    if (identity && read) {
      const state = await this.store.get<OwnLoad>("keys", ownLoadKey(identity));
      if (read === this.cache && read.revision !== undefined && read.revision !== (state?.revision ?? null)) {
        // Show saved choices without waiting for the server. The next page checks again.
        this.retry(!!state?.complete && !state.pending);
        return;
      }
    }
    if (privateChanged) this.invalidate({ privateOnly: true }, this.cache ?? undefined);
  }
  /** Drops a read that serves one page. The next page asks the server again. */
  navigated() {
    if (this.cache?.onePage) this.cache = null;
  }
  /** Reads the history again, for a change of the saved records. */
  invalidate(change: OwnChange = {}, keep?: OwnRead) {
    if (this.cache !== keep) {
      const identity = this.cache && this.reads.delete(this.cache.controller) ? this.session.identity : null;
      this.cache?.controller.abort();
      this.cache = identity ? this.read(identity) : null;
    }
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
  announce: Shell["announce"];
}
