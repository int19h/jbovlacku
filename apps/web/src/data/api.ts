/**
 * Typed HTTP client for one dictionary peer. Every response is bounded,
 * validated, and authenticated where the format permits.
 */
import { describeProfile } from "../model/profiles.ts";
import {
  type VirtualDescriptor,
  STATE_EXPORT_VERSION,
  canonicalize,
  canonicalizeStorageWrapper,
  contentHash,
  inspectBody,
  interpretDefinition,
  isHttpsOrigin,
  utf8,
  verifyEnvelope,
} from "../../../../packages/core/src/browser.ts";
import {
  PREVIEW_RAFSI_COUNT,
  PREVIEW_RAFSI_LENGTH,
  PREVIEW_SELMAHO_COUNT,
  PREVIEW_SELMAHO_LENGTH,
  boundedPreviewAttribution,
  boundedPreviewList,
} from "../../../../packages/search/src/preview-row.ts";
import {
  eventId,
  hashId,
  identityId,
  languageTag,
  matchKinds,
  wordIdValid,
  type AccountControlResponse,
  type AccountKey,
  type PublicationStatus,
  type ActivityResponse,
  type Capabilities,
  type ConversionReference,
  type ConversionStatus,
  type DefinitionBody,
  type IdentityResponse,
  type Envelope,
  type Manifest,
  type Receipt,
  type SearchHit,
  type SearchResponse,
  type UncountedRecords,
  type WordResponse,
} from "../model/types.ts";

export class RequestError extends Error {
  constructor(
    public status: number,
    message: string,
    public code: string | null = null,
    public retryAfterMs: number | null = null,
    /** The absolute time from Retry-After, fixed when the headers arrived. */
    public retryAt: number | null = retryAfterMs === null
      ? null
      : Date.now() + retryAfterMs,
    public event: string | null = null,
    public field: string | null = null,
  ) {
    super(message);
  }
  get unofferedView(): string | null {
    return this.code === "view_not_offered" &&
      this.field === "view" && eventId(this.event)
      ? this.event
      : null;
  }
}
/** A network or timeout failure where the request outcome is unknown. */
export class TransportError extends Error {
  constructor(
    message: string,
    public kind: "offline" | "timeout",
  ) {
    super(message);
  }
}
export interface Peer {
  id: string;
  /** API base, such as "/api/v1" for the serving origin. */
  base: string;
  label: string;
}
export const selfPeer: Peer = {
  id: "self",
  base: "/api/v1",
  label: location.host || "this server",
};

/** A response body that is larger than the reader allows. */
export class ByteLimitError extends Error {
  constructor() {
    super("The response exceeds the browser byte limit.");
  }
}
export async function readBounded(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => {});
    throw new ByteLimitError();
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      length += value.length;
      if (length > limit) throw new ByteLimitError();
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}
export interface RequestOptions extends RequestInit {
  peer?: Peer;
  timeoutMs?: number;
  readStarted?: number;
  /** The page's pin outside the URL, or null for a read of independent history or a preview. */
  readSnapshot?: string | null;
  onRetryAfter?: (deadline: number) => void;
}
/**
 * The absolute Retry-After deadline. Seconds count from `received`, the time
 * the headers arrived. A date is already absolute. An unrepresentable or
 * malformed value gives null, so ordinary backoff applies.
 */
export function retryDeadline(
  value: string | null,
  received: number,
): number | null {
  if (!value) return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const at = received + Number(text) * 1000;
    return Number.isSafeInteger(at) ? at : null;
  }
  // Accept the three HTTP-date forms. Check the calendar date after parsing
  // because Date.parse normalizes dates such as February 31.
  const shortDay = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
  const fullDay =
    "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
  const day = "(?<day>[0-9]{2})";
  const month = "(?<month>[A-Z][a-z]{2})";
  const time = "(?<time>[0-9]{2}:[0-9]{2}:[0-9]{2})";
  const year = "(?<year>[0-9]{4})";
  const parts =
    text.match(new RegExp(`^${shortDay}, ${day} ${month} ${year} ${time} GMT$`))
      ?.groups ??
    text.match(
      new RegExp(`^${fullDay}, ${day}-${month}-(?<year>[0-9]{2}) ${time} GMT$`),
    )?.groups ??
    text.match(
      new RegExp(`^${shortDay} ${month} (?<day>[ 0-9][0-9]) ${time} ${year}$`),
    )?.groups;
  if (!parts) return null;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const number = months.indexOf(parts.month) + 1;
  if (!number) return null;
  const iso = (year: number) =>
    `${String(year).padStart(4, "0")}-${String(number).padStart(2, "0")}-${parts.day.padStart(2, "0").replace(" ", "0")}T${parts.time}.000Z`;
  let full = Number(parts.year);
  if (parts.year.length === 2) {
    const limit = new Date(received);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    full += limit.getUTCFullYear() - (limit.getUTCFullYear() % 100);
    if (Date.parse(iso(full)) > limit.getTime()) full -= 100;
  }
  const expected = iso(full);
  const at = Date.parse(expected);
  return Number.isSafeInteger(at) && new Date(at).toISOString() === expected
    ? Math.max(at, received)
    : null;
}
/** Adds the server's deadline to an error from a response that had one. */
function withDeadline(error: unknown, retryAt: number | null): unknown {
  if (retryAt !== null && error !== null && typeof error === "object")
    Object.assign(error, { retryAt });
  return error;
}
/** The absolute Retry-After deadline that an error carries, if any. */
export function retryAtOf(error: unknown): number | null {
  const at = (error as { retryAt?: unknown } | null)?.retryAt;
  return typeof at === "number" && Number.isFinite(at) ? at : null;
}
let newerVersion: Error | null = null;
/** Stops what this tab posts, because a newer version of the app has the storage. */
export function stopPosts(reason: Error) {
  newerVersion = reason;
}
/**
 * Every request to a server starts here. A signed record, AI help and a search
 * by meaning are posts, so an old tab sends no record and starts no paid call.
 */
export async function serverFetch(url: string, init: RequestInit) {
  if (newerVersion && init.method === "POST") throw newerVersion;
  return fetch(url, init);
}
export async function objectBytes(
  path: string,
  limit: number,
  options: RequestOptions = {},
): Promise<Uint8Array> {
  return (await objectBytesWithDeadline(path, limit, options)).bytes;
}
export const serverReadEvents = new EventTarget();
// Shared reads can finish after the page that started them closes.
let readPage: AbortSignal | undefined;
export function setReadPage(signal: AbortSignal) {
  readPage = signal;
}
export interface MissedRead {
  snapshot: string;
  started: number;
  expired: boolean;
}
function reportMissed(snapshot: string, started: number, expired = false) {
  serverReadEvents.dispatchEvent(new CustomEvent<MissedRead>("missed", {
    detail: { snapshot, started, expired },
  }));
}
function objectBytesWithDeadline(path: string, limit: number, options: RequestOptions) {
  const started = options.readStarted ?? performance.now();
  return readResponse(path, limit, options).catch((error: unknown) => {
    const expired = error instanceof RequestError && error.code === "snapshot_expired";
    if (expired ||
        (error instanceof RequestError && error.code === "resource_unavailable") ||
        (error instanceof TransportError && error.kind === "timeout")) {
      const snapshot =
        options.readSnapshot === undefined && (!options.method || options.method === "GET")
          ? new URLSearchParams(path.split("?")[1]).get("snapshot")
          : options.readSnapshot;
      if (hashId(snapshot) && localPeer(options.peer ?? selfPeer))
        reportMissed(snapshot, started, expired);
    }
    throw error;
  });
}

