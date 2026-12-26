import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFileSync } from "node:fs";
import * as facade from "../src/index.ts";
import * as browser from "../src/browser.ts";
import * as wasm from "../generated/jvc_runtime.js";
import {
  type Entry,
  type WriterInput,
  recordCases,
  runFormatVectors,
  sshSign,
  vectors,
} from "./format-vectors.ts";

before(() =>
  facade.initializeCore(
    readFileSync(new URL("../generated/jvc_runtime_bg.wasm", import.meta.url)),
  ),
);

const refusal = <T>(call: () => T): T | null => {
  try {
    return call();
  } catch {
    return null;
  }
};
const json = (value: unknown) => facade.utf8(JSON.stringify(value));
const raw: Entry = {
  canonicalize: wasm.runtime_canonicalize,
  wordId: (word) => wasm.runtime_word_identifier(json(word)),
  wordIds: (spellings) =>
    wasm.word_id_spellings(spellings.join("\0")).split("\0"),
  validWordIds: (spellings) =>
    wasm.valid_word_id_spellings(spellings.join("\0")),
  plain: wasm.plain_spelling,
  authorSpelling: (text) => refusal(() => wasm.author_spelling(text)),
  composeSpelling: (text) => refusal(() => wasm.compose_spelling(text)),
  authorText: wasm.author_text,
  pairId: wasm.rafsi_pair_identifier,
  validClaim: wasm.valid_claim_rafsi,
  isHttpsAddress: wasm.is_https_address,
  isHttpsOrigin: wasm.is_https_origin,
  isLanguageTag: wasm.is_language_tag,
  verify: wasm.runtime_verify_record,
  prepare: (bytes) => JSON.parse(wasm.prepare_admission(bytes)),
  inspect: (envelope, body) =>
    JSON.parse(wasm.check_body(envelope, body ?? undefined)),
  evaluate: (input) => JSON.parse(wasm.evaluate_records(json(input))),
  writers: [],
};
const typescript = (
  module: typeof browser & { composeSpelling?: (text: string) => string },
): Entry => {
  const { composeSpelling } = module;
  return {
    canonicalize: module.canonicalize,
    wordId: module.wordId,
    wordIds: module.wordIdSpellings,
    validWordIds: module.validWordIdSpellings,
    status: module.wordSpellingStatus,
    plain: module.stripAcuteAccents,
    authorSpelling: module.authorSpelling,
    ...(composeSpelling
      ? { composeSpelling: (text) => refusal(() => composeSpelling(text)) }
      : {}),
    authorText: module.authorText,
    pairId: module.rafsiPairId,
    validClaim: module.validClaimRafsi,
    isHttpsAddress: module.isHttpsAddress,
    isHttpsOrigin: module.isHttpsOrigin,
    isLanguageTag: module.isLanguageTag,
    verify: module.verifyEnvelope,
    prepare: module.prepareAdmission,
    inspect: module.inspectBody,
    evaluate: (input) => module.evaluate(input as never),
    writers: [
      (_, { seed, previous, nonce, action, body }) =>
        module.createEvent(seed, previous, nonce, action, body),
      (_, input: WriterInput) => {
        const { issuer, previous, nonce, action, body } = input;
        const prepared = module.prepareSigning(
          issuer,
          previous,
          nonce,
          action,
          body,
        );
        return module.finishSigning(
          prepared,
          sshSign(input.seed, prepared.signing_bytes),
        );
      },
    ],
  };
};

test("the built WebAssembly gives every shared format result", () =>
  runFormatVectors(raw));
test("the Node facade gives every shared format result", () =>
  runFormatVectors(typescript(facade)));
test("the browser facade gives every shared format result", () =>
  runFormatVectors(typescript(browser)));

test("no writer or reader asks the host to normalize", () => {
  const host = String.prototype.normalize;
  String.prototype.normalize = () => {
    throw new Error("The host normalized a string.");
  };
  try {
    runFormatVectors(typescript(facade));
    runFormatVectors(typescript(browser));
  } finally {
    String.prototype.normalize = host;
  }
});

test("a host with later Unicode tables cannot change a spelling", () => {
  const source = "a\u1add\u0307";
  const later = "\u0227\u1add";
  // Unicode 17 gives U+1ADD a combining class, so this host must compose across it.
  assert.equal(source.normalize("NFC"), later);
  for (const spelling of [source, later]) {
    assert.equal(facade.authorSpelling(spelling), spelling);
    assert.throws(() => facade.composeSpelling(spelling));
    assert.throws(() => facade.wordId({ language: "jbo", spelling }));
    assert.throws(() => facade.wordIdSpellings([spelling]));
    assert.throws(() => facade.rafsiPairId(`jvw1:${"0".repeat(64)}`, spelling));
    assert.notEqual(facade.wordSpellingStatus(spelling), "valid");
  }
  assert.equal(facade.authorText(` ${source} `), source);
});

test("a lone surrogate never becomes a replacement character", () => {
  const word = `jvw1:${"0".repeat(64)}`;
  for (const text of ["\ud800", "bangu\udc00", "\ufffd\ud800"]) {
    assert.equal(facade.authorSpelling(text), text);
    assert.equal(facade.authorText(text), text);
    assert.equal(facade.stripAcuteAccents(text), text);
    assert.throws(() => facade.composeSpelling(text));
    assert.throws(() => facade.rafsiPairId(word, text));
    assert.equal(facade.validClaimRafsi(text), false);
    assert.throws(() => facade.wordId({ language: "jbo", spelling: text }));
    assert.throws(() => facade.wordIdSpellings([text]));
    assert.equal(facade.validWordIdSpellings([text]), false);
    assert.equal(facade.isHttpsAddress(`https://e/${text}`), false);
  }
  const base = recordCases.get("record/definition/base")!;
  const body = { ...(base.body as object), text: [["\ud800"]] };
  const action = JSON.parse(
    Buffer.from(base.derived.header_hex, "hex").toString("utf8"),
  ).action;
  const seed = new Uint8Array(32).fill(1);
  assert.throws(() =>
    facade.createEvent(seed, [], "0".repeat(32), action, body),
  );
  assert.throws(() =>
    facade.prepareSigning(
      facade.identityFromSeed(seed),
      [],
      "0".repeat(32),
      action,
      body,
    ),
  );
});

test("sorted strings use UTF-8 order, not the order of the host", () => {
  const strings = ["\u{10000}", "\ue000", "b", "a\u0000", "a", ""];
  assert.deepEqual(
    [...strings].sort(facade.compareUtf8),
    [...strings].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
  );
  assert.notDeepEqual(
    [...strings].sort(),
    [...strings].sort(facade.compareUtf8),
  );
});

test("the vector file names each case once and covers both verdicts", () => {
  const names = vectors.cases.map(({ name }) => name);
  assert.equal(new Set(names).size, names.length);
  const records = [...recordCases.values()];
  for (const count of [
    records.filter(({ expect }) => expect.error).length,
    records.filter(({ expect }) => expect.body === "valid").length,
    records.filter(({ expect }) => expect.body?.includes(":")).length,
    records.filter(({ expect }) => expect.action?.includes(":")).length,
  ])
    assert.ok(count >= 5, String(count));
});
