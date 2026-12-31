import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { identityFromSeed, initializeCore, prepareSelection, signHeader, utf8, wordId } from "../../../packages/core/src/index.ts";
import { writeLoadedView } from "../../../packages/importer/src/load-config.ts";
import {
  directory as makeDirectory,
  openRecent,
  submissionRows,
  viewBody,
  Writer,
} from "../../../packages/service/test/fixtures/recent-harness.ts";
import { createBackup } from "../src/capture.ts";
import { restoreArchive } from "../src/restore.ts";
import { SqliteVectorStore } from "../src/semantic.ts";
import { FileObjectStore, SqliteCoordinator } from "../src/storage.ts";
import { removeRefusedBodies } from "../src/withheld.ts";
import { startedRead } from "../../../packages/service/test/fixtures/started-read.ts";

const root = resolve(import.meta.dirname, "../../..");
const author = new Uint8Array(32).fill(71);
const other = new Uint8Array(32).fill(73);
const SECRET = "withheldmarker";

before(async () =>
  initializeCore(
    await readFile(join(root, "packages/core/generated/jvc_runtime_bg.wasm")),
  ),
);

/** Leaves the text in free pages, as the deletes of an ordinary server do. */
function litter(path: string) {
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE litter(value TEXT);
     INSERT INTO litter VALUES('${SECRET} ${"x".repeat(20_000)}'),('${SECRET}');
     DROP TABLE litter; PRAGMA wal_checkpoint(TRUNCATE)`,
  );
  db.close();
  assert.ok(readFileSync(path).includes(SECRET));
}

/** Each place in the directory that holds the text, as bytes or in a decodable form. */
function places(directory: string): string[] {
  const found: string[] = [];
  for (const file of readdirSync(directory, { recursive: true }) as string[]) {
    const path = join(directory, file);
    if (statSync(path).isDirectory()) continue;
    if (readFileSync(path).includes(SECRET)) found.push(file);
    if (/\.sqlite$/.test(file)) {
      const db = new DatabaseSync(path, { readOnly: true });
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      for (const { name } of tables)
        for (const row of db.prepare(`SELECT * FROM "${name}"`).all())
          if (
            Object.values(row).some((value) =>
              value instanceof Uint8Array
                ? Buffer.from(value).includes(SECRET)
                : String(value).includes(SECRET),
            )
          )
            found.push(`${file}:${name}`);
      db.close();
    } else if (/^(objects|package-parts|evaluation-cache)\//.test(file)) {
      const bytes = readFileSync(path);
      if ((/\.gz$/.test(file) ? gunzipSync(bytes) : bytes).includes(SECRET))
        found.push(file);
    }
  }
  return [...new Set(found)].sort();
}

/** Runs an ordinary server. `get` waits while it starts. */
async function start(context: TestContext, directory: string, view: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    JVC_DATA_DIR: directory,
    JVC_ASSETS_DIR: directory,
    JVC_VIEW: view,
  };
  for (const name of ["JVC_AI_ENABLED", "JVC_SEMANTIC_PROFILE"]) delete env[name];
  const server = spawn(
    process.execPath,
    ["--import", "tsx", join(root, "apps/server/src/main.ts")],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  context.after(() => server.kill("SIGKILL"));
  let output = "";
  let errors = "";
  server.stderr.on("data", (chunk) => { errors += chunk; });
  const port = await new Promise<number>((done, reject) => {
    server.stdout.on("data", (chunk) => {
      output += chunk;
      const line = output.split("\n").find((l) => l.includes('"listening"'));
      if (line) done(JSON.parse(line).address.port);
    });
    server.once("exit", () => reject(new Error(output)));
  });
  return {
    output: () => output + errors,
    get: (path: string) =>
      startedRead(() => fetch(`http://127.0.0.1:${port}/api/v1${path}`)),
    post: async (event: unknown) => {
      const response = await startedRead(() =>
        fetch(`http://127.0.0.1:${port}/api/v1/events`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(event),
        }),
      );
      return { status: response.status, ...((await response.json()) as any) };
    },
    stop: async () => {
      server.kill("SIGTERM");
      await once(server, "exit");
    },
  };
}

