import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { contentHash, isLanguageTag, utf8 } from "../../core/src/index.ts";
import { LENSISKU_ORIGIN } from "../../core/src/lensisku-rights.ts";
import { canonical } from "./index.ts";
import { encodeOriginal, parseSourceJson } from "./source-json.ts";
import { immutableFile, parseProtocolJson } from "./storage.ts";
import { SourceRowError, excludedType, text, tokens, unresolved, type SqlReport } from "./sql.ts";

export const DETAIL_EXTRACTION = "lensisku-detail-fidelity-v1";
const api = `${LENSISKU_ORIGIN}/api/jbovlaste`;
const list = `${api}/definitions/list`;
export const languageCatalog = `${LENSISKU_ORIGIN}/api/language/languages`;

export interface ResponseFile {
  url: string;
  retrieved_at: string;
  sha256: string;
  file: string;
  status: number;
}
export interface CaptureRequests {
  get(name: string, url: string, check?: (bytes: Uint8Array) => unknown): Promise<ResponseFile | undefined>;
  planned(ids: number[]): void;
}
export interface DetailManifest {
  source: string;
  recipe: "lensisku-detail-capture-v1";
  extraction: typeof DETAIL_EXTRACTION;
  journal_run: number;
  catalog: ResponseFile;
  pages: ResponseFile[];
  details: (ResponseFile & { id: number })[];
  refresh_ids?: number[];
}

export function parseDetailManifest(bytes: Uint8Array) {
  const manifest = parseProtocolJson<DetailManifest>(bytes);
  if (manifest.source !== LENSISKU_ORIGIN || manifest.recipe !== "lensisku-detail-capture-v1" ||
      manifest.extraction !== DETAIL_EXTRACTION || !Number.isSafeInteger(manifest.journal_run) ||
      manifest.journal_run < 0 || !Array.isArray(manifest.pages) || !Array.isArray(manifest.details))
    throw new Error("The detail manifest recipe, origin or journal run is unsupported.");
  return {
    ...manifest,
    sha256: contentHash(utf8(canonical(manifest.details.map(({ id, sha256 }) => [id, sha256]).sort()))),
  };
}

function sourceNumber(value: { $source_number?: string } | null, positive = true) {
  const number = Number(value?.$source_number);
  if (!Number.isSafeInteger(number) || (positive && number <= 0))
    throw new SourceRowError("The source number is missing or outside the supported range.");
  return number;
}

export function sourceSummary(row: Record<string, any>, tag: string) {
  return {
    valsiid: sourceNumber(row.valsiid),
    valsiword: text(row.valsiword),
    langid: sourceNumber(row.langid),
    tag,
    type_name: text(row.type_name),
    selmaho: text(row.selmaho),
    definition: text(row.definition),
    notes: text(row.notes),
    jargon: text(row.jargon),
    etymology: text(row.etymology),
    time: row.time === null ? null : sourceNumber(row.time, false),
  };
}
type Summary = ReturnType<typeof sourceSummary>;
export interface DetailRow {
  row: Record<string, any>;
  summary: Summary;
  glosses: { word: string; meaning: string | null }[];
  places: DetailRow["glosses"];
  official: string[];
  experimental: string[];
  snapshot: string;
  url: string;
}

const decode = (bytes: Uint8Array): any =>
  encodeOriginal(parseSourceJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));

export function catalogTags(bytes: Uint8Array) {
  const tags = new Map<number, string>();
  for (const language of decode(bytes)) {
    const tag = typeof language.tag === "string" ? language.tag.toLowerCase() : "";
    if (isLanguageTag(tag)) tags.set(sourceNumber(language.id), tag);
  }
  if (tags.get(1) !== "jbo") throw new Error("The catalog does not identify the Lojban source language.");
  return tags;
}

function listPage(bytes: Uint8Array, index: number) {
  const answer = decode(bytes);
  if (sourceNumber(answer.page) !== index + 1 || !Array.isArray(answer.definitions))
    throw new Error("The captured page is incomplete.");
  return { definitions: answer.definitions, count: sourceNumber(answer.total, false), size: sourceNumber(answer.per_page) };
}

