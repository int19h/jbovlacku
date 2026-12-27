/**
 * Run the shared format vectors on one JavaScript entry of the core. See
 * crates/jvc-core/tests/fixtures/README.md for the case format.
 */
import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

type Verdict = {
  error?: string;
  action?: string;
  body?: string;
};
export interface RecordCase {
  name: string;
  kind: "record";
  key: number;
  body?: unknown;
  body_text?: (string | [number, string])[];
  signature?: string;
  reader_only?: boolean;
  expect: Verdict;
  derived: {
    id: string;
    header_hex: string;
    signature: string;
    body_hex?: string;
  };
}
export interface ImportCase {
  name: string;
  kind: "import";
  adapter: "rest" | "sql";
  seed: number;
  roots: string[];
  manifest: Record<string, unknown>;
  source: string;
  expect: { carriers: string[]; unresolved: number[] };
}
type Other =
  | {
      kind: "json";
      input_hex: string;
      expect: { error?: string };
      derived?: { canonical_hex: string };
    }
  | {
      kind: "spelling";
      text: string;
      expect: { plain?: string; error?: string };
      derived?: { canonical_hex: string; id: string };
    }
  | {
      kind: "prepare";
      text: string;
      expect: { spelling: string | null; source: string | null; name: string };
    }
  | {
      kind: "rafsi";
      word: string;
      rafsi: string;
      expect: { pair: boolean; claim: boolean };
      derived?: { id: string };
    }
  | {
      kind: "address";
      text: string;
      expect: { address: boolean; origin: boolean };
    }
  | { kind: "language"; text: string; expect: { valid: boolean } }
  | {
      kind: "state";
      records: string[];
      view: string;
      without_bodies?: string[];
      selections?: Record<string, string[]>;
      derived: {
        selected_view: string;
        import_selections: Record<string, string[]>;
        expect: [string[], unknown][];
      };
    };
export type Case = RecordCase | ImportCase | (Other & { name: string });

export const vectors: { format: string; cases: Case[] } = JSON.parse(
  readFileSync(
    new URL(
      "../../../crates/jvc-core/tests/fixtures/format-vectors.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
export const recordCases = new Map(
  vectors.cases.flatMap((test) =>
    test.kind === "record" ? [[test.name, test] as const] : [],
  ),
);

/** The calls that every entry of the core supplies. `null` stands for a refusal. */
export interface Entry {
  canonicalize(bytes: Uint8Array): string;
  wordId(word: { language: "jbo"; spelling: string }): string;
  wordIds(spellings: string[]): string[];
  validWordIds(spellings: string[]): boolean;
  /** The fast check of a facade. The raw exports have none. */
  status?(spelling: string): "valid" | "invalid" | "check";
  plain(spelling: string): string;
  authorSpelling(text: string): string | null;
  composeSpelling(text: string): string | null;
  authorText(text: string): string;
  pairId(word: string, rafsi: string): string;
  validClaim(rafsi: string): boolean;
  isHttpsAddress(text: string): boolean;
  isHttpsOrigin(text: string): boolean;
  isLanguageTag(text: string): boolean;
  verify(envelope: Uint8Array): unknown;
  prepare(transport: Uint8Array): {
    id: string;
    envelope: string;
    body: string | null;
    body_status: string;
    action_valid: boolean;
  };
  inspect(
    envelope: Uint8Array,
    body: Uint8Array | null,
  ): { availability: string; reason?: string };
  evaluate(input: Record<string, unknown>): any;
  /** Each way that this entry can sign a record. Raw exports only sign headers. */
  writers: ((test: RecordCase, input: WriterInput) => unknown)[];
}
export interface WriterInput {
  seed: Uint8Array;
  issuer: string;
  previous: string[];
  nonce: string;
  action: Record<string, unknown>;
  body: unknown;
}

const encoder = new TextEncoder();
const utf8 = (text: string) => encoder.encode(text);
const fromHex = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const decode = (hex: string) => Buffer.from(hex, "hex").toString("utf8");
const attempt = <T>(call: () => T): T | null => {
  try {
    return call();
  } catch {
    return null;
  }
};
/** The core reports a failure as JSON with a code and a message. */
function assertError(expected: string, call: () => unknown) {
  assert.throws(call, (error: unknown) => {
    const { code, message } = JSON.parse(String(error)) as {
      code: string;
      message: string;
    };
    assert.ok(
      expected === code || expected === `${code}: ${message}`,
      `expected ${expected}, received ${code}: ${message}`,
    );
    return true;
  });
}

/** The exact stored bytes of a record case. */
export function carrier(test: RecordCase) {
  const { id, header_hex, signature, body_hex } = test.derived;
  const body = test.body_text
    ? test.body_text
        .map((part) =>
          typeof part === "string" ? part : part[1].repeat(part[0]),
        )
        .join("")
    : body_hex === undefined
      ? null
      : decode(body_hex);
  return {
    id,
    body,
    envelope: `{"header":${decode(header_hex)},"id":"${id}","signature":${JSON.stringify(signature)}}`,
  };
}

export function sshSign(seed: Uint8Array, message: Uint8Array): Uint8Array {
  const key = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]),
    format: "der",
    type: "pkcs8",
  });
  return new Uint8Array(sign(null, message, key));
}

