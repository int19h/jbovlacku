import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import {
  initializeCore,
  canonicalize,
  createEvent,
  interpretDefinition,
  prepareAdmission,
  signHeader,
  identityFromSeed,
  utf8,
  validateAction,
  wordId,
  virtualDefinitionId,
  applicableConversions,
  convertDefinition,
  type Conversion,
  type Header,
  type VirtualDescriptor,
} from "../src/index.ts";
import * as browserFacade from "../src/browser.ts";

interface VectorRow {
  id: string;
  op: "virtual_definition_id" | "applicable_conversions" | "convert_definition";
  valid_body?: boolean;
  conversion?: Conversion;
  input: unknown;
  expected?: string;
  error?: string;
}

let vectors: VectorRow[] = [];
let reviewedRecords: any[] = [];

function parseThrownCode(fn: () => unknown, id: string): string {
  let caught: unknown = undefined;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.notEqual(caught, undefined, `${id}: expected error`);
  assert.equal(typeof caught, "string", `${id}: expected core error JSON`);
  const parsed = JSON.parse(caught as string) as {
    code?: string;
    message?: string;
  };
  assert.equal(typeof parsed.code, "string", `${id}: missing error code`);
  return parsed.code!;
}

function findVector(id: string): VectorRow {
  const row = vectors.find((item) => item.id === id);
  assert.ok(row, `missing vector ${id}`);
  return row;
}

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
  const rawFixture = JSON.parse(
    await readFile(
      new URL(
        "../../../crates/jvc-core/tests/fixtures/place-conversion-v1.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as { vectors: VectorRow[] };
  vectors = rawFixture.vectors;
  reviewedRecords = (
    await readFile(
      new URL(
        "./fixtures/place-conversions-reviewed/carriers.jsonl",
        import.meta.url,
      ),
      "utf8",
    )
  )
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
});

test("browser facade re-exports the exact place-conversion functions", () => {
  assert.equal(browserFacade.virtualDefinitionId, virtualDefinitionId);
  assert.equal(browserFacade.applicableConversions, applicableConversions);
  assert.equal(browserFacade.convertDefinition, convertDefinition);
});

test("T1, T2, T3, T4, T7, T8, T9, T10, T12: WebAssembly matches every hand-written vector row", () => {
  assert.ok(vectors.length > 0);
  for (const row of vectors) {
    const snapshot = structuredClone(row.input);
    if (row.op === "virtual_definition_id") {
      if (row.error !== undefined) {
        assert.equal(
          parseThrownCode(
            () => virtualDefinitionId(row.input as VirtualDescriptor),
            row.id,
          ),
          row.error,
          row.id,
        );
      } else {
        const actual = virtualDefinitionId(row.input as VirtualDescriptor);
        assert.equal(
          canonicalize(utf8(JSON.stringify(actual))),
          row.expected,
          row.id,
        );
      }
    } else if (row.op === "applicable_conversions") {
      const actual = applicableConversions(row.input);
      assert.equal(
        canonicalize(utf8(JSON.stringify(actual))),
        row.expected,
        row.id,
      );
      if (row.valid_body) {
        const interpreted = interpretDefinition(row.input);
        assert.deepEqual(
          applicableConversions(interpreted),
          actual,
          `${row.id} interpreted`,
        );
      }
    } else if (row.op === "convert_definition") {
      if (row.error !== undefined) {
        assert.equal(
          parseThrownCode(
            () => convertDefinition(row.input, row.conversion!),
            row.id,
          ),
          row.error,
          row.id,
        );
      } else {
        const actual = convertDefinition(row.input, row.conversion!);
        assert.deepEqual(
          Object.keys(actual).sort(),
          ["frame", "glosses", "language", "notes", "operands", "text", "word"],
          `${row.id} keys`,
        );
        assert.equal(
          canonicalize(utf8(JSON.stringify(actual))),
          row.expected,
          row.id,
        );
      }
    }
    assert.deepEqual(row.input, snapshot, `${row.id} mutated input`);
  }

  // T1: distinct IDs when base or conversion changes.
  const id1 = virtualDefinitionId(
    findVector("t1-format-vector").input as VirtualDescriptor,
  );
  const id2 = virtualDefinitionId(
    findVector("t1-changed-base").input as VirtualDescriptor,
  );
  const id3 = virtualDefinitionId(
    findVector("t1-changed-conversion").input as VirtualDescriptor,
  );
  assert.equal(
    id1,
    "jvv1:621af66a8812cbb27dcdeb5bf42f35b6f9ee9aca6a46a9e04775ad70971c2756",
  );
  assert.notEqual(id1, id2);
  assert.notEqual(id1, id3);
  assert.notEqual(id2, id3);
});

test("T5 and T6: every named exchange site converts and every non-place value stays", () => {
  const fixed = convertDefinition<any>(
    findVector("t5-t6-fixed-5-te").input,
    "te",
  );
  const variadic = convertDefinition<any>(
    findVector("t5-t6-variadic-5-te").input,
    "te",
  );
  const swapped = [3, " ", 1, " ", 2];

  // T5: 11 named exchange sites.
  assert.deepEqual(fixed.text[0], swapped, "site 1: text");
  assert.deepEqual(fixed.notes[0], swapped, "site 2: notes");
  assert.deepEqual(
    fixed.frame.constraints[0][0],
    swapped,
    "site 3: frame.constraints",
  );
  assert.deepEqual(
    fixed.frame.places[2].description[0],
    swapped,
    "site 4: frame.places.description",
  );
  assert.deepEqual(
    fixed.frame.places[2].constraints[0][0],
    swapped,
    "site 5: frame.places.constraints",
  );
  assert.deepEqual(
    fixed.frame.places[2].defaults[0].condition[0],
    swapped,
    "site 6: frame.places.defaults.condition",
  );
  assert.deepEqual(
    fixed.frame.places[2].defaults[0].explanation[0],
    swapped,
    "site 7: frame.places.defaults.explanation",
  );
  assert.deepEqual(
    fixed.frame.places[2].type_hints[0].note[0],
    swapped,
    "site 8: frame.places.type_hints.note",
  );
  assert.deepEqual(
    variadic.frame.tail.description[0],
    swapped,
    "site 9: frame.tail.description",
  );
  assert.deepEqual(
    variadic.frame.tail.type_hints[0].note[0],
    swapped,
    "site 10: frame.tail.type_hints.note",
  );
  assert.deepEqual(
    fixed.operands[0].description[0],
    swapped,
    "site 11: operands.description",
  );

  // T6: values that must stay unchanged.
  assert.equal(
    fixed.frame.places[2].derivation[0].place,
    1,
    "unchanged: derivation[0].place = 1",
  );
  assert.equal(
    fixed.frame.places[1].derivation[0].place,
    3,
    "unchanged: derivation[0].place = 3",
  );
  assert.equal(
    fixed.frame.places[2].type_hints[0].alternatives[0].relation_arity.count,
    3,
    "unchanged: relation_arity.count",
  );
  assert.equal(
    fixed.operands[0].cardinality.minimum,
    1,
    "unchanged: operands[0].cardinality.minimum",
  );
  assert.equal(
    fixed.operands[0].cardinality.maximum,
    3,
    "unchanged: operands[0].cardinality.maximum",
  );
  assert.equal(fixed.text[1][0], "1", "unchanged: string node 1");
  assert.equal(fixed.text[1][2], "3", "unchanged: string node 3");
  assert.deepEqual(fixed.text[2][0], { code: "x1 x3" }, "unchanged: code node");
  assert.equal(fixed.text[2][2].label, "x1 x3", "unchanged: word link label");
  assert.equal(fixed.text[2][4].label, "x1 x3", "unchanged: url link label");
  assert.equal(
    variadic.frame.arity.minimum,
    3,
    "unchanged: variadic arity.minimum",
  );
  assert.equal(variadic.frame.tail.from, 6, "unchanged: variadic tail.from");
});

test("T8, T9, T10: place ordering, gloss selection, and omitted-default canonical parity", () => {
  const ctxBase = findVector("t8-context-1-3-6-te").input as any;
  const ctxOut = convertDefinition<any>(ctxBase, "te");
  assert.deepEqual(
    ctxOut.frame.places.map((p: any) => p.index),
    [1, 3, 6],
  );
  assert.deepEqual(
    ctxOut.frame.places[0].description,
    ctxBase.frame.places[1].description,
  );
  assert.deepEqual(
    ctxOut.frame.places[1].description,
    ctxBase.frame.places[0].description,
  );
  assert.deepEqual(ctxOut.frame.places[2], ctxBase.frame.places[2]);

  const xeBase = findVector("t8-fixed-5-xe").input as any;
  const xeOut = convertDefinition<any>(xeBase, "xe");
  for (const slot of [1, 2, 3]) {
    assert.deepEqual(xeOut.frame.places[slot], xeBase.frame.places[slot]);
  }

  const gOut = convertDefinition<any>(
    findVector("t9-two-glosses-with-sense").input,
    "te",
  );
  assert.equal(gOut.glosses.length, 2);
  assert.deepEqual(gOut.frame.places[0].glosses, gOut.glosses);

  const emptyOut = convertDefinition<any>(
    findVector("t9-empty-place-glosses-no-fallback").input,
    "te",
  );
  assert.deepEqual(emptyOut.glosses, []);

  const signedBase = findVector("t10-signed-omitted-defaults").input;
  const interpretedBase = interpretDefinition(signedBase);
  assert.equal(
    canonicalize(utf8(JSON.stringify(convertDefinition(signedBase, "se")))),
    canonicalize(
      utf8(JSON.stringify(convertDefinition(interpretedBase, "se"))),
    ),
  );
});

test("T11: all 61 conversions of place-conversions-reviewed pass createEvent validation", () => {
  const seed = new Uint8Array(32).fill(9);
  const counts: Record<Conversion, number> = { se: 0, te: 0, ve: 0, xe: 0 };
  let total = 0;
  let convertElapsedMs = 0;

  for (const record of reviewedRecords) {
    const permitted = applicableConversions(record.body);
    for (const conversion of permitted) {
      const start = performance.now();
      const converted = convertDefinition<Record<string, unknown>>(
        record.body,
        conversion,
      );
      convertElapsedMs += performance.now() - start;

      const merged: Record<string, unknown> = {
        ...record.body,
        ...converted,
        legacy: null,
      };
      const word = converted.word as { language: "jbo"; spelling: string };
      const created = createEvent(
        seed,
        [],
        "00".repeat(16),
        {
          kind: "definition.publish",
          word: wordId(word),
          language: converted.language,
          parents: [],
          origin: "native",
        },
        merged,
      );
      assert.ok(created.envelope.id.startsWith("jve1:"));
      counts[conversion]++;
      total++;
    }
  }

  assert.equal(reviewedRecords.length, 30);
  assert.equal(total, 61);
  assert.deepEqual(counts, { se: 30, te: 18, ve: 9, xe: 4 });
  assert.ok(convertElapsedMs >= 0);
});

test("T12: WebAssembly survives non-body inputs without panicking", () => {
  for (const bad of [
    null,
    7,
    "vecnu",
    [1, 2],
    {},
    {
      word: { language: "jbo", spelling: "vecnu" },
      language: "en",
      text: [["x"]],
      frame: "predicate",
    },
    undefined,
  ]) {
    assert.deepEqual(applicableConversions(bad), []);
    assert.throws(() => convertDefinition(bad, "se"));
  }
  // Prove the WebAssembly instance is still alive after all malformed calls.
  const valid = convertDefinition<any>(
    findVector("t10-signed-omitted-defaults").input,
    "se",
  );
  assert.equal(valid.word.spelling, "se dunda");
});

test("T13: judgment.set targeting jvv1 remains action_valid false until slice 3", () => {
  // Slice 3 inverts this test when judgment.set schema and state evaluation change together.
  const seed = new Uint8Array(32).fill(19);
  const descriptor: VirtualDescriptor = {
    base: `jve1:${"0".repeat(64)}`,
    conversion: "te",
    rule: "place-conversion-v1",
  };
  const target = virtualDefinitionId(descriptor);
  const header: Header = {
    version: 1,
    issuer: identityFromSeed(seed),
    previous: [],
    nonce: "00".repeat(16),
    action: {
      kind: "judgment.set",
      target,
      value: "bless",
      virtual: descriptor,
    },
    content: null,
  };
  const envelope = signHeader(seed, header);
  assert.equal(validateAction(utf8(JSON.stringify(envelope))), false);
  const prepared = prepareAdmission(
    utf8(JSON.stringify({ envelope, body: null })),
  );
  assert.equal(prepared.action_valid, false);
});
