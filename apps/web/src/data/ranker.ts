/**
 * Local ranking from public server inputs and private choices in this browser.
 * Bases and results stay in memory only. Private choices never leave the device.
 */
import { describe } from "../lib/format.ts";
import {
  hashId,
  type Calculation,
  type ScoreRecord,
} from "../model/types.ts";
import { getRankingBaseBytes, RequestError } from "./api.ts";
import {
  effectiveOverlay,
  overlayDigest,
  type EffectiveOverlay,
} from "./overlay.ts";
import type { Overlay } from "./store.ts";
import type {
  RankWorkerRequest,
  RankWorkerResponse,
} from "../workers/rank.ts";

const MAX_BASES = 2;
const MAX_RESULTS = 64;
const RANKING_LIMIT_MS = 60_000;
const REVIEWER_LIMIT = 64;

export interface RankingBaseData {
  view: string;
  policy: {
    roots: { identity: string; [key: string]: unknown }[];
    [key: string]: unknown;
  } | null;
  key_actor: Record<string, string>;
  [key: string]: unknown;
}

export interface RankingBaseResponse {
  id: string;
  snapshot: string;
  view: string;
  base: RankingBaseData;
}

export interface WordWithInputs {
  snapshot: string;
  view: string;
  ranking_inputs?: unknown;
}

export interface PersonalRanking {
  snapshot: string;
  view: string;
  overlay: string;
  calculation: Calculation | null;
  scores: ScoreRecord[];
  layers: string[][];
  unavailable_scores: string[];
}

export interface LoadedContinuity {
  snapshot: string;
  view: string;
  actors: Readonly<Record<string, string>>;
}

export interface RankerStore {
  overlay(): Promise<Overlay>;
}

export interface RankerSession {
  readonly identity: string | null | undefined;
}

export type BaseReader = (options: {
  snapshot: string;
  view: string;
  signal: AbortSignal;
}) => Promise<unknown>;

export interface RankWorkerPort {
  onmessage: ((event: MessageEvent<RankWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror?: ((event: MessageEvent) => void) | null;
  postMessage(message: RankWorkerRequest): void;
  terminate(): void;
}

export type RankerFailureCode =
  | "F1"
  | "F2"
  | "F3"
  | "F4"
  | "F5"
  | "F6"
  | "F7"
  | "F8";

export class RankerError extends Error {
  constructor(
    readonly code: RankerFailureCode,
    message: string,
    readonly retry?: () => void,
  ) {
    super(message);
  }
}

/** Raised when a 200 `/ranking-base` body does not have a readable base shape. */
export class RankingBaseShapeError extends Error {
  constructor() {
    super("This server sent a ranking base that does not match this word.");
  }
}

/** Builds a base reader that parses UTF-8 JSON bytes and turns non-JSON 200 bodies into `RankingBaseShapeError`. */
export function createBaseReader(
  readBytes: (options: {
    snapshot: string;
    view: string;
    signal: AbortSignal;
  }) => Promise<Uint8Array> = getRankingBaseBytes,
): BaseReader {
  return async ({ snapshot, view, signal }) => {
    const bytes = await readBytes({ snapshot, view, signal });
    try {
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      throw new RankingBaseShapeError();
    }
  };
}

export const readRankingBase: BaseReader = createBaseReader();

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function abortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ?? new DOMException("The ranking was aborted.", "AbortError")
  );
}

function raceSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal!));
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function readInputsHeader(
  raw: unknown,
): { baseId: string; logicalInventory: string; inputs: Record<string, unknown> } {
  if (raw === null || raw === undefined)
    throw new RankerError(
      "F1",
      "This server sent no ranking inputs for this word.",
    );
  if (
    !isObject(raw) ||
    !hashId(raw.base) ||
    typeof raw.logical_inventory !== "string"
  )
    throw new RankerError(
      "F2",
      "This browser cannot read the ranking inputs that this server sent.",
    );
  return {
    baseId: raw.base,
    logicalInventory: raw.logical_inventory,
    inputs: raw,
  };
}

