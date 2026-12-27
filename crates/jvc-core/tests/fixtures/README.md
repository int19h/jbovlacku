# Format fixtures

`format-vectors.json` holds the shared cases for signed format version 1. Every runtime reads this one file, so all of them must give the same bytes, identifiers, and verdicts.

`corpus.json`, `definition.json`, and `place-conversion-v1.json` are older fixtures. Do not change their cases. Add new cases to `format-vectors.json`.

## Change the vectors

1. Write the input and the `expect` value of the new case by hand from [the format specification](../../../../docs/format.md).
2. Put each record before the cases that use it.
3. Run `node scripts/format-vectors.mjs` from the repository root. The script fills `derived`.
4. Run the runners below.

The script uses only Node built-in modules. It loads no product code, so no runtime supplies its own expected result.
CI runs the script with `--check` and fails if a derived value is stale.
A changed `derived.id` for an existing case means that stored records also change their identifiers.

## Runners

| Runner                                          | What it tests                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `crates/jvc-runtime/tests/format_vectors.rs`    | The native core and evaluator.                                                             |
| `packages/core/test/format-vectors.test.ts`     | The built WebAssembly exports, the Node facade, the browser facade, and both ways to sign. |
| `packages/importer/test/format-vectors.test.ts` | The REST and SQL importers from source bytes to carriers, and a repeated import.           |

Each runner fails on a kind that it does not know. No runner skips a case.
The writer checks compare the signed bytes before an admission check reads them.

## Case kinds

Each case has a unique `name` and a `kind`. An expected error is a code, or a code with its exact message.

| Kind       | Input                                                | Expected result                                                                                                                      |
| ---------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `json`     | `input_hex`                                          | The canonical bytes, or `error`.                                                                                                     |
| `spelling` | `text` as a signed word spelling                     | `plain`, the spelling without stress marks, or `error`.                                                                              |
| `prepare`  | `text` before signing                                | `spelling` for typed text, `source` for imported text, and `name` for a profile name. `null` means that the core refuses the text.   |
| `rafsi`    | `word` and `rafsi`                                   | `pair`: the pair has an identifier. `claim`: a claim can use the rafsi.                                                              |
| `address`  | `text`                                               | `address` and `origin`: the text is a signed address or a canonical origin.                                                          |
| `language` | `text`                                               | `valid`: the text is a language tag.                                                                                                 |
| `record`   | `key`, `header`, and `body` or `body_text`           | `error` for the envelope, or a verdict for `action` and `body`.                                                                      |
| `state`    | `records`, `view`, `without_bodies`, and `selections` | Pairs of a path and the value at that path in the evaluation.                                                                        |
| `import`   | `adapter`, `seed`, `roots`, `manifest`, and `source` | `carriers`: the `record` cases that the importer must write, in signing order. `unresolved`: the source records that it must report. |

## Record input

`key` selects a disposable signing key. The seed of key N is the byte N, 32 times.
`header` replaces the defaults: version 1, the identity of `key`, no predecessors, a nonce from the case name, and the descriptor of the body.
`signature` names a deliberate fault in the signature.
`reader_only` marks a valid body that a writer does not make, because a writer omits default values.
`body_text` is a list of stored text parts. A part is a string, or a count and a string to repeat. It can hold malformed JSON.

The script replaces these strings in a header, a body, and a state path:

| Form                          | Value                                                |
| ----------------------------- | ---------------------------------------------------- |
| `@key:N`                      | The identity of key N.                               |
| `@key:N\|SEGMENT\|…`          | A register key: the identity of key N, then each `\|`-separated segment. A segment may be another token; a quoted segment is JSON-encoded, as in `@key:3\|report\|"@key:1"\|"spam-flooding"`. |
| `@id:CASE`                    | The event identifier of an earlier record.           |
| `@word:SPELLING`              | The identifier of a plain spelling.                  |
| `@pair:SPELLING/RAFSI`        | The identifier of a rafsi pair.                      |
| `{"@sorted": [...]}`          | The listed ASCII strings in sorted order.            |
| `{"@selection": [CASE, ...]}` | The hash of the sorted identifiers of these records. |

A `state` case may name `selections`: a map of labels to lists of record names. The runner passes these
selections to the evaluation unchanged, so a case can select some of an importer's publications and leave
the rest unselected. Without `selections`, only the `import` cases use the short form where each import set
selects every supplied publication of its importer.

The importer nonces count from 1 in signing order. All records are synthetic.

## Limits that a smaller limit hides

Cases on both sides cover each count limit that a record can reach. These count limits cannot be reached, because a byte limit refuses the record first:

- 10,000 roots or exclusions, and 8,192 import entries, in the 256 KiB body of a view
- 8,192 defaults of one place in the 256 KiB body of a definition
- 256 parents of a view in the 16 KiB header
