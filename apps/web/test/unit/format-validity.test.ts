/** What the forms sign must follow the version 1 text, address, and order rules. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import {
  initializeCore,
  interpretDefinition,
  isHttpsAddress,
  omitDefinitionDefaults,
  rafsiPairId,
  wordId,
} from "../../../../packages/core/src/index.ts";
import {
  recordCases,
  vectors,
} from "../../../../packages/core/test/format-vectors.ts";
import {
  formationSourcesFromRows,
  sourceRowsFromFormation,
} from "../../src/model/builders.ts";
import { rafsiPair, validPackageRafsi } from "../../src/data/saved-package.ts";
import {
  refusedAddresses,
  signedAddress,
  signedAddresses,
  webAddresses,
} from "../../src/model/address.ts";
import {
  CC0_LICENSE,
  draftFromBody,
  draftToBody,
  newDraft,
  newPlace,
  normalizeDraft,
  replaceRetiredHintTag,
  revisionChanges,
  signedTags,
} from "../../src/model/draft.ts";
import {
  rafsiClaim,
  rafsiProblem,
  recordProblem,
} from "../../src/model/record-check.ts";
import { typedWord } from "../../src/model/typed-headword.ts";
import type { DefinitionBody } from "../../src/model/types.ts";
import { detectWord } from "../../src/model/word-form.ts";
import { fullBody, leaves } from "../full-body.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
});

const PARENT = `jve1:${"0".repeat(63)}1`;
const jbo = (spelling: string) => ({ language: "jbo", spelling }) as const;
const base = {
  spelling: "bangu",
  kind: "gismu" as const,
  language: "en",
  text: "a language",
  numberingApproved: true,
};
const build = (extra: Parameters<typeof newDraft>[0] = {}) => {
  const { body, problems, wordId } = draftToBody(
    newDraft({ ...base, ...extra }),
  );
  return {
    body,
    wordId,
    blocking: problems.filter((problem) => problem.blocking),
  };
};
const revise = (body: unknown) =>
  draftToBody(draftFromBody(body as DefinitionBody, PARENT, "native"));
const definition = (extra: object) => ({
  ...(recordCases.get("record/definition/base")!.body as object),
  ...extra,
});

test("a typed address becomes one signed address or none", () => {
  for (const [typed, signed] of [
    // The core accepts these, so the form keeps them exactly.
    ["https://example.org", "https://example.org"],
    ["https://Example.org:443/%7e", "https://Example.org:443/%7e"],
    ["https://[::1]:8443/a%20b?x#y", "https://[::1]:8443/a%20b?x#y"],
    ["https://e/a@b", "https://e/a@b"],
    // The parser and UTF-8 escapes convert these.
    ["HTTPS://example.org", "https://example.org/"],
    ["https:example.org", "https://example.org/"],
    ["https://e/a b", "https://e/a%20b"],
    ["  https://e/a\n", "https://e/a"],
    ["\u0000https:/\t/e/a\r\n\nb\u001f", "https://e/ab"],
    ["https://e/a\u0001b", "https://e/a%01b"],
    ["https://e/%gg", "https://e/%25gg"],
    ["https://e/a#b#c", "https://e/a#b%23c"],
    ["https://e/a?q=[1]#{x}", "https://e/a?q=%5B1%5D#%7Bx%7D"],
    ["https://e/\ue000", "https://e/%EE%80%80"],
    ["https://e/\u{10000}", "https://e/%F0%90%80%80"],
    ["https://e/a\u1add\u0307", "https://e/a%E1%AB%9D%CC%87"],
    ["https://\u00e9.example/", "https://xn--9ca.example/"],
    ["https://1.2.3", "https://1.2.0.3/"],
    // No conversion can make these valid.
    ["", null],
    ["example.org", null],
    ["http://example.org", null],
    ["javascript:alert(1)", null],
    ["https://", null],
    ["https://[", null],
    ["https://user:e@host", null],
    ["https:user@host/", null],
    ["https:\\\\user@host/", null],
    ["https://@host/", null],
    ["https://e:0", null],
    ["https://e:65536", null],
    ["https://e_x/", null],
    ["https://-e.example", null],
    ["https://example.org./", null],
    ["https://\u0001e/", null],
    ["https:\n//user\n@e/", null],
    // The parser drops spaces and ASCII controls at the edges; the form also
    // trims Unicode White_Space there. U+FEFF is not White_Space and stays.
    [
      "\u0001 https://e/a\n \n①?q=x y\u00a0",
      "https://e/a%20%E2%91%A0?q=x%20y",
    ],
    ["https://e/\ufeff", "https://e/%EF%BB%BF"],
    ["\u00a0https://e/", "https://e/"],
    ["https://e/\u00a0", "https://e/"],
    ["\u0085https://e/\u0085", "https://e/"],
    ["\u3000https://e/a\u2003", "https://e/a"],
    // A typed escape stays exactly; only a pasted character is trimmed.
    ["https://e/%C2%A0", "https://e/%C2%A0"],
    ["https://e/a,agent", "https://e/a,agent"],
    ["https://e/a,b", "https://e/a,b"],
    ["https://e/a,", "https://e/a,"],
    ["https://e/\ud800", null],
  ] as const) {
    const result = signedAddress(typed);
    assert.equal(result, signed, JSON.stringify(typed));
    if (result !== null) {
      assert.ok(isHttpsAddress(result));
      assert.equal(signedAddress(result), result);
    }
  }
});

test("every address vector keeps a valid address and signs no other form", () => {
  for (const vector of vectors.cases) {
    if (vector.kind !== "address") continue;
    const signed = signedAddress(vector.text);
    if (vector.expect.address) assert.equal(signed, vector.text);
    else assert.ok(signed !== vector.text, vector.name);
    assert.ok(signed === null || isHttpsAddress(signed), vector.name);
  }
});

test("a record check lists, converts, and refuses each web address", () => {
  const body = {
    text: [["x", { url: "HTTPS://e", label: "l" }]],
    sources: [{ label: "s", url: "https://u@e/" }, { label: "https:x" }],
    tags: ["number", "https://e/t"],
    license: { url: null },
  };
  assert.deepEqual(webAddresses(body), [
    "HTTPS://e",
    "https://u@e/",
    "https://e/t",
  ]);
  assert.deepEqual(refusedAddresses(body), ["https://u@e/"]);
  assert.deepEqual(signedAddresses(body), {
    ...body,
    text: [["x", { url: "https://e/", label: "l" }]],
  });
});

test("a definition signs the converted addresses that it shows", () => {
  const link = (url: string) => [["see ", { url, label: "page" }]];
  const made = build({
    text: link("https:example.org") as never,
    notes: link("https://e/a b") as never,
    sources: [{ label: "s", url: "HTTPS://e/%", event: null, locator: null }],
  });
  assert.deepEqual(made.blocking, []);
  assert.deepEqual(webAddresses(made.body).sort(), [
    "https://creativecommons.org/publicdomain/zero/1.0/",
    "https://e/%25",
    "https://e/a%20b",
    "https://example.org/",
  ]);
  for (const [extra, field] of [
    [
      { text: link("https://user:e@host") as never },
      /The definition links "https:\/\/user:e@host"/i,
    ],
    [{ notes: link("https://e:0") as never }, /notes? links? "https:\/\/e:0"/i],
    [
      {
        sources: [
          { label: "s", url: "http://e", event: null, locator: null },
        ] as never,
      },
      /Source link "http:\/\/e" is not a valid address/,
    ],
  ] as const) {
    const messages = build(extra).blocking.map(({ message }) => message);
    assert.match(messages.join("\n"), field);
    assert.match(messages.join("\n"), /cannot hold a user name or password/);
  }
});

test("a revision keeps the exact spelling that the format permits", () => {
  for (const spelling of ["\ufeffbangu", "bangu\ufeff", "\u180ebangu"]) {
    const result = revise(definition({ word: jbo(spelling) }));
    assert.equal(result.body!.word.spelling, spelling);
    assert.equal(result.wordId, wordId(jbo(spelling)));
  }
});

/** The parent of issue 243: every ambiguous row the editor used to drop. */
const ISSUE_243 = {
  word: jbo("broda"),
  language: "en",
  text: [["language"]],
  frame: {
    role: "predicate",
    arity: { mode: "fixed", count: 1 },
    places: [
      {
        index: 1,
        glosses: [{ language: "en", text: "", sense: "empty gloss" }],
        description: [["a place"]],
        type_hints: [],
        defaults: [],
        constraints: [],
        derivation: [],
      },
    ],
    tail: null,
    constraints: [],
  },
  operands: [
    {
      id: "a",
      category: "",
      description: [["an operand"]],
      cardinality: { minimum: 1, maximum: 1 },
    },
  ],
  glosses: [{ language: "en", text: "", sense: "empty definition gloss" }],
  notes: [],
  etymology: { text: [], formation: null, compound: null },
  examples: [
    {
      language: "jbo",
      text: "",
      translation: [],
      notes: [["a note without an example"]],
    },
  ],
  classification: { kind: "gismu", selmaho: ["  X ", ""] },
  labels: [" "],
  sources: [
    {
      label: "",
      url: "https://example.org/book",
      event: null,
      locator: "p. 2",
    },
  ],
  license: {
    expression: "CC0-1.0",
    url: "https://creativecommons.org/publicdomain/zero/1.0/",
    attribution: "",
  },
  legacy: null,
};

