import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Worker } from "node:worker_threads";
import { FileCheckpointStore } from "../../../apps/server/src/checkpoint.ts";
import { NodeEvaluationRuntime } from "../../../apps/server/src/evaluation.ts";
import {
  SqliteCoordinator,
  type CheckpointPin,
} from "../../../apps/server/src/storage.ts";
import {
  canonicalize,
  createEvent,
  identityFromSeed,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import * as stateExport from "../../core/src/state-export.ts";
import type { CheckpointBinding, CheckpointStore } from "../src/checkpoint.ts";
import {
  buildPackages,
  splitPackageEntries,
  type PackageRecord,
} from "../src/packages.ts";
import { Slices } from "../src/event-loop.ts";
import { KeptIdentities } from "../src/kept-identities.ts";
import { DictionaryService } from "../src/service.ts";
import {
  MemoryPartStore,
  SnapshotEvents,
  type ObjectStore,
  type Snapshot,
} from "../src/storage.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

const authorSeed = new Uint8Array(32).fill(42);
const heirSeed = new Uint8Array(32).fill(43);
let author: string;
let heir: string;
before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
  author = identityFromSeed(authorSeed);
  heir = identityFromSeed(heirSeed);
});

/**
 * Every look at the clock ends the current slice, so each place that can give a
 * turn gives one. `turn()` counts real turns of the event loop.
 */
function endlessClock(t: TestContext): () => number {
  let clock = performance.now();
  t.mock.method(performance, "now", () => (clock += 1000));
  let turns = 0;
  let live = true;
  const count = () => {
    turns++;
    if (live) setImmediate(count);
  };
  setImmediate(count);
  t.after(() => {
    live = false;
  });
  return () => turns;
}
const sha = (n: number) => "sha256:" + n.toString(16).padStart(64, "0");
const event = (n: number) =>
  "jve1:" + (n * 7919).toString(16).padStart(8, "0").padEnd(64, "0");
const snapshot = {
  snapshot: sha(1),
  events: SnapshotEvents.fromRecord({}),
} as Snapshot;
const noObjects: ObjectStore = {
  async get() {
    throw new Error("Prepared records need no object.");
  },
  async put() {
    throw new Error("Parts have their own store.");
  },
};
class RecordingParts extends MemoryPartStore {
  order: [string, string][] = [];
  async put(hash: string, bytes: Uint8Array) {
    this.order.push([hash, Buffer.from(bytes).toString()]);
    await super.put(hash, bytes);
  }
}
/** Rows in two languages, with other scripts and one long text. */
function records(
  count: number,
  seen?: (row: number) => unknown,
): PackageRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: event(i + 1),
    kind: "definition.publish" as const,
    issuer: "ed25519:" + "a".repeat(64),
    word: "jvw1:" + String(i % 9),
    body_hash: sha(i + 100),
    envelope_hash: sha(i + 5000),
    missing: false,
    body: {
      word: { language: "jbo", spelling: "klama" },
      language: i % 3 ? "en" : "ja",
      text: [
        [i === 4 ? "行く 🦊 é ".repeat(30000) : `x${i} goes "far" \\ away`],
      ],
      glosses: [
        {
          get text() {
            seen?.(i);
            return `来る ${i}`;
          },
        },
      ],
      notes: i % 2 ? [["note"]] : [],
      classification: { kind: "gismu", selmaho: [] },
      legacy: null,
    },
  }));
}
const build = async (rows: PackageRecord[], done?: () => void) => {
  const parts = new RecordingParts();
  const packages = await buildPackages(
    snapshot,
    noObjects,
    rows,
    undefined,
    true,
    rows.map((row) => row.id),
    undefined,
    Object.fromEntries(rows.map((row) => [row.id, "active" as const])),
    "jve1:" + "f".repeat(64),
    parts,
    { maxRows: 7 },
  );
  done?.();
  // JSON also shows the order of the keys.
  return JSON.stringify([packages, parts.order]);
};