const run: {
  [K in Case["kind"]]: (entry: Entry, test: Extract<Case, { kind: K }>) => void;
} = {
  json(entry, { input_hex, expect, derived }) {
    const call = () => entry.canonicalize(fromHex(input_hex));
    if (expect.error) assertError(expect.error, call);
    else assert.equal(call(), decode(derived!.canonical_hex));
  },
  spelling(entry, { text, expect, derived }) {
    const word = { language: "jbo", spelling: text } as const;
    const status = entry.status?.(text);
    const batch = [text, "bangu"];
    assert.equal(entry.validWordIds(batch), !expect.error);
    if (expect.error) {
      assertError(expect.error, () => entry.wordId(word));
      assert.throws(() => entry.wordIds(batch));
      assert.notEqual(status, "valid");
      return;
    }
    assert.notEqual(status, "invalid");
    assert.equal(entry.wordId(word), derived!.id);
    assert.equal(entry.wordIds(batch)[0], derived!.id);
    assert.equal(entry.plain(text), expect.plain);
    assert.equal(
      entry.canonicalize(
        utf8(JSON.stringify({ spelling: expect.plain, language: "jbo" })),
      ),
      decode(derived!.canonical_hex),
    );
  },
  prepare(entry, { text, expect }) {
    // A facade returns refused text unchanged, and the strict check then names it.
    assert.equal(entry.authorSpelling(text) ?? text, expect.spelling ?? text);
    assert.equal(entry.composeSpelling(text), expect.source);
    assert.equal(entry.authorText(text), expect.name);
  },
  rafsi(entry, { word, rafsi, expect, derived }) {
    const id = entry.wordId({ language: "jbo", spelling: word });
    const pair = attempt(() => entry.pairId(id, rafsi));
    assert.equal(pair, derived?.id ?? null);
    assert.equal(pair !== null, expect.pair);
    assert.equal(entry.validClaim(rafsi), expect.claim);
  },
  address(entry, { text, expect }) {
    assert.equal(entry.isHttpsAddress(text), expect.address);
    assert.equal(entry.isHttpsOrigin(text), expect.origin);
  },
  language(entry, { text, expect }) {
    assert.equal(entry.isLanguageTag(text), expect.valid);
  },
  record(entry, test) {
    const { expect } = test;
    const { id, envelope, body } = carrier(test);
    const bytes = utf8(envelope);
    if (expect.error) {
      assertError(expect.error, () => entry.verify(bytes));
      assertError(expect.error, () =>
        entry.prepare(utf8(`{"envelope":${envelope},"body":null}`)),
      );
    } else {
      entry.verify(bytes);
      const seen = entry.inspect(bytes, body === null ? null : utf8(body));
      const verdict =
        seen.availability === "invalid"
          ? seen.reason!
          : seen.availability === "absent"
            ? "none"
            : seen.availability;
      assert.ok(
        verdict === expect.body || verdict.split(":")[0] === expect.body,
        `expected ${expect.body}, received ${verdict}`,
      );
      const transport = utf8(
        `{"envelope":${envelope},"body":${body ?? "null"}}`,
      );
      if (/^(?:json|canonical)\b/u.test(expect.body!)) {
        // Transport parsing repairs white space or refuses the text. Both change the bytes.
        assert.throws(() => entry.prepare(transport));
      } else {
        const admitted = entry.prepare(transport);
        assert.equal(admitted.id, id);
        assert.equal(admitted.envelope, envelope);
        assert.equal(admitted.body, body);
        assert.equal(admitted.action_valid, expect.action === "valid");
        assert.equal(
          admitted.body_status,
          { none: "none", missing: "missing", valid: "present" }[
            expect.body!
          ] ?? "invalid",
        );
      }
    }
    writer(entry, test, envelope, body);
  },
  state(entry, test) {
    const state = evaluate(
      entry,
      [...test.records, test.view],
      test.view,
      test.without_bodies,
      test.derived.import_selections,
    );
    for (const [path, expected] of test.derived.expect)
      assert.deepEqual(
        path.reduce((value, key) => value?.[key], state),
        expected,
        path.join(" / "),
      );
  },
  import(entry, { expect: { carriers } }) {
    const state = evaluate(entry, carriers, carriers.at(-1)!);
    assert.equal(state.available, true);
    for (const name of carriers)
      assert.deepEqual(state.receipts[recordCases.get(name)!.derived.id], {
        body: "valid",
        interpretation: "effective",
        reasons: [],
      });
  },
};