export function readRankingBaseAnswer(
  answer: unknown,
  expected: { id: string; snapshot: string; view: string },
): RankingBaseData | null {
  if (
    !isObject(answer) ||
    answer.id !== expected.id ||
    answer.snapshot !== expected.snapshot ||
    answer.view !== expected.view ||
    !isObject(answer.base) ||
    answer.base.view !== expected.view ||
    !isObject(answer.base.key_actor) ||
    !Object.values(answer.base.key_actor).every(
      (actor) => typeof actor === "string",
    )
  )
    return null;
  const policy = answer.base.policy;
  if (
    policy !== null &&
    (!isObject(policy) ||
      !Array.isArray(policy.roots) ||
      !policy.roots.every(
        (root) => isObject(root) && typeof root.identity === "string",
      ))
  )
    return null;
  return answer.base as RankingBaseData;
}

function classifyBaseFailure(error: unknown): RankerError {
  if (error instanceof RankerError) return error;
  if (error instanceof RankingBaseShapeError)
    return new RankerError(
      "F5",
      "This server sent a ranking base that does not match this word.",
    );
  const status =
    error instanceof RequestError
      ? error.status
      : isObject(error) && typeof error.status === "number"
        ? error.status
        : null;
  if (status === 503 || status === 410)
    return new RankerError(
      "F3",
      "This server did not send the ranking base for this snapshot.",
    );
  return new RankerError(
    "F4",
    `The ranking base did not load. ${describe(error)}`,
  );
}

interface Waiter<T> {
  readonly signal?: AbortSignal;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function hasLiveWaiter<T>(waiters: ReadonlySet<Waiter<T>>): boolean {
  for (const waiter of waiters) if (!waiter.signal?.aborted) return true;
  return false;
}

interface InFlightBase {
  controller: AbortController;
  waiters: Set<Waiter<RankingBaseData>>;
}

interface RankingJob {
  key: string;
  wordId: string;
  snapshot: string;
  view: string;
  baseId: string;
  base: RankingBaseData;
  inputs: Record<string, unknown>;
  logicalInventory: string;
  overlay: EffectiveOverlay;
  digest: string;
  waiters: Set<Waiter<PersonalRanking>>;
  state: "queued" | "running" | "done";
  requestId: number;
}

function defaultWorker(): RankWorkerPort {
  return new Worker(new URL("../workers/rank.ts", import.meta.url), {
    type: "module",
  });
}

export class Ranker {
  private readonly bases = new Map<string, RankingBaseData>();
  private readonly inFlightBases = new Map<string, InFlightBase>();
  private readonly results = new Map<string, PersonalRanking | RankerError>();
  private readonly inFlightRankings = new Map<string, RankingJob>();
  private readonly queue: RankingJob[] = [];
  private running: RankingJob | null = null;
  private worker: RankWorkerPort | null = null;
  private workerBases: string[] = [];
  private sequence = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private deadline = 0;
  private lastContinuity: {
    snapshot: string;
    view: string;
    actors: Record<string, string>;
  } | null = null;

  constructor(
    private readonly store: RankerStore,
    private readonly session: RankerSession,
    private readonly readBase: BaseReader = readRankingBase,
    private readonly startWorker: () => RankWorkerPort = defaultWorker,
  ) {}

  get continuity(): LoadedContinuity | null {
    if (!this.lastContinuity) return null;
    return {
      snapshot: this.lastContinuity.snapshot,
      view: this.lastContinuity.view,
      actors: { ...this.lastContinuity.actors },
    };
  }

