import type {
  ConversionGroup,
  Evaluation,
  EvaluationPackageRecord,
  EvaluationSessionOptions,
  WordInputs,
} from "../../core/src/index.ts";

type Result<T> = T | Promise<T>;

export class EvaluationWorkerLost extends Error {}

/** The host can run authenticated core sessions outside the request thread. */
export interface EvaluationRuntime {
  create(options: EvaluationSessionOptions): Result<EvaluationBuilder>;
  restore(
    bytes: Uint8Array,
    binding: string,
    records?: string[],
  ): Result<EvaluationSession>;
}
export interface EvaluationSession {
  readonly state: Evaluation;
  isAvailable?(): boolean;
  onLoss?(notify: () => void): void;
  rankWord(
    word: string,
    reviewers?: number,
    groups?: ConversionGroup[],
    signal?: AbortSignal,
    inputs?: Promise<WordInputs>,
  ): Result<any>;
  rankingBase(): Result<string | { id: string; text: null }>;
  rankingInputs(word: string, groups?: ConversionGroup[]): Result<WordInputs>;
  fork(options: EvaluationSessionOptions): Result<EvaluationBuilder>;
  checkpoint(binding: string, resultsOnly?: boolean): Result<Uint8Array>;
  free(): void;
}
export interface EvaluationBuilder {
  addHostVerifiedRecord(record: string): Result<EvaluationPackageRecord | null>;
  addRecord(
    envelope: Uint8Array,
    body?: Uint8Array,
  ): Result<EvaluationPackageRecord | null>;
  removeRecord(id: string): Result<void>;
  finish(): Result<EvaluationSession>;
  free(): void;
}
