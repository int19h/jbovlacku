import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { contentHash, createEvent, identityFromSeed, initializeCore, rankWord, utf8 } from "../../core/src/index.ts";
import {
  canonical,
  importCapture,
  type CaptureManifest,
  type Carrier,
} from "../src/index.ts";
import { importSqlSnapshot } from "../src/sql.ts";
import { publishProposal, readJournal } from "../src/storage.ts";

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
  const captureBytes = await readFile(
    new URL("../fixtures/lensisku-sample.json", import.meta.url),
  );
  const rows = JSON.parse(captureBytes.toString()).definitions.slice(0, 1);
  const captureManifest: CaptureManifest = JSON.parse(
    await readFile(
      new URL("../fixtures/lensisku-sample.manifest.json", import.meta.url),
      "utf8",
    ),
  );
  const restBytes = utf8(JSON.stringify({ definitions: rows }));
  const restManifest = {
    ...captureManifest,
    expected_rows: 1,
    sha256: contentHash(restBytes),
  };
  return {
    root,
    sourcePath,
    manifestPath,
    output,
    restBytes,
    restManifest,
    rows,
  };
}
async function rest(
  f: Awaited<ReturnType<typeof fixture>>,
  bytes = f.restBytes,
  manifest = f.restManifest,
) {
  const result = importCapture({
    sourceBytes: bytes,
    manifest,
    seed,
    roots: [],
    journal: await readJournal(f.output),
  });
  await publishProposal(f.output, bytes, manifest, result);
  return result;
}

test("SQL then compatible REST share one source record and retained signed history", async () => {
  const f = await fixture();
  const sql = await importSqlSnapshot({ ...f, seed, roots: [] });
  const journal = await readJournal(f.output);
  assert.ok(journal, "REST must read the SQL ledger");
  const original = journal.entries["4"].selected;
  const result = await rest(f);
  assert.equal(result.report.added, 0);
  assert.equal(result.report.revised, 0);
  assert.equal(result.journal.entries["4"].selected, original);
  assert.equal(result.journal.entries["4"].versions.length, 1);
  assert.equal(result.journal.source, "https://lensisku.lojban.org");
  assert.ok(
    result.carriers.some((carrier) => carrier.envelope.id === sql.view),
  );
});

test("REST then SQL enrich one record without another publication", async () => {
  const f = await fixture();
  const first = await rest(f);
  const original = first.journal.entries["4"].selected;
  const sql = await importSqlSnapshot({ ...f, seed, roots: [] });
  const journal = (await readJournal(f.output))!;
  assert.equal(sql.report.added, 3);
  assert.equal(sql.report.revised, 0);
  assert.equal(journal.entries["4"].selected, original);
  assert.equal(journal.entries["4"].versions.length, 1);
  assert.ok("known" in journal.entries["4"].baseline.place_keyword_indices);
});

test("known REST edits parent the SQL publication and share the signed frontier", async () => {
  const f = await fixture();
  await importSqlSnapshot({ ...f, seed, roots: [] });
  const prior = (await readJournal(f.output))!;
  f.rows[0].definition = "A changed source definition.";
  const bytes = utf8(JSON.stringify({ definitions: f.rows }));
  const result = await rest(f, bytes, {
    ...f.restManifest,
    sha256: contentHash(bytes),
  });
  assert.equal(result.report.revised, 1);
  const carrier = result.journal.entries["4"].versions.at(-1)!.carrier;
  assert.deepEqual(carrier.envelope.header.action.parents, [
    prior.entries["4"].selected,
  ]);
  assert.deepEqual(carrier.envelope.header.previous, [prior.head]);
});

test("a stale REST proposal cannot replace a later shared ledger selection", async () => {
  const f = await fixture();
  await rest(f);
  const stale = importCapture({
    sourceBytes: f.restBytes,
    manifest: f.restManifest,
    seed,
    roots: [],
    journal: await readJournal(f.output),
  });
  await importSqlSnapshot({ ...f, seed, roots: [] });
  await assert.rejects(
    publishProposal(f.output, f.restBytes, f.restManifest, stale),
    /changed|stale/i,
  );
  assert.equal(Object.keys((await readJournal(f.output))!.entries).length, 4);
});