export async function stageDetails(
  manifest: DetailManifest,
  manifestPath: string,
  archive: string | undefined,
  journal: DatabaseSync | undefined,
  report: SqlReport,
  capture?: CaptureRequests,
) {
  const read = async (response: ResponseFile) => {
    if (!Number.isFinite(Date.parse(response.retrieved_at)))
      throw new Error("The capture has an invalid retrieval time.");
    const bytes = await readFile(join(dirname(manifestPath), response.file));
    if (contentHash(bytes) !== response.sha256)
      throw new Error("The response file does not match the capture digest.");
    if (archive) await immutableFile(join(archive, `${response.sha256.slice(7)}.json`), bytes);
    return bytes;
  };
  const failed = (id: number, reason: string) =>
    unresolved(report, id, `definition/${id}`, reason);
  if (manifest.catalog.url !== languageCatalog || manifest.catalog.status !== 200)
    throw new Error("The capture needs a successful pinned Lensisku language catalog.");
  const tags = catalogTags(await read(manifest.catalog));
  const describe = (row: Record<string, any>) => {
    const tag = tags.get(sourceNumber(row.langid));
    if (!tag) throw new SourceRowError("The source language is unknown.");
    if (typeof row.definition !== "string" || typeof row.valsiword !== "string" ||
        typeof row.type_name !== "string" || !row.type_name || row.time === null)
      throw new SourceRowError("The definition lacks text, spelling, type or time.");
    return sourceSummary(row, tag);
  };
  const seen = new Set<number>();
  const outside = new Set<number>();
  const rows = new Map<number, Summary>();
  const conflicts = new Set<number>();
  const words = new Map<number, Set<number>>();
  let total: number | undefined, size = 100, scanned = 0;
  for (let index = 0; capture || index < manifest.pages.length; index++) {
    const expected = new URL(list);
    expected.search = new URLSearchParams({
      source_langid: "1", sort_by: "created_at", sort_order: "asc",
      per_page: String(size), page: String(index + 1),
    }).toString();
    const page = capture
      ? (await capture.get(`page-${index + 1}`, expected.href, (bytes) => listPage(bytes, index)))!
      : manifest.pages[index];
    if (capture) manifest.pages.push(page);
    const actual = new URL(page.url);
    if (index === 0 && !actual.searchParams.has("page")) actual.searchParams.set("page", "1");
    actual.searchParams.sort();
    expected.searchParams.sort();
    const bytes = await read(page).catch(() => null);
    if (!bytes || actual.href !== expected.href || page.status !== 200) {
      unresolved(report, null, page.url, "The list scan stopped at a missing or failed page.");
      break;
    }
    let definitions, count;
    try {
      ({ definitions, count, size } = listPage(bytes, index));
    } catch {
      unresolved(report, null, page.url, "The list scan has a page gap.");
      break;
    }
    if ((total !== undefined && count !== total) ||
        definitions.length !== Math.min(size, Math.max(0, count - scanned)))
      unresolved(report, null, page.url, "The list has a short page or a changing total. Repeat the scan before adoption.");
    total = count;
    scanned += definitions.length;
    for (const row of definitions) {
      let id: number | undefined;
      try {
        id = sourceNumber(row.definitionid);
        seen.add(id);
        if (excludedType(row.type_name) ||
            (row.source_langid !== undefined && sourceNumber(row.source_langid) !== 1)) {
          if (rows.has(id)) conflicts.add(id);
          else outside.add(id);
          continue;
        }
        if (outside.delete(id)) conflicts.add(id);
        const word = sourceNumber(row.valsiid);
        if (!words.has(word)) words.set(word, new Set());
        words.get(word)!.add(id);
        const summary = describe(row);
        const prior = rows.get(id);
        if (prior && canonical(prior) !== canonical(summary)) conflicts.add(id);
        else if (prior) report.duplicates++;
        rows.set(id, summary);
      } catch (error) {
        if (id !== undefined) conflicts.add(id);
        else unresolved(report, null, page.url, String(error));
      }
    }
    if (capture && (index + 1) * size >= count) break;
  }
  report.source_rows = scanned;
  if (total === undefined || scanned < total)
    unresolved(report, null, list, "The list scan ended before its reported total.");
  for (const id of conflicts) {
    report.conflicts.push(id);
    failed(id, "The list has incomplete or conflicting comparison fields.");
  }

  const answers = new Map(manifest.details.map((answer) => [answer.id, answer]));
  const previous = journal?.prepare("SELECT d.details FROM observations o JOIN observation_details d USING(run,record) WHERE o.record=? ORDER BY run DESC LIMIT 1");
  const pending = journal?.prepare("SELECT 1 FROM pending_details WHERE record=?");
  const oldOfficial = journal?.prepare("SELECT tokens FROM official_words WHERE word=?");
  const forced = new Set(manifest.refresh_ids);
  const accepted = new Map<number, DetailRow>();
  const attempted = new Set<number>();
  const detail = async (id: number) => {
    if (attempted.has(id)) return;
    attempted.add(id);
    if (conflicts.has(id)) return;
    const answer = capture ? await capture.get(`definition-${id}`, `${api}/definition/${id}`) : answers.get(id);
    if (capture && answer) manifest.details.push({ ...answer, id });
    answers.delete(id);
    try {
      if (!answer) throw new Error("No detail was captured for this candidate.");
      const bytes = await read(answer);
      if (answer.status !== 200 || answer.url !== `${api}/definition/${id}`)
        throw new Error("The detail response failed or does not name the requested ID.");
      const row = decode(bytes);
      const summary = describe(row);
      if (sourceNumber(row.definitionid) !== id || (row.source_langid !== undefined && sourceNumber(row.source_langid) !== 1) ||
          canonical(summary) !== canonical(rows.get(id)))
        throw new Error("The detail does not match the listed definition.");
      const keywords = (field: string) => {
        if (!Array.isArray(row[field])) throw new Error(`The detail lacks complete ${field}.`);
        return row[field].map((item: Record<string, unknown>) => {
          if (typeof item.word !== "string") throw new Error("A detail keyword lacks a word.");
          return { word: item.word, meaning: text(item.meaning) };
        });
      };
      if ([row.official_rafsi, row.experimental_rafsi].some((value) => value !== null && typeof value !== "string"))
        throw new Error("The detail lacks complete rafsi fields.");
      accepted.set(id, {
        row, summary, snapshot: answer.sha256, url: answer.url,
        glosses: keywords("gloss_keywords"), places: keywords("place_keywords"),
        official: tokens(row.official_rafsi), experimental: tokens(row.experimental_rafsi),
      });
    } catch (error) {
      failed(id, error instanceof Error ? error.message : String(error));
    }
  };
  const candidates = [...rows].filter(([id, summary]) => {
    const observation = previous?.get(id)?.details;
    const before = observation && JSON.parse(String(observation)).source_values?.summary;
    return forced.has(id) || pending?.get(id) || !before || canonical(before) !== canonical(summary);
  }).map(([id]) => id);
  capture?.planned(candidates.filter((id) => !conflicts.has(id)));
  for (const id of candidates) await detail(id);
  for (const id of forced) if (!seen.has(id)) failed(id, "The requested definition is absent from the list.");
  for (const [word, ids] of words) {
    const sets = new Set([...ids].flatMap((id) => accepted.has(id) ? [canonical(accepted.get(id)!.official)] : []));
    if (![...sets].some((set) => set !== oldOfficial?.get(word)?.tokens)) continue;
    for (const id of ids) await detail(id);
    if ([...ids].every((id) => accepted.has(id)) &&
        new Set([...ids].map((id) => canonical(accepted.get(id)!.official))).size === 1) continue;
    for (const id of ids)
      if (accepted.delete(id)) failed(id, "The word's official rafsi evidence is incomplete or conflicting.");
  }
  for (const response of answers.values()) await read(response);
  const unchanged = [...rows.keys()].filter((id) => !attempted.has(id) && !conflicts.has(id)).length;
  return { accepted, seen, outside, unchanged };
}
