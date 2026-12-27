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
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import { FileObjectStore, SqliteCoordinator } from "../../../apps/server/src/storage.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";
import {
  SUBMISSION_EXPORT_SQL,
  SubmissionMemberError,
  submissionDigest,
  type SubmissionMember,
  type SubmissionRow,
} from "../src/submissions.ts";

const SOURCE = "source-node";
const RESTORED = "restored-node";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

function directory(name: string): Promise<string> {
  const parent = process.env.JVC_TEST_ROOT ?? tmpdir();
  return mkdir(parent, { recursive: true }).then(() => mkdtemp(join(parent, name)));
}

function openService(dir: string, serverId: string, now: () => number) {
  const path = join(dir, "coordinator.sqlite");
  const coordinator = new SqliteCoordinator(path);
  const objects = new FileObjectStore(join(dir, "objects"));
  const service = new DictionaryService(objects, coordinator, {
    serverId,
    policyUrl: "https://example.invalid/policy",
    now,
  });
  return { path, coordinator, service };
}

function tableRows(path: string): SubmissionRow[] {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  try {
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

function sequence(path: string): number {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000");
  try {
    return Number(
      db.prepare("SELECT next FROM submission_seq WHERE id=1").get()!.next,
    );
  } finally {
    db.close();
  }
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
      classification: { kind: "fuhivla", selmaho: [] },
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

function viewBody(root: Uint8Array) {
  return {
    name: "Recent view",
    description: [],
    roots: [
      {
        identity: identityFromSeed(root),
        q: { numerator: 1, denominator: 1 },
      },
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
  };
}

class Writer {
  private nonce = 1;
  private heads = new Map<string, string[]>();
  constructor(private clock: { value: number }) {}
  sign(
    key: Uint8Array,
    action: Record<string, unknown>,
    body: unknown = null,
  ) {
    const issuer = identityFromSeed(key);
    const event = createEvent(
      key,
      this.heads.get(issuer) ?? [],
      (this.nonce++).toString(16).padStart(32, "0"),
      action,
      body,
    );
    this.heads.set(issuer, [event.envelope.id]);
    return event;
  }
  define(key: Uint8Array, spelling: string, text: string) {
    const drafted = definitionBody(spelling, text);
    return this.sign(
      key,
      {
        kind: "definition.publish",
        word: wordId(drafted.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      drafted.body,
    );
  }
  async post(
    service: DictionaryService,
    record: unknown,
    at: number,
    status = 201,
  ) {
    this.clock.value = at;
    const response = await service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(record),
      }),
    );
    const payload = (await response.json()) as { admission?: string };
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  }
}

function pack(record: unknown): Uint8Array {
  return utf8(JSON.stringify(record));
}

async function manifest(service: DictionaryService) {
  const response = await service.fetch(
    new Request("http://localhost/api/v1/manifest"),
  );
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<Record<string, unknown>>;
}

async function walk(service: DictionaryService, retired: boolean): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 6; page += 1) {
    const params = new URLSearchParams();
    if (retired) params.set("retired", "1");
    if (cursor) params.set("after", cursor);
    const query = params.size ? `?${params.toString()}` : "";
    const response = await service.fetch(
      new Request(`http://localhost/api/v1/recent${query}`),
    );
    const payload = (await response.json()) as {
      items?: { event: string }[];
      next?: string | null;
    };
    assert.equal(response.status, 200, JSON.stringify(payload));
    const items = payload.items ?? [];
    assert.ok(items.length <= 20);
    ids.push(...items.map((item) => item.event));
    if (!payload.next) return ids;
    cursor = payload.next;
  }
  assert.fail("recent walk did not end");
}

function reseal(
  rows: SubmissionRow[],
  patch: Record<string, unknown> = {},
): SubmissionMember {
  return {
    version: 1,
    count: rows.length,
    digest: submissionDigest(rows),
    rows,
    ...patch,
  };
}

test("B8 export and restore keep the admission order on a new database", async (context) => {
  const emptyDir = await directory("jvc-member-empty-");
  context.after(() => rm(emptyDir, { recursive: true, force: true }));
  const empty = openService(emptyDir, SOURCE, () => 1);
  context.after(() => empty.coordinator.close());
  const emptyMember = await empty.coordinator.exportSubmissions();
  assert.equal(emptyMember.version, 1);
  assert.equal(emptyMember.count, 0);
  assert.deepEqual(emptyMember.rows, []);
  assert.equal(emptyMember.digest, submissionDigest([]));

  const sourceDir = await directory("jvc-member-source-");
  const destDir = await directory("jvc-member-dest-");
  context.after(() => rm(sourceDir, { recursive: true, force: true }));
  context.after(() => rm(destDir, { recursive: true, force: true }));
  const clock = { value: 60_000 };
  const source = openService(sourceDir, SOURCE, () => clock.value);
  context.after(() => source.coordinator.close());
  const author = new Uint8Array(32).fill(71);
  const other = new Uint8Array(32).fill(72);
  const root = new Uint8Array(32).fill(73);
  const writer = new Writer(clock);
  const transports: Uint8Array[] = [];
  const send = async (record: unknown, at: number, status = 201) => {
    transports.push(pack(record));
    await writer.post(source.service, record, at, status);
  };

  const view = writer.sign(
    root,
    { kind: "view.publish", parents: [] },
    viewBody(root),
  );
  (source.service.options as { selectedView?: string }).selectedView =
    view.envelope.id;
  await send(view, 60_000);
  const hidden = writer.define(author, "jbovlackub8hidaa", "hidden place");
  await send({ envelope: hidden.envelope, body: null }, 70_000);
  const retired = writer.define(author, "jbovlackub8retaa", "retired place");
  await send(retired, 60_000);
  const retirement = writer.sign(author, {
    kind: "status.set",
    target: retired.envelope.id,
    value: "deprecated",
  });
  await send(retirement, 60_100);
  const active: string[] = [];
  for (let index = 0; index < 19; index += 1) {
    const event = writer.define(
      author,
      `jbovlacku${index.toString(36).padStart(4, "0")}`,
      `place ${index}`,
    );
    await send(event, index === 0 ? 60_000 : 61_000 + index);
    active.push(event.envelope.id);
  }
  const claimWord = { language: "jbo" as const, spelling: "jbovlackub8claim" };
  const claim = writer.sign(
    other,
    {
      kind: "rafsi.publish",
      word: wordId(claimWord),
      assignment:
        "jvr1:" +
        contentHash(
          utf8(
            "jbovlacku-rafsi-v1\n" +
              canonicalize(utf8(JSON.stringify({ word: wordId(claimWord), rafsi: "cak" }))),
          ),
        ).slice(7),
      origin: "native",
    },
    { word: claimWord, rafsi: "cak", rationale: [], sources: [], legacy: null },
  );
  await send(claim, 80_000);

  const beforeCut = await source.coordinator.exportSubmissions();
  assert.equal(beforeCut.count, 22);
  assert.equal(
    beforeCut.rows.some((row) => row.event === hidden.envelope.id),
    true,
  );
  const crossed = writer.define(author, "jbovlackub8newaa", "late place");
  await send(crossed, 50_000);
  let loads = 0;
  const originalLoad = source.coordinator.load.bind(source.coordinator);
  source.coordinator.load = async () => {
    loads += 1;
    return originalLoad();
  };
  const member = await source.coordinator.exportSubmissions();
  assert.equal(loads, 0);
  source.coordinator.load = originalLoad;
  assert.equal(member.count, 23);
  assert.deepEqual(member.rows.slice(0, 22), beforeCut.rows);
  assert.equal(member.rows[22].event, crossed.envelope.id);
  assert.equal(member.rows[22].admitted_at, 50_000);
  assert.equal(member.rows[22].server, SOURCE);
  assert.equal(member.rows[22].number, 23);
  assert.ok(member.rows.filter((row) => row.admitted_at === 60_000).length >= 2);
  assert.deepEqual(tableRows(source.path), member.rows);
  assert.equal(member.digest, submissionDigest(member.rows));

  const planDb = new DatabaseSync(source.path);
  planDb.exec("PRAGMA busy_timeout=5000");
  try {
    const plan = planDb
      .prepare(`EXPLAIN QUERY PLAN ${SUBMISSION_EXPORT_SQL}`)
      .all(23)
      .map((row) => String(row.detail))
      .join(" ");
    assert.match(plan, /SEARCH submissions USING INTEGER PRIMARY KEY/);
    assert.doesNotMatch(plan, /SCAN/);
  } finally {
    planDb.close();
  }

  const destClock = { value: 90_000 };
  const dest = openService(destDir, RESTORED, () => destClock.value);
  context.after(() => dest.coordinator.close());
  (dest.service.options as { selectedView?: string }).selectedView =
    view.envelope.id;
  const loaded = await dest.service.admitMany([...transports].reverse());
  assert.equal(
    loaded.receipts.every((receipt) => receipt.admission === "accepted"),
    true,
  );
  assert.deepEqual(tableRows(dest.path), []);
  assert.equal(sequence(dest.path), 1);
  const hiddenEvent = await dest.coordinator.getEvent(hidden.envelope.id);
  const crossedEvent = await dest.coordinator.getEvent(crossed.envelope.id);
  assert.ok(hiddenEvent && crossedEvent);
  assert.ok(hiddenEvent.position > crossedEvent.position);

  const saved = await manifest(dest.service);
  const reject = async (code: string, value: unknown) => {
    await assert.rejects(
      () => dest.coordinator.restoreSubmissions(value as SubmissionMember),
      (error: unknown) => {
        assert.ok(error instanceof SubmissionMemberError);
        assert.equal((error as SubmissionMemberError).code, code);
        return true;
      },
    );
    assert.deepEqual(tableRows(dest.path), []);
  };
  await reject("damaged", {
    ...member,
    rows: member.rows.map((row, index) =>
      index === 0 ? { ...row, server: "other-node" } : row,
    ),
  });
  const { count: _count, ...missingCount } = member;
  await reject("missing", missingCount);
  await reject(
    "duplicate",
    reseal([
      ...member.rows,
      { ...member.rows[0], number: 1000 },
    ]),
  );
  const swapped = [...member.rows];
  [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  await reject("disordered", reseal(swapped));
  await reject(
    "dangling",
    reseal(
      member.rows.map((row, index) =>
        index === 0 ? { ...row, event: `jve1:${"ab".repeat(32)}` } : row,
      ),
    ),
  );
  await reject(
    "action",
    reseal(
      member.rows.map((row, index) =>
        index === 0 ? { ...row, event: retirement.envelope.id } : row,
      ),
    ),
  );
  await reject(
    "time",
    reseal(
      member.rows.map((row, index) =>
        index === 0 ? { ...row, admitted_at: -1 } : row,
      ),
    ),
  );
  await reject(
    "server",
    reseal(
      member.rows.map((row, index) =>
        index === 0 ? { ...row, server: "bad server" } : row,
      ),
    ),
  );
  await reject("version", { ...member, version: 2 });
  await dest.coordinator.restoreSubmissions(emptyMember);
  assert.deepEqual(tableRows(dest.path), []);
  assert.equal(sequence(dest.path), 1);

  await dest.coordinator.restoreSubmissions(member);
  assert.deepEqual(await manifest(dest.service), saved);
  assert.deepEqual(tableRows(dest.path), member.rows);
  assert.equal(sequence(dest.path), 24);
  await assert.rejects(
    () => dest.coordinator.restoreSubmissions(member),
    (error: unknown) => {
      assert.ok(error instanceof SubmissionMemberError);
      assert.equal((error as SubmissionMemberError).code, "occupied");
      return true;
    },
  );
  assert.deepEqual(tableRows(dest.path), member.rows);
  assert.deepEqual(await walk(source.service, false), await walk(dest.service, false));
  assert.deepEqual(await walk(source.service, true), await walk(dest.service, true));
  assert.ok((await walk(dest.service, false)).length > 20);
  assert.ok((await walk(dest.service, true)).length > 20);

  await writer.post(dest.service, hidden, 95_000, 200);
  const restoredRows = tableRows(dest.path);
  assert.equal(restoredRows[0].number, 1);
  assert.equal(restoredRows[0].admitted_at, 70_000);
  assert.equal(restoredRows[0].server, SOURCE);
  const revealed = await walk(dest.service, false);
  assert.equal(revealed[revealed.length - 1], hidden.envelope.id);

  const extraWriter = new Writer(destClock);
  const extra = extraWriter.define(
    new Uint8Array(32).fill(74),
    "jbovlackub8extaa",
    "added place",
  );
  destClock.value = 96_000;
  await extraWriter.post(dest.service, extra, 96_000);
  const after = tableRows(dest.path);
  assert.equal(after[after.length - 1].number, 24);
  assert.equal(after[after.length - 1].event, extra.envelope.id);
  assert.equal(after[after.length - 1].server, RESTORED);
  assert.equal(after[after.length - 1].admitted_at, 96_000);
  const first = await dest.service.fetch(new Request("http://localhost/api/v1/recent"));
  const page = (await first.json()) as { items: { event: string; server: string }[] };
  assert.equal(first.status, 200);
  assert.equal(page.items[0].event, extra.envelope.id);
  assert.equal(page.items[0].server, RESTORED);
});

test("B8 a memory log restores the same member into an empty log", async (context) => {
  const dir = await directory("jvc-member-mem-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 4 };
  const source = new MemoryCoordinator();
  const sourceService = new DictionaryService(
    new FileObjectStore(join(dir, "source")),
    source,
    {
      serverId: SOURCE,
      policyUrl: "https://example.invalid/policy",
      now: () => clock.value,
    },
  );
  const author = new Uint8Array(32).fill(81);
  const root = new Uint8Array(32).fill(82);
  const writer = new Writer(clock);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  (sourceService.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(sourceService, view, 4);
  const event = writer.define(author, "jbovlackub8memaa", "memory place");
  const bytes = pack(event);
  await writer.post(sourceService, event, 8);
  const member = await source.exportSubmissions();
  assert.equal(member.rows[0].number, 1);
  assert.equal(member.rows[0].admitted_at, 8);
  assert.equal(member.rows[0].server, SOURCE);

  const dest = new MemoryCoordinator();
  const destService = new DictionaryService(
    new FileObjectStore(join(dir, "dest")),
    dest,
    {
      serverId: RESTORED,
      policyUrl: "https://example.invalid/policy",
      now: () => 12,
    },
  );
  (destService.options as { selectedView?: string }).selectedView = view.envelope.id;
  const loaded = await destService.admitMany([bytes]);
  assert.equal(loaded.receipts[0].admission, "accepted");
  assert.deepEqual([...dest.submissionRows], []);
  const revision = dest.state.revision;
  const snapshot = dest.state.snapshot;
  await dest.restoreSubmissions(member);
  assert.equal(dest.state.revision, revision);
  assert.equal(dest.state.snapshot, snapshot);
  assert.deepEqual(dest.submissionRows, member.rows);
  await assert.rejects(
    () => dest.restoreSubmissions(member),
    (error: unknown) => error instanceof SubmissionMemberError && (error as SubmissionMemberError).code === "occupied",
  );
  const added = writer.define(author, "jbovlackub8membb", "second place");
  await writer.post(destService, added, 15);
  assert.equal(dest.submissionRows[1].number, 2);
  assert.equal(dest.submissionRows[1].server, RESTORED);
});