test("a revision keeps every ambiguous parent row through reload and signing", () => {
  // The parent is a valid signed body, so the editor must keep its meaning.
  assert.equal(
    recordProblem(
      {
        kind: "definition.publish",
        word: wordId(jbo("broda")),
        language: "en",
        parents: [],
        origin: "native",
      },
      ISSUE_243,
      "text",
    ),
    null,
  );
  const draft = draftFromBody(ISSUE_243 as DefinitionBody, PARENT, "native");
  // Reload: the draft saves and reopens with its private flags intact.
  const reloaded = JSON.parse(JSON.stringify(draft));
  reloaded.text = [["a language"]];
  const { body, problems } = draftToBody(reloaded);
  assert.deepEqual(problems.filter((p) => p.blocking), []);
  assert.deepEqual(body!.examples, ISSUE_243.examples);
  assert.deepEqual(body!.sources, ISSUE_243.sources);
  assert.deepEqual(body!.glosses, ISSUE_243.glosses);
  assert.deepEqual(body!.frame!.places[0].glosses, ISSUE_243.frame.places[0].glosses);
  assert.deepEqual(body!.labels, [" "]);
  assert.deepEqual(body!.classification.selmaho, ["  X ", ""]);
  assert.equal(body!.operands[0].category, "");
  assert.deepEqual(body!.text, [["a language"]]);
});

