import { before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  initializeCore,
  wordId,
} from "../../../../packages/core/src/index.ts";

let routes: typeof import("../../src/app/router.ts").routes;

before(async () => {
  await initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
  Object.assign(globalThis, {
    location: new URL("http://local.invalid/"),
    history: { state: null },
  });
  routes = (await import("../../src/app/router.ts")).routes;
});

/** The path every ordinary spelling uses today. */
const legacy = (spelling: string, language?: string) =>
  `/word/${encodeURIComponent(spelling)}${language ? `?lang=${encodeURIComponent(language)}` : ""}`;

test("ordinary spellings keep the encoded word path", () => {
  const ordinary = [
    "klama",
    "te banli",
    "bángu",
    "na'e",
    "...",
    "jvw1:" + "a".repeat(63),
    "jvw1:" + "AB".repeat(32),
  ];
  for (const spelling of ordinary) {
    assert.equal(routes.word(spelling), legacy(spelling));
    assert.equal(routes.word(spelling, "en"), legacy(spelling, "en"));
  }
});

test("a dot, a dot-dot, and an id-shaped spelling use the word id", () => {
  const idShaped = "jvw1:" + "ab".repeat(32);
  for (const spelling of [".", "..", idShaped]) {
    const id = wordId({ language: "jbo", spelling });
    assert.notEqual(id, spelling);
    assert.equal(routes.word(spelling), `/word/${encodeURIComponent(id)}`);
    assert.equal(
      routes.word(spelling, "en"),
      `/word/${encodeURIComponent(id)}?lang=en`,
    );
  }
});
