import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import {
  canonicalize,
  createEvent,
  createPersonalRanker,
  evaluateSession,
  identityFromSeed,
  initializeCore,
  utf8,
  wordId,
} from "../src/index.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});
const seed = (n: number) => new Uint8Array(32).fill(n);
const [reader, ann, bob, outside] = [21, 22, 23, 24].map(seed);
const everything = { kind: "*", word: "*", language: "*" };
const one = { numerator: 1, denominator: 1 };

async function fixture(calculation: string) {
  const body = JSON.parse(
    await readFile(
      new URL(
        "../../../crates/jvc-core/tests/fixtures/definition.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const word = wordId(body.word);
  const view = createEvent(
    reader,
    [],
    "1".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "Ranking inputs",
      description: [],
      roots: [{ identity: identityFromSeed(ann), q: one }],
      rafsi_threshold: one,
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation,
      work: 1000,
      import_sets: [],
      account_witnesses: [],
      account_authority: false,
      notes: [],
    },
  );
  const definition = createEvent(
    ann,
    [],
    "2".repeat(32),
    {
      kind: "definition.publish",
      word,
      language: body.language,
      parents: [],
      origin: "native",
    },
    body,
  );
  const judgment = createEvent(
    bob,
    [],
    "3".repeat(32),
    { kind: "judgment.set", target: definition.envelope.id, value: "curse" },
    null,
  );
  const rule = createEvent(
    ann,
    [definition.envelope.id],
    "4".repeat(32),
    {
      kind: "trust.set",
      subject: identityFromSeed(bob),
      scope: { ...everything, word },
      value: "heed",
    },
    null,
  );
  const session = evaluateSession({
    events: [view, definition, judgment, rule].map((event) =>
      JSON.stringify(event.envelope),
    ),
    bodies: Object.fromEntries(
      [view, definition].map((event) => [
        event.envelope.id,
        canonicalize(utf8(JSON.stringify(event.body))),
      ]),
    ),
    selected_view: view.envelope.id,
    import_selections: {},
  });
  assert.equal(session.state.available, true);
  return { session, word, view: view.envelope.id };
}

test("a personal ranker gives the ranking of the full session with the same overlay", async () => {
  const { session, word, view } = await fixture("simple-routes-shun-v1");
  const base = session.rankingBase();
  assert.equal(canonicalize(utf8(base)), base);
  const ranker = createPersonalRanker(JSON.parse(base));
  const inputs = session.rankingInputs(word);
  assert.equal(inputs.publications.length, 1);
  assert.equal(inputs.trust.length, 1);
  const overlay = {
    version: 2,
    base_view: view,
    root_changes: [{ identity: identityFromSeed(outside), q: one }],
    trust: [
      {
        issuer: identityFromSeed(outside),
        subject: identityFromSeed(bob),
        scope: everything,
        value: "heed",
        weight: null,
      },
    ],
    blocked: [],
    work: 500,
    public_shun_issuer: identityFromSeed(outside),
  };
  try {
    const results = [
      undefined,
      null,
      overlay,
      { ...overlay, base_view: "jve1:" + "0".repeat(64) },
    ].map((value) => {
      const full = session.withOverlay(value);
      try {
        for (const reviewers of [undefined, 1, 64])
          assert.deepEqual(
            ranker.rank(word, inputs, value, reviewers),
            full.rankWord(word, reviewers),
          );
        return ranker.rank(word, inputs, value, 64);
      } finally {
        full.free();
      }
    });
    assert.equal(results[0].scores.length, 1);
    assert.notDeepEqual(results[2].scores, results[0].scores);
    assert.deepEqual(results[3].scores, []);
  } finally {
    ranker.free();
    session.free();
  }
});

test("a personal ranker reports the errors of the core", async () => {
  const { session, word } = await fixture("simple-routes-shun-f64-v1");
  const ranker = createPersonalRanker(JSON.parse(session.rankingBase()));
  const inputs = session.rankingInputs(word);
  const failure = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      return JSON.parse(String(error));
    }
    assert.fail("The call must fail.");
  };
  try {
    assert.deepEqual(
      failure(() => ranker.rank(word, inputs)),
      failure(() => session.rankWord(word)),
    );
    const { trust, ...incomplete } = inputs;
    assert.equal(
      failure(() => ranker.rank(word, incomplete as typeof inputs)).code,
      "ranking_inputs",
    );
    assert.equal(
      failure(() => createPersonalRanker({} as never)).code,
      "ranking_inputs",
    );
  } finally {
    ranker.free();
    session.free();
  }
});