/** Reads a response and its absolute Retry-After deadline, if it has one. */
async function readResponse(
  path: string,
  limit: number,
  options: RequestOptions = {},
): Promise<{ bytes: Uint8Array; retryAt: number | null }> {
  const { onRetryAfter, readStarted: _started, readSnapshot: _snapshot, ...fetchOptions } = options;
  const page = readPage;
  const peer = options.peer ?? selfPeer;
  const signals = [AbortSignal.timeout(options.timeoutMs ?? 20000)];
  if (options.signal) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  let response: Response;
  try {
    signal.throwIfAborted();
    response = await serverFetch(`${peer.base}${path}`, {
      ...fetchOptions,
      credentials: "omit",
      signal,
    });
  } catch (error) {
    if (error === newerVersion) throw error;
    // A quota failure is a physical failure, not a lost connection. It keeps
    // its own error so package downloads can report it as running out of room.
    if ((error as { name?: string } | null)?.name === "QuotaExceededError")
      throw error;
    if ((error as { name?: string } | null)?.name === "TimeoutError")
      throw new TransportError("The server did not answer in time.", "timeout");
    if (options.signal?.aborted) throw error;
    throw new TransportError("No connection to the server.", "offline");
  }
  // Fix the server's deadline when the headers arrive. A later body failure
  // keeps it.
  const received = Date.now();
  const retryAt = retryDeadline(response.headers.get("retry-after"), received);
  if (retryAt !== null) onRetryAfter?.(retryAt);
  let bytes: Uint8Array;
  try {
    bytes = await readBounded(response, limit, signal);
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === "QuotaExceededError") throw error;
    if (response.ok) {
      // A damaged body never proves acceptance. The deadline still holds.
      if (name === "TimeoutError")
        throw withDeadline(
          new TransportError("The server did not answer in time.", "timeout"),
          retryAt,
        );
      if (options.signal?.aborted) throw error;
      if (error instanceof TypeError)
        throw withDeadline(
          new TransportError("No connection to the server.", "offline"),
          retryAt,
        );
      throw withDeadline(error, retryAt);
    }
    // An error answer keeps its status and deadline when its body is too
    // large, interrupted or late. The body is discarded, and the error uses
    // the plain status message. A damaged body never proves acceptance.
    if (name !== "TimeoutError" && options.signal?.aborted) throw error;
    bytes = new Uint8Array();
  }
  if (!response.ok) {
    let message = `Request failed (${response.status}).`;
    let code: string | null = null;
    let event: string | null = null;
    let field: string | null = null;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      if (typeof parsed.message === "string") message = parsed.message;
      if (typeof parsed.code === "string") code = parsed.code;
      if (typeof parsed.event === "string") event = parsed.event;
      if (typeof parsed.field === "string") field = parsed.field;
    } catch {}
    const error = new RequestError(
      response.status,
      message,
      code,
      retryAt === null ? null : Math.max(0, retryAt - received),
      retryAt,
      event,
      field,
    );
    if (error.unofferedView && localPeer(peer) && page && !page.aborted && !signal.aborted)
      serverReadEvents.dispatchEvent(
        new CustomEvent("unoffered-view", { detail: error.unofferedView }),
      );
    if (code === "starting" && localPeer(peer) &&
        (!options.method || options.method === "GET"))
      serverReadEvents.dispatchEvent(new CustomEvent("starting", { detail: error }));
    throw error;
  }
  return { bytes, retryAt };
}
/** Default byte limit for JSON API responses (16 MiB). */
export const API_BYTE_LIMIT = 16 * 1024 * 1024;
/** Byte limit for `/ranking-base` responses (16 MiB + 4 KiB). */
export const RANKING_BASE_BYTE_LIMIT = API_BYTE_LIMIT + 4 * 1024;
/** Byte limit for `/words/:id?inputs=1` responses (16 MiB + 4 MiB + 4 KiB). */
export const WORD_INPUTS_BYTE_LIMIT = API_BYTE_LIMIT + 4 * 1024 * 1024 + 4 * 1024;

export async function api<T = unknown>(
  path: string,
  options: RequestOptions = {},
  limit = API_BYTE_LIMIT,
): Promise<T> {
  return (await apiWithDeadline<T>(path, options, limit)).value;
}
/** Parses a JSON answer. A parse error keeps the response's deadline. */
async function apiWithDeadline<T>(
  path: string,
  options: RequestOptions,
  limit = API_BYTE_LIMIT,
): Promise<{ value: T; retryAt: number | null }> {
  const { bytes, retryAt } = await objectBytesWithDeadline(
    path,
    limit,
    options,
  );
  try {
    return {
      value: JSON.parse(new TextDecoder().decode(bytes)) as T,
      retryAt,
    };
  } catch (error) {
    throw withDeadline(error, retryAt);
  }
}
/** Validates a receipt answer. An unusable receipt keeps the deadline. */
async function receiptWithDeadline(
  path: string,
  options: RequestOptions,
): Promise<Receipt> {
  const { value, retryAt } = await apiWithDeadline(path, options);
  try {
    return validateReceipt(value);
  } catch (error) {
    throw withDeadline(error, retryAt);
  }
}
/** Fetches and verifies one signed envelope. */
export async function getEnvelope(
  id: string,
  snapshot?: string,
  options: RequestOptions = {},
): Promise<Envelope> {
  return (await getCheckedEnvelope(id, snapshot, options)).envelope;
}
export async function getCheckedEnvelope(
  id: string,
  snapshot: string | undefined,
  options: RequestOptions,
) {
  const bytes = await objectBytes(
    `/events/${encodeURIComponent(id)}${snapshot ? `?snapshot=${encodeURIComponent(snapshot)}` : ""}`,
    20480,
    options,
  );
  const { action_valid } = verifyEnvelope(bytes);
  const envelope = JSON.parse(canonicalize(bytes)) as Envelope;
  if (envelope.id !== id)
    throw new Error("The returned event does not match this link.");
  return { envelope, actionValid: action_valid as boolean };
}
/** Fetches a body and compares its hash and byte length with the signed header. */
export async function getBody(
  hash: string,
  size: number,
  snapshot?: string,
  options: RequestOptions = {},
): Promise<unknown> {
  const bytes = utf8(
    canonicalize(
      await objectBytes(
        `/bodies/${encodeURIComponent(hash)}${snapshot ? `?snapshot=${encodeURIComponent(snapshot)}` : ""}`,
        262144,
        options,
      ),
    ),
  );
  if (contentHash(bytes) !== hash || bytes.length !== size)
    throw new Error("The body did not match its signed hash.");
  return JSON.parse(new TextDecoder().decode(bytes));
}
export interface LoadedRecord<B = unknown> {
  envelope: Envelope;
  body: B | null;
  /** Original authenticated JSON, before definition defaults. */
  rawBody: unknown | null;
  /** Why the body is unavailable, when it is. */
  bodyError: string | null;
  /** The error that left the body unread, when the read failed. */
  bodyCause?: unknown;
}
const recordCache = new Map<string, Promise<LoadedRecord>>();
const envelopeCache = new Map<string, Promise<Envelope>>();
function recordKey(
  id: string,
  snapshot: string | undefined,
  options: RequestOptions,
) {
  return `${options.peer?.id ?? "self"}|${snapshot ?? ""}|${id}`;
}
/** A shared read stays up when one caller leaves. That caller must ignore the result. */
function sharedRequest(options: RequestOptions): RequestOptions {
  const request = { ...options };
  delete request.signal;
  return request;
}
/** Fetches and verifies one envelope. Callers for the same peer, snapshot and event share it. */
export function loadEnvelope(
  id: string,
  snapshot?: string,
  options: RequestOptions = {},
): Promise<Envelope> {
  const key = recordKey(id, snapshot, options);
  let pending = envelopeCache.get(key);
  if (!pending) {
    pending = getEnvelope(id, snapshot, sharedRequest(options));
    envelopeCache.set(key, pending);
    pending.catch(() => {
      if (envelopeCache.get(key) === pending) envelopeCache.delete(key);
    });
  }
  return pending;
}
/** Drops one cached record so the next read fetches its body again. The envelope stays. */
export function releaseRecord(
  id: string,
  snapshot?: string,
  options: RequestOptions = {},
) {
  recordCache.delete(recordKey(id, snapshot, options));
}
/** Loads an envelope and its body and checks the body against the action rules. */
export function loadRecord<B = unknown>(
  id: string,
  snapshot?: string,
  options: RequestOptions = {},
): Promise<LoadedRecord<B>> {
  const key = recordKey(id, snapshot, options);
  let pending = recordCache.get(key);
  if (!pending) {
    const request = sharedRequest({ ...options, readStarted: performance.now() });
    pending = (async () => {
      const envelope = await loadEnvelope(id, snapshot, request);
      let body: unknown = null;
      let bodyError: string | null = null;
      let rawBody: unknown = null;
      let readError: RequestError | null = null;
      if (envelope.header.content) {
        try {
          body = await getBody(
            envelope.header.content.hash,
            envelope.header.content.bytes,
            snapshot,
            request,
          );
          const inspected = inspectBody(
            utf8(JSON.stringify(envelope)),
            utf8(canonicalize(utf8(JSON.stringify(body)))),
          );
          if (inspected.availability !== "valid")
            throw new Error(
              "This signed body does not satisfy the format rules. Its content is unavailable.",
            );
          rawBody = body;
          if (envelope.header.action.kind === "definition.publish")
            body = interpretDefinition(body);
        } catch (error) {
          body = null;
          bodyError =
            error instanceof Error ? error.message : "The body is unavailable.";
          readError = error instanceof RequestError ? error : null;
          // A missing body in an immutable snapshot stays missing there.
          // Other failures, and unpinned absence, can recover on the next read.
          const snapshotAbsence =
            snapshot &&
            error instanceof RequestError &&
            error.status === 404 &&
            error.code === "missing";
          if (!snapshotAbsence && recordCache.get(key) === pending)
            recordCache.delete(key);
        }
      }
      const loaded: LoadedRecord = {
        envelope,
        body,
        rawBody,
        bodyError,
        bodyCause: readError ?? undefined,
      };
      return loaded;
    })();
    recordCache.set(key, pending);
    pending.catch(() => {
      if (recordCache.get(key) === pending) recordCache.delete(key);
    });
  }
  return pending as Promise<LoadedRecord<B>>;
}
export const loadDefinition = (
  id: string,
  snapshot?: string,
  options: RequestOptions = {},
) => loadRecord<DefinitionBody>(id, snapshot, options);
export function clearRecordCache() {
  recordCache.clear();
  envelopeCache.clear();
}

