export const STATE_EXPORT_VERSION = 3;

export interface AccountKey {
  origin: string;
  account: number;
}

export type PublicationStatusValue =
  | "active"
  | "deprecated"
  | "conflicted"
  | "uncertain"
  | "unavailable";
export type PublicationAuthority =
  | "native"
  | "source-account"
  | "none"
  | "uncertain";

export interface PublicationStatus {
  event: string;
  state: PublicationStatusValue;
  frontier: string[];
  reasons: string[];
  deciding_claim: string | null;
  authority: PublicationAuthority;
  controller: string | null;
  claim: string | null;
  account_control: AccountKey | null;
  account_authority_applied: boolean;
}

export interface AccountControl extends AccountKey {
  snapshot: string;
  view: string;
  state: "unclaimed" | "controlled" | "disputed" | "unavailable";
  controller_candidates: string[];
  contributions: {
    witness: string;
    claims: string[];
    observations: string[];
  }[];
  certificates: { policy: string; claim: string; observations: string[] }[];
  chain: string[];
  current_observations: string[];
  reasons: string[];
}

/** The HTTP response also says whether this account has an evaluated row. */
export interface AccountControlResponse extends AccountControl {
  row_present: boolean;
}

export interface ProjectedAccount {
  account: AccountKey;
  controller: string | null;
  controller_identity: string | null;
  historical: string[];
  closed: string[];
  unavailable: boolean;
  disputed: boolean;
  commands: boolean;
  reasons: string[];
  missing: string[];
}

export interface Publication {
  id: string;
  issuer: string;
  kind: string;
  word: string;
  language: string | null;
  assignment: string | null;
  imported: boolean;
  account: AccountKey | null;
  content_available: boolean;
  conversions: ("se" | "te" | "ve" | "xe")[];
  frame_reviewed: boolean;
  eligible: string;
  status: PublicationStatusValue;
  account_control: AccountKey | null;
  account_authority_applied: boolean;
  reasons: string[];
}
export interface Evaluation {
  state_export_version: typeof STATE_EXPORT_VERSION;
  selected_view: string;
  available: boolean;
  reasons: string[];
  receipts: Record<
    string,
    { interpretation: string; body: string; reasons: string[] }
  >;
  publications: Record<string, Publication>;
  accounts: Record<string, ProjectedAccount>;
  publication_statuses: Record<string, PublicationStatus>;
  account_controls: Record<string, AccountControl>;
  policy: unknown;
  lifecycle: {
    key_actor: Record<string, string>;
    groups: Record<string, string[]>;
    successor: Record<string, string>;
    suspended: Record<string, string[]>;
    retired: string[];
    compromised: string[];
    /** Ignored safe entries of a compromise notice, in signed order. */
    ignored_safe: Record<string, string[]>;
  };
  registers: unknown;
  judgments: unknown;
}
export interface StateDelta {
  version: number;
  base_session: string;
  receipts: Evaluation["receipts"];
  registers: Record<string, unknown>;
  judgments: Record<string, Record<string, unknown>>;
  lifecycle: {
    key_actor: Record<string, string>;
    groups: Record<string, string[]>;
  };
}
export function freezeState<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeState(child);
  }
  return value;
}
type Fields = Record<string, unknown>;
/** Copies a map in steps. The number of its entries follows the dictionary. */
function* copyInto(
  target: object,
  source: object,
): Generator<void, void, void> {
  let copied = 0;
  for (const key in source) {
    (target as Fields)[key] = (source as Fields)[key];
    if (++copied % 128 === 0) yield;
  }
}
/** Freezes a new state one map entry at a time. */
export function* freezeStateParts(
  state: Evaluation,
): Generator<void, Evaluation, void> {
  for (const field of Object.values(state)) {
    if (field && typeof field === "object" && !Object.isFrozen(field)) {
      let frozen = 0;
      for (const key in field) {
        freezeState((field as Fields)[key]);
        if (++frozen % 128 === 0) yield;
      }
      Object.freeze(field);
    }
    yield;
  }
  return Object.freeze(state);
}
export function* applyStateDeltaParts(
  parent: Evaluation,
  parentIdentity: string,
  delta: StateDelta | null,
): Generator<void, Evaluation | undefined, void> {
  if (
    parent.state_export_version !== STATE_EXPORT_VERSION ||
    delta?.version !== STATE_EXPORT_VERSION ||
    delta.base_session !== parentIdentity
  )
    return undefined;
  const oldJudgments = parent.judgments as StateDelta["judgments"];
  const judgments: StateDelta["judgments"] = {};
  yield* copyInto(judgments, oldJudgments);
  for (const [target, actors] of Object.entries(delta.judgments))
    judgments[target] = { ...oldJudgments[target], ...actors };
  const receipts: Evaluation["receipts"] = {};
  yield* copyInto(receipts, parent.receipts);
  yield* copyInto(receipts, delta.receipts);
  const registers: StateDelta["registers"] = {};
  yield* copyInto(registers, parent.registers as Fields);
  yield* copyInto(registers, delta.registers);
  const lifecycle = parent.lifecycle;
  return {
    ...parent,
    receipts,
    registers,
    judgments,
    lifecycle: {
      ...lifecycle,
      key_actor: { ...lifecycle.key_actor, ...delta.lifecycle.key_actor },
      groups: { ...lifecycle.groups, ...delta.lifecycle.groups },
    },
  };
}
export function applyStateDelta(
  ...input: Parameters<typeof applyStateDeltaParts>
): Evaluation | undefined {
  const work = applyStateDeltaParts(...input);
  for (;;) {
    const part = work.next();
    if (part.done) return part.value;
  }
}

