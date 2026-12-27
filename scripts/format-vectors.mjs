#!/usr/bin/env node
/**
 * Fill the derived fields of the shared format vectors.
 *
 * Usage: node scripts/format-vectors.mjs [--check]
 *
 * The inputs and the expected verdicts are written by hand. This script
 * derives canonical bytes, IDs, and signatures with Node built-ins only. It
 * loads no product code, so the product never answers for itself. See
 * crates/jvc-core/tests/fixtures/README.md for the case format.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
} from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const file = new URL(
  "../crates/jvc-core/tests/fixtures/format-vectors.json",
  import.meta.url,
);
const before = readFileSync(file, "utf8");
const data = JSON.parse(before);

const hex = (value) => Buffer.from(value).toString("hex");
const digest = (prefix, domain, bytes) =>
  prefix + createHash("sha256").update(domain).update(bytes).digest("hex");

/** RFC 8785. Property names sort by UTF-16 code units, as JavaScript sorts strings. */
function canonical(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw new Error(`${value} is not a safe integer`);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value === undefined ? null : value);
}
const bytesOf = (value) => Buffer.from(canonical(value), "utf8");
const wordId = (spelling) =>
  digest(
    "jvw1:",
    "jbovlacku-word-v1\n",
    bytesOf({ language: "jbo", spelling }),
  );
const pairId = (word, rafsi) =>
  digest("jvr1:", "jbovlacku-rafsi-v1\n", bytesOf({ word, rafsi }));

/** The seed of key N is the byte N, 32 times. Every key is disposable. */
const keys = new Map();
function key(number) {
  if (keys.has(number)) return keys.get(number);
  const secret = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.alloc(32, number),
    ]),
    format: "der",
    type: "pkcs8",
  });
  const raw = createPublicKey(secret)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const entry = { secret, raw, identity: `ed25519:${hex(raw)}` };
  keys.set(number, entry);
  return entry;
}
const sshString = (value) => {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};
/** Sign one message. A named variant breaks one rule of the signature form. */
function sshsig(signer, message, variant) {
  const parameters = [
    sshString(
      variant === "wrong-namespace"
        ? "jbovlacku-event-v2"
        : "jbovlacku-event-v1",
    ),
    sshString(""),
    sshString("sha512"),
  ];
  const signed = variant === "other-message" ? Buffer.from("other") : message;
  const hashed = createHash("sha512").update(signed).digest();
  const signature = sign(
    null,
    Buffer.concat([Buffer.from("SSHSIG"), ...parameters, sshString(hashed)]),
    signer.secret,
  );
  const wire = (value) =>
    sshString(Buffer.concat([sshString("ssh-ed25519"), sshString(value)]));
  const base64 = Buffer.concat([
    Buffer.from("SSHSIG"),
    Buffer.from([0, 0, 0, variant === "version-zero" ? 0 : 1]),
    wire(signer.raw),
    ...parameters,
    wire(signature),
    Buffer.alloc(variant === "trailing" ? 1 : 0),
  ]).toString("base64");
  const changed =
    {
      "missing-padding": base64.replace(/=+$/u, ""),
      "url-alphabet": base64.replaceAll("+", "-").replaceAll("/", "_"),
      "line-break": `${base64.slice(0, 70)}\n${base64.slice(70)}`,
    }[variant] ?? base64;
  if (/^(?:missing|url|line)-/u.test(variant ?? "") && changed === base64)
    throw new Error(`The signature has nothing to change for ${variant}`);
  return changed;
}

const records = new Map();
function record(name) {
  if (!records.has(name))
    throw new Error(`Record ${name} must come before the case that uses it`);
  return records.get(name);
}
const selection = (names) =>
  digest("sha256:", "", bytesOf(names.map((name) => record(name).id).sort()));
