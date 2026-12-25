import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  analyzeWord,
  conversionSpelling,
  type Conversion,
  type ConversionSpelling,
} from "../src/index.ts";

const PROFILE = "extended-v4" as const;

test("S1 and S2: multiword conversion phrases and presentation normalization", () => {
  const conversions: Conversion[] = ["se", "te", "ve", "xe"];
  for (const conversion of conversions) {
    assert.deepEqual(conversionSpelling(PROFILE, `${conversion} vecnu`), {
      conversion,
      form: "phrase",
      bases: ["vecnu"],
      base_kind: "gismu",
      rafsi: null,
    } satisfies ConversionSpelling);
  }

  const expectedTe: ConversionSpelling = {
    conversion: "te",
    form: "phrase",
    bases: ["vecnu"],
    base_kind: "gismu",
    rafsi: null,
  };
  assert.deepEqual(conversionSpelling(PROFILE, "TE vecnu"), expectedTe);
  assert.deepEqual(conversionSpelling(PROFILE, "te  vecnu"), expectedTe);
  assert.deepEqual(conversionSpelling(PROFILE, "  .TE,  vec,nu. "), expectedTe);
});

test("S3: excluded chains, phrases, zei conversions, non-conversions, and oversized strings return null without throwing", () => {
  for (const input of [
    "se te vecnu",
    "se se vecnu",
    "lo se vecnu",
    "se vecnu be fi mi",
    "se mlatu cmalu",
    "se zei vecnu",
    "se bu zei vecnu",
    "se",
    "vecnu",
    "",
    "   ",
    "hello world",
    "a".repeat(200),
    "se " + "a".repeat(200),
    "te. vecnu",
    "sé vecnu",
    "se puku",
  ]) {
    assert.equal(conversionSpelling(PROFILE, input), null, input);
  }
});

test("S4 and S5: single cmavo base and zei-compound base phrases", () => {
  assert.deepEqual(conversionSpelling(PROFILE, "se du"), {
    conversion: "se",
    form: "phrase",
    bases: ["du"],
    base_kind: "cmavo",
    rafsi: null,
  } satisfies ConversionSpelling);

  assert.deepEqual(conversionSpelling(PROFILE, "se vecnu zei cmalu"), {
    conversion: "se",
    form: "phrase",
    bases: ["vecnu zei cmalu"],
    base_kind: "lujvo",
    rafsi: null,
  } satisfies ConversionSpelling);
});

test("S6, S7, S8, S9: two-part conversion lujvo, short rafsi, gismu false friends, and chains", () => {
  const pairs: [string, Conversion][] = [
    ["selvecnu", "se"],
    ["tervecnu", "te"],
    ["velvecnu", "ve"],
    ["xelvecnu", "xe"],
  ];
  for (const [word, conversion] of pairs) {
    assert.deepEqual(conversionSpelling(PROFILE, word), {
      conversion,
      form: "lujvo",
      bases: ["vecnu"],
      base_kind: null,
      rafsi: null,
    } satisfies ConversionSpelling);
  }

  // Whole-word core second part in a two-part lujvo.
  assert.deepEqual(conversionSpelling(PROFILE, "seldamza"), {
    conversion: "se",
    form: "lujvo",
    bases: ["damza"],
    base_kind: null,
    rafsi: null,
  } satisfies ConversionSpelling);

  // S7: short rafsi base.
  assert.deepEqual(conversionSpelling(PROFILE, "selbri"), {
    conversion: "se",
    form: "lujvo",
    bases: [],
    base_kind: null,
    rafsi: "bri",
  } satisfies ConversionSpelling);

  // S8: gismu starting with sel/ter.
  assert.equal(conversionSpelling(PROFILE, "selci"), null);
  assert.equal(conversionSpelling(PROFILE, "terdi"), null);

  // S9: conversion lujvo chain.
  assert.equal(conversionSpelling(PROFILE, "seltervecnu"), null);
});

