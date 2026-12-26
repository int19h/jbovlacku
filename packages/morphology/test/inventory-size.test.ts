import assert from "node:assert/strict";
import test from "node:test";
import type {
  GismuRequest,
  LujvoComponentRequest,
  LujvoRequest,
  RafsiInventoryClaim,
} from "../../core/src/index.ts";
import { BuilderError } from "../src/errors.ts";
import { generateGismu } from "../src/gismu.ts";
import { buildLujvo } from "../src/lujvo.ts";

const CONSONANTS = [..."bcdfgjklmnprstvxz"];
const VOWELS = [..."aeiou"];

/** Generates valid distinct CVC/CVV short rafsi for synthetic inventory tests. */
function makeRafsiPool(count: number): string[] {
  const out: string[] = [];
  for (const c1 of CONSONANTS)
    for (const v1 of VOWELS)
      for (const c2 of CONSONANTS) {
        if (c1 === c2) continue;
        out.push(`${c1}${v1}${c2}`);
        if (out.length >= count) return out;
      }
  for (const c1 of CONSONANTS)
    for (const v1 of VOWELS)
      for (const v2 of VOWELS) {
        out.push(`${c1}${v1}'${v2}`);
        if (out.length >= count) return out;
      }
  return out;
}

const RAFSI_POOL = makeRafsiPool(512);

function makeClaims(wordCount: number, perWord: number): RafsiInventoryClaim[] {
  const claims: RafsiInventoryClaim[] = [];
  for (let w = 0; w < wordCount; w++) {
    const word = `word-${w}`;
    const spelling =
      w === 0 ? "cukta" : w === 1 ? "sinxa" : `brod${VOWELS[w % 5]}`;
    for (let r = 0; r < perWord; r++) {
      const rafsi =
        w === 0 && r === 0
          ? "cku"
          : w === 1 && r === 0
            ? "sni"
            : RAFSI_POOL[(w * 7 + r + 2) % RAFSI_POOL.length];
      claims.push({
        rafsi,
        word,
        spelling,
        pair: `pair-${w}-${r}`,
      });
    }
  }
  return claims;
}

const component = (
  id: string,
  spelling: string,
  rafsi: string,
  pair: string,
): LujvoComponentRequest => ({
  id,
  spelling,
  kind: "gismu",
  claims: [{ rafsi, pair }],
});

test("M1 [F]: lujvo builder accepts 313 words of 64 claims (20,032) with candidates equal to trimmed inventory", () => {
  const claims = makeClaims(313, 64);
  assert.equal(claims.length, 20_032);
  const components = [
    component("a", "cukta", "cku", "pair-0-0"),
    component("b", "sinxa", "sni", "pair-1-0"),
  ];
  const full: LujvoRequest = {
    profile: "cll",
    components,
    inventory: { snapshot: "sha256:" + "a".repeat(64), claims },
  };
  const usedRafsi = new Set(["cku", "cuk", "cukt", "sni", "sinx"]);
  const trimmed: LujvoRequest = {
    profile: "cll",
    components,
    inventory: {
      snapshot: "sha256:" + "a".repeat(64),
      claims: claims.filter((c) => usedRafsi.has(c.rafsi)),
    },
  };
  const fullResult = buildLujvo(full);
  const trimmedResult = buildLujvo(trimmed);
  assert.ok(fullResult.candidates.length > 0);
  assert.deepEqual(fullResult.candidates, trimmedResult.candidates);
});

test("M2 [F]: lujvo builder accepts 200,000 inventory claims with candidates equal to trimmed inventory", () => {
  const claims = makeClaims(3125, 64);
  assert.equal(claims.length, 200_000);
  const components = [
    component("a", "cukta", "cku", "pair-0-0"),
    component("b", "sinxa", "sni", "pair-1-0"),
  ];
  const fullResult = buildLujvo({
    profile: "cll",
    components,
    inventory: { snapshot: "sha256:" + "b".repeat(64), claims },
  });
  const usedRafsi = new Set(["cku", "cuk", "cukt", "sni", "sinx"]);
  const trimmedResult = buildLujvo({
    profile: "cll",
    components,
    inventory: {
      snapshot: "sha256:" + "b".repeat(64),
      claims: claims.filter((c) => usedRafsi.has(c.rafsi)),
    },
  });
  assert.ok(fullResult.candidates.length > 0);
  assert.deepEqual(fullResult.candidates, trimmedResult.candidates);
});

