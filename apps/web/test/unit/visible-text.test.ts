import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { initializeCore } from "../../../../packages/core/src/index.ts";
import {
  draftFromBody,
  draftToBody,
  newDraft,
  newPlace,
} from "../../src/model/draft.ts";
import { hasVisibleText, richHasVisibleText } from "../../src/model/rich-values.ts";
import type { DefinitionBody, RichText } from "../../src/model/types.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  ),
);

const INVISIBLE_STRINGS = [
  "",
  "   \t\n\r",
  "\u00a0\u3000",
  "\u200b",
  "\u2800",
  "\u3164",
  "\u0007",
  "\u200e\u200f\u2066\u2069\ufeff\u00ad",
  " \u200b\u2800\u3164\u00ad\u200e ",
];

test("hasVisibleText and richHasVisibleText reject strings, code, and word labels with no visible code points", () => {
  for (const blank of INVISIBLE_STRINGS) {
    assert.equal(hasVisibleText(blank), false, `plain ${JSON.stringify(blank)}`);
    assert.equal(
      richHasVisibleText([[blank]]),
      false,
      `string ${JSON.stringify(blank)}`,
    );
    assert.equal(
      richHasVisibleText([[{ code: blank }]]),
      false,
      `code ${JSON.stringify(blank)}`,
    );
    assert.equal(
      richHasVisibleText([
        [{ word: { language: "jbo", spelling: "cukta" }, label: blank }],
      ]),
      false,
      `word label ${JSON.stringify(blank)}`,
    );
    assert.equal(
      richHasVisibleText([[{ url: "", label: blank }]]),
      false,
      `invalid url ${JSON.stringify(blank)}`,
    );
  }
  assert.equal(hasVisibleText("\u20dd"), true);
  assert.equal(hasVisibleText("\u0915\u200d\u0937"), true);
});

test("richHasVisibleText accepts combining marks, joining marks, tokens, word spellings, and HTTPS links", () => {
  const visible: RichText[] = [
    [["\u20dd"]],
    [["\u0301"]],
    [["\u0915\u200d\u0937"]],
    [["a\u200db"]],
    [[1]],
    [[{ operand: "a" }]],
    [[{ code: "cukta" }]],
    [[{ word: { language: "jbo", spelling: "cukta" }, label: "cukta" }]],
    [[{ word: { language: "jbo", spelling: "cukta" } } as unknown as RichText[number][number]]],
    [[{ url: "https://example.org/", label: "\u200b" }]],
  ];
  for (const value of visible)
    assert.equal(richHasVisibleText(value), true, JSON.stringify(value));
});

