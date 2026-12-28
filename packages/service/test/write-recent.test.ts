// The D1 gates stand before the recent-submission row, so a refused record
// never reaches the list. Only the real single-event route records one.
import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { before, test } from "node:test";
import {
  createEvent,
  identityFromSeed,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import {
  definitionBody,
  directory,
  openRecent,
  submissionRows as rows,
} from "./fixtures/recent-harness.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

const SERVER = "d1-recent";

function harness(extra: Record<string, unknown> = {}) {
  let clock = 1_000;
  const author = new Uint8Array(32).fill(11);
  let nonce = 1;
  const previous: string[] = [];
  const define = (spelling: string, key = author) => {
    const drafted = definitionBody(spelling, `text of ${spelling}`, "gismu");
    const event = createEvent(
      key,
      previous,
      (nonce++).toString(16).padStart(32, "0"),
      {
        kind: "definition.publish",
        word: wordId(drafted.word),
        language: "en",
        parents: [],
        origin: "native",
      },
      drafted.body,
    );
    previous.length = 0;
    previous.push(event.envelope.id);
    return event;
  };
  let opened: ReturnType<typeof openRecent>;
  return {
    define,
    author,
    get path() {
      return opened.path;
    },
    get service() {
      return opened.service;
    },
    get coordinator() {
      return opened.coordinator;
    },
    open: async (dir: string, more: Record<string, unknown> = {}) => {
      opened = openRecent(dir, () => clock, {
        serverId: SERVER,
        extra: {
          allowPrototypeBatch: true,
          elapsed: () => clock,
          ...extra,
          ...more,
        },
      });
      return opened;
    },
    at: (seconds: number) => {
      clock = seconds * 1000;
    },
    post: (record: unknown, network = "198.51.100.1") =>
      opened.service.fetch(
        new Request("http://localhost/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(record),
        }),
        network,
      ),
  };
}

test("D1: a rate refusal adds no submission row, and the accepted one does", async (context) => {
  const dir = await directory("jvc-d1-recent-rate-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const f = harness({ writeRates: { minute: 1, day: null } });
  await f.open(dir);
  f.at(0);
  const first = f.define("klama");
  assert.equal((await f.post(first)).status, 201);
  const before = rows(f.path);
  assert.equal(before.length, 1);
  const refused = await f.post(f.define("broda"));
  assert.equal(refused.status, 429);
  assert.deepEqual(rows(f.path), before, "a rate refusal adds nothing");
  f.at(60);
  assert.equal((await f.post(f.define("broda"))).status, 201);
  assert.equal(rows(f.path).length, 2);
  f.coordinator.close();
});

test("D1: a refused key, a stop, a quota and an unknown kind add no row", async (context) => {
  const dir = await directory("jvc-d1-recent-policy-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  let policy: { writes: "open" | "stopped"; refusedKeys: ReadonlySet<string> } =
    {
      writes: "open",
      refusedKeys: new Set<string>(),
    };
  const f = harness({ writePolicy: () => policy });
  await f.open(dir);
  const first = f.define("klama");
  assert.equal((await f.post(first)).status, 201);
  const baseline = rows(f.path);
  assert.equal(baseline.length, 1);

  policy = {
    writes: "open",
    refusedKeys: new Set([identityFromSeed(f.author)]),
  };
  assert.equal((await f.post(f.define("broda"))).status, 403);
  assert.deepEqual(rows(f.path), baseline, "a refused key adds nothing");
  // The older record and its text stay available.
  const older = await f.service.fetch(
    new Request(`http://localhost/api/v1/events/${first.envelope.id}`),
  );
  assert.equal(older.status, 200);

  policy = { writes: "stopped", refusedKeys: new Set() };
  assert.equal((await f.post(f.define("broda"))).status, 503);
  assert.deepEqual(rows(f.path), baseline, "a stop adds nothing");

  policy = { writes: "open", refusedKeys: new Set() };
  f.coordinator.close();
  f.at(1);
  await f.open(dir, { storageQuotaBytes: 1 });
  assert.equal((await f.post(f.define("broda"))).status, 503);
  assert.deepEqual(rows(f.path), baseline, "a quota refusal adds nothing");
  f.coordinator.close();

  await f.open(dir);
  const unknown = {
    envelope: {
      ...first.envelope,
      header: { ...first.envelope.header, action: { kind: "not.a.kind" } },
    },
    body: null,
  };
  const answer = await f.post(unknown);
  assert.ok(
    answer.status === 422 || answer.status === 400,
    `got ${answer.status}`,
  );
  assert.deepEqual(rows(f.path), baseline, "an unknown kind adds nothing");
  f.coordinator.close();
});

test("D1: a batch of one and an offline admission add no row", async (context) => {
  const dir = await directory("jvc-d1-recent-batch-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const f = harness();
  await f.open(dir);
  const single = f.define("klama");
  const batch = await f.service.fetch(
    new Request("http://localhost/api/v1/prototype/batch", {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: JSON.stringify(single) + "\n",
    }),
  );
  assert.equal(batch.status, 201);
  assert.deepEqual(rows(f.path), [], "a batch of one establishes no route");
  const offline = f.define("broda");
  await f.service.admitMany([utf8(JSON.stringify(offline))]);
  assert.deepEqual(rows(f.path), [], "offline admission adds nothing");
  // The real single-event route does record one.
  assert.equal((await f.post(f.define("broda"))).status, 201);
  assert.equal(rows(f.path).length, 1);
  f.coordinator.close();
});

test("D1: a retry keeps the original list number, arrival time and server", async (context) => {
  const dir = await directory("jvc-d1-recent-retry-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const f = harness();
  await f.open(dir);
  f.at(5);
  const record = f.define("klama");
  assert.equal((await f.post(record)).status, 201);
  const first = rows(f.path);
  assert.equal(first.length, 1);
  f.at(900);
  assert.equal((await f.post(record)).status, 200);
  const again = rows(f.path);
  assert.deepEqual(again, first, "the retry keeps the original row");
  assert.equal(again[0].server, SERVER);
  assert.equal(again[0].admitted_at, 5_000);
  f.coordinator.close();
});
