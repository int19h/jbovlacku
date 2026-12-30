import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contentHash, createEvent, identityFromSeed, initializeCore, rankWord, utf8 } from "../../core/src/index.ts";
import { canonical, type Carrier } from "../src/index.ts";
import { importDetailCapture, importSqlSnapshot } from "../src/sql.ts";
import { lockDataDirectory } from "../src/load-lock.ts";
import { readJournal } from "../src/storage.ts";
import { sampleDetails, writeDetailCapture } from "./fixtures/detail-capture.ts";

const execFileAsync = promisify(execFile);
const directories: string[] = [];
const seed = new Uint8Array(32).fill(42);
after(async () => {
  for (const path of directories)
    await rm(path, { recursive: true, force: true });
});
before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "jvc-cross-source-"));
  directories.push(root);
  const sourcePath = join(root, "source.sql"),
    manifestPath = join(root, "manifest.json"),
    output = join(root, "proposal");
  const bytes = await readFile(
    new URL("../fixtures/lensisku-sql-sample.sql", import.meta.url),
  );
  const manifest = JSON.parse(
    await readFile(
      new URL("../fixtures/lensisku-sql-sample.manifest.json", import.meta.url),
      "utf8",
    ),
  );
  await writeFile(sourcePath, bytes);
  await writeFile(manifestPath, canonical(manifest));
  const rows = sampleDetails(await readFile(new URL("../fixtures/lensisku-sample.json", import.meta.url))).slice(0, 1);
  rows[0].gloss_keywords = [{ word: "run", meaning: null }];
  rows[0].official_rafsi = "baj bajr";
  return { root, sourcePath, manifestPath, output, rows };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function runDetail(f: Fixture, options: Parameters<typeof writeDetailCapture>[2] = {}) {
  const run = (await readJournal(f.output))?.ledger_run;
  const manifestPath = await writeDetailCapture(f.root, f.rows, { run, ...options });
  return importDetailCapture({ ...f, manifestPath, seed, roots: [] });
}
async function command(f: Fixture, adapter: "detail" | "sql", pin?: number) {
  const seedPath = join(f.root, "seed");
  const rootsPath = join(f.root, "roots.json");
  await writeFile(seedPath, Buffer.from(seed).toString("hex"));
  await writeFile(rootsPath, "[]");
  const manifestPath = adapter === "detail"
    ? await writeDetailCapture(f.root, f.rows, { run: pin ?? (await readJournal(f.output))?.ledger_run })
    : f.manifestPath;
  const cli = adapter === "detail" ? "cli.ts" : "sql-cli.ts";
  return (nodeArgs: string[] = [], flags: string[] = []) => execFileAsync(process.execPath, [
    ...nodeArgs, "--import", "tsx", new URL(`../src/${cli}`, import.meta.url).pathname,
    ...(adapter === "sql" ? ["--source", f.sourcePath] : []),
    "--manifest", manifestPath, "--seed", seedPath, "--roots", rootsPath, "--output", f.output, "--sign", ...flags,
  ]).catch((error) => {
    if (error.signal) throw error;
    throw new Error(error.stderr.trim());
  });
}

async function stagedImports(withPlace = false) {
  const f = await fixture();
  if (withPlace) f.rows[0].place_keywords = [{ word: "run", meaning: null }];
  const original = f.rows[0];
  const sqlBytes = await readFile(f.sourcePath, "utf8");
  const sqlManifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
  let snapshots = 0;
  const run = async (adapter: "detail" | "sql") => {
    const output = JSON.parse((await (await command(f, adapter))()).stdout);
    return {
      report: output.report ?? output,
      estimate: output.size_estimate,
      entry: (await readJournal(f.output))!.entries["4"],
    };
  };
  const sqlCapture = async (
    transform: (source: string) => string,
    counts: Record<string, number>,
  ) => {
    const bytes = Buffer.from(transform(sqlBytes));
    f.sourcePath = join(f.root, `snapshot-${++snapshots}.sql`);
    await writeFile(f.sourcePath, bytes);
    await writeFile(f.manifestPath, canonical({
      ...sqlManifest, sha256: contentHash(bytes), bytes: bytes.length,
      expected_rows: { ...sqlManifest.expected_rows, ...counts },
    }));
    return run("sql");
  };
  return {
    detail: async (patch: Record<string, unknown> = {}) => {
      f.rows[0] = { ...original, ...patch };
      return run("detail");
    },
    sqlCapture,
    sql: (place: number, lang = 2) => sqlCapture(
      (source) => source
        .replace("4\t4\t0\r\n", `4\t4\t0\r\n4\t4\t${place}\r\n`)
        .replace("4\t2\trun", `4\t${lang}\trun`),
      { keywordmapping: 6 },
    ),
  };
}

