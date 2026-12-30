import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  createEvent,
  identityFromSeed,
  initializeCore,
  signHeader,
  utf8,
  wordId,
  type Header,
} from "../../../packages/core/src/index.ts";
import {
  importCapture,
  type CaptureManifest,
} from "../../../packages/importer/src/index.ts";
import { loadImportProposal } from "../../../packages/importer/src/load.ts";
import { readLoadedView } from "../../../packages/importer/src/load-config.ts";
import { lockDataDirectory } from "../../../packages/importer/src/load-lock.ts";
import { publishProposal } from "../../../packages/importer/src/storage.ts";
import {
  AssistanceService,
  type AssistanceBudgetSnapshot,
} from "../../../packages/service/src/assistance.ts";
import { submissionDigest } from "../../../packages/service/src/submissions.ts";
import {
  directory as makeDirectory,
  openRecent,
  submissionRows,
  viewBody,
  Writer,
} from "../../../packages/service/test/fixtures/recent-harness.ts";
import { startedRead } from "../../../packages/service/test/fixtures/started-read.ts";
import { archiveLine, ArchiveError, readArchive } from "../src/archive.ts";
import { SqliteAssistanceBudgetStore } from "../src/assistance.ts";
import { createBackup } from "../src/capture.ts";
import {
  ARCHIVED_POLICY_FILE,
  NOT_RESTORED,
  restoreArchive,
} from "../src/restore.ts";

const root = resolve(import.meta.dirname, "../../..");
const author = new Uint8Array(32).fill(71);
const curator = new Uint8Array(32).fill(73);
const refusedKey = (digit: string) => ({
  key: `ed25519:${digit.repeat(64)}`,
  reason: "PRIVATE REASON",
  since: "2026-12-27T10:00:00Z",
});
const policyText = (keys: unknown[], writes = "open") =>
  JSON.stringify({ version: 1, writes, refused_keys: keys });
const hour = 3_600_000;
/** Settled, running and expiring charges, all relative to one clock. */
const ledger = (now: number): AssistanceBudgetSnapshot => ({
  version: 3,
  networkHashKey: "ab".repeat(32),
  days: [{ day: Math.floor(now / (24 * hour)) - 2, settledUsd: 1.25 }],
  entries: [
    ["settled", now - hour, 0.5, 0.2, false],
    ["active", now - 1000, 0.75, 0, true],
    ["expiring", now - 25 * hour, 0.5, 0.3, false],
  ].map(([id, at, reservedUsd, settledUsd, active]) => ({
    id,
    at,
    reservedUsd,
    settledUsd,
    active,
    networkHashes: ["cd".repeat(32)],
    deadline: (at as number) + 60_000,
    costKnown: !active,
  })) as AssistanceBudgetSnapshot["entries"],
});

before(async () => {
  await initializeCore(
    await readFile(join(root, "packages/core/generated/jvc_runtime_bg.wasm")),
  );
});

async function scratch(context: TestContext) {
  const path = await makeDirectory("jvc-backup-");
  context.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function writeProposal(proposal: string, nonce?: string) {
  const fixtures = join(root, "packages/importer/fixtures");
  const source = await readFile(join(fixtures, "lensisku-sample.json"));
  const manifest: CaptureManifest = JSON.parse(
    await readFile(join(fixtures, "lensisku-sample.manifest.json"), "utf8"),
  );
  const imported = importCapture({
    sourceBytes: source,
    manifest,
    seed: new Uint8Array(32).fill(nonce ? 43 : 42),
    roots: [],
  });
  await publishProposal(proposal, source, manifest, imported);
}

/** An imported dictionary with public writes, a policy and a ledger. */
async function sourceDirectory(context: TestContext) {
  const work = await scratch(context);
  const directory = join(work, "source");
  await writeProposal(join(work, "proposal"));
  const loaded = await loadImportProposal({
    proposal: join(work, "proposal"),
    directory,
    stateTraversalLimit: 2_000_000,
  });
  const clock = { value: 60_000 };
  const open = (path = directory, serverId = "source-node") => {
    const opened = openRecent(path, () => clock.value, {
      serverId,
      extra: { selectedView: loaded.view },
    });
    context.after(() => opened.coordinator.close());
    return opened;
  };
  await writeFile(
    join(directory, "local-policy.json"),
    policyText([refusedKey("1"), refusedKey("2")], "open"),
  );
  const spending = new SqliteAssistanceBudgetStore(
    join(directory, "assistance-spending.sqlite"),
  );
  await spending.save(ledger(Date.now()));
  spending.close();
  return { work, directory, loaded, clock, open, writer: new Writer(clock) };
}

type Line = Record<string, any>;
const linesOf = (archive: string): Line[] =>
  gunzipSync(readFileSync(archive))
    .toString()
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));
/** Write lines with a new content digest, so that only an inner check can fail. */
async function writeLines(path: string, lines: Line[]) {
  const body = lines.slice(0, -1).map(archiveLine).join("");
  const digest = createHash("sha256").update(body).digest("hex");
  const end = { ...lines.at(-1)!, ...(lines.at(-1)!.digest ? { digest } : {}) };
  await writeFile(path, gzipSync(body + archiveLine(end), { level: 1 }));
}

