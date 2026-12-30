import { packageMorphology } from "../../morphology/src/types.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import {
  canonicalize,
  contentHash,
  initializeCore,
  utf8,
} from "../../core/src/index.ts";
import {
  canonicalManifestBytes,
  rebasePackages,
  type MaterializedPackage,
  type MaterializedPackages,
} from "../src/packages.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

const canonical = (value: unknown) =>
  utf8(canonicalize(utf8(JSON.stringify(value))));

function fixture(): MaterializedPackages {
  const result: Record<string, MaterializedPackage> = {};
  for (const language of ["ru", "jbo", "fr", "es", "en", "de"]) {
    const manifest = {
      version: 3 as const,
      morphology: packageMorphology,
      language,
      snapshot: "previous",
      parts: [{ hash: "immutable-part", bytes: 41, count: 1 }],
    };
    const bytes = canonical(manifest);
    result[language] = {
      manifest,
      hash: contentHash(bytes),
      bytes: bytes.length,
    };
  }
  return { entries: [], packages: result };
}

test("package rebasing builds sorted canonical manifests in memory", async () => {
  const previous = fixture();
  const result = await rebasePackages(previous, "next");
  assert.equal(result.entries, previous.entries);

  assert.deepEqual(
    Object.keys(result.packages),
    Object.keys(previous.packages).sort(),
  );
  for (const language of Object.keys(previous.packages).sort()) {
    const manifest = {
      ...previous.packages[language].manifest,
      snapshot: "next",
    };
    const bytes = canonical(manifest);
    const hash = contentHash(bytes);
    assert.deepEqual(result.packages[language], {
      manifest,
      hash,
      bytes: bytes.length,
    });
    assert.deepEqual(
      canonicalManifestBytes(result.packages[language].manifest),
      bytes,
    );
  }
});
