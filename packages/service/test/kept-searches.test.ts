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

test("the rest of a search keeps its snapshot, order and hits after other people wrote", async () => {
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
  await write(
    view,
    ...["bacru", "cadzu", "djica", "klama", "tavla"].map(define),
  );
  const search = async (query: Record<string, string>) => {
    const response = await service.fetch(
      new Request(
        `http://localhost/api/v1/search?${new URLSearchParams({ q: "water", language: "en", ...query })}`,
      ),
    );
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const all = await search({ limit: "100" });
  assert.equal(all.hits.length, 5);
  const first = await search({ limit: "2" });
  const evaluated: string[] = [];
  const internal = service as any;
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

test("kept searches stay within their limits", () => {
  const search = (count: number): SearchResult => ({
    hits: Array.from({ length: count }, () => ({}) as SearchResult["hits"][0]),
    segmentation: "complete",
    allLojban: false,
    total: count,
  });
  const kept = new KeptSearches(2500);
  kept.set("large", search(1500));
  assert.equal(kept.get("large", 980, 20)!.hits.length, 1000);
  assert.equal(kept.get("large", 990, 20), undefined);
  kept.set("small", search(30));
  assert.equal(kept.get("small", 20, 20)!.hits.length, 30);
  kept.set("other", search(1000));
  assert.ok(kept.get("large", 0, 20));
  kept.set("small", search(30));
  // The search that nobody used for the longest time goes first.
  kept.set("last", search(900));
  assert.equal(kept.get("other", 0, 20), undefined);
  assert.ok(kept.get("large", 0, 20));
  assert.ok(kept.get("small", 0, 20));
  assert.ok(kept.get("last", 0, 20));
});