test("REST rejects a broken shared signed frontier", async () => {
  const f = await fixture();
  await rest(f);
  const db = new DatabaseSync(join(f.output, "journal.sqlite"));
  db.prepare("UPDATE state SET value=? WHERE key='head'").run(
    "jve1:" + "0".repeat(64),
  );
  db.close();
  await assert.rejects(readJournal(f.output), /head|frontier/i);
});

async function command(f: Awaited<ReturnType<typeof fixture>>, adapter: "rest" | "sql") {
  const seedPath = join(f.root, "seed");
  const rootsPath = join(f.root, "roots.json");
  const capturePath = join(f.root, "capture.json");
  const captureManifestPath = join(f.root, "capture-manifest.json");
  await writeFile(seedPath, Buffer.from(seed).toString("hex"));
  await writeFile(rootsPath, "[]");
  if (adapter === "rest") {
    await writeFile(capturePath, f.restBytes);
    await writeFile(captureManifestPath, canonical(f.restManifest));
  }
  const cli = adapter === "rest" ? "cli.ts" : "sql-cli.ts";
  return (nodeArgs: string[] = [], flags: string[] = []) => execFileAsync(process.execPath, [
    ...nodeArgs, "--import", "tsx", new URL(`../src/${cli}`, import.meta.url).pathname,
    "--source", adapter === "rest" ? capturePath : f.sourcePath,
    "--manifest", adapter === "rest" ? captureManifestPath : f.manifestPath,
    "--seed", seedPath, "--roots", rootsPath, "--output", f.output, "--sign", ...flags,
  ]).catch((error) => { throw new Error(error.stderr.trim()); });
}