async function answers(
  service: ReturnType<typeof openRecent>["service"],
  paths: string[],
) {
  const result: unknown[] = [];
  for (const path of paths) {
    const response = await startedRead(() =>
      service.fetch(new Request(`http://localhost${path}`)),
    );
    assert.equal(response.status, 200, `${path} ${await response.clone().text()}`);
    result.push(await response.json());
  }
  return result;
}

async function rejectsAlike(archive: string, check: string, work: string) {
  await assert.rejects(
    () => readArchive(archive),
    (error: unknown) => {
      assert.ok(error instanceof ArchiveError, String(error));
      assert.equal(error.check, check);
      assert.doesNotMatch(error.message, /PRIVATE/);
      return true;
    },
  );
  const destination = join(work, "refused");
  const tree = `${destination}.restore-incomplete`;
  await assert.rejects(
    () => restoreArchive(archive, destination),
    (error: Error) => {
      assert.equal((error.cause as ArchiveError).check, check);
      assert.match(error.message, /^The archive is damaged or has another version/);
      assert.ok(error.message.includes(`The incomplete directory ${tree} remains`));
      return true;
    },
  );
  assert.equal(existsSync(destination), false);
  await rm(tree, { recursive: true });
}

test("B8 and B9: a backup across a write restores the exact dictionary under another server name", async (context) => {
  const { work, directory, clock, open, writer, loaded } =
    await sourceDirectory(context);
  const source = open();
  const variants = JSON.parse(
    await readFile(
      join(root, "packages/service/test/fixtures/signature-variants.json"),
      "utf8",
    ),
  );
  await writer.post(source.service, variants[1]);
  await writer.post(source.service, variants[0], 60_000, 200);
  const hidden = writer.define(author, "jbovlackub8hidaa", "hidden place");
  await writer.post(
    source.service,
    { envelope: hidden.envelope, body: null },
    70_000,
  );
  const first = writer.define(author, "jbovlackub8onaa", "shared place");
  await writer.post(source.service, { envelope: first.envelope, body: null });
  // The same body under another key arrives later and fills the first record.
  const second = writer.define(curator, "jbovlackub8onaa", "shared place");
  await writer.post(source.service, second, 50_000);
  const retired = writer.define(author, "jbovlackub8retaa", "retired place");
  await writer.post(source.service, retired, 60_000);
  await writer.post(
    source.service,
    writer.sign(author, {
      kind: "status.set",
      target: retired.envelope.id,
      value: "deprecated",
    }),
  );
  // The archive is text with lines, and these two characters can end a line.
  const separators = "first\u2028second\u2029third";
  const split = writer.define(author, "jbovlackub8lainaa", separators);
  await writer.post(source.service, split);
  for (let index = 0; index < 22; index++)
    await writer.post(
      source.service,
      writer.define(author, `jbovlacku${index.toString(36).padStart(4, "0")}`, `place ${index}`),
    );
  const paths = [
    "/api/v1/manifest",
    "/api/v1/recent",
    "/api/v1/recent?retired=1",
    "/api/v1/search?q=place&language=en",
    `/api/v1/words/${wordId({ language: "jbo", spelling: "jbovlackub8onaa" })}`,
  ];
  const expected = await answers(source.service, paths);
  const rows = submissionRows(source.path);
  const state = structuredClone(await source.coordinator.load());

  const archive = join(work, "one.backup");
  const crossing = writer.define(author, "jbovlackub8newaa", "crossing place");
  const saved = await createBackup(directory, archive, {}, async (step) => {
    if (step === "captured") await writer.post(source.service, crossing);
  });
  assert.equal(submissionRows(source.path).length, rows.length + 1);
  assert.equal((await stat(archive)).mode & 0o777, 0o600);
  assert.equal(existsSync(`${archive}.partial`), false);
  assert.equal(saved.snapshot, state.snapshot);
  assert.equal(saved.manifest.events.count, Object.keys(state.events).length);
  assert.equal(saved.submissions.count, rows.length);
  assert.ok(saved.manifest.bodies.count < saved.manifest.events.count);
  assert.deepEqual(await readArchive(archive), saved);

  // Another order of the archive's input cannot matter: records come by ID.
  const order = linesOf(archive).filter((line) => line.envelope);
  assert.ok(order.some((line, index) => index && line.position < order[index - 1].position));
  assert.ok(order.some((line) => line.body === true));

  const destination = join(work, "restored");
  const result = await restoreArchive(archive, destination);
  assert.equal(result.content.digest, saved.digest);
  assert.equal(existsSync(`${destination}.restore-incomplete`), false);
  const restored = open(destination, "restored-node");
  const copy = await restored.coordinator.load();
  assert.deepEqual(copy.events, state.events);
  assert.deepEqual(copy.journal, state.journal);
  assert.deepEqual(copy.selections, state.selections);
  assert.deepEqual(submissionRows(restored.path), rows);
  const text = await restored.objects.get(copy.events[split.envelope.id].body_hash!);
  assert.ok(Buffer.from(text!).toString().includes(separators));
  const strip = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (key, item) =>
        ["revision", "server", "accepted_cursor", "materialized_cursor"].includes(key) ? undefined : item,
      ),
    );
  assert.deepEqual(strip(await answers(restored.service, paths)), strip(expected));

  // A body that arrives now appears at the original place.
  await writer.post(restored.service, hidden, 90_000, 200);
  assert.deepEqual(submissionRows(restored.path), rows);
  const later = writer.define(author, "jbovlackub8extaa", "later place");
  await writer.post(restored.service, later, 95_000);
  assert.deepEqual(submissionRows(restored.path).at(-1), {
    number: rows.at(-1)!.number + 1,
    event: later.envelope.id,
    admitted_at: 95_000,
    server: "restored-node",
  });
  restored.coordinator.close();

  await writeProposal(join(work, "second"), "other");
  await loadImportProposal({ proposal: join(work, "second"), directory: destination });
  assert.equal(submissionRows(restored.path).length, rows.length + 1);
  const reopened = open(destination, "restored-node");
  assert.equal((await reopened.coordinator.load()).selections.length, 2);
  assert.deepEqual(await readLoadedView(directory), {
    version: 1,
    view: loaded.view,
    selection: loaded.selection,
    state_traversal_limit: 2_000_000,
  });
});