/* Response validation */
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function validateReceipt(value: unknown): Receipt {
  if (
    !isObject(value) ||
    !eventId(value.id) ||
    typeof value.admission !== "string" ||
    !["accepted", "duplicate", "refused"].includes(value.admission) ||
    typeof value.interpretation !== "string" ||
    !["effective", "pending", "suspended", "inert", "unavailable"].includes(
      value.interpretation,
    ) ||
    typeof value.body_status !== "string" ||
    !["none", "present", "missing", "withheld", "invalid"].includes(
      value.body_status,
    ) ||
    !Array.isArray(value.reasons) ||
    value.reasons.some((reason) => typeof reason !== "string") ||
    !(
      value.ignored_safe === undefined ||
      (Array.isArray(value.ignored_safe) && value.ignored_safe.every(eventId))
    ) ||
    !(value.cursor === null || typeof value.cursor === "string") ||
    !(value.snapshot === null || hashId(value.snapshot)) ||
    !eventId(value.view) ||
    !(value.body_hash === null || hashId(value.body_hash))
  )
    throw new Error(
      "The server returned an invalid receipt. Delivery remains unknown.",
    );
  if (!(value.envelope_hash === null || hashId(value.envelope_hash)))
    throw new Error(
      "The receipt does not name the stored envelope. Delivery remains unknown.",
    );
  return value as unknown as Receipt;
}
export async function getReceipt(id: string, options: RequestOptions = {}) {
  return receiptWithDeadline(`/receipts/${encodeURIComponent(id)}`, options);
}
// This page session tracks only records whose local delivery it confirmed.
const acceptedAwaitingView = new Map<string, Receipt>();
export const viewPending = (receipt: Receipt) =>
  receipt.reasons.some((reason) =>
    ["index_lag", "evaluation_pending"].includes(reason),
  );
export const localPeer = (peer: Peer = selfPeer) =>
  peer.id === selfPeer.id &&
  new URL(peer.base, location.origin).href.replace(/\/$/, "") ===
    new URL(selfPeer.base, location.origin).href.replace(/\/$/, "");

/** Call only after delivery confirms the signed envelope and required body. */
export function rememberAcceptedReceipt(receipt: Receipt, peer: Peer) {
  if (!localPeer(peer)) return false;
  if (viewPending(receipt)) {
    acceptedAwaitingView.set(receipt.id, receipt);
    return true;
  } else {
    const pending = acceptedAwaitingView.get(receipt.id);
    if (
      receipt.snapshot !== null &&
      pending?.envelope_hash === receipt.envelope_hash &&
      pending?.body_hash === receipt.body_hash &&
      pending?.body_status === receipt.body_status &&
      pending?.cursor === receipt.cursor
    )
      acceptedAwaitingView.delete(receipt.id);
  }
  return false;
}
export function hasPendingMaterialization() {
  return acceptedAwaitingView.size > 0;
}
export class MaterializationPendingError extends Error {
  constructor() {
    super(
      "This server stored your records. Its view is still updating. Refresh this page to check again.",
    );
  }
}
/** Exact representation and admission position confirmed by both receipts. */
export function receiptBindingMatches(receipt: Receipt, accepted: Receipt) {
  return (
    receipt.id === accepted.id &&
    receipt.admission !== "refused" &&
    receipt.envelope_hash === accepted.envelope_hash &&
    receipt.body_hash === accepted.body_hash &&
    receipt.body_status === accepted.body_status &&
    receipt.cursor === accepted.cursor
  );
}
/** Clear only the exact admission binding with saved completion evidence. */
export function forgetMaterializedReceipt(accepted: Receipt) {
  const pending = acceptedAwaitingView.get(accepted.id);
  if (pending && receiptBindingMatches(accepted, pending))
    acceptedAwaitingView.delete(accepted.id);
}
export function receiptMaterialized(receipt: Receipt, accepted: Receipt) {
  return (
    receiptBindingMatches(receipt, accepted) &&
    receipt.snapshot !== null &&
    !viewPending(receipt)
  );
}
/** Network failures, timeouts, rate limits, and server errors can resolve within the deadline. */
export function transientReceiptFailure(error: unknown) {
  return (
    error instanceof TransportError ||
    (error instanceof RequestError &&
      (error.status === 408 ||
        error.status === 429 ||
        (error.status >= 500 && error.status < 600)))
  );
}
export function retryWait(at: number, deadline: number, signal: AbortSignal) {
  if (at >= deadline) throw new MaterializationPendingError();
  return new Promise<void>((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, Math.max(200, at - Date.now()));
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}
/** Wait for local accepted records, without changing their delivery state. */
export async function waitForMaterialization(
  options: RequestOptions,
  wait: {
    completed?: (accepted: Receipt) => Promise<void>;
    unconfirmable?: (accepted: Receipt) => Promise<void>;
    receipts?: ReadonlySet<Receipt>;
    signal?: AbortSignal;
    deadline?: number;
    timeoutMs?: number;
  } = {},
) {
  const selected = () =>
    [...acceptedAwaitingView].filter(
      ([, receipt]) =>
        !wait.receipts ||
        [...wait.receipts].some((accepted) =>
          receiptBindingMatches(receipt, accepted),
        ),
    );
  if (!localPeer(options.peer) || !selected().length) return;
  const controller = new AbortController();
  const timeout = wait.timeoutMs ?? 15000, deadline = wait.deadline ?? Date.now() + timeout;
  const signal = AbortSignal.any([
    controller.signal,
    wait.signal ?? AbortSignal.timeout(timeout),
    ...(options.signal ? [options.signal] : []),
  ]);
  try {
    while (selected().length) {
      signal.throwIfAborted();
      // At most four receipt reads share this round's deadline.
      const batch = selected();
      let next = 0, retryAt = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, batch.length) }, async () => {
          for (;;) {
            signal.throwIfAborted();
            const entry = retryAt > Date.now() ? undefined : batch[next++];
            if (!entry) return;
            const [id, accepted] = entry;
            let receipt: Receipt;
            try {
              receipt = await getReceipt(id, {
                ...options,
                signal,
                cache: "no-store",
              });
            } catch (error) {
              signal.throwIfAborted();
              retryAt = Math.max(retryAt, retryAtOf(error) ?? 0);
              if (transientReceiptFailure(error)) continue;
              if (wait.unconfirmable) {
                await wait.unconfirmable(accepted);
                forgetMaterializedReceipt(accepted);
                continue;
              }
              throw error;
            }
            if (
              receiptMaterialized(receipt, accepted) &&
              acceptedAwaitingView.get(id) === accepted
            ) {
              await wait.completed?.(accepted);
              signal.throwIfAborted();
              if (acceptedAwaitingView.get(id) === accepted)
                acceptedAwaitingView.delete(id);
            } else if (
              wait.unconfirmable &&
              (!receiptBindingMatches(receipt, accepted) ||
                !viewPending(receipt))
            ) {
              await wait.unconfirmable(accepted);
              forgetMaterializedReceipt(accepted);
            }
          }
        }),
      );
      if (!selected().length) return;
      await retryWait(retryAt, deadline, signal);
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new MaterializationPendingError();
  } finally {
    controller.abort();
  }
}
export function httpsUrl(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value.startsWith("https://") ||
    /\s/.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}
