import {
  applyStateDeltaParts,
  freezeStateParts,
  parseStateFrames,
  STATE_EXPORT_VERSION,
  type StateDelta,
  type StateFrame,
} from "../../../packages/core/src/state-export.ts";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type {
  Evaluation,
  ConversionGroup,
  EvaluationPackageRecord,
  EvaluationSessionOptions,
  WordInputs,
} from "../../../packages/core/src/index.ts";
import { Slices } from "../../../packages/service/src/event-loop.ts";
import {
  EvaluationWorkerLost,
  type EvaluationRuntime,
  type EvaluationBuilder,
  type EvaluationSession,
} from "../../../packages/service/src/evaluation.ts";

export interface EvaluationWorkerData {
  entry: string;
  wasm: Uint8Array;
}
interface Options {
  now?: () => number;
  rankWorkerFactory?: (data: { wasm: Uint8Array; base: Uint8Array }) => Worker;
  workerFactory?: (data: EvaluationWorkerData) => Worker;
}
interface SerializedState {
  state_export_version: number;
  kind: "state" | "delta";
  bytes: Uint8Array;
  frames: StateFrame[];
}
interface SessionBasis {
  identity: string;
  state: Evaluation;
}
type Base = Uint8Array | { id: string; text: null };

class Connection {
  readonly identity = randomUUID();
  saved?: { key: string; answer: any };
  private projection?: Promise<Base>;
  base() {
    return this.projection ??= this.request<Base>("rankingBase").catch((error) => {
      this.projection = undefined;
      throw error;
    });
  }
  private sequence = 0;
  private pending = new Map<
    number,
    { resolve(value: any): void; reject(error: Error): void }
  >();
  private failure?: Error;
  private released = false;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  readonly ready = new Promise<void>((resolve, reject) => {
    this.readyResolve = resolve;
    this.readyReject = reject;
  });
  constructor(
    readonly worker: Worker,
    private release: (connection: Connection) => void,
  ) {
    worker.on("message", (message) => {
      if (message.id === 0) {
        if (message.error) this.fail(new Error(message.error));
        else this.readyResolve();
        return;
      }
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.terminal) {
        this.fail(new EvaluationWorkerLost(message.error));
        this.free();
      }
      if (message.error) pending?.reject(this.failure ?? new Error(message.error));
      else pending?.resolve(message.value);
    });
    worker.on("error", (error) => {
      this.fail(new EvaluationWorkerLost(error.message, { cause: error }));
      this.free();
    });
    worker.on("exit", () => {
      this.fail(new EvaluationWorkerLost("The evaluation worker stopped."));
      this.free();
    });
  }
  onLoss?: () => void;
  private fail(error: Error) {
    const lost = !this.failure && !this.released;
    this.failure ??= error;
    this.readyReject(this.failure);
    for (const entry of this.pending.values()) entry.reject(this.failure);
    this.pending.clear();
    if (lost && this.onLoss) queueMicrotask(this.onLoss);
  }
  async request<T = any>(
    operation: string,
    value?: unknown,
    transfer: ArrayBuffer[] = [],
  ): Promise<T> {
    await this.ready;
    if (this.failure) throw this.failure;
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, operation, value }, transfer);
      } catch (error) {
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }
  free() {
    if (this.released) return;
    this.released = true;
    this.fail(new Error("The evaluation session is closed."));
    this.release(this);
  }
  get error() {
    return this.failure;
  }
  isAvailable() {
    return !this.failure;
  }
  requireAvailable = () => {
    if (this.failure) throw this.failure;
  };
}

interface RankJob {
  owner: Connection;
  key: string;
  word: string;
  reviewers?: number;
  project: () => Promise<Uint8Array>;
  deadline: number;
  detached?: boolean;
  waiters: Map<(answer?: unknown) => void, number>;
  timer?: ReturnType<typeof setTimeout>;
}

/** One public calculation can outlive its readers, but never its evaluation. */
class Rankings {
  private running?: RankJob;
  private queue: RankJob[] = [];
  private waiting = 0;
  private expired = new Map<string, number>();
  private workers = new Map<Connection, Connection>();
  private retiring = new Set<Promise<unknown>>();
  private stopped = false;
  private now: () => number;

  constructor(private wasm: Uint8Array, private options: Options) {
    this.now = options.now ?? (() => performance.now());
  }