  async rank(
    wordId: string,
    word: WordWithInputs,
    signal?: AbortSignal,
  ): Promise<PersonalRanking> {
    if (signal?.aborted) throw abortReason(signal);
    const { baseId, logicalInventory, inputs } = readInputsHeader(
      word.ranking_inputs,
    );
    const base = await this.ensureBase(baseId, word.snapshot, word.view, signal);
    const { identity, overlay, digest } = await this.binding(base, word.view, signal);
    // Snapshot, view, and word ID fix the inputs until a request parameter
    // gives distinct conversion groups for one word, which must then join this key.
    const resultKey = JSON.stringify([
      word.snapshot,
      word.view,
      wordId,
      baseId,
      logicalInventory,
      identity,
      digest,
    ]);
    const cached = this.results.get(resultKey);
    if (cached) {
      this.results.delete(resultKey);
      this.results.set(resultKey, cached);
      if (cached instanceof RankerError) throw cached;
      this.rememberContinuity(word.snapshot, word.view, base);
      return cached;
    }
    const answer = await this.enqueueRanking(
      {
        key: resultKey,
        wordId,
        snapshot: word.snapshot,
        view: word.view,
        // A public base can survive a change of snapshot or reader.
        baseId: JSON.stringify([
          baseId,
          word.snapshot,
          logicalInventory,
          word.view,
          identity,
        ]),
        base,
        inputs,
        logicalInventory,
        overlay,
        digest,
      },
      signal,
    ).catch((error) => {
      if (error instanceof RankerError) return error;
      throw error;
    });
    // Navigation aborts this pin. A different tab can edit choices without
    // aborting it, and the reader can change keys while the worker runs.
    const latest = await this.binding(base, word.view, signal);
    if (identity !== latest.identity || digest !== latest.digest)
      return this.rank(wordId, word, signal);
    if (answer instanceof RankerError) throw answer;
    this.rememberResult(resultKey, answer);
    this.rememberContinuity(word.snapshot, word.view, base);
    return answer;
  }

  private async binding(base: RankingBaseData, view: string, signal?: AbortSignal) {
    let savedOverlay: Overlay;
    try {
      savedOverlay = await raceSignal(this.store.overlay(), signal);
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      throw new RankerError(
        "F8",
        `This browser did not read your private choices: ${describe(error)}`,
      );
    }
    if (signal?.aborted) throw abortReason(signal);
    const identity = this.session.identity ?? null;
    const roots = base.policy ? base.policy.roots.map((r) => r.identity) : [];
    const overlay = effectiveOverlay(
      savedOverlay,
      view,
      { identity, actors: base.key_actor },
      roots,
    );
    const digest = overlayDigest(overlay);
    return { identity, overlay, digest };
  }

  private rememberBase(id: string, base: RankingBaseData) {
    this.bases.delete(id);
    this.bases.set(id, base);
    while (this.bases.size > MAX_BASES) {
      const oldest = this.bases.keys().next().value!;
      this.bases.delete(oldest);
    }
  }

  private rememberResult(key: string, result: PersonalRanking | RankerError) {
    this.results.delete(key);
    this.results.set(key, result);
    while (this.results.size > MAX_RESULTS) {
      const oldest = this.results.keys().next().value!;
      this.results.delete(oldest);
    }
  }

  private rememberContinuity(
    snapshot: string,
    view: string,
    base: RankingBaseData,
  ) {
    this.lastContinuity = {
      snapshot,
      view,
      actors: { ...base.key_actor },
    };
  }

  private async ensureBase(
    baseId: string,
    snapshot: string,
    view: string,
    signal?: AbortSignal,
  ): Promise<RankingBaseData> {
    const cached = this.bases.get(baseId);
    if (cached) {
      if (cached.view !== view)
        throw new RankerError(
          "F5",
          "This server sent a ranking base that does not match this word.",
        );
      this.rememberBase(baseId, cached);
      return cached;
    }
    const flightKey = JSON.stringify([baseId, snapshot, view]);
    let flight = this.inFlightBases.get(flightKey);
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      const created: InFlightBase = {
        controller,
        waiters: new Set(),
      };
      flight = created;
      this.inFlightBases.set(flightKey, created);
      void this.fetchBase(flightKey, baseId, snapshot, view, created);
    }
    const currentFlight = flight;
    const fetched = await new Promise<RankingBaseData>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const waiter: Waiter<RankingBaseData> = {
        signal,
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        if (!currentFlight.waiters.delete(waiter)) return;
        if (!hasLiveWaiter(currentFlight.waiters)) {
          if (this.inFlightBases.get(flightKey) === currentFlight)
            this.inFlightBases.delete(flightKey);
          currentFlight.controller.abort(abortReason(signal!));
        }
        reject(abortReason(signal!));
      };
      currentFlight.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return fetched;
  }

