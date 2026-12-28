/**
 * Compares local ranking with full ranking on the cached evaluation of a server.
 *
 *   npx tsx scripts/personal-view-parity.ts DATA_DIR WORK_DIR [--capture EVENTS.jsonl] [--shards N]
 *
 * For each word and overlay, it ranks from the full evaluation and from the
 * ranking inputs, and compares the two results. It only reads DATA_DIR. It
 * writes the extracted evaluation, about 200 MB for the English package, to
 * WORK_DIR.
 *
 * Without a capture, it compares each word with three overlays. A capture is a
 * JSON Lines file of `{"envelope", "body"}` rows. The script then uses the trust
 * rules and the judgments of the capture, and the roots of its view with the most
 * roots, in place of those in the evaluation. It compares each judged word and
 * each word that a trust rule names, and it adds overlays with private rules.
 */
import { spawn } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { parseArgs } from "node:util";
import { deserialize } from "node:v8";
import { gunzipSync } from "node:zlib";
import { decodeFrames } from "../apps/server/src/checkpoint-frames.ts";
import { Slices } from "../packages/service/src/event-loop.ts";

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    capture: { type: "string" },
    shards: { type: "string", default: "4" },
  },
});
const [dataDirectory, workDirectory] = positionals;
const shards = Number(flags.shards);
if (!dataDirectory || !workDirectory || !(shards >= 1))
  throw new Error(
    "Usage: personal-view-parity.ts DATA_DIR WORK_DIR [--capture EVENTS.jsonl] [--shards N]",
  );
mkdirSync(workDirectory, { recursive: true });
if (
  !relative(
    realpathSync(dataDirectory),
    realpathSync(workDirectory),
  ).startsWith("..")
)
  throw new Error("WORK_DIR must be outside DATA_DIR.");

const cache = join(dataDirectory, "evaluation-cache");
const files = readdirSync(cache).filter((name) => name.endsWith(".bin.gz"));
if (files.length !== 1)
  throw new Error(`Expected one cached evaluation, found ${files.length}.`);
const frames = gunzipSync(readFileSync(join(cache, files[0])));
const header = deserialize(frames.subarray(4, 4 + frames.readUInt32LE(0)));
const { core } = await decodeFrames(
  Readable.from([frames]),
  header.binding,
  new Slices(),
);
const checkpoint = JSON.parse(Buffer.from(core).toString());
const evaluation = checkpoint.evaluation;

type Scope = { kind: string; word: string; language: string };
type Rule = { actor: string; subject: string; scope: Scope; values: string[] };
const everything: Scope = { kind: "*", word: "*", language: "*" };
const isEverything = (scope: Scope) =>
  Object.values(scope).every((value) => value === "*");

if (flags.capture) {
  const rules = new Map<string, Rule>();
  const assignments = new Set(
    Object.values<any>(evaluation.publications).map((p) => p.assignment),
  );
  evaluation.judgments = {};
  evaluation.policy.roots = [];
  for (const line of readFileSync(flags.capture, "utf8").trim().split("\n")) {
    const { envelope, body } = JSON.parse(line);
    const { action, issuer } = envelope.header;
    evaluation.lifecycle.key_actor[issuer] = issuer;
    if (action.kind === "trust.set") {
      const { kind, word, language } = action.scope;
      const scope = { kind, word, language };
      rules.set(JSON.stringify([issuer, action.subject, scope]), {
        actor: issuer,
        subject: action.subject,
        scope,
        values: [action.value],
      });
    } else if (action.kind === "judgment.set") {
      const { target, value } = action;
      if (evaluation.publications[target] || assignments.has(target))
        (evaluation.judgments[target] ??= {})[issuer] = value;
    } else if (
      action.kind === "view.publish" &&
      body?.roots.length > evaluation.policy.roots.length
    )
      evaluation.policy.roots = body.roots;
  }
  evaluation.trust = [...rules.values()];
}

const trust: Rule[] = evaluation.trust;
const rulesOf = new Map<string, number>();
for (const { actor } of trust)
  rulesOf.set(actor, (rulesOf.get(actor) ?? 0) + 1);
// The reader has the most public rules. Without rules, any person will do.
const people = [...rulesOf].sort((a, b) => b[1] - a[1]).map(([key]) => key);
const reader =
  people[0] ?? Object.keys(evaluation.lifecycle.key_actor).sort()[0];
