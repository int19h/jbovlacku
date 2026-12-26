import test from "node:test";
import assert from "node:assert/strict";
import type { Evaluation, Publication } from "../../core/src/index.ts";
import { collectWord } from "../src/conversions.ts";
import type { MaterializedPackages } from "../src/packages.ts";
import type { Snapshot } from "../src/storage.ts";
import { publicationsByWord } from "../src/word-publications.ts";

const row = (id: string, word: string, eligible = "eligible") =>
  ({ id, word, eligible, kind: "definition.publish" }) as Publication;

function countedMap(rows: Publication[]) {
  const count = { walks: 0 };
  const publications = new Proxy(
    Object.fromEntries(
      rows.map((publication) => [publication.id, publication]),
    ),
    {
      ownKeys(target) {
        count.walks++;
        return Reflect.ownKeys(target);
      },
    },
  );
  return { publications, count };
}

test("evaluations that share a publications map share one walk and keep their own receipts", () => {
  const { publications, count } = countedMap([
    row("c", "one"),
    row("a", "two"),
    row("d", "one", "not_selected"),
    row("b", "one"),
  ]);
  const evaluation = (effective: string[]) =>
    ({
      publications,
      receipts: Object.fromEntries(
        Object.keys({ a: 0, b: 0, c: 0, d: 0 }).map((id) => [
          id,
          {
            interpretation: effective.includes(id) ? "effective" : "pending",
            body: "valid",
            reasons: [],
          },
        ]),
      ),
    }) as unknown as Evaluation;
  const read = (word: string, state: Evaluation) =>
    collectWord(
      word,
      null,
      {} as Snapshot,
      state,
      {} as MaterializedPackages,
    ).publications.map((publication) => publication.id);

  const old = evaluation(["a", "b", "c", "d"]);
  const delta = evaluation(["b", "d"]);
  // The order of the map stays. An unselected publication never shows.
  assert.deepEqual(read("one", old), ["c", "b"]);
  assert.deepEqual(read("two", old), ["a"]);
  assert.deepEqual(read("one", delta), ["b"]);
  assert.deepEqual(read("two", delta), []);
  assert.deepEqual(read("one", old), ["c", "b"]);
  assert.deepEqual(read("missing", old), []);
  assert.equal(count.walks, 1);

  // Another map has its own index.
  const next = countedMap([row("e", "one")]);
  const values = Object.values(next.publications);
  const index = publicationsByWord(next.publications, values);
  assert.deepEqual(index.get("one"), values);
  assert.equal(publicationsByWord(next.publications), index);
  assert.equal(next.count.walks, 1);
  assert.equal(count.walks, 1);
});
