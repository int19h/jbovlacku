import { placeGlyph } from "../../core/src/place-glyphs.ts";
import {
  prepareIndexParts,
  type SearchMetrics,
} from "../../search/src/index.ts";
import {
  actionKind,
  canonicalize,
  contentHash,
  inspectBody,
  interpretDefinition,
  utf8,
  type EvaluationPackageRecord,
} from "../../core/src/index.ts";
import type { ObjectStore, PartStore, Snapshot } from "./storage.ts";
import { runThrough, Slices, type Parts } from "./event-loop.ts";
import { orderedPrefetch, readRecordBytes } from "./record-reads.ts";
import {
  PREVIEW_SELMAHO_COUNT,
  PREVIEW_SELMAHO_LENGTH,
  boundedPreviewAttribution,
  boundedPreviewList,
} from "../../search/src/preview-row.ts";
/**
 * Rafsi spellings listed per version 2 entry. The browser applies the same
 * bound. A longer list is cut, and the entry says so. The exact claims of a
 * word stay available through the word route and the claim bodies.
 */
export const PACKAGE_RAFSI_LIMIT = 64;
export interface SearchEntry {
  event: string;
  word: { language: "jbo"; spelling: string };
  language: string;
  glosses: { text: string }[];
  plain_text: string;
  classification: unknown;
  body: string;
  search_status?:
    | "active"
    | "retired"
    | "ineligible"
    | { view: string; status: "active" | "retired" | "ineligible" };
}
/** Version 2 adds server-asserted metadata for result rows. */
export interface SearchEntryV2 extends SearchEntry {
  /** The signing identity of the publication. For imports, the importer. */
  issuer: string;
  /** Whether the definition has notes. */
  notes: boolean;
  /**
   * Rafsi spellings claimed for the word in this snapshot, from retained
   * claim bodies, sorted, at most `PACKAGE_RAFSI_LIMIT` of them.
   */
  rafsi: string[];
  /** False when the word has more claims than the list holds. */
  rafsi_complete: boolean;
  /** Imported source attribution, or null for native publications. */
  attribution: {
    source: string;
    author: string | null;
    account: { origin: string; account: number } | null;
    dates: Record<string, string>;
  } | null;
}
export interface SearchPackage {
  version: 1 | 2;
  language: string;
  snapshot: string;
  /** Version 2 ordering evidence uses this view for every entry. */
  search_view?: string;
  parts: { hash: string; bytes: number; count: number }[];
}
export interface MaterializedPackage {
  manifest: SearchPackage;
  hash: string;
  bytes: number;
}
/**
 * Row metadata for one definition, keyed by event ID. It is bounded once,
 * when the packages are built, by the preview rule of
 * packages/search/src/preview-row.ts. The server search response copies it
 * into each hit preview as it is. The attribution dates come from the
 * signed legacy body.
 */
export interface SearchPreviewMeta {
  /** The signing identity of the publication. For imports, the importer. */
  issuer: string;
  /** Whether the definition has notes. */
  notes: boolean;
  /** Imported source attribution, or null for native publications. */
  attribution: SearchEntryV2["attribution"];
  /** The definition's selma'o names, within the preview bounds. */
  selmaho: string[];
}
/**
 * Every retained rafsi claim of a word, as [claim event ID, spelling]. The
 * spelling is null when the claim body is unavailable. The search route
 * reads the claim states of the served view from these, for the hits of one
 * page only.
 */
