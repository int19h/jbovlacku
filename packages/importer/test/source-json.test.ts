import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeOriginal, parseSourceJson } from "../src/source-json.ts";

test("source JSON rejects duplicate keys after decoding their names", () => {
  for (const source of [
    '{"name":"a","name":"b"}',
    '{"outer":{"name":"a","\\u006eame":"b"}}',
  ])
    assert.throws(() => parseSourceJson(source), /Duplicate source key: name/);
});

test("source JSON and archive encoding keep 128 levels and reject more", () => {
  const nested = (depth: number) => "[".repeat(depth) + "1e2" + "]".repeat(depth);
  const encoded = encodeOriginal(parseSourceJson(nested(128)));
  assert.equal(JSON.stringify(encoded), nested(128).replace("1e2", '{"$source_number":"1e2"}'));
  assert.throws(() => parseSourceJson(nested(129)), /exceeds 128 nested values/);
});

test("reserved source objects keep the original order of integer-like keys", () => {
  for (const reserved of ["$source_number", "$source_object"]) {
    const encoded = encodeOriginal(parseSourceJson(`{"10":1.0,"${reserved}":null,"2":1e1}`));
    assert.deepEqual(encoded, {
      $source_object: [
        ["10", { $source_number: "1.0" }],
        [reserved, null],
        ["2", { $source_number: "1e1" }],
      ],
    });
  }
});