/**
 * A byte range of an exported state that holds complete members of one object.
 * That object is the field with this name, or the state itself for null.
 */
export interface StateFrame {
  field: string | null;
  start: number;
  end: number;
}
const FRAME_BYTES = 64 * 1024;
/** Finds the ranges in valid JSON, so that a reader can parse them one by one. */
export function stateFrames(bytes: Uint8Array): StateFrame[] {
  const frames: StateFrame[] = [];
  const decoder = new TextDecoder();
  let depth = 0;
  let start = 1;
  let name: [number, number] | undefined;
  let field: string | null = null;
  const cut = (end: number) => {
    if (end > start) frames.push({ field, start, end });
    start = end + 1;
  };
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0x22) {
      const from = i + 1;
      while (bytes[++i] !== 0x22) if (bytes[i] === 0x5c) i++;
      if (depth === 1) name ??= [from, i];
    } else if (byte === 0x7b || byte === 0x5b) {
      // A field that is an object with members has its own frames.
      if (++depth === 2 && byte === 0x7b && bytes[i + 1] !== 0x7d) {
        field = decoder.decode(bytes.subarray(...name!));
        start = i + 1;
      }
    } else if (byte === 0x7d || byte === 0x5d) {
      if (depth === 2 && field !== null) {
        cut(i);
        field = null;
      } else if (depth === 1) cut(i);
      depth--;
    } else if (byte === 0x2c) {
      if (depth === 1) {
        cut(i);
        name = undefined;
      } else if (depth === 2 && field !== null && i - start >= FRAME_BYTES)
        cut(i);
    }
  }
  return frames;
}
/** Reads an exported state one frame at a time. The result equals one parse. */
export function* parseStateFrames(
  bytes: Uint8Array,
  frames: readonly StateFrame[],
): Generator<void, Evaluation, void> {
  const decoder = new TextDecoder();
  const state: Fields = {};
  for (const { field, start, end } of frames) {
    const members = JSON.parse(
      "{" + decoder.decode(bytes.subarray(start, end)) + "}",
    );
    Object.assign(field === null ? state : (state[field] ??= {}), members);
    yield;
  }
  return checkStateVersion(state as unknown as Evaluation);
}
export function parseStateExport(text: string): Evaluation {
  return checkStateVersion(JSON.parse(text) as Evaluation | null);
}
function checkStateVersion(state: Evaluation | null): Evaluation {
  if (state?.state_export_version !== STATE_EXPORT_VERSION) {
    throw new Error("The state export version is unsupported.");
  }
  return state;
}