export type SearchRafsiClaims = Record<string, [string, string | null][]>;
export interface MaterializedPackages {
  entries: SearchEntry[];
  /** Private, bounded rafsi metadata for the shared pattern matcher. */
  searchRafsi?: Record<string, string[]>;
  /** Bounded per-definition row metadata for server search previews. */
  searchMeta?: Record<string, SearchPreviewMeta>;
  /** Retained rafsi claims by word, for server search previews. */
  searchRafsiClaims?: SearchRafsiClaims;
  /** Private cache metadata. Null means that publication receipts are unavailable. */
  effectiveDefinitions?: string[] | null;
  /** Retained rafsi claims that count, under the same condition as definitions. */
  effectiveClaims?: string[] | null;
  /** Excluded rafsi claims; an unexcluded claim without a body makes the list incomplete. */
  excludedClaims?: string[] | null;
  /** Eligible active and retired definitions under the selected view. */
  searchDefinitions?: Record<string, "active" | "retired">;
  searchView?: string;
  packages: Record<string, MaterializedPackage>;
  /** Version 2 packages by language. */
  packages2: Record<string, MaterializedPackage>;
}
export interface SearchPreparation {
  metrics?: SearchMetrics;
  start?(): void;
  finish?(): void;
}
// Server materialization keeps the existing execution policy: the browser
// product budget does not apply here, so the budget is explicitly off.
const PREPARATION = { workLimit: Infinity, deadlineMs: Infinity };
/** Complete the derived lexical index before a package becomes readable. */
export async function preparePackageSearch<T extends MaterializedPackages>(
  packages: T,
): Promise<T> {
  await new Slices().run(
    prepareIndexParts(packages.entries, undefined, PREPARATION),
  );
  return packages;
}
export interface PackageRecord extends EvaluationPackageRecord {
  envelope_hash: string;
  missing: boolean;
}
export function sameEffectiveDefinitions(
  previous: readonly string[] | null | undefined,
  current: readonly string[] | null,
): boolean {
  if (current === null) return previous === null;
  return (
    previous !== null &&
    previous?.length === current.length &&
    previous.every((id, index) => id === current[index])
  );
}
export function sameSearchDefinitions(
  previous: MaterializedPackages["searchDefinitions"],
  current: NonNullable<MaterializedPackages["searchDefinitions"]>,
): boolean {
  if (!previous || Object.keys(previous).length !== Object.keys(current).length)
    return false;
  for (const event in current)
    if (previous[event] !== current[event]) return false;
  return true;
}
/** Older checkpoints need their per-entry view metadata rebuilt once. */
export function hasPackageSearchView(
  packages: MaterializedPackages,
  view: string,
): boolean {
  return Object.values(packages.packages2).every(
    (pkg) => pkg.manifest.search_view === view,
  );
}
export function plainDefinitionText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((paragraph) => {
      if (!Array.isArray(paragraph)) return "";
      return paragraph
        .map((node) => {
          if (typeof node === "string") return node;
          if (typeof node === "number" && Number.isInteger(node) && node > 0)
            return node <= 50 ? placeGlyph(node) : `[place ${node}]`;
          if (node && typeof node === "object" && !Array.isArray(node)) {
            if (typeof node.label === "string") return node.label;
            if (typeof node.code === "string") return node.code;
            if (typeof node.operand === "string")
              return `[operand ${node.operand}]`;
          }
          return "";
        })
        .join("");
    })
    .join("\n");
}
const canonical = (value: unknown) =>
  utf8(canonicalize(utf8(JSON.stringify(value))));
const BLOCK_BYTES = 1024 * 1024;
/**
 * Makes the same bytes as `canonical`, but many rows share one buffer. V8 counts
 * each buffer as outside memory, and one for each row made it collect the whole
 * heap several more times in a build.
 */
function rowEncoder(): (row: unknown) => Uint8Array {
  const encoder = new TextEncoder();
  let input = new Uint8Array(64 * 1024);
  let block = new Uint8Array(0);
  let used = 0;
  // One UTF-16 unit takes at most three bytes.
  return (row) => {
    const json = JSON.stringify(row);
    if (input.length < json.length * 3) input = new Uint8Array(json.length * 3);
    const size = encoder.encodeInto(json, input).written;
    const text = canonicalize(input.subarray(0, size));
    if (block.length - used < text.length * 3) {
      block = new Uint8Array(Math.max(BLOCK_BYTES, text.length * 3));
      used = 0;
    }
    const start = used;
    used += encoder.encodeInto(text, block.subarray(start)).written;
    return block.subarray(start, used);
  };
}

export const DEFAULT_PART_MAX_ROWS = 2000;
export const DEFAULT_PART_MAX_BYTES = 4194304;
export interface PackageSplitLimits {
  maxRows?: number;
  maxBytes?: number;
}
export interface EncodedPackagePart {
  hash: string;
  bytes: Uint8Array;
  count: number;
}

const EVENT_ID_PATTERN = /^jve1:[0-9a-f]{64}$/;

function eventIdBit(eventId: string, depth: number): 0 | 1 {
  const code = eventId.charCodeAt(5 + (depth >> 2));
  const nibble = code <= 57 ? code - 48 : code - 87;
  return (nibble & (8 >> (depth & 3))) === 0 ? 0 : 1;
}

