import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalize,
  contentHash,
  identityFromSeed,
  initializeCore,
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
import { FileObjectStore, SqliteCoordinator } from "../../../apps/server/src/storage.ts";
import { FileCheckpointStore } from "../../../apps/server/src/checkpoint.ts";
import { MemoryPartStore } from "../src/storage.ts";
import { type SubmissionRow } from "./fixtures/memory-coordinator.ts";
import {
  definitionBody,
  directory,
  openRecent,
  submissionRows as rows,
  viewBody,
  Writer,
} from "./fixtures/recent-harness.ts";

const SERVER = "recent-node";
const RANGE_SQL =
  "SELECT number, event, admitted_at, server FROM submissions WHERE number < ? ORDER BY number DESC LIMIT ?";
const HEAD_SQL =
  "SELECT number, event, admitted_at, server FROM submissions WHERE number > 0 ORDER BY number DESC LIMIT ?";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

function openService(
  dir: string,
  now: () => number,
  extra: Record<string, unknown> = {},
) {
  return openRecent(dir, now, { extra });
}

async function readRecent(service: DictionaryService, query = "") {
  const response = await service.fetch(
    new Request(`http://localhost/api/v1/recent${query}`),
  );
  const payload = (await response.json()) as Record<string, unknown>;
  return { response, payload };
}

function cursorNumber(cursor: string): number {
  return Number(cursor);
}

