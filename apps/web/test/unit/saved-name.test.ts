import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// The data modules read the page at load time. Give them one before importing.
(globalThis as { location?: unknown }).location = {
  origin: "http://peer.test",
  host: "peer.test",
};
(globalThis as { window?: unknown }).window = globalThis;
const core = await import("../../../../packages/core/src/index.ts");
const { effectiveOverlay, overlayDigest } =
  await import("../../src/data/personal.ts");
const { emptyOverlay } = await import("../../src/data/store.ts");
const { nameToSave, savedDate, savedName, savedNames } =
  await import("../../src/components/saved-name.ts");

before(async () =>
  core.initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  ),
);
const at = "2026-01-02T12:00:00.000Z";
const key = (digit: string) => `ed25519:${digit.repeat(64)}`;
const all = { kind: "*" as const, word: "*", language: "*" };
const rule = (subject: string, saved_name?: { name: string; at: string }) => ({
  issuer: key("a"),
  subject,
  scope: all,
  value: "heed" as const,
  weight: null,
  ...(saved_name ? { saved_name } : {}),
});

test("only a valid saved name is used, and no value throws", () => {
  for (const saved_name of [
    undefined,
    null,
    "Alice",
    7,
    [],
    {},
    { at },
    { name: 7, at },
    { name: "", at },
    { name: " \n ", at },
    { name: "a".repeat(81), at },
    { name: "Alice" },
    { name: "Alice", at: "yesterday" },
    { name: "Alice", at: 7 },
  ])
    assert.equal(savedName({ saved_name }), null, JSON.stringify(saved_name));
  // The limit counts code points, not UTF-16 units.
  for (const name of ["Alice", "😀".repeat(80), ` ${"a".repeat(80)} `])
    assert.deepEqual(savedName({ saved_name: { name, at } }), { name, at });
});

test("a choice keeps the first 80 code points of the name on screen", () => {
  assert.deepEqual(nameToSave(null), {});
  assert.deepEqual(nameToSave("  "), {});
  assert.equal(nameToSave("Alice").saved_name!.name, "Alice");
  const long = nameToSave("😀".repeat(81));
  assert.equal(long.saved_name!.name, "😀".repeat(80));
  assert.deepEqual(savedName(long), long.saved_name);
  assert.match(savedDate(long.saved_name!), /^\d{4}-\d{2}-\d{2}$/);
});

test("the newest valid name of a key wins, in rules and blocks", () => {
  const newer = { name: "Newer", at: "2026-01-03T12:00:00.000Z" };
  const older = { name: "Older", at };
  const broken = { name: "Broken", at: "later" };
  const names = savedNames({
    ...emptyOverlay(),
    trust: [
      rule(key("1"), newer),
      rule(key("1"), older),
      rule(key("2"), older),
      rule(key("3")),
    ],
    blocked: [
      { identity: key("1"), scope: all, saved_name: broken },
      { identity: key("2"), scope: all, saved_name: newer },
    ],
  });
  assert.deepEqual(
    [...names].sort(([a], [b]) => (a < b ? -1 : 1)),
    [
      [key("1"), newer],
      [key("2"), newer],
    ],
  );
  assert.equal(savedNames(null).size, 0);
});

test("saved names change neither the effective overlay nor its digest", () => {
  const overlay = (saved_name?: { name: string; at: string }) => ({
    ...emptyOverlay(),
    trust: [rule(key("1"), saved_name)],
    blocked: [
      {
        identity: key("2"),
        scope: all,
        ...(saved_name ? { saved_name } : {}),
      },
    ],
  });
  const effective = (saved_name?: { name: string; at: string }) =>
    effectiveOverlay(
      overlay(saved_name),
      `jve1:${"c".repeat(64)}`,
      { identity: key("a") },
      [],
    );
  const named = effective({ name: "Alice", at });
  assert.deepEqual(named, effective());
  assert.equal(overlayDigest(named), overlayDigest(effective()));
  assert.ok(!JSON.stringify(named).includes("Alice"));
});