export async function getCapabilities(
  options: RequestOptions = {},
): Promise<Capabilities> {
  const value = await api<unknown>("/capabilities", options);
  if (
    !isObject(value) ||
    !isObject(value.features) ||
    typeof value.server_id !== "string"
  )
    throw new Error("The server returned invalid capabilities.");
  return value as unknown as Capabilities;
}
export async function getManifest(
  options: RequestOptions & { fresh?: boolean } = {},
): Promise<Manifest> {
  if (options.fresh) await waitForMaterialization(options);
  const value = await api<unknown>("/manifest", options);
  if (
    !isObject(value) ||
    !hashId(value.snapshot) ||
    (value.view !== undefined && !eventId(value.view)) ||
    (value.served_views !== undefined &&
      (!Array.isArray(value.served_views) ||
        !value.served_views.every(eventId) ||
        (!eventId(value.view) || !value.served_views.includes(value.view)))) ||
    (value.packages_available !== undefined &&
      typeof value.packages_available !== "boolean") ||
    !Array.isArray(value.packages) ||
    value.packages.length > 4096 ||
    value.packages.some(
      (p) =>
        !isObject(p) ||
        !languageTag(p.language) ||
        !hashId(p.hash) ||
        typeof p.bytes !== "number",
    )
  )
    throw new Error("The server returned an invalid manifest.");
  return value as unknown as Manifest;
}
const rational = (value: unknown) =>
  isObject(value) &&
  /^-?\d+$/.test(String(value.numerator)) &&
  /^\d+$/.test(String(value.denominator)) &&
  String(value.denominator) !== "0";
const interval = (value: unknown) =>
  Array.isArray(value) && value.length === 2 && value.every(rational);
function accountKey(value: unknown): value is AccountKey {
  if (
    !isObject(value) ||
    typeof value.origin !== "string" ||
    typeof value.account !== "number" ||
    !Number.isSafeInteger(value.account) ||
    value.account <= 0
  )
    return false;
  return isHttpsOrigin(value.origin);
}
const sortedIds = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((id, i) => eventId(id) && (i === 0 || value[i - 1] < id));
const uncountedRecords = (value: unknown): value is UncountedRecords =>
  isObject(value) && sortedIds(value.definitions) && sortedIds(value.rafsi);
const codes = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((code) => typeof code === "string");
const nullableEvent = (value: unknown) => value === null || eventId(value);
function publicationStatus(value: unknown): value is PublicationStatus {
  return (
    isObject(value) &&
    Object.keys(value).length === 10 &&
    eventId(value.event) &&
    typeof value.state === "string" &&
    ["active", "deprecated", "conflicted", "uncertain", "unavailable"].includes(
      String(value.state),
    ) &&
    sortedIds(value.frontier) &&
    codes(value.reasons) &&
    nullableEvent(value.deciding_claim) &&
    typeof value.authority === "string" &&
    ["native", "source-account", "none", "uncertain"].includes(
      String(value.authority),
    ) &&
    (value.controller === null || identityId(value.controller)) &&
    nullableEvent(value.claim) &&
    typeof value.account_authority_applied === "boolean" &&
    (value.account_control === null ||
      (accountKey(value.account_control) &&
        Object.keys(value.account_control).length === 2)) &&
    statusAccountFields(value)
  );
}
/**
 * The account fields that each authority allows. Only the account pass sets
 * a period, a deciding period or source-account authority, and that pass
 * runs exactly for the statuses with account_authority_applied.
 *
 * | applied | authority      | account_control | controller | claim    | deciding_claim |
 * | ------- | -------------- | --------------- | ---------- | -------- | -------------- |
 * | false   | native         | null            | set        | null     | null           |
 * | false   | none           | null or set     | null       | null     | null           |
 * | false   | uncertain      | null            | null       | null     | null           |
 * | false   | source-account | not allowed     |            |          |                |
 * | true    | source-account | set             | set        | set      | null or set    |
 * | true    | none           | set             | null       | null/set | null or set    |
 * | true    | uncertain      | set             | null/set   | set if a controller, else null/set | null or set |
 * | true    | native         | not allowed     |            |          |                |
 */
function statusAccountFields(value: Record<string, unknown>): boolean {
  const reference = value.account_control !== null;
  const controller = value.controller !== null;
  const claim = value.claim !== null;
  if (!value.account_authority_applied) {
    if (claim || value.deciding_claim !== null) return false;
    switch (value.authority) {
      case "native":
        return !reference && controller;
      case "none":
        return !controller;
      case "uncertain":
        // Only the native pass gives uncertain authority without the
        // account pass, and native publications have no account.
        return !reference && !controller;
      default:
        return false;
    }
  }
  if (!reference) return false;
  switch (value.authority) {
    case "source-account":
      return controller && claim;
    case "none":
      return !controller;
    case "uncertain":
      // The pass sets a controller only with its period.
      return !controller || claim;
    default:
      return false;
  }
}
function checkScore(score: unknown, invalid: () => Error) {
  if (
    !isObject(score) ||
    typeof score.target !== "string" ||
    !interval(score.support) ||
    !interval(score.opposition) ||
    !interval(score.net) ||
    !Number.isSafeInteger(score.direct_reviewers) ||
    !["active", "deprecated", "conflicted", "unavailable"].includes(
      String(score.status),
    )
  )
    throw invalid();
  if (score.reviewers !== undefined) {
    if (
      !Array.isArray(score.reviewers) ||
      score.reviewers.length > 64 ||
      typeof score.reviewers_complete !== "boolean" ||
      !score.reviewers.every(
        (r) =>
          isObject(r) &&
          identityId(r.identity) &&
          (r.verdict === "bless" || r.verdict === "curse") &&
          (r.weight === null || interval(r.weight)) &&
          (r.root === null || rational(r.root)) &&
          typeof r.blocked === "boolean" &&
          Array.isArray(r.incoming) &&
          r.incoming.every(identityId) &&
          Number.isSafeInteger(r.incoming_count) &&
          typeof r.incoming_complete === "boolean" &&
          typeof r.multiple_routes === "boolean",
      )
    )
      throw invalid();
  }
}

interface ExactConversion extends ConversionReference {
  status_version: number;
  snapshot: string;
  view: string;
  status: ConversionStatus;
  calculation: WordResponse["calculation"];
  score: WordResponse["scores"][number] | null;
  ranking_failure?: "resource_unavailable";
}

export async function getConversion(
  id: string, descriptor: VirtualDescriptor, signal: AbortSignal, snapshot?: string, personal = false,
) {
  const query = new URLSearchParams({ ...descriptor });
  const view = preferredView;
  if (view) query.set("view", view);
  if (snapshot) query.set("snapshot", snapshot);
  const started = performance.now();
  const result = await api<ExactConversion>(
    `/virtual-definitions/${encodeURIComponent(id)}?${query}`, { signal },
  );
  const invalid = () => new Error("The server returned an invalid conversion response.");
  if (result.status_version !== STATE_EXPORT_VERSION ||
      result.id !== id || !hashId(result.snapshot) || !eventId(result.view) ||
      (view && result.view !== view) || (snapshot && result.snapshot !== snapshot) ||
      result.descriptor.base !== descriptor.base || result.descriptor.conversion !== descriptor.conversion ||
      result.descriptor.rule !== descriptor.rule || !hashId(result.base_body))
    throw invalid();
  if (result.score) {
    checkScore(result.score, invalid);
    if (result.score.target !== id) throw invalid();
    if (!result.calculation || !describeProfile(result.calculation.algorithm).known)
      result.score = null;
  }
  if (!personal && result.ranking_failure === "resource_unavailable" && !signal.aborted)
    reportMissed(result.snapshot, started);
  return result;
}