test("a restart removes a refused text from every store and answer", async (context) => {
  const directory = await makeDirectory("withheld-start-");
  context.after(() => rm(directory, { recursive: true, force: true }));
  const clock = { value: 60_000 };
  const writer = new Writer(clock);
  const view = writer.sign(
    author,
    { kind: "view.publish", parents: [] },
    viewBody(author),
  );
  const refused = writer.define(author, "jbovlackub8onaa", SECRET);
  const shared = writer.define(other, "jbovlackub8onaa", SECRET);
  const kept = writer.define(author, "jbovlackub8daa", "kept text");
  const hash = (refused.envelope as any).header.content.hash as string;
  const source = openRecent(directory, () => clock.value, {
    extra: { selectedView: view.envelope.id },
  });
  for (const event of [view, refused, shared, kept])
    await writer.post(source.service, event);
  source.coordinator.close();
  const rows = submissionRows(source.path);

  const word = `/words/${wordId({ language: "jbo", spelling: "jbovlackub8onaa" })}`;
  const before = await start(context, directory, view.envelope.id);
  assert.match(await (await before.get("/search?q=withheldmarker&language=en")).text(), /withheldmarker/);
  assert.match(await (await before.get("/recent")).text(), /jbovlackub8onaa/);
  const old = (await (await before.get("/manifest")).json()) as any;
  const parts = readdirSync(join(directory, "package-parts"));
  await before.stop();
  const databases = ["coordinator.sqlite", "semantic-vectors.sqlite"].map((name) => join(directory, name));
  new SqliteVectorStore(databases[1]).close();
  for (const path of [...databases, join(directory, "indexes.sqlite")]) litter(path);
  // An interrupted upload and a search part of an older version, beside a file that stays.
  const unused = (name: string) => join(directory, "objects", name);
  await writeFile(unused(".pending-1"), SECRET);
  await writeFile(unused(`sha256-${"1".repeat(64)}`), JSON.stringify([{ body: hash, plain_text: SECRET }]));
  await writeFile(unused(`sha256-${"2".repeat(64)}`), "[]");
  // The object, both projections, a search part and the checkpoint.
  const stored = places(directory).join();
  for (const place of [/objects/, /verified_records|semantic_records/, /package-parts/])
    assert.match(stored, place);

  const setRules = (refused_bodies: unknown[]) =>
    writeFile(
      join(directory, "local-policy.json"),
      JSON.stringify({ version: 1, writes: "open", refused_keys: [], refused_bodies }),
    );
  await setRules([
    { hash, reason: "PRIVATE REASON", since: "2026-12-27T10:00:00Z" },
  ]);
  for (let round = 0; round < 2; round++) {
    const after = await start(context, directory, view.envelope.id);
    for (const path of ["/search?q=withheldmarker&language=en", word]) {
      const response = await after.get(path);
      assert.equal(response.status, 200, path);
      const text = await response.text();
      assert.doesNotMatch(text.replaceAll('"query":"withheldmarker"', ""), /withheldmarker/, path);
    }
    for (const filter of ["", "?retired=1"]) {
      const recent = await (await after.get(`/recent${filter}`)).text();
      assert.match(recent, /jbovlackub8daa/);
      assert.doesNotMatch(recent, /jbovlackub8onaa/);
    }
    const body = await after.get(`/bodies/${encodeURIComponent(hash)}`);
    assert.deepEqual([body.status, ((await body.json()) as any).code], [403, "withheld"]);
    const pinned = await after.get(`${word}?snapshot=${old.snapshot}`);
    assert.equal(pinned.status, 410);
    const statuses = await Promise.all(
      parts.map(async (name) =>
        (await after.get(`/package-parts/${encodeURIComponent(name.replace("-", ":"))}`)).text(),
      ),
    );
    assert.ok(statuses.every((text) => !text.includes(SECRET)));
    // A new supply under the same rule stays refused.
    const again = await after.post(refused);
    assert.deepEqual([again.status, again.body_status, again.body_hash], [200, "withheld", null]);
    assert.doesNotMatch(after.output(), /PRIVATE/);
    // Only the first of the two starts has something to remove.
    assert.equal(after.output().includes('"bodies_withheld"'), round === 0);
    await after.stop();
    assert.deepEqual(places(directory), []);
    assert.equal(existsSync(unused(hash.replace(":", "-"))), false);
    assert.ok(existsSync(unused(`sha256-${"2".repeat(64)}`)));
    // The list hides the rows, and the rows keep their numbers.
    assert.deepEqual(submissionRows(source.path), rows);
  }

  // After the rule goes, a new supply fills the records at their places.
  await setRules([]);
  const allowed = await start(context, directory, view.envelope.id);
  assert.equal((await allowed.post(refused)).body_status, "present");
  const deadline = Date.now() + 30_000;
  let listed: string[] = [];
  while (listed.length < 3 && Date.now() < deadline) {
    const page = (await (await allowed.get("/recent")).json()) as any;
    listed = page.items.map((item: { event: string }) => item.event);
  }
  assert.deepEqual(listed, [kept, shared, refused].map((e) => e.envelope.id));
  await allowed.stop();
  assert.deepEqual(submissionRows(source.path), rows);
});

