/** Run both importers on the shared format vectors. Compare their exact carriers. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  canonicalize,
  identityFromSeed,
  initializeCore,
  prepareAdmission,
  utf8,
} from "../../core/src/index.ts";
import {
  type ImportCase,
  carrier,
  recordCases,
  vectors,
} from "../../core/test/format-vectors.ts";
import { type Carrier, importCapture } from "../src/index.ts";
import { importSqlSnapshot } from "../src/sql.ts";

interface Outcome {
  carriers: Carrier[];
  unresolved: (number | null)[];
}
const seedOf = (byte: number) => new Uint8Array(32).fill(byte);
const text = (value: unknown) => canonicalize(utf8(JSON.stringify(value)));
const nonceOf = ({ envelope }: Carrier) =>
  (envelope.header as unknown as { nonce: string }).nonce;
const { randomBytes } = crypto;
const { normalize } = String.prototype;
let directory: string;
let nonce: number;
before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  directory = await mkdtemp(join(base, "import-vectors-"));
  // Each vector numbers its nonces in signing order. An importer has no other choice to make.
  crypto.randomBytes = ((size: number) => {
    const bytes = Buffer.alloc(size);
    bytes.writeUInt32BE(++nonce, size - 4);
    return bytes;
  }) as typeof randomBytes;
  syncBuiltinESMExports();
});
after(async () => {
  crypto.randomBytes = randomBytes;
  syncBuiltinESMExports();
  await rm(directory, { recursive: true, force: true });
});

const adapters: Record<
  ImportCase["adapter"],
  (test: ImportCase) => Promise<() => Promise<Outcome>>
> = {
  async rest({ manifest, seed, roots, source }) {
    let journal: ReturnType<typeof importCapture>["journal"] | undefined;
    return async () => {
      const result = importCapture({
        manifest: manifest as never,
        seed: seedOf(seed),
        sourceBytes: utf8(source),
        roots: rootsOf(roots),
        journal,
      });
      journal = result.journal;
      return {
        carriers: result.carriers,
        unresolved: result.report.unresolved.map(({ record }) => record),
      };
    };
  },
  async sql({ name, manifest, seed, roots, source }) {
    const folder = join(directory, name.replaceAll("/", "-"));
    await mkdir(folder);
    const sourcePath = join(folder, "source.sql");
    const manifestPath = join(folder, "manifest.json");
    const output = join(folder, "proposal");
    await writeFile(sourcePath, source);
    await writeFile(manifestPath, JSON.stringify(manifest));
    return async () => {
      const { report } = await importSqlSnapshot({
        sourcePath,
        manifestPath,
        output,
        seed: seedOf(seed),
        roots: rootsOf(roots),
      });
      const lines = await readFile(join(output, "carriers.jsonl"), "utf8");
      return {
        carriers: lines
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
        unresolved: report.unresolved.map(({ record }) => record),
      };
    };
  },
};
const rootsOf = (roots: string[]) =>
  roots.map((root) => ({
    identity: identityFromSeed(seedOf(Number(root.replace("@key:", "")))),
    q: { numerator: 1, denominator: 1 },
  }));
const cases = vectors.cases.filter((test) => test.kind === "import");

for (const adapter of ["rest", "sql"] as const) {
  const selected = cases.filter((test) => test.adapter === adapter);
  for (const vector of selected)
    test(`${vector.name} gives its exact carriers and repeats them`, async () => {
      const run = await adapters[adapter](vector);
      const expected = vector.expect.carriers.map((name) =>
        carrier(recordCases.get(name)!),
      );
      for (const repeat of [false, true]) {
        if (!repeat) nonce = 0;
        const { carriers, unresolved } = await run();
        carriers.sort((a, b) => (nonceOf(a) < nonceOf(b) ? -1 : 1));
        // Compare the signed bytes first. Admission then reads the same bytes.
        assert.deepEqual(
          carriers.map(({ envelope, body }) => ({
            id: envelope.id,
            body: text(body),
            envelope: text(envelope),
          })),
          expected,
        );
        assert.deepEqual(unresolved, vector.expect.unresolved);
        assert.equal(nonce, expected.length);
      }
      for (const { body, envelope } of expected) {
        const admitted = prepareAdmission(
          utf8(`{"envelope":${envelope},"body":${body}}`),
        );
        assert.equal(admitted.envelope, envelope);
        assert.equal(admitted.body, body);
        assert.equal(admitted.action_valid, true);
        assert.equal(admitted.body_status, "present");
      }
    });
  test(`the ${adapter} vectors cover complete and incomplete imports`, () => {
    assert.ok(selected.some(({ expect }) => expect.unresolved.length === 0));
    assert.ok(selected.some(({ expect }) => expect.unresolved.length > 0));
  });
  test(`the ${adapter} importer does not ask the host to normalize`, async () => {
    const vector = selected[0];
    const run = await adapters[adapter]({
      ...vector,
      name: `${vector.name}-host`,
    });
    nonce = 0;
    String.prototype.normalize = () => {
      throw new Error("The host normalized a string.");
    };
    try {
      const { carriers } = await run();
      assert.deepEqual(
        carriers.map(({ envelope }) => envelope.id).sort(),
        vector.expect.carriers
          .map((name) => recordCases.get(name)!.derived.id)
          .sort(),
      );
    } finally {
      String.prototype.normalize = normalize;
    }
  });
}
