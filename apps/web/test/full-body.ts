/**
 * Bodies that fill every field of a definition in format version 1. The field
 * list comes from the core schema, not from the editor. The core supplies a
 * default for each absent field, so a missed field shows as a default value.
 */
const event = (digit: string) => `jve1:${digit.repeat(64)}`;
const ADDRESS = "https://Example.org:443/%7e";

/** Ordinary values, or odd values that the core accepts just as well. */
export function fullBody(
  odd: boolean,
  mode: "fixed" | "variadic" | "context" = "variadic",
) {
  const text = (name: string) => [[`${name} text`]];
  /** Free strings: empty and blank values take turns. */
  let turn = 0;
  const free = (name: string) =>
    odd ? ["", "  ", ` a, ${name} `][turn++ % 3] : `${name} value`;
  /** Strings that the core wants nonempty. */
  const filled = (name: string) => (odd ? " " : `${name} value`);
  const source = (name: string) => ({
    label: free(`${name} label`),
    url: `${ADDRESS}/${name}`,
    event: event("a"),
    locator: free(`${name} locator`),
  });
  const hint = (name: string) => ({
    alternatives: [
      {
        tags: ["event", `${ADDRESS}/${name}${odd ? ",agent" : ""}`],
        abstractor: "du'u",
        relation_arity: { mode: "variadic", minimum: odd ? 0 : 2 },
      },
      {
        tags: ["number"],
        abstractor: "ni",
        relation_arity: { mode: "fixed", count: odd ? 0 : 3 },
      },
      {
        tags: ["agent"],
        abstractor: "nu",
        relation_arity: { mode: "context" },
      },
    ],
    note: text(`${name} note`),
  });
  const place = (index: number) => ({
    index,
    glosses: [1, 2, 3].map((n) => ({
      language: "fr",
      text: free(`place ${index} gloss ${n}`),
      sense: free(`place ${index} sense ${n}`),
    })),
    description: text(`place ${index} description`),
    type_hints: [hint(`place${index}`)],
    defaults: [
      {
        kind: "conventional",
        value: { format: "lojban", text: free(`place ${index} default`) },
        condition: text(`place ${index} condition`),
        explanation: text(`place ${index} explanation`),
      },
      {
        kind: "suggested",
        value: {
          format: "prose",
          text: free(`place ${index} prose`),
          language: "de",
        },
        condition: text(`place ${index} prose condition`),
        explanation: text(`place ${index} prose explanation`),
      },
    ],
    constraints: [...(odd ? [[]] : []), text(`place ${index} constraint`)],
    derivation: [
      {
        word: { language: "jbo", spelling: odd ? "\ufeffbangu" : "bangu" },
        definition: event("b"),
        place: 2,
        explanation: text(`place ${index} derivation`),
      },
    ],
  });
  const places =
    mode === "context" && odd ? [place(2), place(5)] : [place(1), place(2)];
  return {
    word: { language: "jbo", spelling: "jbovla" },
    language: "en",
    text: [
      [
        " Definition ",
        2,
        " and ",
        { operand: "op_1" },
        " and ",
        { code: odd ? "" : "code value" },
        " and ",
        {
          word: { language: "jbo", spelling: "cukta" },
          label: free("word label"),
        },
        " and ",
        { url: `${ADDRESS}/link`, label: free("link label") },
      ],
      [odd ? " " : "Second paragraph."],
    ],
    frame: {
      role: "constructed-predicate",
      arity:
        mode === "fixed"
          ? { mode, count: 2 }
          : mode === "variadic"
            ? { mode, minimum: odd ? 0 : 1 }
            : { mode },
      places,
      tail:
        mode === "variadic"
          ? { from: 3, description: text("tail"), type_hints: [hint("tail")] }
          : null,
      constraints: [...(odd ? [[]] : []), text("frame constraint")],
    },
    operands: [
      {
        id: "op_1",
        category: free("category"),
        description: text("operand"),
        cardinality: { minimum: odd ? 0 : 1, maximum: odd ? 0 : 4 },
      },
    ],
    glosses: [1, 2, 3].map((n) => ({
      language: "es",
      text: free(`gloss ${n}`),
      sense: free(`sense ${n}`),
    })),
    notes: text("notes"),
    etymology: {
      text: text("etymology"),
      formation: {
        method: "algorithmic",
        algorithm: {
          id: `${ADDRESS}/algorithm`,
          version: filled("version"),
          implementation: source("implementation"),
          parameters: {
            weighting: filled("weighting"),
            matching: filled("matching"),
            transliteration: filled("transliteration"),
            candidates: filled("candidates"),
            aggregation: filled("aggregation"),
          },
        },
        sources: [1, 2, 3].map((n) => ({
          language: "zh",
          word: free(`source word ${n}`),
          input: { format: "ipa", text: filled(`source input ${n}`) },
          weight: { numerator: 2, denominator: 3 },
          notes: text(`source note ${n}`),
          word_ipa: filled(`source sound ${n}`),
        })),
        weights_profile: {
          name: filled("weights name"),
          source: source("weights"),
        },
        generated: free("generated"),
        selected_score: { numerator: "11", denominator: "13" },
        selected_rank: 7,
        selection_reason: text("reason"),
        candidates: [
          {
            form: free("candidate"),
            score: { numerator: "17", denominator: "19" },
            rank: 8,
          },
        ],
        conflicts: [
          {
            word: `jvw1:${"c".repeat(64)}`,
            rule: "final-vowel",
            snapshot: `sha256:${"d".repeat(64)}`,
          },
        ],
      },
      compound: {
        components: ["lojbo", "valsi"].map((spelling) => ({
          word: { language: "jbo", spelling },
          definition: event("e"),
          rafsi: filled(`${spelling} rafsi`),
        })),
        morphology: {
          id: `${ADDRESS}/morphology`,
          version: filled("morphology version"),
        },
        scoring: {
          id: `${ADDRESS}/scoring`,
          version: filled("scoring version"),
        },
        score: odd ? 0 : 5678,
        notes: text("compound notes"),
      },
    },
    examples: [1, 2, 3].map((n) => ({
      language: "ja",
      text: free(`example ${n}`),
      translation: text(`translation ${n}`),
      notes: text(`example note ${n}`),
    })),
    classification: {
      kind: "lujvo",
      selmaho: odd ? ["", "  X ", "A, B", " "] : ["BRIVLA value"],
    },
    labels: odd ? [" ", "", "a, b "] : ["label value"],
    sources: [source("first"), source("second"), source("third")],
    license: {
      expression: free("license"),
      url: `${ADDRESS}/license`,
      attribution: free("attribution"),
    },
    legacy: null,
  };
}
/** Every value at the end of a path, except inside the fields named in `skip`. */
export function leaves(
  value: unknown,
  skip: string[] = [],
  path = "",
): [string, unknown][] {
  if (value === null || typeof value !== "object" || !Object.keys(value).length)
    return [[path, value]];
  return Object.entries(value).flatMap(([key, entry]) =>
    skip.includes(key) ? [] : leaves(entry, skip, `${path}/${key}`),
  );
}