export function canonicalManifestBytes(manifest: SearchPackage): Uint8Array {
  return canonical(manifest);
}

/**
 * Divide sorted rows of one language by successive bits of the 256-bit event ID
 * so part boundaries depend only on the set of rows, not insertion history.
 */
export function splitPackageEntries<T extends { event: string }>(
  selected: readonly T[],
  limits: PackageSplitLimits = {},
): EncodedPackagePart[] {
  return runThrough(splitPackageParts(selected, limits));
}
/** The same split, one row or one partition at a time. */
function* splitPackageParts<T extends { event: string }>(
  selected: readonly T[],
  limits: PackageSplitLimits,
): Parts<EncodedPackagePart[]> {
  if (selected.length === 0) return [];
  const maxRows = limits.maxRows ?? DEFAULT_PART_MAX_ROWS;
  const maxBytes = limits.maxBytes ?? DEFAULT_PART_MAX_BYTES;
  if (!Number.isInteger(maxRows) || maxRows < 1)
    throw new Error("maxRows must be a positive integer.");
  if (!Number.isInteger(maxBytes) || maxBytes < 1)
    throw new Error("maxBytes must be a positive integer.");
  const encode = rowEncoder();
  const encoded: Uint8Array[] = new Array(selected.length);
  const prefixBytes = new Float64Array(selected.length + 1);
  for (let i = 0; i < selected.length; i++) {
    const id = selected[i].event;
    if (!EVENT_ID_PATTERN.test(id))
      throw new Error(`Invalid package row event ID: ${id}`);
    if (i > 0 && !(selected[i - 1].event < id))
      throw new Error("Package rows must be strictly sorted by event ID.");
    const bytes = encode(selected[i]);
    encoded[i] = bytes;
    prefixBytes[i + 1] = prefixBytes[i] + bytes.length;
    yield;
  }
  const stack: [number, number, number][] = [[0, selected.length, 0]];
  const out: EncodedPackagePart[] = [];
  while (stack.length > 0) {
    yield;
    const [start, end, depth] = stack.pop()!;
    const count = end - start;
    if (count <= 0) continue;
    const partBytes = 2 + (count - 1) + (prefixBytes[end] - prefixBytes[start]);
    if (count === 1 || (count <= maxRows && partBytes <= maxBytes)) {
      const bytes = new Uint8Array(partBytes);
      bytes[0] = 91;
      let offset = 1;
      for (let i = start; i < end; i++) {
        if (i > start) bytes[offset++] = 44;
        bytes.set(encoded[i], offset);
        offset += encoded[i].length;
      }
      bytes[offset] = 93;
      out.push({ hash: contentHash(bytes), bytes, count });
      continue;
    }
    if (depth >= 256)
      throw new Error("Duplicate event IDs cannot be split past 256 bits.");
    let low = start;
    let high = end;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (eventIdBit(selected[mid].event, depth) === 0) low = mid + 1;
      else high = mid;
    }
    if (low < end) stack.push([low, end, depth + 1]);
    if (start < low) stack.push([start, low, depth + 1]);
  }
  return out;
}

export type PackagePartWriter = Pick<PartStore, "put" | "get"> & {
  size?(hash: string): Promise<number | null>;
};

