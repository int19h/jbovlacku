import assert from "node:assert/strict";
import test from "node:test";
import { enterChoice, type ShownPartRow } from "../../src/model/builders.ts";

const noop = () => {};
const row = (
  wordId: string | null,
  add: (() => void) | null = noop,
  entered = false,
): ShownPartRow => ({ wordId, add, entered });

const choose = enterChoice;

test("enterChoice returns none when the package search failed, even with an as-entered fallback row", () => {
  const fallback = row(null, noop, true);
  assert.deepEqual(
    choose(
      { query: "sance", failed: true, rows: [fallback] },
      "jvw1:sance",
      true,
    ),
    { kind: "none" },
  );
});

test("enterChoice prefers the exact queryIdentity row when other addable rows also appear", () => {
  const other = row("jvw1:other", () => {});
  const exact = row("jvw1:cukta", () => {});
  const extra = row("jvw1:vlacku", () => {});
  assert.deepEqual(
    choose(
      { query: "cukta", failed: false, rows: [other, exact, extra] },
      "jvw1:cukta",
      false,
    ),
    { kind: "add", row: exact },
  );
  assert.deepEqual(
    choose(
      { query: "cukta", failed: false, rows: [other, exact, extra] },
      "jvw1:cukta",
      true,
    ),
    { kind: "add", row: exact },
  );
});

test("enterChoice selects a single inexact listed row only when seen is true", () => {
  const only = row("jvw1:cukta", () => {});
  const oversized = row("jvw1:big", null);
  assert.deepEqual(
    choose(
      { query: "CUKTA", failed: false, rows: [oversized, only] },
      "jvw1:CUKTA",
      false,
    ),
    { kind: "none" },
  );
  assert.deepEqual(
    choose(
      { query: "CUKTA", failed: false, rows: [oversized, only] },
      "jvw1:CUKTA",
      true,
    ),
    { kind: "add", row: only },
  );
});

test("enterChoice selects the single as-entered row when no package is saved, whether seen is false or true", () => {
  const entered = row(null, () => {}, true);
  assert.deepEqual(
    choose(
      { query: "sance", failed: false, rows: [entered] },
      "jvw1:sance",
      false,
    ),
    { kind: "add", row: entered },
  );
  assert.deepEqual(
    choose(
      { query: "sance", failed: false, rows: [entered] },
      "jvw1:sance",
      true,
    ),
    { kind: "add", row: entered },
  );
});

test("enterChoice reports ambiguous when two or more rows have add and none matches a listed queryIdentity, with or without an as-entered row", () => {
  const r1 = row("jvw1:cukta", () => {});
  const r2 = row("jvw1:ckusro", () => {});
  const asEntered = row(null, () => {}, true);
  assert.deepEqual(
    choose(
      { query: "book", failed: false, rows: [r1, r2, asEntered] },
      "jvw1:book",
      true,
    ),
    { kind: "ambiguous" },
  );
  assert.deepEqual(
    choose({ query: "without", failed: false, rows: [r1, r2] }, null, true),
    { kind: "ambiguous" },
  );
});

test("enterChoice returns none when no row has add", () => {
  assert.deepEqual(
    choose({ query: "zzz", failed: false, rows: [] }, "jvw1:zzz", true),
    { kind: "none" },
  );
  assert.deepEqual(
    choose(
      {
        query: "oversized",
        failed: false,
        rows: [row("jvw1:oversized", null)],
      },
      "jvw1:oversized",
      true,
    ),
    { kind: "none" },
  );
});

test("enterChoice distinguishes two words that differ only in letter case by queryIdentity", () => {
  const lower = row("jvw1:lower-cukta", () => {});
  const upper = row("jvw1:upper-Cukta", () => {});
  assert.deepEqual(
    choose(
      { query: "Cukta", failed: false, rows: [lower, upper] },
      "jvw1:upper-Cukta",
      true,
    ),
    { kind: "add", row: upper },
  );
  assert.deepEqual(
    choose(
      { query: "cukta", failed: false, rows: [lower, upper] },
      "jvw1:lower-cukta",
      true,
    ),
    { kind: "add", row: lower },
  );
});
