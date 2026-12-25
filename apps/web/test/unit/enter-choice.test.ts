import assert from "node:assert/strict";
import test from "node:test";
import {
  enterChoice,
  type ShownPartRow,
} from "../../src/model/builders.ts";

const noop = () => {};
const row = (
  wordId: string | null,
  add: (() => void) | null = noop,
  entered = false,
): ShownPartRow => ({ wordId, add, entered });

test("enterChoice returns none when the package search failed, even with an as-entered fallback row", () => {
  const fallback = row("jvw1:sance", noop, true);
  assert.deepEqual(
    enterChoice({ query: "sance", failed: true, rows: [fallback] }, "jvw1:sance"),
    { kind: "none" },
  );
});

test("enterChoice prefers the exact queryIdentity row when other addable rows also appear", () => {
  const other = row("jvw1:other", () => {});
  const exact = row("jvw1:cukta", () => {});
  const extra = row("jvw1:vlacku", () => {});
  assert.deepEqual(
    enterChoice(
      { query: "cukta", failed: false, rows: [other, exact, extra] },
      "jvw1:cukta",
    ),
    { kind: "add", row: exact },
  );
});

test("enterChoice selects the single addable row when queryIdentity does not match any row", () => {
  const only = row("jvw1:cukta", () => {});
  const oversized = row("jvw1:big", null);
  assert.deepEqual(
    enterChoice(
      { query: "CUKTA", failed: false, rows: [oversized, only] },
      "jvw1:CUKTA",
    ),
    { kind: "add", row: only },
  );
});

test("enterChoice selects the single as-entered row when no package is saved", () => {
  const entered = row(null, () => {}, true);
  assert.deepEqual(
    enterChoice({ query: "sance", failed: false, rows: [entered] }, "jvw1:sance"),
    { kind: "add", row: entered },
  );
});

test("enterChoice reports ambiguous when two or more rows have add and none matches a listed queryIdentity, even with an as-entered cmevla row", () => {
  const r1 = row("jvw1:cukta", () => {});
  const r2 = row("jvw1:ckusro", () => {});
  const asEntered = row("jvw1:book", () => {}, true);
  assert.deepEqual(
    enterChoice(
      { query: "book", failed: false, rows: [r1, r2, asEntered] },
      "jvw1:book",
    ),
    { kind: "ambiguous" },
  );
});

test("enterChoice returns none when no row has add", () => {
  assert.deepEqual(
    enterChoice({ query: "zzz", failed: false, rows: [] }, "jvw1:zzz"),
    { kind: "none" },
  );
  assert.deepEqual(
    enterChoice(
      { query: "oversized", failed: false, rows: [row("jvw1:oversized", null)] },
      "jvw1:oversized",
    ),
    { kind: "none" },
  );
});

test("enterChoice distinguishes two words that differ only in letter case by queryIdentity", () => {
  const lower = row("jvw1:lower-cukta", () => {});
  const upper = row("jvw1:upper-Cukta", () => {});
  assert.deepEqual(
    enterChoice(
      { query: "Cukta", failed: false, rows: [lower, upper] },
      "jvw1:upper-Cukta",
    ),
    { kind: "add", row: upper },
  );
  assert.deepEqual(
    enterChoice(
      { query: "cukta", failed: false, rows: [lower, upper] },
      "jvw1:lower-cukta",
    ),
    { kind: "add", row: lower },
  );
});