export function validateWord(value: unknown, id: string, withSpelling = false): WordResponse {
  const invalid = () =>
    new Error("The server returned an invalid word response.");
  if (
    !isObject(value) ||
    !hashId(value.snapshot) ||
    !eventId(value.view) ||
    value.status_version !== STATE_EXPORT_VERSION ||
    !(
      value.word === null ||
      (isObject(value.word) &&
        value.word.language === "jbo" &&
        typeof value.word.spelling === "string")
    ) ||
    !Array.isArray(value.definitions) ||
    !value.definitions.every(eventId) ||
    !Array.isArray(value.rafsi) ||
    !value.rafsi.every(eventId) ||
    !uncountedRecords(value.outside_retained_history) ||
    !uncountedRecords(value.cutoff_pending) ||
    !Array.isArray(value.assignments) ||
    !Array.isArray(value.scores) ||
    !Array.isArray(value.statuses) ||
    !value.statuses.every(publicationStatus) ||
    !Array.isArray(value.layers) ||
    !Array.isArray(value.unavailable_scores) ||
    !(value.calculation === null || isObject(value.calculation))
  )
    throw invalid();
  if (
    value.ranking_failure !== undefined &&
    (value.ranking_failure !== "resource_unavailable" ||
      value.calculation !== null ||
      value.scores.length ||
      value.layers.length)
  )
    throw invalid();
  if (value.statuses.length !== value.definitions.length) throw invalid();
  const definitions = new Set(value.definitions);
  let previous = "";
  for (const status of value.statuses) {
    if (status.event <= previous || !definitions.delete(status.event))
      throw invalid();
    previous = status.event;
  }
  const virtuals = withSpelling ? new Set<string>() : null;
  if (virtuals) {
    if (!Array.isArray(value.virtuals) || !Array.isArray(value.virtual_statuses))
      throw invalid();
    for (const reference of value.virtuals)
      virtuals.add(reference.id);
  }
  for (const score of value.scores) checkScore(score, invalid);
  for (const layer of value.layers)
    if (!Array.isArray(layer) || !layer.every((id) => eventId(id) || virtuals?.has(id)))
      throw invalid();
  for (const assignment of value.assignments)
    if (
      !isObject(assignment) ||
      typeof assignment.id !== "string" ||
      !Array.isArray(assignment.claims) ||
      !["eligible", "inactive", "unknown"].includes(String(assignment.status))
    )
      throw invalid();
  void id;
  const word = value as unknown as WordResponse;
  if (withSpelling) word.withSpelling = true;
  // A calculation profile this client does not know gives no scores and no
  // order. The name stays visible, and nothing substitutes another calculation.
  if (word.calculation && !describeProfile(word.calculation.algorithm).known)
    return {
      ...word,
      scores: [],
      layers: [],
      unavailable_scores: [
        ...new Set([
          ...word.unavailable_scores,
          ...word.scores.map((score) => score.target),
        ]),
      ],
    };
  return word;
}
/**
 * The signed view the reader chose by event ID, or null for the server's
 * selected view. Requests that take a view use it unless a caller names one.
 */
let preferredView: string | null = null;
export function setPreferredView(view: string | null) {
  // Saving another setting applies the same view again. Kept answers
  // stay valid then, so only a new view clears them.
  if (view === preferredView) return;
  preferredView = view;
  forgetHere();
}
export function getPreferredView(): string | null {
  return preferredView;
}
const wordCache = new Map<string, Promise<WordResponse>>();
/**
 * A copy of request options for a reader that waits before its request. The
 * peer is copied as well, so a caller that changes its peer object during
 * the wait cannot send the request to another endpoint.
 */
function fixedRequest<T extends RequestOptions>(options: T): T {
  return options.peer
    ? { ...options, peer: { ...options.peer } }
    : { ...options };
}
export function getWord(
  id: string,
  options: RequestOptions & {
    snapshot?: string;
    view?: string | null;
    fresh?: boolean;
    spelling?: string;
    draftSpelling?: string;
    reviewers?: boolean;
    inputs?: boolean;
  } = {},
) {
  // Read the pin once. The URL, the cache key and the answer check all use
  // these values, even if the caller changes its options later.
  const snapshot = options.snapshot || null;
  const view = options.view !== undefined ? options.view : preferredView;
  // The request options and the peer are copied too, so the endpoint stays
  // the one that the cache key names after the materialization wait.
  const request = fixedRequest(options);
  const peer = request.peer ?? selfPeer;
  const withInputs = Boolean(options.inputs && localPeer(peer));
  const query = new URLSearchParams();
  if (snapshot) query.set("snapshot", snapshot);
  if (view) query.set("view", view);
  if (options.spelling) query.set("spelling", options.spelling);
  if (options.reviewers) query.set("reviewers", "1");
  if (withInputs) query.set("inputs", "1");
  const draftSpelling = options.draftSpelling;
  if (draftSpelling) query.set("spelling", draftSpelling);
  const key = `${peer.id}|${peer.base}|${id}|${query}`;
  if (request.fresh || keyChangePending()) wordCache.delete(key);
  let pending = wordCache.get(key);
  if (!pending) {
    const limit = withInputs ? WORD_INPUTS_BYTE_LIMIT : API_BYTE_LIMIT;
    const started = performance.now();
    pending = (async () => {
      if (request.fresh && !snapshot) await waitForMaterialization(request);
      if (draftSpelling) {
        const pin = new URLSearchParams(query);
        pin.delete("spelling");
        return api<unknown>(`/words/${encodeURIComponent(id)}${pin.size ? "?" + pin : ""}`, {
          ...request, method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ spelling: draftSpelling }),
        }, limit);
      }
      return api<unknown>(
        `/words/${encodeURIComponent(id)}${query.size ? `?${query}` : ""}`,
        request,
        limit,
      );
    })().then((value) => {
      const word = validateWord(value, id, query.has("spelling"));
      // A pinned read must answer for that pin. Otherwise its evidence
      // links would name another snapshot or view.
      if (
        (snapshot && word.snapshot !== snapshot) ||
        (view && word.view !== view)
      )
        throw new Error(
          "The server answered the word request for another snapshot or view.",
        );
      const incomplete = withInputs
        ? word.ranking_inputs == null
        : word.ranking_failure || (!word.calculation && word.unavailable_scores.length);
      if (incomplete) {
        forget();
        if ((!request.fresh || request.signal) && !request.signal?.aborted && localPeer(peer))
          reportMissed(word.snapshot, started);
      }
      return word;
    });
    wordCache.set(key, pending);
    // The next page does not join a read that ends with the page that began it.
    const forget = () => {
      if (wordCache.get(key) === pending) wordCache.delete(key);
    };
    request.signal?.addEventListener("abort", forget);
    pending
      .finally(() => request.signal?.removeEventListener("abort", forget))
      .catch(forget);
    // Word responses change with new admissions. Keep them briefly.
    setTimeout(forget, 15000);
  }
  // Each caller gets its own copy, so no caller can change the cached
  // answer that a later reader of the same pin receives.
  return pending.then((word) => structuredClone(word));
}
type EvidencePin = Readonly<Pick<WordResponse, "snapshot" | "view">>;

export function validateAccountControl(
  value: unknown,
  account: AccountKey,
  pin: EvidencePin,
): AccountControlResponse {
  if (
    !isObject(value) ||
    Object.keys(value).length !== 12 ||
    typeof value.row_present !== "boolean" ||
    value.snapshot !== pin.snapshot ||
    value.view !== pin.view ||
    value.origin !== account.origin ||
    value.account !== account.account ||
    typeof value.state !== "string" ||
    !["unclaimed", "controlled", "disputed", "unavailable"].includes(
      String(value.state),
    ) ||
    !sortedIds(value.controller_candidates) ||
    !sortedIds(value.current_observations) ||
    !sortedIds(value.chain) ||
    !codes(value.reasons) ||
    !Array.isArray(value.contributions) ||
    !value.contributions.every(
      (row, i, rows) =>
        isObject(row) &&
        Object.keys(row).length === 3 &&
        identityId(row.witness) &&
        (i === 0 || rows[i - 1].witness < row.witness) &&
        sortedIds(row.claims) &&
        sortedIds(row.observations),
    ) ||
    !Array.isArray(value.certificates) ||
    !value.certificates.every(
      (row, i, rows) =>
        isObject(row) &&
        Object.keys(row).length === 3 &&
        eventId(row.policy) &&
        eventId(row.claim) &&
        sortedIds(row.observations) &&
        (i === 0 ||
          rows[i - 1].policy < row.policy ||
          (rows[i - 1].policy === row.policy && rows[i - 1].claim < row.claim)),
    ) ||
    !accountRowFields(value as unknown as AccountRowShape) ||
    (!value.row_present &&
      (value.state !== "unclaimed" ||
        value.contributions.length > 0 ||
        value.certificates.length > 0 ||
        value.controller_candidates.length > 0 ||
        value.current_observations.length > 0 ||
        value.chain.length > 0 ||
        value.reasons.length > 0))
  )
    throw new Error("The server returned invalid account evidence.");
  return value as unknown as AccountControlResponse;
}

