import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import {
  canonicalize,
  contentHash,
  createEvent,
  createPersonalRanker,
  evaluateSession,
  identityFromSeed,
  initializeCore,
  signHeader,
  utf8,
  virtualDefinitionId,
  wordId,
  type ConversionGroup,
  type VirtualDescriptor,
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
    const baseV1 = { ...JSON.parse(session.rankingBase()), version: 1 };
    const badBaseRanker = createPersonalRanker(baseV1);
    try {
      assert.equal(
        failure(() => badBaseRanker.rank(word, inputs)).code,
        "ranking_inputs",
      );
    } finally {
      badBaseRanker.free();
    }
    assert.equal(
      failure(() => ranker.rank(word, { ...inputs, version: 1 } as never)).code,
      "ranking_inputs",
    );
  } finally {
    ranker.free();
    session.free();
  }
});

test("personal ranker and session rank virtual conversion groups identically", async () => {
  const body = JSON.parse(
    await readFile(
      new URL(
        "../../../crates/jvc-core/tests/fixtures/definition.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const baseWord = wordId(body.word);
  const canonicalWord = wordId({ language: "jbo", spelling: "te banli" });
  const aliasWord = wordId({ language: "jbo", spelling: "terbanli" });
  const view = createEvent(
    reader,
    [],
    "1".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "Virtual ranking inputs",
      description: [],
      roots: [{ identity: identityFromSeed(ann), q: one }],
      rafsi_threshold: one,
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation: "simple-routes-shun-v1",
      work: 1000,
      import_sets: [],
      account_witnesses: [],
      account_authority: false,
      notes: [],
    },
  );
  const baseDef = createEvent(
    ann,
    [],
    "2".repeat(32),
    {
      kind: "definition.publish",
      word: baseWord,
      language: body.language,
      parents: [],
      origin: "native",
    },
    body,
  );
  const descriptor: VirtualDescriptor = {
    base: baseDef.envelope.id,
    conversion: "te",
    rule: "place-conversion-v1",
  };
  const vTarget = virtualDefinitionId(descriptor);
  const vJudgment = createEvent(
    bob,
    [],
    "3".repeat(32),
    {
      kind: "judgment.set",
      target: vTarget,
      value: "bless",
      virtual: descriptor,
    },
    null,
  );
  const contextRule = createEvent(
    ann,
    [baseDef.envelope.id],
    "4".repeat(32),
    {
      kind: "trust.set",
      subject: identityFromSeed(bob),
      scope: { kind: "definition", word: canonicalWord, language: "en" },
      value: "heed",
    },
    null,
  );
  const session = evaluateSession({
    events: [view, baseDef, vJudgment, contextRule].map((event) =>
      JSON.stringify(event.envelope),
    ),
    bodies: Object.fromEntries(
      [view, baseDef].map((event) => [
        event.envelope.id,
        canonicalize(utf8(JSON.stringify(event.body))),
      ]),
    ),
    selected_view: view.envelope.id,
    import_selections: {},
  });
  const ranker = createPersonalRanker(JSON.parse(session.rankingBase()));
  const groups: ConversionGroup[] = [
    {
      base_word: baseWord,
      conversion: "te",
      context_word: canonicalWord,
    },
  ];
  try {
    const plainInputs = session.rankingInputs(aliasWord);
    assert.equal("groups" in plainInputs, false);
    const inputs = session.rankingInputs(aliasWord, groups);
    assert.equal(inputs.version, 2);
    assert.equal(inputs.groups?.length, 1);
    assert.equal("context_publications" in inputs.groups![0], false);
    assert.equal("imported" in inputs.groups![0].publications[0], false);
    assert.equal("missing_body" in inputs.groups![0].publications[0], false);
    assert.deepEqual(inputs.groups?.[0].publications[0].conversions, [
      "se",
      "te",
    ]);
    const expected = session.rankWord(aliasWord, 16, groups);
    const actual = ranker.rank(aliasWord, inputs, undefined, 16);
    const explicitDefaults = ranker.rank(
      aliasWord,
      {
        ...inputs,
        groups: inputs.groups!.map((g) => ({
          ...g,
          context_publications: g.context_publications ?? [],
          publications: g.publications.map((p) => ({
            ...p,
            imported: p.imported ?? false,
            conversions: p.conversions ?? [],
            frame_reviewed: p.frame_reviewed ?? false,
            missing_body: p.missing_body ?? false,
          })),
        })),
      },
      undefined,
      16,
    );
    assert.deepEqual(actual, expected);
    assert.deepEqual(explicitDefaults, expected);
    assert.deepEqual(actual.layers, [[vTarget]]);
  } finally {
    ranker.free();
    session.free();
  }
});

test("a valid action with an invalid explanation takes effect in both rankings", async () => {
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
      name: "Invalid explanations",
      description: [],
      roots: [{ identity: identityFromSeed(ann), q: one }],
      rafsi_threshold: one,
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation: "simple-routes-shun-v1",
      work: 1000,
      import_sets: [],
      account_witnesses: [],
      account_authority: false,
      notes: [],
    },
  );
  const definition = createEvent(
    outside,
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
  const target = definition.envelope.id;
  const judge = (value: string) => ({ kind: "judgment.set", target, value });
  const trust = (value: string) => ({
    kind: "trust.set",
    subject: identityFromSeed(bob),
    scope: everything,
    value,
  });
  const bobBless = createEvent(bob, [], "3".repeat(32), judge("bless"), null);
  const explanation = canonicalize(
    utf8(JSON.stringify({ not: "an explanation" })),
  );
  const cases = [
    { name: "clear", first: judge("bless"), second: judge("clear"), net: "0" },
    { name: "curse", first: judge("bless"), second: judge("curse"), net: "-1" },
    { name: "shun", first: trust("heed"), second: trust("shun"), net: "0" },
  ];
  for (const { name, first, second, net } of cases) {
    // Bob's judgment has weight only through Ann's trust.
    const others = name === "shun" ? [bobBless] : [];
    const before = createEvent(ann, [], "4".repeat(32), first, null);
    const after = signHeader(ann, {
      version: 1,
      issuer: identityFromSeed(ann),
      previous: [before.envelope.id],
      nonce: "5".repeat(32),
      action: second,
      content: {
        hash: contentHash(utf8(explanation)),
        bytes: utf8(explanation).length,
      },
    });
    const scores = (envelopes: { id: string }[]) => {
      const session = evaluateSession({
        events: [view, definition, ...others]
          .map((event) => event.envelope)
          .concat(envelopes)
          .map((envelope) => JSON.stringify(envelope)),
        bodies: {
          [view.envelope.id]: canonicalize(utf8(JSON.stringify(view.body))),
          [target]: canonicalize(utf8(JSON.stringify(definition.body))),
          ...(envelopes.includes(after) ? { [after.id]: explanation } : {}),
        },
        selected_view: view.envelope.id,
        import_selections: {},
      });
      const ranker = createPersonalRanker(JSON.parse(session.rankingBase()));
      try {
        const site = session.rankWord(word);
        const personal = ranker.rank(word, session.rankingInputs(word));
        assert.deepEqual(personal, site, name);
        assert.deepEqual(site.unavailable_scores, [], name);
        const receipt = session.state.receipts[after.id];
        return { net: site.scores[0].net, receipt };
      } finally {
        ranker.free();
        session.free();
      }
    };
    const exact = (numerator: string) => [
      { numerator, denominator: "1" },
      { numerator, denominator: "1" },
    ];
    const old = scores([before.envelope]);
    assert.notDeepEqual(old.net, exact("0"), name);
    const { net: result, receipt } = scores([before.envelope, after]);
    assert.deepEqual(result, exact(net), name);
    assert.equal(receipt.interpretation, "effective", name);
    assert.match(receipt.body, /^invalid:/, name);
  }
});
