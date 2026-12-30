import type { Evaluation, Publication } from "../../core/src/index.ts";

type Publications = Evaluation["publications"];

const indexes = new WeakMap<Publications, Map<string, Publication[]>>();

/**
 * Every publication by word ID, in the order of the publications map.
 *
 * The index lives as long as the map. An evaluation from a state delta shares
 * the map of its parent and has its own receipts, so the index has no filter:
 * apply eligibility and receipts of the evaluation to each publication.
 * A caller that already has the values of the map can give them as `values`.
 */
export function publicationsByWord(
  publications: Publications,
  values?: Publication[],
): Map<string, Publication[]> {
  let index = indexes.get(publications);
  if (!index) {
    index = new Map();
    for (const publication of values ?? Object.values(publications)) {
      const list = index.get(publication.word);
      if (list) list.push(publication);
      else index.set(publication.word, [publication]);
    }
    indexes.set(publications, index);
  }
  return index;
}

export const selectedPublication = (publication: Publication): boolean =>
  publication.eligible !== "not_selected" &&
  !publication.reasons?.includes("not_selected");

/** Count the definitions in All, using only the search snapshot's metadata. */
export function wordDefinitionCounter(evaluation: Evaluation) {
  const byWord = publicationsByWord(evaluation.publications);
  const counts = new Map<string, number>();
  return (word: string): number => {
    let count = counts.get(word);
    if (count !== undefined) return count;
    count = (byWord.get(word) ?? []).filter(
      (publication) =>
        publication.kind === "definition.publish" &&
        selectedPublication(publication) &&
        evaluation.receipts[publication.id]?.interpretation === "effective",
    ).length;
    counts.set(word, count);
    return count;
  };
}