test("both commands return to the first publication with learned SQL evidence after restart", async (t) => {
  for (const adapter of ["sql", "detail"] as const) {
    await t.test(adapter, async () => {
      const batches = await stagedImports(true);
      const first = (await batches.detail()).entry;
      const enriched = (await batches.sql(1)).entry;
      assert.equal(enriched.selected, first.selected);
      assert.deepEqual(enriched.observations.at(-1)!.source_values.time, { $source_number: "1046655416" });
      assert.equal(canonical(enriched.versions[0].carrier), canonical(first.versions[0].carrier));
      const changed = { definition: "A different text for the same word." };
      const revised = (await batches.detail(changed)).entry;
      assert.notEqual(revised.selected, first.selected);
      const returned = adapter === "sql" ? await batches.sql(1) : await batches.detail();
      assert.equal(returned.report.reverted, 1);
      if (adapter === "sql") assert.equal(returned.estimate.new_publication_count, 0);
      assert.equal(returned.entry.selected, first.selected);
      assert.deepEqual(returned.entry.baseline.place_keyword_indices, {
        known: [{ place: 1, word: "run", meaning: null }],
      });
      const moved = await batches.sql(2);
      assert.equal(moved.report.revised, 1);
      assert.equal(moved.estimate.new_publication_count, 1);
      assert.equal(moved.entry.versions.length, 3);
      assert.notEqual(moved.entry.selected, first.selected);
      assert.notEqual(moved.entry.selected, revised.selected);

      const backToRevision = await batches.detail(changed);
      assert.equal(backToRevision.entry.selected, revised.selected);
      const ambiguous = await batches.detail();
      assert.equal(ambiguous.entry.selected, revised.selected);
      assert.equal(ambiguous.entry.versions.length, 3);
      assert.deepEqual(ambiguous.entry.observations, backToRevision.entry.observations);
      assert.match(ambiguous.report.unresolved.find((row: { record: number }) => row.record === 4).reason, /multiple prior revisions/);
    });
  }
});

test("a gloss language learned by reuse still distinguishes a new SQL publication", async () => {
  const batches = await stagedImports(true);
  const first = (await batches.detail()).entry;
  assert.equal((await batches.sql(1)).entry.selected, first.selected);
  const changed = await batches.sql(1, 5);
  assert.equal(changed.report.revised, 1);
  assert.equal(changed.entry.versions.at(-1)!.carrier.body.glosses[0].language, "ru");
  assert.equal((await batches.sql(1)).entry.selected, first.selected);
});

test("SQL validates gloss language syntax without restricting numbered place evidence", async (t) => {
  const source = (tag: string, changed = false, place = 0) => (sql: string) => sql
    .replace("2\ten\tEnglish", `20\t${tag}\tAmerican English\tgli\tAmerican English\tLojban\t\\N\r\n2\ten\tEnglish`)
    .replace("4\t2\trun\t", "4\t20\trun\t")
    .replace("4\t4\t0\r\n", `4\t4\t${place}\r\n`)
    .replace("runs on surface", changed ? "runs along surface" : "runs on surface");
  await t.test("first import and repeat", async () => {
    const batches = await stagedImports();
    const bad = source("en_US");
    for (const expected of [3, 0]) {
      const result = await batches.sqlCapture(bad, { languages: 5 });
      assert.equal(result.estimate.new_publication_count, expected);
      assert.equal(result.report.added, expected);
      assert.equal(result.entry, undefined);
      assert.equal(result.report.unresolved[0].record, 4);
    }
  });
  await t.test("return and correction", async () => {
    const batches = await stagedImports();
    const other = source("en-US", true);
    const first = (await batches.sqlCapture(other, { languages: 5 })).entry;
    const second = (await batches.detail()).entry;
    const returned = (await batches.sqlCapture(other, { languages: 5 })).entry;
    assert.notEqual(second.selected, first.selected);
    assert.equal(returned.selected, first.selected);

    const failed = await batches.sqlCapture(source("en_US"), { languages: 5 });
    assert.equal(failed.estimate.new_publication_count, 0);
    assert.equal(failed.report.unresolved[0]?.record, 4);
    assert.deepEqual(failed.entry, returned);
    const fixed = await batches.sqlCapture(source("en-US"), { languages: 5 });
    assert.equal(fixed.estimate.new_publication_count, 0);
    assert.equal(fixed.report.reverted, 1);
    assert.equal(fixed.report.revised, 0);
    assert.equal(fixed.entry.selected, second.selected);
    assert.equal(fixed.entry.versions.length, 2);
  });
  await t.test("numbered place and definition edit", async () => {
    const batches = await stagedImports();
    const first = await batches.sqlCapture(source("en_US", false, 2), { languages: 5 });
    assert.equal(first.estimate.new_publication_count, 4);
    assert.equal(first.report.added, 4);
    assert.deepEqual(first.report.unresolved, []);
    assert.deepEqual(first.entry.versions[0].comparison.sqlKeywords?.values, [
      { place: 2, word: "run", meaning: null, language: "en_us" },
    ]);

    const edited = await batches.sqlCapture(source("en_US", true, 2), { languages: 5 });
    assert.equal(edited.estimate.new_publication_count, 1);
    assert.equal(edited.report.revised, 1);
    assert.deepEqual(edited.report.unresolved, []);
    assert.notEqual(edited.entry.selected, first.entry.selected);
    assert.equal(edited.entry.versions.length, 2);
  });
});