test("a backup straight after an offline load has no accepted snapshot and restores", async (context) => {
  const { work, directory } = await sourceDirectory(context);
  const archive = join(work, "loaded.backup");
  const saved = await createBackup(directory, archive);
  assert.equal(linesOf(archive).at(-1)!.accepted, null);
  assert.equal(saved.submissions.count, 0);
  assert.equal(saved.manifest.import_selections.count, 1);
  const destination = join(work, "restored");
  await restoreArchive(archive, destination);
  assert.deepEqual(
    readFileSync(join(destination, "loaded-view.json"), "utf8"),
    readFileSync(join(directory, "loaded-view.json"), "utf8"),
  );
  const again = await createBackup(destination, join(work, "again.backup"));
  assert.equal(again.snapshot, saved.snapshot);
  assert.equal(again.logical_inventory, saved.logical_inventory);
});

test("recent filters keep the first definition across imports and restore", async (context) => {
  const { work, directory, open, writer } = await sourceDirectory(context);
  const { service } = open();
  const known = writer.define(author, "bajra", "A local definition of an imported word.", [], "gismu");
  const first = writer.define(author, "jbovlackuarchive", "A new word.");
  const second = writer.define(author, "jbovlackuarchive", "Another definition.");
  for (const event of [known, first, second]) await writer.post(service, event);
  await writer.post(service, writer.sign(curator, {
    kind: "judgment.set", target: second.envelope.id, value: "bless",
  }));
  const filters = "/api/v1/recent?retired=1&new=1&unreviewed=1";
  const reviewFilter = "/api/v1/recent?unreviewed=1";
  const expected = await answers(service, [filters, reviewFilter]);
  const ids = (page: unknown) =>
    (page as { items: { event: string }[] }).items.map((row) => row.event);
  assert.deepEqual(ids(expected[0]), [first.envelope.id]);
  assert.deepEqual(ids(expected[1]), [first.envelope.id, known.envelope.id]);

  const archive = join(work, "recent.backup");
  const destination = join(work, "recent-restored");
  await createBackup(directory, archive);
  await restoreArchive(archive, destination);
  const restored = open(destination);
  assert.deepEqual(await answers(restored.service, [filters, reviewFilter]), expected);
  const later = writer.define(author, "bajra", "A definition after restore.", [], "gismu");
  await writer.post(restored.service, later);
  assert.deepEqual(await answers(restored.service, [filters]), [expected[0]]);
});

test("backup and restore keep an inert offline record out of the first definition index", async (context) => {
  const work = await scratch(context);
  const source = join(work, "source");
  await mkdir(source);
  const clock = { value: 60_000 };
  const writer = new Writer(clock);
  const view = writer.sign(curator, { kind: "view.publish", parents: [] }, viewBody(curator));
  const open = (directory: string) => {
    const opened = openRecent(directory, () => clock.value, {
      extra: { selectedView: view.envelope.id },
    });
    context.after(() => opened.coordinator.close());
    return opened;
  };
  const live = open(source);
  await writer.post(live.service, view);
  const inert = {
    envelope: signHeader(author, {
      version: 1,
      issuer: identityFromSeed(author),
      previous: [],
      nonce: "2".padStart(32, "0"),
      action: null,
      content: null,
    } as unknown as Header),
    body: null,
  };
  const admitted = await live.service.admitMany([utf8(JSON.stringify(inert))]);
  assert.equal(admitted.receipts[0].admission, "accepted");
  assert.equal(admitted.receipts[0].interpretation, "inert");
  const defined = writer.define(author, "jbovlackuinertrestore", "Restored after inert.");
  await writer.post(live.service, defined);
  live.coordinator.close();

  const archive = join(work, "inert.backup");
  const destination = join(work, "restored");
  await createBackup(source, archive);
  await restoreArchive(archive, destination);
  const restored = open(destination);
  assert.notEqual(await restored.coordinator.getEvent(inert.envelope.id), null);
  assert.notEqual(await restored.coordinator.getEvent(defined.envelope.id), null);
  const db = new DatabaseSync(join(destination, "coordinator.sqlite"));
  try {
    const indexed = db
      .prepare("SELECT word, event FROM first_definitions ORDER BY position")
      .all()
      .map((row) => ({ word: String(row.word), event: String(row.event) }));
    assert.deepEqual(indexed, [
      { word: defined.envelope.header.action.word as string, event: defined.envelope.id },
    ]);
  } finally {
    db.close();
  }
  const [recent] = (await answers(restored.service, ["/api/v1/recent?new=1"])) as [
    { items: { event: string }[] },
  ];
  assert.deepEqual(
    recent.items.map(({ event }) => event),
    [defined.envelope.id],
  );
});

