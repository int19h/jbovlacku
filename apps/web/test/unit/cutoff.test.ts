import assert from "node:assert/strict";
import { test } from "node:test";
import type { CutoffFacts } from "../../src/model/cutoff.ts";

(globalThis as { location?: unknown }).location = {
  host: "local.test",
  origin: "http://local.test",
};
const { cutoffLines } = await import("../../src/model/cutoff.ts");
const { getWord, getActivity } = await import("../../src/data/api.ts");

const EXCLUDED =
  "This record falls outside the history kept after a key transfer or a compromise notice.";
const DEFINITION =
  "You can still read this definition and its reviews. It has no rank.";
const CLAIM =
  "You can still read this claim. It does not count toward the rafsi assignment.";
const CONVERSION =
  "The source definition has no rank, so this conversion has no rank.";
const MISSING = "The body of this record is unavailable.";
const PENDING =
  "The server needs more records to decide which history to keep.";
const IGNORED =
  "This notice took effect. It skipped the listed IDs because they do not belong to the history leading to this notice.";
const NOTHING_KEPT = "No record from this key keeps its authority.";
const SELF = "Choose a different key. A key cannot take over from itself.";

const event = (digit: string) => "jve1:" + digit.repeat(64);
const issuer = "ed25519:" + "a".repeat(64);
const facts = (overrides: Partial<CutoffFacts>): CutoffFacts => ({
  action: { kind: "definition.publish" },
  issuer,
  reasons: ["outside_retained_history"],
  body: "present",
  ...overrides,
});
const notice = (safe: string[]) => ({ kind: "identity.compromise", safe });
const claim = { kind: "rafsi.publish" };
const vote = { kind: "judgment.set" };

for (const [name, given, lines] of [
  ["a cut-off definition", {}, [EXCLUDED, DEFINITION]],
  ["a cut-off claim", { action: claim }, [EXCLUDED, CLAIM]],
  ["a conversion of it", { conversion: true }, [EXCLUDED, CONVERSION]],
  ["a missing body", { body: "missing" }, [EXCLUDED, MISSING]],
  ["a withheld body", { action: claim, body: "withheld" }, [EXCLUDED, MISSING]],
  [
    "a missing body of a conversion",
    { body: "missing", conversion: true },
    [EXCLUDED, MISSING],
  ],
  ["a body that was not read", { body: "unknown" }, [EXCLUDED]],
  ["a record that was not read", { action: null, body: "unknown" }, [EXCLUDED]],
  ["a cut-off vote", { action: vote, body: "none" }, [EXCLUDED]],
  [
    "a cut-off definition that also waits",
    { reasons: ["outside_retained_history", "own_history_pending"] },
    [EXCLUDED, DEFINITION],
  ],
  [
    "a definition that waits for the cutoff",
    { reasons: ["cutoff_pending"] },
    [PENDING],
  ],
  [
    "a view that waits for the cutoff",
    {
      action: { kind: "view.publish" },
      reasons: ["cutoff_pending", "own_history_pending"],
    },
    [PENDING],
  ],
  [
    "a notice that waits for its history",
    {
      action: notice([event("1")]),
      body: "none",
      reasons: ["own_history_pending"],
    },
    [PENDING],
  ],
  [
    "another record that waits for its history",
    { action: vote, body: "none", reasons: ["own_history_pending"] },
    [],
  ],
  [
    "a vote in a group with a missing record",
    { action: vote, body: "none", reasons: ["incomplete_group"] },
    [],
  ],
  [
    "a notice that skips one of two IDs",
    {
      action: notice([event("1"), event("2")]),
      body: "none",
      reasons: ["safe_entries_ignored"],
      ignoredSafe: [event("2")],
    },
    [IGNORED],
  ],
  [
    "a notice that skips every ID",
    {
      action: notice([event("2")]),
      body: "none",
      reasons: ["safe_entries_ignored"],
      ignoredSafe: [event("2")],
    },
    [IGNORED, NOTHING_KEPT],
  ],
  [
    "a notice that keeps nothing by choice",
    { action: notice([]), body: "none", reasons: [] },
    [],
  ],
  [
    "a transfer to its own key",
    {
      action: { kind: "identity.transfer", successor: issuer },
      body: "none",
      reasons: ["invalid_action"],
    },
    [SELF],
  ],
  [
    "a transfer to another key",
    {
      action: {
        kind: "identity.transfer",
        successor: "ed25519:" + "b".repeat(64),
      },
      body: "none",
      reasons: ["invalid_action"],
    },
    [],
  ],
  ["a record that counts", { reasons: [] }, []],
  ["a refused record", { reasons: ["invalid_body"], body: "invalid" }, []],
  [
    "an answer without a result",
    { reasons: ["index_lag", "evaluation_pending"] },
    [],
  ],
  ["an unselected import", { reasons: ["not_selected"] }, []],
] as [string, Partial<CutoffFacts>, string[]][])
  test(`the text of ${name}`, () =>
    assert.deepEqual(cutoffLines(facts(given)), lines));

const serve = (value: unknown) => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(value))) as typeof fetch;
};
const snapshot = "sha256:" + "c".repeat(64);

test("a word answer needs sorted lists of the records that a cutoff touches, without repeats", async () => {
  const word = "jvw1:" + "b".repeat(64);
  const answer = (name: string, list: unknown) => ({
    snapshot,
    view: event("d"),
    calculation: null,
    word: null,
    definitions: [],
    rafsi: [],
    assignments: [],
    scores: [],
    status_version: 3,
    statuses: [],
    layers: [],
    unavailable_scores: [],
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    [name]: list,
  });
  for (const name of ["outside_retained_history", "cutoff_pending"] as const) {
    for (const list of [
      // JSON leaves an undefined field out.
      undefined,
      null,
      [],
      ...[
        undefined,
        null,
        [event("2"), event("1")],
        [event("1"), event("1")],
        ["bangu"],
      ].flatMap((ids) => [
        { definitions: ids, rafsi: [] },
        { definitions: [], rafsi: ids },
      ]),
    ]) {
      serve(answer(name, list));
      await assert.rejects(
        getWord(word, { fresh: true }),
        `${name} ${JSON.stringify(list)}`,
      );
    }
    for (const ids of [[], [event("1"), event("2")]]) {
      const list = { definitions: ids, rafsi: ids };
      serve(answer(name, list));
      const read = await getWord(word, { fresh: true });
      assert.deepEqual(read[name], list);
    }
  }
});

test("a history page needs the reasons of each record", async () => {
  const item = {
    id: event("1"),
    action: vote,
    interpretation: "inert",
    body_status: "none",
    reasons: ["outside_retained_history"],
    seen: null,
  };
  const page = (items: unknown[]) => ({
    snapshot,
    identity: issuer,
    items,
    next: null,
  });
  serve(page([item]));
  assert.equal((await getActivity(issuer, null)).items.length, 1);
  for (const change of [
    { reasons: undefined },
    { body_status: undefined },
    { ignored_safe: ["bangu"] },
  ]) {
    serve(page([{ ...item, ...change }]));
    await assert.rejects(getActivity(issuer, null), JSON.stringify(change));
  }
});