test("S10, S11, S12: compound base candidates, tail preservation, bonding rebuild, and unrecoverable base", () => {
  // S10: tail alone is not a valid lujvo; rebuilt bonding supplies the exact base.
  for (const [word, conversion, base] of [
    ["selcaugau", "se", "caurgau"],
    ["selba'agau", "se", "ba'argau"],
    ["selyli'erafsi", "se", "li'enrafsi"],
    ["selniglasto", "se", "nigylasto"],
    ["xeldi'afriti", "xe", "di'arfriti"],
  ] as const) {
    assert.deepEqual(
      conversionSpelling(PROFILE, word),
      {
        conversion,
        form: "lujvo",
        bases: [base],
        base_kind: null,
        rafsi: null,
      } satisfies ConversionSpelling,
      word,
    );
  }

  // S11: tail keeps an explicit extended join that default bonding omits.
  assert.deepEqual(conversionSpelling(PROFILE, "selprejumydu'a'y'utka"), {
    conversion: "se",
    form: "lujvo",
    bases: ["prejumydu'a'y'utka"],
    base_kind: null,
    rafsi: null,
  } satisfies ConversionSpelling);
  assert.deepEqual(conversionSpelling(PROFILE, "terytraduki'yterytraduki"), {
    conversion: "te",
    form: "lujvo",
    bases: ["traduki'yterytraduki"],
    base_kind: null,
    rafsi: null,
  } satisfies ConversionSpelling);

  // When both the tail and the rebuilt form parse back to the same parts, both appear in order without duplicates.
  assert.deepEqual(conversionSpelling(PROFILE, "selprejumydu'a"), {
    conversion: "se",
    form: "lujvo",
    bases: ["prejumydu'a", "prejumdu'a"],
    base_kind: null,
    rafsi: null,
  } satisfies ConversionSpelling);

  // S12: neither tail nor rebuilt form parses back to the remaining parts.
  assert.equal(conversionSpelling(PROFILE, "velski'y'esku"), null);
});

test("S13: se W over at least 200 real brivla from existing package fixtures", () => {
  const gencmu = JSON.parse(
    readFileSync(
      new URL("../evidence/gencmu-words.json", import.meta.url),
      "utf8",
    ),
  ) as {
    cases: { input: string }[];
    retained_typed_lujvo: { cases: { word: string }[] };
  };
  const zei = JSON.parse(
    readFileSync(
      new URL("../evidence/zei-lujvo-imports.json", import.meta.url),
      "utf8",
    ),
  ) as { cases: { spelling: string; supported: boolean }[] };
  const parses = JSON.parse(
    readFileSync(
      new URL("../evidence/word-parses.json", import.meta.url),
      "utf8",
    ),
  ) as { cases: { word: string }[] };

  const candidates = new Set<string>();
  for (const row of gencmu.cases) candidates.add(row.input);
  for (const row of gencmu.retained_typed_lujvo.cases) candidates.add(row.word);
  for (const row of zei.cases) if (row.supported) candidates.add(row.spelling);
  for (const row of parses.cases) candidates.add(row.word);

  let brivlaCount = 0;
  for (const word of candidates) {
    const analyzed = analyzeWord(PROFILE, word);
    if (
      analyzed.normalized === null ||
      (analyzed.kind !== "gismu" &&
        analyzed.kind !== "lujvo" &&
        analyzed.kind !== "fuhivla")
    )
      continue;
    brivlaCount++;
    assert.deepEqual(
      conversionSpelling(PROFILE, `se ${word}`),
      {
        conversion: "se",
        form: "phrase",
        bases: [analyzed.normalized],
        base_kind: analyzed.kind,
        rafsi: null,
      } satisfies ConversionSpelling,
      word,
    );
  }
  assert.ok(
    brivlaCount >= 200,
    `expected at least 200 brivla, tested ${brivlaCount}`,
  );
});
