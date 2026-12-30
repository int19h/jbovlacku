import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentHash, prepareSelection, utf8 } from "../../../core/src/index.ts";
import { canonical, type Carrier, type Roots } from "../../src/index.ts";
import { DETAIL_EXTRACTION, type DetailManifest } from "../../src/detail.ts";
import { importDetailCapture } from "../../src/sql.ts";
import { readJournal } from "../../src/storage.ts";

const origin = "https://lensisku.lojban.org";
const api = `${origin}/api/jbovlaste`;
type Row = Record<string, any>;
export const sampleDetails = (bytes: Uint8Array): Row[] =>
  JSON.parse(Buffer.from(bytes).toString()).definitions.map((row: Row) => ({
    valsiid: row.definitionid, notes: null, etymology: null, jargon: null, selmaho: null,
    time: 1, official_rafsi: null, experimental_rafsi: null,
    ...row,
    gloss_keywords: row.gloss_keywords ?? [],
    place_keywords: row.place_keywords ?? [],
  }));

export async function writeDetailCapture(
  root: string,
  rows: Row[],
  options: {
    run?: number;
    details?: { id: number; body: unknown; status?: number }[];
    refresh?: number[];
    source?: string;
    listStatus?: number;
    pages?: Row[][];
    catalog?: { id: number; tag: string }[];
  } = {},
) {
  const folder = await mkdtemp(join(root, "capture-"));
  async function response(file: string, url: string, body: unknown, status = 200) {
    const bytes = utf8(JSON.stringify(body));
    await writeFile(join(folder, file), bytes);
    return { file, url, status, retrieved_at: "2026-12-29T20:00:00Z", sha256: contentHash(bytes) };
  }
  const catalog = await response("catalog.json", `${origin}/api/language/languages`,
    options.catalog ?? [{ id: 1, tag: "jbo" }, { id: 2, tag: "en" }, { id: 3, tag: "fr" }]);
  const batches = options.pages ?? [rows];
  const total = batches.reduce((count, batch) => count + batch.length, 0);
  const size = options.pages ? batches[0].length : 100;
  const pages = await Promise.all(batches.map((batch, index) => response(
    `page-${index + 1}.json`,
    `${api}/definitions/list?source_langid=1&sort_by=created_at&sort_order=asc&per_page=${index ? size : 100}&page=${index + 1}`,
    {
      definitions: batch.map((row) => ({
        ...row, gloss_keywords: null, place_keywords: null, official_rafsi: null, experimental_rafsi: null,
      })),
      total, page: index + 1, per_page: size,
    }, options.listStatus)));
  const details = options.details ?? rows.map((row) => ({ id: Number(row.definitionid), body: row, status: 200 }));
  const manifest: DetailManifest = {
    source: options.source ?? origin, recipe: "lensisku-detail-capture-v1", extraction: DETAIL_EXTRACTION,
    journal_run: options.run ?? 0, refresh_ids: options.refresh,
    catalog, pages,
    details: await Promise.all(details.map(async ({ id, body, status }) => ({
      id, ...await response(`definition-${id}.json`, `${api}/definition/${id}`, body, status),
    }))),
  };
  const manifestPath = join(folder, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest));
  return manifestPath;
}

export async function importFixture(options: {
  sourceBytes: Uint8Array;
  seed: Uint8Array;
  roots: Roots;
  output?: string;
}) {
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, "detail-fixture-"));
  try {
    const output = options.output ?? join(root, "proposal");
    const rows = sampleDetails(options.sourceBytes);
    const run = options.output ? (await readJournal(output))?.ledger_run : undefined;
    const manifestPath = await writeDetailCapture(root, rows, { run });
    const result = await importDetailCapture({ ...options, output, manifestPath });
    const journal = (await readJournal(output))!;
    const carriers = (await readFile(join(output, "carriers.jsonl"), "utf8")).trim().split("\n")
      .map((line) => JSON.parse(line) as Carrier);
    // Keep the fixture in signing order for callers that admit each carrier separately.
    const byPrevious = new Map<string | null, Carrier>(carriers.map((carrier) => [carrier.envelope.header.previous[0] ?? null, carrier]));
    const ordered: Carrier[] = [];
    for (let carrier = byPrevious.get(null); carrier; carrier = byPrevious.get(carrier.envelope.id))
      ordered.push(carrier);
    const selection = prepareSelection(await readFile(join(output, "import-selection.json")));
    const view = JSON.parse(await readFile(join(output, "selected-view.json"), "utf8")) as Carrier;
    return { journal, carriers: ordered, selection, view, report: result.report };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function writeFixtureCarriers(output: string, carriers: Carrier[]) {
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "carriers.jsonl"), carriers.map(canonical).join("\n") + "\n");
}