/** Replace `@id:record`, `@key:number`, `@word:spelling`, `@pair:spelling/rafsi`, and the two array forms. */
function token(text) {
  const [, kind, name] = /^@(id|key|word|pair):(.+)$/su.exec(text) ?? [];
  if (kind === "id") return record(name).id;
  if (kind === "key") {
    // A `|` suffix builds a register key: `@key:1|profile` or
    // `@key:3|report|"@key:1"|"spam-flooding"`. Each segment resolves again;
    // a quoted segment is JSON-encoded, as the report register quotes its
    // subject and category.
    const [number, ...suffix] = name.split("|");
    const identity = key(Number(number)).identity;
    const segment = (part) => {
      const quoted = /^"(.*)"$/su.exec(part);
      return quoted ? JSON.stringify(token(quoted[1])) : token(part);
    };
    return suffix.length ? `${identity}|${suffix.map(segment).join("|")}` : identity;
  }
  if (kind === "word") return wordId(name);
  if (kind === "pair") {
    const [spelling, rafsi] = name.split("/");
    return pairId(wordId(spelling), rafsi);
  }
  return text;
}
function resolve(value) {
  if (typeof value === "string") return token(value);
  if (Array.isArray(value)) return value.map(resolve);
  if (!value || typeof value !== "object") return value;
  if (value["@sorted"]) {
    const items = value["@sorted"].map(resolve);
    // JavaScript's default order matches UTF-8 byte order only for ASCII.
    if (items.some((item) => typeof item !== "string" || /[^\x00-\x7F]/u.test(item)))
      throw new Error("@sorted accepts only ASCII strings");
    return items.sort();
  }
  if (value["@selection"]) return selection(value["@selection"]);
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [token(name), resolve(entry)]),
  );
}
const expand = (parts) =>
  parts
    .map((part) => (typeof part === "string" ? part : part[1].repeat(part[0])))
    .join("");

const derive = {
  json({ input_hex, expect }) {
    if (expect.error) return {};
    const parsed = JSON.parse(Buffer.from(input_hex, "hex").toString("utf8"));
    return { canonical_hex: hex(bytesOf(parsed)) };
  },
  spelling({ expect }) {
    if (expect.error) return {};
    const word = { language: "jbo", spelling: expect.plain };
    return { canonical_hex: hex(bytesOf(word)), id: wordId(expect.plain) };
  },
  prepare: () => ({}),
  rafsi({ word, rafsi, expect }) {
    return expect.pair ? { id: pairId(wordId(word), rafsi) } : {};
  },
  address: () => ({}),
  language: () => ({}),
  record(test) {
    const signer = key(test.key);
    const stored =
      test.body_text === undefined
        ? test.body === null
          ? null
          : bytesOf(resolve(test.body))
        : Buffer.from(expand(test.body_text), "utf8");
    const header = {
      version: 1,
      issuer: signer.identity,
      previous: [],
      nonce: createHash("sha256").update(test.name).digest("hex").slice(0, 32),
      content: stored && {
        hash: digest("sha256:", "", stored),
        bytes: stored.length,
      },
      ...resolve(test.header),
    };
    const message = Buffer.concat([
      Buffer.from("jbovlacku-event-v1\n"),
      bytesOf(header),
    ]);
    const derived = {
      id: digest("jve1:", message, ""),
      header_hex: hex(bytesOf(header)),
      signature: sshsig(signer, message, test.signature),
      // A body from text parts expands to its stored bytes in the runner.
      ...(test.body_text === undefined && stored
        ? { body_hex: hex(stored) }
        : {}),
    };
    records.set(test.name, derived);
    return derived;
  },
  state({ view, selections = {}, expect }) {
    return {
      selected_view: record(view).id,
      import_selections: Object.fromEntries(
        Object.values(selections).map((names) => [
          selection(names),
          names.map((name) => record(name).id).sort(),
        ]),
      ),
      expect: expect.map(([pointer, value]) => [
        pointer.map(resolve),
        resolve(value),
      ]),
    };
  },
  import({ source, manifest, expect }) {
    for (const name of expect.carriers) record(name);
    const hash = digest("sha256:", "", Buffer.from(source, "utf8"));
    if (manifest.sha256 !== hash) throw new Error(`The source hash is ${hash}`);
    return {};
  },
};

const names = new Set();
for (const test of data.cases) {
  try {
    if (names.has(test.name)) throw new Error("The name is not unique");
    names.add(test.name);
    if (!derive[test.kind]) throw new Error(`Unknown kind ${test.kind}`);
    delete test.derived;
    const derived = derive[test.kind](test);
    if (Object.keys(derived).length) test.derived = derived;
  } catch (error) {
    throw new Error(`Case ${test.name}: ${error.message}`, { cause: error });
  }
}
// One case on each line keeps a later addition readable in a diff.
const { cases, ...preamble } = data;
const after = `${JSON.stringify(preamble).slice(0, -1)},"cases":[
${cases.map((test) => JSON.stringify(test)).join(",\n")}
]}
`.replace(
  /[\x7f-\uffff]/g,
  (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
);
if (process.argv.includes("--check")) {
  if (after !== before) {
    console.error(
      "The format vectors are stale. Run: node scripts/format-vectors.mjs",
    );
    process.exitCode = 1;
  } else console.log(`${data.cases.length} format vectors are current.`);
} else writeFileSync(file, after);