test("a package build gives a turn between the rows of each phase and keeps every byte", async (t) => {
  const whole = await build(records(60));
  assert.notEqual(await build(records(59)), whole);
  const turn = endlessClock(t);
  const seen = Array.from({ length: 60 }, () => new Set<number>());
  let building = true;
  const sliced = await build(
    records(60, (row) => building && seen[row].add(turn())),
    () => (building = false),
  );
  // Both package versions encode each row, and the search index reads it.
  for (const turns of seen) assert.ok(turns.size >= 3, `${turns.size} turns`);
  assert.equal(
    new Set(seen.flatMap((turns) => [...turns])).size,
    seen.reduce((sum, turns) => sum + turns.size, 0),
    "two rows shared a turn",
  );
  assert.equal(sliced, whole);
});

test("package parts hold exactly the canonical bytes of their rows", () => {
  const texts = ["", "行く 🦊", 'a "b" \\ \u0000', "é".repeat(400_000), "x"];
  // Enough rows to fill more than one shared block.
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    event: "jve1:" + i.toString(16).padStart(64, "0"),
    z: i,
    a: texts[i % 700 < 5 ? i % 700 : 4].padEnd(500, "é"),
  }));
  const parts = splitPackageEntries(rows, { maxRows: 100 });
  const text = parts.map(({ bytes }) => Buffer.from(bytes).toString());
  assert.deepEqual(
    text.flatMap((part) => JSON.parse(part)),
    rows,
  );
  assert.equal(
    text.map((part) => part.slice(1, -1)).join(),
    rows.map((row) => canonicalize(utf8(JSON.stringify(row)))).join(),
  );
});

/** A state with every shape that a cut must respect. */
function exportedState(count: number) {
  const id = (i: number) => event(i + 1);
  const rows = <T>(row: (i: number) => T) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [id(i), row(i)]),
    );
  return {
    state_export_version: stateExport.STATE_EXPORT_VERSION,
    selected_view: 'a "quoted" {view}, [\\',
    available: true,
    reasons: ["one", "two, {three}"],
    receipts: rows((i) => ({
      interpretation: "effective",
      body: 'present\\"},{',
      reasons: i % 2 ? [] : ["é 🦊", "}"],
    })),
    publications: rows((i) => ({
      id: id(i),
      word: `w${i % 5}`,
      account: null,
    })),
    accounts: {},
    publication_statuses: {},
    account_controls: { "https://a.example#1": { chain: [[1, 2], []] } },
    policy: null,
    lifecycle: {
      key_actor: { k: "a" },
      groups: { a: ["k"] },
      successor: {},
      suspended: {},
      retired: [],
      compromised: [],
      ignored_safe: {},
    },
    registers: {},
    judgments: { [id(0)]: { a: "bless" } },
  };
}
/** Answers like the evaluation worker, with prepared states. */
class FakeWorker extends EventEmitter {
  sent: string[] = [];
  constructor(private answers: Record<string, unknown>) {
    super();
  }
  start() {
    setImmediate(() => this.emit("message", { id: 0 }));
    return this as unknown as Worker;
  }
  postMessage({ id, operation }: { id: number; operation: string }) {
    this.sent.push(operation);
    let value = this.answers[operation];
    if (["restore", "state", "finish"].includes(operation)) {
      const delta = value as { base_session?: string };
      const kind = delta.base_session ? "delta" : "state";
      const bytes = utf8(JSON.stringify(value));
      value = {
        kind,
        bytes,
        frames: kind === "state" ? stateExport.stateFrames(bytes) : [],
        state_export_version: stateExport.STATE_EXPORT_VERSION,
      };
    }
    setImmediate(() => this.emit("message", { id, value }));
  }
  async terminate() {
    return 0;
  }
}
const frozen = (value: unknown): boolean =>
  !value ||
  typeof value !== "object" ||
  (Object.isFrozen(value) && Object.values(value).every(frozen));

