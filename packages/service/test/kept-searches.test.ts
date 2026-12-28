import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { createEvent, initializeCore, utf8, wordId } from "../../core/src/index.ts";
import { KeptSearches, type SearchResult } from "../src/kept-searches.ts";
import { DictionaryService } from "../src/service.ts";
import { MemoryPartStore } from "../src/storage.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";
import { viewBody } from "./fixtures/recent-harness.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

/** A service with a view, and searches for "water" that find each definition. */
async function waterSearches() {
  const seed = new Uint8Array(32).fill(64);
  let nonce = 0;
  const sign = (action: Record<string, unknown>, body: unknown) =>
    createEvent(
      seed,
      [],
      (++nonce).toString(16).padStart(32, "0"),
      action,
      body,
    );
  const define = (spelling: string) => {
    const word = { language: "jbo" as const, spelling };
    return sign(
      {
        kind: "definition.publish",
        word: wordId(word),
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word,
        language: "en",
        text: [[`a kept water of ${spelling}`]],
        frame: null,
        operands: [],
        glosses: [],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "gismu", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
  };
  const view = sign({ kind: "view.publish", parents: [] }, viewBody(seed));
  const bytes = new Map<string, Uint8Array>();
  const coordinator = new MemoryCoordinator();
  const service = new DictionaryService(
    {
      get: async (hash) => bytes.get(hash) ?? null,
      put: async (hash, value) => void bytes.set(hash, value),
    },
    coordinator,
    {
      serverId: "kept-searches",
      policyUrl: "https://example.invalid",
      asyncMaterialization: true,
      selectedView: view.envelope.id,
      parts: new MemoryPartStore(),
    },
  );
  const write = async (...records: unknown[]) => {
    await service.admitMany(records.map((r) => utf8(JSON.stringify(r))));
    await service.flushMaterialization();
  };
  const search = async (query: Record<string, string>) => {
    const response = await service.fetch(
      new Request(
        `http://localhost/api/v1/search?${new URLSearchParams({ q: "water", language: "en", ...query })}`,
      ),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const internal = service as any;
  // `packages` runs only for a search that the kept part does not answer.
  let orders = 0;
  const packages = internal.packages.bind(service);
  internal.packages = (...args: any[]) => {
    orders++;
    return packages(...args);
  };
  return { service, internal, coordinator, view, define, write, search, orders: () => orders };
}

test("the rest of a search keeps its snapshot, order and hits after other people wrote", async () => {
  const { service, internal, coordinator, view, define, write, search } =
    await waterSearches();
  await write(
    view,
    ...["bacru", "cadzu", "djica", "klama", "tavla"].map(define),
  );
  const all = await search({ limit: "100" });
  assert.equal(all.hits.length, 5);
  const first = await search({ limit: "2" });
  const evaluated: string[] = [];
  const compute = internal.computeEvaluation.bind(service);
  internal.computeEvaluation = (snapshot: any, ...rest: any[]) => {
    evaluated.push(snapshot.snapshot);
    return compute(snapshot, ...rest);
  };
  // Each write makes a new snapshot. The third one ends the first evaluation.
  for (const spelling of ["bajra", "citka", "prami"])
    await write(define(spelling));
  assert.equal((await search({ limit: "100" })).hits.length, 8);
  const pin = { snapshot: first.snapshot, view: first.view };
  const second = await search({ limit: "2", after: first.next, ...pin });
  const third = await search({ limit: "2", after: second.next, ...pin });
  assert.deepEqual([...first.hits, ...second.hits, ...third.hits], all.hits);
  assert.equal(third.next, null);
  assert.equal(third.snapshot, first.snapshot);
  assert.equal(evaluated.includes(first.snapshot), false);
  // A kept page answers only while the server retains its snapshot.
  const retained = coordinator.snapshots.get(first.snapshot)!;
  coordinator.snapshots.delete(first.snapshot);
  const expired = await service.fetch(
    new Request(
      `http://localhost/api/v1/search?${new URLSearchParams({ q: "water", language: "en", limit: "2", after: first.next, ...pin })}`,
    ),
  );
  assert.equal(expired.status, 410);
  assert.equal((await expired.json()).code, "snapshot_expired");
  coordinator.snapshots.set(first.snapshot, retained);
  // The cursor does not fit another query or a changed offset.
  for (const [query, message] of [
    [{ q: "kept", after: first.next, ...pin }, /identifies another query/],
    [
      { q: "water", after: first.next.replace(/2$/, "02"), ...pin },
      /cursor is invalid/,
    ],
  ] as const) {
    const response = await service.fetch(
      new Request(
        `http://localhost/api/v1/search?${new URLSearchParams({ language: "en", ...query })}`,
      ),
    );
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, message);
  }
});

test("kept searches stay within their limits, with every definition ID counted", () => {
  const search = (hits: number, definitions = 1): SearchResult => ({
    hits: Array.from(
      { length: hits },
      () =>
        ({
          definitions: Array.from({ length: definitions }, (_, n) => `${n}`),
        }) as SearchResult["hits"][0],
    ),
    segmentation: "complete",
    allLojban: false,
    total: hits,
  });
  // A hit with one definition counts as two.
  const kept = new KeptSearches(5000);
  kept.set("large", search(1500));
  assert.equal(kept.get("large", 980, 20)!.hits.length, 1000);
  assert.equal(kept.get("large", 990, 20), undefined);
  kept.set("small", search(30));
  assert.equal(kept.get("small", 20, 20)!.hits.length, 30);
  // The same number of hits, but with many definitions.
  kept.set("other", search(20, 99));
  assert.ok(kept.get("large", 0, 20));
  kept.set("small", search(30));
  // The search that nobody used for the longest time goes first.
  kept.set("last", search(10, 99));
  assert.equal(kept.get("other", 0, 20), undefined);
  assert.ok(kept.get("large", 0, 20));
  assert.ok(kept.get("small", 0, 20));
  assert.ok(kept.get("last", 0, 10));
  // A search that is too large alone does not push out the others.
  kept.set("huge", search(2, 5000));
  assert.equal(kept.get("huge", 0, 1), undefined);
  assert.ok(kept.get("large", 0, 20));
  // A new result replaces the old one, also when it is too large.
  kept.set("last", search(2, 5000));
  assert.equal(kept.get("last", 0, 1), undefined);
  kept.set("small", search(20, 99));
  assert.ok(kept.get("large", 0, 20));
  assert.equal(kept.get("small", 0, 20)!.hits.length, 20);
  kept.set("full", search(10, 99));
  assert.ok(kept.get("large", 0, 20));
  assert.ok(kept.get("small", 0, 20));
  assert.ok(kept.get("full", 0, 10));
});

test("a search beyond the kept part comes from the evaluation", async () => {
  const h = await waterSearches();
  const define = h.define;
  // 3 words with 3 definitions each count as 12.
  h.internal.keptSearches = new KeptSearches(11);
  await h.write(
    h.view,
    ...["bacru", "cadzu", "djica"].flatMap((word) => [1, 2, 3].map(() => define(word))),
  );
  const all = await h.search({ limit: "100" });
  assert.deepEqual(
    all.hits.map((hit: any) => hit.definitions.length),
    [3, 3, 3],
  );
  const read = async () => {
    const first = await h.search({ limit: "2" });
    const orders = h.orders();
    const rest = await h.search({
      limit: "2",
      after: first.next,
      snapshot: first.snapshot,
      view: first.view,
    });
    assert.deepEqual([...first.hits, ...rest.hits], all.hits);
    assert.equal(rest.next, null);
    return h.orders() - orders;
  };
  assert.equal(await read(), 1);
  h.internal.keptSearches = new KeptSearches(12);
  assert.equal(await read(), 0);
});