test("M3 [F]: gismu builder accepts 20,001 and 100,000 roots and claims and reports exact three close roots", () => {
  for (const size of [20_001, 100_000]) {
    const gismu = [
      { spelling: "banta", word: "w-identical" },
      { spelling: "bante", word: "w-final-vowel" },
      { spelling: "panta", word: "w-similar-consonant" },
      ...Array.from({ length: size - 3 }, (_, i) => ({
        spelling: "sakli",
        word: `filler-${i}`,
      })),
    ];
    const claims: RafsiInventoryClaim[] = Array.from(
      { length: size },
      (_, i) => ({
        rafsi: "sak",
        word: `cword-${i}`,
        spelling: "sakli",
        pair: `cpair-${i}`,
      }),
    );
    const req: GismuRequest = {
      sources: [
        {
          language: "eng",
          word: "banta",
          input: "banta",
          weight: { numerator: 1, denominator: 1 },
        },
      ],
      window: 8,
      manual: "banta",
      inventory: { gismu, claims },
    };
    const result = generateGismu(req);
    assert.ok(result.candidates.length > 0);
    assert.deepEqual(
      result.manual?.conflicts.map((c) => ({
        word: c.word,
        spelling: c.spelling,
        rule: c.rule,
      })),
      [
        { word: "w-identical", spelling: "banta", rule: "identical" },
        { word: "w-final-vowel", spelling: "bante", rule: "final-vowel" },
        {
          word: "w-similar-consonant",
          spelling: "panta",
          rule: "similar-consonant",
        },
      ],
    );
  }
});

test("M4: lujvo request with 30,000 claims of one used rafsi fails with conflict detail rows", () => {
  const components = [
    component("a", "cukta", "cku", "pair-own"),
    component("b", "sinxa", "sni", "pair-sni"),
  ];
  const claims: RafsiInventoryClaim[] = Array.from(
    { length: 30_000 },
    (_, i) => ({
      rafsi: "cku",
      word: `other-${i}`,
      spelling: "cukte",
      pair: `other-pair-${i}`,
    }),
  );
  assert.throws(
    () =>
      buildLujvo({
        profile: "cll",
        components,
        inventory: { claims },
      }),
    (error: unknown) =>
      error instanceof BuilderError &&
      error.failure.kind === "resource-limit" &&
      error.failure.measure === "conflict detail rows",
  );
});

test("M5: request that exhausts 1,000,000 candidate conflict work fails with the same measure when 100,000 unrelated claims are added", () => {
  const components: LujvoComponentRequest[] = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `c${i}`,
      spelling: "cukta",
      kind: "gismu",
      claims: [
        { rafsi: "cku", pair: "pair-cku" },
        { rafsi: "cuk", pair: "pair-cuk" },
      ],
    })),
    component("last", "sinxa", "sni", "pair-sni"),
  ];
  const baseClaims: RafsiInventoryClaim[] = Array.from(
    { length: 8_000 },
    () => ({
      rafsi: "cku",
      word: "w",
      spelling: "cukta",
      pair: "pair-cku",
    }),
  );
  const unrelatedClaims: RafsiInventoryClaim[] = Array.from(
    { length: 100_000 },
    (_, i) => ({
      rafsi: "zba",
      word: `z-${i}`,
      spelling: "zbasu",
      pair: `zpair-${i}`,
    }),
  );

  let baseError: BuilderError | undefined;
  assert.throws(
    () =>
      buildLujvo({
        profile: "cll",
        components,
        inventory: { claims: baseClaims },
        limits: { choice_product: 20_000, results: 32 },
      }),
    (err: unknown) => {
      if (err instanceof BuilderError) baseError = err;
      return (
        err instanceof BuilderError &&
        err.failure.kind === "resource-limit" &&
        err.failure.measure === "conflict detail work"
      );
    },
  );

  assert.throws(
    () =>
      buildLujvo({
        profile: "cll",
        components,
        inventory: { claims: [...baseClaims, ...unrelatedClaims] },
        limits: { choice_product: 20_000, results: 32 },
      }),
    (err: unknown) =>
      err instanceof BuilderError &&
      err.failure.kind === baseError!.failure.kind &&
      err.failure.measure === baseError!.failure.measure,
  );
});
