import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { contentHash, utf8 } from "../../core/src/index.ts";
import { LENSISKU_ORIGIN } from "../../core/src/lensisku-rights.ts";
import { catalogTags, DETAIL_EXTRACTION, languageCatalog, stageDetails, type CaptureRequests, type DetailManifest } from "./detail.ts";
import { canonical } from "./index.ts";
import { openExistingLedger } from "./ledger.ts";
import { lockDataDirectory } from "./load-lock.ts";
import { report } from "./sql.ts";
import { immutableFile, syncDirectory } from "./storage.ts";

export async function captureDetails(options: {
  output: string;
  journal: string;
  pauseMs?: number;
  refreshIds?: number[];
  fetcher?: typeof fetch;
  progress?: (message: string) => void;
}) {
  const { output, pauseMs = 1000, fetcher = fetch } = options;
  const manifestPath = join(output, "manifest.json");
  const release = await lockDataDirectory(output, "capture");
  try {
    const names = await readdir(output);
    using journal = openExistingLedger(options.journal, true);
    journal?.exec("BEGIN");
    const journal_run = Number(journal?.prepare("SELECT value FROM state WHERE key='run'").get()?.value ?? 0);
    const refresh_ids = [...new Set(options.refreshIds)].sort((a, b) => a - b);
    const pin = canonical({ journal_run, refresh_ids });
    const pinPath = join(output, "batch.json");
    if (names.includes("batch.json") && await readFile(pinPath, "utf8") !== pin)
      throw new Error("This capture pins a different journal run or refresh list, so start a new capture directory.");
    if (names.includes("manifest.json")) return manifestPath;
    await immutableFile(pinPath, utf8(pin));
    await syncDirectory(output);

    const saved = new Map<string, { file: string; time: number; status: number }>();
    let retry = 0;
    let failures = 0;
    for (const file of names) {
      const response = /^(.+)\.(\d+)\.(\d+)\.json$/.exec(file);
      if (response) {
        const time = Number(response[2]);
        saved.set(response[1], { file, time, status: Number(response[3]) });
      }
      if (file.startsWith("retry.")) retry = Math.max(retry, Number(file.slice(6)) || 0);
    }
    const later = () => new Error(retry > Date.now()
      ? `Lensisku asked for a pause, so run the same capture again after ${new Date(retry).toISOString()}.`
      : "Lensisku is unavailable, so run the same capture again when the service returns.");
    const requests: CaptureRequests = {
      async get(name, url, check) {
        let entry = saved.get(name);
        let bytes: Uint8Array;
        if (entry) {
          failures = entry.status >= 500 ? failures + 1 : 0;
          bytes = await readFile(join(output, entry.file));
        } else {
          if (retry > Date.now()) throw later();
          await wait(pauseMs);
          const response = await fetcher(url, {
            redirect: "manual",
            headers: { "User-Agent": "Jbovlacku-Capture/1.0" },
            signal: AbortSignal.timeout(30_000),
          }).catch(() => { throw later(); });
          const status = response.status;
          if (status === 429 || status === 502 || status === 503 || status === 504) {
            const after = response.headers.get("retry-after");
            retry = /^\d+$/.test(after ?? "") ? Date.now() + Number(after) * 1000 : Date.parse(after ?? "");
            if (retry > Date.now()) {
              await immutableFile(join(output, `retry.${retry}`), utf8(""));
              await syncDirectory(output);
            }
            throw later();
          }
          if ((check && status !== 200) || status === 401 || status === 403 || (status >= 300 && status < 400))
            throw new Error(`Lensisku returned HTTP ${status}, so run the same capture again when the request can succeed.`);
          const body = await response.arrayBuffer().catch(() => undefined);
          failures = status >= 500 || !body ? failures + 1 : 0;
          if (failures >= 3) throw later();
          if (!body) {
            if (check) throw later();
            options.progress?.(`Lensisku cut off ${name}.`);
            return;
          }
          bytes = new Uint8Array(body);
          try {
            if (check) check(bytes);
            else if (status === 200) {
              const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
              if (!value || typeof value !== "object" || Array.isArray(value))
                throw new Error("The detail response must be an object.");
            }
          } catch {
            throw new Error(`Lensisku sent an incomplete ${name}, so run the same capture again when the service returns complete answers.`);
          }
          const time = Date.now();
          entry = { file: `${name}.${time}.${status}.json`, time, status };
          await immutableFile(join(output, entry.file), bytes);
          await syncDirectory(output);
          saved.set(name, entry);
        }
        return { url, retrieved_at: new Date(entry.time).toISOString(), file: entry.file, status: entry.status, sha256: contentHash(bytes) };
      },
      planned(ids) {
        const remaining = ids.filter((id) => !saved.has(`definition-${id}`)).length;
        options.progress?.(`${ids.length} candidate details. ${remaining} requests need about ${Math.ceil(remaining * pauseMs / 1000)} seconds of pauses, plus response time. Official rafsi changes can add sibling requests.`);
      },
    };
    const manifest: DetailManifest = {
      source: LENSISKU_ORIGIN, recipe: "lensisku-detail-capture-v1", extraction: DETAIL_EXTRACTION,
      journal_run, refresh_ids, catalog: (await requests.get("catalog", languageCatalog, catalogTags))!,
      pages: [], details: [],
    };
    const diagnostics = report();
    await stageDetails(manifest, manifestPath, undefined, journal, diagnostics, requests);
    const { source_rows, duplicates, conflicts, unresolved } = diagnostics;
    await immutableFile(manifestPath, utf8(canonical({ ...manifest, diagnostics: { source_rows, duplicates, conflicts, unresolved } })));
    await syncDirectory(output);
    return manifestPath;
  } finally {
    await release();
  }
}
