/** Runs each evaluation operation once. Prints result digests and Wasm page counts. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { NodeEvaluationRuntime } from "../../../../apps/server/src/evaluation.ts";
import {
  canonicalize,
  createEvent,
  extractHostVerifiedRecord,
  identityFromSeed,
  initializeCore,
  utf8,
  wordId,
} from "../../../core/src/index.ts";
import type { EvaluationSession } from "../../src/evaluation.ts";

const read = (path: string) => readFile(new URL(path, import.meta.url));
const wasm = await read("../../../core/generated/jvc_runtime_bg.wasm");
await initializeCore(wasm);

const workers: { initial: number; ready: number; last: number }[] = [];
const runtime = new NodeEvaluationRuntime(wasm, {
  workerFactory: (data) => {
    const worker = new Worker(
      new URL("./memory-evaluation-worker.ts", import.meta.url),
      {
        workerData: { ...data, entry: "test" },
        execArgv: ["--experimental-transform-types"],
      },
    );
    const entry = { initial: 0, ready: 0, last: 0 };
    workers.push(entry);
    worker.on("message", ({ id, initialPages, pages }) => {
      if (id === 0)
        Object.assign(entry, { initial: initialPages, ready: pages });
      entry.last = pages;
    });
    return worker;
  },
});

const results: Record<string, string> = {};
const digest = (value: Uint8Array | string) =>
  createHash("sha256").update(value).digest("hex");

const seed = new Uint8Array(32).fill(73);
let nonce = 0;
const event = (action: object, body: unknown) =>
  createEvent(
    seed,
    [],
    (++nonce).toString(16).padStart(32, "0"),
    action as never,
    body as never,
  );
const definitions = ["klama", "cukta", "prenu", "tavla"].flatMap((spelling) => {
  const word = { language: "jbo" as const, spelling };
  return Array.from({ length: 32 }, (_, index) =>
    event(
      {
        kind: "definition.publish",
        word: wordId(word),
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word,
        language: "en",
        text: [[`${spelling} ${index} ` + "text ".repeat(100)]],
        frame: null,
        operands: [],
        glosses: [],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "gismu", selmaho: [] },
        labels: [],
        sources: [],
        legacy: null,
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
      },
    ),
  );
});
const view = event(
  { kind: "view.publish", parents: [] },
  {
    name: "Memory fixture",
    description: [],
    roots: [
      { identity: identityFromSeed(seed), q: { numerator: 1, denominator: 1 } },
    ],
    rafsi_threshold: { numerator: 1, denominator: 1 },
    H: { numerator: 3, denominator: 1 },
    alpha: { numerator: 1, denominator: 2 },
    excluded: [],
    calculation: "simple-routes-bounds-v1",
    work: 1000,
    import_sets: [],
    account_witnesses: [],
    account_authority: false,
    notes: [],
  },
);
const compact = (record: ReturnType<typeof createEvent>) =>
  extractHostVerifiedRecord(
    utf8(JSON.stringify(record.envelope)),
    record.body === null
      ? undefined
      : utf8(canonicalize(utf8(JSON.stringify(record.body)))),
  );
const records = new Map(
  [...definitions, view].map((record) => [record.envelope.id, compact(record)]),
);
const options = { selected_view: view.envelope.id, import_selections: {} };
const binding = "memory-test-binding";

let word: string;
async function describe(name: string, session: EvaluationSession) {
  const full = await session.checkpoint(binding);
  const result = await session.checkpoint(binding, true);
  results[name + " state"] = digest(JSON.stringify(session.state));
  results[name + " rank"] = digest(
    JSON.stringify(await session.rankWord(word)),
  );
  const base = await session.rankingBase();
  if (typeof base !== "string") throw new Error("Unexpected large base");
  results[name + " base"] = digest(base);
  results[name + " inputs"] = digest(
    JSON.stringify(await session.rankingInputs(word)),
  );
  results[name + " full checkpoint"] = digest(full);
  results[name + " result checkpoint"] = digest(result);
  return { full, result };
}

try {
  const builder = await runtime.create(options);
  const packages = [];
  for (const record of records.values())
    packages.push(await builder.addHostVerifiedRecord(record));
  results.packages = digest(JSON.stringify(packages));
  const parent = await builder.finish();
  const target = Object.values(parent.state.publications)[0];
  word = target.word;
  if (!parent.state.available) throw new Error("No evaluation.");
  await describe("created", parent);

  const judgment = event(
    { kind: "judgment.set", target: target.id, value: "bless" },
    null,
  );
  const judged = compact(judgment);
  records.set(judgment.envelope.id, judged);
  const fork = await parent.fork(options);
  await fork.addHostVerifiedRecord(judged);
  const child = await fork.finish();
  const saved = await describe("forked", child);
  parent.free();
  child.free();

  const full = await runtime.restore(saved.full, binding);
  await describe("restored", full);
  full.free();
  const result = await runtime.restore(
    saved.result,
    binding,
    [...records.keys()].sort().map((id) => records.get(id)!),
  );
  await describe("restored results", result);
  result.free();
} finally {
  await runtime.close();
}
let limited = false;
try {
  new WebAssembly.Memory({ initial: 1025 });
} catch {
  limited = true;
}
console.log(JSON.stringify({ limited, workers, results }));
