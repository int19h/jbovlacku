import { before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  canonicalize,
  contentHash,
  createEvent,
  identityFromSeed,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import { createQwenProfile } from "../src/semantic/profile.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

test("a retired definition leaves every ranked answer and comes back with its judgments", async (context) => {
  const parent = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, "jvc-definition-status-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
    64,
  );
  context.after(() => coordinator.close());

  const author = new Uint8Array(32).fill(61);
  const root = new Uint8Array(32).fill(62);
  let nonce = 1;
  const heads = new Map<Uint8Array, string[]>();
  const sign = (
    key: Uint8Array,
    action: Record<string, unknown>,
    body: unknown = null,
  ) => {
    const event = createEvent(
      key,
      heads.get(key) ?? [],
      (nonce++).toString(16).padStart(32, "0"),
      action,
      body,
    );
    heads.set(key, [event.envelope.id]);
    return event;
  };
  const word = { language: "jbo" as const, spelling: "klama" };
  const license = {
    expression: "CC0-1.0",
    url: null,
    attribution: "Synthetic fixture",
  };
  const define = (text: string, parents: string[], language = "en") =>
    sign(
      author,
      {
        kind: "definition.publish",
        word: wordId(word),
        language,
        parents,
        origin: "native",
      },
      {
        word,
        language,
        text: [[text]],
        frame: null,
        operands: [],
        glosses: [{ language, text: "movement", sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "gismu", selmaho: [] },
        labels: [],
        sources: [],
        license,
        legacy: null,
      },
    );
  const pair = { word: wordId(word), rafsi: "kla" };
  const assignment =
    "jvr1:" +
    contentHash(
      utf8("jbovlacku-rafsi-v1\n" + canonicalize(utf8(JSON.stringify(pair)))),
    ).slice(7);
  const view = sign(
    root,
    { kind: "view.publish", parents: [] },
    {
      name: "Synthetic view",
      description: [],
      roots: [
        {
          identity: identityFromSeed(root),
          q: { numerator: 1, denominator: 1 },
        },
      ],
      rafsi_threshold: { numerator: 1, denominator: 1 },
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation: "simple-routes-bounds-v1",
      work: 1000,
      import_sets: [],
      account_witnesses: [],
      account_authority: false,
      notes: [],
    },
  );
  const service = new DictionaryService(
    new FileObjectStore(join(directory, "objects")),
    coordinator,
    {
      serverId: "definition-status",
      policyUrl: "https://example.invalid/policy",
      selectedView: view.envelope.id,
    },
  );
  const admit = (...events: unknown[]) =>
    service.admitMany(events.map((event) => utf8(JSON.stringify(event))));
  const read = async (path: string): Promise<any> => {
    const response = await service.fetch(
      new Request(`http://localhost/api/v1${path}`),
    );
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const definition = define("moves to a place", []);
  const id = definition.envelope.id;
  const claim = sign(
    author,
    {
      kind: "rafsi.publish",
      word: pair.word,
      assignment,
      origin: "native",
    },
    { word, rafsi: "kla", rationale: [], sources: [], legacy: null },
  );
  await admit(
    view,
    definition,
    claim,
    sign(root, { kind: "judgment.set", target: id, value: "bless" }),
    sign(root, { kind: "judgment.set", target: assignment, value: "bless" }),
  );
  const profile = createQwenProfile("12".repeat(16));
  /** Every answer that can depend on the status of a definition. */
  const observe = async () => {
    const answer = await read(`/words/${wordId(word)}?reviewers=1`);
    const search = async (suffix: string) =>
      (await read(`/search?q=movement&language=en${suffix}`)).hits.flatMap(
        (hit: any) => hit.definitions,
      );
    const source = await service.semanticSource(profile, answer.snapshot);
    const { documents } = await source.page(null, 16);
    return {
      states: Object.fromEntries(
        answer.statuses.map((status: any) => [status.event, status.state]),
      ),
      scores: answer.scores,
      layers: answer.layers,
      pairs: answer.assignments,
      claim: (await read(`/events/${claim.envelope.id}`)).header,
      body: (await read(`/events/${id}`)).header.content,
      active: (await search("")).sort(),
      all: (await search("&retired=1")).sort(),
      meanings: documents.map((document) => document.event).sort(),
    };
  };
  const set = (value: string) =>
    admit(sign(author, { kind: "status.set", target: id, value }));
  const score = (answer: any, target = id) =>
    answer.scores.find((entry: any) => entry.target === target);

  // The word has one definition. Its rafsi pair needs that definition.
  const alone = await observe();
  assert.deepEqual(alone.states, { [id]: "active" });
  assert.equal(score(alone).direct_reviewers, 1);
  await set("deprecated");
  const aloneRetired = await observe();
  assert.deepEqual(aloneRetired.states, { [id]: "deprecated" });
  assert.notDeepEqual(aloneRetired.pairs, alone.pairs);
  assert.deepEqual(aloneRetired.claim, alone.claim);
  assert.deepEqual(aloneRetired.active, []);
  assert.deepEqual(aloneRetired.meanings, []);
  await set("active");
  assert.deepEqual(await observe(), alone);

  const added = define("goes to a place", [id]);
  const other = added.envelope.id;
  const both = [id, other].sort();
  await admit(added);
  const before = await observe();
  assert.deepEqual(before.states, { [id]: "active", [other]: "active" });
  assert.deepEqual(before.layers, [[id], [other]]);
  assert.deepEqual(before.active, both);
  assert.deepEqual(before.meanings, both);
  await set("deprecated");
  const during = await observe();
  assert.deepEqual(during.states, { [id]: "deprecated", [other]: "active" });
  assert.deepEqual(during.layers.flat().slice(0, 1), [other]);
  assert.deepEqual(score(during, other), score(before, other));
  assert.notDeepEqual(score(during).net, score(before).net);
  assert.deepEqual(during.pairs, before.pairs);
  assert.deepEqual(during.active, [other]);
  assert.deepEqual(during.all, both);
  assert.deepEqual(during.meanings, [other]);
  // The signed text that a comparison of the two definitions reads.
  assert.deepEqual(during.body, before.body);
  await set("active");
  assert.deepEqual(await observe(), before);

  const french = define("aller quelque part", [], "fr");
  await admit(french);
  await set("deprecated");
  // Check the count against the word page, even when only one of the
  // definitions in All matches the query and language of this search.
  const result = await read("/search?q=movement&language=en");
  const answer = await read(
    `/words/${wordId(word)}?snapshot=${result.snapshot}&view=${result.view}`,
  );
  assert.deepEqual(result.hits[0].definitions, [other]);
  assert.deepEqual(
    answer.definitions.sort(),
    [id, other, french.envelope.id].sort(),
  );
  assert.equal(result.hits[0].definition_count, answer.definitions.length);
});