test("a full state and a delta arrive in parts, equal one parse, and a wrong parent uses the full state", async (t) => {
  const base = exportedState(3000);
  const changed = { interpretation: "inert", body: "present", reasons: ["x"] };
  const delta = {
    version: stateExport.STATE_EXPORT_VERSION,
    base_session: "parent",
    receipts: { [event(9)]: changed, [event(9000)]: changed },
    registers: { r: { v: 1 } },
    judgments: { [event(1)]: { b: "curse" }, [event(2)]: { b: "bless" } },
    lifecycle: { key_actor: { k2: "a" }, groups: { a: ["k", "k2"] } },
  };
  const patched = {
    ...base,
    receipts: { ...base.receipts, ...delta.receipts },
    registers: delta.registers,
    judgments: {
      [event(1)]: { a: "bless", b: "curse" },
      [event(2)]: { b: "bless" },
    },
    lifecycle: {
      ...base.lifecycle,
      key_actor: { k: "a", k2: "a" },
      groups: { a: ["k", "k2"] },
    },
  };
  const turn = endlessClock(t);
  for (const identity of ["parent", "another"]) {
    const workers = [
      new FakeWorker({ restore: base, checkpoint: Uint8Array.of(1) }),
      new FakeWorker({ fork: identity, finish: delta, state: patched }),
    ];
    const queue = [...workers];
    const runtime = new NodeEvaluationRuntime(new Uint8Array(), {
      workerFactory: () => queue.shift()!.start(),
    });
    let start = turn();
    const parent = await runtime.restore(Uint8Array.of(1), "binding");
    assert.ok(turn() - start > 60, `the state took ${turn() - start} turns`);
    assert.equal(JSON.stringify(parent.state), JSON.stringify(base));
    assert.ok(frozen(parent.state));
    const builder = await parent.fork({} as never);
    start = turn();
    const child = await builder.finish();
    assert.ok(turn() - start > 40, `the delta took ${turn() - start} turns`);
    assert.equal(JSON.stringify(child.state), JSON.stringify(patched));
    assert.ok(frozen(child.state));
    assert.equal(JSON.stringify(parent.state), JSON.stringify(base));
    assert.equal(
      child.state.publications === parent.state.publications,
      identity === "parent",
    );
    assert.equal(workers[1].sent.includes("state"), identity !== "parent");
    await runtime.close();
  }
});

test("a worker that stops while its state arrives rejects the evaluation", async (t) => {
  endlessClock(t);
  const worker = new FakeWorker({ restore: exportedState(3000) });
  const runtime = new NodeEvaluationRuntime(new Uint8Array(), {
    workerFactory: () => worker.start(),
  });
  const restored = runtime.restore(Uint8Array.of(1), "binding");
  while (!worker.sent.includes("restore"))
    await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 9; i++)
    await new Promise((resolve) => setImmediate(resolve));
  worker.emit("exit", 1);
  await assert.rejects(restored, /stopped/);
  assert.equal(runtime.liveWorkers, 0);
});

test("a checkpoint save and load give turns between their rows", async (t) => {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "responsive-"));
  t.after(() => rm(directory, { recursive: true }));
  const turn = endlessClock(t);
  const seen = new Set<number>();
  const entry = (i: number) => ({
    event: event(i + 1),
    word: { language: "jbo" as const, spelling: "klama" },
    language: "en",
    glosses: [{ text: "行く 🦊" }],
    get plain_text() {
      seen.add(turn());
      return i === 5 ? "é".repeat(300000) : `text ${i}`;
    },
    classification: { kind: "gismu" },
    body: sha(i),
  });
  const entries = Array.from({ length: 6000 }, (_, i) => entry(i));
  const statuses = Object.fromEntries(
    entries.map(({ event }) => [event, "active" as const]),
  );
  const payload = {
    core: new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251),
    packages: {
      entries,
      searchDefinitions: statuses,
      effectiveDefinitions: null,
      effectiveClaims: [],
      packages: {},
      packages2: {},
    },
  };
  const binding: CheckpointBinding = {
    schema: 1,
    snapshot: sha(1),
    logical_inventory: sha(2),
    position: 7,
    view: "jve1:" + "3".repeat(64),
    core_version: "core",
    limits: null,
  };
  let pin: CheckpointPin | null = null;
  const store = new FileCheckpointStore(directory, {
    checkpointPin: () => pin,
    pinCheckpoint(_binding, value) {
      pin = value;
      return true;
    },
  });
  await store.save(binding, payload);
  assert.ok(seen.size > 10, `the rows were read in ${seen.size} turns`);
  const start = turn();
  const loaded = await store.load(binding);
  assert.ok(turn() - start > 25, `the load took ${turn() - start} turns`);
  assert.deepEqual(Buffer.from(loaded!.core), Buffer.from(payload.core));
  assert.equal(
    JSON.stringify(loaded!.packages),
    JSON.stringify({
      entries,
      effectiveDefinitions: null,
      effectiveClaims: [],
      searchDefinitions: statuses,
      packages: {},
      packages2: {},
    }),
  );
});