export async function buildPackages(
  snapshot: Snapshot,
  objects: ObjectStore,
  prepared?: PackageRecord[],
  reuse?: { previous: MaterializedPackages; changed: PackageRecord[] },
  trustedHostRecords = false,
  effectiveDefinitions?: string[] | null,
  searchPreparation?: SearchPreparation,
  searchDefinitions?: MaterializedPackages["searchDefinitions"],
  searchView?: string,
  partStore?: PackagePartWriter,
  splitLimits?: PackageSplitLimits,
  onPartReferenced?: (hash: string) => void,
  effectiveClaims?: string[] | null,
  excludedClaims?: string[] | null,
  slices = new Slices(),
): Promise<MaterializedPackages> {
  const targetParts: PackagePartWriter = partStore ?? objects;
  const entries: SearchEntry[] = [];
  const entries2: SearchEntryV2[] = [];
  const included =
    effectiveDefinitions === undefined
      ? undefined
      : new Set(effectiveDefinitions ?? []);
  // Q1 "does the claim count?": an effective receipt, as for a definition. An
  // excluded, inert or bodyless claim is left out of the spelling indexes.
  const includedClaims =
    effectiveClaims === undefined ? undefined : new Set(effectiveClaims ?? []);
  // Q3 "is evidence missing?" needs the excluded claims apart from the counting
  // ones: an unexcluded claim whose body is not here makes the list incomplete.
  const excludedClaimsSet =
    excludedClaims === undefined ? undefined : new Set(excludedClaims ?? []);
  // Rafsi spellings from retained claim bodies, by word ID.
  const rafsiByWord = new Map<string, Set<string>>();
  const incompleteRafsi = new Set<string>();
  const rafsiClaims: SearchRafsiClaims = {};
  async function* records(kind: EvaluationPackageRecord["kind"]) {
    if (prepared) {
      if (reuse || trustedHostRecords) {
        for (const record of prepared) if (record.kind === kind) yield record;
        return;
      }
      for await (const { value: record, result: loaded } of orderedPrefetch(
        prepared.filter((record) => record.kind === kind),
        (record) => {
          const event = snapshot.events.get(record.id)!;
          return readRecordBytes(
            objects,
            event.body_hash ? event.envelope_hash : null,
            event.body_hash,
          );
        },
      )) {
        const event = snapshot.events.get(record.id)!;
        const { envelope } = loaded;
        if (loaded.body.status === "rejected") throw loaded.body.reason;
        const bytes = loaded.body.value;
        let body: PackageRecord["body"] = null;
        if (envelope && bytes) {
          if (
            !record.missing &&
            contentHash(envelope) === record.envelope_hash &&
            contentHash(bytes) === record.body_hash
          )
            body = record.body;
          else {
            const checked = inspectBody(envelope, bytes);
            if (checked.availability === "valid")
              body =
                kind === "definition.publish"
                  ? interpretDefinition(checked.body)
                  : (checked.body as Record<string, unknown>);
          }
        }
        yield {
          ...record,
          body_hash: event.body_hash,
          body,
          missing: event.body_hash !== null && (!envelope || !bytes),
        };
      }
      return;
    }
    for await (const { value: id, result: loaded } of orderedPrefetch(
      snapshot.events
        .sortedIds()
        .filter((id) => actionKind(snapshot.events.get(id)!.header) === kind),
      (id) => {
        const event = snapshot.events.get(id)!;
        return readRecordBytes(
          objects,
          event.body_hash ? event.envelope_hash : null,
          event.body_hash,
        );
      },
    )) {
      const event = snapshot.events.get(id)!;
      const { envelope } = loaded;
      if (loaded.body.status === "rejected") throw loaded.body.reason;
      const bytes = loaded.body.value;
      const checked = envelope && bytes ? inspectBody(envelope, bytes) : null;
      yield {
        id,
        kind,
        issuer: event.header.issuer,
        word: String(event.header.action.word),
        body_hash: event.body_hash,
        envelope_hash: event.envelope_hash,
        body:
          checked?.availability === "valid"
            ? kind === "definition.publish"
              ? interpretDefinition<Record<string, unknown>>(checked.body)
              : (checked.body as Record<string, unknown>)
            : null,
        missing: event.body_hash !== null && (!envelope || !bytes),
      };
    }
  }
  for await (const record of records("rafsi.publish")) {
    if (slices.over()) await slices.pause();
    const word = String(record.word);
    // Q3 "is evidence missing?": an unexcluded claim whose body is not here
    // makes the word's rafsi list incomplete, even though the claim does not
    // count. This is asked before the counting filter, which would skip it.
    if (!excludedClaimsSet?.has(record.id) && !record.body)
      incompleteRafsi.add(word);
    // Q1 "does the claim count?": only effective claims index spellings and
    // feed the previews.
    if (includedClaims && !includedClaims.has(record.id)) continue;
    const claims = Object.hasOwn(rafsiClaims, word)
      ? rafsiClaims[word]
      : (rafsiClaims[word] = []);
    if (!record.body) {
      claims.push([record.id, null]);
      continue;
    }
    const body = record.body;
    claims.push([
      record.id,
      typeof body.rafsi === "string" ? body.rafsi : null,
    ]);
    if (typeof word === "string" && typeof body.rafsi === "string") {
      const set = rafsiByWord.get(word) ?? new Set<string>();
      set.add(body.rafsi);
      rafsiByWord.set(word, set);
    }
  }
  for await (const record of records("definition.publish")) {
    if (slices.over()) await slices.pause();
    if (record.body_hash === null) continue;
    if (record.missing)
      throw new Error("Retained publication bytes are unavailable.");
    if (!record.body) continue;
    const body = record.body as Record<string, any>;
    const entry: SearchEntry = {
      event: record.id,
      word: body.word,
      language: body.language,
      glosses: body.glosses,
      plain_text: plainDefinitionText(body.text),
      classification: body.classification,
      body: record.body_hash,
    };
    entries.push(entry);
    const legacy = body.legacy as Record<string, any> | null;
    const account = legacy?.attribution?.author_account;
    const dates: Record<string, string> = {};
    for (const [label, value] of Object.entries(
      legacy?.attribution?.dates ?? {},
    ))
      if (typeof value === "string") dates[label] = value;
    entries2.push({
      ...entry,
      ...(searchDefinitions && searchView
        ? {
            search_status: searchDefinitions[record.id] ?? "ineligible",
          }
        : {}),
      issuer: record.issuer,
      notes: Array.isArray(body.notes) && body.notes.length > 0,
      rafsi: [...(rafsiByWord.get(String(record.word)) ?? [])]
        .sort()
        .slice(0, PACKAGE_RAFSI_LIMIT),
      rafsi_complete:
        !incompleteRafsi.has(String(record.word)) &&
        (rafsiByWord.get(String(record.word))?.size ?? 0) <=
          PACKAGE_RAFSI_LIMIT,
      attribution: legacy
        ? {
            source: String(legacy.source),
            author:
              typeof legacy.attribution?.author === "string"
                ? legacy.attribution.author
                : null,
            account:
              account &&
              typeof account.origin === "string" &&
              Number.isSafeInteger(account.account)
                ? { origin: account.origin, account: account.account }
                : null,
            dates,
          }
        : null,
    });
  }
  const build = async <T extends SearchEntry>(
    all: T[],
    version: 1 | 2,
  ): Promise<Record<string, MaterializedPackage>> => {
    const packages: Record<string, MaterializedPackage> = {};
    await slices.pause();
    const changedIds = new Set(reuse?.changed.map((record) => record.id));
    const changedWords = new Set(
      reuse?.changed
        .filter((record) => record.kind === "rafsi.publish")
        .map((record) => record.word),
    );
    const changedLanguages = new Set(
      reuse?.previous.entries
        .filter((entry) => changedIds.has(entry.event))
        .map((entry) => entry.language),
    );
    if (reuse && included) {
      const previousIncluded =
        reuse.previous.effectiveDefinitions === undefined
          ? undefined
          : new Set(reuse.previous.effectiveDefinitions ?? []);
      // Lifecycle and dependency changes can change the membership of unchanged publications.
      for (const records of [reuse.previous.entries, entries])
        for (const entry of records)
          if (
            !previousIncluded ||
            previousIncluded.has(entry.event) !== included.has(entry.event)
          )
            changedLanguages.add(entry.language);
      await slices.pause();
    }
    // A cutoff that changes only claims must still rebuild the rafsi metadata.
    // The reuse follows all three questions: counting claims (effectiveClaims)
    // and missing evidence (excludedClaims, which drives incompleteRafsi).
    if (
      reuse &&
      effectiveClaims !== undefined &&
      !sameEffectiveDefinitions(reuse.previous.effectiveClaims, effectiveClaims)
    )
      for (const entry of reuse.previous.entries)
        changedLanguages.add(entry.language);
    if (
      reuse &&
      excludedClaims !== undefined &&
      !sameEffectiveDefinitions(reuse.previous.excludedClaims, excludedClaims)
    )
      for (const entry of reuse.previous.entries)
        changedLanguages.add(entry.language);
    if (version === 2 && reuse && searchDefinitions)
      for (const entry of entries)
        if (
          reuse.previous.searchView !== searchView ||
          reuse.previous.searchDefinitions?.[entry.event] !==
            searchDefinitions[entry.event]
        )
          changedLanguages.add(entry.language);
    await slices.pause();
    for (const record of prepared ?? [])
      if (
        changedIds.has(record.id) ||
        (record.kind === "definition.publish" && changedWords.has(record.word))
      )
        if (typeof record.body?.language === "string")
          changedLanguages.add(record.body.language);
    for (const language of [
      ...new Set(all.map((entry) => entry.language)),
    ].sort()) {
      await slices.pause();
      const selected = all.filter(
        (entry) =>
          entry.language === language &&
          (!included || included.has(entry.event)),
      );
      const previous = (
        version === 1 ? reuse?.previous.packages : reuse?.previous.packages2
      )?.[language];
      if (previous && !changedLanguages.has(language)) {
        for (const part of previous.manifest.parts)
          onPartReferenced?.(part.hash);
        packages[language] = rebasePackage(previous, snapshot.snapshot);
        continue;
      }
      const previousPartHashes = new Set(
        previous?.manifest.parts.map((part) => part.hash) ?? [],
      );
      const splitParts = await slices.run(
        splitPackageParts(selected, splitLimits ?? {}),
      );
      const parts: SearchPackage["parts"] = [];
      for (const item of splitParts) {
        let alreadyStored = false;
        if (previousPartHashes.has(item.hash)) {
          const existingSize = targetParts.size
            ? await targetParts.size(item.hash)
            : ((await targetParts.get(item.hash))?.byteLength ?? null);
          alreadyStored = existingSize === item.bytes.length;
        }
        if (alreadyStored) {
          onPartReferenced?.(item.hash);
        } else {
          await targetParts.put(item.hash, item.bytes);
        }
        parts.push({
          hash: item.hash,
          bytes: item.bytes.length,
          count: item.count,
        });
      }
      const manifest: SearchPackage = {
        version,
        language,
        snapshot: snapshot.snapshot,
        ...(version === 2 && searchDefinitions && searchView
          ? { search_view: searchView }
          : {}),
        parts,
      };
      const bytes = canonical(manifest);
      const hash = contentHash(bytes);
      packages[language] = { manifest, hash, bytes: bytes.length };
    }
    return packages;
  };
  const searchRafsi: MaterializedPackages["searchRafsi"] = {};
  for (const [word, spellings] of rafsiByWord) {
    searchRafsi[word] = [...spellings].sort().slice(0, PACKAGE_RAFSI_LIMIT);
    if (slices.over()) await slices.pause();
  }
  const searchMeta: MaterializedPackages["searchMeta"] = {};
  for (const entry of entries2) {
    searchMeta[entry.event] = {
      issuer: entry.issuer,
      notes: entry.notes,
      attribution: boundedPreviewAttribution(entry.attribution) ?? null,
      selmaho:
        boundedPreviewList(
          (entry.classification as { selmaho?: unknown } | null)?.selmaho,
          PREVIEW_SELMAHO_COUNT,
          PREVIEW_SELMAHO_LENGTH,
        ) ?? [],
    };
    if (slices.over()) await slices.pause();
  }
  const built: MaterializedPackages = {
    entries,
    searchRafsi,
    searchMeta,
    searchRafsiClaims: rafsiClaims,
    ...(effectiveDefinitions !== undefined ? { effectiveDefinitions } : {}),
    ...(effectiveClaims !== undefined ? { effectiveClaims } : {}),
    ...(excludedClaims !== undefined ? { excludedClaims } : {}),
    ...(searchDefinitions ? { searchDefinitions, searchView } : {}),
    packages: await build(entries, 1),
    packages2: await build(entries2, 2),
  };
  // The finished array gets its index before a reader can see it.
  searchPreparation?.start?.();
  try {
    await slices.run(
      prepareIndexParts(entries, searchPreparation?.metrics, PREPARATION),
    );
  } finally {
    searchPreparation?.finish?.();
  }
  return built;
}

function rebasePackage(
  previous: MaterializedPackage,
  snapshot: string,
): MaterializedPackage {
  const manifest = { ...previous.manifest, snapshot };
  const bytes = canonical(manifest);
  const hash = contentHash(bytes);
  return { manifest, hash, bytes: bytes.length };
}

export async function rebasePackages(
  previous: MaterializedPackages,
  snapshot: string,
): Promise<MaterializedPackages> {
  const packages: Record<string, MaterializedPackage> = {};
  const packages2: Record<string, MaterializedPackage> = {};
  for (const language of Object.keys(previous.packages).sort())
    packages[language] = rebasePackage(previous.packages[language], snapshot);
  for (const language of Object.keys(previous.packages2).sort())
    packages2[language] = rebasePackage(previous.packages2[language], snapshot);
  return preparePackageSearch({
    ...previous,
    packages,
    packages2,
  });
}
