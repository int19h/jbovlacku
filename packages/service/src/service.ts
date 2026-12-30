import {
  DEFAULT_SOURCE_URL,
  isAbortError,
  isPublicHttpsUrl,
} from "./inference.ts";
import { BackgroundSemanticIndexer } from "./semantic/background.ts";
import { languageTag } from "./language.ts";
import { prepareAdmissionRecords } from "./admission-records.ts";
import {
  collectRecent,
  isSubmissionAction,
  recentItem,
  reviewedByOthers,
  recentRequest,
  SERVER_NAME,
  submissionVisible,
  RetainedBodyError,
  type SubmissionFact,
} from "./submissions.ts";
import { eligibleSemanticSource } from "./semantic/source.ts";
import type { EmbeddingProfile } from "./semantic/types.ts";
import { SemanticError } from "./semantic/types.ts";
import {
  SemanticSearch,
  expectedAssociations,
  type SemanticOptions,
  type SearchContext,
} from "./semantic/search.ts";
import {
  projectSemanticRecord,
  semanticRecordKey,
  retainSemanticRecords,
  type StoredSemanticRecord,
} from "./semantic/storage.ts";
import {
  readVerifiedRecord,
  streamVerifiedRecords,
  retainVerifiedRecords,
  projectVerifiedRecord,
  verifiedRecordKey,
  compactRecord,
  type StoredVerifiedRecord,
} from "./verified-records.ts";
import {
  eventLoopTurn,
  PART_SIZE,
  runThrough,
  runWithTurns,
  Slices,
  type Parts,
} from "./event-loop.ts";
import {
  EvaluationWorkerLost,
  type EvaluationRuntime,
  type EvaluationSession,
} from "./evaluation.ts";
import {
  AssistanceService,
  AssistanceError,
  type AssistanceOptions,
  type ContextDefinition,
  type AssistRequest,
  type TypeDictionary,
} from "./assistance.ts";
import { nearbyQuery, rankNearby } from "./nearby.ts";
import {
  lexicalSearch,
  lexicalSearchAsync,
  previewRafsiByWord,
} from "./lexical-search.ts";
import { PatternError } from "../../search/src/index.ts";
import {
  checkpointBindingKey,
  type CheckpointBinding,
  type CheckpointStore,
  type ServiceCheckpoint,
} from "./checkpoint.ts";
import {
  buildPackages,
  canonicalManifestBytes,
  hasPackageSearchView,
  preparePackageSearch,
  rebasePackages,
  sameEffectiveDefinitions,
  sameSearchDefinitions,
  type MaterializedPackages,
  type PackageRecord,
  type PackageSplitLimits,
} from "./packages.ts";
import { claimCounts, collectWord, lojbanWordId, virtualTarget } from "./conversions.ts";
import { publicationsByWord, wordDefinitionCounter } from "./word-publications.ts";
import { identityFields, KeptIdentities } from "./kept-identities.ts";
import { KeptSearches } from "./kept-searches.ts";
import {
  authorSpelling,
  canonicalize,
  contentHash,
  prepareAdmission,
  prepareSelection,
  createEvaluationSession,
  restoreHostEvaluationSession,
  utf8,
  inspectHostStoredBody,
  interpretDefinition,
  isHttpsOrigin,
  actionKind,
  knownActionKind,
  stripAcuteAccents,
  virtualDefinitionId,
  wordId,
  STATE_EXPORT_VERSION,
  type AccountControlResponse,
  type Evaluation,
  type EvaluationRequest,
  type VirtualDescriptor,
  type PreparedAdmission,
} from "../../core/src/index.ts";
import {
  OPEN_WRITE_POLICY,
  WriteQueue,
  WriteRates,
  withoutRefusedBody,
  type WritePolicy,
  type WriteRateSetting,
} from "./write-gate.ts";
import {
  MemoryPartStore,
  SnapshotEvents,
  type SnapshotEvent,
  type ObjectStore,
  type PartStore,
  type Coordinator,
  type State,
  type Snapshot,
  type StateMetadata,
  type StoredEvent,
} from "./storage.ts";
const zeroView = `jve1:${"0".repeat(64)}`;
const idPattern = /^(sha256:|jve1:|jvw1:|ed25519:)[a-f0-9]{64}$/;
/** Admission requires canonical base64 of the full SSHSIG blob. Private fields reproduce its exact envelope. */
export function canonicalStoredEnvelope(
  id: string,
  event: Pick<StoredEvent, "header" | "signature">,
): string {
  return canonicalize(
    utf8(
      JSON.stringify({
        id,
        header: event.header,
        signature: btoa(String.fromCharCode(...event.signature)),
      }),
    ),
  );
}
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public event: string | null = null,
    public field: string | null = null,
    public retryAfter: number | null = null,
  ) {
    super(message);
  }
}
const jsonResponse = (
  body: string | Uint8Array<ArrayBuffer>,
  status = 200,
  headers: HeadersInit = {},
): Response =>
  new Response(body, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
const json = (
  value: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response => jsonResponse(JSON.stringify(value), status, headers);
const ACCOUNT_CONTROL_RESPONSE_BYTES = 16 * 1024 * 1024;
const sorted = (values: readonly string[]) => [...values].sort();
/** Whether a reader can get the body of a record from this server. */
const bodyStatus = (
  event: Pick<StoredEvent, "body_hash" | "header">,
  refused: ReadonlySet<string>,
  invalid = false,
): "none" | "present" | "missing" | "withheld" | "invalid" =>
  invalid
    ? "invalid"
    : event.body_hash
      ? "present"
      : !event.header.content
        ? "none"
        : refused.has(event.header.content.hash)
          ? "withheld"
          : "missing";
const compareBytes = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
};
const textEncoder = new TextEncoder();
const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const INV_P1 = textEncoder.encode('{"bodies":');
const INV_P2 = textEncoder.encode(',"events":');
const INV_P3 = textEncoder.encode(',"import_selections":');
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  let hex = "sha256:";
  for (let i = 0; i < 32; i++) hex += HEX[d[i]];
  return hex;
}
function lowerBound(items: readonly string[], target: string): number {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (items[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
function growBuffer(buf: Uint8Array, needed: number): Uint8Array {
  if (needed <= buf.byteLength) return buf;
  const next = new Uint8Array(
    Math.max(needed, buf.byteLength + Math.max(4096, buf.byteLength >>> 3)),
  );
  next.set(buf);
  return next;
}
function growInt32(arr: Int32Array, needed: number): Int32Array {
  if (needed <= arr.length) return arr;
  const next = new Int32Array(
    Math.max(needed, arr.length + Math.max(256, arr.length >>> 3)),
  );
  next.set(arr);
  return next;
}
function isSimpleAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c > 0x7e || c === 0x22 || c === 0x5c) return false;
  }
  return true;
}
function jsonEntryString(value: string): string {
  return isSimpleAscii(value)
    ? `"${value}",`
    : canonicalize(utf8(JSON.stringify(value))) + ",";
}
function jsonEntryBytes(value: string): Uint8Array {
  return textEncoder.encode(jsonEntryString(value));
}
class KeptByteList {
  constructor(
    private isJson: boolean,
    public ids: string[],
    private offsets: Int32Array,
    private lengths: Int32Array,
    private buf: Uint8Array,
    private len: number,
  ) {}
  static *create(isJson: boolean, sortedIds: readonly string[], encodeText: (id: string) => string): Parts<KeptByteList> {
    const count = sortedIds.length;
    if (isJson && !count) {
      const buf = new Uint8Array(64);
      buf[0] = 0x5b;
      buf[1] = 0x5d;
      return new KeptByteList(true, [], new Int32Array(64), new Int32Array(64), buf, 2);
    }
    const cap = count + Math.max(64, count >>> 3);
    const offsets = new Int32Array(cap);
    const lengths = new Int32Array(cap);
    let buf: Uint8Array = new Uint8Array(Math.max(256, count * (isJson ? 80 : 420)));
    let pos = isJson ? 1 : 0;
    if (isJson) buf[0] = 0x5b;
    for (let i = 0; i < count; i++) {
      if (i % PART_SIZE === 0) yield;
      const str = encodeText(sortedIds[i]);
      const maxBytes = str.length * 3;
      if (pos + maxBytes > buf.byteLength) buf = growBuffer(buf, pos + maxBytes);
      const { written } = textEncoder.encodeInto(str, buf.subarray(pos));
      offsets[i] = pos;
      lengths[i] = written;
      pos += written;
    }
    if (isJson) buf[pos - 1] = 0x5d;
    return new KeptByteList(isJson, [...sortedIds], offsets, lengths, buf, pos);
  }
  bytes(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
  private open() {
    if (this.isJson) {
      if (this.ids.length) this.buf[this.len - 1] = 0x2c;
      else this.len = 1;
    }
  }
  private close() {
    if (!this.isJson) return;
    this.buf[0] = 0x5b;
    if (!this.ids.length) {
      this.buf[1] = 0x5d;
      this.len = 2;
    } else this.buf[this.len - 1] = 0x5d;
  }
  upsert(id: string, entry: Uint8Array): () => void {
    const idx = lowerBound(this.ids, id);
    if (idx < this.ids.length && this.ids[idx] === id) {
      this.open();
      const old = this.buf.slice(this.offsets[idx], this.offsets[idx] + this.lengths[idx]);
      this.replaceRaw(idx, entry);
      this.close();
      return () => {
        this.open();
        this.replaceRaw(idx, old);
        this.close();
      };
    }
    this.open();
    this.insertRaw(idx, id, entry);
    this.close();
    return () => {
      this.open();
      this.deleteRaw(idx);
      this.close();
    };
  }
  remove(id: string): () => void {
    const idx = lowerBound(this.ids, id);
    if (idx >= this.ids.length || this.ids[idx] !== id) return () => {};
    this.open();
    const old = this.buf.slice(this.offsets[idx], this.offsets[idx] + this.lengths[idx]);
    this.deleteRaw(idx);
    this.close();
    return () => {
      this.open();
      this.insertRaw(idx, id, old);
      this.close();
    };
  }
  private insertRaw(idx: number, id: string, entry: Uint8Array) {
    const n = this.ids.length;
    const pos = idx < n ? this.offsets[idx] : this.len;
    const L = entry.byteLength;
    this.buf = growBuffer(this.buf, this.len + L);
    this.buf.copyWithin(pos + L, pos, this.len);
    this.buf.set(entry, pos);
    this.offsets = growInt32(this.offsets, n + 1);
    this.lengths = growInt32(this.lengths, n + 1);
    if (idx < n) {
      this.offsets.copyWithin(idx + 1, idx, n);
      this.lengths.copyWithin(idx + 1, idx, n);
    }
    this.offsets[idx] = pos;
    this.lengths[idx] = L;
    this.ids.splice(idx, 0, id);
    for (let i = idx + 1; i <= n; i++) this.offsets[i] += L;
    this.len += L;
  }
  private replaceRaw(idx: number, entry: Uint8Array) {
    const n = this.ids.length;
    const pos = this.offsets[idx], oldLen = this.lengths[idx], delta = entry.byteLength - oldLen;
    if (delta > 0) this.buf = growBuffer(this.buf, this.len + delta);
    if (delta !== 0) this.buf.copyWithin(pos + entry.byteLength, pos + oldLen, this.len);
    this.buf.set(entry, pos);
    this.lengths[idx] = entry.byteLength;
    if (delta !== 0) for (let i = idx + 1; i < n; i++) this.offsets[i] += delta;
    this.len += delta;
  }
  private deleteRaw(idx: number) {
    const n = this.ids.length;
    const start = this.offsets[idx], drop = this.lengths[idx];
    this.buf.copyWithin(start, start + drop, this.len);
    if (idx + 1 < n) {
      this.offsets.copyWithin(idx, idx + 1, n);
      this.lengths.copyWithin(idx, idx + 1, n);
    }
    this.ids.splice(idx, 1);
    for (let i = idx; i < n - 1; i++) this.offsets[i] -= drop;
    this.len -= drop;
  }
}
interface KeptAdmissionState {
  contentKey: symbol;
  envelopes: KeptByteList;
  eventIdsJson: KeptByteList;
  bodiesJson: KeptByteList;
  bodiesFrozen: readonly string[];
  bodyCounts: Map<string, number>;
  retainedBodySizes: Map<string, number>;
  /** Sum of the distinct retained body sizes, counted once per hash and size. */
  retainedBodyBytes: number;
  /** Canonical object size of each accepted selection, by hash. */
  selectionSizes: Map<string, number>;
  selectionBytes: number;
  missingBodyEvents: Map<string, Set<string>>;
  snapshotEvents: SnapshotEvents;
  inventoryScratch: Uint8Array;
}
import type { PatternScanner } from "../../search/src/pattern-scan.ts";
export interface ServiceOptions {
  patternScanner?: PatternScanner;
  assistance?: AssistanceOptions;
  semantic?: SemanticOptions;
  serverId: string;
  selectedView?: string;
  stateLimits?: EvaluationRequest["limits"];
  policyUrl: string;
  sourceUrl?: string;
  publicOrigin?: string;
  corsOrigins?: string[];
  parts?: PartStore;
  packageSplitLimits?: PackageSplitLimits;
  now?: () => number;
  asyncMaterialization?: boolean;
  evaluationRuntime?: EvaluationRuntime;
  checkpoints?: CheckpointStore;
  /** Minimum time between cache captures. The default is 60,000 ms. */
  checkpointIntervalMs?: number;
  coreVersion?: string;
  reportError?: (error: unknown) => void;
  reportSemanticStatus?: (message: string) => void;
  allowPrototypeBatch?: boolean;
  /** The local write policy. Without it, writes are open and no key is refused. */
  writePolicy?: () => WritePolicy;
  /** Window lengths for the HTTP write routes. Without them there are none. */
  writeRates?: WriteRateSetting;
  /** Monotonic milliseconds for the rate windows. Defaults to performance.now. */
  elapsed?: () => number;
  /** Canonical bytes the accepted inventory may reach. Unset means no quota. */
  storageQuotaBytes?: number;
  /**
   * Lower response bounds, for tests of the cut states. A value above the
   * documented bound is ignored, so the contract never widens.
   */
  limits?: Partial<
    Record<
      | "reviewers"
      | "profileClaims"
      | "recordBytes"
      | "wordInputBytes"
      | "rankingBaseBytes",
      number
    >
  >;
}
/** Encoded bytes of the ranking inputs in one word response. */
const WORD_INPUT_BYTES = 4 * 1024 * 1024;
/** Encoded bytes of a ranking base. */
const RANKING_BASE_BYTES = 16 * 1024 * 1024;
/** Reviewer details listed per score when a word request asks for them. */
const REVIEWER_LIMIT = 64;
/** Concurrent profile claims listed in an identity response. */
const PROFILE_CLAIM_LIMIT = 16;
/** Total encoded bytes of profile claim bodies in one identity response. */
const PROFILE_CLAIM_BYTES = 1048576;

/** Records transport page bounds. */
const RECORD_PAGE_LIMIT = 200;
const RECORD_PAGE_BYTES = 4194304;
/** Package parts stay available for 60 minutes after their last reference. */
const PART_RETENTION_MS = 60 * 60 * 1000;
export class DictionaryService {
  public parts: PartStore;
  private sourceUrl: string;
  private readonly servedViews: ReadonlySet<string>;
  private partReferences = new Map<string, number>();
  private cachedPackages = new Map<string, MaterializedPackages>();
  private now: () => number;
  /** Monotonic source for the rate windows. The wall clock can step back. */
  private elapsed: () => number;
  private writeQueue = new WriteQueue();
  private writeRates?: WriteRates;
  private assistance: AssistanceService;
  private semantic?: SemanticSearch;
  private backgroundSemantic?: BackgroundSemanticIndexer;
  startSemanticIndexing() {
    if (
      !this.semantic ||
      this.backgroundSemantic ||
      !this.options.semantic ||
      this.options.assistance?.provider?.baseUrl !==
        "https://openrouter.ai/api/v1" ||
      !this.options.assistance?.provider?.embedding
    )
      return;
    this.backgroundSemantic = new BackgroundSemanticIndexer({
      store: this.options.semantic.store,
      profile: this.options.semantic.profile,
      route: this.options.semantic.route,
      view: this.options.selectedView ?? zeroView,
      assistance: this.assistance,
      source: (profile, snapshot) => this.semanticSource(profile, snapshot),
      probe: (generation, profile, route) =>
        this.semantic!.probe(generation, profile, route),
      bindings: (snapshot) =>
        this.semanticBindings(snapshot, this.options.selectedView ?? zeroView),
      needed: async () =>
        (
          await this.semantic!.profiles(
            await this.semanticContext(
              await this.interpretedSnapshot(null),
              this.options.selectedView ?? zeroView,
            ),
          )
        ).some((profile) => profile.pending > 0),
      report: (error) => this.options.reportError?.(error),
      status: this.options.reportSemanticStatus,
    });
    this.backgroundSemantic.start();
  }
  async stopSemanticIndexing() {
    await this.backgroundSemantic?.close();
  }
  private async semanticContext(
    snapshot: Snapshot,
    view: string,
  ): Promise<SearchContext> {
    this.identifier(view, "jve1:");
    await this.requireView(snapshot, view);
    const evaluation = await this.evaluation(snapshot, view);
    return {
      snapshot,
      evaluation,
      retained: async () =>
        Boolean(await this.coordinator.getSnapshot(snapshot.snapshot)),
    };
  }
  /** Host diagnostics use the same binding calculation as search. */
  async semanticBindings(snapshot: string, view: string) {
    return expectedAssociations(
      await this.semanticContext(await this.interpretedSnapshot(snapshot), view),
    );
  }
  async drainSemanticQueries() {
    await this.semantic?.drain();
    await this.assistance.drainEmbeddingTransports();
  }
  /** Host-only indexing reads a completed snapshot. It adds no HTTP capability. */
  async semanticSource(
    profile: EmbeddingProfile,
    snapshotId: string | null = null,
    view = this.options.selectedView ?? zeroView,
  ) {
    const snapshot = await this.interpretedSnapshot(snapshotId);
    this.identifier(view, "jve1:");
    await this.requireView(snapshot, view);
    return eligibleSemanticSource(
      profile,
      snapshot,
      await this.evaluation(snapshot, view),
      this.coordinator,
      this.objects,
    );
  }
  constructor(
    public objects: ObjectStore,
    public coordinator: Coordinator,
    public options: ServiceOptions,
  ) {
    this.servedViews = new Set([options.selectedView ?? zeroView]);
    if (!SERVER_NAME.test(options.serverId))
      throw new Error(
        "JVC_SERVER_ID must be 1 to 128 characters from ASCII ! through ~.",
      );
    if (!isPublicHttpsUrl(options.policyUrl))
      throw new Error(
        "policyUrl must be an absolute HTTPS URL without credentials.",
      );
    this.sourceUrl = options.sourceUrl ?? DEFAULT_SOURCE_URL;
    if (!isPublicHttpsUrl(this.sourceUrl))
      throw new Error(
        "sourceUrl must be an absolute HTTPS URL without credentials.",
      );
    this.now = options.now ?? (() => Date.now());
    this.elapsed = options.elapsed ?? (() => performance.now());
    // Two disabled windows allocate no history at all.
    if (
      options.writeRates &&
      (options.writeRates.minute !== null || options.writeRates.day !== null)
    )
      this.writeRates = new WriteRates(options.writeRates);
    const rawParts = options.parts ?? new MemoryPartStore();
    this.parts = {
      get: (hash) => rawParts.get(hash),
      put: async (hash, bytes) => {
        this.touchPart(hash);
        await rawParts.put(hash, bytes);
        this.touchPart(hash);
      },
      delete: async (hash) => {
        await rawParts.delete(hash);
      },
      list: () => rawParts.list(),
      ...(rawParts.size
        ? { size: (hash: string) => rawParts.size!(hash) }
        : {}),
    };
    this.assistance = new AssistanceService(
      { now: this.now, ...options.assistance },
      options.serverId,
      async (events) => {
        const state = await coordinator.load();
        const definitions: ContextDefinition[] = [];
        for (const event of events) {
          const retained = state.events[event];
          if (!retained?.body_hash)
            throw new AssistanceError(
              404,
              "context",
              "A selected definition is unavailable.",
            );
          const [envelope, bytes] = await Promise.all([
            objects.get(retained.envelope_hash),
            objects.get(retained.body_hash),
          ]);
          if (!envelope || !bytes)
            throw new AssistanceError(
              404,
              "context",
              "A selected definition is unavailable.",
            );
          const header = JSON.parse(new TextDecoder().decode(envelope)).header;
          if (actionKind(header) !== "definition.publish")
            throw new AssistanceError(
              400,
              "context",
              "Context must name definition events.",
            );
          if (inspectHostStoredBody(header, bytes).availability !== "valid")
            throw new AssistanceError(
              404,
              "context",
              "A selected definition does not have a valid available body.",
            );
          definitions.push({
            event,
            body: interpretDefinition(
              JSON.parse(new TextDecoder().decode(bytes)),
            ),
          });
        }
        return definitions;
      },
      (request, context, signal) =>
        this.typeDictionary(request, context, signal),
    );
    if (options.semantic)
      this.semantic = new SemanticSearch(
        options.semantic,
        this.assistance,
        Boolean(options.assistance?.provider?.embedding) &&
          options.assistance?.provider?.baseUrl ===
            "https://openrouter.ai/api/v1",
        this.now,
      );
  }
  /** Replace lexical retrieval here when an available semantic route is disclosed. */
  private async typeDictionary(
    request: AssistRequest,
    context: ContextDefinition[],
    signal: AbortSignal,
  ): Promise<TypeDictionary> {
    const snapshot = await this.interpretedSnapshot(null);
    const packages = await this.packages(snapshot);
    const query_words = nearbyQuery(request.meaning);
    const entries = new Map(
      packages.entries.map((entry) => [entry.event, entry.word.spelling]),
    );
    const result: TypeDictionary = {
      snapshot: snapshot.snapshot,
      method: "none",
      query_words: [],
      related: [],
      entries,
    };
    if (packages.effectiveDefinitions === null || !packages.entries.length)
      return result;
    const view = this.options.selectedView ?? zeroView;
    const evaluation = await this.evaluation(snapshot, view);
    if (!evaluation.available) return result;
    const active = (event: string) => {
      const publication = evaluation.publications[event];
      return (
        publication?.eligible === "eligible" &&
        publication.status === "active" &&
        evaluation.receipts[event]?.interpretation === "effective"
      );
    };
    const byEvent = new Map(
      packages.entries.map((entry) => [entry.event, entry]),
    );
    const spelling = authorSpelling(request.current.spelling ?? "");
    const plainSpelling = spelling && stripAcuteAccents(spelling);
    signal.throwIfAborted();
    const searches = query_words.map((query) => {
      signal.throwIfAborted();
      return lexicalSearch(
        packages.entries,
        query,
        request.language,
        evaluation,
        false,
        undefined,
        packages.searchRafsi,
        { patterns: false },
      );
    });
    result.method = query_words.length || spelling ? "lexical" : "none";
    result.query_words = query_words;
    const relevance = (entry: (typeof packages.entries)[number]) => {
      const definition = entry.plain_text.toLocaleLowerCase("en");
      const glosses = entry.glosses.map((gloss) =>
        gloss.text.toLocaleLowerCase("en"),
      );
      return query_words.reduce(
        (score, query) =>
          score +
          (glosses.includes(query)
            ? 3
            : glosses.some((gloss) => gloss.startsWith(query))
              ? 2
              : definition.includes(query)
                ? 1
                : 0),
        0,
      );
    };
    const supplied = new Set(context.map((entry) => entry.event));
    const exactCandidates = spelling
      ? packages.entries.filter(
          (entry) =>
            stripAcuteAccents(entry.word.spelling) === plainSpelling &&
            entry.language === request.language &&
            active(entry.event) &&
            !supplied.has(entry.event),
        )
      : [];
    const editorial = new Map<string, number>();
    if (exactCandidates.length > 1) {
      const key = snapshot.snapshot + "|" + view;
      const session = this.sessions.get(key);
      if (session) {
        try {
          const ranking = await this.useSession(key, () =>
            session.rankWord(
              evaluation.publications[exactCandidates[0].event].word,
              undefined,
              undefined,
              signal,
            ),
          );
          for (const [index, layer] of (ranking.layers as string[][]).entries())
            for (const event of layer) editorial.set(event, index);
        } catch {
          result.ranking_failure = "resource_unavailable";
        }
      } else if (this.expectsRanking(key)) {
        result.ranking_failure = "resource_unavailable";
      }
    }
    const exact = exactCandidates
      .sort(
        (a, b) =>
          (editorial.get(a.event) ?? Infinity) -
            (editorial.get(b.event) ?? Infinity) ||
          relevance(b) - relevance(a) ||
          (a.event < b.event ? -1 : a.event > b.event ? 1 : 0),
      )
      .slice(0, 3);
    const append = (entry: (typeof packages.entries)[number]) => {
      const characters = Array.from(entry.plain_text);
      result.related.push({
        event: entry.event,
        word: entry.word.spelling,
        kind: (entry.classification as { kind: string }).kind,
        definition: characters.slice(0, 500).join(""),
        ...(characters.length > 500 ? { truncated: true as const } : {}),
      });
    };
    // Exact senses retain their separate definitions. Search words appear once.
    exact.forEach(append);
    const words = new Set(
      exact.map((entry) => evaluation.publications[entry.event].word),
    );
    for (const hit of rankNearby(searches)) {
      if (result.related.length === 30) break;
      const entry = byEvent.get(hit.preview.event)!;
      const identity = evaluation.publications[entry.event].word;
      if (supplied.has(entry.event) || words.has(identity)) continue;
      words.add(identity);
      append(entry);
    }
    return result;
  }
  private keptAdmission?: KeptAdmissionState;
  private admissionQueue: Promise<void> = Promise.resolve();
  private importSelections = new Map<string, string[]>();
  private sessionSnapshots = new Map<string, Snapshot>();
  private packageBases = new Map<
    string,
    { snapshot: string; changed: PackageRecord[] }
  >();
  private completed?: { snapshot: Snapshot; position: number };
  private keptIdentities = new KeptIdentities();
  private keptSearches = new KeptSearches();
  private snapshotPositions = new Map<string, number>();
  private snapshotRevisions = new Map<string, number>();
  private snapshotDeltas = new Map<
    string,
    { base: string | null; changed: string[] }
  >();
  private initialized?: Promise<void>;
  private pendingMaterialization?: Snapshot;
  private background?: Promise<void>;
  private backgroundError?: unknown;
  private evaluationStopping = false;
  private evaluationShutdown?: Promise<void>;
  private pendingCheckpoint?: {
    snapshot: Snapshot;
    position: number;
    packages: MaterializedPackages;
    exportAttempts?: number;
  };
  private checkpointJob?: Promise<void>;
  private checkpointTimer?: ReturnType<typeof setTimeout>;
  private checkpointDue = 0;
  private checkpointLastCapture = -Infinity;
  private checkpointFlushers = 0;
  private publication: Promise<void> = Promise.resolve();
  private metadata(): Promise<StateMetadata> {
    return this.coordinator.loadMetadata?.() ?? this.coordinator.load();
  }
  private async rememberSnapshotRevision(id: string, currentRevision?: number) {
    if (this.snapshotRevisions.has(id)) return;
    const revision =
      (await this.coordinator.getSnapshotRevision(id)) ?? currentRevision;
    if (revision !== undefined) this.snapshotRevisions.set(id, revision);
  }
  private rememberDelta(
    snapshot: string,
    base: string | null,
    changed: string[],
  ) {
    this.snapshotDeltas.set(snapshot, { base, changed });
    while (this.snapshotDeltas.size > 4)
      this.snapshotDeltas.delete(this.snapshotDeltas.keys().next().value!);
  }
  private binding(snapshot: Snapshot, position: number): CheckpointBinding {
    return {
      schema: 1,
      snapshot: snapshot.snapshot,
      logical_inventory: snapshot.logical_inventory,
      position,
      view: this.options.selectedView ?? zeroView,
      core_version: this.options.coreVersion ?? "",
      limits: this.options.stateLimits
        ? {
            ...(this.options.stateLimits.events !== undefined
              ? { events: this.options.stateLimits.events }
              : {}),
            ...(this.options.stateLimits.traversal !== undefined
              ? { traversal: this.options.stateLimits.traversal }
              : {}),
            ...(this.options.stateLimits.claim_depth !== undefined
              ? { claim_depth: this.options.stateLimits.claim_depth }
              : {}),
          }
        : null,
    };
  }
  initialize(): Promise<void> {
    return (this.initialized ??= (async () => {
      await this.coordinator.ensureDerivedFormat?.();
      await this.initializeCheckpoint();
      const { state } = await this.loadKeptState();
      if (state.snapshot) await this.coordinator.getSnapshot(state.snapshot);
    })());
  }
  private touchPart(hash: string, at = this.now()) {
    const previous = this.partReferences.get(hash);
    if (previous === undefined || at >= previous)
      this.partReferences.set(hash, at);
  }
  private touchPackageSet(pkgSet: MaterializedPackages, at = this.now()) {
    for (const pkg of [
      ...Object.values(pkgSet.packages),
      ...Object.values(pkgSet.packages2),
    ])
      for (const part of pkg.manifest.parts) this.touchPart(part.hash, at);
  }
  private async hasAllPackageParts(
    pkgSet: MaterializedPackages,
  ): Promise<boolean> {
    const checked = new Map<string, number>();
    for (const pkg of [
      ...Object.values(pkgSet.packages),
      ...Object.values(pkgSet.packages2),
    ])
      for (const part of pkg.manifest.parts) checked.set(part.hash, part.bytes);
    for (const [hash, expectedBytes] of checked) {
      const actualBytes = this.parts.size
        ? await this.parts.size(hash)
        : ((await this.parts.get(hash))?.byteLength ?? null);
      if (actualBytes !== expectedBytes) return false;
    }
    return true;
  }
  private rememberCachedPackages(
    snapshotId: string,
    pkgSet: MaterializedPackages,
  ) {
    if (this.packageCache.has(snapshotId)) {
      this.cachedPackages.set(snapshotId, pkgSet);
      this.touchPackageSet(pkgSet);
    }
  }
  private deleteCachedPackages(snapshotId: string) {
    this.packageCache.delete(snapshotId);
    this.cachedPackages.delete(snapshotId);
  }
  async collectParts(): Promise<void> {
    const now = this.now();
    const protectedParts = new Set<string>();
    for (const [snapshotId, pkgSet] of this.cachedPackages) {
      if (!this.packageCache.has(snapshotId)) {
        this.cachedPackages.delete(snapshotId);
        continue;
      }
      for (const pkg of [
        ...Object.values(pkgSet.packages),
        ...Object.values(pkgSet.packages2),
      ]) {
        for (const part of pkg.manifest.parts) {
          protectedParts.add(part.hash);
          this.touchPart(part.hash, now);
        }
      }
    }
    const stored = await this.parts.list();
    const storedSet = new Set(stored);
    for (const hash of stored) {
      if (protectedParts.has(hash)) continue;
      const lastReferenced = this.partReferences.get(hash);
      if (lastReferenced === undefined) {
        this.partReferences.set(hash, now);
        continue;
      }
      if (now - lastReferenced > PART_RETENTION_MS) {
        await this.parts.delete(hash);
        this.partReferences.delete(hash);
        storedSet.delete(hash);
      }
    }
    for (const [hash, lastReferenced] of this.partReferences) {
      if (
        !storedSet.has(hash) &&
        !protectedParts.has(hash) &&
        now - lastReferenced > PART_RETENTION_MS
      )
        this.partReferences.delete(hash);
    }
  }
  /** The turns between the long steps let a stop signal end the start. */
  private async initializeCheckpoint() {
    const startupAt = this.now();
    for (const hash of await this.parts.list()) this.touchPart(hash, startupAt);
    const metadata = await this.metadata();
    const id = metadata.materialized_snapshot ?? metadata.snapshot;
    await eventLoopTurn();
    if (id && this.options.checkpoints && this.options.coreVersion) {
      const currentBase = await this.coordinator.getSnapshot(id);
      let candidate = currentBase
        ? {
            snapshot: currentBase,
            binding: this.binding(
              currentBase,
              metadata.materialized_snapshot
                ? metadata.materialized_position
                : metadata.position,
            ),
            publiclyRetained: true,
          }
        : undefined;
      try {
        const pinned = await this.options.checkpoints.latestBinding?.();
        if (
          pinned &&
          pinned.schema === 1 &&
          pinned.position <= metadata.position &&
          pinned.view === (this.options.selectedView ?? zeroView) &&
          pinned.core_version === this.options.coreVersion &&
          checkpointBindingKey(pinned) ===
            checkpointBindingKey({
              ...pinned,
              limits: this.options.stateLimits ?? null,
            })
        ) {
          await eventLoopTurn();
          const publicSnapshot = await this.coordinator.getSnapshot(
            pinned.snapshot,
          );
          await eventLoopTurn();
          const base =
            publicSnapshot ??
            (await this.coordinator.getCheckpointSnapshot?.(pinned.snapshot));
          await eventLoopTurn();
          if (
            base &&
            base.snapshot === pinned.snapshot &&
            base.logical_inventory === pinned.logical_inventory
          ) {
            const current = (await this.current()).snapshot;
            const bodies = new Set(current.bodies);
            const selections = new Set(current.import_selections);
            if (
              base.events
                .sortedIds()
                .every((event) => current.events.has(event)) &&
              base.bodies.every((body) => bodies.has(body)) &&
              base.import_selections.every((selection) =>
                selections.has(selection),
              )
            )
              candidate = {
                snapshot: base,
                binding: pinned,
                publiclyRetained: publicSnapshot !== null,
              };
          }
        }
      } catch (error) {
        this.options.reportError?.(error);
      }
      if (candidate) {
        const { snapshot, binding, publiclyRetained } = candidate;
        const recoveredId = snapshot.snapshot;
        let recovered:
          | {
              session: EvaluationSession;
              payload: ServiceCheckpoint;
            }
          | undefined;
        try {
          await eventLoopTurn();
          const payload = await this.options.checkpoints.load(binding);
          if (payload) {
            if (
              !(payload.core instanceof Uint8Array) ||
              !Array.isArray(payload.packages?.entries)
            )
              throw new Error("The checkpoint payload is invalid.");
            for (const packages of [
              payload.packages.packages,
              payload.packages.packages2,
            ])
              if (
                !packages ||
                Object.values(packages).some(
                  (pkg) => pkg.manifest.snapshot !== recoveredId,
                )
              )
                throw new Error(
                  "The checkpoint packages name another snapshot.",
                );
            const snapshotIds = snapshot.events.sortedIds();
            const records: string[] = [];
            const packageRecords: PackageRecord[] = [];
            for await (const {
              value: id,
              result: record,
            } of streamVerifiedRecords(
              this.coordinator,
              this.objects,
              snapshot.events,
              snapshotIds,
            )) {
              const ev = snapshot.events.get(id)!;
              records.push(record.compact);
              const content = compactRecord(record).package;
              if (content)
                packageRecords.push({
                  ...content,
                  envelope_hash: ev.envelope_hash,
                  missing: false,
                });
            }
            const session = await (this.options.evaluationRuntime
              ? this.options.evaluationRuntime.restore(
                  payload.core,
                  JSON.stringify(binding),
                  records,
                )
              : restoreHostEvaluationSession(
                  payload.core,
                  JSON.stringify(binding),
                  records,
                ));
            try {
              const slices = new Slices();
              const effectiveDefinitions = this.packageDefinitionIds(
                session.state,
              );
              await slices.pause();
              const effectiveClaims = this.packageClaimIds(session.state);
              await slices.pause();
              const excludedClaims = this.packageExcludedClaimIds(session.state);
              await slices.pause();
              const searchDefinitions = await slices.run(
                this.searchDefinitionStatuses(session.state),
              );
              if (
                !payload.packages.searchRafsi ||
                !payload.packages.searchMeta ||
                !payload.packages.searchRafsiClaims ||
                !hasPackageSearchView(
                  payload.packages,
                  this.options.selectedView ?? zeroView,
                ) ||
                payload.packages.searchView !==
                  (this.options.selectedView ?? zeroView) ||
                !sameSearchDefinitions(
                  payload.packages.searchDefinitions,
                  searchDefinitions,
                ) ||
                !sameEffectiveDefinitions(
                  payload.packages.effectiveDefinitions,
                  effectiveDefinitions,
                ) ||
                !sameEffectiveDefinitions(
                  payload.packages.effectiveClaims,
                  effectiveClaims,
                ) ||
                !sameEffectiveDefinitions(
                  payload.packages.excludedClaims,
                  excludedClaims,
                ) ||
                !(await this.hasAllPackageParts(payload.packages))
              )
                payload.packages = await buildPackages(
                  snapshot,
                  this.objects,
                  packageRecords,
                  undefined,
                  true,
                  effectiveDefinitions,
                  undefined,
                  searchDefinitions,
                  this.options.selectedView ?? zeroView,
                  this.parts,
                  this.options.packageSplitLimits,
                  (hash) => this.touchPart(hash),
                  effectiveClaims,
                  excludedClaims,
                );
            } catch (error) {
              session.free();
              throw error;
            }
            this.packageRecords.set(recoveredId, packageRecords);
            recovered = { session, payload };
          }
        } catch (error) {
          this.options.reportError?.(error);
        }
        if (recovered) {
          const { session, payload } = recovered;
          const restoresMaterialized =
            publiclyRetained &&
            recoveredId === metadata.materialized_snapshot &&
            binding.position === metadata.materialized_position;
          try {
            await preparePackageSearch(payload.packages);
          } catch (error) {
            session.free();
            throw error;
          }
          const key = recoveredId + "|" + binding.view;
          this.sessions.set(key, session);
          this.sessionSnapshots.set(key, snapshot);
          this.evaluationCache.set(key, Promise.resolve(session.state));
          this.packageCache.set(recoveredId, Promise.resolve(payload.packages));
          this.rememberCachedPackages(recoveredId, payload.packages);
          if (restoresMaterialized) {
            const keepIdentities = await new Slices().run(
              this.keptIdentities.prepare(
                recoveredId,
                binding.view,
                session.state,
              ),
            );
            this.completed = { snapshot, position: binding.position };
            keepIdentities();
          }
          this.snapshotPositions.set(recoveredId, binding.position);
          // A private historical base must not inherit the current revision.
          await this.rememberSnapshotRevision(
            recoveredId,
            recoveredId === metadata.snapshot ? metadata.revision : undefined,
          );
          this.watchCompletedSession();
          if (this.options.asyncMaterialization)
            await this.prepareKeptState();
        }
      }
    }
    try {
      await this.collectParts();
    } catch (error) {
      this.options.reportError?.(error);
    }
    const latest = await this.metadata();
    if (
      this.options.asyncMaterialization &&
      // An offline load leaves accepted events without a snapshot pointer.
      (latest.snapshot || latest.position > 0) &&
      this.completed?.snapshot.snapshot !== latest.snapshot
    ) {
      await eventLoopTurn();
      const { snapshot } = await this.current();
      await eventLoopTurn();
      this.queueMaterialization(snapshot);
    }
  }
  /** Set while a build waits for a slot. Old pages then start no new work. */
  private buildWaiter: (() => void) | undefined;
  private canBuild({ snapshot }: Snapshot): boolean {
    const key = snapshot + "|" + (this.options.selectedView ?? zeroView);
    return (
      (this.packageCache.has(snapshot) ||
        (this.inFlightPackages.size < 2 &&
          (this.packageCache.size < 2 ||
            this.evictablePackages() !== undefined))) &&
      (this.evaluationCache.has(key) ||
        (this.inFlightEvaluations.size < 2 &&
          (this.evaluationCache.size < 2 ||
            this.evictableEvaluation() !== undefined)))
    );
  }
  private queueMaterialization(snapshot: Snapshot) {
    if (this.evaluationStopping) return;
    this.pendingMaterialization = snapshot;
    if (this.background) return;
    this.background = (async () => {
      let retried: string | undefined;
      while (this.pendingMaterialization && !this.evaluationStopping) {
        this.pendingMaterialization = undefined;
        let target: Snapshot | undefined;
        try {
          target = (await this.current()).snapshot;
          if (!this.canBuild(target)) {
            // A read of an old page holds the slot. Take the newest state after it.
            this.pendingMaterialization = target;
            await new Promise<void>((resolve) => (this.buildWaiter = resolve));
            continue;
          }
          this.buildWaiter = undefined;
          this.coordinator.protectSnapshot?.(target.snapshot);
          await this.materialize(target);
          this.backgroundError = undefined;
          const metadata = await this.metadata();
          if (
            metadata.snapshot &&
            this.completed?.snapshot.snapshot !== metadata.snapshot
          )
            this.pendingMaterialization = (await this.current()).snapshot;
        } catch (error) {
          this.backgroundError = error;
          this.options.reportError?.(error);
          if (
            error instanceof EvaluationWorkerLost &&
            target &&
            target.snapshot !== retried
          ) {
            retried = target.snapshot;
            this.pendingMaterialization ??= target;
          }
        }
      }
    })().finally(() => {
      this.background = undefined;
      this.buildWaiter = undefined;
      this.coordinator.protectSnapshot?.(null);
      if (this.pendingMaterialization && !this.evaluationStopping)
        this.queueMaterialization(this.pendingMaterialization);
    });
  }
  async flushMaterialization(): Promise<void> {
    await this.initialize();
    this.checkpointFlushers++;
    try {
      await this.flushCheckpoints();
      while (this.background) await this.background;
      await this.flushCheckpoints();
    } finally {
      this.checkpointFlushers--;
    }
    if (this.backgroundError) throw this.backgroundError;
  }
  /** Save the last completed state before the host stops its workers. */
  prepareEvaluationShutdown(): Promise<void> {
    this.evaluationStopping = true;
    this.buildWaiter?.();
    return (this.evaluationShutdown ??= (async () => {
      await this.initialize();
      await this.publication;
      this.checkpointFlushers++;
      try {
        await this.flushCheckpoints();
      } finally {
        this.checkpointFlushers--;
      }
    })());
  }
  private async flushCheckpoints() {
    if (this.checkpointTimer !== undefined) clearTimeout(this.checkpointTimer);
    this.checkpointTimer = undefined;
    while (this.checkpointJob || this.pendingCheckpoint) {
      if (!this.checkpointJob) this.drainCheckpoints();
      await this.checkpointJob;
    }
  }
  private saveCheckpoint(
    snapshot: Snapshot,
    position: number,
    packages: MaterializedPackages,
  ) {
    const session = this.sessions.get(
      snapshot.snapshot + "|" + (this.options.selectedView ?? zeroView),
    );
    if (!session || !this.options.checkpoints || !this.options.coreVersion)
      return;
    this.pendingCheckpoint = { snapshot, position, packages };
    this.scheduleCheckpoint(true);
  }
  private scheduleCheckpoint(reset = false) {
    if (!this.pendingCheckpoint) return;
    if (reset) this.checkpointDue = performance.now() + 100;
    const interval = this.options.checkpointIntervalMs ?? 60000;
    this.checkpointDue = Math.max(
      this.checkpointDue,
      this.checkpointLastCapture +
        (Number.isFinite(interval) ? Math.max(0, interval) : 60000),
    );
    if (this.checkpointTimer !== undefined) clearTimeout(this.checkpointTimer);
    this.checkpointTimer = undefined;
    if (this.checkpointJob) return;
    if (this.checkpointFlushers) {
      this.drainCheckpoints();
      return;
    }
    this.checkpointTimer = setTimeout(
      () => {
        this.checkpointTimer = undefined;
        this.drainCheckpoints();
      },
      Math.max(0, this.checkpointDue - performance.now()),
    );
    (this.checkpointTimer as unknown as { unref?: () => void }).unref?.();
  }
  private drainCheckpoints() {
    if (this.checkpointJob) return;
    this.checkpointJob = (async () => {
      while (this.pendingCheckpoint) {
        if (!this.checkpointFlushers && performance.now() < this.checkpointDue)
          break;
        const checkpoint = this.pendingCheckpoint;
        this.pendingCheckpoint = undefined;
        const session = this.sessions.get(
          checkpoint.snapshot.snapshot +
            "|" +
            (this.options.selectedView ?? zeroView),
        );
        if (!session) continue;
        const binding = this.binding(checkpoint.snapshot, checkpoint.position);
        // A failed export or save consumes the interval too.
        this.checkpointLastCapture = performance.now();
        try {
          const core = await this.useSession(
            checkpoint.snapshot.snapshot +
              "|" +
              (this.options.selectedView ?? zeroView),
            async () => {
              let core: Uint8Array;
              try {
                core = await session.checkpoint(JSON.stringify(binding), true);
              } catch (error) {
                // Retry a failed live export once, including during shutdown.
                if (
                  !this.pendingCheckpoint &&
                  session.isAvailable?.() !== false &&
                  (checkpoint.exportAttempts ?? 0) < 1
                )
                  this.pendingCheckpoint = {
                    ...checkpoint,
                    exportAttempts: (checkpoint.exportAttempts ?? 0) + 1,
                  };
                throw error;
              }
              return core;
            },
          );
          await this.options.checkpoints!.save(binding, {
            core,
            packages: checkpoint.packages,
          });
        } catch (error) {
          this.options.reportError?.(error);
        }
      }
    })().finally(() => {
      this.checkpointJob = undefined;
      if (this.pendingCheckpoint) this.scheduleCheckpoint();
    });
  }
  private async interpretedSnapshot(value: string | null): Promise<Snapshot> {
    if (!this.options.asyncMaterialization || value !== null)
      return this.snapshot(value);
    await this.initialize();
    if (this.backgroundError && !this.background)
      this.queueMaterialization((await this.current()).snapshot);
    if (this.completed) return this.completed.snapshot;
    const { snapshot } = await this.current();
    await this.materialize(snapshot);
    return snapshot;
  }
  /**
   * The snapshot of an HTTP read that needs an evaluation. A start can end
   * before the first evaluation does. Such a read then answers at once with
   * the answer of a start, or with the error that ended the last attempt.
   */
  private async readSnapshot(value: string | null): Promise<Snapshot> {
    if (this.options.asyncMaterialization) {
      await this.initialize();
      if (!this.completed) {
        if (!this.background) {
          const error = this.backgroundError;
          this.queueMaterialization((await this.current()).snapshot);
          if (error) throw error;
        }
        throw new ApiError(
          503,
          "starting",
          "The server is starting. Try again soon.",
          null,
          null,
          5,
        );
      }
    }
    return this.interpretedSnapshot(value);
  }
  private hashJson(value: unknown) {
    return contentHash(utf8(canonicalize(utf8(JSON.stringify(value)))));
  }
  private cursor(position: number) {
    return `${this.options.serverId}.${position}`;
  }
  private cursorPosition(value: string | null, state: State): number {
    if (value === null) return 0;
    const prefix = `${this.options.serverId}.`;
    if (!value.startsWith(prefix) || !/^\d+$/.test(value.slice(prefix.length)))
      throw new ApiError(
        400,
        "bad_cursor",
        "Cursor does not belong to this server.",
      );
    const n = Number(value.slice(prefix.length));
    if (
      !Number.isSafeInteger(n) ||
      n > state.position ||
      this.cursor(n) !== value
    )
      throw new ApiError(400, "bad_cursor", "Cursor is invalid.");
    return n;
  }
  private withAdmissionLock<T>(op: () => Promise<T>): Promise<T> {
    const next = this.admissionQueue.then(op, op);
    this.admissionQueue = next.then(() => {}, () => {});
    return next;
  }
  /** Builds the kept state before the first write needs it. */
  private async prepareKeptState(): Promise<void> {
    if (this.keptAdmission) return;
    await this.withAdmissionLock(async () => {
      if (!this.keptAdmission) await this.loadKeptState();
    });
  }
  /** Loads the state and its kept state, with turns between the parts. */
  private async loadKeptState(): Promise<{
    state: State;
    kept: KeptAdmissionState;
  }> {
    for (;;) {
      await eventLoopTurn();
      const state = await this.coordinator.load();
      const { contentKey } = this.coordinator;
      await eventLoopTurn();
      const kept =
        this.keptAdmission?.contentKey === contentKey
          ? this.keptAdmission
          : await runWithTurns(
              this.buildKeptState(
                state,
                contentKey,
                this.keptAdmission?.selectionSizes,
              ),
            );
      await this.learnSelectionSizes(state, kept);
      // The stored state can change during the turns.
      if (this.coordinator.contentKey !== contentKey) continue;
      this.keptAdmission = kept;
      return { state, kept };
    }
  }
  private ensureKeptState(state: State): KeptAdmissionState {
    if (this.keptAdmission?.contentKey === this.coordinator.contentKey)
      return this.keptAdmission;
    this.keptAdmission = runThrough(
      this.buildKeptState(
        state,
        this.coordinator.contentKey,
        this.keptAdmission?.selectionSizes,
      ),
    );
    return this.keptAdmission;
  }
  private *buildKeptState(
    state: State,
    contentKey: symbol,
    priorSelections?: Map<string, number>,
  ): Parts<KeptAdmissionState> {
    const ids = sorted(Object.keys(state.events));
    const envelopes = yield* KeptByteList.create(
      false,
      ids,
      (id) => canonicalStoredEnvelope(id, state.events[id]) + "\n",
    );
    const bodyCounts = new Map<string, number>();
    const retainedBodySizes = new Map<string, number>();
    let retainedBodyBytes = 0;
    const missingBodyEvents = new Map<string, Set<string>>();
    const snapshotEvents = yield* SnapshotEvents.fromStateEvents(state.events, ids);
    for (let i = 0; i < ids.length; i++) {
      if (i % PART_SIZE === 0) yield;
      const id = ids[i];
      const ev = state.events[id];
      if (ev.body_hash !== null) {
        bodyCounts.set(ev.body_hash, (bodyCounts.get(ev.body_hash) ?? 0) + 1);
        if (ev.header.content) {
          const k = `${ev.body_hash}|${ev.header.content.bytes}`;
          // Count each distinct body size once, in the pass that already runs.
          if (!retainedBodySizes.has(k))
            retainedBodyBytes += ev.header.content.bytes;
          retainedBodySizes.set(k, (retainedBodySizes.get(k) ?? 0) + 1);
        }
      }
      if (ev.header.content && ev.body_hash !== ev.header.content.hash) {
        const k = `${ev.header.content.hash}|${ev.header.content.bytes}`;
        let set = missingBodyEvents.get(k);
        if (!set) missingBodyEvents.set(k, (set = new Set()));
        set.add(id);
      }
    }
    yield;
    const sortedBodies = Object.freeze(sorted([...bodyCounts.keys()]));
    const eventIdsJson = yield* KeptByteList.create(true, ids, jsonEntryString);
    const bodiesJson = yield* KeptByteList.create(true, sortedBodies, jsonEntryString);
    const selectionSizes = priorSelections ?? new Map<string, number>();
    let selectionBytes = 0;
    for (const hash of state.selections)
      selectionBytes += selectionSizes.get(hash) ?? 0;
    return {
      contentKey,
      envelopes,
      eventIdsJson,
      bodiesJson,
      bodiesFrozen: sortedBodies,
      bodyCounts,
      retainedBodySizes,
      retainedBodyBytes,
      selectionSizes,
      selectionBytes,
      missingBodyEvents,
      snapshotEvents,
      inventoryScratch: new Uint8Array(0),
    };
  }
  private async stageSnapshot(
    kept: KeptAdmissionState,
    prevState: State,
    changedEvents: Record<string, StoredEvent>,
    nextSelections: string[],
    changedIds: readonly string[],
    known?: Map<string, string>,
    pendingSelection?: { hash: string; bytes: number },
  ): Promise<{
    snapshot: Snapshot;
    /** Canonical bytes of the accepted inventory after this staged change. */
    bytes: number;
    commit: () => void;
    rollback: () => void;
  }> {
    const undo: (() => void)[] = [];
    const bodyDeltas = new Map<string, number>();
    let nextSnapshotEvents = kept.snapshotEvents;
    let bodiesChanged = false;
    const rollback = () => {
      for (let i = undo.length - 1; i >= 0; i--) undo[i]();
    };
    try {
      if (changedIds.length > 0) {
        const eventChanges: [string, SnapshotEvent][] = [];
        for (const id of changedIds) {
          const prev = prevState.events[id], next = changedEvents[id];
          const { position: _p, ...rep } = next;
          eventChanges.push([id, rep]);
          if (!prev || prev.envelope_hash !== next.envelope_hash) {
            const line = known?.get(next.envelope_hash) ?? canonicalStoredEnvelope(id, next);
            undo.push(kept.envelopes.upsert(id, textEncoder.encode(line + "\n")));
            if (!prev) undo.push(kept.eventIdsJson.upsert(id, jsonEntryBytes(id)));
          }
          const pb = prev?.body_hash ?? null, nb = next.body_hash;
          if (pb !== nb) {
            if (pb !== null) bodyDeltas.set(pb, (bodyDeltas.get(pb) ?? 0) - 1);
            if (nb !== null) bodyDeltas.set(nb, (bodyDeltas.get(nb) ?? 0) + 1);
          }
        }
        nextSnapshotEvents = kept.snapshotEvents.withChanges(eventChanges);
        for (const [bh, delta] of bodyDeltas) {
          const oldCount = kept.bodyCounts.get(bh) ?? 0, newCount = oldCount + delta;
          if (oldCount === 0 && newCount > 0) {
            undo.push(kept.bodiesJson.upsert(bh, jsonEntryBytes(bh)));
            bodiesChanged = true;
          } else if (oldCount > 0 && newCount <= 0) {
            undo.push(kept.bodiesJson.remove(bh));
            bodiesChanged = true;
          }
        }
      }
      const selections = Object.freeze(sorted(nextSelections)) as string[];
      const selBytes = utf8(canonicalize(utf8(JSON.stringify(selections))));
      const bodiesBytes = kept.bodiesJson.bytes(), eventsBytes = kept.eventIdsJson.bytes();
      const invLen = INV_P1.byteLength + bodiesBytes.byteLength + INV_P2.byteLength + eventsBytes.byteLength + INV_P3.byteLength + selBytes.byteLength + 1;
      kept.inventoryScratch = growBuffer(kept.inventoryScratch, invLen);
      let pos = 0;
      for (const seg of [INV_P1, bodiesBytes, INV_P2, eventsBytes, INV_P3, selBytes]) {
        kept.inventoryScratch.set(seg, pos);
        pos += seg.byteLength;
      }
      kept.inventoryScratch[pos] = 0x7d;
      const invBytes = kept.inventoryScratch.subarray(0, invLen);
      const envBytes = kept.envelopes.bytes();
      const [eventsHash, bodiesHash, logical_inventory] = await Promise.all([
        sha256Hex(envBytes),
        sha256Hex(bodiesBytes),
        sha256Hex(invBytes),
      ]);
      const manifest = {
        version: 1 as const,
        events: { count: kept.envelopes.ids.length, hash: eventsHash },
        bodies: { count: kept.bodiesJson.ids.length, hash: bodiesHash },
        import_selections: { count: selections.length, hash: contentHash(selBytes) },
      };
      const manifestBytes = utf8(canonicalize(utf8(JSON.stringify(manifest))));
      const bodies = bodiesChanged ? (Object.freeze([...kept.bodiesJson.ids]) as string[]) : (kept.bodiesFrozen as string[]);
      const transitions = changedIds.map((id) => ({
        id,
        prev: prevState.events[id],
        next: changedEvents[id],
      }));
      // The quota counts the distinct objects of the accepted inventory only:
      // envelopes without their line feeds, each retained body size once, and
      // the selection objects. History, orphans and derived data stay out.
      const pendingBodies = new Map<string, number>();
      for (const { prev, next } of transitions) {
        const pr = prev?.body_hash && prev.header.content ? `${prev.body_hash}|${prev.header.content.bytes}` : null;
        const nr = next.body_hash && next.header.content ? `${next.body_hash}|${next.header.content.bytes}` : null;
        if (pr === nr) continue;
        if (pr) pendingBodies.set(pr, (pendingBodies.get(pr) ?? 0) - 1);
        if (nr) pendingBodies.set(nr, (pendingBodies.get(nr) ?? 0) + 1);
      }
      let bodyBytesDelta = 0;
      for (const [key, delta] of pendingBodies) {
        const old = kept.retainedBodySizes.get(key) ?? 0;
        const size = Number(key.slice(key.lastIndexOf("|") + 1));
        if (old === 0 && old + delta > 0) bodyBytesDelta += size;
        else if (old > 0 && old + delta <= 0) bodyBytesDelta -= size;
      }
      if (pendingSelection && !kept.selectionSizes.has(pendingSelection.hash)) {
        kept.selectionSizes.set(pendingSelection.hash, pendingSelection.bytes);
        undo.push(() => kept.selectionSizes.delete(pendingSelection.hash));
      }
      const selectionDelta = pendingSelection?.bytes ?? 0;
      // Staged now and taken back on rollback, so a refusal or a failed
      // commit leaves every field of the kept state as it was.
      kept.retainedBodyBytes += bodyBytesDelta;
      kept.selectionBytes += selectionDelta;
      undo.push(() => {
        kept.retainedBodyBytes -= bodyBytesDelta;
        kept.selectionBytes -= selectionDelta;
      });
      const bytes = this.keptBytes(kept);
      return {
        snapshot: {
          snapshot: contentHash(manifestBytes),
          logical_inventory,
          manifest,
          events: nextSnapshotEvents,
          bodies,
          import_selections: selections,
        },
        bytes,
        rollback,
        commit: () => {
          for (const [bh, delta] of bodyDeltas) {
            const c = (kept.bodyCounts.get(bh) ?? 0) + delta;
            if (c > 0) kept.bodyCounts.set(bh, c);
            else kept.bodyCounts.delete(bh);
          }
          for (const [key, delta] of pendingBodies) {
            const c = (kept.retainedBodySizes.get(key) ?? 0) + delta;
            if (c > 0) kept.retainedBodySizes.set(key, c);
            else kept.retainedBodySizes.delete(key);
          }
          for (const { id, prev, next } of transitions) {
            const pw = prev?.header.content && prev.body_hash !== prev.header.content.hash ? `${prev.header.content.hash}|${prev.header.content.bytes}` : null;
            const nw = next.header.content && next.body_hash !== next.header.content.hash ? `${next.header.content.hash}|${next.header.content.bytes}` : null;
            if (pw !== nw) {
              if (pw) {
                const set = kept.missingBodyEvents.get(pw);
                set?.delete(id);
                if (set && !set.size) kept.missingBodyEvents.delete(pw);
              }
              if (nw) {
                let set = kept.missingBodyEvents.get(nw);
                if (!set) kept.missingBodyEvents.set(nw, (set = new Set()));
                set.add(id);
              }
            }
          }
          kept.bodiesFrozen = bodies;
          kept.snapshotEvents = nextSnapshotEvents;
          kept.contentKey = this.coordinator.contentKey;
        },
      };
    } catch (error) {
      rollback();
      throw error;
    }
  }
  private packageCache = new Map<string, Promise<MaterializedPackages>>();
  private inFlightPackages = new Set<string>();
  private failedPackageEvaluations = new Set<string>();
  private packageRecords = new Map<string, PackageRecord[]>();
  private prunePackageRecords() {
    const retained = new Set([
      ...this.packageCache.keys(),
      ...this.inFlightPackages,
      ...[...this.sessions.keys()].map((key) => key.split("|")[0]),
    ]);
    for (const snapshot of this.packageRecords.keys())
      if (!retained.has(snapshot)) {
        this.packageRecords.delete(snapshot);
        this.packageBases.delete(snapshot);
      }
  }
  /** A package build uses only the evaluation of its snapshot in this view. */
  private usedByPackageBuild(key: string): boolean {
    const [snapshot, view] = key.split("|");
    return (
      view === (this.options.selectedView ?? zeroView) &&
      this.inFlightPackages.has(snapshot)
    );
  }
  private evictablePackages(): string | undefined {
    return [...this.packageCache.keys()].find(
      (key) =>
        !this.inFlightPackages.has(key) &&
        key !== this.completed?.snapshot.snapshot,
    );
  }
  private packages(snapshot: Snapshot): Promise<MaterializedPackages> {
    const cached = this.packageCache.get(snapshot.snapshot);
    if (cached) return cached;
    if (this.inFlightPackages.size >= 2 || this.buildWaiter)
      return Promise.reject(
        new ApiError(
          503,
          "resource_unavailable",
          "Two snapshot package builds are already in progress.",
        ),
      );
    if (this.packageCache.size >= 2) {
      const evicted = this.evictablePackages();
      if (evicted === undefined)
        return Promise.reject(
          new ApiError(
            503,
            "resource_unavailable",
            "Materialized packages occupy the available cache slots.",
          ),
        );
      this.deleteCachedPackages(evicted);
      this.prunePackageRecords();
    }
    this.inFlightPackages.add(snapshot.snapshot);
    const key =
      snapshot.snapshot + "|" + (this.options.selectedView ?? zeroView);
    this.failedPackageEvaluations.delete(key);
    if (this.retiredSessions.has(key) && !this.sessions.has(key)) {
      this.retiredSessions.delete(key);
      this.evaluationCache.delete(key);
    }
    let previous: MaterializedPackages | undefined;
    const pending = this.evaluation(snapshot)
      .then(async (evaluation) => {
        // After a stop, nothing can publish the result of this work.
        const slices = new Slices(() => {
          if (this.evaluationStopping)
            throw new Error("The package build stopped with the server.");
        });
        const effectiveDefinitions = this.packageDefinitionIds(evaluation);
        await slices.pause();
        const effectiveClaims = this.packageClaimIds(evaluation);
        await slices.pause();
        const excludedClaims = this.packageExcludedClaimIds(evaluation);
        await slices.pause();
        const searchDefinitions = await slices.run(
          this.searchDefinitionStatuses(evaluation),
        );
        const base = this.packageBases.get(snapshot.snapshot);
        previous = base
          ? await this.packageCache.get(base.snapshot)
          : undefined;
        if (
          previous &&
          base &&
          !base.changed.length &&
          previous.searchView === (this.options.selectedView ?? zeroView) &&
          sameSearchDefinitions(previous.searchDefinitions, searchDefinitions) &&
          sameEffectiveDefinitions(
            previous.effectiveDefinitions,
            effectiveDefinitions,
          ) &&
          sameEffectiveDefinitions(previous.effectiveClaims, effectiveClaims) &&
          sameEffectiveDefinitions(previous.excludedClaims, excludedClaims) &&
          (await this.hasAllPackageParts(previous))
        ) {
          this.touchPackageSet(previous);
          return rebasePackages(previous, snapshot.snapshot);
        }
        return buildPackages(
          snapshot,
          this.objects,
          this.packageRecords.get(snapshot.snapshot),
          previous && base ? { previous, changed: base.changed } : undefined,
          true,
          effectiveDefinitions,
          undefined,
          searchDefinitions,
          this.options.selectedView ?? zeroView,
          this.parts,
          this.options.packageSplitLimits,
          (hash) => this.touchPart(hash),
          effectiveClaims,
          excludedClaims,
          slices,
        );
      })
      .then(async (built) => {
        this.rememberCachedPackages(snapshot.snapshot, built);
        await this.publishPackages(snapshot, built);
        return built;
      });
    this.packageCache.set(snapshot.snapshot, pending);
    pending.then(
      () => {
        this.inFlightPackages.delete(snapshot.snapshot);
        this.buildWaiter?.();
        this.retireSupersededSessions();
      },
      () => {
        this.inFlightPackages.delete(snapshot.snapshot);
        this.buildWaiter?.();
        if (this.packageCache.get(snapshot.snapshot) === pending) {
          this.deleteCachedPackages(snapshot.snapshot);
          // A failed publication no longer protects its unpublished result.
          // Ordinary eviction still waits for active session calls to finish.
          if (
            this.completed?.snapshot.snapshot !== snapshot.snapshot &&
            this.evaluationCache.has(key)
          )
            this.failedPackageEvaluations.add(key);
        }
        this.prunePackageRecords();
      },
    );
    return pending;
  }
  private async publishPackages(
    snapshot: Snapshot,
    built: MaterializedPackages,
  ): Promise<void> {
    const publish = this.publication.then(async () => {
      if (this.evaluationStopping) return;
      // Beside a queue, each finished build that is newer becomes current.
      // Otherwise only a build of the newest state does.
      const queued = this.options.asyncMaterialization;
      const captured = this.snapshotPositions.get(snapshot.snapshot);
      const revision = async (id: string | null) =>
        (id ? await this.coordinator.getSnapshotRevision(id) : null) ?? -1;
      const publishable = async (metadata: StateMetadata) =>
        metadata.snapshot === snapshot.snapshot ||
        (queued &&
          captured !== undefined &&
          (await revision(snapshot.snapshot)) >
            (await revision(metadata.materialized_snapshot)));
      if (!(await publishable(await this.metadata()))) return;
      const view = this.options.selectedView ?? zeroView;
      // The build used this state. A missing one starts no evaluation here.
      const evaluation = await this.evaluationCache
        .get(snapshot.snapshot + "|" + view)
        ?.catch(() => undefined);
      const keepIdentities =
        evaluation &&
        (await new Slices().run(
          this.keptIdentities.prepare(snapshot.snapshot, view, evaluation),
        ));
      if (this.evaluationStopping) return;
      let completed = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const metadata = await this.metadata();
        if (!(await publishable(metadata))) break;
        const position =
          metadata.snapshot === snapshot.snapshot
            ? metadata.position
            : captured!;
        let published = metadata.materialized_snapshot === snapshot.snapshot;
        if (!published && this.coordinator.markMaterialized)
          published = await this.coordinator.markMaterialized(
            snapshot.snapshot,
            position,
          );
        else if (!published) {
          const state = await this.coordinator.load();
          if (state.revision !== metadata.revision) continue;
          const next = {
            ...state,
            revision: state.revision + 1,
            materialized_position: position,
            materialized_snapshot: snapshot.snapshot,
          };
          published = await this.coordinator.compareAndSwap(
            state.revision,
            next,
            undefined,
            [],
          );
        }
        if (published) {
          this.completed = { snapshot, position };
          keepIdentities?.();
          this.snapshotPositions.set(snapshot.snapshot, position);
          completed = true;
          try {
            this.saveCheckpoint(snapshot, position, built);
          } catch (error) {
            this.options.reportError?.(error);
          }
          this.retireSupersededSessions();
          this.watchCompletedSession();
          try {
            await this.collectParts();
          } catch (error) {
            this.options.reportError?.(error);
          }
          break;
        }
      }
      if (!completed && (await this.metadata()).snapshot === snapshot.snapshot)
        throw new ApiError(503, "busy", "Materialization publication is busy.");
    });
    this.publication = publish.catch(() => {});
    await publish;
  }
  /** Packages of a restored checkpoint are cached before their publication. */
  private async materialize(snapshot: Snapshot): Promise<void> {
    const built = await this.packages(snapshot);
    if (this.completed?.snapshot.snapshot !== snapshot.snapshot)
      await this.publishPackages(snapshot, built);
  }
  private *searchDefinitionStatuses(
    evaluation: Evaluation,
  ): Parts<Record<string, "active" | "retired">> {
    const publications = Object.values(evaluation.publications);
    // This walk also prepares the word reads.
    publicationsByWord(evaluation.publications, publications);
    const statuses: Record<string, "active" | "retired"> = {};
    for (const { id, kind, eligible, status } of publications) {
      yield;
      if (
        kind === "definition.publish" &&
        eligible === "eligible" &&
        evaluation.receipts[id]?.interpretation === "effective"
      )
        statuses[id] = status === "active" ? "active" : "retired";
    }
    return statuses;
  }
  private packageDefinitionIds(evaluation: Evaluation): string[] | null {
    return this.packagePublicationIds(evaluation, "definition.publish");
  }
  private packageClaimIds(evaluation: Evaluation): string[] | null {
    return this.packagePublicationIds(evaluation, "rafsi.publish");
  }
  /** Excluded rafsi claims, for the missing-evidence question apart from counting. */
  private packageExcludedClaimIds(evaluation: Evaluation): string[] | null {
    if (evaluation.reasons.includes("resource_unavailable")) return null;
    return sorted(
      Object.keys(evaluation.publications).filter(
        (id) =>
          evaluation.publications[id].kind === "rafsi.publish" &&
          evaluation.receipts[id]?.reasons.includes("outside_retained_history"),
      ),
    );
  }
  /** A publication counts under one condition: an effective receipt. */
  private packagePublicationIds(
    evaluation: Evaluation,
    kind: "definition.publish" | "rafsi.publish",
  ): string[] | null {
    if (evaluation.reasons.includes("resource_unavailable")) return null;
    // A missing selected view does not invalidate graph and body receipts.
    return sorted(
      Object.keys(evaluation.publications).filter(
        (id) =>
          evaluation.publications[id].kind === kind && claimCounts(evaluation, id),
      ),
    );
  }
  private requirePackageReceipts(packages: MaterializedPackages): void {
    if (packages.effectiveDefinitions === null)
      throw new ApiError(
        503,
        "resource_unavailable",
        "The service cannot evaluate publication receipts.",
      );
  }
  private language(value: string | null): string {
    if (!languageTag(value))
      throw new ApiError(400, "language", "Definition language is invalid.");
    return value;
  }
  private async current(alreadyLocked = false): Promise<{
    state: StateMetadata;
    snapshot: Snapshot;
  }> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const metadata = await this.metadata();
      if (metadata.snapshot) {
        const cached = await this.coordinator.getSnapshot(metadata.snapshot);
        if (cached) {
          this.snapshotPositions.set(cached.snapshot, metadata.position);
          await this.rememberSnapshotRevision(
            cached.snapshot,
            metadata.revision,
          );
          return { state: metadata, snapshot: cached };
        }
        // Another writer may expire the pointer between these two reads.
        if ((await this.metadata()).revision !== metadata.revision) continue;
      }
      const publishInitial = async () => {
        const { state, kept } = await this.loadKeptState();
        const next = { ...state, revision: state.revision + 1 };
        const staged = await this.stageSnapshot(kept, state, state.events, state.selections, []);
        let committed = false;
        try {
          await eventLoopTurn();
          if (state.snapshot && state.snapshot !== staged.snapshot.snapshot)
            throw new ApiError(
              503,
              "storage_unavailable",
              "Stored inventory does not match the current snapshot pointer.",
            );
          next.snapshot = staged.snapshot.snapshot;
          next.snapshots = sorted([...state.snapshots, staged.snapshot.snapshot]);
          committed = await this.coordinator.compareAndSwap(
            state.revision,
            next,
            staged.snapshot,
            state.snapshot === null ? undefined : [],
          );
          if (committed) {
            staged.commit();
            this.snapshotRevisions.set(staged.snapshot.snapshot, next.revision);
            return { state: next, snapshot: staged.snapshot };
          }
          return null;
        } finally {
          if (!committed) staged.rollback();
        }
      };
      const published = alreadyLocked
        ? await publishInitial()
        : await this.withAdmissionLock(publishInitial);
      if (published) return published;
    }
    throw new ApiError(503, "busy", "Snapshot publication is busy.");
  }
  private async snapshot(
    value: string | null,
    memoryOnly = false,
  ): Promise<Snapshot> {
    if (value === null) return (await this.current()).snapshot;
    this.identifier(value, "sha256:");
    let cached = await this.coordinator.getSnapshot(value, memoryOnly);
    if (!cached && !memoryOnly && (await this.metadata()).snapshot === value)
      cached = (await this.current()).snapshot;
    if (!cached || cached.snapshot !== value)
      throw new ApiError(
        410,
        "snapshot_expired",
        "Snapshot is not published or retained.",
      );
    await this.rememberSnapshotRevision(cached.snapshot);
    return cached;
  }
  private identifier(value: string, prefix: string) {
    if (!value.startsWith(prefix) || !idPattern.test(value))
      throw new ApiError(400, "identifier", "Identifier is invalid.");
  }
  private readView(value: string | null, offered?: ReadonlySet<string>): string {
    const view = value ?? this.options.selectedView ?? zeroView;
    this.identifier(view, "jve1:");
    if (offered && !offered.has(view))
      throw new ApiError(
        503,
        "resource_unavailable",
        "This server does not offer that view.",
        view,
        "view",
      );
    return view;
  }
  private async requireView(snapshot: Snapshot, view: string): Promise<void> {
    const event = snapshot.events.get(view);
    if (!event || actionKind(event.header) !== "view.publish")
      throw new ApiError(
        404,
        "view_unavailable",
        "Requested view is not retained in this snapshot.",
        view,
      );
    if (event.body_hash === null)
      throw new ApiError(
        422,
        "view_unavailable",
        "Requested view body is unavailable.",
        view,
      );
    const record = compactRecord(
      await readVerifiedRecord(this.coordinator, this.objects, view, event),
    );
    if (!record.action_valid || record.body_status !== "present")
      throw new ApiError(
        422,
        "view_unavailable",
        "Requested view does not satisfy version 1 rules.",
        view,
      );
  }

  private evaluationCache = new Map<string, Promise<Evaluation>>();
  private inFlightEvaluations = new Set<string>();
  // A pinned read can outlive both its retired session and its cache entry.
  // A worker under repair still has a live evaluation entry.
  private expectsRanking(key: string) {
    return this.evaluationCache.has(key) && !this.retiredSessions.has(key);
  }
  private sessionUses = new Map<string, number>();
  private sessions = new Map<string, EvaluationSession>();
  private retiredSessions = new Set<string>();
  private sessionRepairs = new Map<string, Promise<void>>();
  private retireSupersededSessions() {
    if (!this.options.evaluationRuntime || !this.completed) return;
    const configured = this.options.selectedView ?? zeroView;
    const current = this.completed.snapshot.snapshot + "|" + configured;
    this.retiredSessions.delete(current);
    for (const key of this.sessions.keys())
      if (
        key !== current &&
        key.endsWith("|" + configured) &&
        !this.inFlightEvaluations.has(key) &&
        !this.usedByPackageBuild(key)
      )
        this.retiredSessions.add(key);
    this.releaseRetiredSessions();
  }
  private releaseRetiredSessions() {
    this.buildWaiter?.();
    this.retiredSessions.delete(
      this.completed?.snapshot.snapshot +
        "|" +
        (this.options.selectedView ?? zeroView),
    );
    for (const key of this.retiredSessions) {
      if (
        this.sessionUses.has(key) ||
        this.inFlightEvaluations.has(key) ||
        this.usedByPackageBuild(key)
      )
        continue;
      this.sessions.get(key)?.free();
      this.sessions.delete(key);
      this.sessionSnapshots.delete(key);
      // Keep completed results until ordinary cache eviction needs their slot.
      if (!this.evaluationCache.has(key)) this.retiredSessions.delete(key);
    }
    this.prunePackageRecords();
  }
  private watchCompletedSession() {
    const snapshot = this.completed?.snapshot;
    if (!snapshot) return;
    const view = this.options.selectedView ?? zeroView;
    const key = snapshot.snapshot + "|" + view;
    const session = this.sessions.get(key);
    if (!session?.onLoss) return;
    const repair = () => {
      if (
        this.completed?.snapshot === snapshot &&
        this.sessions.get(key) === session
      )
        this.repairSession(snapshot, view);
    };
    session.onLoss(repair);
    if (session.isAvailable?.() === false) repair();
  }
  private repairSession(snapshot: Snapshot, view: string) {
    const key = snapshot.snapshot + "|" + view;
    if (
      this.evaluationStopping ||
      this.sessionRepairs.has(key) ||
      this.inFlightEvaluations.has(key) ||
      this.inFlightEvaluations.size >= 2
    )
      return;
    this.sessions.get(key)?.free();
    this.sessions.delete(key);
    this.sessionSnapshots.delete(key);
    const retained = this.evaluationCache.get(key);
    this.inFlightEvaluations.add(key);
    const owns = () =>
      !this.evaluationStopping && this.evaluationCache.get(key) === retained;
    const repair = (async () => {
      if (
        this.options.checkpoints &&
        this.options.coreVersion &&
        view === (this.options.selectedView ?? zeroView)
      ) {
        const position = this.snapshotPositions.get(snapshot.snapshot);
        if (position !== undefined) {
          const binding = this.binding(snapshot, position);
          try {
            const payload = await this.options.checkpoints.load(binding);
            if (payload) {
              const records: string[] = [];
              for await (const { result: record } of streamVerifiedRecords(
                this.coordinator,
                this.objects,
                snapshot.events,
                snapshot.events.sortedIds(),
              ))
                records.push(record.compact);
              const session = await (this.options.evaluationRuntime
                ? this.options.evaluationRuntime.restore(
                    payload.core,
                    JSON.stringify(binding),
                    records,
                  )
                : restoreHostEvaluationSession(
                    payload.core,
                    JSON.stringify(binding),
                    records,
                  ));
              if (owns()) {
                this.sessions.set(key, session);
                this.sessionSnapshots.set(key, snapshot);
                this.evaluationCache.set(key, Promise.resolve(session.state));
              } else session.free();
              return;
            }
          } catch (error) {
            this.options.reportError?.(error);
          }
        }
      }
      const state = await this.computeEvaluation(snapshot, view, owns);
      if (owns()) this.evaluationCache.set(key, Promise.resolve(state));
    })()
      .catch((error) => {
        this.options.reportError?.(error);
      })
      .finally(() => {
        this.inFlightEvaluations.delete(key);
        this.buildWaiter?.();
        this.sessionRepairs.delete(key);
        this.retireSupersededSessions();
        this.watchCompletedSession();
      });
    this.sessionRepairs.set(key, repair);
  }
  private async useSession<T>(
    key: string,
    operation: () => T | Promise<T>,
  ): Promise<T> {
    this.sessionUses.set(key, (this.sessionUses.get(key) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const remaining = this.sessionUses.get(key)! - 1;
      if (remaining) this.sessionUses.set(key, remaining);
      else this.sessionUses.delete(key);
      this.releaseRetiredSessions();
    }
  }
  /** Computed at the first use. An entry goes away with its session. */
  private rankingBases = new WeakMap<
    EvaluationSession,
    Promise<{ id: string; text: string | null }>
  >();
  /** The text is null when the base exceeds its byte limit. */
  private rankingBase(session: EvaluationSession) {
    let base = this.rankingBases.get(session);
    if (!base) {
      base = (async () => {
        const text = await session.rankingBase();
        if (typeof text !== "string") return text;
        const bytes = utf8(text);
        return {
          id: contentHash(bytes),
          text:
            bytes.byteLength >
            this.bound("rankingBaseBytes", RANKING_BASE_BYTES)
              ? null
              : text,
        };
      })();
      this.rankingBases.set(session, base);
      base.catch(() => this.rankingBases.delete(session));
    }
    return base;
  }
  /** The public inputs of a local ranking of one word, or null above the byte limit. */
  private async rankingInputs(
    session: EvaluationSession,
    snapshot: Snapshot,
    projection: ReturnType<EvaluationSession["rankingInputs"]>,
  ) {
    const { version, ...inputs } = await projection;
    const value = {
      version,
      base: (await this.rankingBase(session)).id,
      logical_inventory: snapshot.logical_inventory,
      ...inputs,
    };
    return utf8(JSON.stringify(value)).byteLength >
      this.bound("wordInputBytes", WORD_INPUT_BYTES)
      ? null
      : value;
  }
  private evictableEvaluation(protectedKey?: string): string | undefined {
    const current =
      this.completed?.snapshot.snapshot +
      "|" +
      (this.options.selectedView ?? zeroView);
    return [...this.evaluationCache.keys()].find(
      (candidate) =>
        !this.inFlightEvaluations.has(candidate) &&
        !this.sessionUses.has(candidate) &&
        !this.usedByPackageBuild(candidate) &&
        candidate !== current &&
        candidate !== protectedKey,
    );
  }
  private evaluation(
    snapshot: Snapshot,
    view = this.options.selectedView ?? zeroView,
  ): Promise<Evaluation> {
    const key = snapshot.snapshot + "|" + view;
    const cached = this.evaluationCache.get(key);
    if (cached) {
      if (
        this.retiredSessions.has(key) ||
        (this.sessions.has(key) &&
          this.sessions.get(key)!.isAvailable?.() !== false) ||
        this.inFlightEvaluations.has(key)
      )
        return cached;
      // Node repairs the current worker on loss. Local runtimes can lack notifications.
      if (!this.sessions.get(key)?.onLoss) this.repairSession(snapshot, view);
      return cached;
    }
    if (this.inFlightEvaluations.size >= 2 || this.buildWaiter)
      return Promise.reject(
        new ApiError(
          503,
          "resource_unavailable",
          "Two snapshot evaluations are already in progress.",
        ),
      );
    if (this.evaluationCache.size >= 2) {
      const configured = this.options.selectedView ?? zeroView;
      const protectedKey = [...this.evaluationCache.keys()]
        .filter(
          (candidate) =>
            candidate.endsWith("|" + configured) &&
            !this.failedPackageEvaluations.has(candidate),
        )
        // Late bodies change snapshots without advancing event positions.
        // Durable revisions keep historical reads from gaining newer protection.
        .sort(
          (left, right) =>
            (this.snapshotRevisions.get(left.split("|")[0]) ?? -1) -
              (this.snapshotRevisions.get(right.split("|")[0]) ?? -1) ||
            (left < right ? -1 : left > right ? 1 : 0),
        )
        .at(-1);
      const evicted = this.evictableEvaluation(
        view === configured ? undefined : protectedKey,
      );
      if (evicted === undefined)
        return Promise.reject(
          new ApiError(
            503,
            "resource_unavailable",
            "Configured view evaluations occupy the available cache slots.",
          ),
        );
      this.evaluationCache.delete(evicted);
      this.failedPackageEvaluations.delete(evicted);
      this.retiredSessions.delete(evicted);
      this.sessions.get(evicted)?.free();
      this.sessions.delete(evicted);
      this.sessionSnapshots.delete(evicted);
      this.prunePackageRecords();
    }
    this.inFlightEvaluations.add(key);
    let result: Promise<Evaluation>;
    result = this.computeEvaluation(
      snapshot,
      view,
      () =>
        !this.evaluationStopping && this.evaluationCache.get(key) === result,
    );
    this.evaluationCache.set(key, result);
    result.then(
      () => {
        this.inFlightEvaluations.delete(key);
        this.buildWaiter?.();
        this.watchCompletedSession();
      },
      () => {
        this.inFlightEvaluations.delete(key);
        this.buildWaiter?.();
        if (this.evaluationCache.get(key) === result) {
          this.evaluationCache.delete(key);
          this.failedPackageEvaluations.delete(key);
          this.retiredSessions.delete(key);
        }
        this.watchCompletedSession();
      },
    );
    return result;
  }
  private async computeEvaluation(
    snapshot: Snapshot,
    view = this.options.selectedView ?? zeroView,
    ownsEntry: () => boolean = () => true,
  ): Promise<Evaluation> {
    const selections: Record<string, string[]> = {};
    for (const hash of snapshot.import_selections) {
      const cached = this.importSelections.get(hash);
      if (cached) {
        selections[hash] = cached;
        continue;
      }
      const raw = await this.objects.get(hash);
      if (raw) {
        selections[hash] = prepareSelection(raw).ids;
        this.importSelections.set(hash, selections[hash]);
      }
    }
    const options = {
      selected_view: view,
      import_selections: selections,
      limits: this.options.stateLimits,
    };
    const baseEntry = [...this.sessions.entries()]
      .reverse()
      .find(
        ([key, session]) =>
          this.sessionSnapshots.has(key) && session.isAvailable?.() !== false,
      );
    const baseSnapshot = baseEntry
      ? this.sessionSnapshots.get(baseEntry[0])
      : undefined;
    // Keep the immutable array if the source cache is pruned during the fork.
    const baseRecords =
      (baseSnapshot
        ? this.packageRecords.get(baseSnapshot.snapshot)
        : undefined) ?? [];
    const builder = await (baseEntry
      ? this.useSession(baseEntry[0], () => baseEntry[1].fork(options))
      : this.options.evaluationRuntime
        ? this.options.evaluationRuntime.create(options)
        : createEvaluationSession(options));
    try {
      let packageRecords: Map<string, PackageRecord> | undefined;
      const mutableRecords = () => {
        if (!packageRecords) {
          packageRecords = new Map();
          for (const record of baseRecords)
            packageRecords.set(record.id, record);
        }
        return packageRecords;
      };
      const changedPackages: PackageRecord[] = [];
      const hint = this.snapshotDeltas.get(snapshot.snapshot);
      const exactHint = baseSnapshot && hint?.base === baseSnapshot.snapshot;
      if (baseSnapshot && !exactHint)
        for (const id of baseSnapshot.events.sortedIds())
          if (!snapshot.events.has(id)) {
            await builder.removeRecord(id);
            if (
              ["definition.publish", "rafsi.publish"].includes(
                String(actionKind(baseSnapshot.events.get(id)!.header)),
              )
            ) {
              const records = mutableRecords();
              const old = records.get(id);
              if (old) changedPackages.push(old);
              records.delete(id);
            }
          }
      const changedIds = exactHint
        ? sorted(hint.changed)
        : snapshot.events.sortedIds().filter((id) => {
            const previous = baseSnapshot?.events.get(id);
            const next = snapshot.events.get(id)!;
            return (
              !previous ||
              previous.envelope_hash !== next.envelope_hash ||
              previous.body_hash !== next.body_hash
            );
          });
      for await (const { value: id, result: retained } of streamVerifiedRecords(
        this.coordinator,
        this.objects,
        snapshot.events,
        changedIds,
      )) {
        const event = snapshot.events.get(id)!;
        const record = await builder.addHostVerifiedRecord(retained.compact);
        if (
          record ||
          ["definition.publish", "rafsi.publish"].includes(
            String(actionKind(baseSnapshot?.events.get(id)?.header ?? {})),
          )
        ) {
          const records = mutableRecords();
          const old = records.get(id);
          if (old) changedPackages.push(old);
          records.delete(id);
          if (record) {
            const prepared: PackageRecord = {
              ...record,
              envelope_hash: event.envelope_hash,
              missing: false,
            };
            records.set(id, prepared);
            changedPackages.push(prepared);
          }
        }
      }
      const session = await builder.finish();
      const state = session.state;
      if (ownsEntry()) {
        this.sessions.set(snapshot.snapshot + "|" + view, session);
        this.sessionSnapshots.set(snapshot.snapshot + "|" + view, snapshot);
        if (!this.packageRecords.has(snapshot.snapshot))
          this.packageRecords.set(
            snapshot.snapshot,
            packageRecords
              ? [...packageRecords.values()].sort((a, b) =>
                  a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
                )
              : baseRecords,
          );
        if (baseSnapshot && baseSnapshot.snapshot !== snapshot.snapshot)
          this.packageBases.set(snapshot.snapshot, {
            snapshot: baseSnapshot.snapshot,
            changed: changedPackages,
          });
        if (!baseSnapshot && this.options.asyncMaterialization)
          await this.prepareKeptState();
      } else session.free();
      return state;
    } finally {
      builder.free();
    }
  }
  private async receipt(
    id: string,
    admission = "accepted",
    snapshot?: Snapshot,
    acceptedPosition?: number,
  ) {
    snapshot ??= (await this.current()).snapshot;
    const event = snapshot.events.get(id);
    if (!event) throw new ApiError(404, "missing", "Event is unavailable.", id);
    let derived: Evaluation["receipts"][string] | undefined;
    let ignoredSafe: string[] | undefined;
    let reasons = ["evaluation_unavailable"];
    let bodyInvalid = false;
    let receiptSnapshot: string | null = snapshot.snapshot;
    if (this.options.asyncMaterialization) {
      await this.initialize();
      if (this.backgroundError && !this.background)
        this.queueMaterialization(snapshot);
      const complete = this.completed;
      const previous = complete?.snapshot.events.get(id);
      if (
        previous?.envelope_hash === event.envelope_hash &&
        previous?.body_hash === event.body_hash
      ) {
        receiptSnapshot = complete!.snapshot.snapshot;
        let state: Evaluation | undefined;
        try {
          state = await this.evaluation(complete!.snapshot);
        } catch (error) {
          if (
            !(error instanceof ApiError) ||
            error.code !== "resource_unavailable"
          )
            throw error;
          reasons = ["evaluation_resource_unavailable"];
        }
        derived = state?.receipts[id];
        ignoredSafe = state?.lifecycle.ignored_safe[id];
      } else {
        receiptSnapshot = null;
        reasons = ["index_lag", "evaluation_pending"];
      }
      if (!derived) {
        if (event.body_hash) {
          bodyInvalid =
            compactRecord(
              await readVerifiedRecord(
                this.coordinator,
                this.objects,
                id,
                event,
              ),
            ).body_status === "invalid";
        }
      }
    } else
      try {
        const state = await this.evaluation(snapshot);
        derived = state.receipts[id];
        ignoredSafe = state.lifecycle.ignored_safe[id];
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          error.code !== "resource_unavailable"
        )
          throw error;
        // Acceptance is durable even when interpretation must wait for a cache slot.
        reasons = ["evaluation_resource_unavailable"];
        if (event.body_hash) {
          bodyInvalid =
            compactRecord(
              await readVerifiedRecord(
                this.coordinator,
                this.objects,
                id,
                event,
              ),
            ).body_status === "invalid";
        }
      }
    return {
      id,
      admission,
      interpretation: derived?.interpretation ?? "unavailable",
      body_status: bodyStatus(
        event,
        this.writePolicy().refusedBodies,
        bodyInvalid || derived?.body.startsWith("invalid:"),
      ),
      cursor: this.cursor(
        acceptedPosition ?? (await this.coordinator.load()).events[id].position,
      ),
      snapshot: receiptSnapshot,
      view: this.options.selectedView ?? zeroView,
      reasons: derived?.reasons ?? reasons,
      ...(ignoredSafe ? { ignored_safe: ignoredSafe } : {}),
      envelope_hash: event.envelope_hash,
      body_hash: event.body_hash,
    };
  }
  /** The batch cap, shared by the offline and the HTTP batch routes. */
  private batchLength(count: number): void {
    if (count < 1 || count > 3000)
      throw new ApiError(
        413,
        "size",
        "Batch must contain 1 through 3000 events.",
      );
  }
  private writePolicy(): WritePolicy {
    return this.options.writePolicy?.() ?? OPEN_WRITE_POLICY;
  }
  /** The public server accepts only kinds the one core catalog knows. */
  private checkKnownKinds(prepared: readonly PreparedAdmission[]): void {
    for (const p of prepared)
      if (!knownActionKind(actionKind(p.header)))
        throw new ApiError(
          422,
          "unknown_kind",
          "This server does not accept this action kind.",
          p.id,
          "/envelope/header/action/kind",
        );
  }
  /** The accepted inventory bytes now, from the kept state. */
  private keptBytes(kept: KeptAdmissionState): number {
    return (
      kept.envelopes.bytes().byteLength -
      kept.envelopes.ids.length +
      kept.retainedBodyBytes +
      kept.selectionBytes
    );
  }
  /** Refuse growth past the quota only. Equality and no growth always pass. */
  private checkQuota(currentBytes: number, nextBytes: number): void {
    const quota = this.options.storageQuotaBytes;
    if (quota === undefined) return;
    if (nextBytes > quota && nextBytes > currentBytes)
      throw new ApiError(
        503,
        "storage_quota",
        "This server has no room for more records at the moment. The browser sends the record again later.",
        null,
        null,
        3600,
      );
  }
  /** Read the canonical size of each accepted selection once, under the lock. */
  private async learnSelectionSizes(
    state: State,
    kept: KeptAdmissionState,
  ): Promise<void> {
    for (const hash of state.selections) {
      if (kept.selectionSizes.has(hash)) continue;
      const raw = await this.objects.get(hash);
      const size = raw?.byteLength ?? 0;
      kept.selectionSizes.set(hash, size);
      kept.selectionBytes += size;
    }
  }
  /** One rate slot, or the refusal that names the scope and the wait. */
  private takeRate(scope: "key" | "network", id: string): void {
    if (!this.writeRates) return;
    const decision = this.writeRates.take(scope, id, this.elapsed());
    if (decision.kind === "ok") return;
    if (decision.kind === "capacity")
      throw new ApiError(503, "busy", "Admission is busy.", null, null, 60);
    throw new ApiError(
      429,
      "write_limit",
      `This ${decision.scope} reached the limit of ${decision.limit} records each ${decision.period} on this server. The browser sends the record again later.`,
      null,
      null,
      decision.retryAfter,
    );
  }
  /** The stop and the refused keys, for one event or a whole batch. */
  private checkWritePolicy(prepared: readonly PreparedAdmission[]): void {
    const policy = this.writePolicy();
    if (policy.writes === "stopped")
      throw new ApiError(
        503,
        "writes_stopped",
        "This server does not accept new records at the moment. The browser sends the record again later.",
        null,
        null,
        300,
      );
    for (const p of prepared)
      if (policy.refusedKeys.has(p.header.issuer))
        throw new ApiError(
          403,
          "admission_refused",
          "This server does not accept records from this key.",
          p.id,
        );
  }
  /** One active place and 64 waiting places, released on every exit. */
  private async queued<T>(op: () => Promise<T>): Promise<T> {
    const release = await this.writeQueue.enter();
    if (!release)
      throw new ApiError(
        503,
        "busy",
        "Admission is busy.",
        null,
        null,
        1,
      );
    try {
      return await op();
    } finally {
      release();
    }
  }
  /** The HTTP single-event route. Direct admission stays independent. */
  private async httpEvent(
    request: Request,
    network: string,
  ): Promise<Response> {
    this.checkWritePolicy([]);
    this.takeRate("network", network);
    const prepared = prepareAdmission(await this.requestBytes(request));
    this.checkKnownKinds([prepared]);
    this.checkWritePolicy([prepared]);
    this.takeRate("key", prepared.header.issuer);
    const { outcome } = await this.queued(() =>
      this.admitPrepared([prepared], true, true),
    );
    const [receipt] = await this.receiptsFor([prepared], outcome);
    return json(receipt, receipt.admission === "accepted" ? 201 : 200);
  }
  async admit(bytes: Uint8Array, recordSubmissions = false): Promise<Response> {
    const result = await this.admitMany([bytes], recordSubmissions);
    return json(
      result.receipts[0],
      result.receipts[0].admission === "accepted" ? 201 : 200,
    );
  }
  async admitMany(requests: Uint8Array[], recordSubmissions = false) {
    this.batchLength(requests.length);
    const { prepared, outcome } = await this.admitPrepared(
      requests.map(prepareAdmission),
      false,
      recordSubmissions,
    );
    return {
      snapshot: outcome.snapshot.snapshot,
      receipts: await this.receiptsFor(prepared, outcome),
    };
  }
  /** Store prepared records and commit them. Only the HTTP routes gate this. */
  private async admitPrepared(
    prepared: PreparedAdmission[],
    gated: boolean,
    recordSubmissions = false,
  ) {
    if (this.options.asyncMaterialization) await this.initialize();
    if (gated) this.checkWritePolicy(prepared);
    const dropRefused = () => {
      const { refusedBodies } = this.writePolicy();
      prepared = prepared.map((p) => withoutRefusedBody(p, refusedBodies));
    };
    dropRefused();
    const projections = new Map<string, StoredVerifiedRecord>();
    const semanticProjections = new Map<string, StoredSemanticRecord>();
    const preparedEnvelopes = new Map<string, string>();
    for (const p of prepared) {
      const record = projectVerifiedRecord(
        p.id,
        {
          envelope_hash: p.envelope_hash,
          body_hash: p.body === null ? null : p.header.content!.hash,
        },
        utf8(p.envelope),
        p.body === null ? undefined : utf8(p.body),
      );
      projections.set(verifiedRecordKey(record), record);
      const semantic = projectSemanticRecord(
        p.id,
        record,
        utf8(p.envelope),
        p.body === null ? undefined : utf8(p.body),
      );
      semanticProjections.set(semanticRecordKey(semantic), semantic);
      await this.objects.put(p.envelope_hash, utf8(p.envelope));
      preparedEnvelopes.set(p.envelope_hash, p.envelope);
      if (p.body !== null)
        await this.objects.put(p.header.content!.hash, utf8(p.body));
    }
    const outcome = await this.withAdmissionLock(async () => {
      for (let attempt = 0; attempt < 20; attempt++) {
        if (gated) this.checkWritePolicy(prepared);
        // A rule can come between the upload and this lock.
        dropRefused();
        const state = await this.coordinator.load();
        const kept = this.ensureKeptState(state);
        const overrides = new Map<string, StoredEvent>();
        const batchBodies = new Set<string>();
        const batchWaiters = new Map<string, Set<string>>();
        const appended: { position: number; id: string }[] = [];
        const submissions: SubmissionFact[] = [];
        let nextPosition = state.position;
        const admissions: string[] = [];
        let changed = false;
        const changedIds = new Set<string>();
        for (const p of prepared) {
          const old = overrides.get(p.id) ?? state.events[p.id];
          if (
            old &&
            canonicalize(utf8(JSON.stringify(old.header))) !==
              canonicalize(utf8(JSON.stringify(p.header)))
          )
            throw new ApiError(
              409,
              "collision",
              "Event ID names different headers.",
              p.id,
            );
          const preferred =
            !old || compareBytes(p.signature_bytes, old.signature) < 0;
          const desc = p.header.content;
          const dKey = desc ? `${desc.hash}|${desc.bytes}` : null;
          const sharedBody =
            desc &&
            dKey &&
            ((kept.retainedBodySizes.get(dKey) ?? 0) > 0 ||
              batchBodies.has(dKey))
              ? desc.hash
              : null;
          const bodyHash =
            p.body !== null
              ? p.header.content!.hash
              : (old?.body_hash ?? sharedBody);
          admissions.push(old ? "duplicate" : "accepted");
          if (!old || preferred || old.body_hash !== bodyHash) {
            changed = true;
            changedIds.add(p.id);
            if (!old) {
              appended.push({ position: ++nextPosition, id: p.id });
              if (recordSubmissions && isSubmissionAction(p.header, p.action_valid))
                submissions.push({
                  event: p.id,
                  admitted_at: this.now(),
                  server: this.options.serverId,
                });
            }
            overrides.set(p.id, {
              envelope_hash: preferred ? p.envelope_hash : old.envelope_hash,
              body_hash: bodyHash,
              header: p.header,
              signature: preferred ? p.signature_bytes : old.signature,
              position: old?.position ?? nextPosition,
            });
            if (desc && dKey) {
              if (bodyHash === desc.hash) {
                batchBodies.add(dKey);
                batchWaiters.get(dKey)?.delete(p.id);
              } else {
                let w = batchWaiters.get(dKey);
                if (!w) batchWaiters.set(dKey, (w = new Set()));
                w.add(p.id);
              }
            }
          }
          if (p.body !== null) {
            const fh = p.header.content!.hash,
              fk = `${fh}|${p.header.content!.bytes}`;
            batchBodies.add(fk);
            for (const id of new Set([
              ...(kept.missingBodyEvents.get(fk) ?? []),
              ...(batchWaiters.get(fk) ?? []),
            ])) {
              const ret = overrides.get(id) ?? state.events[id];
              if (
                ret?.header.content?.hash === fh &&
                ret.header.content.bytes === p.header.content!.bytes &&
                ret.body_hash !== fh
              ) {
                overrides.set(id, { ...ret, body_hash: fh });
                changedIds.add(id);
                changed = true;
              }
            }
            batchWaiters.delete(fk);
          }
        }
        if (!changed) {
          const snapshot = (await this.current(true)).snapshot;
          return {
            snapshot,
            admissions,
            positions: prepared.map((p) => state.events[p.id].position),
          };
        }
        const changedRecord = Object.fromEntries(overrides);
        const changedList = [...changedIds];
        const { verifiedRecords: verified, semanticRecords } =
          await prepareAdmissionRecords(
            this.objects,
            changedRecord,
            changedIds,
            projections,
            semanticProjections,
          );
        const beforeBytes = this.keptBytes(kept);
        const staged = await this.stageSnapshot(
          kept,
          state,
          changedRecord,
          state.selections,
          changedList,
          preparedEnvelopes,
        );
        let committed = false;
        try {
          if (gated) this.checkQuota(beforeBytes, staged.bytes);
          const { snapshot } = staged;
          const nextRevision = state.revision + 1;
          const committedState = await this.coordinator.applyAdmission(
            state.revision,
            {
              revision: nextRevision,
              position: nextPosition,
              snapshot: snapshot.snapshot,
              materialized_position: state.materialized_position,
              materialized_snapshot: state.materialized_snapshot,
            },
            changedRecord,
            appended,
            snapshot,
            verified,
            semanticRecords,
            submissions,
          );
          committed = committedState !== null;
          if (committed && committedState) {
            staged.commit();
            // Both maps name a published snapshot only after the commit, so a
            // failed attempt leaves no trace in either one.
            this.snapshotPositions.set(snapshot.snapshot, nextPosition);
            this.snapshotRevisions.set(snapshot.snapshot, nextRevision);
            if (!this.coordinator.saveVerifiedRecords)
              await retainVerifiedRecords(this.coordinator, verified);
            if (!this.coordinator.saveSemanticRecords)
              await retainSemanticRecords(this.coordinator, semanticRecords);
            this.rememberDelta(snapshot.snapshot, state.snapshot, changedList);
            if (this.options.asyncMaterialization)
              this.queueMaterialization(snapshot);
            return {
              snapshot,
              admissions,
              positions: prepared.map(
                (p) => (overrides.get(p.id) ?? state.events[p.id]).position,
              ),
            };
          }
        } finally {
          if (!committed) staged.rollback();
        }
      }
      throw new ApiError(503, "busy", "Admission is busy.");
    });
    return { prepared, outcome };
  }
  /** Building a receipt can wait for an evaluation, so it runs outside the queue. */
  private async receiptsFor(
    prepared: readonly PreparedAdmission[],
    outcome: {
      snapshot: Snapshot;
      admissions: string[];
      positions: number[];
    },
  ) {
    return Promise.all(
      prepared.map((p, i) =>
        this.receipt(p.id, outcome.admissions[i], outcome.snapshot, outcome.positions[i]),
      ),
    );
  }
  /** A configured bound, never above the documented one. */
  private bound(
    name: keyof NonNullable<ServiceOptions["limits"]>,
    documented: number,
  ): number {
    const configured = this.options.limits?.[name];
    return Number.isSafeInteger(configured) && configured! >= 1
      ? Math.min(configured!, documented)
      : documented;
  }
  private limit(url: URL, max = 1000): number {
    const raw = url.searchParams.get("limit");
    if (raw === null) return Math.min(200, max);
    if (!/^[1-9]\d*$/.test(raw))
      throw new ApiError(400, "limit", "Limit must be a positive integer.");
    const value = Number(raw);
    if (value > max)
      throw new ApiError(400, "limit", `Limit must not exceed ${max}.`);
    return value;
  }
  private afterEventId(url: URL, ids: readonly string[]): number {
    const after = url.searchParams.get("after");
    if (after === null) return 0;
    this.identifier(after, "jve1:");
    const index = lowerBound(ids, after);
    return ids[index] === after ? index + 1 : index;
  }
  private async acceptedEnvelopePage(
    url: URL,
    identity: string,
  ): Promise<Response> {
    const pin = url.searchParams.get("snapshot");
    if (pin === null)
      throw new ApiError(400, "snapshot", "Envelope pages require a snapshot.");
    const snapshot = await this.snapshot(pin, true);
    const ids = snapshot.events.issuerIds(identity);
    const start = this.afterEventId(url, ids);
    const end = Math.min(ids.length, start + Math.min(this.limit(url), 128));
    const prefix =
      JSON.stringify({
        snapshot: snapshot.snapshot,
        identity,
        history: "accepted",
      }).slice(0, -1) + ',"envelopes":[';
    const suffix = '],"next":';
    // The framing is ASCII. Count the UTF-8 bytes of each envelope and comma.
    let size = prefix.length + suffix.length + 1;
    const envelopes: string[] = [];
    let index = start;
    for (; index < end; index++) {
      const id = ids[index];
      const envelope = canonicalStoredEnvelope(id, snapshot.events.get(id)!);
      const added =
        textEncoder.encode(envelope).length + (envelopes.length ? 1 : 0);
      const cursorBytes = index + 1 < ids.length ? id.length + 2 : 4;
      if (envelopes.length && size + added + cursorBytes > 512 * 1024) break;
      size += added;
      envelopes.push(envelope);
    }
    const next = index < ids.length ? ids[index - 1] : null;
    return jsonResponse(
      prefix + envelopes.join(",") + suffix + JSON.stringify(next) + "}",
    );
  }
  private async requestBytes(
    request: Request,
    max = 1024 * 1024,
    expectedContentType = "application/json",
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (
      request.headers.has("content-encoding") &&
      request.headers.get("content-encoding") !== "identity"
    )
      throw new ApiError(
        400,
        "encoding",
        "Compressed request bodies are not supported.",
      );
    const contentType = request.headers.get("content-type")?.split(";")[0];
    if (contentType !== expectedContentType)
      throw new ApiError(400, "content_type", `Use ${expectedContentType}.`);
    if (Number(request.headers.get("content-length")) > max)
      throw new ApiError(413, "size", "Request exceeds the byte limit.");
    const reader = request.body?.getReader();
    if (!reader)
      throw new ApiError(400, "transport", "Request body is missing.");
    const abort = () => {
      void reader
        .cancel(signal?.aborted ? signal.reason : request.signal.reason)
        .catch(() => {});
    };
    request.signal.addEventListener("abort", abort, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      if (signal?.aborted) {
        abort();
        throw signal.reason;
      }
      if (request.signal.aborted) {
        abort();
        throw request.signal.reason;
      }
      for (;;) {
        let done: boolean;
        let value: Uint8Array | undefined;
        try {
          ({ done, value } = await reader.read());
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (request.signal.aborted) throw request.signal.reason;
          throw error;
        }
        if (signal?.aborted) throw signal.reason;
        if (request.signal.aborted) throw request.signal.reason;
        if (done) break;
        length += value!.length;
        if (length > max) {
          void reader.cancel().catch(() => {});
          throw new ApiError(413, "size", "Request exceeds the byte limit.");
        }
        chunks.push(value!);
      }
      const result = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
      }
      return result;
    } finally {
      request.signal.removeEventListener("abort", abort);
      signal?.removeEventListener("abort", abort);
      reader.releaseLock();
    }
  }
  fetch(request: Request, network = "local"): Promise<Response> {
    return this.respond(request, network, this.servedViews);
  }
  /** For local fixtures that compare views. Public adapters use fetch. */
  fetchLocal(request: Request, network = "local"): Promise<Response> {
    return this.respond(request, network);
  }
  private async respond(
    request: Request,
    network: string,
    offered?: ReadonlySet<string>,
  ): Promise<Response> {
    const origin = request.headers.get("origin");
    let response: Response;
    try {
      if (
        origin &&
        origin !== new URL(request.url).origin &&
        origin !== this.options.publicOrigin &&
        !(this.options.corsOrigins ?? []).includes(origin)
      ) {
        throw new ApiError(403, "origin", "Origin is not permitted.");
      }
      response = await this.route(request, network, offered);
    } catch (error) {
      if (
        error instanceof ApiError ||
        error instanceof PatternError ||
        error instanceof AssistanceError ||
        error instanceof SemanticError
      )
        response = json(
          {
            code: error.code,
            message: error.message,
            event: error instanceof ApiError ? error.event : null,
            field: error instanceof ApiError ? error.field : null,
          },
          error.status,
          error instanceof ApiError && error.retryAfter !== null
            ? { "Retry-After": String(error.retryAfter) }
            : error instanceof PatternError && error.code === "search_busy"
              ? { "Retry-After": "1" }
              : (error instanceof AssistanceError ||
                    error instanceof SemanticError) &&
                  typeof error.retryAfterMs === "number" &&
                  Number.isFinite(error.retryAfterMs) &&
                  error.retryAfterMs > 0
                ? {
                    "Retry-After": String(
                      Math.max(1, Math.ceil(error.retryAfterMs / 1000)),
                    ),
                  }
                : {},
        );
      else if (isAbortError(request.signal, error))
        response = json(
          {
            code: "request_canceled",
            message: "The request was canceled.",
            event: null,
            field: null,
          },
          499,
        );
      else {
        let detail: { code?: string; message?: string } = {};
        try {
          detail = JSON.parse(String(error));
        } catch {}
        if (!detail.code) this.options.reportError?.(error);
        const code = detail.code ?? "service_unavailable";
        response = json(
          {
            code,
            message:
              detail.message ?? "Service could not complete this request.",
            event: null,
            field: code === "body_shape" ? "body" : null,
          },
          code === "size"
            ? 413
            : detail.code
              ? code === "transport" ||
                code === "number" ||
                code.startsWith("json")
                ? 400
                : 422
              : 503,
        );
      }
    }
    if (request.body && !request.bodyUsed && !request.body.locked)
      await request.body.cancel().catch(() => {});
    if (origin && (this.options.corsOrigins ?? []).includes(origin)) {
      response.headers.set("access-control-allow-origin", origin);
      response.headers.append("access-control-expose-headers", "Retry-After");
      response.headers.set("vary", "Origin");
    }
    return response;
  }
  private decodePath(value: string): string {
    try {
      return decodeURIComponent(value);
    } catch {
      throw new ApiError(400, "path", "Request path encoding is invalid.");
    }
  }
  private async recent(url: URL, view: string): Promise<Response> {
    const parsed = recentRequest(url.searchParams);
    if (!parsed.ok)
      throw new ApiError(parsed.status, parsed.code, parsed.message);
    if (
      !this.coordinator.readSubmissions ||
      (parsed.newWords && !this.coordinator.firstDefinition)
    )
      throw new ApiError(
        503,
        "resource_unavailable",
        "The recent list is unavailable.",
      );
    const snapshot = await this.readSnapshot(null);
    await this.requireView(snapshot, view);
    const evaluation = await this.evaluation(snapshot, view);
    if (!evaluation.available)
      throw new ApiError(
        503,
        "resource_unavailable",
        "Selected view cannot be evaluated.",
      );
    const read = this.coordinator.readSubmissions.bind(this.coordinator);
    let collected;
    try {
      collected = await collectRecent(
        read,
        parsed.after,
        async (row) => {
          const event = snapshot.events.get(row.event);
          const publication = evaluation.publications[row.event];
          if (
            !event ||
            !submissionVisible(
              event,
              evaluation.receipts[row.event],
              publication,
              parsed.retired,
            )
          )
            return false;
          if (
            (parsed.newWords || parsed.unreviewed) &&
            publication.kind !== "definition.publish"
          )
            return false;
          if (parsed.unreviewed && reviewedByOthers(evaluation, row.event, publication.issuer))
            return false;
          if (!parsed.newWords) return true;
          const parents = event.header.action.parents as unknown[];
          return (
            parents.length === 0 &&
            (await this.coordinator.firstDefinition!(publication.word)) === row.event
          );
        },
        async (row) => {
          await eventLoopTurn();
          const event = snapshot.events.get(row.event);
          const status = evaluation.publications[row.event]?.status;
          if (!event?.body_hash || !status) throw new RetainedBodyError(row.event);
          const bytes = await this.objects.get(event.body_hash);
          return recentItem(
            row,
            event.header,
            status,
            inspectHostStoredBody(event.header, bytes),
          );
        },
      );
    } catch (error) {
      if (error instanceof RetainedBodyError)
        throw new ApiError(
          503,
          "storage_unavailable",
          error.message,
          error.event,
        );
      throw error;
    }
    return json({
      items: collected.items,
      next: collected.next === null ? null : String(collected.next),
    });
  }
  private async route(
    request: Request,
    network: string,
    offered?: ReadonlySet<string>,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/api/health/live")
      return json({ status: "live" });
    if (request.method === "GET" && url.pathname === "/api/health/ready") {
      if (this.options.asyncMaterialization || this.options.checkpoints)
        await this.initialize();
      await this.current();
      return json({ status: "ready" });
    }
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const readView = () => this.readView(url.searchParams.get("view"), offered);
    if (!url.pathname.startsWith("/api/v1/"))
      throw new ApiError(404, "missing", "API route is unavailable.");
    if (request.method === "OPTIONS")
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
          "access-control-allow-headers": "Content-Type, X-CSRF-Token",
        },
      });
    if (request.method === "POST" && path === "/prototype/batch") {
      this.checkWritePolicy([]);
      if (!this.options.allowPrototypeBatch)
        throw new ApiError(
          503,
          "feature_disabled",
          "Prototype batch admission is disabled.",
        );
      const bytes = await this.requestBytes(
        request,
        16 * 1024 * 1024,
        "application/x-ndjson",
      );
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new ApiError(400, "transport", "Batch must contain valid UTF-8.");
      }
      const lines = text.endsWith("\n")
        ? text.slice(0, -1).split("\n")
        : text.split("\n");
      if (lines.some((line) => line.length === 0))
        throw new ApiError(400, "transport", "Batch contains a blank line.");
      this.batchLength(lines.length);
      const prepared = lines.map((line) => prepareAdmission(utf8(line)));
      this.checkKnownKinds(prepared);
      this.checkWritePolicy(prepared);
      const admitted = await this.queued(() =>
        this.admitPrepared(prepared, true),
      );
      return json(
        {
          snapshot: admitted.outcome.snapshot.snapshot,
          receipts: await this.receiptsFor(
            admitted.prepared,
            admitted.outcome,
          ),
        },
        201,
      );
    }
    if (request.method === "POST" && path === "/assist") readView();
    const assistance = await this.assistance.route(
      request,
      path,
      (signal) =>
        this.requestBytes(request, 262144, "application/json", signal),
      network,
      this.options.publicOrigin,
    );
    if (assistance) return assistance;
    if (request.method === "POST" && path === "/search/semantic") {
      if (url.search)
        throw new ApiError(
          400,
          "query",
          "Semantic search fields belong in the JSON body.",
        );
      let fields: Record<string, unknown>;
      try {
        fields = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            await this.requestBytes(request, 131072),
          ),
        );
      } catch (error) {
        if (error instanceof ApiError || isAbortError(request.signal, error))
          throw error;
        throw new ApiError(
          400,
          "transport",
          "Semantic search needs a JSON object.",
        );
      }
      const names = [
        "query",
        "language",
        "snapshot",
        "view",
        "profile",
        "limit",
      ];
      if (
        !fields ||
        typeof fields !== "object" ||
        Array.isArray(fields) ||
        Object.keys(fields).some((key) => !names.includes(key)) ||
        names.some((key) => !(key in fields)) ||
        typeof fields.query !== "string" ||
        !fields.query.length ||
        utf8(fields.query).length > 16384 ||
        typeof fields.language !== "string" ||
        typeof fields.snapshot !== "string" ||
        typeof fields.view !== "string" ||
        typeof fields.profile !== "string" ||
        !Number.isInteger(fields.limit) ||
        Number(fields.limit) < 1 ||
        Number(fields.limit) > 100
      )
        throw new ApiError(400, "query", "Semantic search fields are invalid.");
      const language = this.language(fields.language);
      this.identifier(fields.snapshot, "sha256:");
      this.identifier(fields.profile, "sha256:");
      const view = this.readView(fields.view, offered);
      const snapshot = await this.readSnapshot(fields.snapshot);
      const context = await this.semanticContext(snapshot, view);
      if (!this.semantic)
        throw new ApiError(
          503,
          "semantic_unavailable",
          "Meaning search is unavailable on this server.",
        );
      const countDefinitions = wordDefinitionCounter(context.evaluation);
      const result = await this.semantic.search(
        context,
        {
          query: fields.query,
          language,
          profile: fields.profile,
          limit: Number(fields.limit),
        },
        network,
        request.signal,
      );
      return json({
        ...result,
        hits: result.hits.map((hit) => ({
          ...hit,
          definition_count: countDefinitions(hit.word),
        })),
      });
    }
    if (request.method === "POST" && path === "/events")
      return this.httpEvent(request, network);
    if (request.method === "POST" && path === "/import-selections") {
      this.checkWritePolicy([]);
      if (!this.options.allowPrototypeBatch)
        throw new ApiError(
          403,
          "selection_refused",
          "This server does not accept import selections.",
        );
      const selection = prepareSelection(
        await this.requestBytes(request, 16 * 1024 * 1024),
      );
      return this.queued(async () => {
        this.checkWritePolicy([]);
        await this.objects.put(selection.hash, utf8(selection.canonical));
        return this.withAdmissionLock(async () => {
          for (let attempt = 0; attempt < 20; attempt++) {
            this.checkWritePolicy([]);
            const state = await this.coordinator.load();
            const kept = this.ensureKeptState(state);
            if (state.selections.includes(selection.hash)) {
              this.importSelections.set(selection.hash, selection.ids);
              return json({ hash: selection.hash, bytes: selection.bytes, count: selection.count });
            }
            const next = {
              ...state,
              revision: state.revision + 1,
              selections: [...state.selections, selection.hash],
            };
            const beforeBytes = this.keptBytes(kept);
            const staged = await this.stageSnapshot(
              kept,
              state,
              {},
              next.selections,
              [],
              undefined,
              { hash: selection.hash, bytes: selection.bytes },
            );
            let committed = false;
            try {
              this.checkQuota(beforeBytes, staged.bytes);
              next.snapshot = staged.snapshot.snapshot;
              committed = await this.coordinator.compareAndSwap(state.revision, next, staged.snapshot, []);
              if (committed) {
                staged.commit();
                // The cache names a selection only once it is committed.
                this.importSelections.set(selection.hash, selection.ids);
                this.snapshotRevisions.set(staged.snapshot.snapshot, next.revision);
                this.rememberDelta(staged.snapshot.snapshot, state.snapshot, []);
                if (this.options.asyncMaterialization) this.queueMaterialization(staged.snapshot);
                return json({ hash: selection.hash, bytes: selection.bytes, count: selection.count }, 201);
              }
            } finally {
              if (!committed) staged.rollback();
            }
          }
          throw new ApiError(503, "busy", "Selection admission is busy.");
        });
      });
    }
    if (request.method === "POST" && path === "/search") {
      if (url.search)
        throw new ApiError(
          400,
          "query",
          "POST search fields belong in the JSON body.",
        );
      let fields: unknown;
      try {
        fields = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            await this.requestBytes(request, 131072),
          ),
        );
      } catch (error) {
        if (error instanceof ApiError || isAbortError(request.signal, error))
          throw error;
        throw new ApiError(
          400,
          "transport",
          "Search body must contain a JSON object.",
        );
      }
      const names = [
        "q",
        "language",
        "snapshot",
        "view",
        "limit",
        "after",
        "retired",
        "literal",
        "group",
      ];
      if (!fields || typeof fields !== "object" || Array.isArray(fields))
        throw new ApiError(
          400,
          "query",
          "Search body must contain a JSON object.",
        );
      for (const [name, value] of Object.entries(fields)) {
        if (
          !names.includes(name) ||
          (typeof value !== "string" &&
            !(name === "limit" && Number.isSafeInteger(value)))
        )
          throw new ApiError(
            400,
            "query",
            "Search body contains an invalid field.",
          );
        url.searchParams.set(name, String(value));
      }
    }
    if (
      request.method !== "GET" &&
      !(request.method === "POST" && path === "/search")
    )
      throw new ApiError(405, "method", "Method is not supported.");
    if (path === "/recent") return this.recent(url, readView());
    if (path === "/embedding-profiles") {
      if (
        [...url.searchParams.keys()].some(
          (key) => !["snapshot", "view", "language"].includes(key),
        )
      )
        throw new ApiError(
          400,
          "query",
          "The profile request contains an invalid field.",
        );
      const language = url.searchParams.has("language")
        ? this.language(url.searchParams.get("language"))
        : undefined;
      const view = readView();
      const snapshot = await this.readSnapshot(
        url.searchParams.get("snapshot"),
      );
      const context = await this.semanticContext(snapshot, view);
      return json({
        profiles: (await this.semantic?.profiles(context, language)) ?? [],
      });
    }
    if (path === "/capabilities") {
      let embeddingProfiles: string[] = [];
      try {
        if (this.semantic)
          embeddingProfiles = await this.semantic.configuredProfiles(
            this.options.selectedView ?? zeroView,
          );
      } catch {
        // Optional meaning search must not hide independent host capabilities.
      }
      return json({
        versions: [1],
        max_envelope_bytes: 20480,
        max_body_bytes: 262144,
        max_request_bytes: 1048576,
        server_id: this.options.serverId,
        policy_url: this.options.policyUrl,
        source_url: this.sourceUrl,
        cors_origins: this.options.corsOrigins ?? [],
        body_kinds: [
          "definition.publish",
          "rafsi.publish",
          "view.publish",
          "identity.profile",
        ],
        features: {
          semantic_search: embeddingProfiles.length > 0,
          assistance: this.assistance.capabilities().length > 0,
          account_observation: false,
          lensisku_bridge: false,
          derived_exchange: false,
        },
        embedding_profiles: embeddingProfiles,
        assistance_profiles: this.assistance.capabilities(),
        git_mirror: null,
        account_witness_service: null,
      });
    }
    if (path === "/manifest") {
      readView();
      const snapshot = await this.readSnapshot(null);
      const packages = await this.packages(snapshot);
      const packagesAvailable = packages.effectiveDefinitions !== null;
      const state = await this.metadata();
      return json({
        snapshot: snapshot.snapshot,
        view: this.options.selectedView ?? zeroView,
        ...(offered && { served_views: [...offered] }),
        packages_available: packagesAvailable,
        logical_inventory: snapshot.logical_inventory,
        manifest: snapshot.manifest,
        accepted_cursor: this.cursor(state.position),
        materialized_cursor: this.cursor(
          this.options.asyncMaterialization
            ? (this.snapshotPositions.get(snapshot.snapshot) ??
                state.materialized_position)
            : state.materialized_position,
        ),
        packages: Object.entries(
          packagesAvailable ? packages.packages : {},
        ).map(([language, p]) => ({
          language,
          hash: p.hash,
          bytes: p.bytes,
        })),
        package_versions: Object.entries(
          packagesAvailable ? packages.packages2 : {},
        ).map(([language, p]) => ({
          language,
          version: 2,
          hash: p.hash,
          bytes: p.bytes,
        })),
      });
    }
    if (path === "/inventory") {
      const snapshot = await this.snapshot(url.searchParams.get("snapshot"));
      const kind = url.searchParams.get("kind");
      if (!["events", "bodies", "import_selections"].includes(kind ?? ""))
        throw new ApiError(400, "kind", "Inventory kind is invalid.");
      const ids =
        kind === "events"
          ? snapshot.events.sortedIds()
          : kind === "bodies"
            ? snapshot.bodies
            : snapshot.import_selections;
      const prefix = kind === "events" ? "jve1:" : "sha256:";
      const after = url.searchParams.get("after");
      if (after !== null) this.identifier(after, prefix);
      const remaining = ids.filter((id) => after === null || id > after);
      const page = remaining.slice(0, this.limit(url));
      return json({
        snapshot: snapshot.snapshot,
        kind,
        ids: page,
        next: remaining.length > page.length ? page.at(-1) : null,
      });
    }
    if (path === "/changes") {
      const { snapshot } = await this.current();
      if (!this.options.asyncMaterialization) await this.packages(snapshot);
      const state = await this.coordinator.load();
      const after = this.cursorPosition(url.searchParams.get("after"), state);
      const remaining = state.journal.filter((item) => item.position > after);
      const page = remaining.slice(0, this.limit(url));
      return json({
        items: page.map((item) => ({
          cursor: this.cursor(item.position),
          id: item.id,
        })),
        next: this.cursor(page.at(-1)?.position ?? after),
        caught_up: remaining.length === page.length,
        materialized_cursor: this.cursor(state.materialized_position),
      });
    }
    if (path.startsWith("/receipts/")) {
      const id = this.decodePath(path.slice(10));
      this.identifier(id, "jve1:");
      return json(await this.receipt(id));
    }
    if (path.startsWith("/events/")) {
      const id = this.decodePath(path.slice(8));
      this.identifier(id, "jve1:");
      const snapshot = await this.snapshot(url.searchParams.get("snapshot"));
      const event = snapshot.events.get(id);
      if (!event)
        throw new ApiError(404, "missing", "Event is unavailable.", id);
      return this.objectResponse(event.envelope_hash);
    }
    for (const prefix of ["/bodies/", "/import-selections/"])
      if (path.startsWith(prefix)) {
        const hash = this.decodePath(path.slice(prefix.length));
        this.identifier(hash, "sha256:");
        const snapshot = await this.snapshot(url.searchParams.get("snapshot"));
        const inventory =
          prefix === "/bodies/" ? snapshot.bodies : snapshot.import_selections;
        if (
          prefix === "/bodies/" &&
          !inventory.includes(hash) &&
          this.writePolicy().refusedBodies.has(hash)
        )
          throw new ApiError(403, "withheld", "This server withholds this text.");
        if (!inventory.includes(hash))
          throw new ApiError(404, "missing", "Object is unavailable.");
        return this.objectResponse(hash);
      }
    if (path.startsWith("/identity-heads/")) {
      const identity = this.decodePath(path.slice(16));
      this.identifier(identity, "ed25519:");
      const snapshot = await this.snapshot(url.searchParams.get("snapshot"));
      const ids = snapshot.events.issuerHeads(identity);
      const start = this.afterEventId(url, ids);
      const end = start + this.limit(url);
      return json({
        snapshot: snapshot.snapshot,
        identity,
        heads: ids.slice(start, end),
        next: end < ids.length ? ids[end - 1] : null,
      });
    }
    if (path.startsWith("/packages/")) {
      const language = this.language(this.decodePath(path.slice(10)));
      readView();
      const snapshot = await this.readSnapshot(
        url.searchParams.get("snapshot"),
      );
      const version = url.searchParams.get("version") ?? "1";
      if (version !== "1" && version !== "2")
        throw new ApiError(400, "version", "Package version must be 1 or 2.");
      const built = await this.packages(snapshot);
      this.requirePackageReceipts(built);
      const pkg = (version === "2" ? built.packages2 : built.packages)[
        language
      ];
      if (!pkg)
        throw new ApiError(404, "missing", "Language package is unavailable.");
      for (const part of pkg.manifest.parts) this.touchPart(part.hash);
      const manifestBytes = canonicalManifestBytes(pkg.manifest);
      return new Response(manifestBytes as BodyInit, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          etag: `"${pkg.hash}"`,
          "cache-control": "no-store",
        },
      });
    }
    if (path.startsWith("/package-parts/")) {
      const hash = this.decodePath(path.slice(15));
      this.identifier(hash, "sha256:");
      const bytes = await this.parts.get(hash);
      if (!bytes)
        throw new ApiError(404, "missing", "Search part is unavailable.");
      return new Response(bytes as BodyInit, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          etag: `"${hash}"`,
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }
    if (path === "/search") {
      const query = url.searchParams.get("q");
      if (query === null || query.length === 0 || utf8(query).length > 16384)
        throw new ApiError(
          400,
          "query",
          "Query must contain 1 through 16384 bytes.",
        );
      const language = this.language(url.searchParams.get("language"));
      const view = readView();
      // Retired results are excluded unless the caller asks for them with retired=1.
      const retiredFlag = url.searchParams.get("retired");
      if (retiredFlag !== null && retiredFlag !== "1")
        throw new ApiError(400, "retired", "retired must be 1 when present.");
      const includeRetired = retiredFlag === "1";
      const literalFlag = url.searchParams.get("literal");
      if (literalFlag !== null && literalFlag !== "1")
        throw new ApiError(400, "literal", "literal must be 1 when present.");
      const literal = literalFlag === "1";
      const group = url.searchParams.get("group");
      if (group !== null && group !== "lojban" && group !== "definitions")
        throw new ApiError(
          400,
          "group",
          "Search group must be lojban or definitions.",
        );
      const cursorHash = (snapshot: string) =>
        this.hashJson({
          search: "patterns-v3",
          query,
          language,
          snapshot,
          view,
          retired: includeRetired,
          literal,
          group,
        }).slice(7);
      const size = this.limit(url, 100);
      const after = url.searchParams.get("after");
      const snapshot = await this.readSnapshot(
        url.searchParams.get("snapshot"),
      );
      await this.requireView(snapshot, view);
      const hash = cursorHash(snapshot.snapshot);
      let result = after?.startsWith(hash + ".")
        ? this.keptSearches.get(hash, Number(after.slice(hash.length + 1)), size)
        : undefined;
      if (!result) {
        const evaluation = await this.evaluation(snapshot, view);
        if (!evaluation.available)
          throw new ApiError(
            503,
            "resource_unavailable",
            "Selected view cannot be evaluated.",
          );
        const packages = await this.packages(snapshot);
        const ordered = await lexicalSearchAsync(
          packages.entries,
          query,
          language,
          evaluation,
          includeRetired,
          packages.searchRafsi,
          this.options.patternScanner,
          request.signal,
          { patterns: !literal, ...(group ? { group } : {}) },
          packages.searchMeta,
        );
        // Rafsi follow the claim states of the served view, as on the word
        // route. The lists are prepared once per evaluated snapshot and view,
        // so each hit reads one prepared list.
        const rafsiByWord = packages.searchRafsiClaims
          ? previewRafsiByWord(packages.searchRafsiClaims, evaluation)
          : null;
        if (rafsiByWord)
          for (const hit of ordered)
            hit.preview.rafsi = rafsiByWord.get(hit.word_id) ?? [];
        const countDefinitions = wordDefinitionCounter(evaluation);
        result = {
          hits: ordered.map((hit) => ({
            ...hit,
            definition_count: countDefinitions(hit.word_id),
          })),
          segmentation: ordered.segmentation,
          allLojban: ordered.allLojban,
          total: ordered.length,
        };
        if (ordered.length > size) this.keptSearches.set(hash, result);
      }
      let offset = 0;
      if (after !== null) {
        const prefix = hash + ".";
        if (
          !after.startsWith(prefix) ||
          !/^\d+$/.test(after.slice(prefix.length))
        )
          throw new ApiError(
            400,
            "bad_cursor",
            "Search cursor identifies another query.",
          );
        offset = Number(after.slice(prefix.length));
        if (
          !Number.isSafeInteger(offset) ||
          offset > result.total ||
          prefix + offset !== after
        )
          throw new ApiError(400, "bad_cursor", "Search cursor is invalid.");
      }
      const page = result.hits.slice(offset, offset + size);
      return json({
        snapshot: snapshot.snapshot,
        view,
        query,
        segmentation: result.segmentation,
        all_lojban: result.allLojban,
        language,
        hits: page,
        next:
          offset + page.length < result.total
            ? hash + "." + (offset + page.length)
            : null,
      });
    }
    if (path.startsWith("/words/")) {
      const id = this.decodePath(path.slice(7));
      this.identifier(id, "jvw1:");
      const spelling = url.searchParams.get("spelling");
      if (spelling !== null && lojbanWordId(spelling) !== id)
        throw new ApiError(
          400,
          "spelling",
          "Spelling does not match the requested word identifier.",
        );
      const view = readView();
      const snapshot = await this.readSnapshot(
        url.searchParams.get("snapshot"),
      );
      await this.requireView(snapshot, view);
      const evaluation = await this.evaluation(snapshot, view);
      if (!evaluation.available)
        throw new ApiError(
          503,
          "resource_unavailable",
          "Selected view cannot be evaluated.",
        );
      const packages = await this.packages(snapshot);
      const { publications, excluded, waiting, groups, virtuals } = collectWord(
        id,
        spelling,
        snapshot,
        evaluation,
        packages,
      );
      // An empty list takes the path of a word without conversions.
      const conversionGroups = groups.length ? groups : undefined;
      const definitions = publications
        .filter((p) => p.kind === "definition.publish")
        .map((p) => p.id)
        .sort();
      const rafsi = publications
        .filter((p) => p.kind === "rafsi.publish")
        .map((p) => p.id)
        .sort();
      const entries = packages.entries;
      const word =
        entries.find((entry) => definitions.includes(entry.event))?.word ??
        (spelling !== null && !definitions.length
          ? { language: "jbo", spelling }
          : null);
      const assignments = [
        ...new Set(
          publications.flatMap((p) => (p.assignment ? [p.assignment] : [])),
        ),
      ]
        .sort()
        .map((assignment) => {
          const claims = publications.filter(
            (p) => p.assignment === assignment,
          );
          return {
            id: assignment,
            claims: claims.map((p) => p.id).sort(),
            status: claims.some((p) => p.eligible === "eligible")
              ? "eligible"
              : claims.every((p) => p.eligible === "inactive")
                ? "inactive"
                : "unknown",
          };
        });
      const candidates = [
        ...definitions,
        ...virtuals.map((virtual) => virtual.reference.id),
      ];
      const fallback = {
        calculation: null,
        scores: [],
        layers: [],
        unavailable_scores: [
          ...candidates,
          ...assignments
            .filter((a) => a.status !== "inactive")
            .map((a) => a.id),
        ].sort(),
      };
      const reviewersFlag = url.searchParams.get("reviewers");
      if (reviewersFlag !== null && reviewersFlag !== "1")
        throw new ApiError(
          400,
          "reviewers",
          "The reviewers flag must be 1 when present.",
        );
      // The core materializes reviewer details only on request, bounded there.
      const withReviewers = reviewersFlag === "1";
      const inputsFlag = url.searchParams.get("inputs");
      if (inputsFlag !== null && inputsFlag !== "1")
        throw new ApiError(
          400,
          "inputs",
          "The inputs flag must be 1 when present.",
        );
      let ranking: any = fallback;
      let rankingInputs: Awaited<ReturnType<typeof this.rankingInputs>> = null;
      const key = snapshot.snapshot + "|" + view;
      const session = this.sessions.get(key);
      if (session)
        // One use covers both calls, so the session cannot retire between them.
        await this.useSession(key, async () => {
          const projection = inputsFlag === "1"
            ? Promise.resolve().then(() => session.rankingInputs(id, conversionGroups))
            : undefined;
          const delivery = projection
            ? this.rankingInputs(session, snapshot, projection).catch(() => null)
            : null;
          try {
            ranking = await session.rankWord(
              id,
              withReviewers
                ? this.bound("reviewers", REVIEWER_LIMIT)
                : undefined,
              conversionGroups,
              request.signal,
              projection,
            );
          } catch {}
          rankingInputs = await delivery;
        }).catch(() => {});
      const omitted = ranking === fallback && (session || this.expectsRanking(key));
      const scores = ranking.scores as Record<string, unknown>[];
      const layerTargets = new Set(candidates);
      const visibleTargets = new Set([
        ...candidates,
        ...assignments.map((assignment) => assignment.id),
      ]);
      return json({
        snapshot: snapshot.snapshot,
        view,
        calculation:
          ranking.calculation === null
            ? null
            : {
                ...ranking.calculation,
                inventory: snapshot.snapshot,
                logical_inventory: snapshot.logical_inventory,
              },
        word,
        definitions,
        rafsi,
        outside_retained_history: excluded,
        cutoff_pending: waiting,
        ...(spelling !== null
          ? {
              virtuals: virtuals.map((virtual) => virtual.reference),
              virtual_statuses: virtuals.map((virtual) => virtual.status),
            }
          : {}),
        assignments,
        scores: scores.filter((score) =>
          visibleTargets.has(String(score.target)),
        ),
        status_version: STATE_EXPORT_VERSION,
        statuses: definitions.map(
          (event) => evaluation.publication_statuses[event],
        ),
        layers: (ranking.layers as string[][])
          .map((layer) => layer.filter((target) => layerTargets.has(target)))
          .filter((layer) => layer.length > 0),
        unavailable_scores: (ranking.unavailable_scores as string[]).filter(
          (target) => visibleTargets.has(target),
        ),
        ...(omitted ? { ranking_failure: "resource_unavailable" } : {}),
        ...(inputsFlag === "1" ? { ranking_inputs: rankingInputs } : {}),
      });
    }
    if (path.startsWith("/virtual-definitions/")) {
      const id = this.decodePath(path.slice(21));
      const descriptor = {
        base: url.searchParams.get("base"),
        conversion: url.searchParams.get("conversion"),
        rule: url.searchParams.get("rule"),
      } as VirtualDescriptor;
      let described: string | null = null;
      try {
        described = virtualDefinitionId(descriptor);
      } catch {}
      if (described !== id)
        throw new ApiError(
          400,
          "virtual",
          "The descriptor does not match the requested virtual definition.",
        );
      const { base, conversion } = descriptor;
      const view = readView();
      const snapshot = await this.readSnapshot(
        url.searchParams.get("snapshot"),
      );
      await this.requireView(snapshot, view);
      if (!snapshot.events.has(base))
        throw new ApiError(404, "missing", "Event is unavailable.", base);
      const evaluation = await this.evaluation(snapshot, view);
      if (!evaluation.available)
        throw new ApiError(
          503,
          "resource_unavailable",
          "Selected view cannot be evaluated.",
        );
      const publication = evaluation.publications[base];
      if (
        publication?.kind !== "definition.publish" ||
        evaluation.receipts[base]?.body.startsWith("invalid") ||
        (publication.content_available &&
          !publication.conversions.includes(conversion))
      )
        throw new ApiError(
          422,
          "invalid_virtual",
          "The base has no virtual definition with this conversion.",
          base,
        );
      const { entries } = await this.packages(snapshot);
      const { reference, status } = virtualTarget(
        snapshot,
        evaluation,
        publication,
        conversion,
        entries.find((entry) => entry.event === base)?.word ?? null,
      );
      let ranking: any = null;
      const key = snapshot.snapshot + "|" + view;
      const session = this.sessions.get(key);
      const rankable = status.eligibility !== "unavailable" && reference.word;
      if (session && rankable) {
        const word = wordId(rankable);
        const group = {
          base_word: publication.word,
          conversion,
          context_word: word,
        };
        await this.useSession(key, async () => {
          ranking = await session.rankWord(
            word, undefined, [group], request.signal,
          );
        }).catch(() => {});
      }
      return json({
        snapshot: snapshot.snapshot,
        view,
        id,
        descriptor,
        base_body: reference.base_body,
        word: reference.word,
        status_version: STATE_EXPORT_VERSION,
        status,
        ...(rankable && !ranking && (session || this.expectsRanking(key))
          ? { ranking_failure: "resource_unavailable" }
          : {}),
        score:
          ranking?.scores.find(
            (score: { target: string }) => score.target === id,
          ) ?? null,
        calculation: ranking?.calculation
          ? {
              ...ranking.calculation,
              inventory: snapshot.snapshot,
              logical_inventory: snapshot.logical_inventory,
            }
          : null,
      });
    }
    if (path === "/ranking-base") {
      const view = readView();
      const snapshot = await this.readSnapshot(
        url.searchParams.get("snapshot"),
      );
      await this.requireView(snapshot, view);
      const evaluation = await this.evaluation(snapshot, view);
      const key = snapshot.snapshot + "|" + view;
      const session = evaluation.available ? this.sessions.get(key) : undefined;
      const base =
        session &&
        (await this.useSession(key, () => this.rankingBase(session)).catch(
          () => undefined,
        ));
      if (!base?.text)
        throw new ApiError(
          503,
          "resource_unavailable",
          "The ranking base is unavailable for this snapshot and view.",
        );
      // The ID names the canonical bytes, so the response carries them as they are.
      return jsonResponse(
        `{"snapshot":${JSON.stringify(snapshot.snapshot)},"view":${JSON.stringify(view)},"id":"${base.id}","base":${base.text}}`,
      );
    }
    if (path === "/records") {
      const snapshot = await this.snapshot(url.searchParams.get("snapshot"));
      const after = url.searchParams.get("after");
      if (after !== null) this.identifier(after, "jve1:");
      const limit = this.limit(url, RECORD_PAGE_LIMIT);
      const ids = snapshot.events
        .sortedIds()
        .filter((id) => after === null || id > after);
      const items: unknown[] = [];
      let bytes = 2;
      const byteLimit = this.bound("recordBytes", RECORD_PAGE_BYTES);
      let truncated = false;
      for (const id of ids) {
        if (items.length >= limit) {
          truncated = true;
          break;
        }
        const event = snapshot.events.get(id)!;
        const envelope = await this.objects.get(event.envelope_hash);
        if (!envelope)
          throw new ApiError(
            503,
            "storage_unavailable",
            "Envelope bytes are unavailable.",
            id,
          );
        const body = event.body_hash
          ? await this.objects.get(event.body_hash)
          : null;
        // "missing" means the snapshot never retained the body. "unavailable"
        // means the snapshot retained it and storage did not return it now.
        const item = {
          id,
          envelope: JSON.parse(new TextDecoder().decode(envelope)),
          body: body ? JSON.parse(new TextDecoder().decode(body)) : null,
          body_status: body
            ? "present"
            : event.body_hash
              ? "unavailable"
              : bodyStatus(event, this.writePolicy().refusedBodies),
        };
        // The page bound counts the encoded item bytes as the response carries them.
        const size = utf8(JSON.stringify(item)).length + (items.length ? 1 : 0);
        if (items.length && bytes + size >= byteLimit) {
          truncated = true;
          break;
        }
        bytes += size;
        items.push(item);
      }
      return json({
        snapshot: snapshot.snapshot,
        logical_inventory: snapshot.logical_inventory,
        items,
        next: truncated ? (items.at(-1) as { id: string }).id : null,
      });
    }
    if (path.startsWith("/identities/")) {
      const rest = this.decodePath(path.slice(12));
      const parts = rest.split("/");
      const [identity, section] = parts;
      this.identifier(identity, "ed25519:");
      if (parts.length > 2 || (section !== undefined && section !== "activity"))
        throw new ApiError(404, "missing", "API route is unavailable.");
      const accepted = url.searchParams.get("accepted");
      if (accepted !== null && (accepted !== "1" || section !== "activity"))
        throw new ApiError(
          400,
          "accepted",
          "Accepted history requires activity and accepted=1.",
        );
      const envelopes = url.searchParams.get("envelopes");
      if (envelopes !== null) {
        if (envelopes !== "1" || !accepted)
          throw new ApiError(
            400,
            "envelopes",
            "Envelope pages require accepted=1 and envelopes=1.",
          );
        return this.acceptedEnvelopePage(url, identity);
      }
      const view = accepted ? "" : readView();
      const snapshot = accepted
        ? await this.snapshot(url.searchParams.get("snapshot"))
        : await this.readSnapshot(url.searchParams.get("snapshot"));
      if (!accepted) await this.requireView(snapshot, view);
      const own = snapshot.events.issuerIds(identity);
      if (section === "activity") {
        let evaluation: Evaluation | null = null;
        try {
          if (!accepted) evaluation = await this.evaluation(snapshot, view);
        } catch (error) {
          if (
            !(error instanceof ApiError) ||
            error.code !== "resource_unavailable"
          )
            throw error;
        }
        const start = this.afterEventId(url, own);
        const end = start + this.limit(url);
        const page = own.slice(start, end);
        const state = await this.coordinator.load();
        const refused = this.writePolicy().refusedBodies;
        return json({
          snapshot: snapshot.snapshot,
          ...(accepted ? { history: "accepted" } : { view }),
          identity,
          items: page.map((id) => {
            const event = snapshot.events.get(id)!;
            const known = evaluation?.available ? evaluation : null;
            const receipt = known?.receipts[id];
            const ignoredSafe = known?.lifecycle.ignored_safe[id];
            return {
              id,
              action: event.header.action,
              interpretation: receipt?.interpretation ?? "unavailable",
              body_status: bodyStatus(
                event,
                refused,
                receipt?.body.startsWith("invalid:"),
              ),
              reasons: receipt?.reasons ?? [],
              ...(ignoredSafe ? { ignored_safe: ignoredSafe } : {}),
              seen: state.events[id]
                ? this.cursor(state.events[id].position)
                : null,
            };
          }),
          next: end < own.length ? own[end - 1] : null,
        });
      }
      // Without an evaluation, no definite profile, handover, or compromise state exists.
      const fields =
        this.keptIdentities.get(snapshot.snapshot, view) ??
        identityFields(await this.evaluation(snapshot, view));
      if (!fields.available)
        throw new ApiError(
          503,
          "resource_unavailable",
          "Selected view cannot be evaluated.",
        );
      const actor = fields.key_actor[identity] ?? identity;
      const register = fields.registers[`${actor}|profile`];
      // Concurrent claims are bounded by count and by total body bytes. A
      // claim past the byte budget keeps its event and hash with no body.
      const heads = sorted(register?.heads ?? []);
      const claims: unknown[] = [];
      let unavailable = false;
      let claimBytes = 0;
      const claimLimit = this.bound("profileClaims", PROFILE_CLAIM_LIMIT);
      for (const head of heads.slice(0, claimLimit)) {
        const event = snapshot.events.get(head);
        const bytes = event?.body_hash
          ? await this.objects.get(event.body_hash)
          : null;
        let body: unknown = null;
        let status: ReturnType<typeof bodyStatus> | "unavailable" | "omitted" =
          !event
            ? "missing"
            : event.body_hash
              ? "unavailable"
              : bodyStatus(event, this.writePolicy().refusedBodies);
        if (bytes) {
          const envelope = await this.objects.get(event!.envelope_hash);
          if (
            envelope &&
            inspectHostStoredBody(event!.header, bytes).availability === "valid"
          ) {
            if (claimBytes + bytes.length > PROFILE_CLAIM_BYTES)
              status = "omitted";
            else {
              claimBytes += bytes.length;
              body = JSON.parse(new TextDecoder().decode(bytes));
              status = "present";
            }
          } else if (envelope) status = "invalid";
        }
        if (status === "unavailable") unavailable = true;
        claims.push({
          event: head,
          issuer: event?.header.issuer ?? null,
          body_hash: event?.body_hash ?? null,
          body,
          body_status: status,
        });
      }
      const counts = {
        definitions: 0,
        rafsi: 0,
        judgments: 0,
        trust: 0,
        reports: 0,
        other: 0,
      };
      for (const id of own) {
        const kind = actionKind(snapshot.events.get(id)!.header);
        if (kind === "definition.publish") counts.definitions++;
        else if (kind === "rafsi.publish") counts.rafsi++;
        else if (kind === "judgment.set") counts.judgments++;
        else if (kind === "trust.set") counts.trust++;
        else if (kind === "report.set") counts.reports++;
        else counts.other++;
      }
      return json({
        snapshot: snapshot.snapshot,
        view,
        identity,
        actor,
        successor: fields.successor?.[identity] ?? null,
        retired: fields.retired?.includes(identity) ?? false,
        compromised: fields.compromised?.includes(identity) ?? false,
        suspended: Object.hasOwn(fields.suspended ?? {}, actor),
        profile: {
          state: !register
            ? "none"
            : register.conflicted
              ? "conflicted"
              : unavailable
                ? "unavailable"
                : "known",
          claims,
          claims_count: heads.length,
          claims_complete:
            heads.length <= claimLimit &&
            claims.every(
              (claim) =>
                (claim as { body_status: string }).body_status !== "omitted",
            ),
        },
        counts,
      });
    }
    if (path === "/account-control") {
      const origin = url.searchParams.get("origin");
      const accountText = url.searchParams.get("account");
      if (origin === null || !isHttpsOrigin(origin))
        throw new ApiError(
          400,
          "origin",
          "Account origin must be a canonical HTTPS origin.",
        );
      if (
        accountText === null ||
        !/^[1-9]\d*$/.test(accountText) ||
        !Number.isSafeInteger(Number(accountText))
      )
        throw new ApiError(
          400,
          "account",
          "Account must be a positive safe integer.",
        );
      const view = readView();
      const snapshot = await this.readSnapshot(
        url.searchParams.get("snapshot"),
      );
      await this.requireView(snapshot, view);
      const evaluation = await this.evaluation(snapshot, view);
      if (!evaluation.available)
        throw new ApiError(
          503,
          "resource_unavailable",
          "Selected view cannot be evaluated.",
        );
      const summary = evaluation.account_controls[origin + "#" + accountText];
      const response: AccountControlResponse = summary
        ? { ...summary, snapshot: snapshot.snapshot, row_present: true }
        : {
            snapshot: snapshot.snapshot,
            view,
            origin,
            account: Number(accountText),
            state: "unclaimed",
            row_present: false,
            controller_candidates: [],
            contributions: [],
            certificates: [],
            chain: [],
            current_observations: [],
            reasons: [],
          };
      const bytes = utf8(JSON.stringify(response));
      if (bytes.byteLength > ACCOUNT_CONTROL_RESPONSE_BYTES)
        throw new ApiError(
          503,
          "resource_unavailable",
          "Account control response exceeds the byte limit.",
        );
      return jsonResponse(bytes);
    }
    throw new ApiError(404, "missing", "API route is unavailable.");
  }
  private async objectResponse(hash: string): Promise<Response> {
    const bytes = await this.objects.get(hash);
    if (!bytes)
      throw new ApiError(
        503,
        "storage_unavailable",
        "Object bytes are unavailable. Retry this request.",
      );
    return new Response(bytes as BodyInit, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        etag: `"${hash}"`,
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }
}
