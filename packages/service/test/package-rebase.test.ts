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
  const packages = (version: 1 | 2) => {
    const result: Record<string, MaterializedPackage> = {};
    for (const language of ["ru", "jbo", "fr", "es", "en", "de"]) {
      const manifest = {
        version,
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
    return result;
  };
  return { entries: [], packages: packages(1), packages2: packages(2) };
}

test("package rebasing builds sorted canonical manifests in memory across versions", async () => {
  const previous = fixture();
  const result = await rebasePackages(previous, "next");
  assert.equal(result.entries, previous.entries);
  for (const field of ["packages", "packages2"] as const) {
    assert.deepEqual(
      Object.keys(result[field]),
      Object.keys(previous[field]).sort(),
    );
    for (const language of Object.keys(previous[field]).sort()) {
      const manifest = {
        ...previous[field][language].manifest,
        snapshot: "next",
      };
      const bytes = canonical(manifest);
      const hash = contentHash(bytes);
      assert.deepEqual(result[field][language], {
        manifest,
        hash,
        bytes: bytes.length,
      });
      assert.deepEqual(
        canonicalManifestBytes(result[field][language].manifest),
        bytes,
      );
    }
  }
});
