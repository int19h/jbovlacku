import {
  applyStateDelta,
  freezeState,
  parseStateExport,
  STATE_EXPORT_VERSION,
  type Evaluation,
  type PublicationStatus,
  type StateDelta,
} from "./state-export.ts";
export {
  STATE_EXPORT_VERSION,
  type Evaluation,
  type Publication,
  type PublicationStatus,
  type AccountControl,
  type AccountControlResponse,
  type AccountKey,
} from "./state-export.ts";
import type { WordResultPolicy } from "./word-policy.ts";
export {
  wordResultPolicyBinding,
  type WordResultPolicy,
} from "./word-policy.ts";
import init, * as wasm from "../generated/jvc_runtime.js";
import { encodeEvaluationRequest } from "./evaluation-request.ts";
const encoder = new TextEncoder();
export const utf8 = (value: string) => encoder.encode(value);
let ready: Promise<unknown> | undefined;
export function initializeCore(
  module?: WebAssembly.Module | BufferSource,
): Promise<unknown> {
  ready ??= module ? init({ module_or_path: module }) : init();
  return ready!;
}
export interface Header {
  version: number;
  issuer: string;
  previous: string[];
  nonce: string;
  action: Record<string, unknown>;
  content: { hash: string; bytes: number } | null;
}
export interface PreparedAdmission {
  id: string;
  envelope: string;
  envelope_hash: string;
  header: Header;
  signature_bytes: number[];
  body: string | null;
  body_status: "none" | "present" | "missing" | "invalid";
  action_valid: boolean;
}
export const canonicalize = (bytes: Uint8Array): string =>
  wasm.runtime_canonicalize(bytes);
export const contentHash = (bytes: Uint8Array): string =>
  wasm.content_hash(bytes);
/** One linear-time matcher with a cumulative work budget. Call free after use. */
export const createSearchPattern = (source: string) =>
  new wasm.SearchPattern(source);
export const prepareAdmission = (bytes: Uint8Array): PreparedAdmission =>
  JSON.parse(wasm.prepare_admission(bytes));
/** The one core catalog decides membership. A known kind may still be invalid. */
export const knownActionKind = (kind: unknown): boolean =>
  typeof kind === "string" && wasm.known_action_kind(kind);
/**
 * The action kind of a signed header. A signed action need not be an object:
 * `"action": null` verifies, so every reader goes through here.
 */
export const actionKind = (header: { action?: unknown }): unknown =>
  typeof header.action === "object" && header.action !== null
    ? (header.action as Record<string, unknown>).kind
    : undefined;
export const verifyEnvelope = (bytes: Uint8Array) =>
  JSON.parse(wasm.runtime_verify_record(bytes));
export const prepareSelection = (
  bytes: Uint8Array,
): {
  hash: string;
  bytes: number;
  count: number;
  canonical: string;
  ids: string[];
} => JSON.parse(wasm.prepare_selection(bytes));
export const evaluate = (input: {
  events: string[];
  bodies: Record<string, string>;
  selected_view: string;
  import_selections: Record<string, string[]>;
  overlay?: unknown;
  limits?: { events?: number; traversal?: number; claim_depth?: number };
}): Evaluation =>
  parseStateExport(wasm.evaluate_records(encodeEvaluationRequest(input)));
export const signHeader = (seed: Uint8Array, header: Header) =>
  JSON.parse(wasm.sign_record(seed, utf8(JSON.stringify(header))));
export const identityFromSeed = (seed: Uint8Array): string =>
  wasm.identity(seed);

/** Derive definition defaults in a separate reader value after authentication. */
export const interpretDefinition = <T = Record<string, unknown>>(
  body: unknown,
): T => JSON.parse(wasm.definition_interpret(utf8(JSON.stringify(body))));
/** Omit definition defaults in a new body. Imported source evidence stays exact. */
export const omitDefinitionDefaults = (body: unknown): unknown =>
  JSON.parse(wasm.definition_omit_defaults(utf8(JSON.stringify(body))));