async function stagedImports() {
  const f = await fixture();
  const sqlBytes = await readFile(f.sourcePath, "utf8");
  const sqlManifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
  let snapshots = 0;
  const run = async (adapter: "rest" | "sql") => {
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
    rest: async (patch: Record<string, unknown> = {}) => {
      f.restBytes = utf8(JSON.stringify({ definitions: [{ ...f.rows[0], ...patch }] }));
      f.restManifest = {
        ...f.restManifest,
        unavailable_fields: f.restManifest.unavailable_fields.filter((field) => !Object.hasOwn(patch, field)),
        sha256: contentHash(f.restBytes),
      };
      return run("rest");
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
  for (const adapter of ["sql", "rest"] as const) {
    await t.test(adapter, async () => {
      const batches = await stagedImports();
      const first = (await batches.rest()).entry;
      const enriched = (await batches.sql(1)).entry;
      assert.equal(enriched.selected, first.selected);
      assert.deepEqual(enriched.observations.at(-1)!.source_values, {
        valsiid: { $source_number: "4" },
        time: { $source_number: "1046655416" },
      });
      assert.equal(canonical(enriched.versions[0].carrier), canonical(first.versions[0].carrier));
      const changed = { definition: "A different text for the same word." };
      const revised = (await batches.rest(changed)).entry;
      assert.notEqual(revised.selected, first.selected);
      const returned = adapter === "sql" ? await batches.sql(1) : await batches.rest();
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

      const backToRevision = await batches.rest(changed);
      assert.equal(backToRevision.entry.selected, revised.selected);
      const ambiguous = await batches.rest();
      assert.equal(ambiguous.entry.selected, revised.selected);
      assert.equal(ambiguous.entry.versions.length, 3);
      assert.deepEqual(ambiguous.entry.observations, backToRevision.entry.observations);
      assert.match(ambiguous.report.unresolved.find((row: { record: number }) => row.record === 4).reason, /multiple prior revisions/);
    });
  }
});

test("a gloss language learned by reuse still distinguishes a new SQL publication", async () => {
  const batches = await stagedImports();
  const first = (await batches.rest()).entry;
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
    const second = (await batches.rest()).entry;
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

test("a REST row cannot teach notes that exceed the draft body limit", async () => {
  const batches = await stagedImports();
  const first = (await batches.rest({ notes: undefined })).entry;
  const invalid = await batches.rest({ notes: "x".repeat(256 * 1024) });
  assert.equal(invalid.report.unresolved[0]?.record, 4);
  assert.match(invalid.report.unresolved[0].reason, /256 KiB/);
  assert.deepEqual(invalid.entry, first);
  const fixed = await batches.rest({ notes: "A valid note." });
  assert.equal(fixed.entry.selected, first.selected);
  assert.deepEqual(fixed.entry.baseline.notes, { known: "A valid note." });
});

test("a failed row cannot supply comparison values or a revision parent", async () => {
  const batches = await stagedImports();
  const first = (await batches.sql(1)).entry;
  const failed = await batches.rest({
    definition: "This row fails.",
    gloss_keywords: [{ word: 42 }],
  });
  assert.equal(failed.report.unresolved[0].record, 4);
  assert.deepEqual(failed.entry, first);
  const badAuthor = await batches.rest({ user_id: 2 });
  assert.match(badAuthor.report.unresolved[0].reason, /author differs from the numeric capture filter/);
  assert.deepEqual(badAuthor.entry, first);
  const next = (await batches.rest({ definition: "A later valid text." })).entry;
  assert.equal(next.observations.length, first.observations.length + 1);
  assert.deepEqual(next.versions.at(-1)!.carrier.envelope.header.action.parents, [first.selected]);
});

test("a stress-only spelling change keeps the parent in the normalized word context", async () => {
  const batches = await stagedImports();
  const first = (await batches.rest({ type_name: "cmevla", valsiword: "alis" })).entry;
  const revised = (await batches.rest({ type_name: "cmevla", valsiword: "ális" })).entry;
  assert.notEqual(revised.selected, first.selected);
  assert.deepEqual(revised.versions.at(-1)!.carrier.envelope.header.action.parents, [first.selected]);
});

test("SQL archives the rights choice and keeps signed rights across restarts and adapters", async () => {
  const f = await fixture();
  const sql = await command(f, "sql");
  const list = await command(f, "rest");
  const run = async (on: boolean) =>
    JSON.parse((await sql([], on ? ["--lensisku-public-domain"] : [])).stdout);
  const journal = async () => (await readJournal(f.output))!;
  await run(true);
  const first = await journal();
  const entry = first.entries["4"];
  const signed = entry.versions[0].carrier;
  assert.equal(signed.body.license.expression, "LicenseRef-Lensisku-Public-Domain");
  assert.equal(signed.body.sources.filter((ref: { locator: string }) => ref.locator === "footer.publicDomainNotice").length, 1);
  for (const on of [false, true]) {
    const repeated = await run(on);
    assert.equal(repeated.report.reused, 4);
    assert.equal(repeated.report.rights_preserved, 4);
    assert.match(repeated.report.notices.join("\n"), /Reused definitions keep their original rights/);
    assert.equal((await journal()).entries["4"].selected, entry.selected);
  }
  await list();
  assert.equal((await journal()).entries["4"].selected, entry.selected);
  await run(false);
  assert.deepEqual((await journal()).entries["4"].versions[0].carrier, signed);
  const db = new DatabaseSync(join(f.output, "journal.sqlite"), { readOnly: true });
  const choices = db.prepare("SELECT manifest FROM batches ORDER BY run").all()
    .map(({ manifest }) => JSON.parse(manifest as string));
  db.close();
  assert.deepEqual(choices.map((manifest) => manifest.lensisku_public_domain), [true, false, true, undefined, false]);
  const archive = join(f.output, "source-archive");
  const files = (await readdir(archive)).filter((name) => name.endsWith(".manifest.json"));
  const archived = await Promise.all(files.map(async (name) => JSON.parse(await readFile(join(archive, name), "utf8"))));
  for (const flag of [true, false])
    assert.ok(archived.some((manifest) => manifest.lensisku_public_domain === flag &&
      manifest.notice_sha256 === "sha256:37a0c5e35f4b7b3f588a2c0ed6a9f850d45f38f76be08d6f7b74b12d78a89cde"));
  const text = f.rows[0].definition;
  f.restBytes = utf8(JSON.stringify({ definitions: [{ ...f.rows[0], definition: "A changed list text." }] }));
  f.restManifest.sha256 = contentHash(f.restBytes);
  await (await command(f, "rest"))();
  const changed = (await journal()).entries["4"].versions.at(-1)!;
  assert.equal(changed.carrier.body.license.expression, "unknown");
  assert.ok(!changed.carrier.body.sources.some((ref: { locator: string }) => ref.locator === "footer.publicDomainNotice"));
  assert.equal((await run(false)).report.reverted, 1);
  assert.equal((await journal()).entries["4"].selected, entry.selected);

  const newSql = Buffer.from((await readFile(f.sourcePath, "utf8")).replace(text, "A changed SQL text."));
  const sqlManifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
  f.sourcePath = join(f.root, "edited.sql");
  await writeFile(f.sourcePath, newSql);
  await writeFile(f.manifestPath, canonical({ ...sqlManifest, bytes: newSql.length, sha256: contentHash(newSql) }));
  assert.equal((await run(false)).report.revised, 1);
  assert.equal((await journal()).entries["4"].versions.at(-1)!.carrier.body.license.expression, "unknown");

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
  for (const adapter of ["rest", "sql"] as const) {
    await t.test(adapter, async () => {
      const f = await fixture();
      const root = new Uint8Array(32).fill(71), relay = new Uint8Array(32).fill(72), reviewer = new Uint8Array(32).fill(73);
      const roots = [{ identity: identityFromSeed(root), q: { numerator: 1, denominator: 1 } }];
      const result = adapter === "rest"
        ? await (async () => {
            const proposal = importCapture({ sourceBytes: f.restBytes, manifest: f.restManifest, seed, roots });
            await publishProposal(f.output, f.restBytes, f.restManifest, proposal);
            return { selection: proposal.selection.hash };
          })()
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
  for (const adapter of ["rest", "sql"] as const) {
    await t.test(adapter, async () => {
      const f = await fixture();
      const run = await command(f, adapter);
      await run();
      const lock = join(f.output, ".import-lock");
      await mkdir(lock);
      const guard = join(f.root, "locked-import.cjs");
      await writeFile(guard, `
        const { DatabaseSync } = require("node:sqlite");
        const crypto = require("node:crypto");
        const prepare = DatabaseSync.prototype.prepare;
        DatabaseSync.prototype.prepare = function (sql) {
          if (sql.includes("FROM sqlite_schema") || sql === "SELECT value FROM state WHERE key='format'")
            return prepare.call(this, sql);
          throw new Error("The command read journal contents while another import held the lock.");
        };
        const randomBytes = crypto.randomBytes;
        crypto.randomBytes = function (size, ...args) {
          if (size === 16) throw new Error("The command started signing while another import held the lock.");
          return randomBytes(size, ...args);
        };
        require("node:module").syncBuiltinESMExports();
      `);
      await assert.rejects(run(["--require", guard]), {
        message: "The output directory is locked. Settle the prior import before another run.",
      });
    });
  }
});

test("both commands roll back an interrupted SQLite write before reusing records", async (t) => {
  for (const adapter of ["rest", "sql"] as const) {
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
      assert.equal(adapter === "rest" ? repeated.reused : repeated.report.reused, adapter === "rest" ? 1 : 4);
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
      sql: "UPDATE state SET value='jbovlacku-import-ledger-v2' WHERE key='format'",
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
      const result = await rest(f);
      if (form.json) {
        if (!form.mixed) {
          await rm(f.output, { recursive: true });
          await mkdir(f.output);
        }
        await writeFile(join(f.output, form.json), canonical(result.journal));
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
          .map((entry) => join(entry.parentPath, entry.name))
          .sort();
        return Promise.all([f.output, ...paths].map(async (path) => {
          const info = await stat(path);
          return [path, info.mtimeMs, info.isFile() ? await readFile(path) : null];
        }));
      };
      const before = await snapshot();
      const restCli = await command(f, "rest");
      const sql = { ...f, seed, roots: [] };
      for (const [entry, run] of [
        ["REST reader", () => readJournal(f.output)],
        ["REST publisher", () => publishProposal(f.output, f.restBytes, f.restManifest, result)],
        ["REST command", restCli],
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

test("repeat persisted REST runs retain separate observations and original batches", async () => {
  const f = await fixture();
  await rest(f);
  await rest(f);
  const stored = (await readJournal(f.output))!;
  assert.equal(stored.entries["4"].observations.length, 2);
  assert.equal(stored.entries["4"].observations[1].disposition, "reused");
  const db = new DatabaseSync(join(f.output, "journal.sqlite"), {
    readOnly: true,
  });
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM batches").get()!.count,
    2,
  );
  assert.deepEqual(
    db
      .prepare("SELECT disposition FROM observations ORDER BY run")
      .all()
      .map((row) => row.disposition),
    ["added", "reused"],
  );
  db.close();
});

test("the shared ledger rejects retained events with a missing predecessor", async () => {
  const f = await fixture();
  await rest(f);
  const db = new DatabaseSync(join(f.output, "journal.sqlite"));
  db.prepare("DELETE FROM versions WHERE record=4").run();
  db.close();
  await assert.rejects(readJournal(f.output), /predecessor/);
});

test("a later observation invalidates stale proposals even when the signed head stays unchanged", async () => {
  const f = await fixture();
  await rest(f);
  const prior = (await readJournal(f.output))!;
  const stale = importCapture({
    sourceBytes: f.restBytes,
    manifest: f.restManifest,
    seed,
    roots: [],
    journal: prior,
  });
  await rest(f);
  assert.equal((await readJournal(f.output))!.head, prior.head);
  await assert.rejects(
    publishProposal(f.output, f.restBytes, f.restManifest, stale),
    /changed.*stale|stale.*changed/i,
  );
  assert.equal(
    (await readJournal(f.output))!.entries["4"].observations.length,
    2,
  );
});

test("a new REST revision leaves SQL-only index evidence unknown in its own body and observation", async () => {
  const f = await fixture();
  await importSqlSnapshot({ ...f, seed, roots: [] });
  f.rows[0].definition = "New REST source text with no index evidence.";
  const bytes = utf8(JSON.stringify({ definitions: f.rows }));
  const result = await rest(f, bytes, {
    ...f.restManifest,
    sha256: contentHash(bytes),
  });
  const entry = result.journal.entries["4"],
    latest = entry.versions.at(-1)!;
  assert.deepEqual(latest.lexical.place_keyword_indices, { unknown: true });
  assert.equal(
    entry.observations.at(-1)!.coverage.includes("place_keyword_indices"),
    false,
  );
  assert.equal(
    Object.hasOwn(latest.carrier.body.legacy.original, "keywordmapping"),
    false,
  );
});

test("REST revisions return to the latest retained parent in the same context", async () => {
  const f = await fixture();
  const first = await rest(f);
  f.rows[0].valsiword = "cadzu";
  let bytes = utf8(JSON.stringify({ definitions: f.rows }));
  await rest(f, bytes, { ...f.restManifest, sha256: contentHash(bytes) });
  f.rows[0].valsiword = "bajra";
  f.rows[0].definition = "A changed definition in the original word context.";
  bytes = utf8(JSON.stringify({ definitions: f.rows }));
  const final = await rest(f, bytes, {
    ...f.restManifest,
    sha256: contentHash(bytes),
  });
  assert.deepEqual(
    final.journal.entries["4"].versions.at(-1)!.carrier.envelope.header.action
      .parents,
    [first.journal.entries["4"].selected],
  );
});

test("a context return parents the latest observed reversion instead of the last created version", async () => {
  const f = await fixture();
  const first = await rest(f);
  const originalText = f.rows[0].definition;
  const change = async (text: string, word = "bajra") => {
    f.rows[0].definition = text;
    f.rows[0].valsiword = word;
    const bytes = utf8(JSON.stringify({ definitions: f.rows }));
    return rest(f, bytes, { ...f.restManifest, sha256: contentHash(bytes) });
  };
  await change("An intermediate version.");
  await change(originalText);
  await change("A version in another word context.", "cadzu");
  const result = await change(
    "A new version after returning to the first context.",
  );
  assert.deepEqual(
    result.journal.entries["4"].versions.at(-1)!.carrier.envelope.header.action
      .parents,
    [first.journal.entries["4"].selected],
  );
});

test("known REST gloss words without per-keyword languages do not invent a SQL language revision", async () => {
  const f = await fixture();
  f.rows[0].gloss_keywords = [{ word: "run", meaning: null }];
  const bytes = utf8(JSON.stringify({ definitions: f.rows }));
  const manifest = {
    ...f.restManifest,
    sha256: contentHash(bytes),
    unavailable_fields: f.restManifest.unavailable_fields.filter(
      (field) => field !== "gloss_keywords",
    ),
  };
  const first = await rest(f, bytes, manifest);
  const sql = await importSqlSnapshot({ ...f, seed, roots: [] });
  assert.equal(sql.report.revised, 0);
  assert.equal(
    (await readJournal(f.output))!.entries["4"].selected,
    first.journal.entries["4"].selected,
  );
});

test("observation lookups use a record-first index on fresh and reopened ledgers", async () => {
  const f = await fixture();
  const result = await rest(f);
  const { openLedger } = await import("../src/ledger.ts");
  let db = new DatabaseSync(join(f.output, "journal.sqlite"));
  const plans = () =>
    [
      "SELECT * FROM observations WHERE record=? ORDER BY run",
      "SELECT observations.*,observation_details.details FROM observations LEFT JOIN observation_details USING(run,record) WHERE record=? ORDER BY run",
      "SELECT event FROM observations WHERE record=? ORDER BY run DESC",
    ].map((sql) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(4)
        .map((row) => row.detail)
        .join("\n"),
    );
  assert.deepEqual(
    db
      .prepare("PRAGMA index_info(observations_record)")
      .all()
      .map((row) => row.name),
    ["record", "run"],
  );
  for (const plan of plans())
    assert.match(
      plan,
      /SEARCH observations USING (?:COVERING )?INDEX observations_record/,
    );
  db.exec("DROP INDEX observations_record");
  db.close();
  db = openLedger(
    join(f.output, "journal.sqlite"),
    result.journal.source,
    result.journal.importer,
  );
  for (const plan of plans())
    assert.match(
      plan,
      /SEARCH observations USING (?:COVERING )?INDEX observations_record/,
    );
  db.close();
});

test("REST commits count retained observations in one grouped query", async (context) => {
  const f = await fixture();
  await rest(f);
  const result = importCapture({
    sourceBytes: f.restBytes,
    manifest: f.restManifest,
    seed,
    roots: [],
    journal: await readJournal(f.output),
  });
  const queries: string[] = [];
  const original = DatabaseSync.prototype.prepare;
  context.mock.method(
    DatabaseSync.prototype,
    "prepare",
    function (this: DatabaseSync, sql: string) {
      queries.push(sql);
      return original.call(this, sql);
    },
  );
  await publishProposal(f.output, f.restBytes, f.restManifest, result);
  assert.equal(
    queries.filter((sql) =>
      /SELECT COUNT\(\*\).*FROM observations WHERE record/i.test(sql),
    ).length,
    0,
  );
  assert.equal(
    queries.filter((sql) => /FROM observations GROUP BY record/i.test(sql))
      .length,
    1,
  );
});

test("new REST observations reference the exact archive instead of copying derived viewer values", async () => {
  const f = await fixture();
  f.rows[0].embedding = [0.1, 0.2];
  f.rows[0].user_vote = 1;
  const bytes = utf8(JSON.stringify({ definitions: f.rows }));
  const manifest = { ...f.restManifest, sha256: contentHash(bytes) };
  const result = await rest(f, bytes, manifest);
  const observation = (await readJournal(f.output))!.entries[
    "4"
  ].observations.at(-1)!;
  assert.deepEqual(observation.original, {
    archive: manifest.sha256,
    locator: "definitions/definitionid=4",
  });
  assert.equal(observation.extraction, "lensisku-list-fidelity-v3");
  assert.deepEqual(
    await readFile(
      join(f.output, "source-archive", `${manifest.sha256.slice(7)}.json`),
    ),
    Buffer.from(bytes),
  );
  assert.equal(
    Object.hasOwn(
      result.journal.entries["4"].versions[0].carrier.body.legacy.original,
      "embedding",
    ),
    false,
  );
});

test("REST and SQL rafsi retain separate evidence through a shared journal", async () => {
  const f = await fixture();
  const sql = await importSqlSnapshot({ ...f, seed, roots: [] });
  const before = (await readJournal(f.output))!;
  const wordClaims = before.rafsi_claims!.filter(
    (item) => item.body.rafsi === "baj",
  );
  assert.equal(wordClaims.length, 1);
  f.rows[0].official_rafsi = "baj";
  const bytes = utf8(JSON.stringify({ definitions: f.rows }));
  const result = await rest(f, bytes, {
    ...f.restManifest,
    sha256: contentHash(bytes),
    unavailable_fields: f.restManifest.unavailable_fields.filter(
      (field) => field !== "official_rafsi",
    ),
  });
  const claims = result.journal.rafsi_claims!.filter(
    (item) => item.body.rafsi === "baj",
  );
  assert.equal(claims.length, 2);
  assert.deepEqual(
    new Set(claims.map((item) => item.body.legacy.record.kind)),
    new Set(["word", "definition"]),
  );
  assert.equal(
    claims[0].envelope.header.action.assignment,
    claims[1].envelope.header.action.assignment,
  );
  assert.notEqual(claims[0].body.legacy.locator, claims[1].body.legacy.locator);
  assert.ok(
    result.carriers.some(
      (item) => canonical(item) === canonical(wordClaims[0]),
    ),
  );
  const repeated = await importSqlSnapshot({ ...f, seed, roots: [] });
  const after = (await readJournal(f.output))!;
  for (const claim of claims)
    assert.ok(
      after.rafsi_claims!.some((item) => canonical(item) === canonical(claim)),
    );
  assert.ok(repeated.report.fidelity.official_rafsi_claims > 0);
  assert.ok(sql.report.fidelity.official_rafsi_claims > 0);
});

test("SQL claim planning includes retained upgrade selections and excludes replaced ones", async () => {
  for (const scenario of ["absent", "replaced", "invalid"]) {
    const f = await fixture();
    f.rows[0].official_rafsi = "baj bajr";
    const bytes = utf8(JSON.stringify({ definitions: f.rows }));
    const manifest = { ...f.restManifest, sha256: contentHash(bytes) };
    const legacy = importCapture({
      sourceBytes: bytes,
      manifest,
      seed,
      roots: [],
    });
    // Earlier journals kept known rafsi without separate claim publications.
    const entry = legacy.journal.entries["4"];
    entry.baseline.official_rafsi = entry.versions[0].lexical.official_rafsi = {
      known: ["baj", "bajr"],
    };
    entry.versions[0].digest = contentHash(
      utf8(canonical(entry.versions[0].lexical)),
    );
    await publishProposal(f.output, bytes, manifest, legacy);
    const before = (await readJournal(f.output))!;
    assert.equal(before.rafsi_claims?.length ?? 0, 0);
    let inDefinitions = false;
    let sql = (await readFile(f.sourcePath, "utf8"))
      .split("\r\n")
      .filter((line) => {
        if (line.startsWith("COPY "))
          inDefinitions = line.startsWith("COPY public.definitions ");
        if (line === "\\.") inDefinitions = false;
        return (
          scenario !== "absent" || !inDefinitions || line.split("\t")[3] !== "4"
        );
      })
      .map((line) => {
        if (line.startsWith("COPY "))
          inDefinitions = line.startsWith("COPY public.definitions ");
        if (line === "\\.") inDefinitions = false;
        if (
          scenario === "invalid" &&
          inDefinitions &&
          line.split("\t")[3] === "4"
        ) {
          const fields = line.split("\t");
          fields[25] = "már";
          return fields.join("\t");
        }
        return line;
      })
      .join("\r\n");
    if (scenario === "replaced") sql = sql.replace("\tbaj bajr\t", "\tbaj\t");
    const source = Buffer.from(sql);
    const sqlManifest = JSON.parse(await readFile(f.manifestPath, "utf8"));
    sqlManifest.sha256 = contentHash(source);
    sqlManifest.bytes = source.length;
    if (scenario === "absent") sqlManifest.expected_rows.definitions = 3;
    await writeFile(f.sourcePath, source);
    await writeFile(f.manifestPath, canonical(sqlManifest));
    const result = await importSqlSnapshot({ ...f, seed, roots: [] });
    const after = (await readJournal(f.output))!;
    const growth =
      after.rafsi_claims!.length - (before.rafsi_claims?.length ?? 0);
    assert.equal(growth, scenario === "replaced" ? 4 : 5, scenario);
    assert.equal(result.size_estimate.new_rafsi_claim_count, growth, scenario);
    assert.equal(
      result.size_estimate.new_publication_count,
      result.report.added + result.report.revised,
      scenario,
    );
    if (scenario === "absent") assert.equal(result.report.unresolved.length, 0);
    if (scenario === "invalid")
      assert.deepEqual(
        result.report.unresolved.map((issue) => issue.record),
        [4],
      );
    const repeated = await importSqlSnapshot({ ...f, seed, roots: [] });
    assert.equal(repeated.size_estimate.new_rafsi_claim_count, 0);
    assert.equal(
      (await readJournal(f.output))!.rafsi_claims!.length,
      after.rafsi_claims!.length,
    );
  }
});
