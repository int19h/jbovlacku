import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import { initializeCore } from "../../core/src/index.ts";
import { importFixture } from "./fixtures/detail-capture.ts";
import { loadImportProposal } from "../src/load.ts";

const fixtures = new URL("../fixtures/", import.meta.url);
before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

test("a later import of the same source loads around a refused definition", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "jvc-withheld-load-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceBytes = await readFile(new URL("lensisku-sample.json", fixtures));
  const seed = new Uint8Array(32).fill(42);
  const firstPath = join(root, "first");
  const first = await importFixture({ sourceBytes, seed, roots: [], output: firstPath });
  await cp(firstPath, join(root, "second"), { recursive: true });
  const refused = structuredClone(first.journal.entries["4"].versions[0].carrier);
  const hash = (refused.envelope.header as any).content.hash as string;

  // Weeks later another row of the source has a new text.
  const next = JSON.parse(sourceBytes.toString());
  next.definitions[1].definition = "a changed letteral";
  const nextBytes = Buffer.from(JSON.stringify(next));
  const second = await importFixture({
    output: join(root, "second"),
    sourceBytes: nextBytes,
    seed,
    roots: [],
  });
  assert.equal(second.report.revised, 1);
  // The unchanged definition is sent and selected again, with the same body.
  assert.ok(second.selection.ids.includes(refused.envelope.id));
  assert.ok(
    second.carriers.some(({ envelope }) => envelope.id === refused.envelope.id),
  );

  const directory = join(root, "data");
  await mkdir(directory);
  await writeFile(
    join(directory, "local-policy.json"),
    JSON.stringify({
      version: 1,
      writes: "open",
      refused_keys: [],
      refused_bodies: [{ hash, reason: "private", since: "2026-12-27T10:00:00Z" }],
    }),
  );
  for (const [name, result] of [
    ["first", first],
    ["second", second],
  ] as const) {
    const loaded = await loadImportProposal({ proposal: join(root, name), directory });
    const coordinator = new SqliteCoordinator(join(directory, "coordinator.sqlite"));
    try {
      const { events } = await coordinator.load();
      assert.equal(events[refused.envelope.id].body_hash, null, name);
      for (const id of result.selection.ids)
        if (id !== refused.envelope.id) assert.ok(events[id].body_hash, name);
    } finally {
      coordinator.close();
    }
    assert.equal(await new FileObjectStore(join(directory, "objects")).get(hash), null);
    assert.equal((loaded as { withheld?: number }).withheld, 1);
  }
});

test("without the journal, the same source text gets another body", async () => {
  const sourceBytes = await readFile(new URL("lensisku-sample.json", fixtures));
  const seed = new Uint8Array(32).fill(42);
  const bodyOf = async (bytes: Buffer) =>
    (
      (await importFixture({
        sourceBytes: bytes,
        seed,
        roots: [],
      })).journal.entries["4"].versions[0].carrier.envelope.header as any
    ).content.hash;
  const changed = JSON.parse(sourceBytes.toString());
  changed.definitions[0].score = 100;
  const later = Buffer.from(JSON.stringify(changed));
  assert.notEqual(await bodyOf(sourceBytes), await bodyOf(later));
});