interface AccountRowShape {
  state: string;
  controller_candidates: string[];
  current_observations: string[];
  chain: string[];
  contributions: { claims: string[]; observations: string[] }[];
  certificates: { observations: string[] }[];
}
/**
 * The rules that every account row of an available evaluation meets. Each
 * rule names the restore check in crates/jvc-state/src/incremental.rs that
 * guarantees it. Each contribution row is one current witness group.
 *
 * | state       | controller_candidates | contributions               | current_observations                |
 * | ----------- | --------------------- | --------------------------- | ----------------------------------- |
 * | controlled  | exactly 1             | 1 or more, each claims [c]  | first observation of each group     |
 * | disputed    | 2 or more             | any                         | empty                               |
 * | unclaimed   | 0 or 1                | not unanimous for one claim | empty                               |
 * | unavailable | any                   | any                         | empty                               |
 *
 * In every state, the candidates are the union of the group claims, each
 * group claim comes from that group's observations, no observation belongs
 * to two groups, and every certificate has observations. A controlled row
 * has its candidate in the chain.
 */
function accountRowFields(row: AccountRowShape): boolean {
  const groups = row.contributions;
  // incremental.rs:3155: a group's claims are the claims of its own
  // observations, so a group with claims has observations, and each
  // observation names one claim.
  if (
    groups.some(
      (group) =>
        group.claims.length > group.observations.length ||
        (group.observations.length > 0 && group.claims.length === 0),
    )
  )
    return false;
  // incremental.rs:3135: each observation is issued by its group's witness
  // actor, so no observation belongs to two groups.
  const observations = groups.flatMap((group) => group.observations);
  if (new Set(observations).size !== observations.length) return false;
  // incremental.rs:3165: the candidates are the union of the group claims.
  const claimed = [...new Set(groups.flatMap((group) => group.claims))].sort();
  if (
    claimed.length !== row.controller_candidates.length ||
    claimed.some((claim, i) => claim !== row.controller_candidates[i])
  )
    return false;
  // incremental.rs:3221: every certificate has observations.
  if (row.certificates.some((certificate) => !certificate.observations.length))
    return false;
  // incremental.rs:3263: an available account has a controller exactly
  // when every group claims the same single candidate.
  const unanimous =
    row.controller_candidates.length === 1 &&
    groups.length > 0 &&
    groups.every((group) => group.claims.length === 1);
  if (row.state !== "unavailable" && unanimous !== (row.state === "controlled"))
    return false;
  // incremental.rs:3168: more than one candidate is a dispute, unless the
  // account is unavailable.
  if (row.state === "disputed" && row.controller_candidates.length < 2)
    return false;
  if (row.state === "unclaimed" && row.controller_candidates.length > 1)
    return false;
  if (row.state !== "controlled") return row.current_observations.length === 0;
  // incremental.rs:3210: the controller belongs to the chain.
  if (!row.chain.includes(row.controller_candidates[0])) return false;
  // incremental.rs:3300: the selection is the first maximal observation of
  // each group, as a sorted set.
  const selected = [
    ...new Set(groups.map((group) => group.observations[0])),
  ].sort();
  return (
    selected.length === row.current_observations.length &&
    selected.every((id, i) => id === row.current_observations[i])
  );
}

type AccountPinCache = Map<string, Promise<AccountControlResponse>>;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

// Any reader that holds its pin keeps the shared cache for that pin alive.
const ownedAccountPins = new WeakMap<EvidencePin, Set<AccountPinCache>>();
const accountPins = new Map<string, WeakRef<AccountPinCache>>();
const expiredAccountPins = new FinalizationRegistry<{
  key: string;
  reference: WeakRef<AccountPinCache>;
}>(({ key, reference }) => {
  if (accountPins.get(key) === reference) accountPins.delete(key);
});

function accountPinCache(
  peer: Peer,
  pin: EvidencePin,
  scope: { snapshot: string; view: string },
): AccountPinCache {
  const key = JSON.stringify([peer.id, peer.base, scope.snapshot, scope.view]);
  let cache = accountPins.get(key)?.deref();
  if (!cache) {
    cache = new Map();
    const reference = new WeakRef(cache);
    accountPins.set(key, reference);
    expiredAccountPins.register(cache, { key, reference });
  }
  let owned = ownedAccountPins.get(pin);
  if (!owned) ownedAccountPins.set(pin, (owned = new Set()));
  owned.add(cache);
  return cache;
}

function waitForAccount(
  pending: Promise<AccountControlResponse>,
  signal: AbortSignal | null | undefined,
): Promise<AccountControlResponse> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    void pending.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", cancel);
    });
  });
}

export function getAccountControl(
  account: AccountKey,
  pin: EvidencePin,
  options: RequestOptions = {},
): Promise<AccountControlResponse> {
  // Read the account and the pin once. The URL, the cache key and the
  // answer check all use these copies, even if the caller changes its
  // objects while the request runs.
  const target = { origin: account?.origin, account: account?.account };
  const scope = { snapshot: pin?.snapshot, view: pin?.view };
  if (!accountKey(target) || !hashId(scope.snapshot) || !eventId(scope.view)) {
    return Promise.reject(new Error("The account evidence link is invalid."));
  }
  const exact = scope as { snapshot: string; view: string };
  const { signal, ...request } = options;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const cache = accountPinCache(request.peer ?? selfPeer, pin, exact);
  const key = target.origin + "#" + target.account;
  let pending = cache.get(key);
  if (!pending) {
    const query = new URLSearchParams({
      origin: target.origin,
      account: String(target.account),
      snapshot: exact.snapshot,
      view: exact.view,
    });
    // Every reader of this pin shares the answer, so it is frozen,
    // including its nested evidence lists.
    pending = api<unknown>(`/account-control?${query}`, request).then((value) =>
      deepFreeze(validateAccountControl(value, target, exact)),
    );
    cache.set(key, pending);
    void pending.catch(() => cache.delete(key));
  }
  return waitForAccount(pending, signal);
}

export async function getPublicationEvidence(
  status: PublicationStatus,
  pin: EvidencePin,
  options: RequestOptions = {},
) {
  // Read the publication once, before the network wait. A caller that
  // changes its object while the request runs cannot change this join.
  const publication = {
    reference: status.account_control
      ? {
          origin: status.account_control.origin,
          account: status.account_control.account,
        }
      : null,
    applied: status.account_authority_applied,
    state: status.state,
    claim: status.claim,
    deciding: status.deciding_claim,
    frontier: status.frontier.length,
    pending: status.reasons.includes("carry_or_authority_pending"),
  };
  const account = publication.reference
    ? await getAccountControl(publication.reference, pin, options)
    : null;
  if (account && !account.row_present)
    throw new Error("The publication refers to missing account evidence.");
  const disagreement =
    account && publication.applied ? appliedJoin(publication, account) : null;
  if (disagreement) throw new Error(disagreement);
  return {
    witness_contributions: account?.contributions ?? [],
    controller_candidates: publication.applied
      ? (account?.controller_candidates ?? [])
      : [],
    observations: publication.applied
      ? (account?.current_observations ?? [])
      : [],
  };
}
/**
 * How an applied status disagrees with its account row, or null when it
 * agrees. The browser checks of account rows are partial. Issue #188 tracks
 * the full rule set that checkpoint restore applies.
 */
