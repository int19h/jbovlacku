import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { SqliteVectorStore } from "../../../apps/server/src/semantic.ts";
import { AssistanceService } from "../src/assistance.ts";
import { providerConfig } from "../src/inference.ts";

async function directory() {
  const root = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, "vector-layout-"));
}

function futureStore(path: string) {
  const database = new DatabaseSync(path);
  database.exec(
    "CREATE TABLE semantic_vectors(profile TEXT NOT NULL, input TEXT NOT NULL, bytes BLOB NOT NULL, operation TEXT NOT NULL, PRIMARY KEY(profile, input))",
  );
  database
    .prepare("INSERT INTO semantic_vectors VALUES(?,?,?,?)")
    .run(
      "sha256:" + "ab".repeat(32),
      "sha256:" + "cd".repeat(32),
      Buffer.from([5, 4, 3, 2]),
      "kept",
    );
  database.exec("PRAGMA user_version = 2");
  database.close();
}

function unmarkedFinalStore(path: string) {
  const created = new SqliteVectorStore(path);
  created.close();
  const database = new DatabaseSync(path);
  database
    .prepare(
      "INSERT INTO semantic_vectors VALUES(?,?,?,?)",
    )
    .run("sha256:" + "ab".repeat(32), "sha256:" + "cd".repeat(32), Buffer.from([9, 8, 7, 6]), "kept");
  database.exec("PRAGMA user_version = 0");
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  database.close();
}

