import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  canonicalize,
  contentHash,
  createEvent,
  identityFromSeed,
  initializeCore,
  prepareAdmission,
  signHeader,
  utf8,
  wordId,
  type Header,
} from "../../core/src/index.ts";
import {
  canonical,
  importCapture,
  type CaptureManifest,
} from "../../importer/src/index.ts";
import { publishProposal } from "../../importer/src/storage.ts";
import { loadImportProposal } from "../../importer/src/load.ts";
import { DictionaryService } from "../src/service.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

const SERVER = "recent-node";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

interface Row {
  number: number;
  event: string;
  admitted_at: number;
  server: string;
}

function rows(path: string): Row[] {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='submissions'",
      )
      .get();
    if (!table) throw new Error("no such table: submissions");
    return db
      .prepare(
        "SELECT number, event, admitted_at, server FROM submissions ORDER BY number",
      )
      .all()
      .map((row) => ({
        number: Number(row.number),
        event: String(row.event),
        admitted_at: Number(row.admitted_at),
        server: String(row.server),
      }));
  } finally {
    db.close();
  }
}

function storedEvent(path: string, id: string): boolean {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  try {
    return Boolean(db.prepare("SELECT id FROM events WHERE id=?").get(id));
  } finally {
    db.close();
  }
}

function receiptPosition(path: string, id: string): number | null {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  try {
    const row = db.prepare("SELECT position FROM receipts WHERE id=?").get(id) as
      | { position: number }
      | undefined;
    return row ? Number(row.position) : null;
  } finally {
    db.close();
  }
}

async function directory(name: string): Promise<string> {
  const parent = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, name));
}

function definitionBody(spelling: string, text: string) {
  const word = { language: "jbo" as const, spelling };
  return {
    word,
    body: {
      word,
      language: "en",
      text: [[text]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text, sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: null,
        attribution: "Synthetic fixture",
      },
      legacy: null,
    },
  };
}

function openService(dir: string, now: () => number) {
  const path = join(dir, "coordinator.sqlite");
  const coordinator = new SqliteCoordinator(path);
  const objects = new FileObjectStore(join(dir, "objects"));
  const service = new DictionaryService(objects, coordinator, {
    serverId: SERVER,
    policyUrl: "https://example.invalid/policy",
    allowPrototypeBatch: true,
    now,
  });
  return { path, coordinator, objects, service };
}

