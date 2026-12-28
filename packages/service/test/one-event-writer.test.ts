import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test, type TestContext } from "node:test";
import {
  hostRecordVersion,
  initializeCore,
  semanticProjectionVersion,
} from "../../core/src/index.ts";
import { runThrough } from "../src/event-loop.ts";
import { SqlRowsCoordinator } from "../src/sql-coordinator.ts";
import { SqliteCoordinator } from "../../../apps/server/src/storage.ts";
import {
  emptyState,
  SnapshotEvents,
  type Snapshot,
  type State,
  type StoredEvent,
} from "../src/storage.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

const hash = (n: number) => "sha256:" + n.toString(16).padStart(64, "0");
const event = (n: number, position = n): StoredEvent => ({
  envelope_hash: hash(n),
  body_hash: hash(100 + n),
  signature: [n],
  position,
  header: {
    version: 1,
    issuer: "test-key",
    previous: [],
    nonce: String(n),
    action: { kind: "definition.publish" },
    content: { hash: hash(100 + n), bytes: 1 },
  },
});

function snapshotOf(state: State, n: number): Snapshot {
  return {
    snapshot: hash(1000 + n),
    logical_inventory: hash(2000 + n),
    manifest: {
      version: 1,
      events: { count: Object.keys(state.events).length, hash: hash(1) },
      bodies: { count: 0, hash: hash(2) },
      import_selections: { count: 0, hash: hash(3) },
    },
    events: runThrough(SnapshotEvents.fromStateEvents(state.events)),
    bodies: Object.values(state.events).flatMap((value) =>
      value.body_hash ? [value.body_hash] : [],
    ),
    import_selections: [...state.selections],
  };
}