export type Conversion = "se" | "te" | "ve" | "xe";
export interface VirtualDescriptor {
  base: string;
  conversion: Conversion;
  rule: "place-conversion-v1";
}
const jsonBytes = (value: unknown): Uint8Array => {
  const encoded = JSON.stringify(value);
  return utf8(encoded === undefined ? "" : encoded);
};
export const virtualDefinitionId = (descriptor: VirtualDescriptor): string =>
  JSON.parse(wasm.virtual_definition_identifier(jsonBytes(descriptor)));
export const applicableConversions = (body: unknown): Conversion[] => {
  const encoded = JSON.stringify(body);
  if (encoded === undefined) return [];
  return JSON.parse(wasm.definition_applicable_conversions(utf8(encoded)));
};
export const convertDefinition = <T = Record<string, unknown>>(
  body: unknown,
  conversion: Conversion,
): T =>
  JSON.parse(
    wasm.definition_convert(
      jsonBytes(body),
      typeof conversion === "string" ? conversion : "",
    ),
  );

export function createEvent(
  seed: Uint8Array,
  previous: string[],
  nonce: string,
  action: Record<string, unknown>,
  body: unknown | null,
) {
  if (action.kind === "definition.publish" && body !== null)
    body = omitDefinitionDefaults(body);
  const encoded =
    body === null ? null : utf8(canonicalize(utf8(JSON.stringify(body))));
  const header: Header = {
    version: 1,
    issuer: identityFromSeed(seed),
    previous: [...previous].sort(),
    nonce,
    action,
    content:
      encoded === null
        ? null
        : { hash: contentHash(encoded), bytes: encoded.length },
  };
  const envelope = signHeader(seed, header);
  const prepared = prepareAdmission(utf8(JSON.stringify({ envelope, body })));
  if (!prepared.action_valid || prepared.body_status === "invalid")
    throw new Error("Draft does not satisfy version 1 action and body rules.");
  return { envelope, body };
}
export {
  wordSpellingStatus,
  type WordSpellingStatus,
} from "./word-spelling.ts";
export const wordId = (word: { language: "jbo"; spelling: string }): string =>
  wasm.runtime_word_identifier(utf8(JSON.stringify(word)));
export function validWordIdSpellings(spellings: string[]): boolean {
  if (spellings.length === 0) return true;
  // NUL separates spellings. The WebAssembly binding replaces lone surrogates.
  // An indexed loop rejects empty slots in sparse arrays as well.
  for (let i = 0; i < spellings.length; i++) {
    const spelling = spellings[i];
    if (
      typeof spelling !== "string" ||
      !spelling.length ||
      /[\0\p{Cs}]/u.test(spelling)
    )
      return false;
  }
  return wasm.valid_word_id_spellings(spellings.join("\0"));
}
export function wordIdSpellings(spellings: string[]): string[] {
  if (spellings.length === 0) return [];
  for (let i = 0; i < spellings.length; i++) {
    const spelling = spellings[i];
    if (typeof spelling !== "string" || !spelling.length)
      throw new Error("invalid word spelling");
    let nonAscii = 0;
    for (let j = 0; j < spelling.length; j++) {
      const code = spelling.charCodeAt(j);
      nonAscii |= (code - 1) | (127 - code);
    }
    if (nonAscii < 0 && /[\0\p{Cs}]/u.test(spelling))
      throw new Error("invalid word spelling");
  }
  return wasm.word_id_spellings(spellings.join("\0")).split("\0");
}
/** The binding replaces lone surrogates, so no text function passes one to it. */
const wellFormed = (text: string) => !/\p{Cs}/u.test(text);
/** Printable ASCII without edge spaces is composed, plain, and already trimmed. */
const plainAscii = (text: string) => /^(?:[!-~](?:[ -~]*[!-~])?)?$/.test(text);
/**
 * Prepare a spelling that an author typed: trim the version 1 edge white space
 * and compose the rest with the core tables. Text that the core refuses comes
 * back unchanged, so the strict spelling check refuses it as well.
 */