test("draftToBody refuses invisible text in required wizard fields without stripping input", () => {
  const base = () =>
    newDraft({
      spelling: "brodax",
      kind: "other",
      language: "en",
      text: [["A visible meaning."]],
    });

  for (const blank of ["\u200b", "\u2800", "\u3164", " \u200b\u2800\u3164"]) {
    const emptyDef = base();
    emptyDef.text = [[blank]];
    const defResult = draftToBody(emptyDef);
    assert.equal(
      defResult.problems.some(
        (p) => p.blocking && p.message === "Write the definition.",
      ),
      true,
      `definition ${JSON.stringify(blank)}`,
    );
    assert.deepEqual(emptyDef.text, [[blank]]);

    const codeDef = base();
    codeDef.text = [[{ code: blank }]];
    assert.equal(
      draftToBody(codeDef).problems.some(
        (p) => p.blocking && p.message === "Write the definition.",
      ),
      true,
      `code definition ${JSON.stringify(blank)}`,
    );

    const badSpelling = base();
    badSpelling.spelling = blank;
    assert.equal(
      draftToBody(badSpelling).problems.some(
        (p) => p.blocking && p.message === "Enter the Lojban word.",
      ),
      true,
      `spelling ${JSON.stringify(blank)}`,
    );

    const badGloss = base();
    badGloss.glosses = [{ language: "en", text: blank, sense: null }];
    assert.equal(
      draftToBody(badGloss).problems.some(
        (p) => p.blocking && p.message === "Complete the gloss or remove it.",
      ),
      true,
      `gloss ${JSON.stringify(blank)}`,
    );

    const badPlaceGloss = base();
    badPlaceGloss.frameMode = "fixed";
    const place = newPlace(1);
    place.glosses = [{ language: "en", text: blank, sense: null }];
    badPlaceGloss.places = [place];
    assert.equal(
      draftToBody(badPlaceGloss).problems.some(
        (p) =>
          p.blocking &&
          p.message === "Complete the gloss of place 1 or remove it.",
      ),
      true,
      `place gloss ${JSON.stringify(blank)}`,
    );

    const badDefault = base();
    badDefault.frameMode = "fixed";
    const defPlace = newPlace(1);
    defPlace.defaults = [
      {
        kind: "conventional",
        format: "lojban",
        language: "en",
        text: blank,
        condition: [],
        explanation: [],
      },
    ];
    badDefault.places = [defPlace];
    assert.equal(
      draftToBody(badDefault).problems.some(
        (p) =>
          p.blocking &&
          p.message === "Complete default 1 of place 1 or remove it.",
      ),
      true,
      `default ${JSON.stringify(blank)}`,
    );

    const badDerivation = base();
    badDerivation.frameMode = "fixed";
    const derivPlace = newPlace(1);
    derivPlace.derivations = [
      { word: blank, definition: null, place: 1, explanation: [] },
    ];
    badDerivation.places = [derivPlace];
    assert.equal(
      draftToBody(badDerivation).problems.some(
        (p) =>
          p.blocking &&
          p.message === "Place 1's derivation 1 needs a source word.",
      ),
      true,
      `derivation ${JSON.stringify(blank)}`,
    );

    const badExample = base();
    badExample.examples = [
      { language: "jbo", text: blank, translation: [], notes: [] },
    ];
    assert.equal(
      draftToBody(badExample).problems.some(
        (p) => p.blocking && p.message === "Complete example 1 or remove it.",
      ),
      true,
      `example ${JSON.stringify(blank)}`,
    );

    const badSource = base();
    badSource.sources = [
      { label: blank, url: null, event: null, locator: null },
    ];
    assert.equal(
      draftToBody(badSource).problems.some(
        (p) => p.blocking && p.message === "Complete source 1 or remove it.",
      ),
      true,
      `source ${JSON.stringify(blank)}`,
    );
  }
});

test("draftToBody accepts combining and joining marks and preserves old parent rows", () => {
  const joining = newDraft({
    spelling: "brodax",
    kind: "other",
    language: "en",
    text: [["\u0915\u200d\u0937 \u20dd"]],
  });
  const joiningResult = draftToBody(joining);
  assert.equal(
    joiningResult.problems.some((p) => p.blocking),
    false,
    JSON.stringify(joiningResult.problems),
  );
  assert.deepEqual(joiningResult.body?.text, [["\u0915\u200d\u0937 \u20dd"]]);

  const parentBody: DefinitionBody = {
    word: { language: "jbo", spelling: "brodax" },
    language: "en",
    text: [["Existing definition."]],
    frame: {
      role: "predicate",
      arity: { mode: "fixed", count: 1 },
      places: [
        {
          index: 1,
          glosses: [{ language: "en", text: "\u3164", sense: null }],
          description: [],
          type_hints: [],
          defaults: [
            {
              kind: "conventional",
              value: { format: "lojban", text: "\u3164" },
              condition: [],
              explanation: [],
            },
          ],
          constraints: [],
          derivation: [],
        },
      ],
      tail: null,
      constraints: [],
    },
    operands: [],
    glosses: [{ language: "en", text: "\u3164", sense: null }],
    notes: [["\u200b"]],
    etymology: { text: [], formation: null, compound: null },
    examples: [
      { language: "jbo", text: "\u3164", translation: [], notes: [] },
    ],
    classification: { kind: "other", selmaho: [] },
    labels: [],
    sources: [{ label: "\u3164", url: null, event: null, locator: null }],
    license: {
      expression: "CC0-1.0",
      url: "https://creativecommons.org/publicdomain/zero/1.0/",
      attribution: "",
    },
    legacy: null,
  };
  const revised = draftFromBody(parentBody, `jve1:${"1".repeat(64)}`, "native");
  const revisedResult = draftToBody(revised);
  assert.equal(
    revisedResult.problems.some((p) => p.blocking),
    false,
    JSON.stringify(revisedResult.problems),
  );
  assert.deepEqual(revisedResult.body?.notes, [["\u200b"]]);
});
