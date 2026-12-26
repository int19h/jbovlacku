/**
 * Local IndexedDB storage. Version 2 adds preferences, the private overlay,
 * delivery groups, and own-history caches, and migrates version 1 outbox rows.
 * Version 5 adds authenticated projection rows and their metadata.
 * Version 6 discards records from before body tracking for a fresh sync.
 * Version 7 removes the record, inventory, projection, and selection stores
 * and the projection keys in meta.
 */
import {
  createProjectionDigest,
  maxIncrementalRecords,
  projectionBuildIdentity,
  PROJECTION_ROW_VERSION,
  utf8,
  verifyEnvelope,
} from "../../../../packages/core/src/browser.ts";
import {
  ownGraph,
  requiresLifecycleDelivery,
  hasOwnDependent,
  remainingHeads,
  discardedPredecessorReads,
  DISCARDED_PREDECESSOR,
} from "./outbox-graph.ts";
import { markStructuredPackage } from "./saved-package.ts";
import {
  PROJECTION_LATEST_KEY,
  PROJECTION_PRODUCER_KEY,
  projectionRowBytes,
  projectionSnapshotKey,
  updateProjectionHash,
  xorProjectionHashes,
  type ProjectionAdvanceFrom,
  type ProjectionBytes,
} from "./projection-meta.ts";
import type { Envelope, Transport } from "../model/types.ts";
import type { Draft } from "../model/draft.ts";
import type { SnapshotInventory, StoredRecord } from "./records.ts";

/** Only authenticated, well-formed lifecycle actions can disable ordinary signing. */
function lifecycleMarkers(identity: string, envelopes: Envelope[]) {
  const markers = new Map<string, string>();
  for (const envelope of envelopes) {
    const verified = verifyEnvelope(utf8(JSON.stringify(envelope)));
    if (envelope.header.issuer !== identity)
      throw new Error("A learned record does not belong to this identity.");
    if (!verified.action_valid) continue;
    if (envelope.header.action.kind === "identity.transfer") {
      const key = `transfer-known:${identity}`;
      const existing = markers.get(key);
      markers.set(
        key,
        existing && existing !== envelope.id
          ? "conflicting-transfers"
          : envelope.id,
      );
    }
    if (envelope.header.action.kind === "identity.compromise")
      markers.set(`compromise-known:${identity}`, envelope.id);
  }
  return [...markers];
}
function saveLifecycleMarkers(
  keys: IDBObjectStore,
  markers: [string, string][],
) {
  for (const [key, id] of markers) {
    const existing = keys.get(key);
    existing.onsuccess = () => {
      if (!existing.result) keys.put(id, key);
      else if (key.startsWith("transfer-known:") && existing.result !== id)
        keys.put("conflicting-transfers", key);
    };
  }
}

export interface KeyBackup {
  format: "jbovlacku-key-backup";
  version: 1;
  identity: string;
  jwe: string;
}
export type PeerState =
  | "queued"
  | "unknown"
  | "accepted"
  | "refused"
  | "missing-body";
export interface PeerDelivery {
  state: PeerState;
  attempts: number;
  lastAttempt: number | null;
  nextAttempt: number | null;
  error: string | null;
  /** The failure class of the last attempt. */
  failure: "offline" | "timeout" | "server" | "refused" | "unresolved" | null;
  receipt: import("../model/types.ts").Receipt | null;
  /** The random ID of the attempt that stored this outcome. */
  attempt?: string;
  /**
   * The random ID of the attempt whose POST started, stored before the POST.
   * That attempt's outcome removes it. A valid receipt that shows acceptance
   * removes it too. So does the outcome or new mark of a later attempt whose
   * read saw this mark, when nothing changed after that read. A value left
   * after a closed page means that the POST may have reached the server, so
   * the next attempt asks for the receipt first.
   */
  sendAttempt?: string;
  /** When the POST of `sendAttempt` started. */
  sendStarted?: number;
  /** The receipt named an envelope that the browser could not read yet. */
  verifyReceipt?: true;
}
/** The exact draft revision that a group publishes. */
export interface Publication {
  draftKey: string;
  revision: string;
}
/** A committed link between a reviewed draft revision and its signed group. */
export interface PublicationRecord {
  revision: string;
  draftKey: string;
  group: string;
  ids: string[];
  identity: string;
  signedAt: number;
}
/** The group transaction found a different draft state than the preview. */
/** The stored draft state that a save expects to find. */
export type ExpectedDraft = { revision: string } | "absent" | "unversioned";
/** A draft save found storage in another state. Nothing was written. */
export class DraftConflictError extends Error {
  constructor(
    public kind: "changed" | "published" | "removed",
    /** The revision now in storage, or null when no draft is stored. */
    public storedRevision: string | null,
  ) {
    super(
      kind === "changed"
        ? "The draft changed in another tab."
        : kind === "published"
          ? "The draft was published in another tab."
          : "The draft was removed in another tab.",
    );
  }
}
/** A saved row is missing, invalid, or no longer listed for restoration. */
export class SavedDraftUnavailableError extends Error {
  constructor() {
    super("The saved draft is unavailable.");
  }
}
export class PublicationConflictError extends Error {
  constructor(
    public kind: "already-published" | "newer-draft" | "draft-missing",
    public record: PublicationRecord | null,
  ) {
    super(
      kind === "already-published"
        ? "This reviewed draft was already published. Its saved group is shown instead."
        : kind === "newer-draft"
          ? "The draft changed in another tab while signing. Nothing was saved or sent. Review the newer draft before publishing."
          : "The draft is no longer in this browser. Nothing was saved or sent.",
    );
  }
}
export interface OutboxLabel {
  /** Plain description of the signed action for lists. */
  action: string;
  /** Headword or subject shown in bold. */
  subject: string;
  /** Route to open for the record. */
  href: string;
}
/** The address of a selected recipient, saved with the signed group before any send. */
export interface SavedRecipient {
  /** The resolved origin at signing time, such as "https://example.test". */
  origin: string;
  /** The API base path at that origin, such as "/api/v1". */
  base: string;
  label: string;
}
export interface OutboxItem {
  id: string;
  identity: string;
  transport: string;
  /**
   * Saved addresses by recipient ID. Retries use these, never the current
   * preferences. Rows queued before this field exists have none, and their
   * recipients stay unresolved.
   */
  recipients?: Record<string, SavedRecipient>;
  /** Set by the version 1 migration until the receipt evidence is checked. */
  migrated?: boolean;
  /** Group of records persisted together before any send. */
  group: string;
  /** Dispatch order inside the group. */
  order: number;
  label: OutboxLabel;
  peers: Record<string, PeerDelivery>;
  stopped: boolean;
  /** Local clock when the record was signed. Display only. */
  signedAt: number;
}
export type Preferences = {
  useAiAssistance: boolean;
  /** Search-page meaning queries. Consent remains a separate choice. */
  useMeaningSearch: boolean;
  aiConsents: {
    provider: string;
    scope: string;
    tasks: string[];
    dataScope: string[];
  }[];
  definitionLanguage: string;
  searchMode: "local" | "remote";
  remoteSearchDisclosed: boolean;
  theme: "system" | "light" | "dark";
  firstSignatureAcknowledged: boolean;
  myJudgmentsFirst: boolean;
  viewMode: "personal" | "site";
  /**
   * A signed view chosen by its event ID, or null for the server's selected
   * view. Each view names its own calculation profile. Switching profiles is
   * this explicit choice of another signed view.
   */
  view: string | null;
  orthography: "latin" | "zbalermorna";
  /** Configured delivery recipients. "self" is the serving origin. */
  peers: PeerConfig[];
};
export interface PeerConfig {
  id: string;
  /** API base. A relative base means the serving origin. */
  base: string;
  label: string;
}
export const defaultPreferences: Preferences = {
  useAiAssistance: true,
  useMeaningSearch: true,
  aiConsents: [],
  definitionLanguage: "en",
  searchMode: "local",
  remoteSearchDisclosed: false,
  theme: "system",
  firstSignatureAcknowledged: false,
  myJudgmentsFirst: false,
  viewMode: "site",
  view: null,
  orthography: "latin",
  peers: [{ id: "self", base: "/api/v1", label: "this server" }],
};
/** The profile name that the page showed when the reader saved a choice. */
export interface SavedName {
  name: string;
  at: string;
}
export interface BlockedEntry {
  identity: string;
  scope: import("../model/types.ts").TrustScope;
  reason?: string;
  saved_name?: SavedName;
}
export interface PrivateTrust {
  issuer: string;
  subject: string;
  scope: import("../model/types.ts").TrustScope;
  value: "heed" | "shun" | "clear";
  weight: import("../lib/format.ts").Rational | null;
  saved_name?: SavedName;
}
export interface Overlay {
  version: 1;
  base_view: string | null;
  root_changes: {
    identity: string;
    q: import("../lib/format.ts").Rational | null;
  }[];
  trust: PrivateTrust[];
  blocked: BlockedEntry[];
  work: number | null;
}
export const emptyOverlay = (): Overlay => ({
  version: 1,
  base_view: null,
  root_changes: [],
  trust: [],
  blocked: [],
  work: null,
});
export class IdentityConflictError extends Error {
  constructor() {
    super(
      "Another tab selected an identity. This browser kept its existing key. Unlock that identity or keep your backup file.",
    );
  }
}
const stores = [
  "keys",
  "drafts",
  "outbox",
  "heads",
  "packages",
  "packageRevisions",
  "prefs",
  "ownhistory",
  "meta",
];
export interface SavedDraftIndex {
  kind: "saved-drafts";
  version: 1;
  entries: { key: string; label: string }[];
}
const savedDraftKey = (key: unknown): key is string =>
  typeof key === "string" && /^saved:[0-9a-f-]{36}$/.test(key);
