import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import { contentHash, initializeCore } from "../../core/src/index.ts";
import { importCapture, type CaptureManifest } from "../src/index.ts";
import { loadImportProposal } from "../src/load.ts";
import { publishProposal } from "../src/storage.ts";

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
  const manifest: CaptureManifest = JSON.parse(
    await readFile(new URL("lensisku-sample.manifest.json", fixtures), "utf8"),
  );
  const seed = new Uint8Array(32).fill(42);
  const first = importCapture({ sourceBytes, manifest, seed, roots: [] });
  const refused = structuredClone(first.journal.entries["4"].versions[0].carrier);
  const hash = (refused.envelope.header as any).content.hash as string;

  // Weeks later another row of the source has a new text.
  const next = JSON.parse(sourceBytes.toString());
  next.definitions[1].definition = "a changed letteral";
  const nextBytes = Buffer.from(JSON.stringify(next));
  const nextManifest = { ...manifest, sha256: contentHash(nextBytes) };
  const second = importCapture({
    sourceBytes: nextBytes,
    manifest: nextManifest,
    seed,
    roots: [],
    journal: structuredClone(first.journal),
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
  for (const [name, bytes, info, result] of [
    ["first", sourceBytes, manifest, first],
    ["second", nextBytes, nextManifest, second],
  ] as const) {
    await publishProposal(join(root, name), bytes, info, result);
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
  const manifest: CaptureManifest = JSON.parse(
    await readFile(new URL("lensisku-sample.manifest.json", fixtures), "utf8"),
  );
  const seed = new Uint8Array(32).fill(42);
  const bodyOf = (bytes: Buffer) =>
    (
      importCapture({
        sourceBytes: bytes,
        manifest: { ...manifest, sha256: contentHash(bytes) },
        seed,
        roots: [],
      }).journal.entries["4"].versions[0].carrier.envelope.header as any
    ).content.hash;
  const later = Buffer.from(JSON.stringify({ ...JSON.parse(sourceBytes.toString()), later: 1 }));
  assert.notEqual(bodyOf(sourceBytes), bodyOf(later));
});