  async request(
    owner: Connection,
    word: string,
    reviewers?: number,
    groups?: ConversionGroup[],
    signal?: AbortSignal,
    inputs?: Promise<WordInputs>,
  ) {
    owner.requireAvailable();
    signal?.throwIfAborted();
    const start = this.now();
    const key = JSON.stringify([owner.identity, word, reviewers, groups]);
    if (this.stopped || (this.expired.get(key) ?? 0) > start)
      throw new Error("Ranking is unavailable.");
    if (owner.saved?.key === key) return owner.saved.answer;
    if (this.waiting >= 8) throw new Error("The ranking queue is full.");

    let job = this.running?.key === key
      ? this.running
      : this.queue.find((item) => item.key === key);
    if (!job) {
      job = {
        owner, key, word, reviewers,
        project: inputs
          ? async () => new TextEncoder().encode(JSON.stringify(await inputs))
          : () => owner.request<Uint8Array>("rankingInputs", { word, groups }),
        deadline: start + 60_000,
        waiters: new Map(),
      };
      this.queue.push(job);
    }
    return new Promise<any>((resolve, reject) => {
      const leave = () => finish();
      const finish = (answer?: unknown) => {
        if (!job.waiters.delete(finish)) return;
        this.waiting--;
        clearTimeout(timer);
        signal?.removeEventListener("abort", leave);
        if (answer !== undefined) return resolve(answer);
        if (!job.waiters.size) {
          job.detached = true;
          this.queue = this.queue.filter((item) => item !== job);
        }
        reject(owner.error ?? new Error("Ranking was not calculated."));
      };
      const timer = setTimeout(leave, 1000);
      this.waiting++;
      job.waiters.set(finish, start + 1000);
      signal?.addEventListener("abort", leave, { once: true });
      this.next();
    });
  }

  // A worker message can arrive before a timer that is already due.
  private removeExpired(job: RankJob) {
    const now = this.now();
    for (const [finish, until] of job.waiters)
      if (now >= until) finish();
  }

  private next(): void {
    if (this.stopped || this.running || this.retiring.size) return;
    const job = this.queue.shift();
    if (!job) return;
    this.removeExpired(job);
    if (!job.waiters.size) return this.next();
    this.running = job;
    job.timer = setTimeout(
      () => this.finish(job, undefined, true),
      Math.ceil(job.deadline - this.now()),
    );
    this.run(job).then(
      (answer) => this.finish(job, answer),
      () => this.finish(job),
    );
  }

  private async run(job: RankJob) {
    const { owner, word, reviewers } = job;
    const [base, inputs] = await Promise.all([owner.base(), job.project()]);
    if (
      this.running !== job ||
      this.now() >= job.deadline ||
      !(base instanceof Uint8Array)
    ) return;
    let worker = this.workers.get(owner);
    if (!worker) {
      const source = import.meta.url.endsWith(".ts");
      const data = { wasm: this.wasm, base };
      const thread = this.options.rankWorkerFactory?.(data) ?? new Worker(
        new URL(source ? "./rank-worker.ts" : "./rank-worker.js", import.meta.url),
        { workerData: data, execArgv: source ? ["--experimental-transform-types"] : [] },
      );
      worker = new Connection(thread, () => {
        this.workers.delete(owner);
        const done = thread.terminate().finally(() => {
          this.retiring.delete(done);
          this.next();
        });
        this.retiring.add(done);
      });
      this.workers.set(owner, worker);
    }
    return worker.request("rank", { word, reviewers, inputs }, [
      inputs.buffer as ArrayBuffer,
    ]);
  }

  private finish(job: RankJob, answer?: unknown, timeout = false) {
    if (this.running !== job) return;
    clearTimeout(job.timer);
    this.running = undefined;
    const now = this.now();
    if (timeout || now >= job.deadline) {
      this.workers.get(job.owner)?.free();
      answer = undefined;
      this.expired.delete(job.key);
      this.expired.set(job.key, now + 60_000);
      if (this.expired.size > 64)
        this.expired.delete(this.expired.keys().next().value!);
    }
    this.removeExpired(job);
    if (answer !== undefined && job.detached)
      job.owner.saved = { key: job.key, answer };
    for (const finish of job.waiters.keys()) finish(answer);
    this.next();
  }

  release(owner: Connection) {
    owner.saved = undefined;
    this.workers.get(owner)?.free();
    for (const job of this.queue)
      if (job.owner === owner)
        for (const finish of job.waiters.keys()) finish();
    if (this.running?.owner === owner) this.finish(this.running);
  }

  stop(owners: Set<Connection>) {
    this.stopped = true;
    for (const owner of owners) this.release(owner);
  }

  async drain() {
    await Promise.all(this.retiring);
  }
}