function oldSchemaStore(path: string) {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE semantic_profiles(id TEXT PRIMARY KEY, value BLOB NOT NULL);
    CREATE TABLE semantic_profile_backoff(profile TEXT PRIMARY KEY, retry_after INTEGER NOT NULL);
    CREATE TABLE semantic_generations(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, view TEXT NOT NULL, profile TEXT NOT NULL, eligible INTEGER NOT NULL, state TEXT NOT NULL, cursor TEXT, source_done INTEGER NOT NULL DEFAULT 0, error TEXT);
    CREATE TABLE semantic_batches(id TEXT PRIMARY KEY, generation TEXT NOT NULL, state TEXT NOT NULL, operation TEXT, previous TEXT, inputs TEXT NOT NULL, error TEXT, usage TEXT, retry INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE semantic_batch_inputs(generation TEXT NOT NULL, input TEXT NOT NULL, batch TEXT NOT NULL, PRIMARY KEY(generation, input));
    CREATE TABLE semantic_vectors(profile TEXT NOT NULL, input TEXT NOT NULL, bytes BLOB NOT NULL, operation TEXT NOT NULL, PRIMARY KEY(profile, input));
    INSERT INTO semantic_vectors VALUES('sha256:${"ab".repeat(32)}', 'sha256:${"cd".repeat(32)}', x'01020304', 'kept');
    INSERT INTO semantic_generations VALUES('job', 'sha256:${"11".repeat(32)}', 'jve1:${"22".repeat(32)}', 'sha256:${"ab".repeat(32)}', 1, 'running', NULL, 0, NULL);
    INSERT INTO semantic_batch_inputs VALUES('job', 'sha256:${"cd".repeat(32)}', 'batch');
    INSERT INTO semantic_profile_backoff VALUES('sha256:${"ab".repeat(32)}', 123456);
  `);
  database.close();
}

function layout(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const version = database.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    const generations = database
      .prepare("PRAGMA table_info(semantic_generations)")
      .all() as { name: string }[];
    const batches = database
      .prepare("PRAGMA table_info(semantic_batches)")
      .all() as { name: string }[];
    const vector = database
      .prepare("SELECT bytes FROM semantic_vectors")
      .get() as { bytes: Uint8Array } | undefined;
    return {
      version: version.user_version,
      claimCursor: generations.some((column) => column.name === "claim_cursor"),
      batchRoute: batches.some((column) => column.name === "route"),
      vector: vector ? Buffer.from(vector.bytes).toString("hex") : "missing",
    };
  } finally {
    database.close();
  }
}

async function openAndEmbed(path: string) {
  let calls = 0;
  const config = providerConfig(
    { JVC_AI_ENABLED: "enabled" },
    async () => "disposable-layout-key",
  )!;
  config.fetch = (async () => {
    calls++;
    return Response.json({});
  }) as typeof fetch;
  const assistance = new AssistanceService(
    { provider: config },
    "vector-layout",
    async () => [],
  );
  const before = await readFile(path);
  const previous = layout(path);
  let opened = false;
  let message = "";
  try {
    const store = new SqliteVectorStore(path);
    opened = true;
    try {
      await assistance.embed([new TextEncoder().encode("paid query")], {
        route: "nebius",
        kind: "index",
      });
    } catch {
      // A refused store never reaches this call. A store that opens can
      // reject the synthetic response after the provider has been called.
    } finally {
      store.close();
    }
  } catch (error) {
    const failure = error as Error;
    if (failure.name !== "UnsupportedVectorStoreError") throw error;
    message = failure.message;
  }
  return {
    opened,
    calls,
    message,
    sameBytes: Buffer.from(before).equals(await readFile(path)),
    wal: existsSync(`${path}-wal`),
    previous,
    next: layout(path),
  };
}

test("an unmarked vector store is refused before a provider call", async () => {
  const root = await directory();
  try {
    const finalPath = join(root, "final.sqlite");
    const oldPath = join(root, "old.sqlite");
    const futurePath = join(root, "future.sqlite");
    unmarkedFinalStore(finalPath);
    oldSchemaStore(oldPath);
    futureStore(futurePath);
    const refused =
      "The meaning index has no layout version. This program will not change it. Meaning search stays off.";
    const seen = [
      ["final", refused, await openAndEmbed(finalPath)],
      ["old", refused, await openAndEmbed(oldPath)],
      [
        "future",
        "The meaning index layout version 2 is not supported. This program will not change it. Meaning search stays off.",
        await openAndEmbed(futurePath),
      ],
    ] as const;
    assert.deepEqual(
      seen.map(([name, message, result]) => ({
        name,
        opened: result.opened,
        calls: result.calls,
        message: result.message,
        sameBytes: result.sameBytes,
        wal: result.wal,
        previous: result.previous,
        next: result.next,
      })),
      seen.map(([name, message, result]) => ({
        name,
        opened: false,
        calls: 0,
        message,
        sameBytes: true,
        wal: false,
        previous: result.previous,
        next: result.previous,
      })),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an empty database with another layout version is refused", async () => {
  const root = await directory();
  try {
    const path = join(root, "empty-future.sqlite");
    const database = new DatabaseSync(path);
    database.exec("PRAGMA user_version = 2");
    database.close();
    const before = await readFile(path);
    assert.throws(() => new SqliteVectorStore(path), {
      name: "UnsupportedVectorStoreError",
      message:
        "The meaning index layout version 2 is not supported. This program will not change it. Meaning search stays off.",
    });
    assert.equal(Buffer.from(before).equals(await readFile(path)), true);
    assert.equal(existsSync(`${path}-wal`), false);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(
        check
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
          )
          .all(),
        [],
      );
    } finally {
      check.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the indexing command refuses an unmarked index and leaves it unchanged", async () => {
  const root = await directory();
  try {
    const path = join(root, "semantic-vectors.sqlite");
    oldSchemaStore(path);
    await writeFile(join(root, "coordinator.sqlite"), "");
    const before = await readFile(path);
    const message =
      "The meaning index has no layout version. This program will not change it. Meaning search stays off.";
    const failure = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        new URL("../../../apps/server/src/semantic-cli.ts", import.meta.url)
          .pathname,
        "--data",
        root,
        "--command",
        "status",
        "--job",
        "job",
      ],
      { timeout: 60000 },
    ).then(
      () => {
        throw new Error("The indexing command accepted an unmarked index.");
      },
      (error: { code?: number; stdout?: string; stderr?: string }) => error,
    );
    assert.equal(failure.code, 1);
    const event = JSON.parse(String(failure.stdout).trim().split("\n").at(-1)!);
    assert.equal(event.event, "error");
    assert.equal(event.message, message);
    assert.equal(Buffer.from(before).equals(await readFile(path)), true);
    assert.equal(existsSync(`${path}-wal`), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a new vector store starts at layout version 1 and keeps its vectors", async () => {
  const root = await directory();
  try {
    const path = join(root, "new.sqlite");
    const created = new SqliteVectorStore(path);
    created.close();
    assert.equal(layout(path).version, 1);
    assert.equal(layout(path).claimCursor, true);
    assert.equal(layout(path).batchRoute, true);
    const database = new DatabaseSync(path);
    database
      .prepare("INSERT INTO semantic_vectors VALUES(?,?,?,?)")
      .run(
        "sha256:" + "ab".repeat(32),
        "sha256:" + "cd".repeat(32),
        Buffer.from([9, 8, 7, 6]),
        "kept",
      );
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    database.close();
    const reopened = new SqliteVectorStore(path);
    reopened.close();
    const stored = layout(path);
    assert.equal(stored.version, 1);
    assert.equal(stored.vector, "09080706");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