const one = { numerator: 1, denominator: 1 };
const overlay = (
  issuer: string | null,
  trust: object[] = [],
  changes: object = {},
) => ({
  version: 2,
  base_view: evaluation.selected_view,
  root_changes: issuer ? [{ identity: issuer, q: one }] : [],
  trust,
  blocked: [],
  work: null,
  public_shun_issuer: issuer,
  ...changes,
});
const privateRule = (
  issuer: string,
  subject: string,
  scope: Scope,
  value: string,
) => ({ issuer, subject, scope, value, weight: null });

const overlays: { label: string; overlay: object | null }[] = [
  { label: "site", overlay: null },
  { label: "anonymous", overlay: overlay(null) },
  { label: "reader", overlay: overlay(reader) },
];
if (flags.capture) {
  const outside = "ed25519:" + "f".repeat(64);
  const [, first, second, third] = people;
  overlays.push(
    {
      label: "root outside the graph",
      overlay: overlay(
        outside,
        [first, second, third]
          .sort()
          .map((subject) => privateRule(outside, subject, everything, "heed")),
      ),
    },
    {
      label: "private shun, block, and work",
      overlay: overlay(
        reader,
        [privateRule(reader, first, everything, "shun")],
        { blocked: [{ identity: second, scope: everything }], work: 5000 },
      ),
    },
  );
  // The broader rule has another value, so a private Clear of the narrow rule
  // changes what the actor gives the subject. A rule for all words shows most.
  const narrow = trust
    .filter(
      (rule) =>
        !isEverything(rule.scope) &&
        trust.some(
          (broad) =>
            isEverything(broad.scope) &&
            broad.actor === rule.actor &&
            broad.subject === rule.subject &&
            broad.values[0] !== rule.values[0],
        ),
    )
    .sort((a, b) => a.scope.word.length - b.scope.word.length)[0];
  if (!narrow)
    throw new Error("The capture has no narrow rule beside a broader rule.");
  const { actor, subject, scope } = narrow;
  overlays.push(
    { label: "issuer of the narrow rule", overlay: overlay(actor) },
    {
      label: "private clear of the narrow rule",
      overlay: overlay(actor, [privateRule(actor, subject, scope, "clear")]),
    },
  );
}

const words = new Set<string>();
for (const publication of Object.values<any>(evaluation.publications))
  if (
    !flags.capture ||
    evaluation.judgments[publication.id] ||
    evaluation.judgments[publication.assignment]
  )
    words.add(publication.word);
if (flags.capture)
  for (const { scope } of trust) if (scope.word !== "*") words.add(scope.word);

const input = (name: string, value: unknown) => {
  const path = join(workDirectory, name);
  writeFileSync(path, JSON.stringify(value));
  return path;
};
const inputs = [
  input("evaluation.json", evaluation),
  input("overlays.json", overlays),
  input("words.json", [...words].sort()),
];
const run = (args: string[]) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn("cargo", args, {
      cwd: new URL("..", import.meta.url),
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(output) : reject(new Error(`Exit code ${code}`)),
    );
  });
const example = [
  "--release",
  "--locked",
  "--quiet",
  "-p",
  "jvc-runtime",
  "--example",
  "personal_view_parity",
];
await run(["build", ...example]);
const results = await Promise.all(
  Array.from({ length: shards }, async (_, shard) =>
    JSON.parse(
      await run(["run", ...example, "--", ...inputs, `${shard}`, `${shards}`]),
    ),
  ),
);

const totals: Record<string, Record<string, number>> = {};
for (const result of results)
  for (const [label, counts] of Object.entries<Record<string, number>>(
    result.overlays,
  ))
    for (const [name, count] of Object.entries(counts)) {
      const row = (totals[label] ??= { compared: 0, different: 0 });
      row[name] = (row[name] ?? 0) + count;
    }
const different = results.flatMap((result) => result.different);
console.log(
  JSON.stringify(
    {
      words: words.size,
      trust_rules: trust.length,
      judged_targets: Object.keys(evaluation.judgments).length,
      base_bytes: results[0].base_bytes,
      largest_word_input_bytes: Math.max(
        ...results.map((result) => result.largest_word_input_bytes),
      ),
      overlays: totals,
      different: different.length,
      first_different: different.slice(0, 20),
    },
    null,
    2,
  ),
);
if (different.length) process.exitCode = 1;
