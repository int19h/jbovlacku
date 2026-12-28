import { before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { initializeCore } from "../../../../packages/core/src/browser.ts";
import { draftToBody, newDraft, newPlace } from "../../src/model/draft.ts";
import type { Draft } from "../../src/model/draft.ts";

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

const problems = (change: (draft: Draft) => void) => {
  const draft = newDraft({
    spelling: "bajra",
    kind: "gismu",
    text: "runs",
    frameMode: "fixed",
    places: [newPlace(1)],
  });
  change(draft);
  return draftToBody(draft)
    .problems.filter((problem) => problem.blocking)
    .map(({ message, row }) => [message, row]);
};
const example = { language: "jbo", text: "", translation: [], notes: [] };
const operand = {
  id: "",
  category: "",
  description: [],
  minimum: 1,
  maximum: 1,
};
const fallback = {
  kind: "conventional" as const,
  format: "lojban" as const,
  language: "en",
  text: "",
  condition: [],
  explanation: [],
};
const derivation = {
  word: "",
  definition: null,
  place: null,
  explanation: [],
};

test("a new row that the author never used stays ignored", () => {
  assert.deepEqual(
    problems((draft) => {
      draft.examples.push({ ...example });
      draft.operands.push({ ...operand });
      draft.sources.push({ label: "", url: null, event: null, locator: null });
      draft.places[0].defaults.push({ ...fallback });
      draft.places[0].derivations.push({ ...derivation });
      // A later language of the definition is no work in the blank row.
      draft.language = "fr";
    }),
    [],
  );
});

for (const [name, change, message, row] of [
  [
    "language of an example",
    (draft) =>
      draft.examples.push({ ...example }, { ...example, language: "en" }),
    "Complete example 2 or remove it.",
    "Example 2",
  ],
  [
    "number of an operand",
    (draft) => draft.operands.push({ ...operand }, { ...operand, minimum: 2 }),
    "Complete operand 2 or remove it.",
    "Operand 2 ID",
  ],
  [
    "open maximum of an operand",
    (draft) => draft.operands.push({ ...operand, maximum: null }),
    "Complete operand 1 or remove it.",
    "Operand 1 ID",
  ],
  [
    "kind of a default",
    (draft) =>
      draft.places[0].defaults.push(
        { ...fallback },
        { ...fallback, kind: "suggested" },
      ),
    "Complete default 2 of place 1 or remove it.",
    "Default value 2 for place 1",
  ],
  [
    "format of a default",
    (draft) => draft.places[0].defaults.push({ ...fallback, format: "prose" }),
    "Complete default 1 of place 1 or remove it.",
    "Default value 1 for place 1",
  ],
  [
    "note of a rafsi claim",
    (draft) =>
      draft.rafsiClaims.push(
        { rafsi: "baj", rationale: [] },
        { rafsi: "", rationale: [["Why."]] },
      ),
    "Rafsi claim 2 needs a spelling.",
    "Rafsi 2",
  ],
] as [string, (draft: Draft) => unknown, string, string][])
  test(`a row with only a changed ${name} blocks signing and is named`, () => {
    assert.deepEqual(problems(change), [[message, row]]);
  });

test("a derivation keeps its number after an unused row", () => {
  assert.deepEqual(
    problems((draft) =>
      draft.places[0].derivations.push(
        { ...derivation },
        { ...derivation, word: "klama" },
      ),
    ),
    [
      [
        "Place 1's derivation 2 needs the source place number, from 1 to 65,535. A word alone does not name a place.",
        "Source place of derivation 2 for place 1",
      ],
    ],
  );
});

test("text in “Add a part” that is not a part gives a warning", () => {
  const draft = newDraft({ spelling: "bajra", kind: "lujvo", text: "runs" });
  draft.lujvo = {
    profile: "cll",
    components: [],
    selected: null,
    acknowledged: [],
    unaddedPart: "klama",
  };
  assert.deepEqual(
    draftToBody(draft).problems.filter(({ row }) => row),
    [
      {
        field: "etymology",
        row: "Add a part",
        message: "“klama” in “Add a part” is not a part of this word.",
        blocking: false,
      },
    ],
  );
});