function appliedJoin(
  publication: {
    state: string;
    claim: string | null;
    deciding: string | null;
    frontier: number;
    pending: boolean;
  },
  account: AccountControlResponse,
): string | null {
  // The account pass copies the account's selected period into the status
  // claim (accounts.rs:819, restore check incremental.rs:2799). Only a
  // controlled row has a selected period, its sole candidate.
  const period =
    account.state === "controlled" ? account.controller_candidates[0] : null;
  if (publication.claim !== period)
    return "The publication and its account evidence name different periods.";
  // An unavailable account makes the publication unavailable before any
  // period decides it (accounts.rs:833, incremental.rs:2816).
  if (
    account.state === "unavailable" &&
    (publication.state !== "unavailable" || publication.frontier > 0)
  )
    return "The publication status does not show that its account evidence is unavailable.";
  // Each frontier action names a period in the account chain. With one
  // candidate and no pending carry, that period is the deciding claim, and
  // it can be an inherited, earlier period (accounts.rs:844,
  // incremental.rs:2856 to 2865). A source-selection conflict can still
  // make the publication unavailable after that decision.
  const decides =
    !publication.pending &&
    account.controller_candidates.length === 1 &&
    publication.frontier > 0;
  if (
    decides
      ? publication.deciding === null ||
        !account.chain.includes(publication.deciding)
      : publication.deciding !== null
  )
    return "The publication's deciding period does not match its account evidence.";
  return null;
}
const KEY_CHANGES = new Set([
  "identity.transfer",
  "identity.accept",
  "identity.compromise",
]);
/**
 * A transfer, an acceptance or a compromise notice changes what the server
 * says about many words and keys. A conversion vote can affect several spellings.
 * So every open tab drops all answers that it
 * keeps for a short time, when the home server accepts such a record of this
 * browser and again when the server shows it in its view.
 */
const forgetters = new Set<() => void>([() => wordCache.clear()]);
/** Adds a cache of answers that a key change or view change empties. */
export const onKeyChange = (forget: () => void) => void forgetters.add(forget);
export const forgetHere = () => forgetters.forEach((forget) => forget());
let tabs: BroadcastChannel | undefined;
/** Connects this tab to the others. The app calls it once when it starts. */
export function shareKeyChanges(check: () => void) {
  if (typeof BroadcastChannel === "undefined") return;
  tabs = new BroadcastChannel("jbovlacku-key-changes");
  tabs.addEventListener("message", ({ data }) => data === "saved" ? check() : forgetHere());
}
/** Changes of this tab that the server accepted and does not show yet. */
let changesPending = 0;
export const tellOtherTabs = () => tabs?.postMessage("saved");
/** While it is true, a saved answer can be older than the server's view. */
export const keyChangePending = () => changesPending > 0;
/** Call after `rememberAcceptedReceipt` for each accepted record. */
export function keyRecordAccepted(kind: string, receipt: Receipt, peer: Peer, virtual = false) {
  if ((!virtual && !KEY_CHANGES.has(kind)) || !localPeer(peer)) return;
  const forget = () => {
    forgetHere();
    tabs?.postMessage(null);
  };
  forget();
  if (!viewPending(receipt)) return;
  changesPending++;
  void waitForMaterialization(
    {},
    { receipts: new Set([receipt]), timeoutMs: 60000 },
  )
    .catch(() => {})
    .finally(() => {
      changesPending--;
      forget();
    });
}
export function forgetWord(id: string) {
  for (const key of [...wordCache.keys()])
    if (key.includes(`|${id}|`)) wordCache.delete(key);
}
/** Reads the raw `/ranking-base` bytes for one snapshot and view within 16 MiB + 4 KiB. */
export function getRankingBaseBytes(
  options: { snapshot: string; view: string } & RequestOptions,
): Promise<Uint8Array> {
  const { snapshot, view, ...request } = options;
  const query = new URLSearchParams({ snapshot, view });
  return objectBytes(
    `/ranking-base?${query}`,
    RANKING_BASE_BYTE_LIMIT,
    request,
  );
}
/**
 * Brings the optional row fields of a search preview within the preview
 * bounds (packages/search/src/preview-row.ts), in place. A field the server
 * sent too long is dropped or shortened by the same rule the server applies.
 * A field of the wrong shape is removed, so the row falls back to the
 * per-definition read for it. No row field ever rejects the page.
 */