/** Sign the input of a case again. Compare the bytes before any later check reads them. */
function writer(
  entry: Entry,
  test: RecordCase,
  envelope: string,
  body: string | null,
) {
  if (test.signature || test.reader_only) return;
  const header = JSON.parse(decode(test.derived.header_hex));
  // A writer cannot express these headers and bodies: it always makes the current form.
  if (test.expect.error || test.expect.body === "missing") return;
  if (/^(?:json|canonical)\b/u.test(test.expect.body!)) return;
  const input: WriterInput = {
    seed: new Uint8Array(32).fill(test.key),
    issuer: header.issuer,
    previous: header.previous,
    nonce: header.nonce,
    action: header.action,
    body: body === null ? null : JSON.parse(body),
  };
  const valid =
    test.expect.action === "valid" &&
    ["valid", "none"].includes(test.expect.body!);
  for (const write of entry.writers) {
    if (!valid) {
      assert.throws(() => write(test, input));
      continue;
    }
    const written = write(test, input) as { envelope: unknown; body: unknown };
    assert.equal(
      entry.canonicalize(utf8(JSON.stringify(written.envelope))),
      envelope,
    );
    assert.equal(
      written.body === null
        ? null
        : entry.canonicalize(utf8(JSON.stringify(written.body))),
      body,
    );
  }
}

function evaluate(
  entry: Entry,
  names: string[],
  view: string,
  without: string[] = [],
  explicit?: Record<string, string[]>,
) {
  const records = names.map((name) => ({
    name,
    ...carrier(recordCases.get(name)!),
  }));
  const policy = records.find(({ name }) => name === view)!;
  // A state case carries its selections; pass them through unchanged. The short
  // form (every import set selects all supplied publications of its importer)
  // remains only for the import cases.
  let selections: Record<string, string[]>;
  if (explicit) {
    selections = explicit;
  } else {
    const parsed = records.map(({ envelope }) => JSON.parse(envelope));
    selections = Object.fromEntries(
      JSON.parse(policy.body!).import_sets.flatMap(
        ({ importer, selection }: { importer: string; selection: string }) => {
          const ids = parsed
            .filter(
              ({ header }) =>
                header.issuer === importer && header.action.origin === "import",
            )
            .map(({ id }) => id)
            .sort();
          return ids.length ? [[selection, ids]] : [];
        },
      ),
    );
  }
  return entry.evaluate({
    events: records.map(({ envelope }) => envelope),
    bodies: Object.fromEntries(
      records.flatMap(({ name, id, body }) =>
        body === null || without.includes(name) ? [] : [[id, body]],
      ),
    ),
    selected_view: policy.id,
    import_selections: selections,
  });
}

/** Run every case. An unknown kind or an empty kind fails, so no case can go unseen. */
export function runFormatVectors(entry: Entry) {
  assert.equal(vectors.format, "jbovlacku-format-vectors-v1");
  const counts: Record<string, number> = {};
  for (const test of vectors.cases) {
    try {
      assert.ok(Object.hasOwn(run, test.kind), `unknown kind ${test.kind}`);
      run[test.kind](entry, test as never);
    } catch (error) {
      throw new Error(`${test.name}: ${String(error)}`, { cause: error });
    }
    counts[test.kind] = (counts[test.kind] ?? 0) + 1;
  }
  assert.deepEqual(Object.keys(counts).sort(), Object.keys(run).sort());
}