const packageKeys = new WeakMap<object, string>();
/** The key includes the database, language, and committed storage revision. */
export const packageStorageKey = (value: object): string | undefined =>
  packageKeys.get(value);
const packageRevision = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
/** Binary searches require the strict order that inventoryIds establishes during sync. */
export function isStrictlyIncreasing(values: readonly string[]): boolean {
  return values.every(
    (value, index) =>
      typeof value === "string" && (index === 0 || values[index - 1] < value),
  );
}
export function findSortedId(
  values: readonly string[],
  target: string,
): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return values[low] === target ? low : -1;
}
export function hasSortedId(
  values: readonly string[],
  target: string,
): boolean {
  return findSortedId(values, target) >= 0;
}
function selectAddedInventoryIds(
  events: readonly string[],
  previousEvents: readonly string[],
): string[] | null {
  if (previousEvents.length > events.length) return null;
  const added: string[] = [];
  let previous = 0;
  for (const id of events) {
    if (previousEvents[previous] === id) {
      previous++;
    } else if (
      previous < previousEvents.length &&
      previousEvents[previous] < id
    ) {
      return null;
    } else {
      added.push(id);
    }
  }
  return previous === previousEvents.length ? added : null;
}
function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.transaction?.error ?? request.error);
  });
}
interface ProjectionSnapshotMeta {
  version: number;
  build: string;
  events_digest: string;
  rows_hash: string | null;
  count: number;
  advance_from?: ProjectionAdvanceFrom;
}
export class LocalStore {
  /** The open database. Lifecycle transactions span several stores. */
  readonly database: Promise<IDBDatabase>;
  private readonly packageCache = new Map<
    string,
    { revision: string; value: unknown }
  >();
  private packageChannel: BroadcastChannel | null = null;
  private readonly packageListeners = new Set<() => void>();
  private notifyPackagesChanged(): void {
    if (typeof BroadcastChannel === "undefined") return;
    if (this.packageChannel) {
      this.packageChannel.postMessage(this.name);
      return;
    }
    const channel = new BroadcastChannel("jbovlacku-packages");
    channel.postMessage(this.name);
    channel.close();
  }
  /** Subscribes to package writes and removals committed by other tabs. */
  onPackagesChanged(listener: () => void): () => void {
    if (typeof BroadcastChannel === "undefined") return () => {};
    this.packageListeners.add(listener);
    if (!this.packageChannel) {
      this.packageChannel = new BroadcastChannel("jbovlacku-packages");
      this.packageChannel.addEventListener("message", (event) => {
        if (event.data !== this.name) return;
        for (const callback of [...this.packageListeners]) callback();
      });
    }
    return () => {
      this.packageListeners.delete(listener);
      if (!this.packageListeners.size && this.packageChannel) {
        this.packageChannel.close();
        this.packageChannel = null;
      }
    };
  }
  constructor(readonly name = "jbovlacku-browser-v1") {
    this.database = new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 7);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        for (const store of stores)
          if (!db.objectStoreNames.contains(store)) db.createObjectStore(store);
        if (event.oldVersion > 0 && event.oldVersion < 7) {
          for (const store of [
            "inventory",
            "records",
            "projections",
            "selections",
          ])
            if (db.objectStoreNames.contains(store))
              db.deleteObjectStore(store);
          const meta = request.transaction!.objectStore("meta");
          const metaKeys = meta.getAllKeys();
          metaKeys.onsuccess = () => {
            for (const key of metaKeys.result)
              if (typeof key === "string" && key.startsWith("projection:"))
                meta.delete(key);
          };
        }
        if (event.oldVersion < 2 && event.oldVersion > 0) {
          const outbox = request.transaction!.objectStore("outbox");
          const cursor = outbox.openCursor();
          cursor.onsuccess = () => {
            const current = cursor.result;
            if (!current) return;
            const old = current.value as {
              id: string;
              identity: string;
              transport: string;
              state: string;
              receipt?: import("../model/types.ts").Receipt;
              error?: string;
            };
            if (!("peers" in old)) current.update(migrateOutboxItem(old));
            current.continue();
          };
        }
      };
      let blocked = false;
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) {
          db.close();
          return;
        }
        db.onversionchange = () => {
          this.packageCache.clear();
          db.close();
        };
        resolve(db);
      };
      request.onerror = () =>
        reject(
          new Error(
            "Local storage did not open. Export your draft before closing this page.",
          ),
        );
      request.onblocked = () => {
        blocked = true;
        reject(new Error("Local storage is blocked by another open tab."));
      };
    });
    void this.database.catch(() => {});
  }
  async get<T>(store: string, id: string): Promise<T | undefined> {
    const db = await this.database;
    if (store === "packages") {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(["packages", "packageRevisions"]);
        const revision = tx.objectStore("packageRevisions").get(id);
        const finishRead = (rev: string | undefined, value: unknown) => {
          markStructuredPackage(value);
          if (value && typeof value === "object" && rev !== undefined) {
            packageKeys.set(value, JSON.stringify([db.name, id, rev]));
            this.packageCache.delete(id);
            this.packageCache.set(id, {
              revision: rev,
              value,
            });
            if (this.packageCache.size > 2)
              this.packageCache.delete(this.packageCache.keys().next().value!);
          } else {
            this.packageCache.delete(id);
          }
          resolve(value as T | undefined);
        };
        if (!this.packageCache.has(id)) {
          // On a cold read, overlap the revision lookup and package read in
          // the same readonly transaction.
          const request = tx.objectStore("packages").get(id);
          let revDone = false;
          let pkgDone = false;
          let rev: string | undefined;
          let value: unknown;
          const maybeDone = () => {
            if (revDone && pkgDone) finishRead(rev, value);
          };
          revision.onsuccess = () => {
            rev =
              typeof revision.result === "string"
                ? revision.result
                : undefined;
            revDone = true;
            maybeDone();
          };
          request.onsuccess = () => {
            value = request.result;
            pkgDone = true;
            maybeDone();
          };
        } else {
          revision.onsuccess = () => {
            const rev =
              typeof revision.result === "string"
                ? revision.result
                : undefined;
            if (rev !== undefined) {
              const old = this.packageCache.get(id);
              if (old && old.revision === rev) {
                this.packageCache.delete(id);
                this.packageCache.set(id, old);
                resolve(old.value as T | undefined);
                return;
              }
            } else {
              this.packageCache.delete(id);
            }
            const request = tx.objectStore("packages").get(id);
            request.onsuccess = () => finishRead(rev, request.result);
          };
        }
        tx.onabort = () =>
          reject(
            tx.error ?? new Error("Local storage did not read this package."),
          );
        tx.onerror = () => {};
      });
    }
    return new Promise((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async list<T>(store: string): Promise<T[]> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  /** Read keys and packages in the same transaction so the pairs stay aligned. */
  async listPackages(): Promise<[IDBValidKey, unknown][]> {
    const db = await this.database;
    const store = db.transaction("packages").objectStore("packages");
    const [keys, values] = await Promise.all([
      idbRequest(store.getAllKeys()),
      idbRequest(store.getAll()),
    ]);
    for (const value of values) markStructuredPackage(value);
    return keys.map((key, index) => [key, values[index]]);
  }
  async keys(store: string): Promise<string[]> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).getAllKeys();
      request.onsuccess = () => resolve(request.result.map(String));
      request.onerror = () => reject(request.error);
    });
  }
  async readRecords(ids: string[]): Promise<(StoredRecord | undefined)[]> {
    if (!ids.length) return [];
    const db = await this.database;
    const transaction = db.transaction("records", "readonly");
    const store = transaction.objectStore("records");
    if (ids.length === 1) {
      return [
        await idbRequest(
          store.get(ids[0]) as IDBRequest<StoredRecord | undefined>,
        ),
      ];
    }
    let minId = ids[0];
    let maxId = ids[0];
    for (const id of ids) {
      if (id < minId) minId = id;
      if (id > maxId) maxId = id;
    }
    const existingKeys = await idbRequest(
      store.getAllKeys(IDBKeyRange.bound(minId, maxId)),
    );
    if (!existingKeys.length) return ids.map(() => undefined);
    const existingSet = new Set(existingKeys.map(String));
    return Promise.all(
      ids.map((id) =>
        existingSet.has(id)
          ? idbRequest(store.get(id) as IDBRequest<StoredRecord | undefined>)
          : Promise.resolve(undefined),
      ),
    );
  }
  async readProjectionAdvance(
    ids: string[],
    snapshot: string,
  ): Promise<{
    producer: string | undefined;
    digest: string | undefined;
    advanceFrom?: ProjectionAdvanceFrom;
    rows: Map<string, Uint8Array>;
  }> {
    const db = await this.database;
    const transaction = db.transaction(["projections", "meta"], "readonly");
    const meta = transaction.objectStore("meta");
    const [producer, snapshotMeta] = await Promise.all([
      idbRequest(
        meta.get(PROJECTION_PRODUCER_KEY) as IDBRequest<string | undefined>,
      ),
      idbRequest(
        meta.get(projectionSnapshotKey(snapshot)) as IDBRequest<
          ProjectionSnapshotMeta | undefined
        >,
      ),
    ]);
    const rows = new Map<string, Uint8Array>();
    for (const id of ids) {
      const row = (await idbRequest(
        transaction.objectStore("projections").get(id),
      )) as ProjectionBytes | undefined;
      if (row) rows.set(id, projectionRowBytes(row));
    }
    return {
      producer,
      digest:
        typeof snapshotMeta?.rows_hash === "string"
          ? snapshotMeta.rows_hash
          : undefined,
      advanceFrom: snapshotMeta?.advance_from,
      rows,
    };
  }
  /**
   * Saves a value. For a package, `expectedRevision` (a revision read before
   * the value was produced, or null for no committed revision) makes the
   * save conditional: it happens only when the package's committed revision
   * is still that value, in the same transaction that checks it. A save or
   * a remove that commits in between makes this save a no-op. Returns true
   * when the value was saved.
   */
  async put(
    store: string,
    id: string,
    value: unknown,
    expectedRevision?: string | null,
  ): Promise<boolean> {
    const db = await this.database;
    const revision = store === "packages" ? packageRevision() : undefined;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(
        store === "packages" ? [store, "packageRevisions"] : store,
        "readwrite",
      );
      let saved = false;
      const save = () => {
        saved = true;
        tx.objectStore(store).put(value, id);
        if (store === "packages")
          tx.objectStore("packageRevisions").put(revision, id);
      };
      if (store === "packages" && expectedRevision !== undefined) {
        const check = tx.objectStore("packageRevisions").get(id);
        check.onsuccess = () => {
          if ((check.result ?? null) === expectedRevision) save();
        };
      } else save();
      tx.oncomplete = () => {
        if (store === "packages" && saved) {
          this.packageCache.delete(id);
          this.notifyPackagesChanged();
        }
        resolve(saved);
      };
      tx.onabort = () =>
        reject(
          tx.error ?? new Error("Local storage did not save this change."),
        );
      tx.onerror = () => {};
    });
  }
  /** The committed revision of one package, or undefined when no save or remove of it has committed. A remove still writes a revision, so a removed package keeps one. */
  async packageRevisionOf(id: string): Promise<string | undefined> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const request = db
        .transaction("packageRevisions")
        .objectStore("packageRevisions")
        .get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  /** Read one package's committed revision and presence in one readonly transaction. */
  async packageState(
    id: string,
  ): Promise<{ revision: string | undefined; present: boolean }> {
    const db = await this.database;
    const tx = db.transaction(["packages", "packageRevisions"]);
    const [revision, key] = await Promise.all([
      idbRequest(tx.objectStore("packageRevisions").get(id)),
      idbRequest(tx.objectStore("packages").getKey(id)),
    ]);
    return {
      revision: revision as string | undefined,
      present: key !== undefined,
    };
  }
  async putProjectedRecord(
    record: { id: string; body?: string | null },
    row: Uint8Array,
    latest?: SnapshotInventory | null,
  ): Promise<void> {
    await this.putProjectedRecords([{ record, row }], latest);
  }
  async putProjectedRecords(
    projected: {
      record: { id: string; body?: string | null };
      row: Uint8Array;
    }[],
    latest?: SnapshotInventory | null,
  ): Promise<void> {
    if (!projected.length) return;
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(
        ["records", "projections", "inventory", "meta"],
        "readwrite",
      );
      let failure: unknown;
      const execute = async () => {
        const meta = tx.objectStore("meta");
        const latestSnapshot = await idbRequest(
          meta.get(PROJECTION_LATEST_KEY) as IDBRequest<string | undefined>,
        );
        const current =
          latest === undefined || latestSnapshot !== latest?.snapshot
            ? await idbRequest(
                tx.objectStore("inventory").get("latest") as IDBRequest<
                  SnapshotInventory | undefined
                >,
              )
            : latest;
        const snapshot = current
          ? ((await idbRequest(
              meta.get(projectionSnapshotKey(current.snapshot)),
            )) as ProjectionSnapshotMeta | undefined)
          : undefined;
        let rowsHash = snapshot?.rows_hash;
        let minId = projected[0].record.id;
        let maxId = minId;
        for (const { record } of projected) {
          if (record.id < minId) minId = record.id;
          if (record.id > maxId) maxId = record.id;
        }
        const range = IDBKeyRange.bound(minId, maxId);
        const currentHasEvents = Boolean(
          current && Array.isArray(current.events),
        );
        const needOldRows = Boolean(
          currentHasEvents && typeof rowsHash === "string",
        );
        const [existingRecordKeys, existingRowKeys] = await Promise.all([
          idbRequest(tx.objectStore("records").getAllKeys(range)),
          needOldRows
            ? idbRequest(tx.objectStore("projections").getAllKeys(range))
            : Promise.resolve([] as IDBValidKey[]),
        ]);
        const recordKeySet = new Set(existingRecordKeys.map(String));
        const rowKeySet = new Set(existingRowKeys.map(String));
        const previous = await Promise.all(
          projected.map(({ record }) => {
            const oldRecord = recordKeySet.has(record.id)
              ? idbRequest(
                  tx.objectStore("records").get(record.id) as IDBRequest<{
                    body?: string | null;
                  }>,
                )
              : Promise.resolve(undefined);
            const oldRow =
              needOldRows &&
              rowKeySet.has(record.id) &&
              hasSortedId(current!.events, record.id)
                ? idbRequest(
                    tx
                      .objectStore("projections")
                      .get(record.id) as IDBRequest<ProjectionBytes>,
                  )
                : Promise.resolve(undefined);
            return Promise.all([oldRecord, oldRow]);
          }),
        );
        let wrote = false;
        for (const [index, { record, row }] of projected.entries()) {
          const [oldRecord, oldRow] = previous[index];
          if (oldRecord?.body && !record.body) continue;
          if (
            currentHasEvents &&
            typeof rowsHash === "string" &&
            hasSortedId(current!.events, record.id)
          )
            rowsHash = updateProjectionHash(rowsHash, record.id, oldRow, row);
          tx.objectStore("records").put(record, record.id);
          tx.objectStore("projections").put(row, record.id);
          wrote = true;
        }
        if (!wrote) return;
        if (snapshot && typeof rowsHash === "string")
          meta.put(
            { ...snapshot, rows_hash: rowsHash },
            projectionSnapshotKey(current!.snapshot),
          );
        const producer = await idbRequest(
          meta.get(PROJECTION_PRODUCER_KEY) as IDBRequest<string | undefined>,
        );
        const next =
          producer === undefined || producer === projectionBuildIdentity()
            ? projectionBuildIdentity()
            : "mixed";
        meta.put(next, PROJECTION_PRODUCER_KEY);
      };
      void execute().catch((error) => {
        failure = tx.error ?? error;
        try {
          tx.abort();
        } catch {}
      });
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not save this record."),
        );
      tx.onerror = () => {};
    });
  }
  /**
   * Reads one outbox record and writes the mutated copy in one transaction, so
   * a concurrent write from a request result or another tab is not overwritten.
   */
  async mergeOutbox(
    id: string,
    mutate: (current: OutboxItem, group: OutboxItem[]) => OutboxItem,
    predecessors: readonly string[] = [],
  ): Promise<OutboxItem | undefined> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("outbox", "readwrite");
      const outbox = tx.objectStore("outbox");
      const request = outbox.get(id);
      const rows = predecessors.map((id) => outbox.get(id));
      let remaining = rows.length + 1;
      let result: OutboxItem | undefined;
      let failure: unknown;
      const merge = () => {
        if (--remaining) return;
        const current = request.result as OutboxItem | undefined;
        if (!current) return;
        try {
          const group = rows
            .map((row) => row.result as OutboxItem | undefined)
            .filter(
              (row): row is OutboxItem =>
                !!row &&
                row.group === current.group &&
                row.order < current.order,
            );
          result = mutate(current, group);
          // The same object means that the transaction changes nothing.
          if (result !== current) outbox.put(result, id);
        } catch (error) {
          failure = error;
          try {
            tx.abort();
          } catch {
            reject(error);
          }
        }
      };
      request.onsuccess = merge;
      for (const row of rows) row.onsuccess = merge;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () =>
        reject(
          failure ??
            tx.error ??
            new Error("Local storage did not save the delivery outcome."),
        );
      tx.onerror = () => {};
    });
  }
  /** Checks the graph and deletes a stopped leaf in the same transaction as its frontier update. */
  async discardOutbox(id: string): Promise<void> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(
        ["outbox", "ownhistory", "heads", "keys"],
        "readwrite",
      );
      const outbox = tx.objectStore("outbox");
      const own = tx.objectStore("ownhistory");
      const heads = tx.objectStore("heads");
      const items = outbox.getAll();
      const history = own.getAll();
      let failure: Error | undefined;
      let remaining = 2;
      const proceed = () => {
        if (--remaining) return;
        try {
          const records = items.result as OutboxItem[];
          const item = records.find((record) => record.id === id);
          if (!item)
            throw new Error(
              "This record is no longer in this browser's outbox.",
            );
          if (
            Object.values(item.peers).length > 0 &&
            Object.values(item.peers).every((peer) => peer.state === "accepted")
          )
            throw new Error(
              "This record was delivered to every recipient. Its signed bytes and receipts stay in this browser.",
            );
          if (requiresLifecycleDelivery(item))
            throw new Error(
              "This lifecycle record must be delivered. Resume it or save it as a file.",
            );
          if (!item.stopped)
            throw new Error("Stop retrying before you discard this record.");
          const graph = ownGraph(
            records,
            history.result as Envelope[],
            item.identity,
          );
          if (hasOwnDependent(graph, id))
            throw new Error(
              "Later records depend on this record. Resume it or save it as a file.",
            );
          graph.delete(id);
          const current = heads.get(item.identity);
          current.onsuccess = () => {
            heads.put(
              remainingHeads(graph, current.result ?? [], id),
              item.identity,
            );
            outbox.delete(id);
            own.delete(id);
            // Keep only the ID so an already signed group cannot restore a discarded dependency.
            tx.objectStore("keys").put(true, `discarded:${id}`);
          };
        } catch (error) {
          failure =
            tx.error ??
            (error instanceof Error
              ? error
              : new Error(
                  "The local history could not be read. Nothing was discarded.",
                ));
          try {
            tx.abort();
          } catch {}
        }
      };
      items.onsuccess = proceed;
      history.onsuccess = proceed;
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not discard this record."),
        );
      tx.onerror = () => {};
    });
  }
  /**
   * Writes a draft only when storage still holds the state the writer last
   * saw: the exact revision, no draft, or an old draft without a revision.
   * A stale tab therefore never replaces a newer draft and never recreates
   * a draft that a publication or a discard removed.
   */
  async saveDraft(
    key: string,
    draft: { revision: string },
    expected: ExpectedDraft,
  ): Promise<void> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("drafts", "readwrite");
      const drafts = tx.objectStore("drafts");
      let failure: Error | undefined;
      const current = drafts.get(key);
      const published =
        typeof expected === "object"
          ? drafts.get(`published:${expected.revision}`)
          : null;
      let remaining = (published ? 2 : 1) + (key === "current" ? 1 : 0);
      const proceed = () => {
        if (--remaining) return;
        const stored = current.result as { revision?: string } | undefined;
        const matches =
          expected === "absent"
            ? !stored
            : expected === "unversioned"
              ? Boolean(stored) && !stored!.revision
              : Boolean(stored) && stored!.revision === expected.revision;
        if (!matches) {
          failure = new DraftConflictError(
            !stored ? (published?.result ? "published" : "removed") : "changed",
            (stored as { revision?: string } | undefined)?.revision ?? null,
          );
          try {
            tx.abort();
          } catch {}
          return;
        }
        drafts.put(draft, key);
      };
      current.onsuccess = proceed;
      if (published) published.onsuccess = proceed;
      if (key === "current") this.readSavedIndex(drafts, () => proceed());
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not save this change."),
        );
      tx.onerror = () => {};
    });
  }
  /** Migrate earlier saved rows once, including rows whose old current draft is gone. */
  private readSavedIndex(
    drafts: IDBObjectStore,
    done: (index: SavedDraftIndex) => void,
  ) {
    const request = drafts.get("saved-index");
    request.onsuccess = () => {
      const index = request.result as SavedDraftIndex | undefined;
      if (
        index?.kind === "saved-drafts" &&
        index.version === 1 &&
        Array.isArray(index.entries)
      ) {
        done(index);
        return;
      }
      const found = new Map<string, string>();
      let earlier: Draft["savedDrafts"] = [];
      const cursor = drafts.openCursor();
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (row) {
          const value = row.value as Draft;
          if (row.key === "current" && value?.version === 2)
            earlier = value.savedDrafts ?? [];
          if (
            savedDraftKey(row.key) &&
            value?.version === 2 &&
            typeof value.revision === "string"
          )
            found.set(row.key, value.spelling || "a new word");
          row.continue();
          return;
        }
        const keys = [
          ...new Set([
            ...(earlier ?? []).map((entry) => entry.key),
            ...found.keys(),
          ]),
        ].filter((key) => found.has(key));
        const migrated: SavedDraftIndex = {
          kind: "saved-drafts",
          version: 1,
          entries: keys.map((key) => ({ key, label: found.get(key)! })),
        };
        drafts.put(migrated, "saved-index");
        done(migrated);
      };
    };
  }
  async savedDrafts(): Promise<SavedDraftIndex["entries"]> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("drafts", "readwrite");
      let entries: SavedDraftIndex["entries"] = [];
      this.readSavedIndex(tx.objectStore("drafts"), (index) => {
        entries = index.entries;
      });
      tx.oncomplete = () => resolve(entries);
      tx.onabort = () =>
        reject(tx.error ?? new Error("The saved draft list is unavailable."));
      tx.onerror = () => {};
    });
  }
  /** Switch drafts and their saved links in one transaction. A resume consumes its row. */
  async switchDraft(
    currentRevision: string | null,
    replacement: Draft | { resume: string },
    signal?: AbortSignal,
  ): Promise<Draft> {
    if (
      "resume" in replacement &&
      !/^saved:[0-9a-f-]{36}$/.test(replacement.resume)
    )
      throw new SavedDraftUnavailableError();
    const db = await this.database;
    return new Promise((resolve, reject) => {
      // Once this transaction starts, later draft reads run after it.
      signal?.throwIfAborted();
      const tx = db.transaction("drafts", "readwrite");
      const drafts = tx.objectStore("drafts");
      let failure: unknown;
      let next: Draft;
      const current = drafts.get("current");
      const resumed =
        "resume" in replacement ? drafts.get(replacement.resume) : null;
      let index: SavedDraftIndex;
      let remaining = (resumed ? 2 : 1) + 1;
      const proceed = () => {
        if (--remaining) return;
        try {
          const previous = current.result as Draft | undefined;
          if (
            currentRevision === null
              ? !!previous
              : !previous || previous.revision !== currentRevision
          )
            throw new DraftConflictError(
              previous ? "changed" : "removed",
              previous?.revision ?? null,
            );
          const consumed = "resume" in replacement ? replacement.resume : null;
          if (
            consumed &&
            (!(resumed?.result as Draft | undefined) ||
              resumed?.result.version !== 2 ||
              !index.entries.some((entry) => entry.key === consumed))
          )
            throw new SavedDraftUnavailableError();
          next = structuredClone(
            consumed ? (resumed!.result as Draft) : (replacement as Draft),
          );
          const savedKey = previous ? `saved:${crypto.randomUUID()}` : null;
          index.entries = [
            ...index.entries.filter((entry) => entry.key !== consumed),
            ...(previous && savedKey
              ? [{ key: savedKey, label: previous.spelling || "a new word" }]
              : []),
          ];
          next.savedDrafts = index.entries;
          next.revision = crypto.randomUUID();
          next.updatedAt = Date.now();
          if (previous && savedKey) drafts.add(previous, savedKey);
          drafts.put(index, "saved-index");
          drafts.put(next, "current");
          if (consumed) drafts.delete(consumed);
        } catch (error) {
          failure = tx.error ?? error;
          try {
            tx.abort();
          } catch {}
        }
      };
      current.onsuccess = proceed;
      if (resumed) resumed.onsuccess = proceed;
      this.readSavedIndex(drafts, (value) => {
        index = value;
        proceed();
      });
      tx.oncomplete = () => resolve(next);
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not switch drafts."),
        );
      tx.onerror = () => {};
    });
  }
  /**
   * Deletes a draft only while storage still holds the expected revision.
   * No stored draft counts as done. A different revision means another tab
   * saved newer work, which stays.
   */
  /**
   * Replaces or removes the draft row only while storage holds exactly the
   * value this page loaded. A draft from an older build has no revision, so
   * the whole stored value is the comparison. `next` null removes the row.
   */
  async replaceDraft(
    key: string,
    next: unknown | null,
    expectedValue: unknown,
  ): Promise<void> {
    const db = await this.database;
    const expected = JSON.stringify(expectedValue);
    return new Promise((resolve, reject) => {
      const tx = db.transaction("drafts", "readwrite");
      const drafts = tx.objectStore("drafts");
      let failure: Error | undefined;
      const current = drafts.get(key);
      let remaining = key === "current" ? 2 : 1;
      const proceed = () => {
        if (--remaining) return;
        const stored = current.result as { revision?: string } | undefined;
        if (JSON.stringify(stored) !== expected) {
          failure = new DraftConflictError(
            stored ? "changed" : "removed",
            stored?.revision ?? null,
          );
          try {
            tx.abort();
          } catch {}
          return;
        }
        if (next === null) drafts.delete(key);
        else drafts.put(next, key);
      };
      current.onsuccess = proceed;
      if (key === "current") this.readSavedIndex(drafts, () => proceed());
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not save this change."),
        );
      tx.onerror = () => {};
    });
  }
  async deleteDraft(
    key: string,
    expected: { revision: string },
  ): Promise<void> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("drafts", "readwrite");
      const drafts = tx.objectStore("drafts");
      let failure: Error | undefined;
      const current = drafts.get(key);
      let remaining = key === "current" ? 2 : 1;
      const proceed = () => {
        if (--remaining) return;
        const stored = current.result as { revision?: string } | undefined;
        if (!stored) return;
        if (stored.revision !== expected.revision) {
          failure = new DraftConflictError("changed", stored.revision ?? null);
          try {
            tx.abort();
          } catch {}
          return;
        }
        drafts.delete(key);
      };
      current.onsuccess = proceed;
      if (key === "current") this.readSavedIndex(drafts, () => proceed());
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not delete this record."),
        );
      tx.onerror = () => {};
    });
  }
  async delete(store: string, id: string): Promise<void> {
    const db = await this.database;
    const revision = store === "packages" ? packageRevision() : undefined;
    return new Promise((resolve, reject) => {
      const names =
        store === "packages"
          ? [store, "packageRevisions"]
          : store === "records"
            ? [store, "projections", "inventory", "meta"]
            : store;
      const tx = db.transaction(names, "readwrite");
      let failure: unknown;
      if (store === "records") {
        const execute = async () => {
          const latest = await idbRequest(
            tx.objectStore("inventory").get("latest") as IDBRequest<
              SnapshotInventory | undefined
            >,
          );
          const oldRow = (await idbRequest(
            tx.objectStore("projections").get(id),
          )) as ProjectionBytes | undefined;
          if (
            latest &&
            Array.isArray(latest.events) &&
            hasSortedId(latest.events, id)
          ) {
            const snapshot = (await idbRequest(
              tx
                .objectStore("meta")
                .get(projectionSnapshotKey(latest.snapshot)),
            )) as ProjectionSnapshotMeta | undefined;
            if (snapshot && typeof snapshot.rows_hash === "string")
              tx.objectStore("meta").put(
                {
                  ...snapshot,
                  rows_hash: updateProjectionHash(
                    snapshot.rows_hash,
                    id,
                    oldRow,
                    undefined,
                  ),
                },
                projectionSnapshotKey(latest.snapshot),
              );
          }
          tx.objectStore("records").delete(id);
          tx.objectStore("projections").delete(id);
        };
        void execute().catch((error) => {
          failure = tx.error ?? error;
          try {
            tx.abort();
          } catch {}
        });
      } else {
        tx.objectStore(store).delete(id);
      }
      if (store === "packages")
        tx.objectStore("packageRevisions").put(revision, id);
      tx.oncomplete = () => {
        if (store === "packages") {
          this.packageCache.delete(id);
          this.notifyPackagesChanged();
        }
        resolve();
      };
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not delete this record."),
        );
      tx.onerror = () => {};
    });
  }
  /** Commits a complete inventory, producer metadata, and its incremental row digest. */
  async commitInventory(
    inventory: SnapshotInventory,
    expectedLatest?: string | null,
  ): Promise<void> {
    const events = inventory.events;
    if (!isStrictlyIncreasing(events))
      throw new Error("The inventory is not in order.");
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(
        ["records", "projections", "selections", "inventory", "meta"],
        "readwrite",
      );
      let failure: unknown;
      const execute = async () => {
        const inventories = tx.objectStore("inventory");
        const previous = await idbRequest(
          inventories.get("latest") as IDBRequest<
            SnapshotInventory | undefined
          >,
        );
        const previousSnapshot =
          previous && typeof previous.snapshot === "string"
            ? previous.snapshot
            : null;
        if (
          expectedLatest !== undefined &&
          previousSnapshot !== expectedLatest
        ) {
          const error = new Error(
            previousSnapshot === null
              ? "Another tab cleared the cached inventory while syncing. Retry with the latest snapshot."
              : "Another tab committed a newer snapshot while syncing. Retry with the latest snapshot.",
          ) as Error & { retryable?: boolean; code?: string };
          error.retryable = true;
          error.code = "SUPERSEDED_SNAPSHOT";
          throw error;
        }
        const validPrevious =
          previous &&
          typeof previous.snapshot === "string" &&
          Array.isArray(previous.events) &&
          isStrictlyIncreasing(previous.events)
            ? previous
            : undefined;
        const meta = tx.objectStore("meta");
        const previousMeta = validPrevious
          ? ((await idbRequest(
              meta.get(projectionSnapshotKey(validPrevious.snapshot)),
            )) as ProjectionSnapshotMeta | undefined)
          : undefined;
        let hash =
          validPrevious &&
          validPrevious.snapshot !== inventory.snapshot &&
          previousMeta?.count === validPrevious.events.length &&
          previousMeta?.events_digest === validPrevious.events_digest &&
          typeof previousMeta?.rows_hash === "string"
            ? previousMeta.rows_hash
            : null;
        let rowCount = events.length;
        if (
          hash !== null &&
          validPrevious &&
          validPrevious.snapshot !== inventory.snapshot
        ) {
          const delta = createProjectionDigest();
          let deltaFinished = false;
          let missingDeltaRow = false;
          try {
            const oldEvents = validPrevious.events;
            let oldIndex = 0;
            let newIndex = 0;
            while (oldIndex < oldEvents.length || newIndex < events.length) {
              const oldId = oldEvents[oldIndex] as string | undefined;
              const newId = events[newIndex] as string | undefined;
              const id =
                newId === undefined || (oldId !== undefined && oldId < newId)
                  ? oldId
                  : newId;
              const inOld = oldId === id;
              const inNew = newId === id;
              if (inOld !== inNew) {
                const row = (await idbRequest(
                  tx.objectStore("projections").get(id!),
                )) as ProjectionBytes | undefined;
                if (row) delta.update(id!, projectionRowBytes(row));
                else {
                  missingDeltaRow = true;
                  break;
                }
              }
              if (inOld) oldIndex++;
              if (inNew) newIndex++;
            }
            if (missingDeltaRow) {
              hash = null;
            } else {
              deltaFinished = true;
              hash = xorProjectionHashes(hash, delta.finish());
            }
          } finally {
            if (!deltaFinished) delta.free();
          }
        }
        const scanProjectionRows = async (): Promise<{
          hash: string;
          count: number;
        }> => {
          const digest = createProjectionDigest();
          let digestFinished = false;
          let count = 0;
          try {
            let after: string | undefined;
            for (;;) {
              const range =
                after === undefined
                  ? undefined
                  : IDBKeyRange.lowerBound(after, true);
              const [keys, rows] = await Promise.all([
                idbRequest(
                  tx.objectStore("projections").getAllKeys(range, 256),
                ),
                idbRequest(tx.objectStore("projections").getAll(range, 256)),
              ]);
              for (const [index, key] of keys.entries()) {
                const id = String(key);
                if (
                  hasSortedId(events, id) &&
                  typeof rows[index] !== "undefined"
                ) {
                  count++;
                  digest.update(
                    id,
                    projectionRowBytes(rows[index] as ProjectionBytes),
                  );
                }
              }
              if (keys.length < 256) break;
              after = String(keys[keys.length - 1]);
            }
            digestFinished = true;
            return { hash: digest.finish(), count };
          } finally {
            if (!digestFinished) digest.free();
          }
        };
        if (hash === null) {
          const scanned = await scanProjectionRows();
          hash = scanned.hash;
          rowCount = scanned.count;
        }
        let advanceFrom: ProjectionAdvanceFrom | undefined;
        if (
          validPrevious &&
          validPrevious.snapshot === inventory.snapshot &&
          previousMeta?.advance_from &&
          validPrevious.logical_inventory === inventory.logical_inventory &&
          validPrevious.events_digest === inventory.events_digest
        ) {
          advanceFrom = previousMeta.advance_from;
        } else if (
          validPrevious &&
          validPrevious.snapshot !== inventory.snapshot &&
          typeof validPrevious.logical_inventory === "string" &&
          typeof validPrevious.events_digest === "string" &&
          Array.isArray(validPrevious.bodies) &&
          isStrictlyIncreasing(validPrevious.bodies) &&
          Array.isArray(validPrevious.unretained_bodies) &&
          isStrictlyIncreasing(validPrevious.unretained_bodies) &&
          Array.isArray(validPrevious.selections) &&
          Array.isArray(inventory.bodies) &&
          isStrictlyIncreasing(inventory.bodies) &&
          !validPrevious.bodies.some(
            (bodyHash) => !hasSortedId(inventory.bodies, bodyHash),
          )
        ) {
          const added = selectAddedInventoryIds(events, validPrevious.events);
          if (
            added &&
            added.length > 0 &&
            added.length <= maxIncrementalRecords()
          ) {
            const newBodies = inventory.bodies.filter(
              (bodyHash) => !hasSortedId(validPrevious.bodies, bodyHash),
            );
            if (
              !newBodies.some((bodyHash) =>
                hasSortedId(validPrevious.unretained_bodies!, bodyHash),
              )
            ) {
              advanceFrom = {
                snapshot: validPrevious.snapshot,
                logical_inventory: validPrevious.logical_inventory,
                events_digest: validPrevious.events_digest,
                count: validPrevious.events.length,
                selections: validPrevious.selections,
                added,
                new_bodies: newBodies,
              };
            }
          }
        }
        const producer = await idbRequest(
          meta.get(PROJECTION_PRODUCER_KEY) as IDBRequest<string | undefined>,
        );
        inventories.put(inventory, "latest");
        const selectionStore = tx.objectStore("selections");
        const [inventoryKeys, metaKeys, selectionKeys] = await Promise.all([
          idbRequest(inventories.getAllKeys()),
          idbRequest(meta.getAllKeys()),
          idbRequest(selectionStore.getAllKeys()),
        ]);
        const retainedMeta = new Set<string>([
          PROJECTION_PRODUCER_KEY,
          PROJECTION_LATEST_KEY,
          projectionSnapshotKey(inventory.snapshot),
        ]);
        const retainedSelections = new Set<string>(inventory.selections);
        for (const key of inventoryKeys)
          if (String(key) !== "latest") inventories.delete(key);
        for (const key of metaKeys) {
          const name = String(key);
          if (name.startsWith("projection:") && !retainedMeta.has(name))
            meta.delete(key);
        }
        const presentSelections = new Set<string>();
        for (const key of selectionKeys) {
          const hashKey = String(key);
          if (retainedSelections.has(hashKey)) presentSelections.add(hashKey);
          else selectionStore.delete(key);
        }
        for (const hashKey of inventory.selections) {
          if (!presentSelections.has(hashKey))
            throw new Error(
              "An import selection in the inventory is no longer cached. Download the records again.",
            );
        }
        const prune = async (
          store: IDBObjectStore,
          verifyComplete: boolean,
        ): Promise<number> => {
          let after: string | undefined;
          let retainedCount = 0;
          for (;;) {
            const range =
              after === undefined
                ? undefined
                : IDBKeyRange.lowerBound(after, true);
            const keys = await idbRequest(store.getAllKeys(range, 256));
            for (const key of keys) {
              const id = String(key);
              if (hasSortedId(events, id)) retainedCount++;
              else store.delete(key);
            }
            if (keys.length < 256) break;
            after = String(keys[keys.length - 1]);
          }
          if (verifyComplete && retainedCount < events.length)
            throw new Error(
              "A record in the inventory is no longer cached. Download the records again.",
            );
          return retainedCount;
        };
        await prune(tx.objectStore("records"), true);
        const retainedProjections = await prune(
          tx.objectStore("projections"),
          false,
        );
        if (retainedProjections !== rowCount) {
          const scanned = await scanProjectionRows();
          hash = scanned.hash;
          rowCount = scanned.count;
        }
        meta.put(
          {
            version: PROJECTION_ROW_VERSION,
            build: producer ?? "unknown",
            events_digest: inventory.events_digest,
            rows_hash: hash,
            count: rowCount,
            ...(advanceFrom && rowCount === events.length
              ? { advance_from: advanceFrom }
              : {}),
          },
          projectionSnapshotKey(inventory.snapshot),
        );
        meta.put(inventory.snapshot, PROJECTION_LATEST_KEY);
      };
      void execute().catch((error) => {
        failure = tx.error ?? error;
        try {
          tx.abort();
        } catch {}
      });
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not commit this inventory."),
        );
      tx.onerror = () => {};
    });
  }
  async preferences(): Promise<Preferences> {
    const stored = await this.get<Partial<Preferences>>("prefs", "preferences");
    const preferences = { ...defaultPreferences, ...(stored ?? {}) };
    delete (preferences as Preferences & { keepUnlocked?: boolean })
      .keepUnlocked;
    return preferences;
  }
  /** Read saved preferences and selected key backup in one readonly transaction. */
  async loadSessionState(): Promise<{
    preferences: Preferences;
    backup: KeyBackup | undefined;
  }> {
    const db = await this.database;
    const tx = db.transaction(["prefs", "keys"]);
    const [stored, backup] = await Promise.all([
      idbRequest(
        tx.objectStore("prefs").get("preferences") as IDBRequest<
          Partial<Preferences> | undefined
        >,
      ),
      idbRequest(
        tx.objectStore("keys").get("selected") as IDBRequest<
          KeyBackup | undefined
        >,
      ),
    ]);
    const preferences = { ...defaultPreferences, ...(stored ?? {}) };
    delete (preferences as Preferences & { keepUnlocked?: boolean })
      .keepUnlocked;
    return { preferences, backup };
  }
  async setPreferences(patch: Partial<Preferences>): Promise<Preferences> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      // Keep the read and write together so concurrent choices are retained.
      const tx = db.transaction("prefs", "readwrite");
      const prefs = tx.objectStore("prefs");
      const request = prefs.get("preferences");
      let next: Preferences;
      request.onsuccess = () => {
        next = { ...defaultPreferences, ...(request.result ?? {}), ...patch };
        delete (next as Preferences & { keepUnlocked?: boolean }).keepUnlocked;
        prefs.put(next, "preferences");
      };
      tx.oncomplete = () => resolve(next);
      tx.onabort = () =>
        reject(
          tx.error ??
            new Error("Local storage did not save these preferences."),
        );
      tx.onerror = () => {};
    });
  }
  async overlay(): Promise<Overlay> {
    return (await this.get<Overlay>("prefs", "overlay")) ?? emptyOverlay();
  }
  /** Called after every overlay write, so that local calculations restart. */
  onOverlayChange: (() => void) | null = null;
  async setOverlay(overlay: Overlay): Promise<void> {
    await this.put("prefs", "overlay", overlay);
    this.onOverlayChange?.();
  }
  /** Applies one synchronous edit to the latest overlay in one transaction. */
  async updateOverlay(change: (overlay: Overlay) => void): Promise<Overlay> {
    const db = await this.database;
    const next = await new Promise<Overlay>((resolve, reject) => {
      const tx = db.transaction("prefs", "readwrite");
      const prefs = tx.objectStore("prefs");
      const request = prefs.get("overlay");
      let overlay: Overlay;
      let failure: unknown;
      request.onsuccess = () => {
        try {
          overlay = request.result ?? emptyOverlay();
          change(overlay);
          prefs.put(overlay, "overlay");
        } catch (error) {
          failure = tx.error ?? error;
          try {
            tx.abort();
          } catch {}
        }
      };
      tx.oncomplete = () => resolve(overlay);
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not save this private choice."),
        );
      tx.onerror = () => {};
    });
    this.onOverlayChange?.();
    return next;
  }
  /** Installs or restores the selected identity without replacing another one. */
  async installIdentity(
    backup: KeyBackup,
    mode: "create" | "restore" = "create",
  ): Promise<void> {
    const db = await this.database;
    let migrated = false;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["keys", "prefs"], "readwrite");
      const keys = tx.objectStore("keys");
      let failure: Error | undefined;
      const request = keys.get("selected");
      request.onsuccess = () => {
        const selected: KeyBackup | undefined = request.result;
        if (
          selected &&
          (mode !== "restore" || selected.identity !== backup.identity)
        ) {
          failure = new IdentityConflictError();
          try {
            tx.abort();
          } catch {}
          return;
        }
        keys.put(backup, "selected");
        if (mode === "restore") keys.put(true, `tested:${backup.identity}`);
        const prefs = tx.objectStore("prefs");
        const overlayRequest = prefs.get("overlay");
        overlayRequest.onsuccess = () => {
          const overlay: Overlay | undefined = overlayRequest.result;
          if (!overlay?.trust.some((rule) => rule.issuer === "local")) return;
          // A rule already saved with this key takes priority over a legacy copy.
          overlay.trust = overlay.trust
            .filter(
              (rule) =>
                rule.issuer !== "local" ||
                !overlay.trust.some(
                  (current) =>
                    current.issuer === backup.identity &&
                    current.subject === rule.subject &&
                    JSON.stringify(current.scope) ===
                      JSON.stringify(rule.scope),
                ),
            )
            .map((rule) =>
              rule.issuer === "local"
                ? { ...rule, issuer: backup.identity }
                : rule,
            );
          prefs.put(overlay, "overlay");
          migrated = true;
        };
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not install this identity."),
        );
      tx.onerror = () => {};
    });
    if (migrated) this.onOverlayChange?.();
  }
  /**
   * Saves a signed group and advances the remembered heads in one transaction.
   * Nothing is sent before this transaction completes.
   */
  async queueGroup(
    items: OutboxItem[],
    publication?: Publication,
    expectedHeads?: readonly string[],
  ): Promise<void> {
    if (!items.length) return;
    const identity = items[0].identity;
    const predecessors = new Set<string>();
    const ids = new Set<string>();
    for (const item of items) {
      const record = (JSON.parse(item.transport) as Transport).envelope;
      if (
        record.id !== item.id ||
        record.header.issuer !== item.identity ||
        item.identity !== identity ||
        !Array.isArray(record.header.previous)
      )
        throw new Error("The signed outbox item does not match its identity.");
      for (const previous of record.header.previous) predecessors.add(previous);
      ids.add(item.id);
    }
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(
        ["outbox", "heads", "keys", "drafts"],
        "readwrite",
      );
      const outbox = tx.objectStore("outbox");
      const heads = tx.objectStore("heads");
      const keys = tx.objectStore("keys");
      const drafts = tx.objectStore("drafts");
      let failure: Error | undefined;
      const abort = () => {
        try {
          tx.abort();
        } catch {}
      };
      // A key retired or reported stolen in another tab cannot gain new ordinary records.
      const retired = keys.get(`handover:${identity}`);
      const compromised = keys.get(`compromised:${identity}`);
      const knownCompromise = keys.get(`compromise-known:${identity}`);
      const request = heads.get(identity);
      // A publication names the exact draft revision it signed. The draft and
      // its publication record are read in this transaction, so two tabs
      // cannot publish one revision twice, and a newer draft is never removed.
      const draftRequest = publication
        ? drafts.get(publication.draftKey)
        : null;
      const recordRequest = publication
        ? drafts.get(`published:${publication.revision}`)
        : null;
      const knownTransfer = keys.get(`transfer-known:${identity}`);
      const discarded = discardedPredecessorReads(keys, predecessors);
      let remaining = 5 + (publication ? 3 : 0) + discarded.length;
      const proceed = () => {
        if (--remaining) return;
        if (discarded.some((request) => request.result)) {
          failure = new Error(DISCARDED_PREDECESSOR);
          abort();
          return;
        }
        if (
          retired.result ||
          knownTransfer.result ||
          compromised.result ||
          knownCompromise.result
        ) {
          failure = new Error(
            retired.result || knownTransfer.result
              ? "This key signed a handover and is retired. The group was not saved or sent."
              : "This key published a compromise notice. The group was not saved or sent.",
          );
          abort();
          return;
        }
        const current: string[] = request.result ?? [];
        if (
          expectedHeads &&
          (current.length !== expectedHeads.length ||
            [...current]
              .sort()
              .some((id, index) => id !== expectedHeads[index]))
        ) {
          failure = new Error(
            "Your signing history changed in this browser. Nothing was saved or sent.",
          );
          return abort();
        }
        if (publication) {
          const existing = recordRequest!.result as
            | PublicationRecord
            | undefined;
          if (existing) {
            failure = new PublicationConflictError(
              "already-published",
              existing,
            );
            abort();
            return;
          }
          const stored = draftRequest!.result as
            | { revision?: string }
            | undefined;
          if (!stored || stored.revision !== publication.revision) {
            failure = new PublicationConflictError(
              stored ? "newer-draft" : "draft-missing",
              null,
            );
            abort();
            return;
          }
          const record: PublicationRecord = {
            revision: publication.revision,
            draftKey: publication.draftKey,
            group: items[0].group,
            ids: items.map((item) => item.id),
            identity,
            signedAt: Date.now(),
          };
          drafts.put(record, `published:${publication.revision}`);
          drafts.put(record, `published:last`);
          // The reviewed draft leaves with the same commit that saves its records.
          drafts.delete(publication.draftKey);
        }
        for (const item of items) outbox.put(item, item.id);
        heads.put(
          [
            ...new Set([
              ...current.filter((id) => !predecessors.has(id)),
              ...[...ids].filter((id) => !predecessors.has(id)),
            ]),
          ].sort(),
          identity,
        );
      };
      if (publication) this.readSavedIndex(drafts, () => proceed());
      for (const request of discarded) request.onsuccess = proceed;
      knownTransfer.onsuccess = proceed;
      retired.onsuccess = proceed;
      compromised.onsuccess = proceed;
      knownCompromise.onsuccess = proceed;
      request.onsuccess = proceed;
      if (draftRequest) draftRequest.onsuccess = proceed;
      if (recordRequest) recordRequest.onsuccess = proceed;
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not save the signed group."),
        );
      tx.onerror = () => {};
    });
  }
  /** Called after verified server evidence restores a discarded own record. */
  onOwnRediscovery: ((identity: string) => void) | null = null;

  /** Saves verified server history and clears matching discard markers in one transaction. */
  async restoreServerOwn(
    identity: string,
    envelopes: Envelope[],
  ): Promise<string[]> {
    if (!envelopes.length) return [];
    const lifecycle = lifecycleMarkers(identity, envelopes);
    const db = await this.database;
    let restored = false;
    let committedHeads: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(
        ["ownhistory", "outbox", "heads", "keys", "prefs"],
        "readwrite",
      );
      const own = tx.objectStore("ownhistory");
      const heads = tx.objectStore("heads");
      const keys = tx.objectStore("keys");
      const prefs = tx.objectStore("prefs");
      saveLifecycleMarkers(keys, lifecycle);
      const history = own.getAll();
      const items = tx.objectStore("outbox").getAll();
      const current = heads.get(identity);
      const noticeKey = `rediscovered:${identity}`;
      const notice = prefs.get(noticeKey);
      const markers = envelopes.map((envelope) =>
        keys.get(`discarded:${envelope.id}`),
      );
      const reads = [history, items, current, notice, ...markers];
      let remaining = reads.length;
      let failure: Error | undefined;
      for (const request of reads)
        request.onsuccess = () => {
          if (--remaining) return;
          try {
            const graph = ownGraph(
              items.result as OutboxItem[],
              history.result as Envelope[],
              identity,
            );
            const rediscovered = new Set<string>(notice.result ?? []);
            for (const [index, envelope] of envelopes.entries()) {
              own.put(envelope, envelope.id);
              graph.set(envelope.id, envelope.header.previous);
              if (markers[index].result) {
                keys.delete(`discarded:${envelope.id}`);
                rediscovered.add(envelope.id);
                restored = true;
              }
            }
            committedHeads = remainingHeads(graph, current.result ?? []);
            heads.put(committedHeads, identity);
            if (restored) prefs.put([...rediscovered].sort(), noticeKey);
          } catch (error) {
            failure =
              tx.error ??
              (error instanceof Error
                ? error
                : new Error(
                    "The local history could not be read. Nothing was restored.",
                  ));
            try {
              tx.abort();
            } catch {}
          }
        };
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ??
            failure ??
            new Error("Local storage did not restore the public history."),
        );
      tx.onerror = () => {};
    });
    if (restored) this.onOwnRediscovery?.(identity);
    return committedHeads;
  }

  /** Claims pending notices once across concurrent tabs. The visible notice stays until dismissed. */
  async takeOwnRediscoveries(identity: string): Promise<string[]> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("prefs", "readwrite");
      const prefs = tx.objectStore("prefs");
      const key = `rediscovered:${identity}`;
      const request = prefs.get(key);
      let ids: string[] = [];
      request.onsuccess = () => {
        ids = request.result ?? [];
        if (ids.length) prefs.delete(key);
      };
      tx.oncomplete = () => resolve(ids);
      tx.onabort = () =>
        reject(
          tx.error ??
            new Error("Local storage did not read the public history notice."),
        );
      tx.onerror = () => {};
    });
  }

  /**
   * Records own records learned from another peer: the verified envelopes and
   * the heads they add, in one transaction that merges with the heads stored
   * meanwhile. Heads that the new records follow are replaced.
   */
  async recordBranch(
    identity: string,
    envelopes: import("../model/types.ts").Envelope[],
  ): Promise<void> {
    if (!envelopes.length) return;
    const lifecycle = lifecycleMarkers(identity, envelopes);
    const ids = new Set(envelopes.map((e) => e.id));
    const predecessors = new Set(envelopes.flatMap((e) => e.header.previous));
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["ownhistory", "heads", "keys"], "readwrite");
      saveLifecycleMarkers(tx.objectStore("keys"), lifecycle);
      const own = tx.objectStore("ownhistory");
      for (const envelope of envelopes) own.put(envelope, envelope.id);
      const heads = tx.objectStore("heads");
      const request = heads.get(identity);
      request.onsuccess = () => {
        const current: string[] = request.result ?? [];
        heads.put(
          [
            ...new Set([
              ...current.filter((id) => !predecessors.has(id)),
              ...[...ids].filter((id) => !predecessors.has(id)),
            ]),
          ].sort(),
          identity,
        );
      };
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(tx.error ?? new Error("Local storage did not save the branch."));
      tx.onerror = () => {};
    });
  }
  /**
   * Keeps authenticated own envelopes that were fetched from a server, so the
   * next history load reads them here instead of fetching them again. The
   * heads are not changed: these records are ancestors of known heads.
   */
  async rememberOwn(
    identity: string,
    envelopes: import("../model/types.ts").Envelope[],
  ): Promise<void> {
    if (!envelopes.length) return;
    const lifecycle = lifecycleMarkers(identity, envelopes);
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(["ownhistory", "keys"], "readwrite");
      saveLifecycleMarkers(tx.objectStore("keys"), lifecycle);
      const own = tx.objectStore("ownhistory");
      for (const envelope of envelopes) own.put(envelope, envelope.id);
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(
          tx.error ?? new Error("Local storage did not keep the own history."),
        );
      tx.onerror = () => {};
    });
  }
  /**
   * Finishes the version 1 migration once the core is available. A migrated
   * row is accepted only when its retained receipt satisfies the same rules
   * as a fresh delivery. Otherwise it stays unknown with its exact bytes.
   */
  async reconcileMigrated(
    classify: (
      item: OutboxItem,
      receipt: import("../model/types.ts").Receipt,
    ) => Promise<{ state: PeerState; error: string | null }>,
  ): Promise<number> {
    let changed = 0;
    for (const item of await this.list<OutboxItem>("outbox")) {
      if (!item.migrated) continue;
      const peer = item.peers.self;
      let next: PeerDelivery = { ...peer };
      if (peer?.receipt) {
        const result = await classify(item, peer.receipt);
        next = {
          ...peer,
          state: result.state,
          error: result.state === "accepted" ? null : result.error,
          nextAttempt:
            result.state === "accepted" || result.state === "refused"
              ? null
              : 0,
        };
      }
      // Classification waited on the network. Another tab or a delivery attempt
      // can have recorded fresh evidence meanwhile. That evidence stays.
      const before = JSON.stringify(peer);
      await this.mergeOutbox(item.id, (stored) => {
        const { migrated, ...rest } = stored;
        if (!migrated) return stored;
        const current = stored.peers.self;
        const unchanged = JSON.stringify(current) === before;
        return {
          ...rest,
          peers: { ...stored.peers, self: unchanged ? next : current },
        };
      });
      changed++;
    }
    return changed;
  }
}
function migrateOutboxItem(old: {
  id: string;
  identity: string;
  transport: string;
  state: string;
  receipt?: import("../model/types.ts").Receipt;
  error?: string;
}): OutboxItem {
  // A stored mark is never accepted here. The receipt is kept, and the
  // reconciliation after the core loads applies the full delivery rules:
  // the receipt must name the stored envelope hash and the required body hash.
  const receipt = old.receipt ?? null;
  const accepted = false;
  const peer: PeerDelivery = {
    state:
      old.state === "refused"
        ? "refused"
        : old.state === "ready"
          ? "queued"
          : "unknown",
    attempts: old.state === "ready" ? 0 : 1,
    lastAttempt: null,
    nextAttempt: old.state === "refused" ? null : 0,
    error: accepted
      ? null
      : old.state === "stored"
        ? "The earlier delivery record is checked against the stored envelope and body hashes before it counts as delivered."
        : (old.error ?? null),
    failure: old.state === "refused" ? "refused" : old.error ? "server" : null,
    receipt,
  };
  let label: OutboxLabel = {
    action: "signed record",
    subject: old.id,
    href: `/definition/${encodeURIComponent(old.id)}`,
  };
  try {
    const transport = JSON.parse(old.transport) as Transport;
    label = describeTransport(transport);
  } catch {}
  return {
    id: old.id,
    identity: old.identity,
    transport: old.transport,
    group: old.id,
    order: 0,
    label,
    peers: { self: peer },
    stopped: false,
    signedAt: 0,
    migrated: true,
  };
}
/** A plain description of a signed record for lists. */
export function describeTransport(transport: Transport): OutboxLabel {
  const action = transport.envelope.header.action;
  const body = transport.body as Record<string, unknown> | null;
  const spelling =
    body && typeof body === "object" && "word" in body
      ? (body.word as { spelling?: string })?.spelling
      : undefined;
  const id = transport.envelope.id;
  switch (action.kind) {
    case "definition.publish":
      return {
        action:
          Array.isArray(action.parents) && action.parents.length
            ? "revised definition"
            : "new definition",
        subject: spelling ?? String(action.word),
        href: `/definition/${encodeURIComponent(id)}`,
      };
    case "rafsi.publish":
      return {
        action:
          `rafsi claim ${body && typeof body.rafsi === "string" ? body.rafsi : ""}`.trim(),
        subject: spelling ?? String(action.word),
        href: `/definition/${encodeURIComponent(id)}`,
      };
    case "judgment.set":
      return {
        action:
          action.value === "bless"
            ? "endorsement"
            : action.value === "curse"
              ? "opposition"
              : "cleared judgment",
        subject: String(action.target),
        href: String(action.target).startsWith("jve1:")
          ? `/definition/${encodeURIComponent(String(action.target))}`
          : `/rafsi-pair/${encodeURIComponent(String(action.target))}`,
      };
    case "trust.set":
      return {
        action:
          action.value === "heed"
            ? "public trust"
            : action.value === "shun"
              ? "public ignore"
              : "cleared trust",
        subject: String(action.subject),
        href: `/identity/${encodeURIComponent(String(action.subject))}`,
      };
    case "identity.transfer":
      return {
        action: "key handover",
        subject: String(action.successor),
        href: `/identity/${encodeURIComponent(String(action.successor))}`,
      };
    case "identity.accept":
      return {
        action: "handover acceptance",
        subject: transport.envelope.header.issuer,
        href: `/identity/${encodeURIComponent(transport.envelope.header.issuer)}`,
      };
    case "identity.compromise":
      return {
        action: "compromise notice",
        subject: transport.envelope.header.issuer,
        href: `/identity/${encodeURIComponent(transport.envelope.header.issuer)}`,
      };
    case "identity.profile":
      return {
        action: "profile",
        subject:
          body && typeof body.name === "string"
            ? body.name
            : transport.envelope.header.issuer,
        href: `/identity/${encodeURIComponent(transport.envelope.header.issuer)}`,
      };
    case "status.set":
      return {
        action:
          action.value === "deprecated"
            ? "retired definition"
            : "restored definition",
        subject: String(action.target),
        href: `/definition/${encodeURIComponent(String(action.target))}`,
      };
    case "report.set":
      return {
        action: "abuse report",
        subject: String(action.subject),
        href: `/identity/${encodeURIComponent(String(action.subject))}`,
      };
    default:
      return {
        action: action.kind,
        subject: id,
        href: `/definition/${encodeURIComponent(id)}`,
      };
  }
}
/** One index of record IDs to known words, built once per list. */
export function labelIndex(items: OutboxItem[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const item of items)
    if (!item.label.subject.startsWith("jve1:"))
      index.set(item.id, item.label.subject);
  return index;
}
/** Signed records and their bodies as JSON lines, for export. */
export const exportLines = (items: OutboxItem[]) =>
  items.map(({ transport }) => `${transport}\n`).join("");
/** Label with a record-ID subject replaced by the target record's word, when that record is in the same list. */
export function resolvedLabel(
  item: OutboxItem,
  source: OutboxItem[] | Map<string, string>,
): OutboxLabel {
  if (!item.label.subject.startsWith("jve1:")) return item.label;
  try {
    const action = (JSON.parse(item.transport) as Transport).envelope.header
      .action as unknown as Record<string, unknown>;
    const target = typeof action.target === "string" ? action.target : null;
    if (!target) return item.label;
    const subject =
      source instanceof Map
        ? source.get(target)
        : labelIndex(source).get(target);
    return subject ? { ...item.label, subject } : item.label;
  } catch {
    return item.label;
  }
}