test("an edited incomplete row blocks until complete or removed", () => {
  const draft = draftFromBody(ISSUE_243 as DefinitionBody, PARENT, "native");
  // A direct edit of the inherited example clears its exception.
  draft.examples[0].notes = [["edited note"]];
  delete draft.examples[0].fromParent;
  const messages = draftToBody(draft)
    .problems.filter((p) => p.blocking)
    .map((p) => p.message);
  assert.ok(messages.some((m) => /Complete example 1 or remove it\./.test(m)));
  // Completing the main field clears the block.
  draft.examples[0].text = "lo broda";
  assert.deepEqual(
    draftToBody(draft).problems.filter((p) => p.blocking),
    [],
  );
  // An older draft with content but no main value and no flag also blocks.
  const older = newDraft({
    ...base,
    examples: [{ language: "jbo", text: "", translation: [], notes: [["n"]] }],
    sources: [{ label: "", url: "https://e/book", event: null, locator: null }],
    operands: [
      { id: "", category: "", description: [["d"]], minimum: 1, maximum: 1 },
    ],
  });
  const olderMessages = draftToBody(older)
    .problems.filter((p) => p.blocking)
    .map((p) => p.message);
  assert.ok(olderMessages.some((m) => /Complete example 1 or remove it\./.test(m)));
  assert.ok(olderMessages.some((m) => /Complete source 1 or remove it\./.test(m)));
  assert.ok(olderMessages.some((m) => /Complete operand 1 or remove it\./.test(m)));
  // A new blank row the author never used stays ignored.
  const blank = newDraft({
    ...base,
    examples: [{ language: "jbo", text: "", translation: [], notes: [] }],
    sources: [{ label: "", url: null, event: null, locator: null }],
  });
  const blankResult = draftToBody(blank);
  assert.deepEqual(blankResult.problems.filter((p) => p.blocking), []);
  assert.deepEqual(blankResult.body!.examples, []);
  assert.deepEqual(blankResult.body!.sources, []);
});

