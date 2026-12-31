import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test, type TestContext } from "node:test";
import { SqliteCoordinator } from "../../../apps/server/src/storage.ts";
import {
  createEvent,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import { MemoryPartStore, type Snapshot } from "../src/storage.ts";
import { viewBody } from "./fixtures/recent-harness.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

const seed = new Uint8Array(32).fill(65);
const word = { language: "jbo" as const, spelling: "klama" };
const sign = (nonce: number, action: Record<string, unknown>, body: unknown) =>
  createEvent(
    seed,
    [],
    nonce.toString(16).padStart(32, "0"),
    action,
    body,
  );
const definition = (nonce: number) =>
  sign(
    nonce,
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    },
    {
      word,
      language: "en",
      text: [[`steady meaning ${nonce}`]],
      frame: null,
      operands: [],
      glosses: [],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: "https://creativecommons.org/publicdomain/zero/1.0/",
        attribution: "",
      },
      legacy: null,
    },
  );
const publishView = () =>
  sign(0xfff, { kind: "view.publish", parents: [] }, viewBody(seed));
type Signed = { envelope: unknown; body: unknown };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/** A service on SQLite that keeps `retained` snapshots besides the protected ones. */
async function host(t: TestContext, retained = 16) {
  const view = publishView();
  const directory = await mkdtemp(join(tmpdir(), "steady-writes-"));
  const path = join(directory, "coordinator.sqlite");
  const bytes = new Map<string, Uint8Array>();
  const open = (coordinator: SqliteCoordinator) =>
    new DictionaryService(
      {
        get: async (hash) => bytes.get(hash) ?? null,
        put: async (hash, value) => void bytes.set(hash, value),
      },
      coordinator,
      {
        serverId: "steady",
        policyUrl: "https://example.invalid",
        asyncMaterialization: true,
        selectedView: view.envelope.id,
        parts: new MemoryPartStore(),
        coreVersion: "steady-core",
      },
    );
  const coordinator = new SqliteCoordinator(path, retained);
  const service = open(coordinator);
  const opened = [coordinator];
  t.after(async () => {
    for (const each of opened) each.close();
    await rm(directory, { recursive: true });
  });
  const admit = async (...events: Signed[]) =>
    (await service.admitMany(events.map((e) => utf8(JSON.stringify(e)))))
      .snapshot;
  const read = async (path: string, from = service) => {
    const response = await from.fetch(
      new Request("http://localhost/api/v1" + path),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<any>;
  };
  // What a reader sees at each publication: the snapshot and its position.
  const published: [string, number][] = [];
  let completed: any;
  Object.defineProperty(service, "completed", {
    get: () => completed,
    set(value) {
      completed = value;
      published.push([value.snapshot.snapshot, value.position]);
    },
  });
  await admit(view, definition(1));
  await service.flushMaterialization();
  published.length = 0;
  return {
    service,
    internal: service as any,
    coordinator,
    admit,
    read,
    published,
    /** Another process on the same directory. */
    reopen() {
      const next = new SqliteCoordinator(path, retained);
      opened.push(next);
      return { coordinator: next, service: open(next) };
    },
  };
}
/** Holds the next evaluation of `snapshot`, or of any snapshot. */
function holdEvaluation(internal: any, snapshot?: string) {
  const entered = deferred();
  const gate = deferred();
  const compute = internal.computeEvaluation;
  internal.computeEvaluation = async function (target: Snapshot, ...rest: any[]) {
    if (!snapshot || target.snapshot === snapshot) {
      internal.computeEvaluation = compute;
      entered.resolve();
      await gate.promise;
    }
    return compute.call(this, target, ...rest);
  };
  return { entered: entered.promise, release: gate.resolve };
}

for (const [moment, method] of [
  ["at the start of an evaluation", "computeEvaluation"],
  ["after the evaluation", "packageDefinitionIds"],
  ["at the publication", "publishPackages"],
] as const)
  test(`each build becomes current when a write arrives ${moment}`, async (t) => {
    const h = await host(t, 1);
    const original = h.internal[method];
    const accepted: string[] = [];
    const writes: Promise<void>[] = [];
    let next = 3;
    h.internal[method] = function (...args: any[]) {
      if (next < 9) {
        // `admitMany` runs beside the build, as a request does.
        const write = h.admit(definition(next++)).then((id) => {
          accepted.push(id);
        });
        writes.push(write);
        if (method !== "packageDefinitionIds")
          return write.then(() => original.apply(this, args));
      }
      return original.apply(this, args);
    };
    accepted.push(await h.admit(definition(2)));
    do {
      await Promise.all(writes);
      await h.service.flushMaterialization();
    } while (accepted.length < 7);
    assert.deepEqual(
      h.published.map(([id]) => id),
      accepted,
    );
    assert.deepEqual(
      h.published.map(([, position]) => position),
      [3, 4, 5, 6, 7, 8, 9],
    );
  });

test("a burst during a build needs one more build, and the held snapshot outlives its retention", async (t) => {
  const h = await host(t, 1);
  const old = (await h.read("/manifest")).snapshot;
  const { entered, release } = holdEvaluation(h.internal);
  const target = await h.admit(definition(2));
  await entered;
  let last = "";
  for (let n = 3; n < 30; n++) last = await h.admit(definition(n));
  assert.equal((await h.read("/manifest")).snapshot, old);
  release();
  await h.service.flushMaterialization();
  assert.deepEqual(h.published, [
    [target, 3],
    [last, 30],
  ]);
  const manifest = await h.read("/manifest");
  assert.equal(manifest.materialized_cursor, manifest.accepted_cursor);
  // The target keeps no protection after its successor is current.
  assert.equal(await h.coordinator.getSnapshot(target), null);
  assert.equal(await h.coordinator.getSnapshot(old), null);
});

test("a late body at the same position follows the build that it overtook", async (t) => {
  const h = await host(t, 1);
  const late = definition(40);
  const { entered, release } = holdEvaluation(h.internal);
  const target = await h.admit({ envelope: late.envelope, body: null });
  await entered;
  const complete = await h.admit(late);
  assert.notEqual(target, complete);
  release();
  await h.service.flushMaterialization();
  assert.deepEqual(h.published, [
    [target, 3],
    [complete, 3],
  ]);
  const found = await h.read("/search?q=steady&language=en");
  assert.equal(found.snapshot, complete);
  assert.ok(
    JSON.stringify(found.hits).includes(late.envelope.id),
    JSON.stringify(found.hits),
  );
});

test("an overtaken build answers with one snapshot, and a restart continues from it", async (t) => {
  const h = await host(t, 1);
  const { entered, release } = holdEvaluation(h.internal);
  const target = await h.admit(definition(2));
  await entered;
  const last = await h.admit(definition(3));
  const second = holdEvaluation(h.internal, last);
  release();
  await second.entered;
  try {
    const manifest = await h.read("/manifest");
    assert.equal(manifest.snapshot, target);
    assert.equal(manifest.materialized_cursor, "steady.3");
    assert.equal(manifest.accepted_cursor, "steady.4");
    const found = await h.read("/search?q=steady&language=en&limit=100");
    assert.equal(found.snapshot, target);
    const text = JSON.stringify(await h.read("/words/" + wordId(word)));
    assert.ok(text.includes(definition(2).envelope.id));
    assert.equal(text.includes(definition(3).envelope.id), false);
    // A server that never had the later write gives the same answers.
    const clean = await host(t, 1);
    assert.equal(await clean.admit(definition(2)), target);
    await clean.service.flushMaterialization();
    assert.deepEqual(
      manifest.packages,
      (await clean.read("/manifest")).packages,
    );
    for (const path of [
      "/words/" + wordId(word),
      "/search?q=steady&language=en&limit=100",
    ])
      assert.deepEqual(await h.read(path), await clean.read(path));
    const metadata = await h.coordinator.loadMetadata();
    assert.equal(metadata.materialized_snapshot, target);
    assert.equal(metadata.materialized_position, 3);
    assert.equal(metadata.snapshot, last);
    // The process ends here. The next one keeps both and builds the newest.
    const next = h.reopen();
    await next.service.flushMaterialization();
    assert.equal(
      (await next.coordinator.loadMetadata()).materialized_snapshot,
      last,
    );
  } finally {
    second.release();
    await h.service.flushMaterialization();
  }
});

test("an evaluation for an old page delays the next build and does not cancel it", async (t) => {
  const h = await host(t);
  const old = (await h.read("/manifest")).snapshot;
  for (const n of [2, 3]) {
    await h.admit(definition(n));
    await h.service.flushMaterialization();
  }
  const { entered, release } = holdEvaluation(h.internal, old);
  const reading = h.service.fetch(
    new Request(
      `http://localhost/api/v1/words/${wordId(word)}?snapshot=${old}`,
    ),
  );
  await entered;
  const last = await h.admit(definition(4));
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  await reading;
  // No other request arrives. The accepted record still becomes current.
  for (let n = 0; n < 200 && h.published.at(-1)![0] !== last; n++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.published.at(-1)![0], last);
});

for (const path of ["identities", "words"] as const)
  test(`a read of the newest state under another view does not stop its build (${path})`, async (t) => {
    const h = await host(t);
    const other = sign(
      0xffe,
      { kind: "view.publish", parents: [] },
      { ...viewBody(seed), name: "Another view" },
    );
    const first = await h.admit(other);
    await h.service.flushMaterialization();
    // The build of `target` holds its slot until its last step ends.
    const entered = deferred();
    const gate = deferred();
    const collect = h.internal.collectParts;
    h.internal.collectParts = async function () {
      h.internal.collectParts = collect;
      entered.resolve();
      await gate.promise;
      return collect.call(this);
    };
    const target = await h.admit(definition(2));
    await entered.promise;
    const last = await h.admit(definition(3));
    const name =
      path === "words" ? wordId(word) : (other.envelope as any).header.issuer;
    const view = (other.envelope as any).id;
    h.service.options.servedViews = [view];
    const reading = h.service.fetch(
      new Request(
        `http://localhost/api/v1/${path}/${encodeURIComponent(name)}?snapshot=${last}&view=${view}`,
      ),
    );
    // The word page can wait for the build that the gate holds.
    await Promise.race([
      reading,
      new Promise((resolve) => setTimeout(resolve, 200)),
    ]);
    gate.resolve();
    assert.equal((await reading).status, 200);
    await h.service.flushMaterialization();
    assert.deepEqual(
      h.published.map(([id]) => id),
      [first, target, last],
    );
  });

test("the queue and the build agree about a free slot in every state", async (t) => {
  const h = await host(t);
  const { internal } = h;
  const view = internal.options.selectedView;
  const target = { snapshot: "target" };
  const pending = new Promise(() => {});
  const names = ["old", "completed", "target"];
  const keys = names.flatMap((name) => [`${name}|${view}`, `${name}|other`]);
  const pick = (items: string[]) => [
    [],
    ...items.map((item) => [item]),
    ...items.flatMap((left, i) => items.slice(i + 1).map((right) => [left, right])),
  ];
  const subsets = (items: string[]) =>
    items.reduce<string[][]>(
      (sets, item) => sets.concat(sets.map((set) => [...set, item])),
      [[]],
    );
  internal.completed = { snapshot: { snapshot: "completed" }, position: 1 };
  internal.computeEvaluation = () => pending;
  let free = 0;
  let states = 0;
  for (const packages of pick(names))
    for (const building of subsets(packages))
      for (const cached of pick(keys))
        for (const running of subsets(cached))
          for (const used of subsets(cached))
            // A session retires only while its evaluation does not run.
            for (const retired of subsets(
              cached.filter((key) => key.endsWith(view) && !running.includes(key)),
            )) {
              internal.packageCache = new Map(packages.map((key) => [key, pending]));
              internal.inFlightPackages = new Set(building);
              internal.evaluationCache = new Map(cached.map((key) => [key, pending]));
              internal.inFlightEvaluations = new Set(running);
              internal.sessionUses = new Map(used.map((key) => [key, 1]));
              internal.retiredSessions = new Set(retired);
              const expected = internal.canBuild(target);
              const refused = Symbol();
              // The build takes or refuses its slots before its first wait.
              const answer = await Promise.race([
                internal.packages(target).catch(() => refused),
                new Promise((resolve) => setImmediate(resolve)),
              ]);
              const state = JSON.stringify({ packages, building, cached, running, used, retired });
              // A cached package needs no slot, but the queue may still wait for one.
              if (!packages.includes("target"))
                assert.equal(expected, answer !== refused, state);
              states++;
              if (expected) free++;
            }
  assert.ok(free > 100 && states - free > 100);
});
