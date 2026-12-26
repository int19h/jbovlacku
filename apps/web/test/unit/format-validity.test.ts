/** What the forms sign must follow the version 1 text, address, and order rules. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import {
  initializeCore,
  isHttpsAddress,
  omitDefinitionDefaults,
  rafsiPairId,
  wordId,
} from "../../../../packages/core/src/index.ts";
import {
  recordCases,
  vectors,
} from "../../../../packages/core/test/format-vectors.ts";
import { rafsiPair, validPackageRafsi } from "../../src/data/saved-package.ts";
import {
  refusedAddresses,
  signedAddress,
  signedAddresses,
  webAddresses,
} from "../../src/model/address.ts";
import {
  draftFromBody,
  draftToBody,
  newDraft,
  newPlace,
  replaceRetiredHintTag,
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
    // The parser drops only spaces and ASCII controls at the edges.
    [
      "\u0001 https://e/a\n \n①?q=x y\u00a0",
      "https://e/a%20%E2%91%A0?q=x%20y%C2%A0",
    ],
    ["https://e/\ufeff", "https://e/%EF%BB%BF"],
    ["\u00a0https://e/", null],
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
  const blocking = (rafsi: string, rationale: unknown = "") =>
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
    rafsiClaims: [{ rafsi: "lis", rationale: "" }] as never,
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