test("a revision signs every untouched field of the format as the parent has it", () => {
  // The core adds a default for each absent field, so an ordinary body without
  // an empty value fills all of them. A variable frame has the most fields.
  for (const [path, value] of leaves(
    interpretDefinition(fullBody(false)),
    ["legacy"],
  ))
    assert.ok(
      typeof value === "number" || (typeof value === "string" && value.trim()),
      path,
    );
  for (const odd of [false, true])
    for (const mode of ["variadic", "fixed", "context"] as const) {
      const parent = fullBody(odd, mode);
      const name = `${odd ? "odd" : "ordinary"} ${mode}`;
      const action = {
        kind: "definition.publish",
        word: wordId(jbo("jbovla")),
        language: "en",
        parents: [],
        origin: "native",
      };
      assert.equal(recordProblem(action, parent, "text"), null, name);
      const draft = draftFromBody(parent as DefinitionBody, PARENT, "native");
      const reopened = normalizeDraft(structuredClone(draft));
      const { body, problems } = draftToBody(reopened);
      assert.deepEqual(problems.filter((p) => p.blocking), [], name);
      // The parent link is in the action. The body changes only its license.
      assert.deepEqual(reopened.parents, [PARENT]);
      assert.deepEqual(
        interpretDefinition(body),
        { ...parent, license: { ...CC0_LICENSE } },
        name,
      );
    }
});

test("an absent sense or position stays absent beside an empty one", () => {
  const parent = definition({
    glosses: [
      { language: "en", text: "a", sense: null },
      { language: "en", text: "b", sense: "" },
    ],
    sources: [
      { label: "a", url: null, event: null, locator: null },
      { label: "b", url: null, event: null, locator: "" },
    ],
  });
  const { body } = draftToBody(
    normalizeDraft(
      structuredClone(
        draftFromBody(parent as DefinitionBody, PARENT, "native"),
      ),
    ),
  );
  assert.deepEqual(body!.glosses.map((g) => g.sense), [null, ""]);
  assert.deepEqual(body!.sources.map((s) => s.locator), [null, ""]);
});

test("the root generator keeps a blank pronunciation of the parent", () => {
  const parent = fullBody(true);
  const { sources } = parent.etymology.formation;
  const rows = sourceRowsFromFormation(sources as never);
  rows[0].word = "edited";
  assert.deepEqual(
    formationSourcesFromRows(rows).map((source) => source.word_ipa),
    [" ", " ", " "],
  );
});