const seed = new Uint8Array(32).fill(41);
const definition = (n: number, language = "en") => {
  const word = { language: "jbo" as const, spelling: "klama" };
  return createEvent(
    seed,
    [],
    String(n).padStart(32, "0"),
    {
      kind: "definition.publish",
      word: wordId(word),
      language,
      parents: [],
      origin: "native",
    },
    {
      word,
      language,
      text: [[`go ${n}`]],
      frame: null,
      operands: [],
      glosses: [{ language, text: `go${n}`, sense: null }],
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
  );
};
const view = () =>
  createEvent(
    seed,
    [],
    "f".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "Responsive fixture",
      description: [],
      roots: [
        {
          identity: identityFromSeed(seed),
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
    },
  );
/** A part store that can hold a build at its next new part. */
class HeldParts extends MemoryPartStore {
  held?: { entered: () => void; gate: Promise<void> };
  puts = 0;
  hold() {
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    this.held = { entered, gate };
    return { reached, release };
  }
  async put(hash: string, bytes: Uint8Array) {
    this.puts++;
    const held = this.held;
    this.held = undefined;
    held?.entered();
    await held?.gate;
    await super.put(hash, bytes);
  }
}
async function host(checkpoints?: CheckpointStore) {
  const bytes = new Map<string, Uint8Array>();
  const objects: ObjectStore = {
    get: async (hash) => bytes.get(hash)?.slice() ?? null,
    put: async (hash, value) => void bytes.set(hash, value.slice()),
  };
  const coordinator = new MemoryCoordinator();
  const parts = new HeldParts();
  const selected = view();
  const open = (store = parts) =>
    new DictionaryService(objects, coordinator, {
      serverId: "responsive",
      policyUrl: "https://example.invalid/policy",
      asyncMaterialization: true,
      selectedView: selected.envelope.id,
      parts: store,
      checkpoints,
      coreVersion: checkpoints && "responsive-core",
    });
  const service = open();
  const send = async (
    to: DictionaryService,
    ...events: { envelope: unknown; body: unknown }[]
  ) =>
    (await to.admitMany(events.map((e) => utf8(JSON.stringify(e))))).snapshot;
  const admit = (...events: { envelope: unknown; body: unknown }[]) =>
    send(service, ...events);
  const read = async (path: string, from = service) => {
    const response = await from.fetchLocal(
      new Request("http://localhost/api/v1" + path),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<any>;
  };
  // Each publication, in order.
  const published: string[] = [];
  let completed: any;
  Object.defineProperty(service, "completed", {
    get: () => completed,
    set(value) {
      completed = value;
      published.push(value.snapshot.snapshot);
    },
  });
  return {
    service,
    open,
    send,
    admit,
    read,
    parts,
    published,
    selected,
    coordinator,
  };
}

test("a build that writes overtake becomes current before the newest, and the last state equals a fresh build", async (t) => {
  endlessClock(t);
  const h = await host();
  const late = definition(3, "fr");
  const [preferred, other] = JSON.parse(
    await readFile(
      new URL("./fixtures/signature-variants.json", import.meta.url),
      "utf8",
    ),
  );
  const first = await h.admit(h.selected, definition(1), other, {
    envelope: late.envelope,
    body: null,
  });
  await h.service.flushMaterialization();
  const before = await h.read("/manifest");
  assert.equal(before.snapshot, first);

  const { reached, release } = h.parts.hold();
  const overtaken = await h.admit(definition(2));
  await reached;
  // The old result answers while the build waits, and new writes commit.
  const during = await h.read("/manifest");
  assert.deepEqual(
    { ...during, accepted_cursor: 0 },
    { ...before, accepted_cursor: 0 },
  );
  assert.notEqual(during.accepted_cursor, during.materialized_cursor);
  // A late body changes the snapshot at the same position.
  const sameplace = await h.admit(late);
  // So does a second signature that the server prefers.
  const signed = await h.admit(preferred);
  assert.equal(
    (await h.read("/manifest")).accepted_cursor,
    during.accepted_cursor,
  );
  const last = await h.admit(definition(4));
  assert.equal(new Set([first, overtaken, sameplace, signed, last]).size, 5);
  release();
  await h.service.flushMaterialization();
  assert.deepEqual(h.published, [first, overtaken, last]);

  const fresh = h.open(new HeldParts());
  await fresh.flushMaterialization();
  const answer = await h.read("/manifest");
  assert.equal(answer.accepted_cursor, answer.materialized_cursor);
  assert.deepEqual(answer, await h.read("/manifest", fresh));
  for (const language of ["en", "fr"])
    for (const path of [
      `/packages/${language}`,
      `/search?q=go4&language=${language}`,
    ])
      assert.deepEqual(await h.read(path), await h.read(path, fresh));
});

test("thirty writes during one evaluation need one more evaluation", async (t) => {
  endlessClock(t);
  const h = await host();
  await h.admit(h.selected, definition(1));
  await h.service.flushMaterialization();
  const internals = h.service as any;
  const compute = internals.computeEvaluation.bind(h.service);
  let evaluations = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  internals.computeEvaluation = async (...args: unknown[]) => {
    evaluations++;
    await gate;
    return compute(...args);
  };
  const snapshots = new Set<string>();
  for (let n = 2; n < 32; n++) snapshots.add(await h.admit(definition(n)));
  assert.equal(snapshots.size, 30);
  release();
  await h.service.flushMaterialization();
  assert.ok(evaluations <= 2, `${evaluations} evaluations`);
  assert.equal((await h.read("/manifest")).snapshot, [...snapshots].at(-1));
});

test("a stop ends a package build at its next turn and publishes nothing", async (t) => {
  endlessClock(t);
  const h = await host();
  const first = await h.admit(h.selected, definition(1));
  await h.service.flushMaterialization();
  const { reached, release } = h.parts.hold();
  const last = await h.admit(definition(2));
  await reached;
  const puts = h.parts.puts;
  const stopped = h.service.prepareEvaluationShutdown();
  release();
  await stopped;
  await assert.rejects(h.service.flushMaterialization(), /stopped/);
  assert.equal(h.parts.puts, puts, "the build wrote another part");
  assert.deepEqual(h.published, [first]);
  const reopened = h.open(new HeldParts());
  await reopened.flushMaterialization();
  assert.equal((await h.read("/manifest", reopened)).snapshot, last);
});

const profile = (key: Uint8Array, name: string, previous: string[] = []) =>
  createEvent(
    key,
    previous,
    "a".repeat(32),
    { kind: "identity.profile" },
    { name, bio: [], links: [] },
  );
/** The author hands the key over, and the new key gets a profile. */
const handover = (previous: string) => {
  const transfer = createEvent(
    authorSeed,
    [previous],
    "b".repeat(32),
    { kind: "identity.transfer", successor: heir },
    null,
  );
  const accept = createEvent(
    heirSeed,
    [],
    "c".repeat(32),
    { kind: "identity.accept", transfer: transfer.envelope.id },
    null,
  );
  return [
    transfer,
    accept,
    profile(heirSeed, "New name", [accept.envelope.id]),
  ];
};
/** One checkpoint, as an adapter keeps it. */
class OneCheckpoint implements CheckpointStore {
  saved?: Parameters<CheckpointStore["save"]>;
  latestBinding = async () => this.saved?.[0] ?? null;
  load = async (binding: CheckpointBinding) =>
    binding.snapshot === this.saved?.[0].snapshot ? this.saved[1] : null;
  save = async (...saved: Parameters<CheckpointStore["save"]>) =>
    void (this.saved = saved);
}
/** The snapshots whose evaluation this service starts from now on. */
function evaluationsOf(service: DictionaryService): string[] {
  const internals = service as any;
  const compute = internals.computeEvaluation;
  const started: string[] = [];
  internals.computeEvaluation = function (...args: any[]) {
    started.push(args[0].snapshot);
    return compute.apply(this, args);
  };
  return started;
}

for (const start of ["published", "restored from the checkpoint"])
  test(`an open page keeps its identity answers when its snapshot was ${start} and writes follow`, async () => {
    const checkpoints = new OneCheckpoint();
    const h = await host(checkpoints);
    const old = profile(authorSeed, "Old name");
    const opened = await h.admit(h.selected, definition(1), old);
    await h.service.flushMaterialization();
    const path = (key: string, snapshot = opened, view = "") =>
      `/identities/${key}?snapshot=${snapshot}${view && "&view=" + view}`;
    const before = [
      await h.read(path(author)),
      await h.read(path(heir)),
      await h.read(path(author, opened, h.selected.envelope.id)),
    ];
    assert.equal(before[0].profile.claims[0].body.name, "Old name");
    assert.equal(before[0].successor, null);
    assert.equal(before[1].profile.state, "none");
    let service = h.service;
    if (start !== "published") {
      await service.prepareEvaluationShutdown();
      assert.equal(checkpoints.saved?.[0].snapshot, opened);
      service = h.open();
      await service.initialize();
    }
    const started = evaluationsOf(service);
    const second = await h.send(service, ...handover(old.envelope.id));
    await service.flushMaterialization();
    const { reached, release } = h.parts.hold();
    const third = await h.send(service, definition(2));
    await reached;
    try {
      // The second snapshot is complete, and the build of the third one waits.
      const again = async () => [
        await h.read(path(author), service),
        await h.read(path(heir), service),
        await h.read(path(author, opened, h.selected.envelope.id), service),
      ];
      assert.deepEqual(await again(), before);
      const moved = await h.read(path(author, second), service);
      assert.equal(moved.successor, heir);
      assert.equal(moved.profile.claims[0].body.name, "New name");
      release();
      await service.flushMaterialization();
      assert.deepEqual(await again(), before);
    } finally {
      release();
    }
    assert.deepEqual(started, [second, third]);
  });

test("the identity fields stay for the last four published snapshots under the configured view only", async () => {
  const h = await host();
  const snapshots = [await h.admit(h.selected, definition(1))];
  await h.service.flushMaterialization();
  // Another publication of the same snapshot must not count.
  const internals = h.service as any;
  await internals.publishPackages(
    internals.completed.snapshot,
    await internals.packages(internals.completed.snapshot),
  );
  const other = createEvent(
    seed,
    [],
    "e".repeat(32),
    { kind: "view.publish", parents: [] },
    h.selected.body,
  );
  for (const next of [other, definition(2), definition(3)]) {
    snapshots.push(await h.admit(next));
    await h.service.flushMaterialization();
  }
  const started = evaluationsOf(h.service);
  const read = (snapshot: string, view = h.selected.envelope.id) =>
    h.read(`/identities/${author}?snapshot=${snapshot}&view=${view}`);
  for (const snapshot of snapshots) await read(snapshot);
  assert.deepEqual(started, []);

  // A view that the server does not publish takes the usual way.
  assert.equal(
    (await read(snapshots[3], other.envelope.id)).view,
    other.envelope.id,
  );
  assert.deepEqual(started, [snapshots[3]]);

  snapshots.push(await h.admit(definition(4)));
  await h.service.flushMaterialization();
  started.length = 0;
  for (const snapshot of snapshots.slice(1)) await read(snapshot);
  assert.deepEqual(started, []);
  await read(snapshots[0]);
  assert.deepEqual(started, [snapshots[0]]);

  // The fields do not outlive the snapshot.
  h.coordinator.snapshots.delete(snapshots[2]);
  const expired = await h.service.fetch(
    new Request(
      `http://localhost/api/v1/identities/${author}?snapshot=${snapshots[2]}`,
    ),
  );
  assert.equal(expired.status, 410);
  assert.equal((await expired.json()).code, "snapshot_expired");
});

test("the kept identity fields hold profile registers in slices and no evaluation", async (t) => {
  const turn = endlessClock(t);
  const kept = new KeptIdentities();
  let evaluation: any = exportedState(1);
  const register = (n: number) => ({ heads: [event(n)], conflicted: false });
  for (let i = 0; i < 50; i++) {
    evaluation.registers[`k${i}|profile`] = register(i);
    evaluation.registers[`k${i}|status|${event(i)}`] = register(i);
  }
  const first = turn();
  const keep = await new Slices().run(kept.prepare("s", "v", evaluation));
  assert.ok(turn() - first >= 100, `${turn() - first} turns`);
  assert.equal(kept.get("s", "v"), undefined);
  keep();
  const fields = kept.get("s", "v")!;
  assert.deepEqual(
    Object.keys(fields.registers),
    Array.from({ length: 50 }, (_, i) => `k${i}|profile`),
  );
  assert.equal(
    fields.registers["k7|profile"],
    evaluation.registers["k7|profile"],
  );
  const whole = ["", ".lifecycle", ".registers", ".receipts"].map((path) => {
    const value = path ? evaluation[path.slice(1)] : evaluation;
    return [path, new WeakRef(value)] as const;
  });
  evaluation = undefined;
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  // A weak reference holds its target until the current job ends.
  await new Promise((resolve) => setImmediate(resolve));
  collect();
  for (const [path, ref] of whole)
    assert.equal(ref.deref(), undefined, `evaluation${path} stays in memory`);
  assert.ok(kept.get("s", "v"));
});

test("a restored start gives a turn between the rows of its search index", async (t) => {
  const bytes = new Map<string, Uint8Array>();
  const objects: ObjectStore = {
    get: async (hash) => bytes.get(hash)?.slice() ?? null,
    put: async (hash, value) => void bytes.set(hash, value.slice()),
  };
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "responsive-start-"));
  const coordinator = new SqliteCoordinator(join(directory, "data.sqlite"));
  t.after(async () => {
    coordinator.close();
    await rm(directory, { recursive: true });
  });
  const parts = new MemoryPartStore();
  const selected = view();
  let saved: { binding: CheckpointBinding; payload: any } | undefined;
  const open = () =>
    new DictionaryService(objects, coordinator, {
      serverId: "responsive",
      policyUrl: "https://example.invalid/policy",
      asyncMaterialization: true,
      selectedView: selected.envelope.id,
      parts,
      coreVersion: "core",
      checkpoints: {
        latestBinding: async () => saved?.binding ?? null,
        load: async () => saved?.payload ?? null,
        save: async (binding, payload) =>
          void (saved = structuredClone({ binding, payload })),
      },
    });
  const first = open();
  const events = Array.from({ length: 60 }, (_, i) => definition(i + 1));
  await first.admitMany(
    [selected, ...events].map((e) => utf8(JSON.stringify(e))),
  );
  await first.flushMaterialization();
  await first.prepareEvaluationShutdown();
  const { snapshot } = await coordinator.load();
  assert.equal(saved?.binding.snapshot, snapshot);

  const turn = endlessClock(t);
  const rows: Set<number>[] = [];
  for (const entry of saved!.payload.packages.entries) {
    const seen = new Set<number>();
    rows.push(seen);
    const { word } = entry;
    Object.defineProperty(entry, "word", {
      enumerable: true,
      get: () => (seen.add(turn()), word),
    });
  }
  assert.equal(rows.length, 60);
  const second = open();
  await second.initialize();
  const used = rows.map((seen) => Math.max(...seen));
  assert.equal(new Set(used).size, 60, "two index rows shared a turn");
  const answer = await second.fetch(
    new Request("http://localhost/api/v1/search?q=go4&language=en"),
  );
  assert.match(await answer.text(), /go4/);
});