test("enabling the notice on an unchanged dump keeps publications with unknown rights", async () => {
  const f = await fixture();
  const sql = await command(f, "sql");
  const first = JSON.parse((await sql()).stdout);
  const repeated = JSON.parse((await sql([], ["--lensisku-public-domain"])).stdout);
  assert.equal(repeated.view, first.view);
  assert.equal(repeated.report.reused, 4);
  assert.equal(repeated.report.revised, 0);
  const journal = (await readJournal(f.output))!;
  for (const { versions } of Object.values(journal.entries)) {
    assert.equal(versions.length, 1);
    assert.equal(versions[0].carrier.body.license.expression, "unknown");
    assert.equal(versions[0].carrier.body.license.url, undefined);
  }
});

test("SQL refuses the notice option for a lookalike source before creating the output", async () => {
  const f = await fixture();
  const manifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
  await writeFile(f.manifestPath, canonical({ ...manifest, source: "https://lensisku.lojban.org.example" }));
  await assert.rejects((await command(f, "sql"))([], ["--lensisku-public-domain"]), /source identity/);
  await assert.rejects(stat(f.output), { code: "ENOENT" });
});

test("both proposed import views stop indirect influence from an actor shunned by the root", async (t) => {
  for (const adapter of ["detail", "sql"] as const) {
    await t.test(adapter, async () => {
      const f = await fixture();
      const root = new Uint8Array(32).fill(71), relay = new Uint8Array(32).fill(72), reviewer = new Uint8Array(32).fill(73);
      const roots = [{ identity: identityFromSeed(root), q: { numerator: 1, denominator: 1 } }];
      const result = adapter === "detail"
        ? await importDetailCapture({
            ...f, manifestPath: await writeDetailCapture(f.root, f.rows), seed, roots,
          })
        : await importSqlSnapshot({ ...f, seed, roots });
      const carriers: Carrier[] = (await readFile(join(f.output, "carriers.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      const view = JSON.parse(await readFile(join(f.output, "selected-view.json"), "utf8"));
      assert.equal(view.body.calculation, "simple-routes-shun-v1");
      assert.equal(view.body.work, 200_000);
      const target = carriers.find((carrier) => carrier.body.legacy?.record.id === 4 &&
        carrier.envelope.header.action.kind === "definition.publish")!;
      const scope = { kind: "*", word: "*", language: "*" };
      const rule = (from: Uint8Array, to: Uint8Array, value: string, nonce: string, previous: string[] = []) =>
        createEvent(from, previous, nonce.repeat(32), { kind: "trust.set", subject: identityFromSeed(to), scope, value }, null);
      const heed = rule(root, relay, "heed", "1");
      const next = rule(relay, reviewer, "heed", "2");
      const shun = rule(root, reviewer, "shun", "3", [heed.envelope.id]);
      const bless = createEvent(reviewer, [], "4".repeat(32), {
        kind: "judgment.set", target: target.envelope.id, value: "bless",
      }, null);
      const input = {
        events: [...carriers, heed, next, bless].map(({ envelope }) => canonical(envelope)),
        bodies: Object.fromEntries(carriers.map(({ envelope, body }) => [envelope.id, canonical(body)])),
        selected_view: view.envelope.id,
        import_selections: { [result.selection]: JSON.parse(await readFile(join(f.output, "import-selection.json"), "utf8")) },
      };
      const word = target.envelope.header.action.word as string;
      const total = (events: string[]) => rankWord({ ...input, events }, word).scores
        .find((score: { target: string }) => score.target === target.envelope.id).net;
      const zero = [{ numerator: "0", denominator: "1" }, { numerator: "0", denominator: "1" }];
      assert.notDeepEqual(total(input.events), zero);
      assert.deepEqual(total([...input.events, canonical(shun.envelope)]), zero);
    });
  }
});

test("both commands stop at a held import lock before planning or signing", async (t) => {
  for (const adapter of ["detail", "sql"] as const) {
    await t.test(adapter, async () => {
      const f = await fixture();
      const run = await command(f, adapter);
      await run();
      const release = await lockDataDirectory(f.output, "test holder");
      t.after(release);
      const guard = join(f.root, "locked-import.cjs");
      await writeFile(guard, `
        const { DatabaseSync } = require("node:sqlite");
        const crypto = require("node:crypto");
        require("node:sqlite").DatabaseSync = class extends DatabaseSync {
          constructor(path, ...args) {
            if (String(path).endsWith("/journal.sqlite"))
              throw new Error("The command opened the journal while another import held the lock.");
            super(path, ...args);
          }
        };
        const randomBytes = crypto.randomBytes;
        crypto.randomBytes = function (size, ...args) {
          if (size === 16) throw new Error("The command started signing while another import held the lock.");
          return randomBytes(size, ...args);
        };
        require("node:module").syncBuiltinESMExports();
      `);
      await assert.rejects(run(["--require", guard]), /in use by test holder/);
    });
  }
});

test("both commands roll back an interrupted SQLite write before reusing records", async (t) => {
  for (const adapter of ["detail", "sql"] as const) {
    await t.test(adapter, async () => {
      const f = await fixture();
      const run = await command(f, adapter);
      const first = JSON.parse((await run()).stdout);
      const carrierPath = join(f.output, "carriers.jsonl");
      const carriers = await readFile(carrierPath);
      const journal = join(f.output, "journal.sqlite");
      await assert.rejects(execFileAsync(process.execPath, ["-e", `
        const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
        db.exec("PRAGMA cache_size=2; BEGIN IMMEDIATE; UPDATE versions SET lexical=hex(zeroblob(1048576));");
        process.kill(process.pid, "SIGKILL");
      `, journal]), { signal: "SIGKILL" });
      const rollback = journal + "-journal";
      assert.equal((await readFile(rollback)).subarray(0, 8).toString("hex"), "d9d505f920a163d7");
      const repeated = JSON.parse((await run()).stdout);
      assert.equal(repeated.view, first.view);
      assert.equal(repeated.selection, first.selection);
      if (adapter === "detail") assert.deepEqual(repeated.report, first.report);
      else assert.equal(repeated.report.reused, 4);
      assert.deepEqual(await readFile(carrierPath), carriers);
      await assert.rejects(stat(rollback), { code: "ENOENT" });
    });
  }
});

test("both importers refuse old journals before writing", async (t) => {
  const cases: [string, { json?: string; mixed?: boolean; sql?: string }][] = [
    ["JSON journal", { json: "journal.json" }],
    ["interrupted JSON publication", { json: "journal.json.next" }],
    ["migrated JSON journal", { json: "journal.json.migrated" }],
    ["mixed journals", { json: "journal.json", mixed: true }],
    ["first SQL format", {
      sql: "UPDATE state SET value='jbovlacku-sql-import-journal-v1' WHERE key='format'",
    }],
    ["unsupported SQL format", {
      sql: "UPDATE state SET value='unsupported' WHERE key='format'",
    }],
    ["previous shared format", {
      sql: "UPDATE state SET value='jbovlacku-import-ledger-v3' WHERE key='format'",
    }],
    ["tables without format metadata", {
      sql: "DROP TABLE state",
    }],
  ];
  const refusal = {
    message: "The import journal uses an unsupported format, so start with a new output directory.",
  };
  for (const [name, form] of cases) {
    await t.test(name, async (formTest) => {
      const f = await fixture();
      await runDetail(f);
      const journal = await readJournal(f.output);
      if (form.json) {
        if (!form.mixed) {
          await rm(f.output, { recursive: true });
          await mkdir(f.output);
        }
        await writeFile(join(f.output, form.json), canonical(journal));
      }
      if (form.sql) {
        const db = new DatabaseSync(join(f.output, "journal.sqlite"));
        try {
          db.exec(form.sql);
        } finally {
          db.close();
        }
      }
      const snapshot = async () => {
        const paths = (await readdir(f.output, { recursive: true, withFileTypes: true }))
          .filter((entry) => !entry.name.startsWith(".node-data-lock."))
          .map((entry) => join(entry.parentPath, entry.name))
          .sort();
        return Promise.all(paths.map(async (path) => {
          const info = await stat(path);
          return [path, info.mtimeMs, info.isFile() ? await readFile(path) : null];
        }));
      };
      const before = await snapshot();
      const detailCli = await command(f, "detail", 0);
      const sql = { ...f, seed, roots: [] };
      for (const [entry, run] of [
        ["Journal reader", () => readJournal(f.output)],
        ["Detail command", detailCli],
        ["SQL importer", () => importSqlSnapshot(sql)],
        ["SQL proposal check", () => importSqlSnapshot({ ...sql, checkExisting: true })],
      ] as const) {
        await formTest.test(entry, async () => {
          await assert.rejects(run, refusal);
          assert.deepEqual(await snapshot(), before);
        });
      }
    });
  }
});

test("the list schedules reads using the last successful observation, including after failure", async () => {
  const f = await fixture();
  await importSqlSnapshot({ ...f, seed, roots: [] });
  const original = (await readJournal(f.output))!.entries["4"];
  f.rows[0].score = -100;
  f.rows[0].username = "List display name";
  const unchanged = await runDetail(f, { details: [] });
  assert.ok(!unchanged.report.unresolved.some(({ record }) => record === 4));
  assert.equal((await readJournal(f.output))!.entries["4"].observations.length, 1);
  f.rows[0] = { ...f.rows[0], time: f.rows[0].time - 1 };
  for (const details of [[], [{ id: 4, body: {}, status: 500 }],
    [{ id: 4, body: { ...f.rows[0], place_keywords: null } }],
    [{ id: 4, body: { ...f.rows[0], notes: "Different" } }]]) {
    const failed = await runDetail(f, { details });
    assert.deepEqual(failed.report.unresolved.filter(({ record }) => record === 4).length, 1);
    assert.deepEqual((await readJournal(f.output))!.entries["4"], original);
  }
  const recovered = await runDetail(f);
  const entry = (await readJournal(f.output))!.entries["4"];
  assert.equal(recovered.report.reused, 1);
  assert.equal(entry.selected, original.selected);
  assert.equal(entry.observations.length, 2);
  assert.equal(entry.observations.at(-1)!.extraction, "lensisku-detail-fidelity-v1");
  assert.ok(!(await runDetail(f, { details: [] })).report.unresolved.some(({ record }) => record === 4));
});

test("detail claims share the word's official set and incomplete siblings defer its change", async () => {
  const f = await fixture();
  f.rows.push({ ...f.rows[0], definitionid: 998, definition: "Another definition of bajra." });
  await runDetail(f);
  const start = (await readJournal(f.output))!;
  assert.equal(start.rafsi_claims!.length, 2);
  f.rows[0] = { ...f.rows[0], time: f.rows[0].time + 1, official_rafsi: "bajr" };
  f.rows[1] = { ...f.rows[1], official_rafsi: "bajr" };
  for (const details of [[{ id: 4, body: f.rows[0] }],
    [{ id: 4, body: f.rows[0] }, { id: 998, body: { ...f.rows[1], experimental_rafsi: undefined } }],
    [{ id: 4, body: f.rows[0] }, { id: 998, body: { ...f.rows[1], official_rafsi: "baj" } }]]) {
    const deferred = await runDetail(f, { details });
    assert.deepEqual(deferred.report.unresolved.map(({ record }) => record).sort(), [4, 998]);
    assert.deepEqual((await readJournal(f.output))!.entries, start.entries);
  }
  const complete = await runDetail(f);
  assert.equal(complete.report.revised, 2);
  assert.equal(complete.report.fidelity.official_rafsi_claims, 1);
  const end = (await readJournal(f.output))!;
  assert.deepEqual(end.rafsi_claims, start.rafsi_claims);
  f.rows.splice(1);
  assert.equal((await runDetail(f)).report.fidelity.official_rafsi_claims, 1);
});

test("complete details agree on official rafsi even when a sibling cannot be signed", async (t) => {
  for (const official of ["baj bajr", null]) {
    await t.test(official ?? "empty official set", async () => {
      const f = await fixture();
      f.rows.push({ ...f.rows[0], definitionid: 998, definition: "Another sense." });
      if (official) {
        for (const row of f.rows) row.official_rafsi = "bajr";
        await runDetail(f);
      }
      const before = (await readJournal(f.output))?.entries["998"];
      f.rows[0].definition = "A corrected definition.";
      for (const row of f.rows) {
        row.official_rafsi = official;
        row.time++;
      }
      f.rows[1].experimental_rafsi = "báj";
      const { report } = await runDetail(f);
      assert.equal(report.added + report.revised, 1);
      assert.equal(report.fidelity.official_rafsi_claims, official ? 2 : 0);
      assert.deepEqual(report.unresolved.map(({ record }) => record), [998]);
      assert.match(report.unresolved[0].reason, /Invalid experimental_rafsi/);
      const { entries } = (await readJournal(f.output))!;
      assert.equal(entries["4"].versions.at(-1)!.carrier.body.legacy.original.definition, f.rows[0].definition);
      assert.deepEqual(entries["998"], before);
      f.rows[1].experimental_rafsi = "baj";
      const retry = (await runDetail(f)).report;
      assert.equal(retry.added + retry.revised, 1);
      assert.deepEqual(retry.unresolved, []);
      assert.deepEqual((await readJournal(f.output))!.entries["4"], entries["4"]);
    });
  }
});

test("detail list rows can repeat across pages", async (t) => {
  for (const agrees of [true, false]) {
    await t.test(agrees ? "equal rows" : "contradicting rows", async () => {
      const f = await fixture();
      const row = f.rows[0];
      const duplicate = { ...row, definition: agrees ? row.definition : "Different text." };
      const { report } = await runDetail(f, { pages: [[row], [duplicate]] });
      assert.equal(report.added, agrees ? 1 : 0);
      assert.equal(report.duplicates, agrees ? 1 : 0);
      assert.deepEqual(report.conflicts, agrees ? [] : [4]);
      assert.deepEqual(report.unresolved.map(({ record }) => record), agrees ? [] : [4]);
    });
  }
});

test("detail rights are opt-in and stay on a reused event after restart", async () => {
  const f = await fixture();
  f.rows[0].user_id = 55;
  const first = JSON.parse((await (await command(f, "detail"))([], ["--lensisku-public-domain"])).stdout);
  const entry = (await readJournal(f.output))!.entries["4"];
  const signed = entry.versions[0].carrier;
  assert.equal(first.report.added, 1);
  assert.equal(signed.body.license.expression, "LicenseRef-Lensisku-Public-Domain");
  assert.equal(signed.body.legacy.attribution.author_account, null);
  assert.equal(signed.body.legacy.extraction, "lensisku-detail-fidelity-v1");
  assert.equal(Object.hasOwn(signed.body.legacy.original, "user_id"), false);
  const files = await readdir(join(f.output, "source-archive"));
  assert.ok(files.includes(`${signed.body.legacy.snapshot.slice(7)}.json`));
  const skipped = JSON.parse((await (await command(f, "detail"))()).stdout);
  assert.equal(skipped.report.rights_preserved, 1);
  assert.equal(skipped.report.added, 0);
  assert.match(skipped.report.notices.join("\n"), /Reused definitions keep their original rights/);
  f.rows[0].time++;
  const repeated = JSON.parse((await (await command(f, "detail"))()).stdout);
  assert.equal(repeated.report.rights_preserved, 1);
  assert.deepEqual((await readJournal(f.output))!.entries["4"].versions[0].carrier, signed);
  f.rows[0].definition = "An actual edit.";
  await runDetail(f);
  const changed = (await readJournal(f.output))!.entries["4"];
  assert.equal(changed.versions.at(-1)!.carrier.body.license.expression, "unknown");
  assert.deepEqual(changed.versions.at(-1)!.carrier.envelope.header.action.parents, [entry.selected]);

  const lookalike = await fixture();
  const manifestPath = await writeDetailCapture(lookalike.root, lookalike.rows, { source: "https://lensisku.lojban.org.example" });
  await assert.rejects(importDetailCapture({ ...lookalike, manifestPath, seed, roots: [], lensiskuPublicDomain: true }), /origin/);
  await assert.rejects(stat(lookalike.output), { code: "ENOENT" });
});

test("a detail capture pins the last commit and can recover an interrupted export", async () => {
  const f = await fixture();
  const first = await writeDetailCapture(f.root, f.rows);
  const options = { ...f, manifestPath: first, seed, roots: [] };
  await assert.rejects(importDetailCapture({ ...options, checkpoint: async (name) => {
    if (name === "journal-durable") throw new Error("Interrupted after commit");
  } }), /Interrupted after commit/);
  const retained = (await readJournal(f.output))!;
  assert.equal(retained.ledger_run, 1);
  const repaired = await importDetailCapture(options);
  assert.ok(repaired.view);
  assert.equal((await readJournal(f.output))!.ledger_run, 1);

  f.rows[0].definition = "A new detail after the interruption.";
  const stale = await writeDetailCapture(f.root, f.rows);
  await assert.rejects(importDetailCapture({ ...options, manifestPath: stale }), /stale journal run/);
  assert.equal((await runDetail(f)).report.revised, 1);
  assert.equal((await readJournal(f.output))!.ledger_run, 2);
});

test("both commands report selected and waiting IDs that a source omits", async () => {
  const f = await fixture();
  const initial = await runDetail(f);
  assert.equal(initial.report.added, 1);
  f.rows.push({ ...f.rows[0], definitionid: 998, definition: "Waiting." });
  const waiting = await runDetail(f, { details: [] });
  assert.deepEqual(waiting.report.unresolved.map(({ record }) => record), [998]);

  f.rows.length = 0;
  const missing = await runDetail(f, { details: [] });
  const failedPage = await runDetail(f, { details: [], listStatus: 500 });
  const source = (await readFile(f.sourcePath, "utf8")).replace(/^2\t4\t1\t4\t.*\r\n/m, "");
  const manifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
  await writeFile(f.sourcePath, source);
  await writeFile(f.manifestPath, canonical({
    ...manifest, sha256: contentHash(utf8(source)), bytes: Buffer.byteLength(source),
    expected_rows: { ...manifest.expected_rows, definitions: 3 },
  }));
  const sql = await importSqlSnapshot({ ...f, seed, roots: [] });
  for (const { report } of [missing, failedPage, sql]) {
    assert.equal(report.incomplete, true);
    assert.deepEqual(report.omitted, [4, 998]);
    assert.deepEqual(report.unresolved.filter(({ record }) => record !== null).map(({ record, reason }) => [record, reason]), [
      [4, "The definition is absent from this capture."],
      [998, "The definition is absent from this capture."],
    ]);
  }
});

test("both commands report a selected definition that leaves lexical scope", async () => {
  const batches = await stagedImports();
  const { entry } = await batches.detail();
  const details = await batches.detail({ type_name: "phrase" });
  const sql = await batches.sqlCapture(
    (source) => source.replace(/^1\tgismu\r$/m, "1\tphrase\r"),
    {},
  );
  for (const result of [details, sql]) {
    assert.equal(result.entry.selected, entry.selected);
    assert.deepEqual(result.report.unresolved.map(({ record, reason }: { record: number; reason: string }) => [record, reason]), [
      [4, "The definition is outside the lexical import."],
    ]);
    assert.equal(result.report.incomplete, true);
  }
  const fresh = await stagedImports();
  for (const result of [
    await fresh.detail({ type_name: "phrase" }),
    await fresh.sqlCapture((source) => source.replace(/^1\tgismu\r$/m, "1\tphrase\r"), {}),
  ]) assert.deepEqual(result.report.unresolved, []);
});

test("each command resumes after a stopped process", async (t) => {
  for (const adapter of ["detail", "sql"] as const)
    for (const signal of ["SIGINT", "SIGKILL"] as const)
      await t.test(`${adapter} ${signal}`, async () => {
        const f = await fixture();
        const run = await command(f, adapter);
        const fault = join(f.root, "stop-import.cjs");
        await writeFile(fault, `
          const fs = require("node:fs/promises");
          const name = ${JSON.stringify(signal === "SIGINT" ? "open" : "rename")};
          const original = fs[name];
          fs[name] = function (...args) {
            const path = String(args[0]);
            if (${signal === "SIGINT" ? 'path.endsWith("/carriers.jsonl.next")' : 'path.endsWith(".manifest.next")'}) {
              process.kill(process.pid, ${JSON.stringify(signal)});
              return new Promise(() => {});
            }
            return original.apply(this, args);
          };
          require("node:module").syncBuiltinESMExports();
        `);
        // Preserve the original child exit code so a missed injection cannot pass.
        await assert.rejects(run(["--require", fault]), { signal });
        const interrupted = await readJournal(f.output);
        assert.equal(interrupted?.ledger_run, signal === "SIGINT" ? 1 : 0);
        await run();
        const carriersPath = join(f.output, "carriers.jsonl");
        const recovered = await readFile(carriersPath);
        assert.equal((await readJournal(f.output))!.entries["4"].versions.length, 1);
        await run();
        assert.deepEqual(await readFile(carriersPath), recovered);
      });
});

test("detail fidelity preserves spelling, rafsi tokens, classification and place counts", async () => {
  const f = await fixture();
  const row = f.rows[0];
  const texts = [
    ["fully_converted", "$x_1$ goes."],
    ["partly_converted", "$x_1$ relates g_1"],
    ["blocked", "x_{1} + 2"],
    ["untouched", "x_{1}foo"],
    ["untouched", "x_{1}_"],
    ["untouched", "x_{1}0"],
  ] as const;
  f.rows = texts.map(([, definition], i) => ({
    ...row, definitionid: 9980 + i, valsiid: 8880 + i, definition,
    valsiword: i ? "bajra" : "már",
    type_name: i === 0 ? "cmevla" : i === 5 ? "source-specific-exotic-type" : "gismu",
    official_rafsi: "ba\u00a0j", experimental_rafsi: null,
  }));
  const { report } = await runDetail(f);
  assert.deepEqual(report.unresolved, []);
  for (const category of new Set(texts.map(([label]) => label)))
    assert.equal(report.fidelity.places[category], texts.filter(([label]) => label === category).length, category);
  const ledger = (await readJournal(f.output))!;
  const claim = ledger.rafsi_claims!.find((record) => record.body.legacy.record.id === 8880)!;
  const definition = ledger.entries["9980"].versions[0].carrier;
  assert.equal(claim.body.rafsi, "ba\u00a0j");
  assert.equal(claim.body.word.spelling, "mar");
  assert.equal(claim.body.legacy.original.valsiword, "már");
  assert.equal(definition.body.word.spelling, "már");
  assert.equal(claim.envelope.header.action.word, definition.envelope.header.action.word);
  assert.ok(JSON.parse(await readFile(join(f.output, "import-selection.json"), "utf8")).includes(claim.envelope.id));
  assert.match(report.notices.join("\n"), /9980: official_rafsi.*non-ASCII whitespace/);
  const unsupported = ledger.entries["9985"].versions[0].carrier.body;
  assert.equal(unsupported.classification.kind, "other");
  assert.ok(unsupported.legacy.limitations.includes("Source classification source-specific-exotic-type maps to other."));
});

test("official and experimental claim envelopes survive a switch in either direction", async (t) => {
  for (const first of ["detail", "sql"] as const)
    await t.test(first, async () => {
      const f = await fixture();
      f.rows[0].experimental_rafsi = "bra";
      const text = (await readFile(f.sourcePath, "utf8")).replace(/^2\t4\t1\t4\t.*\r$/m, (line) => {
        const columns = line.split("\t");
        columns[25] = "bra";
        return columns.join("\t");
      });
      await writeFile(f.sourcePath, text);
      const manifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
      await writeFile(f.manifestPath, canonical({ ...manifest, sha256: contentHash(utf8(text)), bytes: Buffer.byteLength(text) }));
      const sql = () => importSqlSnapshot({ ...f, seed, roots: [] });
      const detail = () => runDetail(f, { refresh: [4] });
      const claims = async () => (await readJournal(f.output))!.rafsi_claims!
        .filter(({ body }) => body.word.spelling === "bajra");
      if (first === "sql") await sql();
      else await detail();
      const prior = await claims();
      assert.deepEqual(prior.map(({ body }) => [body.legacy.record.kind, body.rafsi]).sort(), [
        ["definition", "bra"], ["word", "baj"], ["word", "bajr"],
      ]);
      if (first === "sql") await detail();
      else await sql();
      assert.deepEqual(await claims(), prior);
    });
});