  private async fetchBase(
    flightKey: string,
    baseId: string,
    snapshot: string,
    view: string,
    flight: InFlightBase,
  ) {
    try {
      const answer = await this.readBase({
        snapshot,
        view,
        signal: flight.controller.signal,
      });
      if (this.inFlightBases.get(flightKey) !== flight) return;
      const base = readRankingBaseAnswer(answer, {
        id: baseId,
        snapshot,
        view,
      });
      if (!base)
        throw new RankerError(
          "F5",
          "This server sent a ranking base that does not match this word.",
        );
      this.inFlightBases.delete(flightKey);
      this.rememberBase(baseId, base);
      for (const waiter of [...flight.waiters]) {
        flight.waiters.delete(waiter);
        waiter.resolve(base);
      }
    } catch (error) {
      if (this.inFlightBases.get(flightKey) === flight)
        this.inFlightBases.delete(flightKey);
      const failure = classifyBaseFailure(error);
      for (const waiter of [...flight.waiters]) {
        flight.waiters.delete(waiter);
        waiter.reject(failure);
      }
    }
  }

  private enqueueRanking(
    spec: Omit<RankingJob, "waiters" | "state" | "requestId">,
    signal?: AbortSignal,
  ): Promise<PersonalRanking> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    let job = this.inFlightRankings.get(spec.key);
    let created = false;
    if (!job || job.state === "done" || !hasLiveWaiter(job.waiters)) {
      job = {
        ...spec,
        waiters: new Set(),
        state: "queued",
        requestId: 0,
      };
      this.inFlightRankings.set(spec.key, job);
      this.queue.push(job);
      created = true;
    }
    const targetJob = job;
    const promise = new Promise<PersonalRanking>((resolve, reject) => {
      const waiter: Waiter<PersonalRanking> = {
        signal,
        resolve: (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        if (!targetJob.waiters.delete(waiter)) return;
        if (!hasLiveWaiter(targetJob.waiters)) this.cancelJob(targetJob);
        reject(abortReason(signal!));
      };
      targetJob.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (created) this.pumpQueue();
    return promise;
  }

  private cancelJob(job: RankingJob) {
    if (job.state === "done") return;
    const wasRunning = this.running === job;
    job.state = "done";
    if (this.inFlightRankings.get(job.key) === job)
      this.inFlightRankings.delete(job.key);
    if (wasRunning) {
      this.running = null;
      this.terminateWorker();
      this.pumpQueue();
      return;
    }
    const index = this.queue.indexOf(job);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private terminateWorker() {
    clearTimeout(this.timer);
    const current = this.worker;
    this.worker = null;
    this.workerBases = [];
    if (current) {
      current.onmessage = null;
      current.onerror = null;
      if ("onmessageerror" in current) current.onmessageerror = null;
      current.terminate();
    }
  }

  private ensureWorker(): RankWorkerPort {
    if (this.worker) return this.worker;
    const worker = this.startWorker();
    worker.onmessage = (event: MessageEvent<RankWorkerResponse>) => {
      if (this.worker !== worker) return;
      this.handleWorkerMessage(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      if (this.worker !== worker) return;
      event?.preventDefault?.();
      const detail =
        event?.message ||
        (event && "error" in event && event.error ? describe(event.error) : "") ||
        "The ranking worker ended.";
      this.failRunningWorker(detail);
    };
    if ("onmessageerror" in worker) {
      worker.onmessageerror = () => {
        if (this.worker !== worker) return;
        this.failRunningWorker("The ranking worker sent an unreadable reply.");
      };
    }
    this.worker = worker;
    this.workerBases = [];
    return worker;
  }

  private pumpQueue() {
    if (this.running) return;
    while (this.queue.length > 0 && !this.running) {
      const job = this.queue.shift()!;
      if (job.state !== "queued" || !hasLiveWaiter(job.waiters)) {
        if (this.inFlightRankings.get(job.key) === job)
          this.inFlightRankings.delete(job.key);
        job.state = "done";
        continue;
      }
      const id = ++this.sequence;
      job.requestId = id;
      job.state = "running";
      this.running = job;
      this.deadline = performance.now() + RANKING_LIMIT_MS;
      this.timer = setTimeout(() => {
        if (this.running === job) this.timeOut(job.key);
      }, RANKING_LIMIT_MS);
      let worker: RankWorkerPort;
      try {
        worker = this.ensureWorker();
      } catch (error) {
        this.failRunningWorker(describe(error));
        continue;
      }
      const includeBase = !this.workerBases.includes(job.baseId);
      const request: RankWorkerRequest = {
        type: "rank",
        id,
        baseId: job.baseId,
        ...(includeBase ? { base: job.base } : {}),
        word: job.wordId,
        inputs: job.inputs,
        overlay: job.overlay,
        reviewers: REVIEWER_LIMIT,
      };
      try {
        worker.postMessage(request);
      } catch (error) {
        if (this.running === job) this.failRunningWorker(describe(error));
      }
    }
  }

  private handleWorkerMessage(reply: RankWorkerResponse) {
    const job = this.running;
    if (!job || job.state !== "running") return;
    clearTimeout(this.timer);
    if (performance.now() >= this.deadline) return this.timeOut(job.key);
    if (!isObject(reply) || reply.id !== job.requestId) {
      this.failRunningWorker("Unexpected ranking worker reply.");
      return;
    }
    if (reply.type === "ranked") {
      if (!isObject(reply.result)) {
        this.failRunningWorker("Unexpected ranking worker reply.");
        return;
      }
      this.running = null;
      job.state = "done";
      if (this.inFlightRankings.get(job.key) === job)
        this.inFlightRankings.delete(job.key);
      if (Array.isArray(reply.bases)) {
        this.workerBases = [...reply.bases];
      } else {
        this.workerBases = [
          ...this.workerBases.filter((id) => id !== job.baseId),
          job.baseId,
        ].slice(-MAX_BASES);
      }
      const core = reply.result;
      const ranking: PersonalRanking = {
        snapshot: job.snapshot,
        view: job.view,
        overlay: job.digest,
        calculation: core.calculation
          ? {
              ...core.calculation,
              inventory: job.snapshot,
              logical_inventory: job.logicalInventory,
            }
          : null,
        scores: core.scores,
        layers: core.layers,
        unavailable_scores: core.unavailable_scores,
      };
      const waiters = [...job.waiters];
      job.waiters.clear();
      this.pumpQueue();
      for (const waiter of waiters) waiter.resolve(ranking);
      return;
    }
    if (reply.type === "error" && reply.kind === "core") {
      this.running = null;
      job.state = "done";
      if (this.inFlightRankings.get(job.key) === job)
        this.inFlightRankings.delete(job.key);
      if (Array.isArray(reply.bases)) this.workerBases = [...reply.bases];
      const failure = new RankerError(
        "F6",
        `The local ranking failed: ${reply.message}`,
      );
      const waiters = [...job.waiters];
      job.waiters.clear();
      this.pumpQueue();
      for (const waiter of waiters) waiter.reject(failure);
      return;
    }
    const message =
      reply.type === "error" && typeof reply.message === "string"
        ? reply.message
        : "Unexpected ranking worker reply.";
    this.failRunningWorker(message);
  }

  private timeOut(key: string) {
    const failure = new RankerError(
      "F7",
      "Ranking was not calculated. The personal ranking took too long.",
      () => {
        if (this.results.get(key) === failure) this.results.delete(key);
      },
    );
    this.rememberResult(key, failure);
    this.failRunningWorker(failure);
  }

  private failRunningWorker(message: string | RankerError) {
    const job = this.running;
    this.running = null;
    this.terminateWorker();
    if (!job || job.state === "done") {
      this.pumpQueue();
      return;
    }
    job.state = "done";
    if (this.inFlightRankings.get(job.key) === job)
      this.inFlightRankings.delete(job.key);
    const failure = message instanceof RankerError
      ? message
      : new RankerError("F7", `The local ranking did not run: ${message}`);
    const waiters = [...job.waiters];
    job.waiters.clear();
    this.pumpQueue();
    for (const waiter of waiters) waiter.reject(failure);
  }
}