const rules = (...hashes: string[]) =>
  JSON.stringify({
    version: 1,
    writes: "open",
    refused_keys: [],
    refused_bodies: hashes.map((hash) => ({
      hash,
      reason: "PRIVATE REASON",
      since: "2026-12-27T10:00:00Z",
    })),
  });
const bodyOf = (event: { envelope: unknown }) =>
  (event.envelope as any).header.content.hash as string;

test("a body rule keeps accepted envelopes and selections in their own roles", async (context) => {
  const work = await makeDirectory("withheld-shared-objects-");
  context.after(() => rm(work, { recursive: true, force: true }));
  const directory = join(work, "source");
  mkdirSync(directory);
  const clock = { value: 60_000 };
  const writer = new Writer(clock);
  const kept = writer.define(author, "jbovlackub8daa", "kept text");
  const selection = prepareSelection(utf8(JSON.stringify([kept.envelope.id])));
  const view = writer.sign(author, { kind: "view.publish", parents: [] }, {
    ...viewBody(author),
    import_sets: [{ selection: selection.hash, source: "lensisku", importer: identityFromSeed(author) }],
  });
  const source = openRecent(directory, () => clock.value, {
    extra: { selectedView: view.envelope.id, allowPrototypeBatch: true },
  });
  const posted = await source.service.fetch(new Request("http://localhost/api/v1/import-selections", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: selection.canonical,
  }));
  assert.equal(posted.status, 201);
  await writer.post(source.service, kept);
  await writer.post(source.service, view);
  const envelopeHash = (await source.coordinator.load()).events[kept.envelope.id].envelope_hash;
  const hashes = [envelopeHash, selection.hash];
  const originals = await Promise.all(hashes.map((hash) => source.objects.get(hash)));
  for (const [i, hash] of hashes.entries()) {
    assert.ok(originals[i]);
    const envelope = signHeader(other, {
      version: 1,
      issuer: identityFromSeed(other),
      previous: [],
      nonce: String(i + 1).repeat(32),
      action: (kept.envelope.header as any).action,
      content: { hash, bytes: originals[i].length },
    });
    await writer.post(source.service, { envelope, body: null });
  }
  source.coordinator.close();
  await writeLoadedView(directory, { version: 1, view: view.envelope.id, selection: selection.hash });
  const policy = join(directory, "local-policy.json");
  await writeFile(policy, rules(...hashes));

  const check = async (path: string) => {
    const server = await start(context, path, view.envelope.id);
    const search = await server.get("/search?q=kept&language=en").catch((error) => {
      throw new Error(server.output(), { cause: error });
    });
    assert.equal(search.status, 200);
    assert.equal((await server.get(`/events/${encodeURIComponent(kept.envelope.id)}`)).status, 200);
    assert.equal((await server.get(`/import-selections/${encodeURIComponent(selection.hash)}`)).status, 200);
    for (const [i, hash] of hashes.entries()) {
      assert.equal((await server.get(`/bodies/${encodeURIComponent(hash)}`)).status, 403);
      assert.deepEqual(await new FileObjectStore(join(path, "objects")).get(hash), originals[i]);
      assert.ok(server.output().split("\n").some((line) =>
        line.includes('"withheld_object_retained"') && line.includes(hash),
      ));
    }
    assert.doesNotMatch(server.output(), /"bodies_withheld"|PRIVATE REASON/);
    await server.stop();
  };
  await check(directory);
  const archive = join(work, "archive");
  const target = join(work, "restored");
  await createBackup(directory, archive, { JVC_VIEW: view.envelope.id });
  assert.equal((await restoreArchive(archive, target)).withheld, 0);
  await check(target);
});

