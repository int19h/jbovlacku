import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import {
  canonicalize,
  contentHash,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import {
  SUBMISSION_EXPORT_SQL,
  SubmissionMemberError,
  submissionDigest,
  type SubmissionMember,
  type SubmissionRow,
} from "../src/submissions.ts";
import {
  directory,
  openRecent,
  submissionRows as tableRows,
  viewBody,
  Writer,
} from "./fixtures/recent-harness.ts";

const SOURCE = "source-node";
const RESTORED = "restored-node";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

function openService(dir: string, serverId: string, now: () => number) {
  return openRecent(dir, now, { serverId });
}

function nextNumber(path: string): number {
  return tableRows(path).reduce((max, row) => Math.max(max, row.number), 0) + 1;
}

function pack(record: unknown): Uint8Array {
  return utf8(JSON.stringify(record));
}

async function manifest(service: DictionaryService) {
  const response = await service.fetchLocal(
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
    const response = await service.fetchLocal(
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
      .all()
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
  assert.equal(nextNumber(dest.path), 1);
  const hiddenEvent = await dest.coordinator.getEvent(hidden.envelope.id);
  const crossedEvent = await dest.coordinator.getEvent(crossed.envelope.id);
  assert.ok(hiddenEvent && crossedEvent);
  assert.ok(hiddenEvent.position > crossedEvent.position);

  const saved = await manifest(dest.service);
  const reject = async (value: unknown) => {
    await assert.rejects(
      () => dest.coordinator.restoreSubmissions(value as SubmissionMember),
      (error: unknown) => error instanceof SubmissionMemberError,
    );
    assert.deepEqual(tableRows(dest.path), []);
  };
  await reject({
    ...member,
    rows: member.rows.map((row, index) =>
      index === 0 ? { ...row, server: "other-node" } : row,
    ),
  });
  await reject(
    reseal(
      member.rows.map((row, index) =>
        index === 0 ? { ...row, event: `jve1:${"ab".repeat(32)}` } : row,
      ),
    ),
  );
  await reject(
    reseal(
      member.rows.map((row, index) =>
        index === 0 ? { ...row, event: retirement.envelope.id } : row,
      ),
    ),
  );
  await dest.coordinator.restoreSubmissions(emptyMember);
  assert.deepEqual(tableRows(dest.path), []);
  assert.equal(nextNumber(dest.path), 1);

  await dest.coordinator.restoreSubmissions(member);
  assert.deepEqual(await manifest(dest.service), saved);
  assert.deepEqual(tableRows(dest.path), member.rows);
  assert.equal(nextNumber(dest.path), 24);
  await assert.rejects(
    () => dest.coordinator.restoreSubmissions(member),
    (error: unknown) => error instanceof SubmissionMemberError,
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
  const first = await dest.service.fetchLocal(new Request("http://localhost/api/v1/recent"));
  const page = (await first.json()) as { items: { event: string; server: string }[] };
  assert.equal(first.status, 200);
  assert.equal(page.items[0].event, extra.envelope.id);
  assert.equal(page.items[0].server, RESTORED);
});
