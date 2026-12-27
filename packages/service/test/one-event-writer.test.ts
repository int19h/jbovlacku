import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import {
  hostRecordVersion,
  initializeCore,
  semanticProjectionVersion,
} from "../../core/src/index.ts";
import { runThrough } from "../src/event-loop.ts";
import { serializeSnapshotCacheValue } from "../src/snapshot-cache.ts";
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
    reopen() {
      return new SqlRowsCoordinator(connection);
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

/** Leave the derived rows in the layout that an earlier build wrote. */
function leaveOlderLayout(
  f: Awaited<ReturnType<typeof fixture>>,
  header: string,
  revision: number,
  events: Record<string, StoredEvent>,
  schema: 1 | 2,
) {
  const chunk = f.database
    .prepare(
      "SELECT value FROM cached_snapshot_chunks WHERE hash=? ORDER BY position",
    )
    .all(header)
    .map((row) => String((row as { value: string }).value))
    .join("");
  const { value } = JSON.parse(chunk) as { value: Record<string, unknown> };
  const bodies = Object.values(events).flatMap((event) =>
    event.body_hash ? [event.body_hash] : [],
  );
  const old = serializeSnapshotCacheValue({
    cache_schema: schema,
    event_revision: revision,
    value: schema === 1 ? { ...value, bodies } : value,
  });
  f.database.prepare("DELETE FROM cached_snapshot_chunks WHERE hash=?").run(header);
  f.database.prepare("INSERT INTO cached_snapshot_chunks VALUES(?,0,?)").run(header, old);
  // The private copy of the same header, as a checkpoint pin leaves it.
  f.database.exec("DELETE FROM checkpoint_snapshot_chunks");
  f.database.prepare("INSERT INTO checkpoint_snapshot_chunks VALUES(0,?)").run(old);
  f.database
    .prepare(
      "INSERT INTO checkpoint_snapshot VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,event_revision=excluded.event_revision",
    )
    .run(header, revision);
  if (schema === 2) {
    f.database.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_version_state (id INTEGER PRIMARY KEY CHECK(id=1), complete_revision INTEGER NOT NULL)",
    );
    f.database
      .prepare("INSERT INTO snapshot_version_state VALUES(1,?)")
      .run(revision);
  }
  f.database.exec("DELETE FROM snapshot_format");
}

const drops = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.statements.filter((sql) =>
    sql.startsWith("DROP TABLE IF EXISTS snapshot_event_versions"),
  ).length;
const versionInserts = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.statements.filter((sql) =>
    sql.startsWith("INSERT INTO snapshot_event_versions"),
  ).length;

for (const schema of [1, 2] as const) {
  for (const laterLoad of [false, true] as const) {
    test(`2: an unknown derived format rebuilds once from authority (schema ${schema}, later offline load ${laterLoad})`, async () => {
      const f = await fixture();
      try {
        let state = await admit(
          f,
          await f.coordinator.load(),
          { a: { ...event(1), body_hash: null }, b: event(2) },
          [
            { position: 1, id: "a" },
            { position: 2, id: "b" },
          ],
          1,
        );
        const header = state.snapshot!;
        const publishedRevision = state.revision;
        if (laterLoad) {
          state = await offlineLoad(
            f,
            state,
            { a: { ...state.events.a, body_hash: hash(101) }, c: event(3) },
            ["a", "c"],
            [{ position: 3, id: "c" }],
          );
          // The older loader left its changed rows out of the version table.
          for (const id of ["a", "c"])
            f.database
              .prepare("DELETE FROM snapshot_event_versions WHERE event=?")
              .run(id);
        }
        leaveOlderLayout(f, header, publishedRevision, state.events, schema);
        // An old header with an equal count but old values must not pass.
        f.database
          .prepare(
            "UPDATE snapshot_event_versions SET value=? WHERE event='b' AND end_revision IS NULL",
          )
          .run(JSON.stringify({ ...event(9), body_hash: null }));
        assert.notDeepEqual(f.openVersion("b"), f.accepted("b"));

        f.statements.length = 0;
        const reopened = f.reopen();
        await reopened.ensureDerivedFormat();
        assert.equal(drops(f), 1, "one reset before first use");
        for (const id of Object.keys(state.events))
          assert.deepEqual(f.openVersion(id), f.accepted(id), id);
        // The retired header and its private copy are gone.
        assert.equal(await reopened.getSnapshot(header), null);
        assert.equal(await reopened.getCheckpointSnapshot(header), null);
        assert.deepEqual(f.rows("checkpoint_snapshot"), []);
        assert.equal(
          f.database
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name='snapshot_version_state'",
            )
            .all().length,
          0,
        );

        // A second open with the same format does no further reset.
        f.statements.length = 0;
        const again = f.reopen();
        await again.ensureDerivedFormat();
        assert.equal(versionInserts(f), 0, "a current format must not rebuild");
        assert.equal(drops(f), 0);

        // Change only the format number: another reset follows.
        f.database.prepare("UPDATE snapshot_format SET format=99").run();
        f.statements.length = 0;
        const third = f.reopen();
        await third.ensureDerivedFormat();
        assert.equal(drops(f), 1, "a different number resets again");
        for (const id of Object.keys(state.events))
          assert.deepEqual(f.openVersion(id), f.accepted(id), id);

        // A null accepted pointer is legitimate: the next publication builds
        // the header again without a row reconciliation.
        const loaded = await third.load();
        const next = { ...loaded, revision: loaded.revision + 1 };
        const wrapper = snapshotOf(next, 9);
        next.snapshot = wrapper.snapshot;
        next.snapshots = [...loaded.snapshots, wrapper.snapshot];
        f.statements.length = 0;
        assert.equal(
          await third.compareAndSwap(
            loaded.revision,
            next,
            wrapper,
            loaded.snapshot === null ? undefined : [],
          ),
          true,
        );
        assert.equal(versionInserts(f), 0, "a publication writes no version row");
        const rebuilt = await third.getSnapshot(wrapper.snapshot);
        assert.ok(rebuilt);
        assert.equal(rebuilt.logical_inventory, wrapper.logical_inventory);
        assert.deepEqual(rebuilt.manifest, wrapper.manifest);
      } finally {
        await f.close();
      }
    });
  }
}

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
    assert.equal(drops(f), 0, "a current snapshot format needs no rebuild");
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