/** A stopped directory with a view and two records that share one text. */
async function stopped(context: TestContext) {
  const work = await makeDirectory("withheld-parts-");
  context.after(() => rm(work, { recursive: true, force: true }));
  const directory = join(work, "source");
  mkdirSync(directory);
  const clock = { value: 60_000 };
  const writer = new Writer(clock);
  const view = writer.sign(author, { kind: "view.publish", parents: [] }, viewBody(author));
  const pair = [author, other].map((key) => writer.define(key, "jbovlackub8onaa", SECRET));
  const kept = writer.define(author, "jbovlackub8daa", "kept text");
  const source = openRecent(directory, () => clock.value, {
    extra: { selectedView: view.envelope.id },
  });
  for (const event of [view, ...pair, kept]) await writer.post(source.service, event);
  source.coordinator.close();
  return { work, directory, view, pair, kept, hash: bodyOf(pair[0]) };
}

test("a removal that stops at any point is finished by the next start", async (context) => {
  const { directory, hash } = await stopped(context);
  const objects = new FileObjectStore(join(directory, "objects"));
  const run = async (change: (parts: { coordinator: SqliteCoordinator; objects: FileObjectStore }) => void = () => {}) => {
    const coordinator = new SqliteCoordinator(join(directory, "coordinator.sqlite"));
    const parts = { coordinator, objects: new FileObjectStore(join(directory, "objects")) };
    change(parts);
    try {
      await removeRefusedBodies(directory, coordinator, parts.objects, new Set([hash]), []);
    } finally {
      coordinator.close();
    }
  };
  const stop = () => {
    throw new Error("stopped here");
  };
  for (const name of ["package-parts", "evaluation-cache"]) mkdirSync(join(directory, name));
  // The derived files are gone, and the references still ask for the rest.
  await assert.rejects(() => run(({ coordinator }) => (coordinator.removeBodyCopies = stop)), /stopped here/);
  assert.equal(existsSync(join(directory, "package-parts")), false);
  assert.ok(await objects.get(hash));
  // Another process keeps the old pages alive: the server says so, and the references stay.
  const path = join(directory, "coordinator.sqlite");
  litter(path);
  const reader = new DatabaseSync(path);
  reader.exec("BEGIN; SELECT count(*) FROM events");
  await assert.rejects(() => run(), /is not complete.*coordinator\.sqlite.*The next start tries again/s);
  assert.ok(places(directory).includes("coordinator.sqlite"));
  reader.close();
  await assert.rejects(() => run(({ coordinator }) => (coordinator.removeBodyReferences = stop)), /stopped here/);
  // The references are gone, and the object files still wait.
  await assert.rejects(() => run(({ objects }) => (objects.delete = stop)), /stopped here/);
  assert.ok(await objects.get(hash));
  await run();
  assert.equal(await objects.get(hash), null);
  assert.deepEqual(places(directory), []);
});

test("a rule against the selected view stops the start before any change", async (context) => {
  const { directory, view, hash } = await stopped(context);
  const objects = new FileObjectStore(join(directory, "objects"));
  const coordinator = new SqliteCoordinator(join(directory, "coordinator.sqlite"));
  context.after(() => coordinator.close());
  const refused = new Set([hash, bodyOf(view)]);
  for (const views of [[view.envelope.id, undefined], [undefined, view.envelope.id]])
    await assert.rejects(
      () => removeRefusedBodies(directory, coordinator, objects, refused, views),
      (error: Error) => error.message.includes(view.envelope.id) && /Nothing was removed/.test(error.message),
    );
  assert.ok(await objects.get(hash));
  assert.ok((await coordinator.load()).events[view.envelope.id].body_hash);
});