/** Each live session owns a runtime, so a rebuild cannot block completed reads. */
export class NodeEvaluationRuntime implements EvaluationRuntime {
  private live = new Set<Connection>();
  private retiring = new Set<Promise<unknown>>();
  private closed = false;
  private rankings: Rankings;
  constructor(
    private wasm: Uint8Array,
    private options: Options = {},
  ) {
    this.rankings = new Rankings(wasm, options);
  }
  get liveWorkers() {
    return this.live.size;
  }
  private release = (connection: Connection) => {
    if (!this.live.has(connection)) return;
    this.rankings.release(connection);
    const stopped = connection.worker.terminate().finally(() => {
      this.live.delete(connection);
      this.retiring.delete(stopped);
    });
    this.retiring.add(stopped);
  };
  private async connect() {
    await Promise.all(this.retiring);
    if (this.closed) throw new Error("The evaluation runtime is closed.");
    if (this.live.size >= 2)
      throw new Error(
        "Two evaluation runtimes already occupy the available slots.",
      );
    const data: EvaluationWorkerData = { entry: "default", wasm: this.wasm };
    const source = import.meta.url.endsWith(".ts");
    const worker =
      this.options.workerFactory?.(data) ??
      new Worker(
        new URL(
          source ? "./evaluation-worker.ts" : "./evaluation-worker.js",
          import.meta.url,
        ),
        {
          workerData: data,
          execArgv: source ? ["--experimental-transform-types"] : [],
        },
      );
    const connection = new Connection(worker, this.release);
    this.live.add(connection);
    try {
      await connection.ready;
      return connection;
    } catch (error) {
      connection.free();
      throw error;
    }
  }
  async create(options: EvaluationSessionOptions): Promise<EvaluationBuilder> {
    const connection = await this.connect();
    try {
      await connection.request("create", options);
      return this.builder(connection);
    } catch (error) {
      connection.free();
      throw error;
    }
  }
  async restore(
    bytes: Uint8Array,
    binding: string,
    records?: string[],
  ): Promise<EvaluationSession> {
    const connection = await this.connect();
    try {
      const state = await connection.request<SerializedState>("restore", {
        bytes,
        binding,
        records,
      });
      return await this.readSession(connection, state);
    } catch (error) {
      connection.free();
      throw error;
    }
  }
  private builder(
    connection: Connection,
    parent?: SessionBasis,
  ): EvaluationBuilder {
    let closed = false;
    let transferred = false;
    const requireOpen = () => {
      if (closed) throw new Error("The evaluation builder is closed.");
    };
    return {
      addHostVerifiedRecord(record) {
        requireOpen();
        return connection.request<EvaluationPackageRecord | null>(
          "addHostVerified",
          record,
        );
      },
      addRecord(envelope, body) {
        requireOpen();
        // Object stores can retain or pool these buffers. Transfer only owned copies.
        const original = Uint8Array.from(envelope);
        const content = body === undefined ? undefined : Uint8Array.from(body);
        return connection.request<EvaluationPackageRecord | null>(
          "add",
          { envelope: original, body: content },
          [original.buffer, ...(content ? [content.buffer] : [])],
        );
      },
      removeRecord(id) {
        requireOpen();
        return connection.request<void>("remove", id);
      },
      finish: async () => {
        requireOpen();
        closed = true;
        try {
          const value = await connection.request<SerializedState>("finish");
          const session = await this.readSession(connection, value, parent);
          transferred = true;
          return session;
        } catch (error) {
          connection.free();
          throw error;
        } finally {
          parent = undefined;
        }
      },
      free() {
        closed = true;
        parent = undefined;
        if (!transferred) connection.free();
      },
    };
  }
  private async readSession(
    connection: Connection,
    value: SerializedState,
    parent?: SessionBasis,
  ): Promise<EvaluationSession> {
    // A state that nobody can use after a stop does not delay the stop.
    const slices = new Slices(connection.requireAvailable);
    if (value.kind === "delta") {
      const patched =
        parent && value.state_export_version === STATE_EXPORT_VERSION
          ? await slices.run(
              applyStateDeltaParts(
                parent.state,
                parent.identity,
                JSON.parse(new TextDecoder().decode(value.bytes)) as StateDelta,
              ),
            )
          : undefined;
      if (patched)
        return this.session(
          connection,
          await slices.run(freezeStateParts(patched)),
        );
      return this.readSession(
        connection,
        await connection.request<SerializedState>("state"),
      );
    }
    const state = await slices.run(parseStateFrames(value.bytes, value.frames));
    return this.session(connection, await slices.run(freezeStateParts(state)));
  }
  private session(
    connection: Connection,
    state: Evaluation,
  ): EvaluationSession {
    return {
      state,
      isAvailable: () => connection.isAvailable(),
      onLoss: (notify) => {
        connection.onLoss = notify;
      },
      rankWord: (word, reviewers, groups, signal, inputs) =>
        this.rankings.request(connection, word, reviewers, groups, signal, inputs),
      rankingBase: async () => {
        const base = await connection.base();
        return base instanceof Uint8Array ? new TextDecoder().decode(base) : base;
      },
      rankingInputs: async (word, groups) => {
        const bytes = await connection.request<Uint8Array>("rankingInputs", { word, groups });
        return JSON.parse(new TextDecoder().decode(bytes));
      },
      checkpoint: (binding, resultsOnly = false) =>
        connection.request<Uint8Array>(
          resultsOnly ? "resultCheckpoint" : "checkpoint",
          binding,
        ),
      fork: async (options) => {
        const binding = "node-evaluation-transfer-v1:" + randomUUID();
        const bytes = await connection.request<Uint8Array>(
          "checkpoint",
          binding,
        );
        const next = await this.connect();
        try {
          const identity = await next.request<string>(
            "fork",
            { bytes, binding, options },
            [bytes.buffer as ArrayBuffer],
          );
          return this.builder(next, { identity, state });
        } catch (error) {
          next.free();
          throw error;
        }
      },
      free: () => connection.free(),
    };
  }
  stopRanking() {
    this.rankings.stop(this.live);
  }
  async close() {
    this.stopRanking();
    this.closed = true;
    for (const connection of this.live) connection.free();
    await Promise.all(this.retiring);
    await this.rankings.drain();
  }
}