test("6: an interrupted reset repeats from authority before any use", async () => {
  const f = await fixture();
  try {
    // More events than one page holds.
    const events: Record<string, StoredEvent> = {};
    const journal: { position: number; id: string }[] = [];
    for (let i = 0; i < 1200; i++) {
      const id = `e${String(i).padStart(4, "0")}`;
      events[id] = event(i + 1);
      journal.push({ position: i + 1, id });
    }
    const state = await offlineLoad(
      f,
      await f.coordinator.load(),
      events,
      Object.keys(events),
      journal,
    );
    const accepted = Object.keys(events).map((id) => f.accepted(id));
    f.database.exec("DELETE FROM snapshot_format");

    // Stop inside a page, before the format number is written.
    f.fail("INSERT INTO snapshot_event_versions");
    await assert.rejects(
      f.reopen().ensureDerivedFormat(),
      /injected storage failure/,
    );
    f.fail(undefined);
    assert.deepEqual(f.rows("snapshot_format"), []);
    assert.ok(f.rows("snapshot_event_versions").length < 1200);

    // Stop at the format number itself, as a full disk does.
    f.database.exec("DELETE FROM snapshot_event_versions");
    f.fail("INSERT INTO snapshot_format");
    await assert.rejects(
      f.reopen().ensureDerivedFormat(),
      /injected storage failure/,
    );
    f.fail(undefined);
    assert.deepEqual(f.rows("snapshot_format"), []);
    assert.equal(f.rows("snapshot_event_versions").length, 1200);

    // The next open repeats from authority and publishes the number last.
    f.statements.length = 0;
    const reopened = f.reopen();
    await reopened.ensureDerivedFormat();
    assert.equal(drops(f), 1);
    assert.equal(versionInserts(f), 1200);
    assert.deepEqual(
      f.database
        .prepare(
          "SELECT value FROM snapshot_event_versions WHERE end_revision IS NULL ORDER BY event",
        )
        .all()
        .map((row) => JSON.parse(String((row as { value: string }).value))),
      accepted,
    );
    assert.deepEqual(f.rows("snapshot_format"), [{ id: 1, format: 1 }]);
    // Authority kept its order and its rows.
    assert.equal(f.rows("events").length, 1200);
    assert.equal(f.rows("receipts").length, 1200);
    assert.equal((await reopened.load()).revision, state.revision);

    // A start on a current directory rebuilds nothing and scans no projection.
    f.statements.length = 0;
    await f.reopen().ensureDerivedFormat();
    assert.equal(drops(f), 0, "no second rebuild after the number is durable");
    assert.equal(versionInserts(f), 0);
    assert.deepEqual(
      f.statements.filter(
        (sql) =>
          (sql.includes("verified_records") ||
            sql.includes("semantic_records")) &&
          !sql.startsWith("CREATE"),
      ),
      [],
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

for (const kind of ["bare", "schema1", "schema2"] as const) {
  test(`9: a zero-event directory of the older layout is reset (${kind})`, async () => {
    const f = await fixture();
    try {
      // An older server published an empty snapshot before any event existed.
      const empty = await f.coordinator.load();
      const next = { ...empty, revision: 1 };
      const wrapper = snapshotOf(next, 1);
      next.snapshot = wrapper.snapshot;
      next.snapshots = [wrapper.snapshot];
      assert.equal(
        await f.coordinator.compareAndSwap(0, next, wrapper, []),
        true,
      );
      const header = wrapper.snapshot;
      const marker = hash(999);
      const value = {
        snapshot: header,
        logical_inventory: marker,
        manifest: wrapper.manifest,
        import_selections: [],
      };
      const text =
        kind === "bare"
          ? JSON.stringify({ ...value, events: {}, bodies: [] })
          : serializeSnapshotCacheValue({
              cache_schema: kind === "schema1" ? 1 : 2,
              event_revision: 1,
              value: kind === "schema1" ? { ...value, bodies: [] } : value,
            });
      f.database
        .prepare("DELETE FROM cached_snapshot_chunks WHERE hash=?")
        .run(header);
      f.database
        .prepare("INSERT INTO cached_snapshot_chunks VALUES(?,0,?)")
        .run(header, text);
      f.database.exec("DELETE FROM checkpoint_snapshot_chunks");
      f.database
        .prepare("INSERT INTO checkpoint_snapshot_chunks VALUES(0,?)")
        .run(text);
      f.database
        .prepare(
          "INSERT INTO checkpoint_snapshot VALUES(1,?,1) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,event_revision=excluded.event_revision",
        )
        .run(header);
      f.database.exec(
        "CREATE TABLE IF NOT EXISTS snapshot_version_state (id INTEGER PRIMARY KEY CHECK(id=1), complete_revision INTEGER NOT NULL)",
      );
      f.database
        .prepare("INSERT OR REPLACE INTO snapshot_version_state VALUES(1,1)")
        .run();
      f.database.exec("DELETE FROM snapshot_format");

      const reopened = f.reopen();
      await reopened.ensureDerivedFormat();
      // The old header and its private copy go, even with zero events.
      assert.equal(await reopened.getSnapshot(header), null);
      assert.equal(await reopened.getCheckpointSnapshot(header), null);
      assert.deepEqual(f.rows("cached_snapshots"), []);
      assert.deepEqual(f.rows("snapshot_event_versions"), []);
      assert.equal(
        f.database
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='snapshot_version_state'",
          )
          .all().length,
        0,
      );
      assert.deepEqual(f.rows("snapshot_format"), [{ id: 1, format: 1 }]);
      // The next publication serves the current inventory, not the old marker.
      const loaded = await reopened.load();
      const after = { ...loaded, revision: loaded.revision + 1 };
      const fresh = snapshotOf(after, 2);
      after.snapshot = fresh.snapshot;
      after.snapshots = [fresh.snapshot];
      assert.equal(
        await reopened.compareAndSwap(loaded.revision, after, fresh, []),
        true,
      );
      const served = await reopened.getSnapshot(fresh.snapshot);
      assert.ok(served);
      assert.notEqual(served.logical_inventory, marker);
    } finally {
      await f.close();
    }
  });
}

test("10: a stop in the second page of a reset from another number leaves no number", async () => {
  const f = await fixture();
  try {
    const events: Record<string, StoredEvent> = {};
    const journal: { position: number; id: string }[] = [];
    for (let i = 0; i < 1200; i++) {
      const id = `e${String(i).padStart(4, "0")}`;
      events[id] = event(i + 1);
      journal.push({ position: i + 1, id });
    }
    await offlineLoad(
      f,
      await f.coordinator.load(),
      events,
      Object.keys(events),
      journal,
    );
    // A different number, as another build leaves it.
    f.database.exec(
      "CREATE TABLE IF NOT EXISTS snapshot_format (id INTEGER PRIMARY KEY CHECK(id=1), format INTEGER NOT NULL)",
    );
    f.database.exec(
      "INSERT INTO snapshot_format VALUES(1,99) ON CONFLICT(id) DO UPDATE SET format=99",
    );
    f.fail("INSERT INTO snapshot_event_versions", 500);
    await assert.rejects(
      f.reopen().ensureDerivedFormat(),
      /injected storage failure/,
    );
    f.fail(undefined);
    assert.deepEqual(f.rows("snapshot_format"), []);
    assert.equal(f.rows("snapshot_event_versions").length, 500);
    assert.equal(f.rows("events").length, 1200);
    // The next start repeats from authority and writes the number last.
    await f.reopen().ensureDerivedFormat();
    assert.deepEqual(f.rows("snapshot_format"), [{ id: 1, format: 1 }]);
    assert.equal(f.rows("snapshot_event_versions").length, 1200);
    for (const id of Object.keys(events))
      assert.deepEqual(f.openVersion(id), f.accepted(id), id);
  } finally {
    await f.close();
  }
});