export function authorSpelling(text: string): string {
  if (plainAscii(text) || !wellFormed(text)) return text;
  try {
    return wasm.author_spelling(text);
  } catch {
    return text;
  }
}
/** Trim and compose a name with the core tables. A name can hold any character. */
export const authorText = (text: string): string =>
  plainAscii(text) || !wellFormed(text) ? text : wasm.author_text(text);
/** Compose a source spelling without trimming it. Refuse unassigned characters. */
export function composeSpelling(text: string): string {
  if (!wellFormed(text))
    throw new Error("The spelling contains a lone surrogate.");
  return plainAscii(text) ? text : wasm.compose_spelling(text);
}
/** The plain form of a spelling. Acute stress marks affect display only. */
export const stripAcuteAccents = (spelling: string): string =>
  plainAscii(spelling) || !wellFormed(spelling)
    ? spelling
    : wasm.plain_spelling(spelling);
/** The rafsi pair ID of a word ID and a strict rafsi spelling. */
export function rafsiPairId(word: string, rafsi: string): string {
  if (!wellFormed(rafsi))
    throw new Error("The rafsi contains a lone surrogate.");
  return wasm.rafsi_pair_identifier(word, rafsi);
}
/** Whether a rafsi can be in a claim: a plain strict spelling of at most 64 bytes. */
export const validClaimRafsi = (rafsi: string): boolean =>
  rafsi !== "" &&
  rafsi.length <= 64 &&
  (plainAscii(rafsi) || (wellFormed(rafsi) && wasm.valid_claim_rafsi(rafsi)));
/** Whether a string is a signed HTTPS address, canonical HTTPS origin, or language tag. */
export const isHttpsAddress = (text: string): boolean =>
  wasm.is_https_address(text);
export const isHttpsOrigin = (text: string): boolean =>
  wasm.is_https_origin(text);
export const isLanguageTag = (text: string): boolean =>
  wasm.is_language_tag(text);