test("B1 B3 B12 a reader sees kinds only after the retained body is valid", async (context) => {
  const dir = await directory("jvc-recent-b3-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 10_000 };
  const opened = openService(dir, () => clock.value);
  const { path, coordinator, service } = opened;
  context.after(() => coordinator.close());
  const author = new Uint8Array(32).fill(31);
  const other = new Uint8Array(32).fill(32);
  const root = new Uint8Array(32).fill(33);
  const writer = new Writer(clock);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  (service.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(service, view, 10_000);
  const bare = await readRecent(service);
  assert.equal(bare.response.headers.get("cache-control"), "no-store");
  assert.equal(bare.response.status, 200);
  assert.deepEqual(bare.payload.items, []);
  assert.equal(bare.payload.next, null);
  assert.equal(Object.hasOwn(bare.payload, "snapshot"), false);
  assert.equal(Object.hasOwn(bare.payload, "view"), false);

  const hidden = writer.define(author, "jbovlackuhiddenaa", "hidden place");
  const newer = writer.define(author, "jbovlackuneweraa", "newer place");
  await writer.post(service, { envelope: hidden.envelope, body: null }, 11_000);
  await writer.post(service, newer, 12_000);
  const beforeBody = await readRecent(service);
  assert.deepEqual(
    (beforeBody.payload.items as { event: string }[]).map((item) => item.event),
    [newer.envelope.id],
  );
  await writer.post(service, hidden, 13_000, 200);
  const revealed = await readRecent(service);
  const revealedIds = (revealed.payload.items as { event: string; spelling: string }[]).map(
    (item) => item.event,
  );
  assert.deepEqual(revealedIds, [newer.envelope.id, hidden.envelope.id]);
  const hiddenItem = (revealed.payload.items as { event: string; spelling: string }[]).find(
    (item) => item.event === hidden.envelope.id,
  );
  assert.equal(hiddenItem?.spelling, "jbovlackuhiddenaa");
  const stored = rows(path);
  assert.equal(stored.find((row) => row.event === hidden.envelope.id)?.number, 1);
  assert.equal(stored.find((row) => row.event === newer.envelope.id)?.number, 2);

  const sharedWord = definitionBody("jbovlackusharedaa", "shared place", "fuhivla");
  const sharedAction = {
    kind: "definition.publish",
    word: wordId(sharedWord.word),
    language: "en",
    parents: [],
    origin: "native",
  };
  const sharedFirst = writer.sign(author, sharedAction, sharedWord.body);
  const sharedSecond = writer.sign(author, sharedAction, sharedWord.body);
  assert.equal(
    sharedFirst.envelope.header.content!.hash,
    sharedSecond.envelope.header.content!.hash,
  );
  await writer.post(service, { envelope: sharedFirst.envelope, body: null }, 14_000);
  await writer.post(service, { envelope: sharedSecond.envelope, body: null }, 14_100);
  const sharedHidden = await readRecent(service);
  assert.equal(
    (sharedHidden.payload.items as { event: string }[]).some(
      (item) => item.event === sharedFirst.envelope.id,
    ),
    false,
  );
  await writer.post(service, sharedSecond, 14_200, 200);
  const sharedShown = await readRecent(service);
  const sharedIds = (sharedShown.payload.items as { event: string; admitted_at: number }[])
    .filter((item) => item.event === sharedFirst.envelope.id || item.event === sharedSecond.envelope.id)
    .map((item) => item.event);
  assert.deepEqual(sharedIds, [sharedSecond.envelope.id, sharedFirst.envelope.id]);
  assert.equal(
    (sharedShown.payload.items as { event: string; admitted_at: number }[]).find(
      (item) => item.event === sharedFirst.envelope.id,
    )?.admitted_at,
    14_000,
  );

  const invalidWord = { language: "jbo" as const, spelling: "jbovlackuinvalid" };
  const invalidBody = { word: invalidWord };
  const invalidBytes = utf8(canonicalize(utf8(JSON.stringify(invalidBody))));
  const invalidHeader: Header = {
    version: 1,
    issuer: identityFromSeed(author),
    previous: [],
    nonce: "ab".repeat(16),
    action: {
      kind: "definition.publish",
      word: wordId(invalidWord),
      language: "en",
      parents: [],
      origin: "native",
    },
    content: { hash: contentHash(invalidBytes), bytes: invalidBytes.length },
  };
  const invalid = { envelope: signHeader(author, invalidHeader), body: invalidBody };
  await writer.post(service, invalid, 15_000);
  const invalidPage = await readRecent(service);
  assert.equal(
    JSON.stringify(invalidPage.payload).includes("jbovlackuinvalid"),
    false,
  );
  assert.equal(
    (invalidPage.payload.items as { event: string }[]).some(
      (item) => item.event === invalid.envelope.id,
    ),
    false,
  );

  const parent = writer.define(author, "jbovlackuparentaa", "parent place");
  const child = writer.sign(
    author,
    {
      kind: "definition.publish",
      word: wordId(definitionBody("jbovlackuparentaa", "child place", "fuhivla").word),
      language: "en",
      parents: [parent.envelope.id],
      origin: "native",
    },
    definitionBody("jbovlackuparentaa", "child place", "fuhivla").body,
    [parent.envelope.id],
  );
  await writer.post(service, child, 16_000);
  const pending = await readRecent(service);
  assert.equal(
    (pending.payload.items as { event: string }[]).some((item) => item.event === child.envelope.id),
    false,
  );
  await writer.post(service, parent, 16_100);
  const settled = await readRecent(service);
  const settledIds = (settled.payload.items as { event: string; kind: string }[])
    .filter((item) => item.event === parent.envelope.id || item.event === child.envelope.id)
    .map((item) => `${item.kind}:${item.event}`);
  assert.deepEqual(settledIds, [
    `definition:${parent.envelope.id}`,
    `revision:${child.envelope.id}`,
  ]);

  const accent = writer.define(author, "dján", "accented name", [], "cmevla");
  const revision = writer.define(author, "dján", "accented revision", [accent.envelope.id], "cmevla");
  const claim = writer.claim(other, "djan", "dja");
  await writer.post(service, accent, 17_000);
  await writer.post(service, revision, 17_100);
  await writer.post(service, claim.event, 17_200);
  const kinds = await readRecent(service);
  const kindRows = (kinds.payload.items as {
    event: string;
    kind: string;
    spelling: string;
    language: string | null;
    rafsi: string | null;
    issuer: string;
  }[]).filter((item) =>
    [accent.envelope.id, revision.envelope.id, claim.event.envelope.id].includes(item.event),
  );
  assert.deepEqual(
    kindRows.map((item) => item.kind),
    ["rafsi", "revision", "definition"],
  );
  assert.equal(kindRows[0].spelling, "djan");
  assert.equal(kindRows[0].language, null);
  assert.equal(kindRows[0].rafsi, "dja");
  assert.equal(kindRows[0].issuer, identityFromSeed(other));
  assert.equal(kindRows[2].language, "en");
  assert.equal(kindRows[2].rafsi, null);
  assert.equal(kindRows[2].spelling, "dján");

  let loads = 0;
  const originalLoad = coordinator.load.bind(coordinator);
  coordinator.load = async () => {
    loads += 1;
    return originalLoad();
  };
  const warm = await readRecent(service);
  assert.equal(warm.response.status, 200);
  assert.equal(loads, 0);
});

test("B4 retired conflict and claim filters match search for that definition", async (context) => {
  const dir = await directory("jvc-recent-b4-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 20_000 };
  const { coordinator, service } = openService(dir, () => clock.value);
  context.after(() => coordinator.close());
  const author = new Uint8Array(32).fill(41);
  const other = new Uint8Array(32).fill(42);
  const root = new Uint8Array(32).fill(43);
  const writer = new Writer(clock);
  const view = writer.sign(
    root,
    { kind: "view.publish", parents: [] },
    viewBody(root, [{ identity: identityFromSeed(author), evidence: [] }]),
  );
  (service.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(service, view, 20_000);
  const probe = await readRecent(service);
  assert.equal(probe.response.status, 200, JSON.stringify(probe.payload));
  const drafted = writer.define(author, "jbovlackub4wordaa", "b4gloss token");
  await writer.post(service, drafted, 21_000);
  const id = drafted.envelope.id;

  const searchIds = async (retired: boolean) => {
    const suffix = retired ? "&retired=1" : "";
    const response = await service.fetch(
      new Request(
        `http://localhost/api/v1/search?q=${encodeURIComponent("b4gloss token")}&language=en${suffix}`,
      ),
    );
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as { hits: { definitions: string[] }[] };
    return body.hits.flatMap((hit) => hit.definitions);
  };
  const listed = async (retired: boolean) => {
    const page = await readRecent(service, retired ? "?retired=1" : "");
    assert.equal(page.response.status, 200, JSON.stringify(page.payload));
    return (page.payload.items as { event: string; status: string }[]).filter(
      (item) => item.event === id,
    );
  };
  const compare = async (status: string) => {
    const active = await listed(false);
    const retired = await listed(true);
    const activeSearch = await searchIds(false);
    const retiredSearch = await searchIds(true);
    assert.equal(active.some((item) => item.event === id), activeSearch.includes(id), status);
    assert.equal(retired.some((item) => item.event === id), retiredSearch.includes(id), status);
    assert.equal(retired[0]?.status, status);
  };
  await compare("active");
  const requestUrl = "http://localhost/api/v1/recent";
  assert.equal(new URL(requestUrl).search, "");
  assert.equal((await listed(false)).length, 1);

  const deprecated = writer.sign(author, {
    kind: "status.set",
    target: id,
    value: "deprecated",
  });
  await writer.post(service, deprecated, 22_000);
  await compare("deprecated");
  assert.equal((await listed(false)).length, 0);

  const head = [deprecated.envelope.id];
  const activeStatus = writer.sign(
    author,
    { kind: "status.set", target: id, value: "active" },
    null,
    head,
  );
  const retiredStatus = writer.sign(
    author,
    { kind: "status.set", target: id, value: "deprecated" },
    null,
    head,
  );
  const conflict = await service.admitMany(
    [activeStatus, retiredStatus].map((event) => utf8(JSON.stringify(event))),
  );
  assert.equal(conflict.receipts.every((receipt) => receipt.admission === "accepted"), true);
  await compare("conflicted");

  await writer.post(
    service,
    writer.sign(
      author,
      { kind: "status.set", target: id, value: "active" },
      null,
      [activeStatus.envelope.id, retiredStatus.envelope.id],
    ),
    23_000,
  );
  await compare("active");

  const lone = writer.claim(other, "jbovlackunodefaa", "nod");
  await writer.post(service, lone.event, 24_000);
  const claims = writer.claim(other, "jbovlackupairaa", "pai");
  const otherClaim = writer.claim(author, "jbovlackupairaa", "pai");
  await writer.post(service, claims.event, 25_000);
  await writer.post(service, otherClaim.event, 25_100);
  await writer.post(
    service,
    writer.sign(author, {
      kind: "status.set",
      target: otherClaim.event.envelope.id,
      value: "deprecated",
    }),
    25_200,
  );
  const activeClaims = await readRecent(service);
  const retiredClaims = await readRecent(service, "?retired=1");
  const activeIds = (activeClaims.payload.items as { event: string }[]).map((item) => item.event);
  const retiredIds = (retiredClaims.payload.items as { event: string; status: string }[]);
  assert.equal(activeIds.includes(lone.event.envelope.id), true);
  assert.equal(activeIds.includes(claims.event.envelope.id), true);
  assert.equal(activeIds.includes(otherClaim.event.envelope.id), false);
  assert.equal(
    retiredIds.some(
      (item) => item.event === otherClaim.event.envelope.id && item.status === "deprecated",
    ),
    true,
  );
  assert.equal(
    retiredIds.some((item) => item.event === claims.event.envelope.id && item.status === "active"),
    true,
  );
});

test("B5 pages stop at 20 visible or 100 examined rows and reject a bad cursor", async (context) => {
  const dir = await directory("jvc-recent-b5-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 30_000 };
  const { path, coordinator, objects, service } = openService(dir, () => clock.value);
  context.after(() => coordinator.close());
  const author = new Uint8Array(32).fill(51);
  const root = new Uint8Array(32).fill(52);
  const writer = new Writer(clock);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  (service.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(service, view, 30_000);
  const probe = await readRecent(service);
  assert.equal(probe.response.status, 200, JSON.stringify(probe.payload));
  const spelling = (index: number) =>
    `jbovlacku${index.toString(36).padStart(4, "0")}`;
  const make = (index: number) => writer.define(author, spelling(index), `text ${index}`);
  const bodyHashes = new Set<string>();
  const old: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const event = make(index);
    bodyHashes.add(event.envelope.header.content!.hash);
    await writer.post(service, event, 31_000 + index);
    old.push(event.envelope.id);
  }
  for (let index = 0; index < 101; index += 1) {
    const event = make(100 + index);
    await writer.post(service, { envelope: event.envelope, body: null }, 32_000 + index);
  }
  const fresh: string[] = [];
  for (let index = 0; index < 20; index += 1) {
    const event = make(300 + index);
    bodyHashes.add(event.envelope.header.content!.hash);
    await writer.post(service, event, 33_000 + index);
    fresh.push(event.envelope.id);
  }
  const expected = [...fresh].reverse().concat([...old].reverse());
  const seen: string[] = [];
  let cursor: string | null = null;
  const examined: number[] = [];
  let bodyReads = 0;
  const originalGet = objects.get.bind(objects);
  objects.get = async (hash: string) => {
    if (bodyHashes.has(hash)) bodyReads += 1;
    return originalGet(hash);
  };
  const calls: { below: number | null; limit: number; got: number }[] = [];
  const originalRead = coordinator.readSubmissions!.bind(coordinator);
  coordinator.readSubmissions = async (below, limit) => {
    const got = await originalRead(below, limit);
    calls.push({ below, limit, got: got.length });
    return got;
  };
  const warm = await readRecent(service);
  assert.equal(warm.response.status, 200);
  const known = rows(path);
  bodyReads = 0;
  calls.length = 0;
  for (let page = 0; page < 5; page += 1) {
    const query: string = cursor === null ? "" : `?after=${cursor}`;
    const result: { response: Response; payload: Record<string, unknown> } =
      await readRecent(service, query);
    assert.equal(result.response.status, 200, JSON.stringify(result.payload));
    const items = result.payload.items as { event: string }[];
    seen.push(...items.map((item) => item.event));
    const next = result.payload.next as string | null;
    if (next === null) break;
    const number = cursorNumber(next);
    examined.push(number);
    assert.equal(next, String(number));
    cursor = next;
  }
  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, seen.length);
  assert.deepEqual(examined, [
    known.find((row) => row.event === fresh[0])!.number,
    7,
  ]);
  assert.equal(bodyReads, expected.length);
  for (const call of calls) {
    assert.ok(call.limit <= 100);
    assert.ok(call.got <= call.limit);
  }
  assert.ok(calls.reduce((sum, call) => sum + call.got, 0) <= 101 * 3);

  const bad = async (query: string, status: number, code: string) => {
    const result = await readRecent(service, query);
    assert.equal(result.response.status, status, query);
    assert.equal(result.payload.code, code, query);
    assert.equal(Object.hasOwn(result.payload, "items"), false, query);
  };
  await bad("?after=ABCDEF.1", 400, "bad_cursor");
  await bad("?after=abc.1", 400, "bad_cursor");
  await bad("?after=0", 400, "bad_cursor");
  await bad("?after=01", 400, "bad_cursor");
  await bad(`?after=${"9".repeat(17)}`, 400, "bad_cursor");
  const ignored = await readRecent(service, "?limit=1&retired=0&utm_source=share");
  assert.equal(ignored.response.status, 200, JSON.stringify(ignored.payload));
  assert.equal(Object.hasOwn(ignored.payload, "items"), true);
  const good = await readRecent(service);
  const goodCursor = String(good.payload.next);
  const added = writer.define(author, spelling(900), "later text");
  await writer.post(service, added, 40_000);
  const continued = await readRecent(service, `?after=${goodCursor}`);
  assert.equal(continued.response.status, 200, JSON.stringify(continued.payload));
  assert.equal(
    (continued.payload.items as { event: string }[]).some(
      (item) => item.event === added.envelope.id,
    ),
    false,
  );
  const refreshed = await readRecent(service);
  assert.equal(refreshed.response.status, 200);
  assert.equal(
    (refreshed.payload.items as { event: string }[])[0].event,
    added.envelope.id,
  );
});

test("B6 a paused evaluation hides a new row until restart and packages leave the log", async (context) => {
  const dir = await directory("jvc-recent-b6-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 50_000 };
  const path = join(dir, "coordinator.sqlite");
  let coordinator = new SqliteCoordinator(path);
  const objects = new FileObjectStore(join(dir, "objects"));
  const checkpoints = () =>
    new FileCheckpointStore(join(dir, "evaluation-cache"), coordinator);
  const options = {
    serverId: SERVER,
    policyUrl: "https://example.invalid/policy",
    now: () => clock.value,
    asyncMaterialization: true,
    coreVersion: "synthetic-loaded-artifact:1",
    checkpointIntervalMs: 60_000,
    parts: new MemoryPartStore(),
  };
  let service = new DictionaryService(objects, coordinator, {
    ...options,
    checkpoints: checkpoints(),
  });
  const author = new Uint8Array(32).fill(61);
  const root = new Uint8Array(32).fill(62);
  const writer = new Writer(clock);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  (service.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(service, view, 50_000);
  await service.flushMaterialization();
  const probe = await readRecent(service);
  assert.equal(probe.response.status, 200, JSON.stringify(probe.payload));
  const first = writer.define(author, "jbovlackub6first", "first place");
  const second = writer.define(author, "jbovlackub6second", "second place");
  await writer.post(service, first, 51_000);
  await service.flushMaterialization();
  let releasePause = () => {};
  const gate = new Promise<void>((resolve) => {
    releasePause = resolve;
  });
  (service as unknown as { background?: Promise<void> }).background = gate;
  await writer.post(service, second, 52_000);
  const lagged = await readRecent(service);
  assert.equal(lagged.response.status, 200, JSON.stringify(lagged.payload));
  assert.deepEqual(
    (lagged.payload.items as { event: string }[]).map((item) => item.event),
    [first.envelope.id],
  );
  assert.equal(rows(path).some((row) => row.event === second.envelope.id), true);
  (service as unknown as { background?: Promise<void> }).background = undefined;
  releasePause();
  const pausedMetadata = await coordinator.loadMetadata();
  const pausedSnapshot = await coordinator.getSnapshot(pausedMetadata.snapshot!);
  (
    service as unknown as { queueMaterialization(snapshot: unknown): void }
  ).queueMaterialization(pausedSnapshot);
  await service.flushMaterialization();
  const resumed = await readRecent(service);
  const resumedItems = resumed.payload.items as {
    event: string;
    admitted_at: number;
    server: string;
  }[];
  assert.deepEqual(
    resumedItems.map((item) => item.event),
    [second.envelope.id, first.envelope.id],
  );
  assert.deepEqual(
    resumedItems.map((item) => item.admitted_at),
    [52_000, 51_000],
  );
  assert.deepEqual(
    resumedItems.map((item) => item.server),
    [SERVER, SERVER],
  );
  const beforePackage = rows(path);
  const packaged = await service.fetch(
    new Request("http://localhost/api/v1/packages/en"),
  );
  assert.equal(packaged.status, 200);
  assert.deepEqual(rows(path), beforePackage);

  coordinator.close();
  coordinator = new SqliteCoordinator(path);
  service = new DictionaryService(objects, coordinator, {
    ...options,
    selectedView: view.envelope.id,
  });
  await service.initialize();
  await service.flushMaterialization();
  const cold = await readRecent(service);
  assert.deepEqual(cold.payload.items, resumed.payload.items);

  coordinator.close();
  coordinator = new SqliteCoordinator(path);
  service = new DictionaryService(objects, coordinator, {
    ...options,
    selectedView: view.envelope.id,
    checkpoints: checkpoints(),
  });
  await service.flushMaterialization();
  const restored = await readRecent(service);
  assert.deepEqual(restored.payload.items, resumed.payload.items);

  const beforeImport = rows(path);
  coordinator.close();
  const source = await readFile(
    new URL("../../importer/fixtures/lensisku-sample.json", import.meta.url),
  );
  const manifest = JSON.parse(
    await readFile(
      new URL("../../importer/fixtures/lensisku-sample.manifest.json", import.meta.url),
      "utf8",
    ),
  ) as CaptureManifest;
  const imported = importCapture({
    sourceBytes: source,
    manifest,
    seed: new Uint8Array(32).fill(63),
    roots: [],
  });
  const proposal = join(dir, "proposal");
  await publishProposal(proposal, source, manifest, imported);
  await loadImportProposal({ proposal, directory: dir });
  assert.deepEqual(rows(path), beforeImport);
  coordinator = new SqliteCoordinator(path);
  context.after(() => coordinator.close());
});

test("B7 a failed retained body read returns storage_unavailable", async (context) => {
  const dir = await directory("jvc-recent-b7-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 60_000 };
  const { coordinator, objects, service } = openService(dir, () => clock.value);
  context.after(() => coordinator.close());
  const author = new Uint8Array(32).fill(71);
  const root = new Uint8Array(32).fill(72);
  const writer = new Writer(clock);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  (service.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(service, view, 60_000);
  const probe = await readRecent(service);
  assert.equal(probe.response.status, 200, JSON.stringify(probe.payload));
  const event = writer.define(author, "jbovlackub7wordaa", "stored place");
  await writer.post(service, event, 61_000);
  const warm = await readRecent(service);
  assert.equal(warm.response.status, 200);
  const hash = event.envelope.header.content!.hash;
  const originalGet = objects.get.bind(objects);
  objects.get = async (key: string) => (key === hash ? null : originalGet(key));
  const failed = await readRecent(service);
  assert.equal(failed.response.status, 503);
  assert.equal(failed.payload.code, "storage_unavailable");
  assert.equal(failed.payload.event, event.envelope.id);
  assert.equal(Object.hasOwn(failed.payload, "items"), false);
});

test("B14 the recent read uses the primary key and stays inside the page bounds", async (context) => {
  const dir = await directory("jvc-recent-b14-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 70_000 };
  await mkdir(dir + "-small", { recursive: true });
  const small = openService(dir + "-small", () => clock.value);
  context.after(async () => {
    small.coordinator.close();
    await rm(dir + "-small", { recursive: true, force: true });
  });
  const author = new Uint8Array(32).fill(81);
  const root = new Uint8Array(32).fill(82);
  const writer = new Writer(clock);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  (small.service.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(small.service, view, 70_000);
  const probe = await readRecent(small.service);
  assert.equal(probe.response.status, 200, JSON.stringify(probe.payload));
  await writer.post(small.service, writer.define(author, "jbovlackusmallaax", "small place"), 71_000);
  await readRecent(small.service);
  const smallStart = performance.now();
  const smallPage = await readRecent(small.service);
  const smallMs = performance.now() - smallStart;
  assert.equal(smallPage.response.status, 200);
  assert.equal((smallPage.payload.items as unknown[]).length, 1);
  console.log(`B14 small-page ms=${smallMs.toFixed(1)}`);

  const opened = openService(dir, () => clock.value);
  context.after(() => opened.coordinator.close());
  opened.coordinator.close();
  const db = new DatabaseSync(opened.path);
  db.exec("PRAGMA busy_timeout=5000");
  const insert = db.prepare(
    "INSERT INTO submissions(number, event, admitted_at, server) VALUES(?,?,?,?)",
  );
  db.exec("BEGIN");
  for (let number = 1; number <= 20_000; number += 1)
    insert.run(number, `jve1:${number.toString(16).padStart(64, "0")}`, number, "hidden-row");
  db.exec("COMMIT");
  db.close();
  const coordinator = new SqliteCoordinator(opened.path);
  context.after(() => coordinator.close());
  const service = new DictionaryService(opened.objects, coordinator, {
    serverId: SERVER,
    policyUrl: "https://example.invalid/policy",
    now: () => clock.value,
    selectedView: view.envelope.id,
  });
  await writer.post(service, view, 72_000);
  const largeWriter = new Writer(clock);
  const largeAuthor = new Uint8Array(32).fill(83);
  const largeText = "x".repeat(8000);
  const ids: string[] = [];
  const bodyHashes = new Set<string>();
  for (let index = 0; index < 20; index += 1) {
    const event = largeWriter.define(
      largeAuthor,
      `jbovlackularge${index.toString(36).padStart(2, "0")}`,
      largeText,
    );
    bodyHashes.add(event.envelope.header.content!.hash);
    await writer.post(service, event, 80_000 + index);
    ids.push(event.envelope.id);
  }
  const before = rows(opened.path).length;
  const extra = largeWriter.define(largeAuthor, "jbovlackuoneextra", "one more");
  bodyHashes.add(extra.envelope.header.content!.hash);
  await writer.post(service, extra, 90_000);
  assert.equal(rows(opened.path).length, before + 1);

  const sql = await import("../src/submissions.ts");
  assert.equal(sql.RECENT_RANGE_SQL, RANGE_SQL);
  assert.equal(sql.RECENT_HEAD_SQL, HEAD_SQL);
  const planDb = new DatabaseSync(opened.path);
  planDb.exec("PRAGMA busy_timeout=5000");
  const plans = [
    planDb.prepare(`EXPLAIN QUERY PLAN ${RANGE_SQL}`).all(1, 100),
    planDb.prepare(`EXPLAIN QUERY PLAN ${HEAD_SQL}`).all(100),
  ].map((rows) => rows.map((row) => String(row.detail)).join(" "));
  planDb.close();
  for (const plan of plans) {
    assert.match(plan, /SEARCH/);
    assert.match(plan, /INTEGER PRIMARY KEY/);
    assert.equal(plan.includes("SCAN"), false, plan);
  }
  console.log(`B14 plan=${plans.join(" | ")}`);

  const calls: { got: number; limit: number }[] = [];
  let bodyReads = 0;
  const originalRead = coordinator.readSubmissions!.bind(coordinator);
  coordinator.readSubmissions = async (below, limit) => {
    const got = await originalRead(below, limit);
    calls.push({ got: got.length, limit });
    return got;
  };
  const originalGet = opened.objects.get.bind(opened.objects);
  opened.objects.get = async (hash: string) => {
    if (bodyHashes.has(hash)) bodyReads += 1;
    return originalGet(hash);
  };
  await readRecent(service);
  bodyReads = 0;
  calls.length = 0;
  const measure = async (query: string, label: string) => {
    bodyReads = 0;
    calls.length = 0;
    const start = performance.now();
    const page = await readRecent(service, query);
    const ms = performance.now() - start;
    assert.equal(page.response.status, 200, JSON.stringify(page.payload));
    const got = calls.reduce((sum, call) => sum + call.got, 0);
    for (const call of calls) {
      assert.ok(call.limit <= 100);
      assert.ok(call.got <= call.limit);
    }
    assert.ok(got <= 101, label);
    assert.ok(bodyReads <= 20, `${label} bodies ${bodyReads}`);
    console.log(
      `B14 ${label} ms=${ms.toFixed(1)} rows=${got} bodies=${bodyReads} items=${(page.payload.items as unknown[]).length}`,
    );
    return page;
  };
  const first = await measure("", "first-page");
  assert.equal((first.payload.items as { event: string }[])[0].event, extra.envelope.id);
  assert.equal((first.payload.items as unknown[]).length, 20);
  const filtered = await measure("?retired=1&new=1&unreviewed=1", "filtered-first-page");
  assert.deepEqual(filtered.payload, first.payload);
  const hidden = await measure("?after=20001", "hidden-window");
  assert.equal((hidden.payload.items as unknown[]).length, 0);
  assert.notEqual(hidden.payload.next, null);
  const filteredGap = await measure("?new=1&unreviewed=1&after=20001", "filtered-gap");
  assert.deepEqual(filteredGap.payload, hidden.payload);
  const tail = await measure("?after=101", "tail");
  assert.equal(tail.payload.next, null);
  assert.equal((tail.payload.items as unknown[]).length, 0);
});

test("a new record between the first page and older does not repeat or skip", async (context) => {
  const dir = await directory("jvc-recent-arrive-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 80_000 };
  const { coordinator, service } = openService(dir, () => clock.value);
  context.after(() => coordinator.close());
  const author = new Uint8Array(32).fill(84);
  const root = new Uint8Array(32).fill(85);
  const writer = new Writer(clock);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  (service.options as { selectedView?: string }).selectedView = view.envelope.id;
  await writer.post(service, view, 80_000);
  const probe = await readRecent(service);
  assert.equal(probe.response.status, 200, JSON.stringify(probe.payload));
  const ids: string[] = [];
  for (let index = 0; index < 21; index += 1) {
    const event = writer.define(
      author,
      `jbovlackuarr${index.toString(36).padStart(2, "0")}`,
      `place ${index}`,
    );
    await writer.post(service, event, 81_000 + index);
    ids.push(event.envelope.id);
  }
  const first = await readRecent(service);
  assert.equal(first.response.status, 200, JSON.stringify(first.payload));
  const firstIds = (first.payload.items as { event: string }[]).map((item) => item.event);
  assert.equal(firstIds.length, 20);
  const cursor = String(first.payload.next);
  assert.notEqual(cursor, "null");
  const added = writer.define(author, "jbovlackuarrlate", "late place");
  await writer.post(service, added, 82_000);
  const older = await readRecent(service, `?after=${encodeURIComponent(cursor)}`);
  assert.equal(older.response.status, 200, JSON.stringify(older.payload));
  assert.equal(older.payload.code, undefined);
  const olderIds = (older.payload.items as { event: string }[]).map((item) => item.event);
  assert.equal(olderIds.includes(added.envelope.id), false);
  assert.equal(olderIds.some((id) => firstIds.includes(id)), false);
  assert.deepEqual([...firstIds, ...olderIds], [...ids].reverse());
  const again = await readRecent(service);
  assert.equal(
    (again.payload.items as { event: string }[])[0].event,
    added.envelope.id,
  );
});

test("recent filters use arrival order and site judgments", async (context) => {
  const dir = await directory("jvc-recent-filters-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 10_000 };
  const writer = new Writer(clock);
  const author = new Uint8Array(32).fill(81);
  const heir = new Uint8Array(32).fill(82);
  const reviewer = new Uint8Array(32).fill(83);
  const root = new Uint8Array(32).fill(84);
  const pendingReviewer = new Uint8Array(32).fill(85);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  const options = { selectedView: view.envelope.id };
  let { service, coordinator, path } = openService(dir, () => clock.value, options);
  context.after(() => coordinator.close());
  const post = (record: unknown) => writer.post(service, record, clock.value + 1000);
  const define = (spelling: string, language: string, text: string) => {
    const { word, body } = definitionBody(spelling, text, "fuhivla");
    return writer.sign(author, {
      kind: "definition.publish", word: wordId(word), language, parents: [], origin: "native",
    }, { ...body, language });
  };
  const ids = async (query: string) => {
    const { response, payload } = await readRecent(service, query);
    assert.equal(response.status, 200);
    return (payload.items as { event: string }[]).map(({ event }) => event);
  };
  const judge = (key: Uint8Array, target: string, value: string) =>
    post(writer.sign(key, { kind: "judgment.set", target, value }));

  await post(view);
  const retired = define("jbovlackuretaa", "en", "retired meaning");
  await post(retired);
  await post(writer.sign(author, {
    kind: "status.set", target: retired.envelope.id, value: "deprecated",
  }));
  const later = define("jbovlackuretaa", "fr", "later meaning");
  await post(later);
  const first = define("jbovlackudubaa", "en", "first meaning");
  const second = define("jbovlackudubaa", "fr", "second meaning");
  await service.admitMany([first, second].map((record) => utf8(JSON.stringify(record))), true);
  const revised = writer.define(author, "jbovlackudubaa", "revised meaning", [first.envelope.id]);
  await post(revised);
  const claim = writer.claim(author, "jbovlackudubaa", "jbu").event;
  await post(claim);

  const assertNewWords = async () => {
    assert.deepEqual(await ids("?new=1"), [first.envelope.id]);
    assert.deepEqual(await ids("?new=1&retired=1"), [first.envelope.id, retired.envelope.id]);
  };
  await context.test("the first definition wins across languages and retirement", assertNewWords);
  await judge(author, first.envelope.id, "bless");
  const transfer = writer.sign(author, { kind: "identity.transfer", successor: identityFromSeed(heir) });
  await post(transfer);
  await post(writer.sign(heir, { kind: "identity.accept", transfer: transfer.envelope.id }));
  await judge(heir, first.envelope.id, "curse");
  const unseen = [revised, second, first, later].map((record) => record.envelope.id);
  await post(writer.sign(pendingReviewer, {
    kind: "judgment.set", target: first.envelope.id, value: "curse",
  }, null, ["jve1:" + "a".repeat(64)]));
  await context.test("the author's keys and pending evidence leave a definition visible", async () => {
    assert.deepEqual(await ids("?unreviewed=1"), unseen);
  });
  await judge(reviewer, first.envelope.id, "curse");
  await context.test("a reviewer without score weight removes only the judged record", async () => {
    assert.deepEqual(await ids("?unreviewed=1"), unseen.filter((id) => id !== first.envelope.id));
  });
  await context.test("all three filters can apply at once", async () => {
    assert.deepEqual(await ids("?retired=1&new=1&unreviewed=1"), [retired.envelope.id]);
  });
  await judge(reviewer, first.envelope.id, "clear");
  await context.test("clearing a review brings the record back", async () => {
    assert.deepEqual(await ids("?unreviewed=1"), unseen);
  });

  coordinator.close();
  ({ service, coordinator } = openService(dir, () => clock.value, options));
  await assertNewWords();
  assert.deepEqual(await ids("?retired=1&new=1&unreviewed=1"), [first.envelope.id, retired.envelope.id]);

  coordinator.close();
  const old = new DatabaseSync(path);
  old.exec("DROP TABLE IF EXISTS first_definitions");
  old.close();
  ({ service, coordinator } = openService(dir, () => clock.value, options));
  await assertNewWords();
});

test("first definition index skips an inert offline record on insert and upgrade", async (context) => {
  const dir = await directory("jvc-recent-inert-");
  context.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 10_000 };
  const writer = new Writer(clock);
  const author = new Uint8Array(32).fill(86);
  const root = new Uint8Array(32).fill(87);
  const view = writer.sign(root, { kind: "view.publish", parents: [] }, viewBody(root));
  const options = { selectedView: view.envelope.id };
  let { service, coordinator, path } = openService(dir, () => clock.value, options);
  context.after(() => coordinator.close());
  await writer.post(service, view, clock.value + 1000);

  const inert = {
    envelope: signHeader(author, {
      version: 1,
      issuer: identityFromSeed(author),
      previous: [],
      nonce: "1".padStart(32, "0"),
      action: null,
      content: null,
    } as unknown as Header),
    body: null,
  };
  const admitted = await service.admitMany([utf8(JSON.stringify(inert))]);
  assert.equal(admitted.receipts[0].admission, "accepted");
  assert.equal(admitted.receipts[0].interpretation, "inert");

  const defined = writer.define(author, "jbovlackuinertaa", "defined after inert");
  await writer.post(service, defined, clock.value + 2000);
  const word = defined.envelope.header.action.word as string;
  const check = async () => {
    assert.notEqual(await coordinator.getEvent(inert.envelope.id), null);
    assert.notEqual(await coordinator.getEvent(defined.envelope.id), null);
    const db = new DatabaseSync(path);
    try {
      const indexed = db
        .prepare("SELECT word, event FROM first_definitions ORDER BY position")
        .all()
        .map((row) => ({ word: String(row.word), event: String(row.event) }));
      assert.deepEqual(indexed, [{ word, event: defined.envelope.id }]);
    } finally {
      db.close();
    }
    const { response, payload } = await readRecent(service, "?new=1");
    assert.equal(response.status, 200);
    assert.deepEqual(
      (payload.items as { event: string }[]).map(({ event }) => event),
      [defined.envelope.id],
    );
  };
  await check();

  coordinator.close();
  const old = new DatabaseSync(path);
  old.exec("DROP TABLE IF EXISTS first_definitions");
  old.close();
  ({ service, coordinator } = openService(dir, () => clock.value, options));
  await check();
});