test("the list of changes names every part of the license that differs", () => {
  const changes = (license: object) =>
    revisionChanges(definition({ license }) as DefinitionBody, "native");
  assert.deepEqual(changes({ ...CC0_LICENSE }), []);
  assert.deepEqual(changes({ ...CC0_LICENSE, url: null }), [
    `the license address, from none to ${CC0_LICENSE.url}`,
  ]);
  assert.deepEqual(changes({ ...CC0_LICENSE, url: "https://e/other" }), [
    `the license address, from https://e/other to ${CC0_LICENSE.url}`,
  ]);
  for (const license of [
    { ...CC0_LICENSE, attribution: " " },
    { ...CC0_LICENSE, expression: "MIT" },
  ])
    assert.equal(changes(license).length, 1);
});

test("the address list holds the identifier addresses of the evidence", () => {
  const { etymology } = fullBody(false);
  const listed = webAddresses(etymology);
  for (const id of [
    etymology.formation.algorithm.id,
    etymology.compound.morphology.id,
    etymology.compound.scoring.id,
  ])
    assert.ok(listed.includes(id), id);
});

test("a new spelling is composed by the core, and a refused one names its character", () => {
  assert.equal(typedWord("\u3000a\u0301lis\u0085"), "\u00e1lis");
  assert.equal(build({ spelling: " bangu " }).body!.word.spelling, "bangu");
  for (const [spelling, reason] of [
    ["a\u1add\u0307", /U\+1ADD is not an assigned character/],
    ["u\u0378 ", /U\+0378 is not an assigned character/],
    ["a\uffff", /U\+FFFF is not an assigned character/],
    ["a\ud800", /invalid Unicode character/],
  ] as const) {
    // The host must not compose the text first, because that gives another word.
    assert.equal(typedWord(spelling), spelling);
    assert.equal(detectWord(spelling).kind, "unknown");
    const { blocking, wordId } = build({ spelling });
    assert.equal(wordId, null);
    assert.match(
      blocking
        .filter(({ field }) => field === "spelling")
        .map(({ message }) => message)
        .join("\n"),
      reason,
    );
  }
});

test("custom tags sort by the UTF-8 bytes of their signed form", () => {
  const typed = ["https://e/\u{10000}", " https://e/\ue000", "number"];
  const signed = ["https://e/%EE%80%80", "https://e/%F0%90%80%80", "number"];
  assert.deepEqual(signedTags(typed), signed);
  assert.deepEqual(signedTags([...typed, ...signed, "", " "]), signed);
  const hint = (tags: string[]) => ({
    alternatives: [{ tags, abstractor: null, relation_arity: null }],
    note: [],
  });
  const place = {
    ...newPlace(1),
    kind: "custom" as const,
    hint: hint(typed) as never,
  };
  const ordinary = build({ frameMode: "fixed", places: [place] });
  assert.deepEqual(ordinary.blocking, []);
  assert.deepEqual(
    (ordinary.body as any).frame.places[0].type_hints[0].alternatives[0].tags,
    signed,
  );
  const tail = build({
    frameMode: "variadic",
    places: [newPlace(1)],
    tail: { description: "", kind: "custom", hint: hint(typed) as never },
  });
  assert.deepEqual(tail.blocking, []);
  assert.deepEqual(
    (tail.body as any).frame.tail.type_hints[0].alternatives[0].tags,
    signed,
  );
  const replaced = replaceRetiredHintTag(
    hint(["\ue000", "entity", "\u{10000}"]) as never,
    "entity",
  );
  assert.deepEqual(replaced.alternatives[0].tags, [
    "referent",
    "\ue000",
    "\u{10000}",
  ]);
  const refused = build({
    frameMode: "fixed",
    places: [{ ...place, hint: hint(["https://u:p@e/"]) as never }],
  });
  assert.match(
    refused.blocking.map(({ message }) => message).join("\n"),
    /uses the tag "https:\/\/u:p@e\/"/,
  );
});

test("a language tag passes the form only if the core accepts it", () => {
  for (const vector of vectors.cases) {
    if (vector.kind !== "language" || vector.text !== vector.text.trim())
      continue;
    const refused = build({ language: vector.text }).blocking.some(
      ({ field }) => field === "language",
    );
    assert.equal(refused, !vector.expect.valid, vector.name);
  }
});