test("B1 only a first public admission records a native definition, revision, or rafsi claim", async (context) => {
  const dir = await directory("jvc-recent-b1-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 1_000;
  const opened = openService(dir, () => clock);
  let { path, coordinator, service } = opened;
  const author = new Uint8Array(32).fill(11);
  const other = new Uint8Array(32).fill(12);
  const bulkKey = new Uint8Array(32).fill(13);
  const previous = new Map<string, string[]>();
  let nonce = 1;
  const sign = (
    key: Uint8Array,
    action: Record<string, unknown>,
    body: unknown = null,
  ) => {
    const issuer = identityFromSeed(key);
    const event = createEvent(
      key,
      previous.get(issuer) ?? [],
      (nonce++).toString(16).padStart(32, "0"),
      action,
      body,
    );
    previous.set(issuer, [event.envelope.id]);
    return event;
  };
  const define = (
    key: Uint8Array,
    spelling: string,
    text: string,
    parents: string[],
  ) => {
    const drafted = definitionBody(spelling, text);
    return sign(
      key,
      {
        kind: "definition.publish",
        word: wordId(drafted.word),
        language: "en",
        parents,
        origin: "native",
      },
      drafted.body,
    );
  };
  const post = async (record: unknown, at: number) => {
    clock = at;
    const response = await service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(record),
      }),
    );
    const payload = (await response.json()) as { admission?: string };
    return { status: response.status, admission: payload.admission };
  };

  const source = await readFile(
    new URL("../../importer/fixtures/lensisku-sample.json", import.meta.url),
  );
  const manifest = JSON.parse(
    await readFile(
      new URL(
        "../../importer/fixtures/lensisku-sample.manifest.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as CaptureManifest;
  const imported = importCapture({
    sourceBytes: source,
    manifest,
    seed: new Uint8Array(32).fill(42),
    roots: [],
  });
  const imports = imported.carriers.filter(
    (carrier) => carrier.envelope.header.action.kind === "definition.publish",
  );
  assert.equal(imports.length >= 2, true);
  const drafted = definitionBody(
    String(imports[0].body.word.spelling),
    "native bulk revision",
  );
  const bulk = createEvent(
    bulkKey,
    [],
    "b".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(drafted.word),
      language: "en",
      parents: [imports[0].envelope.id],
      origin: "native",
    },
    drafted.body,
  );
  if (bulk.body === null || typeof bulk.body !== "object" || Array.isArray(bulk.body))
    throw new Error("The native revision body is not an object.");
  imported.carriers.push({
    envelope: bulk.envelope,
    body: bulk.body as Record<string, any>,
  });
  const proposal = join(dir, "proposal");
  await publishProposal(proposal, source, manifest, imported);

  const importedPost = await post(imports[0], 1_000);
  assert.equal(importedPost.status, 201);
  assert.equal(importedPost.admission, "accepted");
  assert.deepEqual(rows(path), []);
  coordinator.close();
  await loadImportProposal({ proposal, directory: dir });
  ({ path, coordinator, service } = openService(dir, () => clock));
  assert.equal(storedEvent(path, bulk.envelope.id), true);
  assert.equal(receiptPosition(path, bulk.envelope.id) !== null, true);
  assert.deepEqual(rows(path), []);

  const batchWord = define(author, "batchword", "batch load", []);
  const directWord = define(author, "directword", "direct admission", []);
  const manyWord = define(author, "manyword", "direct batch", []);
  const batch = await service.fetch(
    new Request("http://localhost/api/v1/prototype/batch", {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${JSON.stringify(batchWord)}\n`,
    }),
  );
  assert.equal(batch.status, 201);
  assert.equal((await service.admit(utf8(JSON.stringify(directWord)))).status, 201);
  const many = await service.admitMany([utf8(JSON.stringify(manyWord))]);
  assert.equal(many.receipts[0].admission, "accepted");
  const replayImport = await post(imports[0], 1_100);
  assert.equal(replayImport.status, 200);
  assert.equal(replayImport.admission, "duplicate");
  const replayBulk = await post(bulk, 1_101);
  assert.equal(replayBulk.status, 200);
  assert.equal(replayBulk.admission, "duplicate");

  const definition = define(author, "klama", "goes", []);
  const revision = define(author, "klama", "goes to", [definition.envelope.id]);
  const secondRevision = define(author, "klama", "goes toward", [
    revision.envelope.id,
  ]);
  const pair = { word: wordId(definitionBody("klama", "goes").word), rafsi: "kla" };
  const assignment =
    "jvr1:" +
    contentHash(
      utf8("jbovlacku-rafsi-v1\n" + canonicalize(utf8(JSON.stringify(pair)))),
    ).slice(7);
  const claim = sign(
    other,
    {
      kind: "rafsi.publish",
      word: pair.word,
      assignment,
      origin: "native",
    },
    {
      word: { language: "jbo", spelling: "klama" },
      rafsi: "kla",
      rationale: [],
      sources: [],
      legacy: null,
    },
  );
  const childDraft = definitionBody(
    String(imports[1].body.word.spelling),
    "native child of an import",
  );
  const child = sign(
    author,
    {
      kind: "definition.publish",
      word: wordId(childDraft.word),
      language: "en",
      parents: [imports[1].envelope.id],
      origin: "native",
    },
    childDraft.body,
  );
  const headerOnly = define(author, "djica", "wants", []);
  const sharedA = define(author, "prami", "loves", []);
  const sharedB = define(author, "prami", "loves", [sharedA.envelope.id]);
  assert.equal(
    sharedA.envelope.header.content!.hash,
    sharedB.envelope.header.content!.hash,
  );

  const recorded = [
    [definition, 2_000],
    [revision, 2_001],
    [secondRevision, 2_002],
    [claim, 2_003],
    [child, 2_004],
    [headerOnly, 2_005],
    [sharedA, 3_000],
    [sharedB, 3_001],
  ] as const;
  for (const [event, at] of recorded) {
    const result = await post(event, at);
    assert.equal(result.status, 201, event.envelope.id);
    assert.equal(result.admission, "accepted", event.envelope.id);
  }
  const judgment = await post(
    sign(author, {
      kind: "judgment.set",
      target: definition.envelope.id,
      value: "bless",
    }),
    4_000,
  );
  const claimJudgment = await post(
    sign(other, {
      kind: "judgment.set",
      target: assignment,
      value: "bless",
    }),
    4_001,
  );
  const status = await post(
    sign(author, {
      kind: "status.set",
      target: definition.envelope.id,
      value: "deprecated",
    }),
    4_002,
  );
  const profile = await post(
    sign(author, { kind: "identity.profile" }, { name: "Author", bio: [], links: [] }),
    4_003,
  );
  const report = await post(
    sign(author, {
      kind: "report.set",
      subject: identityFromSeed(other),
      category: "spam-flooding",
      value: "clear",
    }),
    4_004,
  );
  for (const result of [judgment, claimJudgment, status, profile, report]) {
    assert.equal(result.status, 201);
    assert.equal(result.admission, "accepted");
  }
  const revealed = await post(headerOnly, 9_999);
  assert.equal(revealed.status, 200);
  assert.equal(revealed.admission, "duplicate");
  const sharedAgain = await post(sharedA, 8_888);
  assert.equal(sharedAgain.admission, "duplicate");

  const expected: Row[] = recorded.map(([event, at], index) => ({
    number: index + 1,
    event: event.envelope.id,
    admitted_at: at,
    server: SERVER,
  }));
  assert.deepEqual(rows(path), expected);
  for (const id of [
    imports[0].envelope.id,
    imports[1].envelope.id,
    bulk.envelope.id,
    batchWord.envelope.id,
    directWord.envelope.id,
    manyWord.envelope.id,
  ])
    assert.equal(
      rows(path).some((row) => row.event === id),
      false,
      id,
    );
  const selection = await service.fetch(
    new Request("http://localhost/api/v1/import-selections", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: canonical([definition.envelope.id]),
    }),
  );
  assert.equal(selection.status, 201);
  assert.deepEqual(rows(path), expected);
  coordinator.close();
});

test("B2 list number stays with the first admission when the clock and the signature change", async (context) => {
  const dir = await directory("jvc-recent-b2-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 5_000;
  const { path, coordinator, service } = openService(dir, () => clock);
  const author = new Uint8Array(32).fill(21);
  const previous = new Map<string, string[]>();
  let nonce = 1;
  const define = (spelling: string, text: string, parents: string[] = []) => {
    const issuer = identityFromSeed(author);
    const drafted = definitionBody(spelling, text);
    const event = createEvent(
      author,
      previous.get(issuer) ?? [],
      (nonce++).toString(16).padStart(32, "0"),
      {
        kind: "definition.publish",
        word: wordId(drafted.word),
        language: "en",
        parents,
        origin: "native",
      },
      drafted.body,
    );
    previous.set(issuer, [event.envelope.id]);
    return event;
  };
  const post = async (record: unknown, at: number) => {
    clock = at;
    const response = await service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(record),
      }),
    );
    return response;
  };
  const early = define("klama", "author date 1990-01-01");
  const later = define("klama", "author date 2099-01-01", [early.envelope.id]);
  assert.equal((await post(early, 5_000)).status, 201);
  assert.equal((await post(later, 1_000)).status, 201);
  const left = define("citka", "eats");
  const right = define("cadzu", "walks");
  const raced = await Promise.all([post(left, 2_000), post(right, 2_000)]);
  assert.deepEqual(
    raced.map((response) => response.status).sort(),
    [201, 201],
  );
  const lost = define("djuno", "knows");
  assert.equal((await post(lost, 3_000)).status, 201);
  assert.equal((await post(lost, 9_999)).status, 200);
  const same = define("jimpe", "understands");
  const duplicated = await Promise.all([post(same, 4_000), post(same, 4_000)]);
  assert.equal(
    duplicated.filter((response) => response.status === 201).length,
    1,
  );
  const variants = JSON.parse(
    await readFile(
      new URL("./fixtures/signature-variants.json", import.meta.url),
      "utf8",
    ),
  ) as { envelope: { id: string } }[];
  assert.equal(variants[0].envelope.id, variants[1].envelope.id);
  assert.equal((await post(variants[1], 6_000)).status, 201);
  assert.equal((await post(variants[0], 7_000)).status, 200);
  const found = rows(path);
  const ids = found.map((row) => row.event);
  assert.deepEqual(ids, [
    early.envelope.id,
    later.envelope.id,
    ...[left.envelope.id, right.envelope.id].sort((a, b) =>
      ids.indexOf(a) - ids.indexOf(b),
    ),
    lost.envelope.id,
    same.envelope.id,
  ]);
  assert.equal(found.filter((row) => row.event === lost.envelope.id).length, 1);
  assert.equal(found.filter((row) => row.event === same.envelope.id).length, 1);
  assert.equal(found.find((row) => row.event === early.envelope.id)!.admitted_at, 5_000);
  assert.equal(found.find((row) => row.event === later.envelope.id)!.admitted_at, 1_000);
  assert.equal(found.find((row) => row.event === early.envelope.id)!.number, 1);
  assert.equal(found.find((row) => row.event === later.envelope.id)!.number, 2);
  assert.ok(found[1].number > found[0].number);
  assert.ok(found[1].admitted_at < found[0].admitted_at);
  assert.equal(found.find((row) => row.event === lost.envelope.id)!.admitted_at, 3_000);
  assert.equal(
    found.some((row) => row.event === variants[0].envelope.id),
    false,
  );
  for (const row of found.filter((row) =>
    [left.envelope.id, right.envelope.id].includes(row.event),
  ))
    assert.equal(row.admitted_at, 2_000);
  coordinator.close();
});

test("B7 a failed submission insert rolls back the admission", async (context) => {
  const dir = await directory("jvc-recent-b7-rollback-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 10;
  const { path, coordinator, service } = openService(dir, () => clock);
  const author = new Uint8Array(32).fill(31);
  const drafted = definitionBody("klama", "goes");
  const event = createEvent(
    author,
    [],
    "1".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(drafted.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    drafted.body,
  );
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  db.prepare(
    "INSERT INTO submissions(number, event, admitted_at, server) VALUES(7, ?, 1, 'seed')",
  ).run(event.envelope.id);
  db.prepare("UPDATE submission_seq SET next=8 WHERE id=1").run();
  db.close();
  const failed = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(failed.status, 503);
  assert.equal(storedEvent(path, event.envelope.id), false);
  assert.equal(receiptPosition(path, event.envelope.id), null);
  const cleanup = new DatabaseSync(path);
  cleanup.exec("DELETE FROM submissions");
  cleanup.close();
  clock = 11;
  const accepted = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(accepted.status, 201);
  assert.deepEqual(rows(path), [
    {
      number: 8,
      event: event.envelope.id,
      admitted_at: 11,
      server: SERVER,
    },
  ]);
  coordinator.close();
});

test("B7 a full submission table rolls back the admission", async (context) => {
  const dir = await directory("jvc-recent-b7-full-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 12;
  const { path, coordinator, service } = openService(dir, () => clock);
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TRIGGER submissions_full BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
  );
  db.close();
  const author = new Uint8Array(32).fill(32);
  const drafted = definitionBody("klama", "goes");
  const event = createEvent(
    author,
    [],
    "2".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(drafted.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    drafted.body,
  );
  const failed = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(failed.status, 503);
  assert.equal(storedEvent(path, event.envelope.id), false);
  assert.deepEqual(rows(path), []);
  const drop = new DatabaseSync(path);
  drop.exec("DROP TRIGGER submissions_full");
  drop.close();
  clock = 13;
  const accepted = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(accepted.status, 201);
  assert.deepEqual(rows(path), [
    {
      number: 1,
      event: event.envelope.id,
      admitted_at: 13,
      server: SERVER,
    },
  ]);
  coordinator.close();
});

test("B7 a stop before commit leaves no row and a later retry writes one", async (context) => {
  const dir = await directory("jvc-recent-b7-before-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 14;
  const { path, coordinator, service } = openService(dir, () => clock);
  const real = coordinator.applyAdmission.bind(coordinator);
  let armed = true;
  coordinator.applyAdmission = async (...args) => {
    if (armed) {
      armed = false;
      throw new Error("stop after objects");
    }
    return real(...args);
  };
  const author = new Uint8Array(32).fill(33);
  const drafted = definitionBody("klama", "goes");
  const event = createEvent(
    author,
    [],
    "3".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(drafted.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    drafted.body,
  );
  const failed = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(failed.status, 503);
  assert.equal(storedEvent(path, event.envelope.id), false);
  assert.deepEqual(rows(path), []);
  clock = 15;
  const accepted = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(accepted.status, 201);
  assert.equal(rows(path).length, 1);
  assert.equal(rows(path)[0].admitted_at, 15);
  coordinator.close();
});

test("B7 a stop after commit keeps the row and a retry does not add another", async (context) => {
  const dir = await directory("jvc-recent-b7-after-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 16;
  const { path, coordinator, service } = openService(dir, () => clock);
  const real = coordinator.applyAdmission.bind(coordinator);
  let armed = true;
  coordinator.applyAdmission = async (...args) => {
    const state = await real(...args);
    if (armed) {
      armed = false;
      throw new Error("lost reply");
    }
    return state;
  };
  const author = new Uint8Array(32).fill(34);
  const drafted = definitionBody("klama", "goes");
  const event = createEvent(
    author,
    [],
    "4".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(drafted.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    drafted.body,
  );
  const failed = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(failed.status, 503);
  coordinator.close();
  const reopenedPath = path;
  assert.equal(storedEvent(reopenedPath, event.envelope.id), true);
  assert.deepEqual(rows(reopenedPath), [
    {
      number: 1,
      event: event.envelope.id,
      admitted_at: 16,
      server: SERVER,
    },
  ]);
  const again = openService(dir, () => 99);
  const retry = await again.service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(retry.status, 200);
  assert.equal(rows(reopenedPath).length, 1);
  assert.equal(rows(reopenedPath)[0].admitted_at, 16);
  again.coordinator.close();
});

test("B7 a lost revision comparison records the submission once", async (context) => {
  const dir = await directory("jvc-recent-b7-lost-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 17;
  const { path, coordinator, service } = openService(dir, () => clock);
  const real = coordinator.applyAdmission.bind(coordinator);
  let lost = true;
  coordinator.applyAdmission = async (...args) => {
    if (lost) {
      lost = false;
      return null;
    }
    return real(...args);
  };
  const author = new Uint8Array(32).fill(35);
  const drafted = definitionBody("klama", "goes");
  const event = createEvent(
    author,
    [],
    "5".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(drafted.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    drafted.body,
  );
  const accepted = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(accepted.status, 201);
  assert.equal(rows(path).length, 1);
  assert.equal(rows(path)[0].event, event.envelope.id);
  assert.equal(rows(path)[0].number, 1);
  coordinator.close();
});

test("B7 the row is still there after the process opens the database again", async (context) => {
  const dir = await directory("jvc-recent-b7-reopen-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 18;
  const first = openService(dir, () => clock);
  const author = new Uint8Array(32).fill(36);
  const drafted = definitionBody("klama", "goes");
  const event = createEvent(
    author,
    [],
    "6".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(drafted.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    drafted.body,
  );
  const accepted = await first.service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(accepted.status, 201);
  first.coordinator.close();
  clock = 19;
  const second = openService(dir, () => clock);
  const nextDraft = definitionBody("cadzu", "walks");
  const next = createEvent(
    author,
    [event.envelope.id],
    "7".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(nextDraft.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    nextDraft.body,
  );
  const added = await second.service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(next),
    }),
  );
  assert.equal(added.status, 201);
  const retry = await second.service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    }),
  );
  assert.equal(retry.status, 200);
  assert.deepEqual(rows(second.path), [
    { number: 1, event: event.envelope.id, admitted_at: 18, server: SERVER },
    { number: 2, event: next.envelope.id, admitted_at: 19, server: SERVER },
  ]);
  second.coordinator.close();
});

test("B12 an ordinary rejected admission adds no submission", async (context) => {
  const dir = await directory("jvc-recent-b12-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 20;
  const { path, coordinator, service } = openService(dir, () => clock);
  const kept = defineKept();
  const accepted = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(kept.event),
    }),
  );
  assert.equal(accepted.status, 201);
  const before = rows(path);
  const malformed = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    }),
  );
  assert.equal(malformed.status, 400);
  const badSignature = structuredClone(kept.event);
  badSignature.envelope.signature = "AAAA";
  const rejected = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(badSignature),
    }),
  );
  assert.equal(rejected.status >= 400, true);
  const header: Header = {
    version: 1,
    issuer: identityFromSeed(kept.key),
    previous: [kept.event.envelope.id],
    nonce: "8".repeat(32),
    action: { kind: "definition.publish", origin: "native" },
    content: null,
  };
  const invalid = { envelope: signHeader(kept.key, header), body: null };
  const prepared = prepareAdmission(utf8(JSON.stringify(invalid)));
  assert.equal(prepared.action_valid, false);
  const stored = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(invalid),
    }),
  );
  assert.equal(stored.status, 201);
  assert.equal(
    rows(path).some((row) => row.event === prepared.id),
    false,
  );
  assert.deepEqual(
    rows(path).filter((row) => row.event === kept.event.envelope.id),
    before,
  );
  coordinator.close();

  function defineKept() {
    const key = new Uint8Array(32).fill(41);
    const drafted = definitionBody("klama", "goes");
    const event = createEvent(
      key,
      [],
      "9".repeat(32),
      {
        kind: "definition.publish",
        word: wordId(drafted.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      drafted.body,
    );
    return { key, event };
  }
});

test("B1 a memory coordinator records the same first public admission and ignores a later swap", async (context) => {
  const dir = await directory("jvc-recent-memory-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let clock = 21;
  const coordinator = new MemoryCoordinator();
  const service = new DictionaryService(
    new FileObjectStore(join(dir, "objects")),
    coordinator,
    {
      serverId: SERVER,
      policyUrl: "https://example.invalid/policy",
      now: () => clock,
    },
  );
  const author = new Uint8Array(32).fill(51);
  const directDraft = definitionBody("klama", "goes");
  const direct = createEvent(
    author,
    [],
    "a".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(directDraft.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    directDraft.body,
  );
  const publicDraft = definitionBody("cadzu", "walks");
  const published = createEvent(
    author,
    [direct.envelope.id],
    "b".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(publicDraft.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    publicDraft.body,
  );
  assert.equal(
    (await service.admit(utf8(JSON.stringify(direct)))).status,
    201,
  );
  assert.deepEqual(coordinator.submissionRows, []);
  const response = await service.fetch(
    new Request("http://localhost/api/v1/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(published),
    }),
  );
  assert.equal(response.status, 201);
  assert.deepEqual(coordinator.submissionRows, [
    {
      number: 1,
      event: published.envelope.id,
      admitted_at: 21,
      server: SERVER,
    },
  ]);
  const state = await coordinator.load();
  const swapped = await coordinator.compareAndSwap(state.revision, {
    ...state,
    revision: state.revision + 1,
  });
  assert.equal(swapped, true);
  assert.deepEqual(coordinator.submissionRows, [
    {
      number: 1,
      event: published.envelope.id,
      admitted_at: 21,
      server: SERVER,
    },
  ]);
});