/** Unsigned UTF-8 order. UTF-16 order differs for characters above U+FFFF. */
export function compareUtf8(a: string, b: string): number {
  const [x, y] = [utf8(a), utf8(b)];
  const shared = Math.min(x.length, y.length);
  for (let i = 0; i < shared; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

export const validateAction = (envelopeBytes: Uint8Array): boolean =>
  wasm.check_action(envelopeBytes);
export const inspectBody = (
  envelopeBytes: Uint8Array,
  bodyBytes: Uint8Array | null,
): { availability: string; body?: unknown; reason?: string } =>
  JSON.parse(wasm.check_body(envelopeBytes, bodyBytes ?? undefined));

export function prepareSigning(
  identity: string,
  previous: string[],
  nonce: string,
  action: Record<string, unknown>,
  body: unknown | null,
) {
  if (action.kind === "definition.publish" && body !== null)
    body = omitDefinitionDefaults(body);
  const encoded =
    body === null ? null : utf8(canonicalize(utf8(JSON.stringify(body))));
  const header: Header = {
    version: 1,
    issuer: identity,
    previous: [...previous].sort(),
    nonce,
    action,
    content:
      encoded === null
        ? null
        : { hash: contentHash(encoded), bytes: encoded.length },
  };
  return {
    header,
    body,
    signing_bytes: wasm.prepare_signing(utf8(JSON.stringify(header))),
  };
}
export function finishSigning(
  prepared: ReturnType<typeof prepareSigning>,
  signature: Uint8Array,
) {
  const envelope = JSON.parse(
    wasm.finish_signing(utf8(JSON.stringify(prepared.header)), signature),
  );
  const transport = { envelope, body: prepared.body };
  const result = prepareAdmission(utf8(JSON.stringify(transport)));
  if (!result.action_valid || result.body_status === "invalid")
    throw new Error("Draft does not satisfy version 1 action and body rules.");
  return transport;
}

export type EvaluationRequest = Parameters<typeof evaluate>[0];
export type EvaluationSessionOptions = Omit<
  EvaluationRequest,
  "events" | "bodies" | "import_selections"
> & {
  import_selections?: Record<string, string[]>;
};
/** Search fields copied from an authenticated record and its checked body. */
export interface EvaluationPackageRecord {
  id: string;
  issuer: string;
  kind: "definition.publish" | "rafsi.publish";
  word: string;
  body_hash: string | null;
  body: Record<string, unknown> | null;
}
/** Unsigned limits bound discovery and graph preparation, without numerical work. */
export interface RankingPreparationLimits {
  records: number;
  setup_bytes: number;
  units: number;
  setup_units: number;
  source_bytes: number;
  source_millis: number;
  word_publications: number;
  targets: number;
  contexts: number;
  graph_bytes: number;
  metadata_bytes: number;
}
export interface RankingPreparationPolicy {
  /** Identity of the delivered core build, authenticated by the caller. */
  core_binding: string;
  limits?: Partial<RankingPreparationLimits>;
}
export interface PreparationUsage {
  setup_records: number;
  setup_bytes: number;
  setup_units: number;
  source_bytes: number;
  visited_publications: number;
  charged_units: number;
  context_calls: number;
  graph_bytes: number;
}
export interface PreparationParameters {
  h: { numerator: string; denominator: string; bits: string };
  alpha: { numerator: string; denominator: string; bits: string };
  threshold: { numerator: string; denominator: string; bits: string };
  work: number;
}
export interface RankingPreparationDescriptor {
  version: 1;
  owner_session: string;
  binding: string;
  input_binding: string;
  contract_binding: string;
  policy_binding: string;
  core_binding: string;
  selected_view: string;
  mode: "site" | "personal";
  algorithm: string | null;
  available: boolean;
  reasons: string[];
  parameters: PreparationParameters | null;
  setup: PreparationUsage;
}
export interface ConversionGroup {
  base_word: string;
  conversion: Conversion;
  context_word: string;
}
export interface RankingPreparationRequest {
  owner_session: string;
  descriptor_binding: string;
  word: string;
  groups?: ConversionGroup[];
}
export interface RankingPreparationSummary {
  owner_session: string;
  preparation_id: string;
  descriptor_binding: string;
  word: string;
  binding: string;
  targets: {
    id: string;
    context: number | null;
    status: string;
    definition: boolean;
    eligible: boolean;
    reasons: string[];
  }[];
  contexts: {
    context: { kind: string; word: string; language: string | null };
    available: boolean;
    reasons: string[];
    actors: number;
    edges: number;
    refusals: number;
    execution_binding: string | null;
    context_binding: string | null;
  }[];
  usage: PreparationUsage;
}
export interface RankingPreparationProgress {
  descriptor_binding: string;
  usage: PreparationUsage;
  prepared: RankingPreparationSummary | null;
  retained_graphs: number;
}

interface Ratio {
  numerator: number;
  denominator: number;
}
interface RankingRule {
  actor: string;
  subject: string;
  scope: { kind: string; word: string; language: string };
  values: string[];
}
/** The public inputs of a local ranking that are the same for every word. */
export interface RankingBase {
  version: 2;
  view: string;
  available: boolean;
  reasons: string[];
  policy: {
    calculation: string;
    H: Ratio;
    alpha: Ratio;
    work: number;
    roots: { identity: string; q: Ratio }[];
    excluded: string[];
  } | null;
  key_actor: Record<string, string>;
  suspended: Record<string, string[]>;
  trust: RankingRule[];
}
export interface RankingPublication {
  id: string;
  kind: string;
  language: string | null;
  assignment: string | null;
  eligible: "eligible" | "inactive" | "unknown" | "not_selected";
  content_available: boolean;
  status: PublicationStatus["state"];
  effective: boolean;
  imported?: boolean;
  conversions?: Conversion[];
  frame_reviewed?: boolean;
  missing_body?: boolean;
}
export interface RankingGroup extends ConversionGroup {
  publications: RankingPublication[];
  context_publications?: RankingPublication[];
}
/** The public inputs of a local ranking that belong to one word. */
export interface WordInputs {
  version: 2;
  publications: RankingPublication[];
  groups?: RankingGroup[];
  judgments: Record<
    string,
    Record<string, "bless" | "curse" | "clear" | "conflicted">
  >;
  trust: RankingRule[];
}
export interface EvaluationSessionSummary {
  available: boolean;
  reasons: string[];
  selected_view: string;
  events: number;
}
export interface EvaluationSessionHandle {
  readonly state: Evaluation;
  summary(): EvaluationSessionSummary;
  actors(): Record<string, string>;
  withOverlay(overlay?: unknown): EvaluationSessionHandle;
  rankWord(word: string, reviewers?: number, groups?: ConversionGroup[]): any;
  /** Canonical JSON of a `RankingBase`. The hash of its bytes is its ID. */
  rankingBase(): string;
  rankingInputs(word: string, groups?: ConversionGroup[]): WordInputs;
  rankingDescriptor(
    policy: RankingPreparationPolicy,
  ): RankingPreparationDescriptor;
  prepareRanking(request: RankingPreparationRequest): RankingPreparationSummary;
  rankingPreparation(): RankingPreparationProgress | null;
  clearRankingPreparation(): void;
  startWordResults(request: WordResultRequest): Record<string, any>;
  stepWordResults(token: string, operations: number): Record<string, any>;
  wordResultProgress(): Record<string, any> | null;
  takeWordResult(token: string): Uint8Array;
  cancelWordResults(token: string): Record<string, any> | null;
  fork(options: EvaluationSessionOptions): EvaluationBuilder;
  checkpoint(binding: string, resultsOnly?: boolean): Uint8Array;
  updateStatistics(): {
    incremental_records: number;
    rebuilt: boolean;
    reason: string | null;
  };
  free(): void;
}
interface SessionBasis {
  state: () => Evaluation;
  identity: string;
  closed: () => boolean;
}
/** Host-only projections never establish browser trust. */
export interface HostVerifiedRecord {
  version: number;
  id: string;
  state: unknown;
  package: EvaluationPackageRecord | null;
  body_status: "none" | "missing" | "present" | "invalid";
  action_valid: boolean;
}
/** Semantic evidence has its own private row and never enters evaluation records. */
export interface HostSemanticRecord {
  version: number;
  id: string;
  kind: string;
  body_hash: string | null;
  semantic: (EvaluationPackageRecord & { kind: "definition.publish" }) | null;
  body_status: "none" | "missing" | "present" | "invalid";
  action_valid: boolean;
}
export const semanticProjectionVersion = (): number =>
  wasm.semantic_projection_version();
export const extractHostSemanticRecord = (
  envelope: Uint8Array,
  body?: Uint8Array,
): string =>
  new TextDecoder().decode(wasm.extract_host_semantic_record(envelope, body));
export const checkHostSemanticRecord = (record: string): string =>
  wasm.check_host_semantic_record(utf8(record));
export const hostRecordVersion = (): number => wasm.host_record_version();
/** Decode private projection fields without record verification. */
export const checkHostVerifiedRecord = (record: string): string =>
  wasm.check_host_verified_record(utf8(record));
/** Parse only bytes from the host's private, already admitted record store. */
export const extractHostVerifiedRecord = (
  envelope: Uint8Array,
  body?: Uint8Array,
): string =>
  new TextDecoder().decode(wasm.extract_host_verified_record(envelope, body));
export const inspectHostStoredBody = (
  header: Header,
  body: Uint8Array | null,
): { availability: string; body?: unknown; reason?: string } =>
  JSON.parse(
    wasm.inspect_host_stored_body(
      utf8(JSON.stringify(header)),
      body ?? undefined,
    ),
  );

export interface EvaluationBuilder {
  addHostVerifiedRecord(record: string): EvaluationPackageRecord | null;
  addRecord(
    envelope: Uint8Array,
    body?: Uint8Array,
  ): EvaluationPackageRecord | null;
  removeRecord(id: string): void;
  finish(): EvaluationSessionHandle;
  free(): void;
}
function wrapEvaluationSession(
  session: wasm.EvaluationSession,
  parent?: SessionBasis,
): EvaluationSessionHandle {
  let state: Evaluation | undefined;
  let closed = false;
  let identity: string;
  try {
    identity = session.state_identity();
  } catch (error) {
    try {
      session.free();
    } finally {
      throw error;
    }
  }
  const readState = () => {
    if (state) return state;
    let patched: Evaluation | undefined;
    if (parent && !parent.closed()) {
      const delta = JSON.parse(session.state_delta()) as StateDelta | null;
      if (
        delta?.version === STATE_EXPORT_VERSION &&
        delta.base_session === parent.identity
      ) {
        patched = applyStateDelta(parent.state(), parent.identity, delta);
      }
    }
    state = freezeState(patched ?? parseStateExport(session.state()));
    return state;
  };
  return {
    get state() {
      return readState();
    },
    summary: () => JSON.parse(session.summary()) as EvaluationSessionSummary,
    actors: () => JSON.parse(session.actors()) as Record<string, string>,
    withOverlay: (overlay?: unknown) =>
      wrapEvaluationSession(
        session.with_overlay(
          overlay === undefined ? undefined : utf8(JSON.stringify(overlay)),
        ),
      ),
    /**
     * Ranks one word. `reviewers` asks for at most that many reviewer details
     * per score, bounded inside the core. Without it the aggregate lookup does
     * no reviewer-detail work and the scores carry no `reviewers` field.
     */
    rankWord: (word: string, reviewers?: number, groups?: ConversionGroup[]) =>
      JSON.parse(
        groups !== undefined
          ? session.rank_groups(word, reviewers, utf8(JSON.stringify(groups)))
          : reviewers === undefined
            ? session.rank(word)
            : session.rank_with_reviewers(word, reviewers),
      ),
    rankingBase: () => session.ranking_base(),
    rankingInputs: (word, groups) =>
      JSON.parse(
        groups !== undefined
          ? session.ranking_inputs_with_groups(
              word,
              utf8(JSON.stringify(groups)),
            )
          : session.ranking_inputs(word),
      ) as WordInputs,
    rankingDescriptor: (policy) =>
      JSON.parse(session.ranking_descriptor(utf8(JSON.stringify(policy)))),
    prepareRanking: (request) =>
      JSON.parse(session.prepare_ranking(utf8(JSON.stringify(request)))),
    rankingPreparation: () => JSON.parse(session.ranking_preparation()),
    clearRankingPreparation: () => session.clear_ranking_preparation(),
    startWordResults: (request) =>
      JSON.parse(session.start_word_results(utf8(JSON.stringify(request)))),
    stepWordResults: (token, operations) => {
      if (
        !Number.isSafeInteger(operations) ||
        operations < 1 ||
        operations > 65536
      )
        throw new Error("invalid word slice");
      return JSON.parse(session.step_word_results(token, operations));
    },
    wordResultProgress: () => JSON.parse(session.word_result_progress()),
    takeWordResult: (token) => session.take_word_result(token),
    cancelWordResults: (token) =>
      JSON.parse(session.cancel_word_results(token)),
    fork: (options) =>
      wrapEvaluationBuilder(session.fork(encodeEvaluationRequest(options)), {
        state: readState,
        identity,
        closed: () => closed,
      }),
    checkpoint: (binding, resultsOnly = false) =>
      resultsOnly
        ? session.result_checkpoint(binding)
        : session.checkpoint(binding),
    updateStatistics: () => JSON.parse(session.update_statistics()),
    free: () => {
      closed = true;
      session.free();
    },
  };
}
export function evaluateSession(input: EvaluationRequest) {
  return wrapEvaluationSession(
    new wasm.EvaluationSession(encodeEvaluationRequest(input)),
  );
}
/** Authenticate original record bytes before the core retains their state fields. */
export function createEvaluationSession(options: EvaluationSessionOptions) {
  return wrapEvaluationBuilder(
    new wasm.EvaluationSessionBuilder(encodeEvaluationRequest(options)),
  );
}
function wrapEvaluationBuilder(
  builder: wasm.EvaluationSessionBuilder,
  parent?: SessionBasis,
): EvaluationBuilder {
  let closed = false;
  function requireOpen() {
    if (closed) throw new Error("The evaluation builder is closed.");
  }
  return {
    addHostVerifiedRecord(record: string) {
      requireOpen();
      return JSON.parse(
        builder.add_host_verified_record(utf8(record)),
      ) as EvaluationPackageRecord | null;
    },
    addRecord(envelope: Uint8Array, body?: Uint8Array) {
      requireOpen();
      return JSON.parse(
        builder.add_record(envelope, body),
      ) as EvaluationPackageRecord | null;
    },
    removeRecord(id: string) {
      requireOpen();
      builder.remove_record(id);
    },
    finish() {
      requireOpen();
      closed = true;
      return wrapEvaluationSession(builder.finish(), parent);
    },
    free() {
      if (!closed) {
        closed = true;
        builder.free();
      }
    },
  };
}
/** Ranks words from public ranking inputs and a private overlay, without records. */
export function createPersonalRanker(base: RankingBase) {
  const ranker = new wasm.PersonalRanker(utf8(JSON.stringify(base)));
  return {
    /** Gives the result of `rankWord` on the full evaluation with this overlay. */
    rank: (
      word: string,
      inputs: WordInputs,
      overlay?: unknown,
      reviewers?: number,
    ) =>
      JSON.parse(
        ranker.rank(
          word,
          utf8(JSON.stringify(inputs)),
          overlay === undefined ? undefined : utf8(JSON.stringify(overlay)),
          reviewers,
        ),
      ),
    free: () => ranker.free(),
  };
}
export type PersonalRanker = ReturnType<typeof createPersonalRanker>;
/** Only the host's independently checked checkpoint port calls this function. */
export function restoreHostEvaluationSession(
  bytes: Uint8Array,
  binding: string,
  records?: string[],
): EvaluationSessionHandle {
  return wrapEvaluationSession(
    records
      ? wasm.EvaluationSession.restore_host_result_checkpoint(
          bytes,
          binding,
          utf8("[" + records.join(",") + "]"),
        )
      : wasm.EvaluationSession.restore_host_checkpoint(bytes, binding),
  );
}
export const coreCheckpointVersion = (): string =>
  wasm.evaluation_checkpoint_version();
export const rankWord = (input: EvaluationRequest, word: string) =>
  JSON.parse(wasm.rank_word(encodeEvaluationRequest(input), word));

/** Canonical local wrappers allow enclosing containers around validated records. */
export const canonicalizeStorageWrapper = (bytes: Uint8Array): string =>
  wasm.canonicalize_storage_wrapper(bytes);

/** Word tools use TypeScript independently of WebAssembly initialization. */
export type * from "../../morphology/src/types.ts";
export {
  morphologyProfile,
  BuilderError,
  builderPresets,
  analyzeWord,
  buildLujvo,
  generateGismu,
} from "../../morphology/src/index.ts";

export {
  WordResultCache,
  WORD_CACHE_LIMITS,
  type WordCacheIdentity,
  type WordFailure,
  type ReadyWordTicket,
  type WordAdmission,
  type WordCompletion,
} from "./word-cache.ts";
/** Preserve evaluation diagnostics even when float setup admission refuses. */
export function describeWordResults(
  session: Pick<EvaluationSessionHandle, "state" | "rankingDescriptor">,
  policy: RankingPreparationPolicy,
) {
  const evaluation = {
    available: session.state.available,
    reasons: [...session.state.reasons],
    selected_view: session.state.selected_view,
  };
  try {
    return {
      evaluation,
      descriptor: session.rankingDescriptor(policy),
      error: null,
    };
  } catch (error) {
    return { evaluation, descriptor: null, error: String(error) };
  }
}
export interface WordResultRequest {
  owner_session: string;
  descriptor_binding: string;
  preparation_id: string;
  policy?: WordResultPolicy;
}