test("a backup waits for the removal, and a restore applies the supplied rules", async (context) => {
  const { work, directory, view, pair, kept, hash } = await stopped(context);
  const older = join(work, "older");
  const env = { JVC_VIEW: view.envelope.id };
  await createBackup(directory, older, env);
  const policy = join(directory, "local-policy.json");
  await writeFile(policy, rules(hash));
  await assert.rejects(
    () => createBackup(directory, join(work, "early"), env),
    (error: Error) => error.message.includes(hash) && /Restart the server/.test(error.message),
  );
  assert.deepEqual(readdirSync(work).filter((name) => name.startsWith("early")), []);

  // Both records of the older archive lose the text, whichever one brings it.
  const target = join(work, "new");
  const { withheld } = await restoreArchive(older, target, policy);
  assert.equal(withheld, 2);
  assert.deepEqual(places(target), []);
  const restored = new SqliteCoordinator(join(target, "coordinator.sqlite"));
  const { events } = await restored.load();
  restored.close();
  for (const { envelope } of pair) assert.equal(events[envelope.id].body_hash, null);
  assert.equal(events[kept.envelope.id].body_hash, bodyOf(kept));

  const coordinator = new SqliteCoordinator(join(directory, "coordinator.sqlite"));
  await removeRefusedBodies(directory, coordinator, new FileObjectStore(join(directory, "objects")), new Set([hash]), []);
  coordinator.close();
  const later = await createBackup(directory, join(work, "later"), env);
  assert.equal(later.manifest.bodies.count, 2);
  assert.equal((await restoreArchive(join(work, "later"), join(work, "again"))).withheld, 0);

  await writeFile(policy, rules(bodyOf(view)));
  await assert.rejects(
    () => restoreArchive(older, join(work, "no-view"), policy),
    /refuses the body of the selected view jve1:/,
  );
});

for (const interrupt of [false, true])
  test(`a restore removes refused texts from older vectors${interrupt ? " after interruption" : ""}`, async (context) => {
    const { work, directory, view, pair, kept, hash } = await stopped(context);
    const archive = join(work, "archive");
    const target = join(work, "restored");
    const policy = join(work, "policy");
    await createBackup(directory, archive, { JVC_VIEW: view.envelope.id });
    await writeFile(policy, rules(hash));
    await restoreArchive(archive, target, policy);
    const path = join(target, "semantic-vectors.sqlite");
    new SqliteVectorStore(path).close();
    const db = new DatabaseSync(path);
    db.exec("INSERT INTO semantic_generations(id,snapshot,view,profile,eligible,state) VALUES('g','s','v','p',2,'completed')");
    for (const event of [pair[0], kept]) {
      const input = bodyOf(event);
      db.prepare("INSERT INTO semantic_inputs VALUES('p',?,?)").run(input, utf8(input === hash ? SECRET : "kept"));
      db.prepare("INSERT INTO semantic_vectors VALUES('p',?,X'01','op')").run(input);
      db.prepare("INSERT INTO semantic_associations VALUES('g',?,'e',?,6,'w','en',?,NULL)")
        .run(event.envelope.id, input, input);
    }
    db.exec("UPDATE semantic_usage SET associations=2,vectors=2,bytes=20");
    db.close();
    if (interrupt) {
      // Interrupt after the transaction commits but before free pages are cleared.
      litter(path);
      const remove = SqliteVectorStore.prototype.removeRecords;
      const interrupted = context.mock.method(SqliteVectorStore.prototype, "removeRecords",
        function (this: SqliteVectorStore, ids: string[]) {
          remove.call(this, ids);
          throw new Error("stopped after deletion");
        });
      const coordinator = new SqliteCoordinator(join(target, "coordinator.sqlite"));
      await assert.rejects(removeRefusedBodies(target, coordinator,
        new FileObjectStore(join(target, "objects")), new Set([hash]), []), /stopped after deletion/);
      coordinator.close();
      interrupted.mock.restore();
      assert.ok(readFileSync(path).includes(SECRET));
    }
    const restart = async () => {
      const server = await start(context, target, view.envelope.id);
      assert.equal((await server.get("/manifest")).status, 200);
      await server.stop();
    };
    await restart();
    assert.deepEqual(places(target), []);
    const clean = readFileSync(path);
    const checked = new DatabaseSync(path, { readOnly: true });
    for (const table of ["semantic_inputs", "semantic_vectors", "semantic_associations"])
      assert.deepEqual(checked.prepare(`SELECT input FROM ${table}`).all().map((row) => row.input), [bodyOf(kept)]);
    checked.close();
    const modified = statSync(path).mtimeMs;
    await restart();
    assert.equal(statSync(path).mtimeMs, modified);
    assert.deepEqual(readFileSync(path), clean);
  });