test("an empty dictionary without a view, a policy or a ledger survives the round trip", async (context) => {
  const work = await scratch(context);
  await mkdir(join(work, "source"));
  openRecent(join(work, "source"), () => 1).coordinator.close();
  const saved = await createBackup(join(work, "source"), join(work, "a"));
  assert.equal(saved.manifest.events.count, 0);
  const result = await restoreArchive(join(work, "a"), join(work, "new"));
  assert.equal(result.policy.writes, "open");
  assert.equal(existsSync(join(work, "new", "local-policy.json")), false);
  assert.equal(existsSync(join(work, "new", "assistance-spending.sqlite")), false);
});

test("every damaged part fails its own check, the same for check and restore", async (context) => {
  const { work, directory, open, writer } = await sourceDirectory(context);
  const source = open();
  const one = writer.define(author, "jbovlackub8onaa", "one place");
  await writer.post(source.service, one);
  const two = writer.define(author, "jbovlackub8tuaa", "two place");
  await writer.post(source.service, two);
  const judged = writer.sign(author, {
    kind: "status.set",
    target: one.envelope.id,
    value: "deprecated",
  });
  await writer.post(source.service, judged);
  const good = join(work, "good.backup");
  await createBackup(directory, good);
  const lines = linesOf(good);
  const damaged = join(work, "damaged.backup");
  await writeLines(damaged, lines);
  assert.equal((await readArchive(damaged)).snapshot, linesOf(good).at(-1)!.snapshot);

  const swap = (at: number, ...items: Line[]) => lines.toSpliced(at, 1, ...items);
  const edit = (at: number, change: (value: any) => void) => {
    const value = structuredClone(lines[at]);
    change(value);
    return swap(at, value);
  };
  const head = (change: (value: any) => void) => edit(0, change);
  const end = (change: (value: any) => void) => edit(lines.length - 1, change);
  const rows = (change: (rows: any[]) => any[]) =>
    head((value) => {
      const changed = change(value.submissions.rows);
      value.submissions = { version: 1, count: changed.length, digest: submissionDigest(changed), rows: changed };
    });
  const record = lines.findIndex((line) => line.body);
  const selection = lines.findIndex((line) => line.selection);
  const other = lines.findLastIndex((line) => typeof line.body === "string");
  const ledgerOf = (change: (value: any) => void) => head((value) => change(value.spending));
  const cases: Record<string, [string, Line[]][]> = {
    "format and version": [
      ["other version", head((value) => { value.version = 2; })],
      ["other format", head((value) => { value.format = "x"; })],
      ["missing head", lines.slice(1)],
    ],
    "complete file": [
      ["missing end", lines.slice(0, -1)],
      ["second end", [...lines, lines.at(-1)!]],
    ],
    "signed record": [
      ["changed body", edit(record, (value) => { value.body = value.body.replace("a", "b"); })],
      ["changed signature", edit(record, (value) => {
        value.envelope = value.envelope.replace(/("signature":".{200})(.)/, (_: string, a: string, b: string) => a + (b === "A" ? "B" : "A"));
      })],
      ["body of another record", edit(record, (value) => { value.body = lines[other].body; })],
    ],
    "admission order": [
      ["same position", edit(record, (value) => { value.position++; })],
      ["gap", edit(record, (value) => { value.position = 9999; })],
      ["fraction", edit(record, (value) => { value.position += 0.5; })],
    ],
    "dictionary digests": [
      ["missing body", edit(record, (value) => { value.body = null; })],
      ["missing text of a shared body", edit(record, (value) => { value.body = true; })],
      ["other order", swap(record, lines[record + 1], lines[record]).toSpliced(record + 2, 1)],
      ["missing selection", swap(selection)],
      ["second selection", swap(selection, lines[selection], lines[selection])],
      ["changed selection", edit(selection, (value) => { value.selection = JSON.stringify(JSON.parse(value.selection).slice(1)); })],
      ["changed manifest", end((value) => { value.manifest.events.count++; })],
      ["changed inventory", end((value) => { value.logical_inventory = value.snapshot; })],
      ["other accepted snapshot", end((value) => { value.accepted = value.logical_inventory; })],
    ],
    "import selection": [
      ["broken selection", edit(selection, (value) => { value.selection += " "; })],
    ],
    view: [
      ["unknown view", head((value) => { value.view.override = `jve1:${"0".repeat(64)}`; })],
      ["not a view", head((value) => { value.view.override = one.envelope.id; })],
      ["bad limit", head((value) => { value.view.override_limit = "0"; })],
      ["broken file", head((value) => { value.view.loaded = "{"; })],
    ],
    "local policy": [
      ["bad state", head((value) => { value.policy = policyText([], "closed"); })],
      ["listed bodies", head((value) => { value.policy = JSON.stringify({ ...JSON.parse(value.policy), refused_bodies: ["x"] }); })],
      ["missing", head((value) => { delete value.policy; })],
    ],
    "AI spending": [
      ["other version", ledgerOf((value) => { value.version = 2; })],
      ["same charge twice", ledgerOf((value) => { value.entries.push(value.entries[0]); })],
      ["negative charge", ledgerOf((value) => { value.entries[0].settledUsd = -1; })],
      ["missing", head((value) => { delete value.spending; })],
    ],
    "recent submissions": [
      ["missing", head((value) => { delete value.submissions; })],
      ["other digest", head((value) => { value.submissions.rows[0].admitted_at++; })],
      ["same row twice", rows((list) => [list[0], list[0]])],
      ["reversed rows", rows((list) => list.toReversed())],
      ["same record under two numbers", rows((list) => [list[0], { ...list[0], number: 9 }])],
      ["unknown record", rows((list) => [{ ...list[0], event: `jve1:${"0".repeat(64)}` }])],
      ["record of another kind", rows((list) => [{ ...list[0], event: judged.envelope.id }])],
      ["negative time", rows((list) => [{ ...list[0], admitted_at: -1 }])],
      ["server name with a space", rows((list) => [{ ...list[0], server: "a b" }])],
    ],
  };
  for (const [check, list] of Object.entries(cases))
    for (const [name, changed] of list)
      await context.test(`${check}: ${name}`, async () => {
        await writeLines(damaged, changed);
        await rejectsAlike(damaged, check, work);
      });

  const bytes = readFileSync(good);
  const raw = gunzipSync(bytes);
  const flipped = Buffer.from(bytes);
  flipped[flipped.length >> 1] ^= 255;
  for (const [name, check, damage] of [
    ["cut file", "complete file", bytes.subarray(0, 5000)],
    ["cut content", "complete file", gzipSync(raw.subarray(0, raw.length - 9))],
    ["empty file", "complete file", Buffer.alloc(0)],
    ["not an archive", "complete file", Buffer.from("not an archive")],
    ["bytes after the end", "complete file", Buffer.concat([bytes, Buffer.from("more")])],
    ["a second archive after the end", "complete file", Buffer.concat([bytes, bytes])],
    ["other text", "complete file", gzipSync("some text\n")],
    ["no object", "complete file", gzipSync("null\n")],
    ["changed time", "content digest", gzipSync(raw.toString().replace('"captured_at":"2', '"captured_at":"3'))],
  ] as const)
    await context.test(`${check}: ${name}`, async () => {
      await writeFile(damaged, damage);
      await rejectsAlike(damaged, check, work);
    });
  await writeFile(damaged, flipped);
  await assert.rejects(() => readArchive(damaged), ArchiveError);
});

test("a record that shares the body of the view cannot stop a backup", async (context) => {
  const { work, directory, open, loaded, writer } = await sourceDirectory(context);
  const source = open();
  const view = (await source.coordinator.getEvent(loaded.view))!;
  const body = JSON.parse(
    Buffer.from((await source.objects.get(view.body_hash!))!).toString(),
  );
  // Sign until the ID sorts before the view, so this record brings the body.
  for (let nonce = 1; ; nonce++) {
    const event = createEvent(author, [], nonce.toString(16).padStart(32, "0"), { kind: "view.publish", parents: [] }, body);
    if (event.envelope.id > loaded.view) continue;
    await writer.post(source.service, event);
    break;
  }
  const saved = await createBackup(directory, join(work, "a"));
  assert.equal(saved.view.id, loaded.view);
});

test("a source that does not agree with itself fails the backup and leaves no file", async (context) => {
  const { work, directory, open, writer } = await sourceDirectory(context);
  const source = open();
  const one = writer.define(author, "jbovlackub8onaa", "one place");
  await writer.post(source.service, one);
  const stored = (await source.coordinator.getEvent(one.envelope.id))!;
  source.coordinator.close();
  const archive = join(work, "a");
  const fails = async (pattern: RegExp, options: { env?: Record<string, string>; step?: () => Promise<void> } = {}) => {
    await assert.rejects(
      () => createBackup(directory, archive, options.env, async (step) => {
        if (step === "validated") await options.step?.();
      }),
      pattern,
    );
    assert.deepEqual(readdirSync(work).filter((name) => name.startsWith("a")), []);
  };
  const object = (hash: string) => join(directory, "objects", hash.replace(":", "-"));
  for (const hash of [stored.body_hash!, stored.envelope_hash]) {
    const bytes = await readFile(object(hash));
    await rename(object(hash), join(work, "kept"));
    await fails(/A stored file of the record jve1:.* is missing/);
    await writeFile(object(hash), bytes.toString().replace("a", "b"));
    await fails(hash === stored.body_hash ? /"signed record"/ : /do not agree/);
    await rename(join(work, "kept"), object(hash));
  }
  const sql = (statement: string) => {
    const db = new DatabaseSync(source.path);
    db.exec(statement);
    db.close();
  };
  sql("UPDATE receipts SET position=position+1000 WHERE position=1");
  await fails(/do not agree/);
  sql("UPDATE receipts SET position=position-1000 WHERE position>1000");
  sql("CREATE TABLE saved AS SELECT * FROM receipts WHERE position=1; DELETE FROM receipts WHERE position=1");
  await fails(/do not agree/);
  sql("INSERT INTO receipts SELECT * FROM saved");
  const metadata = new DatabaseSync(source.path);
  const state = String(metadata.prepare("SELECT state FROM metadata").get()!.state);
  metadata.prepare("UPDATE metadata SET state=?").run(state.replace(/"snapshot":"sha256:./, '"snapshot":"sha256:x'));
  await fails(/"dictionary digests"/);
  metadata.prepare("UPDATE metadata SET state=?").run(state);
  metadata.close();

  const policy = join(directory, "local-policy.json");
  const before = await readFile(policy, "utf8");
  await fails(/changed during the backup/, { step: () => writeFile(policy, policyText([])) });
  await fails(/changed during the backup/, { step: () => unlink(policy) });
  await writeFile(policy, "{");
  await fails(/local-policy\.json field \(json\)/);
  await writeFile(policy, before);
  await fails(/"view"/, { env: { JVC_VIEW: one.envelope.id } });

  // The control: the repaired source still gives a backup.
  await createBackup(directory, archive);
  const first = await readFile(archive);
  await assert.rejects(() => createBackup(directory, archive), /exists/);
  assert.deepEqual(await readFile(archive), first);
});

test("view settings from the environment are in the archive and in its report", async (context) => {
  const { work, directory, open, writer, loaded } = await sourceDirectory(context);
  const source = open();
  const other = writer.sign(curator, { kind: "view.publish", parents: [] }, viewBody(curator));
  await writer.post(source.service, other);
  const saved = await createBackup(directory, join(work, "a"), {
    JVC_VIEW: other.envelope.id,
    JVC_STATE_TRAVERSAL_LIMIT: "3000000",
  });
  assert.equal(saved.view.id, other.envelope.id);
  assert.equal(saved.view.state_traversal_limit, 3_000_000);
  const plain = await createBackup(directory, join(work, "b"));
  assert.equal(plain.view.id, loaded.view);
  assert.equal(plain.view.state_traversal_limit, 2_000_000);
  const wrong = linesOf(join(work, "b"));
  wrong[0].view.loaded = wrong[0].view.loaded.replace(/sha256:.{4}/, "sha256:0000");
  await writeLines(join(work, "c"), wrong);
  await assert.rejects(() => restoreArchive(join(work, "c"), join(work, "other")), /loaded view or its selection/);
  // The restored file keeps the loaded view. The settings stay with the host.
  await restoreArchive(join(work, "a"), join(work, "new"));
  assert.equal((await readLoadedView(join(work, "new")))!.view, loaded.view);
});

test("a supplied policy wins as a whole and the archived one stays beside it", async (context) => {
  const { work, directory } = await sourceDirectory(context);
  const archive = join(work, "a");
  await createBackup(directory, archive);
  const archived = await readFile(join(directory, "local-policy.json"), "utf8");
  const read = (name: string, file: string) => readFile(join(work, name, file), "utf8");
  const plain = await restoreArchive(archive, join(work, "plain"));
  assert.deepEqual(plain.policy, {
    archived_writes: "open",
    writes: "open",
    archive_only_refused_keys: 0,
    archive_only_refused_bodies: 0,
  });
  assert.equal(await read("plain", "local-policy.json"), archived);
  const supplied = join(work, "current.json");
  for (const [name, text, expected] of [
    ["newer", policyText([refusedKey("2"), refusedKey("3")], "stopped"), { writes: "stopped", archive_only_refused_keys: 1 }],
    ["empty", policyText([]), { writes: "open", archive_only_refused_keys: 2 }],
  ] as const) {
    await writeFile(supplied, text);
    const result = await restoreArchive(archive, join(work, name), supplied);
    assert.deepEqual(result.policy, { archived_writes: "open", archive_only_refused_bodies: 0, ...expected });
    assert.equal(await read(name, "local-policy.json"), text);
    assert.equal(await read(name, ARCHIVED_POLICY_FILE), archived);
  }
  await writeFile(supplied, "{}");
  await assert.rejects(() => restoreArchive(archive, join(work, "bad"), supplied), /local-policy\.json field/);
  assert.equal(readdirSync(work).some((name) => name.startsWith("bad")), false);
});

test("a restored ledger counts the same spending as a restart at the same clock", async (context) => {
  const { work, directory } = await sourceDirectory(context);
  await createBackup(directory, join(work, "a"));
  await restoreArchive(join(work, "a"), join(work, "new"));
  const now = Date.now();
  const restart = async (path: string) => {
    const store = new SqliteAssistanceBudgetStore(join(path, "assistance-spending.sqlite"));
    const before = await store.load();
    const service = new AssistanceService({ budgetStore: store, now: () => now }, "test", async () => []);
    await (service as any).budgetLock(async () => {});
    const after = await store.load();
    store.close();
    return { before, after };
  };
  const source = await restart(directory);
  const restored = await restart(join(work, "new"));
  assert.deepEqual(restored, source);
  assert.equal(source.after!.entries.find((entry) => entry.id === "active")!.settledUsd, 0.75);
  assert.equal(source.after!.entries.some((entry) => entry.id === "expiring"), false);
});

/** Run the real command, or a script that stops at one step. */
function command(args: string[], env: Record<string, string> = {}, limit = "") {
  const entry = join(root, "apps/server/src/backup.ts");
  return spawnSync(
    "bash",
    ["-c", `${limit} exec "$@"`, "bash", process.execPath, "--import", "tsx", entry, ...args],
    { cwd: root, env: { ...process.env, ...env }, encoding: "utf8" },
  );
}
async function stopAt(step: string, call: string) {
  const child = spawn(
    process.execPath,
    [
      "--import", "tsx", "--input-type=module", "-e",
      `import { readFileSync } from "node:fs";
       import { initializeCore } from "./packages/core/src/index.ts";
       import { createBackup } from "./apps/server/src/capture.ts";
       import { restoreArchive } from "./apps/server/src/restore.ts";
       await initializeCore(readFileSync("packages/core/generated/jvc_runtime_bg.wasm"));
       const stop = (step) => { if (step === ${JSON.stringify(step)}) process.kill(process.pid, "SIGKILL"); };
       await ${call};`,
    ],
    { cwd: root, stdio: "inherit" },
  );
  const [, signal] = await once(child, "exit");
  assert.equal(signal, "SIGKILL");
}
function startServer(directory: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    JVC_DATA_DIR: directory,
    JVC_ASSETS_DIR: directory,
    JVC_SERVER_ID: "restored-node",
  };
  for (const name of ["JVC_VIEW", "JVC_AI_ENABLED", "JVC_SEMANTIC_PROFILE"]) delete env[name];
  return spawn(process.execPath, ["--import", "tsx", join(root, "apps/server/src/main.ts")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
}

test("a stop at any step leaves nothing that a server or a command accepts", async (context) => {
  const { work, directory, open, writer } = await sourceDirectory(context);
  const source = open();
  await writer.post(source.service, writer.define(author, "jbovlackub8onaa", "one place"));
  const archive = join(work, "a");
  const text = JSON.stringify;
  await stopAt("validated", `createBackup(${text(directory)}, ${text(archive)}, {}, stop)`);
  assert.equal(existsSync(archive), false);
  await assert.rejects(() => createBackup(directory, archive), /a\.partial exists\. An earlier backup left it/);
  await unlink(`${archive}.partial`);
  await createBackup(directory, archive);

  const target = join(work, "new");
  const tree = `${target}.restore-incomplete`;
  for (const step of ["created", "objects", "committed", "synced"]) {
    await stopAt(step, `restoreArchive(${text(archive)}, ${text(target)}, undefined, stop)`);
    assert.equal(existsSync(target), false, step);
    const server = startServer(tree);
    let errors = "";
    server.stderr!.on("data", (chunk) => (errors += chunk));
    const [code] = await once(server, "exit");
    assert.notEqual(code, 0, step);
    assert.match(errors, /holds an incomplete restore/);
    await assert.rejects(() => lockDataDirectory(tree, "import-loader"), /incomplete restore/);
    await assert.rejects(() => createBackup(tree, join(work, "b")), /incomplete restore/);
    await assert.rejects(
      () => restoreArchive(archive, target),
      (error: Error) => error.message.includes(tree) && /you can delete it/.test(error.message),
    );
    await rm(tree, { recursive: true });
  }
  // Rows that differ from the archive end the restore.
  for (const statement of [
    "UPDATE events SET value=json_set(value,'$.body_hash',NULL) WHERE json_extract(value,'$.body_hash') IS NOT NULL",
    "DELETE FROM events WHERE id=(SELECT max(id) FROM events)",
    "UPDATE receipts SET position=position+1000 WHERE position=1",
    "INSERT INTO receipts VALUES(9999,'extra')",
    "DELETE FROM selections",
    "DELETE FROM submissions",
  ]) {
    await assert.rejects(
      () => restoreArchive(archive, target, undefined, (step) => {
        if (step !== "committed") return;
        const db = new DatabaseSync(join(tree, "coordinator.sqlite"));
        db.exec(statement);
        db.close();
      }),
      /The new directory differs from the archive/,
      statement,
    );
    await rm(tree, { recursive: true });
  }
  await mkdir(target);
  await assert.rejects(() => restoreArchive(archive, target), /exists/);
  assert.deepEqual(readdirSync(target), []);
  await rm(target, { recursive: true });

  // The last steps have a fixed order, and the lock is free afterwards.
  const steps: string[] = [];
  await restoreArchive(archive, target, undefined, (step) => {
    steps.push(step);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(tree), true);
  });
  assert.deepEqual(steps, ["created", "objects", "committed", "synced"]);
  await (await lockDataDirectory(target, "test"))();
});

test("the commands save, check and restore, and an ordinary server starts twice", async (context) => {
  const { work, directory, open, writer } = await sourceDirectory(context);
  const source = open();
  await writer.post(source.service, writer.define(author, "jbovlackub8onaa", "one place"));
  const rows = submissionRows(source.path);
  const archive = join(work, "a");
  const target = join(work, "new");
  const line = (result: ReturnType<typeof command>) => {
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /PRIVATE|ed25519:/);
    return JSON.parse(result.stdout);
  };
  const saved = line(command([archive], { JVC_DATA_DIR: directory }));
  assert.equal(saved.event, "backup_complete");
  const checked = line(command(["--check", archive]));
  assert.equal(checked.event, "archive_valid");
  for (const name of ["digest", "size", "snapshot", "events", "captured_at"])
    assert.equal(checked[name], saved[name]);
  const restored = line(command(["restore", archive, target]));
  assert.equal(restored.event, "restore_complete");
  assert.equal(restored.digest, saved.digest);
  assert.deepEqual(restored.not_restored, NOT_RESTORED);
  const guide = await readFile(join(root, "docs/operator.md"), "utf8");
  for (const item of NOT_RESTORED) assert.ok(guide.includes(`- ${item}`), item);

  for (const args of [[], ["-x"], ["--check"], ["restore", archive], ["restore", archive, target, "--policy"]]) {
    const wrong = command(args, { JVC_DATA_DIR: directory });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /Usage|Unknown option|argument missing/);
  }
  await appendFile(archive, "x");
  const bad = command(["--check", archive]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /The archive is damaged.*"complete file"/);
  assert.equal(bad.stdout, "");

  for (let start = 0; start < 2; start++) {
    const server = startServer(target);
    context.after(() => server.kill("SIGKILL"));
    let output = "";
    const port = await new Promise<number>((done, reject) => {
      server.stdout!.on("data", (chunk) => {
        output += chunk;
        for (const text of output.split("\n").slice(0, -1)) {
          const value = JSON.parse(text);
          if (value.event === "listening") done(value.address.port);
        }
      });
      server.once("exit", () => reject(new Error(output)));
    });
    const recent = await startedRead(() => fetch(`http://127.0.0.1:${port}/api/v1/recent`));
    const page = (await recent.json()) as { items: { event: string; server: string }[] };
    assert.deepEqual(page.items.map((item) => [item.event, item.server]), [[rows[0].event, "source-node"]]);
    server.kill("SIGTERM");
    await once(server, "exit");
  }
  assert.deepEqual(submissionRows(join(target, "coordinator.sqlite")), rows);
});

test("a write that the disk refuses fails the command and changes nothing else", async (context) => {
  const { work, directory, open } = await sourceDirectory(context);
  // Both databases stay open, as beside a server, so only the archive grows.
  open();
  const spending = new SqliteAssistanceBudgetStore(join(directory, "assistance-spending.sqlite"));
  context.after(() => spending.close());
  const archive = join(work, "a");
  // A file size limit makes the kernel refuse a write in the middle.
  const small = command([archive], { JVC_DATA_DIR: directory }, "ulimit -f 4;");
  assert.equal(small.status, 1, small.stderr);
  assert.match(small.stderr, /EFBIG/);
  assert.deepEqual(readdirSync(work).filter((name) => name.startsWith("a")), []);
  await createBackup(directory, archive);
  const target = join(work, "new");
  const restore = command(["restore", archive, target], {}, "ulimit -f 40;");
  assert.equal(restore.status, 1);
  assert.match(restore.stderr, /The incomplete directory .*new\.restore-incomplete remains/);
  assert.equal(existsSync(target), false);
  await rm(`${target}.restore-incomplete`, { recursive: true });
  // The path that the message printed is not a name for the next restore.
  const names = readdirSync(work);
  for (const end of ["", "/"]) {
    const reserved = command(["restore", archive, `${target}.restore-incomplete${end}`]);
    assert.equal(reserved.status, 1);
    assert.match(reserved.stderr, /ends in \.restore-incomplete\. No server accepts that name/);
    assert.deepEqual(readdirSync(work), names);
  }
  await restoreArchive(archive, target);
});