function boundPreviewRow(preview: Record<string, unknown>) {
  if (preview.rafsi !== undefined) {
    const rafsi = boundedPreviewList(
      preview.rafsi,
      PREVIEW_RAFSI_COUNT,
      PREVIEW_RAFSI_LENGTH,
    );
    if (rafsi) preview.rafsi = rafsi;
    else delete preview.rafsi;
  }
  if (preview.selmaho !== undefined) {
    const selmaho = boundedPreviewList(
      preview.selmaho,
      PREVIEW_SELMAHO_COUNT,
      PREVIEW_SELMAHO_LENGTH,
    );
    if (selmaho) preview.selmaho = selmaho;
    else delete preview.selmaho;
  }
  // The issuer, notes flag and attribution make one attribution line, so
  // they are present together or absent together. Without the attribution,
  // an issuer would draw an imported definition as a native one.
  if (
    preview.issuer === undefined &&
    preview.notes === undefined &&
    preview.attribution === undefined
  )
    return;
  const attribution = boundedPreviewAttribution(preview.attribution);
  if (
    !identityId(preview.issuer) ||
    typeof preview.notes !== "boolean" ||
    attribution === undefined
  ) {
    delete preview.issuer;
    delete preview.notes;
    delete preview.attribution;
  } else preview.attribution = attribution;
}
const validCursor = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512;
export function validateHits(hits: unknown, pageLimit: number): SearchHit[] {
  if (Array.isArray(hits) && hits.length > pageLimit)
    throw new Error(
      "Search pagination returned too many results. Start a new search to retry.",
    );
  if (
    !Array.isArray(hits) ||
    !hits.every(
      (hit) =>
        isObject(hit) &&
        wordIdValid(hit.word_id) &&
        isObject(hit.word) &&
        hit.word.language === "jbo" &&
        typeof hit.word.spelling === "string" &&
        matchKinds.includes(hit.match as never) &&
        Array.isArray(hit.definitions) &&
        hit.definitions.every(eventId) &&
        (hit.definition_count === undefined ||
          (Number.isSafeInteger(hit.definition_count) &&
            Number(hit.definition_count) >= 0)) &&
        (hit.preview === undefined ||
          (isObject(hit.preview) &&
            typeof hit.preview.event === "string" &&
            hit.definitions.includes(hit.preview.event) &&
            typeof hit.preview.word_kind === "string" &&
            typeof hit.preview.plain_text === "string" &&
            Array.from(hit.preview.plain_text).length <= 240 &&
            typeof hit.preview.status === "string" &&
            hit.preview.status.length > 0)),
    )
  )
    throw new Error(
      "The server returned an invalid search page. Start a new search to retry.",
    );
  for (const hit of hits) if (hit.preview) boundPreviewRow(hit.preview);
  return hits as SearchHit[];
}
/** Searches disclosed meaning text literally in a JSON body. */
export async function remoteDraftSearch(
  query: string,
  language: string,
  pageLimit: number,
  options: RequestOptions = {},
  context: { snapshot: string; view: string } | null = null,
): Promise<SearchResponse> {
  return remoteSearch(
    query,
    language,
    pageLimit,
    context,
    null,
    { ...options, literal: true },
    true,
  );
}
export async function remoteSearch(
  query: string,
  language: string,
  pageLimit: number,
  context: { snapshot: string; view: string } | null,
  after: string | null,
  options: RequestOptions & {
    retired?: boolean;
    literal?: boolean;
    group?: import("../../../../packages/search/src/index.ts").SearchGroup;
    view?: string | null;
  } = {},
  draftBody = false,
): Promise<SearchResponse> {
  const params = new URLSearchParams({
    q: query,
    language,
    limit: String(pageLimit),
  });
  // Retired results are excluded unless the reader asks for them.
  if (options.retired) params.set("retired", "1");
  if (options.literal) params.set("literal", "1");
  if (options.group) params.set("group", options.group);
  // Read the pin once: the context values, or the preferred view.
  const pinnedSnapshot = context ? context.snapshot : null;
  const pinnedView = context
    ? context.view
    : options.view !== undefined
      ? options.view
      : preferredView;
  // An explicit context pins both values. A missing one would let the
  // server choose it, so the request does not start. A null context still
  // finds the current snapshot.
  if (context && (!hashId(pinnedSnapshot) || !eventId(pinnedView)))
    throw new Error(
      "The search context is incomplete. Start a new search to retry.",
    );
  if (pinnedSnapshot) params.set("snapshot", pinnedSnapshot);
  if (pinnedView) params.set("view", pinnedView);
  if (after) params.set("after", after);
  const result = draftBody
    ? await api<unknown>("/search", {
        ...options,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...Object.fromEntries(params),
          limit: pageLimit,
        }),
      })
    : await api<unknown>(`/search?${params}`, options);
  if (
    !isObject(result) ||
    !hashId(result.snapshot) ||
    !eventId(result.view) ||
    (pinnedSnapshot && result.snapshot !== pinnedSnapshot) ||
    (pinnedView && result.view !== pinnedView) ||
    !(result.next === null || validCursor(result.next)) ||
    !(
      result.all_lojban === undefined || typeof result.all_lojban === "boolean"
    ) ||
    !(
      result.segmentation === undefined ||
      result.segmentation === "complete" ||
      result.segmentation === "limited"
    )
  )
    throw new Error(
      "The server returned an invalid search page. Start a new search to retry.",
    );
  const hits = validateHits(result.hits, pageLimit);
  return {
    snapshot: result.snapshot as string,
    view: result.view as string,
    query,
    language,
    hits,
    next: result.next as string | null,
    all_lojban: result.all_lojban as boolean | undefined,
    ...(result.segmentation === undefined
      ? {}
      : { segmentation: result.segmentation as "complete" | "limited" }),
  };
}
export interface IdentityHeadsPage {
  snapshot: string;
  identity: string;
  heads: string[];
  next: string | null;
}
export async function ownEnvelopePage(
  identity: string,
  snapshot: string,
  after: string | null,
  limit: number,
  options: RequestOptions,
): Promise<{ envelopes: Envelope[]; next: string | null }> {
  const query = new URLSearchParams({ accepted: "1", envelopes: "1", snapshot, limit: String(limit) });
  if (after) query.set("after", after);
  const page: unknown = JSON.parse(canonicalizeStorageWrapper(await objectBytes(
    `/identities/${encodeURIComponent(identity)}/activity?${query}`, 512 * 1024, options,
  )));
  const bad = () => new Error("The server sent an invalid page of your signed records.");
  if (!isObject(page) || page.identity !== identity || page.snapshot !== snapshot ||
      page.history !== "accepted" || !Array.isArray(page.envelopes) ||
      page.envelopes.length > limit) throw bad();
  let last = after ?? "";
  for (const record of page.envelopes) {
    if (!isObject(record) || !eventId(record.id) || record.id <= last ||
        !isObject(record.header) || record.header.issuer !== identity) throw bad();
    last = record.id;
  }
  if (page.next !== null && (!page.envelopes.length || page.next !== last)) throw bad();
  return { envelopes: page.envelopes as Envelope[], next: page.next };
}
export async function identityHeads(
  identity: string,
  snapshot: string | null,
  after: string | null,
  options: RequestOptions = {},
): Promise<IdentityHeadsPage> {
  if (!identityId(identity)) throw new Error("The identity is invalid.");
  const response = JSON.parse(
    new TextDecoder().decode(
      await objectBytes(
        `/identity-heads/${encodeURIComponent(identity)}?limit=256${snapshot ? `&snapshot=${encodeURIComponent(snapshot)}` : ""}${after ? `&after=${encodeURIComponent(after)}` : ""}`,
        65536,
        { ...options, readSnapshot: null },
      ),
    ),
  ) as unknown;
  if (
    !isObject(response) ||
    !hashId(response.snapshot) ||
    (snapshot !== null && response.snapshot !== snapshot) ||
    response.identity !== identity ||
    !Array.isArray(response.heads) ||
    response.heads.length > 256 ||
    !response.heads.every(eventId) ||
    !(response.next === null || eventId(response.next))
  )
    throw new Error("The server returned an invalid own-history page.");
  return response as unknown as IdentityHeadsPage;
}
export async function getIdentity(
  identity: string,
  options: RequestOptions & { snapshot?: string; view?: string | null; fresh?: boolean } = {},
): Promise<IdentityResponse> {
  if (!identityId(identity)) throw new Error("The identity is invalid.");
  // Read the snapshot pin, view choice, and request options once, for the
  // URL, the request after the materialization wait, and the answer check.
  const request = fixedRequest(options);
  const snapshot = request.snapshot || null;
  const view = request.view !== undefined ? request.view : preferredView;
  if (request.fresh && !snapshot) await waitForMaterialization(request);
  const params = new URLSearchParams();
  if (snapshot) params.set("snapshot", snapshot);
  if (view) params.set("view", view);
  const query = params.size ? `?${params}` : "";
  const value = await api<unknown>(
    `/identities/${encodeURIComponent(identity)}${query}`,
    request,
  );
  if (
    !isObject(value) ||
    !hashId(value.snapshot) ||
    (snapshot && value.snapshot !== snapshot) ||
    (view && value.view !== view) ||
    value.identity !== identity ||
    !identityId(value.actor) ||
    !isObject(value.profile) ||
    !["none", "known", "conflicted", "unavailable"].includes(
      String(value.profile.state),
    ) ||
    !Array.isArray(value.profile.claims) ||
    !isObject(value.counts)
  )
    throw new Error("The server returned an invalid identity response.");
  return value as unknown as IdentityResponse;
}
export function getActivity(
  identity: string,
  after: string | null,
  options: RequestOptions & {
    snapshot?: string;
    limit?: number;
    accepted: true;
  },
): Promise<Omit<ActivityResponse, "view">>;
export function getActivity(
  identity: string,
  after: string | null,
  options?: RequestOptions & {
    snapshot?: string;
    view?: string;
    limit?: number;
  },
): Promise<ActivityResponse>;
export async function getActivity(
  identity: string,
  after: string | null,
  options: RequestOptions & {
    snapshot?: string;
    view?: string;
    limit?: number;
    accepted?: boolean;
  } = {},
): Promise<Omit<ActivityResponse, "view">> {
  if (!identityId(identity)) throw new Error("The identity is invalid.");
  const query = new URLSearchParams({ limit: String(options.limit ?? 50) });
  if (options.snapshot) query.set("snapshot", options.snapshot);
  if (options.view) query.set("view", options.view);
  if (options.accepted) query.set("accepted", "1");
  if (after) query.set("after", after);
  const value = await api<unknown>(
    `/identities/${encodeURIComponent(identity)}/activity?${query}`,
    options.accepted ? { ...options, readSnapshot: null } : options,
  );
  if (
    !isObject(value) ||
    !hashId(value.snapshot) ||
    value.identity !== identity ||
    !Array.isArray(value.items) ||
    !value.items.every(
      (item) =>
        isObject(item) &&
        eventId(item.id) &&
        isObject(item.action) &&
        typeof item.action.kind === "string" &&
        typeof item.interpretation === "string" &&
        // An accepted-history page has no evaluated result.
        (options.accepted ||
          (typeof item.body_status === "string" &&
            codes(item.reasons) &&
            (item.ignored_safe === undefined ||
              (Array.isArray(item.ignored_safe) &&
                item.ignored_safe.every(eventId))))),
    ) ||
    !(value.next === null || eventId(value.next))
  )
    throw new Error("The server returned an invalid activity page.");
  if (options.snapshot !== undefined && value.snapshot !== options.snapshot)
    throw new Error("the activity scan answered for another snapshot");
  if (options.view !== undefined && value.view !== options.view)
    throw new Error("The activity page answered for another view.");
  if (options.accepted && value.history !== "accepted")
    throw new Error("The server did not confirm accepted history.");
  return value as unknown as Omit<ActivityResponse, "view">;
}
/** Posts one stored transport exactly as signed and returns the validated receipt. */
export async function postEvent(
  transport: string,
  options: RequestOptions = {},
) {
  return receiptWithDeadline("/events", {
    ...options,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: transport,
  });
}