test("each rafsi form refuses exactly what the core refuses", () => {
  const word = wordId(jbo("bangu"));
  for (const vector of vectors.cases) {
    if (vector.kind !== "rafsi") continue;
    const { rafsi, expect } = vector;
    assert.equal(rafsiProblem(word, rafsi) === null, expect.claim, vector.name);
    assert.equal(rafsiPair(word, rafsi) !== null, expect.pair, vector.name);
    if (expect.claim) {
      assert.equal(rafsiPair(word, rafsi), rafsiPairId(word, rafsi));
      assert.equal(validPackageRafsi(rafsi), true, vector.name);
      const { action, body } = rafsiClaim(word, "b\u00e1ngu", rafsi, []);
      assert.equal(body.word.spelling, "bangu");
      assert.equal(recordProblem(action, body, "text"), null);
    }
  }
  const blocking = (rafsi: string, rationale: unknown = []) =>
    build({ rafsiClaims: [{ rafsi, rationale }] as never })
      .blocking.filter(({ field }) => field === "rafsi")
      .map(({ message }) => message)
      .join("\n");
  assert.equal(blocking("ban"), "");
  assert.equal(blocking(" ban "), "");
  assert.equal(blocking("a".repeat(64)), "");
  assert.match(blocking("a".repeat(65)), /Rafsi claim 1 exceeds 64 bytes/);
  assert.match(blocking("b\u0001a"), /Rafsi claim 1 has an invalid spelling/);
  assert.match(blocking("a\u0378"), /U\+0378 is not an assigned character/);
  assert.match(blocking("b\u00e1n"), /without acute accents/);
  assert.match(blocking(""), /needs a spelling/);
  assert.match(
    blocking("ban", [["x", { url: "https://u@e/", label: "l" }]]),
    /links "https:\/\/u@e\/"/,
  );
});

test("the rafsi of a compound part keeps its own rule", () => {
  const source = recordCases.get(
    "record/definition/compound-source-rafsi-is-free",
  )!;
  const { body, problems } = revise(source.body);
  assert.deepEqual(
    problems.filter(({ blocking }) => blocking).map(({ message }) => message),
    [],
  );
  assert.deepEqual(
    (omitDefinitionDefaults(body) as any).etymology.compound,
    (source.body as any).etymology.compound,
  );
});

test("the check before signing agrees with admission on each vector", () => {
  let refused = 0;
  for (const vector of recordCases.values()) {
    if (vector.expect.error || !vector.body || vector.body_text) continue;
    const { action } = JSON.parse(
      Buffer.from(vector.derived.header_hex, "hex").toString("utf8"),
    );
    const body = JSON.parse(
      Buffer.from(vector.derived.body_hex!, "hex").toString("utf8"),
    );
    const valid =
      vector.expect.action === "valid" && vector.expect.body === "valid";
    const problem = recordProblem(action, body, "text");
    assert.equal(problem === null, valid, `${vector.name}: ${problem}`);
    if (!valid) refused++;
  }
  assert.ok(refused > 20);
});

test("the form signs the same bytes when the host cannot normalize", () => {
  const input = {
    spelling: " a\u0301lis ",
    kind: "cmevla" as const,
    rafsiClaims: [{ rafsi: "lis", rationale: [] }] as never,
  };
  const expected = build(input);
  assert.deepEqual(expected.blocking, []);
  const { normalize } = String.prototype;
  String.prototype.normalize = () => {
    throw new Error("The host normalized a string.");
  };
  try {
    assert.deepEqual(build(input), expected);
  } finally {
    String.prototype.normalize = normalize;
  }
  assert.equal(expected.body!.word.spelling, "\u00e1lis");
  assert.equal(expected.wordId, wordId(jbo("alis")));
});
