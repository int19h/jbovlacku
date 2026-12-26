/**
 * Personal ranking worker. It loads WebAssembly at the first ranking, keeps a
 * PersonalRanker for at most two bases, and frees a ranker when a third base
 * takes its place.
 */
import {
  createPersonalRanker,
  initializeCore,
  type PersonalRanker,
  type RankingBase,
  type WordInputs,
} from "../../../../packages/core/src/browser.ts";
import type { EffectiveOverlay } from "../data/overlay.ts";
import type { Calculation, ScoreRecord } from "../model/types.ts";

const MAX_BASES = 2;

export interface CoreRanking {
  calculation: Omit<Calculation, "inventory" | "logical_inventory"> | null;
  scores: ScoreRecord[];
  layers: string[][];
  unavailable_scores: string[];
}

export interface RankWorkerRequest {
  type: "rank";
  id: number;
  baseId: string;
  /** Supplied when this worker does not hold `baseId` yet. */
  base?: unknown;
  word: string;
  inputs: unknown;
  overlay: EffectiveOverlay;
  reviewers: number;
}

export type RankWorkerResponse =
  | {
      type: "ranked";
      id: number;
      result: CoreRanking;
      bases?: string[];
    }
  | {
      type: "error";
      id: number;
      kind: "core" | "worker";
      message: string;
      bases?: string[];
    };

function isFatalWorkerError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    error instanceof WebAssembly.RuntimeError ||
    (error instanceof RangeError &&
      /out of memory|allocation|buffer|invalid string length/i.test(message)) ||
    /out of memory|array buffer allocation failed|invalid array buffer length|WebAssembly\.RuntimeError/i.test(
      message,
    )
  );
}

function workerErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (
    error instanceof WebAssembly.RuntimeError &&
    !/WebAssembly\.RuntimeError|trap/i.test(raw)
  )
    return raw ? `WebAssembly.RuntimeError: ${raw}` : "WebAssembly.RuntimeError";
  return raw;
}

function coreErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      typeof (parsed as { message?: unknown }).message === "string"
    )
      return (parsed as { message: string }).message;
  } catch {}
  return raw;
}

export class RankWorker {
  private readonly rankers = new Map<string, PersonalRanker>();
  private ready: Promise<unknown> | null = null;

  constructor(
    private readonly init: () => Promise<unknown> = () => initializeCore(),
    private readonly makeRanker: (base: RankingBase) => PersonalRanker =
      createPersonalRanker,
  ) {}

  get retainedBases(): string[] {
    return [...this.rankers.keys()];
  }

  private async ensureReady(): Promise<void> {
    if (!this.ready) {
      const loading = Promise.resolve().then(() => this.init());
      this.ready = loading;
      loading.catch(() => {
        if (this.ready === loading) this.ready = null;
      });
    }
    await this.ready;
  }

  async handle(message: RankWorkerRequest): Promise<RankWorkerResponse> {
    try {
      await this.ensureReady();
    } catch (error) {
      return {
        type: "error",
        id: message.id,
        kind: "worker",
        message: workerErrorMessage(error),
        bases: this.retainedBases,
      };
    }
    try {
      let ranker = this.rankers.get(message.baseId);
      if (ranker) {
        this.rankers.delete(message.baseId);
        this.rankers.set(message.baseId, ranker);
      } else {
        if (message.base === undefined)
          return {
            type: "error",
            id: message.id,
            kind: "worker",
            message: "The ranking worker does not hold the requested base.",
            bases: this.retainedBases,
          };
        ranker = this.makeRanker(message.base as RankingBase);
        this.rankers.set(message.baseId, ranker);
        while (this.rankers.size > MAX_BASES) {
          const oldestId = this.rankers.keys().next().value!;
          const oldest = this.rankers.get(oldestId)!;
          this.rankers.delete(oldestId);
          oldest.free();
        }
      }
      const result = ranker.rank(
        message.word,
        message.inputs as WordInputs,
        message.overlay,
        message.reviewers,
      ) as CoreRanking;
      return {
        type: "ranked",
        id: message.id,
        result,
        bases: this.retainedBases,
      };
    } catch (error) {
      if (isFatalWorkerError(error))
        return {
          type: "error",
          id: message.id,
          kind: "worker",
          message: workerErrorMessage(error),
          bases: this.retainedBases,
        };
      return {
        type: "error",
        id: message.id,
        kind: "core",
        message: coreErrorMessage(error),
        bases: this.retainedBases,
      };
    }
  }
}

export const rankWorker = new RankWorker();

const scope = globalThis as {
  DedicatedWorkerGlobalScope?: unknown;
  onmessage?: ((event: MessageEvent<RankWorkerRequest>) => void) | null;
  postMessage?: (message: RankWorkerResponse) => void;
};
if (
  typeof scope.DedicatedWorkerGlobalScope === "function" &&
  globalThis instanceof (scope.DedicatedWorkerGlobalScope as typeof Function)
) {
  let queue = Promise.resolve();
  scope.onmessage = (event: MessageEvent<RankWorkerRequest>) => {
    const message = event.data;
    queue = queue.then(async () => {
      scope.postMessage!(await rankWorker.handle(message));
    });
  };
}