async function fixture() {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "one-writer-"));
  const database = new DatabaseSync(join(directory, "coordinator.sqlite"));
  const statements: string[] = [];
  let failMatch: string | undefined;
  let failAfter = 0;
  let failSeen = 0;
  const connection = {
    exec(
      sql: string,
      ...values: (string | number | null)[]
    ): Record<string, unknown>[] {
      statements.push(sql);
      if (
        failMatch !== undefined &&
        sql.includes(failMatch) &&
        failSeen++ >= failAfter
      )
        throw new Error("injected storage failure");
      const statement = database.prepare(sql);
      if (statement.columns().length)
        return statement.all(...values) as Record<string, unknown>[];
      statement.run(...values);
      return [];
    },
    transaction<T>(operation: () => T): T {
      database.exec("BEGIN IMMEDIATE");
      try {
        const result = operation();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    readTransaction<T>(operation: () => T): T {
      database.exec("BEGIN");
      try {
        const result = operation();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const coordinator = new SqlRowsCoordinator(connection);
  return {
    database,
    coordinator,
    connection,
    statements,
    directory,
    /** Throw on a statement that contains this text, after `after` matches. */
    fail(match: string | undefined, after = 0) {
      failMatch = match;
      failAfter = after;
      failSeen = 0;
    },
    reopen(retained?: number) {
      return new SqlRowsCoordinator(connection, retained);
    },
    rows(table: string) {
      return database
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => ({ ...row }));
    },
    /** The accepted row without its local journal position. */
    accepted(id: string) {
      const row = database
        .prepare("SELECT value FROM events WHERE id=?")
        .get(id) as { value: string } | undefined;
      if (!row) return undefined;
      const { position: _position, ...rest } = JSON.parse(row.value);
      return rest;
    },
    openVersion(id: string) {
      const row = database
        .prepare(
          "SELECT value FROM snapshot_event_versions WHERE event=? AND end_revision IS NULL",
        )
        .get(id) as { value: string } | undefined;
      return row ? JSON.parse(row.value) : undefined;
    },
    async close() {
      database.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Publish through the admission writer, as HTTP does. */
async function admit(
  f: Awaited<ReturnType<typeof fixture>>,
  state: State,
  changed: Record<string, StoredEvent>,
  appended: { position: number; id: string }[],
  n: number,
): Promise<State> {
  const next: State = {
    ...state,
    revision: state.revision + 1,
    position: state.position + appended.length,
    events: { ...state.events, ...changed },
    journal: [...state.journal, ...appended],
  };
  const wrapper = snapshotOf(next, n);
  next.snapshot = wrapper.snapshot;
  next.snapshots = [...state.snapshots, wrapper.snapshot];
  const { events: _e, journal: _j, selections: _s, snapshots: _sn, ...metadata } = next;
  const committed = await f.coordinator.applyAdmission(
    state.revision,
    metadata,
    changed,
    appended,
    wrapper,
    [],
    [],
  );
  assert.ok(committed, "admission must commit");
  return next;
}

/** The offline loader commit: a new state without a snapshot. */
async function offlineLoad(
  f: Awaited<ReturnType<typeof fixture>>,
  state: State,
  events: Record<string, StoredEvent>,
  changedIds: string[],
  appended: { position: number; id: string }[],
): Promise<State> {
  const next: State = {
    ...state,
    revision: state.revision + 1,
    position: state.position + appended.length,
    snapshot: null,
    events: { ...state.events, ...events },
    journal: [...state.journal, ...appended],
  };
  assert.equal(
    await f.coordinator.compareAndSwap(state.revision, next, undefined, changedIds),
    true,
  );
  return next;
}

test("1: an offline body fill keeps the open version equal to the accepted row", async () => {
  const f = await fixture();
  try {
    // Publish a bodyless event through the admission writer.
    const bodyless = { ...event(1), body_hash: null };
    let state = await admit(
      f,
      { ...(await f.coordinator.load()), position: 0 },
      { a: bodyless },
      [{ position: 1, id: "a" }],
      1,
    );
    // Fill the body offline without adding an ID and without a snapshot.
    const filled = { ...bodyless, body_hash: hash(101) };
    state = await offlineLoad(f, state, { a: filled }, ["a"], []);
    // Compare the row values themselves, before any read through the service.
    assert.deepEqual(f.openVersion("a"), f.accepted("a"));
    assert.equal(f.openVersion("a").body_hash, hash(101));

    // An added ID gains an open version at the loader commit.
    state = await offlineLoad(
      f,
      state,
      { b: event(2) },
      ["b"],
      [{ position: 2, id: "b" }],
    );
    assert.deepEqual(f.openVersion("b"), f.accepted("b"));

    // A preferred variant replaces the open version value.
    const preferred = { ...filled, signature: [0], envelope_hash: hash(700) };
    state = await offlineLoad(f, state, { a: preferred }, ["a"], []);
    assert.deepEqual(f.openVersion("a"), f.accepted("a"));
    assert.deepEqual(f.openVersion("a").signature, [0]);

    // An unchanged event keeps its matching open version.
    state = await offlineLoad(f, state, { a: preferred }, ["a"], []);
    assert.deepEqual(f.openVersion("a"), f.accepted("a"));

    // Every accepted ID has exactly one open version.
    const counts = f.database
      .prepare(
        "SELECT event, COUNT(*) AS n FROM snapshot_event_versions WHERE end_revision IS NULL GROUP BY event",
      )
      .all() as { event: string; n: number }[];
    for (const row of counts) assert.equal(row.n, 1);
    assert.equal(counts.length, Object.keys(state.events).length);
  } finally {
    await f.close();
  }
});

test("3: the first write after an offline load scans no open version row", async () => {
  const f = await fixture();
  try {
    // Seed two accepted events through an offline load (no snapshot).
    let state = await offlineLoad(
      f,
      await f.coordinator.load(),
      { a: event(1), b: event(2) },
      ["a", "b"],
      [
        { position: 1, id: "a" },
        { position: 2, id: "b" },
      ],
    );
    // Count version writes at the loader commit separately.
    const loaderVersionInserts = f.statements.filter((sql) =>
      sql.startsWith("INSERT INTO snapshot_event_versions"),
    ).length;

    // The first POST after the load, with no intervening GET.
    f.statements.length = 0;
    const changed = { a: { ...state.events.a, body_hash: null, envelope_hash: hash(701), signature: [7] } };
    state = await admit(f, state, changed, [], 2);
    const versionReads = f.statements.filter(
      (sql) =>
        sql.includes("snapshot_event_versions") && sql.startsWith("SELECT"),
    );
    assert.deepEqual(versionReads, [], "the first POST must not scan version rows");

    // A selection as the first change also scans no open row.
    f.statements.length = 0;
    const selState = {
      ...state,
      revision: state.revision + 1,
      selections: [...state.selections, hash(50)],
    };
    const wrapper = snapshotOf(selState, 3);
    selState.snapshot = wrapper.snapshot;
    selState.snapshots = [...state.snapshots, wrapper.snapshot];
    assert.equal(
      await f.coordinator.compareAndSwap(state.revision, selState, wrapper, []),
      true,
    );
    const selVersionReads = f.statements.filter(
      (sql) =>
        sql.includes("snapshot_event_versions") && sql.startsWith("SELECT"),
    );
    assert.deepEqual(selVersionReads, [], "a selection must not scan version rows");
    // A selection-only publication writes no version row.
    assert.equal(
      f.statements.filter((sql) =>
        sql.startsWith("INSERT INTO snapshot_event_versions"),
      ).length,
      0,
    );
    // The loader commit wrote one version per distinct changed event.
    assert.equal(loaderVersionInserts, 2);
  } finally {
    await f.close();
  }
});

test("7: old projection rows go in pages and a current directory is not scanned", async () => {
  const f = await fixture();
  try {
    await f.coordinator.ensureDerivedFormat();
    await admit(
      f,
      await f.coordinator.load(),
      { a: event(1) },
      [{ position: 1, id: "a" }],
      1,
    );
    const host = hostRecordVersion();
    const semantic = semanticProjectionVersion();
    const stale = () =>
      f.database
        .prepare(
          "UPDATE projection_cleanup SET host_version=?,semantic_version=?",
        )
        .run(host - 1, semantic - 1);
    const seed = (rows: number) => {
      for (const [table, current] of [
        ["verified_records", host],
        ["semantic_records", semantic],
      ] as const) {
        f.database
          .prepare(
            `INSERT INTO ${table} VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`,
          )
          .run("a", hash(1), hash(101), current, "current");
        for (let i = 0; i < rows; i++)
          f.database
            .prepare(
              `INSERT INTO ${table} VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`,
            )
            .run(
              `p${String(i).padStart(5, "0")}`,
              hash(1),
              hash(101),
              current - 1,
              "old",
            );
      }
    };
    // More old rows than one page holds, and a stored pair from an older core.
    seed(1200);
    stale();
    f.statements.length = 0;
    await f.reopen().ensureDerivedFormat();
    for (const [table, column, current] of [
      ["verified_records", "compact", host],
      ["semantic_records", "projection", semantic],
    ] as const)
      assert.deepEqual(
        f.rows(table).map((row) => [row.id, row.version, row[column]]),
        [["a", current, "current"]],
      );
    assert.deepEqual(f.rows("projection_cleanup"), [
      { id: 1, host_version: host, semantic_version: semantic },
    ]);
    const pages = f.statements.filter(
      (sql) =>
        sql.startsWith("DELETE FROM verified_records") ||
        sql.startsWith("DELETE FROM semantic_records"),
    ).length;
    assert.ok(pages >= 6, `expected several pages, saw ${pages}`);

    // A start on a current directory reads the marker and nothing else.
    f.statements.length = 0;
    await f.reopen().ensureDerivedFormat();
    assert.deepEqual(
      f.statements.filter(
        (sql) =>
          (sql.includes("verified_records") ||
            sql.includes("semantic_records")) &&
          !sql.startsWith("CREATE"),
      ),
      [],
    );
    // One coordinator does the work once.
    const once = f.reopen();
    f.statements.length = 0;
    await once.ensureDerivedFormat();
    const first = f.statements.length;
    await once.ensureDerivedFormat();
    assert.equal(f.statements.length, first);

    // A stop on the second page leaves the marker stale and the rest undone.
    seed(1200);
    stale();
    f.fail("DELETE FROM semantic_records", 1);
    await assert.rejects(
      f.reopen().ensureDerivedFormat(),
      /injected storage failure/,
    );
    f.fail(undefined);
    assert.deepEqual(
      f.rows("verified_records").map((row) => row.version),
      [host],
    );
    // The first semantic page committed and the second did not, so the current
    // row survives, old rows remain, and the marker still names the old pair.
    const left = f.rows("semantic_records");
    assert.ok(left.some((row) => row.version === semantic));
    assert.ok(left.some((row) => row.version === semantic - 1));
    assert.ok(left.length < 1201, "the first page made progress");
    assert.deepEqual(f.rows("projection_cleanup"), [
      { id: 1, host_version: host - 1, semantic_version: semantic - 1 },
    ]);
    // The next start finishes the work and keeps the current bytes.
    await f.reopen().ensureDerivedFormat();
    for (const [table, column, current] of [
      ["verified_records", "compact", host],
      ["semantic_records", "projection", semantic],
    ] as const)
      assert.deepEqual(
        f.rows(table).map((row) => [row.id, row.version, row[column]]),
        [["a", current, "current"]],
      );
    assert.deepEqual(
      await f.coordinator.getVerifiedRecord({
        id: "a",
        envelope_hash: hash(1),
        body_hash: hash(101),
        version: host,
      }),
      {
        id: "a",
        envelope_hash: hash(1),
        body_hash: hash(101),
        version: host,
        compact: "current",
      },
    );
  } finally {
    await f.close();
  }
});

test("8: the legacy coordinator blob is refused", async () => {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, "one-writer-blob-"));
  const path = join(directory, "coordinator.sqlite");
  const seed = new DatabaseSync(path);
  seed.exec(
    "CREATE TABLE coordinator (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)",
  );
  seed.prepare("INSERT INTO coordinator VALUES(1,?)").run("{}");
  seed.close();
  try {
    assert.throws(
      () => new SqliteCoordinator(path),
      /This data directory uses the legacy coordinator blob, which is no longer supported\./,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("9: a new directory gets the snapshot format, and content of another format is refused", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.rows("snapshot_format"), [{ id: 1, format: 1 }]);
    await admit(
      f,
      await f.coordinator.load(),
      { a: event(1) },
      [{ position: 1, id: "a" }],
      1,
    );
    f.reopen();
    const stored = () =>
      [
        "events",
        "receipts",
        "cached_snapshots",
        "snapshot_event_versions",
        "snapshot_format",
      ].map((table) => f.rows(table));
    for (const edit of [
      "UPDATE snapshot_format SET format=99",
      "DELETE FROM snapshot_format",
    ]) {
      f.database.exec(edit);
      const before = stored();
      assert.throws(
        () => f.reopen(),
        /This data directory uses another snapshot format, which this server does not support\./,
      );
      assert.deepEqual(stored(), before);
    }
  } finally {
    await f.close();
  }
});

/** 1200 published events. A read of them needs several pages. */
async function published(f: Awaited<ReturnType<typeof fixture>>) {
  const events: Record<string, StoredEvent> = {};
  const journal: { position: number; id: string }[] = [];
  for (let i = 0; i < 1200; i++) {
    const id = `e${String(i).padStart(4, "0")}`;
    events[id] = event(i + 1);
    journal.push({ position: i + 1, id });
  }
  return admit(f, await f.coordinator.load(), events, journal, 1);
}
/** Each look at the clock ends the slice, so each possible turn comes. */
function endSlices(t: TestContext) {
  let clock = performance.now();
  t.mock.method(performance, "now", () => (clock += 1000));
}
/** Runs `action` in the first turn that `work` gives. */
async function inFirstTurn<T>(work: Promise<T>, action: () => Promise<void>) {
  let done = false;
  void work.then(() => (done = true));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(done, false, "the work gave no turn");
  await action();
  return work;
}

test("10: a stored snapshot and the accepted events are read in pages with turns between them", async (t) => {
  const f = await fixture();
  try {
    const state = await published(f);
    const id = state.snapshot!;
    const expected = await f.coordinator.getSnapshot(id);
    f.database.exec(
      "INSERT INTO checkpoint_snapshot SELECT 1,hash,event_revision FROM snapshot_cache_revisions; INSERT INTO checkpoint_snapshot_chunks SELECT position,value FROM cached_snapshot_chunks",
    );
    const reopened = f.reopen();
    endSlices(t);
    for (const [name, read] of [
      ["snapshot", () => reopened.getSnapshot(id)],
      ["private snapshot", () => reopened.getCheckpointSnapshot(id)],
      ["events", () => reopened.load()],
    ] as const) {
      let turns = 0;
      let reading = true;
      const count = () => {
        turns++;
        if (reading) setImmediate(count);
      };
      setImmediate(count);
      const value = await read();
      reading = false;
      assert.ok(turns >= 4, `${name}: ${turns} turns`);
      if (name === "events") assert.deepEqual(value, state);
      else assert.deepEqual(value, expected);
    }
    // Readers that come together share one read and one object.
    const again = f.reopen();
    const [a, b] = await Promise.all([
      again.getSnapshot(id),
      again.getSnapshot(id),
    ]);
    assert.equal(a, b);
    assert.equal(await again.getSnapshot(id), a);
    const [c, d] = await Promise.all([again.load(), again.load()]);
    assert.equal(c, d);
  } finally {
    await f.close();
  }
});

test("11: a commit during a paged read gives the old snapshot unchanged and the new accepted state", async (t) => {
  const f = await fixture();
  try {
    const state = await published(f);
    const expected = await f.coordinator.getSnapshot(state.snapshot!);
    const last = "e1199";
    let current = state;
    const write = async () => {
      current = await admit(
        f,
        current,
        {
          [last]: { ...event(5000), position: 1200 },
          z: { ...event(5001), position: 1201 },
        },
        [{ position: 1201, id: "z" }],
        2,
      );
    };
    endSlices(t);
    const old = await inFirstTurn(
      f.reopen().getSnapshot(state.snapshot!),
      write,
    );
    assert.deepEqual(old, expected);

    // The writer has no state in memory, so its load reads the rows.
    f.coordinator = f.reopen();
    const loading = f.coordinator.load();
    const base = current;
    const loaded = await inFirstTurn(loading, async () => {
      const next = { ...base, revision: base.revision + 1, snapshot: null };
      next.events = { ...base.events, a: { ...event(6000), position: 1202 } };
      next.position = 1202;
      next.journal = [...base.journal, { position: 1202, id: "a" }];
      assert.equal(
        await f.coordinator.compareAndSwap(base.revision, next, undefined, [
          "a",
        ]),
        true,
      );
    });
    assert.equal(loaded.position, 1202);
    assert.ok(loaded.events.a);
    assert.equal(loaded.events[last].envelope_hash, hash(5000));
    assert.equal(await f.coordinator.load(), loaded);
  } finally {
    await f.close();
  }
});

test("12: a snapshot that expires during its read is not served", async (t) => {
  const f = await fixture();
  try {
    let state = await published(f);
    const id = state.snapshot!;
    f.coordinator = f.reopen(1);
    endSlices(t);
    const read = await inFirstTurn(f.reopen().getSnapshot(id), async () => {
      state = await admit(
        f,
        state,
        { e1199: { ...event(5000), position: 1200 } },
        [],
        2,
      );
      assert.equal(f.rows("cached_snapshots").length, 1);
    });
    assert.equal(read, null);
  } finally {
    await f.close();
  }
});
