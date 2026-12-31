import type { lexicalSearch } from "./lexical-search.ts";

type Ordered = ReturnType<typeof lexicalSearch>;
export type SearchResult = {
  hits: (Ordered[number] & { definition_count: number })[];
  segmentation: Ordered["segmentation"];
  allLojban: Ordered["allLojban"];
  /** The number of hits of the search. `hits` can be shorter. */
  total: number;
};

/** A results page shows at most this many hits of one search. */
export const SEARCH_HITS = 1000;
/** Each hit and each definition ID that a hit names counts as one. */
const TOTAL_SIZE = 20000;
const sizeOf = (hits: SearchResult["hits"]) =>
  hits.reduce((size, hit) => size + 1 + hit.definitions.length, 0);

/**
 * The hits of the last searches that had more than one page.
 * A reader can ask for the next page long after the evaluation of its snapshot
 * is gone. The kept order gives that page without another evaluation.
 */
export class KeptSearches {
  private kept = new Map<string, SearchResult>();
  private size = 0;
  constructor(private limit = TOTAL_SIZE) {}
  /** The search, if the kept part holds a page of this size at this offset. */
  get(key: string, offset: number, size: number): SearchResult | undefined {
    const found = this.kept.get(key);
    if (!found || Math.min(offset + size, found.total) > found.hits.length)
      return undefined;
    this.kept.delete(key);
    this.kept.set(key, found);
    return found;
  }
  set(key: string, result: SearchResult): void {
    this.drop(key);
    const hits = result.hits.slice(0, SEARCH_HITS);
    const size = sizeOf(hits);
    // Do not drop every other search for one that is too large alone.
    if (size > this.limit) return;
    this.kept.set(key, { ...result, hits });
    this.size += size;
    while (this.size > this.limit) this.drop(this.kept.keys().next().value!);
  }
  private drop(key: string): void {
    this.size -= sizeOf(this.kept.get(key)?.hits ?? []);
    this.kept.delete(key);
  }
}
