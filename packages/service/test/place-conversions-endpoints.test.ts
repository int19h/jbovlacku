import { test, before, afterEach } from "node:test";
import { EventEmitter, once } from "node:events";
import { Worker } from "node:worker_threads";
import { NodeEvaluationRuntime } from "../../../apps/server/src/evaluation.ts";
import assert from "node:assert/strict";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  initializeCore,
  identityFromSeed,
  createEvent,
  signHeader,
  wordId,
  rafsiPairId,
  virtualDefinitionId,
  canonicalize,
  utf8,
  contentHash,
  createPersonalRanker,
  type Conversion,
  type VirtualDescriptor,
} from "../../core/src/index.ts";
import { EXCLUDED_HISTORY } from "../src/conversions.ts";
import { DictionaryService, type ServiceOptions } from "../src/service.ts";
import type { EvaluationSession } from "../src/evaluation.ts";
import { FileCheckpointStore } from "../../../apps/server/src/checkpoint.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";

let reviewedCarriers: { envelope: any; body: any }[] = [];

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
  const carriersText = await readFile(
    new URL(
      "../../core/test/fixtures/place-conversions-reviewed/carriers.jsonl",
      import.meta.url,
    ),
    "utf8",
  );
  reviewedCarriers = carriersText
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
});

const cases = new Set<string>();
const coordinators = new Set<SqliteCoordinator>();
afterEach(async () => {
  for (const coordinator of coordinators) coordinator.close();
  coordinators.clear();
  for (const directory of cases)
    await rm(directory, { recursive: true, force: true });
  cases.clear();
});

const read = async (response: Response): Promise<any> => response.json();
const request = (path: string, body?: unknown) =>
  new Request(
    `http://localhost/api/v1${path}`,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );

const rootSeed = new Uint8Array(32).fill(51);
const authorSeed = new Uint8Array(32).fill(52);
const secondAuthorSeed = new Uint8Array(32).fill(53);
const importerSeed = new Uint8Array(32).fill(54);

const descriptor = (
  base: string,
  conversion: Conversion,
): VirtualDescriptor => ({
  base,
  conversion,
  rule: "place-conversion-v1",
});

function predicateBody(
  spelling: string,
  places: number,
  options: {
    kind?: "gismu" | "lujvo" | "fuhivla" | "cmavo";
    selmaho?: string[];
    text?: string;
    thirdGloss?: string;
    legacy?: unknown;
    license?: unknown;
  } = {},
) {
  return {
    word: { language: "jbo" as const, spelling },
    language: "en",
    text: [
      places > 0
        ? [1, ` ${options.text ?? `relates to ${spelling}`} `, places]
        : [options.text ?? `Definition of ${spelling}.`],
    ],
    ...(places > 0
      ? {
          frame: {
            role: "predicate",
            arity: { mode: "fixed", count: places },
            places: Array.from({ length: places }, (_, index) => ({
              index: index + 1,
              description: [[`Place ${index + 1} of ${spelling}.`]],
              glosses: [
                {
                  language: "en",
                  text: index === 2 && options.thirdGloss || `p${index + 1}-${spelling}`,
                },
              ],
            })),
          },
        }
      : {}),
    glosses: [{ language: "en", text: `top-${spelling}` }],
    classification: {
      kind: options.kind ?? "gismu",
      ...(options.selmaho?.length ? { selmaho: options.selmaho } : {}),
    },
    license: options.license ?? {
      expression: "CC0-1.0",
      url: "https://creativecommons.org/publicdomain/zero/1.0/",
    },
    ...(options.legacy ? { legacy: options.legacy } : {}),
  };
}

function importedPredicateEvent(
  seed: Uint8Array,
  nonce: string,
  spelling: string,
  places: number,
  recordId: number,
  review: "reviewed" | "unreviewed" = "unreviewed",
) {
  const word = { language: "jbo" as const, spelling };
  return createEvent(
    seed,
    [],
    nonce,
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "import",
    },
    predicateBody(spelling, places, {
      kind: "lujvo",
      license: {
        expression: "unknown",
        url: null,
        attribution: "Source author unknown",
      },
      legacy: {
        source: "https://lensisku.invalid",
        snapshot: "sha256:" + "a".repeat(64),
        extraction: "slice4-test-1",
        record: { kind: "definition", id: recordId },
        locator: `definitions/${recordId}`,
        original: { definition: `Imported ${spelling}.` },
        attribution: {
          author: "tester",
          editor: null,
          author_account: null,
          dates: { created_at: "2003-03-12T10:00:00Z" },
        },
        conversion: {
          method: "literal",
          tool: "slice4-test",
          version: "1",
          model: null,
          review,
          mappings: [],
          warnings: [],
        },
        limitations: ["Synthetic test record."],
      },
    }),
  );
}

const lojban = (spelling: string) => wordId({ language: "jbo", spelling });

function define(
  seed: Uint8Array,
  nonce: string,
  spelling: string,
  places: number,
  options: Parameters<typeof predicateBody>[2] = {},
  previous: string[] = [],
) {
  return createEvent(
    seed,
    previous,
    nonce.repeat(16),
    {
      kind: "definition.publish",
      word: lojban(spelling),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(spelling, places, options),
  );
}

const convertedWord = async (
  service: DictionaryService,
  spelling: string,
  query = "",
) => {
  const response = await service.fetch(
    request(
      `/words/${lojban(spelling)}?spelling=${encodeURIComponent(spelling)}${query}`,
    ),
  );
  assert.equal(response.status, 200, spelling);
  return read(response);
};

const virtualRead = async (
  service: DictionaryService,
  base: string,
  conversion: Conversion,
) => {
  const id = virtualDefinitionId(descriptor(base, conversion));
  const response = await service.fetch(
    request(
      `/virtual-definitions/${id}?base=${base}&conversion=${conversion}&rule=place-conversion-v1`,
    ),
  );
  assert.equal(response.status, 200, base);
  return read(response);
};

/** The base and the ranking context of each conversion group. */
const groupWords = (word: any) =>
  word.ranking_inputs.groups.map((group: any) => [
    group.base_word,
    group.context_word,
  ]);

/** The reviewed `bajra`, and a stored definition of its alias `terbajra`. */
async function aliasFixture() {
  const stored = define(authorSeed, "21", "terbajra", 3, { kind: "lujvo" });
  const base = reviewedCarriers.find((c) => c.body.word.spelling === "bajra")!
    .envelope.id;
  return {
    ...(await createFixture({ extra: [stored] })),
    stored: stored.envelope.id,
    base,
    virtual: virtualDefinitionId(descriptor(base, "te")),
  };
}

/** One word ID with a definition that has a body and one that does not. */
const plainZei = "djan zei ctuca";
const accentedZei = "dj\u00e1n zei ctuca";
const zeiPair = () => ({
  withBody: define(authorSeed, "31", plainZei, 3, { kind: "lujvo" }),
  missingBody: {
    envelope: define(secondAuthorSeed, "32", accentedZei, 3, { kind: "lujvo" })
      .envelope,
    body: null,
  },
});

async function createFixture(
  options: {
    loadReviewed?: boolean;
    importSets?: { importer: string; selection: string; source: string }[];
    extra?: { envelope: any; body: any }[];
    selections?: string[][];
    limits?: ServiceOptions["limits"];
    runtime?: NodeEvaluationRuntime;
    refusedBodies?: Set<string>;
  } = {},
) {
  await mkdir(process.env.JVC_TEST_ROOT ?? tmpdir(), { recursive: true });
  const directory = await mkdtemp(
    join(process.env.JVC_TEST_ROOT ?? tmpdir(), "jvc-slice4-case-"),
  );
  cases.add(directory);
  const objects = new FileObjectStore(join(directory, "objects"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
    16,
  );
  coordinators.add(coordinator);

  const view = createEvent(
    rootSeed,
    [],
    "01".repeat(16),
    { kind: "view.publish", parents: [] },
    {
      name: "Slice 4 test view",
      description: [],
      roots: [
        {
          identity: identityFromSeed(rootSeed),
          q: { numerator: 1, denominator: 1 },
        },
      ],
      rafsi_threshold: { numerator: 1, denominator: 1 },
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation: "simple-routes-shun-v1",
      work: 10000,
      import_sets: options.importSets ?? [],
      account_witnesses: [],
      account_authority: false,
      notes: [],
    },
  );
  const heedAuthor = createEvent(
    rootSeed,
    [view.envelope.id],
    "02".repeat(16),
    {
      kind: "trust.set",
      subject: identityFromSeed(authorSeed),
      scope: { kind: "*", word: "*", language: "*" },
      value: "heed",
    },
    null,
  );

  const service = new DictionaryService(objects, coordinator, {
    serverId: "slice4-node",
    policyUrl: "https://example.invalid/policy",
    selectedView: view.envelope.id,
    limits: options.limits,
    evaluationRuntime: options.runtime,
    writePolicy: () => ({ writes: "open", refusedKeys: new Set(), refusedBodies: options.refusedBodies ?? new Set() }),
  });

  for (const selection of options.selections ?? []) {
    const response = await service.fetch(
      request("/import-selections", selection),
    );
    assert.ok(response.ok, await response.text());
  }

  const initialEvents = [
    view,
    heedAuthor,
    ...(options.loadReviewed !== false ? reviewedCarriers : []),
    ...(options.extra ?? []),
  ];
  await service.admitMany(
    initialEvents.map((event) => utf8(JSON.stringify(event))),
  );

  return {
    service,
    objects,
    coordinator,
    directory,
    view,
    heedAuthor,
  };
}

test("an excluded import keeps not_selected beside outside_retained_history, before and after restart", async () => {
  const seed = (n: number) => new Uint8Array(32).fill(n);
  // Astra's W5 input: the unselected import from seed 54, and a notice signed by
  // seed 54 with that import as its only predecessor and an empty safe list.
  const unselected = importedPredicateEvent(seed(54), "38".repeat(16), plainZei, 3, 501);
  const notice = createEvent(
    seed(54),
    [unselected.envelope.id],
    "39".repeat(16),
    { kind: "identity.compromise", safe: [] },
    null,
  );
  const { service, objects, coordinator, directory, view } = await createFixture({
    loadReviewed: false,
    importSets: [
      {
        importer: identityFromSeed(seed(60)),
        selection: "sha256:" + "d".repeat(64),
        source: "https://lensisku.invalid",
      },
    ],
    extra: [unselected, notice],
  });
  const check = async (svc: DictionaryService) => {
    const virtual = await virtualRead(svc, unselected.envelope.id, "te");
    assert.equal(virtual.status.eligibility, "unavailable");
    assert.equal(virtual.status.base_status.state, "unavailable");
    assert.ok(virtual.status.reasons.includes("not_selected"), "selection survives exclusion");
    assert.ok(virtual.status.reasons.includes("outside_retained_history"));
    assert.equal(virtual.score, null);
    // The word answer and the package still leave the unselected import out.
    const word = await convertedWord(svc, "te djan zei ctuca");
    assert.ok(!word.definitions.includes(unselected.envelope.id));
    const search = await read(await svc.fetch(request("/search?q=te%20djan%20zei%20ctuca&language=en&retired=1")));
    assert.deepEqual(search.hits.filter((h: any) => h.derived), []);
    assert.deepEqual(word.outside_retained_history, { definitions: [], rafsi: [] });
    const base = await read(
      await svc.fetch(request(`/words/${wordId({ language: "jbo", spelling: plainZei })}`)),
    );
    assert.deepEqual(base.outside_retained_history, { definitions: [], rafsi: [] });
    assert.ok(!word.virtuals.some((v: any) => v.reference.base === unselected.envelope.id));
    const manifest = await read(
      await svc.fetch(request(`/packages/en?version=3&snapshot=${(await read(await svc.fetch(request("/manifest")))).snapshot}`)),
    );
    const rows: any[] = [];
    for (const part of manifest.parts)
      rows.push(...(await read(await svc.fetch(request("/package-parts/" + part.hash)))));
    assert.ok(!rows.some((row) => row.event === unselected.envelope.id));
  };
  await check(service);
  await service.prepareEvaluationShutdown();
  const restarted = new DictionaryService(objects, coordinator, {
    serverId: "slice4-node",
    policyUrl: "https://example.invalid/policy",
    selectedView: view.envelope.id,
  });
  await restarted.initialize();
  await check(restarted);
  // The next start writes a checkpoint file, and the last one reads it.
  const files = new FileCheckpointStore(join(directory, "evaluation-cache"), coordinator);
  let restored = 0;
  const open = () =>
    new DictionaryService(objects, coordinator, {
      serverId: "slice4-node",
      policyUrl: "https://example.invalid/policy",
      selectedView: view.envelope.id,
      asyncMaterialization: true,
      coreVersion: "slice4-core:1",
      checkpointIntervalMs: 0,
      checkpoints: {
        latestBinding: () => files.latestBinding(),
        save: (binding, payload) => files.save(binding, payload),
        load: async (binding) => {
          const payload = await files.load(binding);
          if (payload) restored++;
          return payload;
        },
      },
    });
  for (const expected of [0, 1]) {
    const next = open();
    await next.initialize();
    await next.flushMaterialization();
    await check(next);
    assert.equal(restored, expected);
    await next.prepareEvaluationShutdown();
  }
});

test("W1: mismatched or invalid spelling on GET /words returns HTTP 400 with code spelling", async () => {
  const { service } = await createFixture();
  const vecnuId = wordId({ language: "jbo", spelling: "vecnu" });

  const mismatch = await service.fetch(
    request(`/words/${vecnuId}?spelling=klama`),
  );
  assert.equal(mismatch.status, 400);
  assert.equal((await read(mismatch)).code, "spelling");

  const overlong = await service.fetch(
    request(`/words/${vecnuId}?spelling=${"a".repeat(300)}`),
  );
  assert.equal(overlong.status, 400);
  assert.equal((await read(overlong)).code, "spelling");

  const empty = await service.fetch(request(`/words/${vecnuId}?spelling=`));
  assert.equal(empty.status, 400);
  assert.equal((await read(empty)).code, "spelling");

  const leadingSpace = await service.fetch(
    request(`/words/${vecnuId}?spelling=${encodeURIComponent(" vecnu")}`),
  );
  assert.equal(leadingSpace.status, 400);
  assert.equal((await read(leadingSpace)).code, "spelling");

  // Without spelling, virtuals and virtual_statuses are omitted (bytes equal main).
  const plain = await read(await service.fetch(request(`/words/${vecnuId}`)));
  assert.equal("virtuals" in plain, false);
  assert.equal("virtual_statuses" in plain, false);
});

test("W2 and W3: canonical and alias converted words share virtual IDs and byte-identical scores", async () => {
  // Add a second 3-place vecnu definition and a 2-place vecnu definition (excluded for te).
  const vecnuWord = { language: "jbo" as const, spelling: "vecnu" };
  const extraThreePlace = createEvent(
    authorSeed,
    [],
    "11".repeat(16),
    {
      kind: "definition.publish",
      word: wordId(vecnuWord),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("vecnu", 3),
  );
  const extraTwoPlace = createEvent(
    secondAuthorSeed,
    [],
    "12".repeat(16),
    {
      kind: "definition.publish",
      word: wordId(vecnuWord),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("vecnu", 2),
  );
  const { service, heedAuthor } = await createFixture({
    extra: [extraThreePlace, extraTwoPlace],
  });
  const reviewedVecnu = reviewedCarriers.find(
    (c) => c.body.word.spelling === "vecnu",
  )!;
  const vReviewed = virtualDefinitionId(
    descriptor(reviewedVecnu.envelope.id, "te"),
  );
  const vExtra = virtualDefinitionId(
    descriptor(extraThreePlace.envelope.id, "te"),
  );
  const blessReviewed = createEvent(
    rootSeed,
    [heedAuthor.envelope.id],
    "13".repeat(16),
    {
      kind: "judgment.set",
      target: vReviewed,
      value: "bless",
      virtual: descriptor(reviewedVecnu.envelope.id, "te"),
    },
    null,
  );
  assert.equal(
    (await service.fetch(request("/events", blessReviewed))).status,
    201,
  );

  // W2: canonical word "te vecnu" without stored definitions.
  const canonicalSpelling = "te vecnu";
  const canonicalId = wordId({ language: "jbo", spelling: canonicalSpelling });
  const w2Response = await service.fetch(
    request(
      `/words/${canonicalId}?spelling=${encodeURIComponent(canonicalSpelling)}`,
    ),
  );
  assert.equal(w2Response.status, 200);
  const w2 = await read(w2Response);
  assert.deepEqual(w2.definitions, []);
  assert.deepEqual(w2.statuses, []);
  assert.deepEqual(w2.word, { language: "jbo", spelling: "te vecnu" });
  const expectedIds = [vReviewed, vExtra].sort();
  assert.deepEqual(
    w2.virtuals.map((v: any) => v.id),
    expectedIds,
  );
  assert.deepEqual(
    w2.virtual_statuses.map((s: any) => s.id),
    expectedIds,
  );
  for (const ref of w2.virtuals) {
    assert.deepEqual(ref.word, { language: "jbo", spelling: "te vecnu" });
    assert.deepEqual(ref.base_word, { language: "jbo", spelling: "vecnu" });
    assert.equal(ref.descriptor.conversion, "te");
    assert.equal(ref.descriptor.rule, "place-conversion-v1");
    assert.match(ref.base_body, /^sha256:[0-9a-f]{64}$/);
  }
  for (const st of w2.virtual_statuses) {
    assert.equal(st.eligibility, "eligible");
    assert.equal(st.base_status.state, "active");
    assert.deepEqual(st.reasons, []);
  }
  assert.deepEqual(w2.layers, [[vReviewed], [vExtra]]);
  assert.deepEqual(w2.unavailable_scores, []);

  // W3: alias word "tervecnu" gives same virtual IDs and byte-identical score objects.
  const aliasSpelling = "tervecnu";
  const aliasId = wordId({ language: "jbo", spelling: aliasSpelling });
  const w3Response = await service.fetch(
    request(`/words/${aliasId}?spelling=${aliasSpelling}`),
  );
  assert.equal(w3Response.status, 200);
  const w3 = await read(w3Response);
  assert.deepEqual(w3.word, { language: "jbo", spelling: "tervecnu" });
  assert.deepEqual(w3.virtuals, w2.virtuals);
  assert.deepEqual(w3.virtual_statuses, w2.virtual_statuses);
  assert.equal(JSON.stringify(w3.scores), JSON.stringify(w2.scores));
  assert.deepEqual(w3.layers, w2.layers);
});

test("W4: alias word combines stored and virtual candidates, and virtual judgment leaves base page score unchanged", async () => {
  const { service, heedAuthor, stored, base, virtual } = await aliasFixture();
  const baseBefore = await read(
    await service.fetch(request(`/words/${lojban("bajra")}`)),
  );

  const before = await convertedWord(service, "terbajra");
  const search = await read(await service.fetch(request("/search?q=terbajra&language=en")));
  assert.equal(search.hits[0].definition_count, before.definitions.length + before.virtuals.length);
  assert.deepEqual(before.definitions, [stored]);
  assert.deepEqual(
    before.virtuals.map((v: any) => v.id),
    [virtual],
  );
  // Without judgments, neither of the two is above the other.
  assert.deepEqual(before.layers, [[stored, virtual].sort()]);

  const blessVirtual = createEvent(
    rootSeed,
    [heedAuthor.envelope.id],
    "22".repeat(16),
    {
      kind: "judgment.set",
      target: virtual,
      value: "bless",
      virtual: descriptor(base, "te"),
    },
    null,
  );
  assert.equal(
    (await service.fetch(request("/events", blessVirtual))).status,
    201,
  );
  const after = await convertedWord(service, "terbajra");
  assert.deepEqual(after.layers, [[virtual], [stored]]);

  const baseAfter = await read(
    await service.fetch(request(`/words/${lojban("bajra")}`)),
  );
  assert.deepEqual(baseAfter.scores, baseBefore.scores);
});

test("a conflict and its resolution to retirement change the place glosses at the same stored status", async () => {
  const base = define(authorSeed, "41", "vecnu", 3);
  const status = (nonce: string, value: string, parents = [base.envelope.id]) =>
    createEvent(authorSeed, parents, nonce.repeat(16),
      {kind:"status.set", target:base.envelope.id, value}, null);
  const active = status("42", "active");
  const retired = status("43", "deprecated");
  const { service } = await createFixture({loadReviewed:false, extra:[base, active, retired]});
  const row = async () => {
    const manifest = await read(await service.fetch(request("/packages/en")));
    const part = await read(await service.fetch(request("/package-parts/"+manifest.parts[0].hash)));
    return part.find((r:any)=>r.event === base.envelope.id);
  };
  const hits = async (retired = false) =>
    (
      await read(
        await service.fetch(
          request(
            "/search?q=p3-vecnu&language=en&group=definitions" + (retired ? "&retired=1" : ""),
          ),
        ),
      )
    ).hits.filter((hit: any) => hit.derived);
  assert.deepEqual(await hits(true), []);
  const before = await row();
  assert.equal(before.search_status,"retired");
  assert.equal(before.conversions, undefined);
  const resolved = status("44","deprecated",[active.envelope.id,retired.envelope.id].sort());
  await service.admitMany([utf8(JSON.stringify(resolved))]);
  const after = await row();
  assert.deepEqual(await hits(), []);
  assert.equal((await hits(true))[0].derived.status, "retired");
  assert.equal(after.search_status,"retired");
  assert.deepEqual(after.conversions,{
    se:[{language:"en",text:"p2-vecnu",sense:null}],
    te:[{language:"en",text:"p3-vecnu",sense:null}],
  });
});

test("W5: every base state gives its status and reasons on both routes, and a missing body keeps the accents apart", async () => {
  assert.equal(lojban(accentedZei), lojban(plainZei));
  const { withBody, missingBody } = zeiPair();
  const seed = (n: number) => new Uint8Array(32).fill(n);
  const zei = (n: number, nonce: string, previous: string[] = []) =>
    define(seed(n), nonce, plainZei, 3, { kind: "lujvo" }, previous);
  const setStatus = (n: number, nonce: string, target: string, value: string) =>
    createEvent(
      seed(n),
      [target],
      nonce.repeat(16),
      { kind: "status.set", target, value },
      null,
    );
  const absent = "jve1:" + "e".repeat(64);
  const deprecated = zei(55, "33");
  const conflicted = zei(56, "35");
  // One record with an unknown predecessor makes its issuer uncertain.
  const uncertain = zei(57, "3a");
  const pending = zei(57, "3b", [absent]);
  // A definition beside the transfer of its key is outside the history.
  const outside = zei(58, "3c");
  const transfer = createEvent(
    seed(58),
    [],
    "3d".repeat(16),
    { kind: "identity.transfer", successor: identityFromSeed(seed(59)) },
    null,
  );
  const imported = (n: number, nonce: string, record: number) =>
    importedPredicateEvent(seed(n), nonce.repeat(16), plainZei, 3, record);
  const unselected = imported(54, "38", 501);
  const unresolved = imported(60, "3e", 502);
  // The alias of the word has a stored definition too.
  const stored = define(authorSeed, "3f", "te djan zei ctuca", 3, {}, [
    withBody.envelope.id,
  ]);
  const onlyMissing = define(secondAuthorSeed, "39", "bob zei ctuca", 3, {}, [
    missingBody.envelope.id,
  ]);

  const { service, view } = await createFixture({
    loadReviewed: false,
    importSets: [
      {
        importer: identityFromSeed(seed(60)),
        selection: "sha256:" + "d".repeat(64),
        source: "https://lensisku.invalid",
      },
    ],
    extra: [
      withBody,
      missingBody,
      deprecated,
      setStatus(55, "34", deprecated.envelope.id, "deprecated"),
      conflicted,
      setStatus(56, "36", conflicted.envelope.id, "active"),
      setStatus(56, "37", conflicted.envelope.id, "deprecated"),
      uncertain,
      pending,
      outside,
      transfer,
      unselected,
      unresolved,
      stored,
      { envelope: onlyMissing.envelope, body: null },
    ],
  });

  const te = (event: { envelope: { id: string } }) =>
    virtualDefinitionId(descriptor(event.envelope.id, "te"));
  const word = await convertedWord(service, "te djan zei ctuca");
  const unavailable = [missingBody, conflicted, uncertain, unresolved]
    .map(te)
    .sort();
  const listed = [te(withBody), te(deprecated), ...unavailable].sort();
  assert.deepEqual(word.definitions, [stored.envelope.id]);
  for (const list of [word.virtuals, word.virtual_statuses])
    assert.deepEqual(
      list.map((item: any) => item.id),
      listed,
    );
  assert.deepEqual(word.unavailable_scores, unavailable);
  assert.deepEqual(word.layers, [
    [stored.envelope.id, te(withBody)].sort(),
    [te(deprecated)],
  ]);
  assert.deepEqual(
    word.scores.map((s: any) => [s.target, s.status]),
    [
      [stored.envelope.id, "active"],
      [te(withBody), "active"],
      [te(deprecated), "deprecated"],
    ].sort(),
  );

  // Each state, its reason, and whether the word response lists it.
  const wordObject = (spelling: string) => ({ language: "jbo", spelling });
  for (const [event, state, eligibility, reason] of [
    [withBody, "active", "eligible", null],
    [deprecated, "deprecated", "inactive", null],
    [conflicted, "conflicted", "unavailable", "conflicted"],
    [missingBody, "active", "unavailable", "body_unavailable"],
    [uncertain, "uncertain", "unavailable", "incomplete_group"],
    [pending, "uncertain", "unavailable", "own_history_pending"],
    [outside, "unavailable", "unavailable", "outside_retained_history"],
    [unselected, "active", "unavailable", "not_selected"],
    [unresolved, "active", "unavailable", "import_selection_unavailable"],
  ] as const) {
    const direct = await virtualRead(service, event.envelope.id, "te");
    assert.equal(direct.status_version, word.status_version);
    assert.equal(direct.status.base_status.state, state, String(reason));
    assert.equal(direct.status.eligibility, eligibility, String(reason));
    if (reason === null) assert.deepEqual(direct.status.reasons, []);
    else assert.ok(direct.status.reasons.includes(reason), reason);
    assert.equal(direct.score === null, eligibility === "unavailable");
    assert.equal(direct.calculation === null, eligibility === "unavailable");
    assert.equal(direct.base_body, event.envelope.header.content!.hash);
    const missing = event === missingBody;
    assert.deepEqual(
      direct.word,
      missing ? null : wordObject("te djan zei ctuca"),
    );
    const at = listed.indexOf(direct.id);
    if (at < 0) continue;
    // The word route gives the same word, status and score.
    const reference = word.virtuals[at];
    assert.deepEqual(reference.word, direct.word);
    assert.deepEqual(
      reference.base_word,
      missing ? null : wordObject(plainZei),
    );
    assert.equal(reference.base_body, direct.base_body);
    assert.deepEqual(word.virtual_statuses[at], direct.status);
    assert.deepEqual(
      word.scores.find((s: any) => s.target === direct.id) ?? null,
      direct.score,
    );
  }

  // The accented spelling gives the same references.
  const accented = await convertedWord(service, "te dj\u00e1n zei ctuca");
  assert.deepEqual(accented.virtuals, word.virtuals);
  assert.deepEqual(accented.virtual_statuses, word.virtual_statuses);

  // A base word whose definitions all lack their bodies gives no group.
  const none = await convertedWord(service, "te bob zei ctuca");
  assert.deepEqual(none.virtuals, []);
  assert.deepEqual(none.virtual_statuses, []);
  assert.deepEqual(none.unavailable_scores, []);

  // Without a session, every stored and virtual target is unavailable.
  const { sessions, retiredSessions } = service as unknown as {
    sessions: Map<string, EvaluationSession>;
    retiredSessions: Set<string>;
  };
  const sessionKey = `${word.snapshot}|${view.envelope.id}`;
  const live = sessions.get(sessionKey)!;
  const rank = live.rankWord;
  live.rankWord = () => {
    throw new Error("Ranking worker stopped");
  };
  const failed = await convertedWord(service, "te djan zei ctuca", "&inputs=1");
  assert.equal(failed.ranking_failure, "resource_unavailable");
  assert.deepEqual(failed.definitions, word.definitions);
  assert.deepEqual(failed.virtuals, word.virtuals);
  assert.deepEqual(failed.unavailable_scores, [stored.envelope.id, ...listed].sort());
  assert.deepEqual(failed.layers, []);
  assert.deepEqual(failed.scores, []);
  assert.ok(failed.ranking_inputs);
  const omitted = await virtualRead(service, withBody.envelope.id, "te");
  assert.equal(omitted.ranking_failure, "resource_unavailable");
  assert.equal(omitted.score, null);
  live.rankWord = rank;
  sessions.delete(sessionKey);
  retiredSessions.add(sessionKey);
  try {
    const fallback = await convertedWord(
      service,
      "te djan zei ctuca",
      "&inputs=1",
    );
    assert.equal(fallback.calculation, null);
    assert.equal(fallback.ranking_inputs, null);
    assert.equal(fallback.ranking_failure, undefined);
    assert.deepEqual(fallback.scores, []);
    assert.deepEqual(fallback.layers, []);
    assert.deepEqual(
      fallback.unavailable_scores,
      [stored.envelope.id, ...listed].sort(),
    );
    // The direct route keeps the state of the target and has no ranking now.
    const direct = await virtualRead(service, withBody.envelope.id, "te");
    assert.equal(direct.status.eligibility, "eligible");
    assert.equal(direct.score, null);
    assert.equal(direct.ranking_failure, undefined);
    assert.equal(direct.calculation, null);
  } finally {
    live.free();
  }
});

test("W6: short-rafsi lujvo resolves eligible claims, skips deprecated claims, and keeps two eligible words as two groups", async () => {
  const bridiWord = { language: "jbo" as const, spelling: "bridi" };
  const britoWord = { language: "jbo" as const, spelling: "brito" };
  const bridiClaim = createEvent(
    authorSeed,
    [],
    "41".repeat(16),
    {
      kind: "rafsi.publish",
      word: wordId(bridiWord),
      assignment: rafsiPairId(wordId(bridiWord), "bri"),
      origin: "native",
    },
    { word: bridiWord, rafsi: "bri", rationale: [], sources: [], legacy: null },
  );
  const { service } = await createFixture({ extra: [bridiClaim] });
  const selbriId = wordId({ language: "jbo", spelling: "selbri" });
  const bridiDef = reviewedCarriers.find(
    (c) => c.body.word.spelling === "bridi",
  )!;
  const vBridi = virtualDefinitionId(descriptor(bridiDef.envelope.id, "se"));

  const single = await read(
    await service.fetch(request(`/words/${selbriId}?spelling=selbri&inputs=1`)),
  );
  assert.deepEqual(
    single.virtuals.map((v: any) => v.id),
    [vBridi],
  );
  assert.equal(single.ranking_inputs.groups.length, 1);
  assert.equal(single.ranking_inputs.groups[0].base_word, wordId(bridiWord));

  const lookup = async () =>
    (
      await read(await service.fetch(request("/search?q=selbri&language=en&group=lojban")))
    ).hits
      .filter((h: any) => h.derived)
      .map((h: any) => h.word.spelling);
  assert.deepEqual(await lookup(), ["se bridi"]);

  // Deprecating the rafsi claim removes the group.
  const deprecateClaim = createEvent(
    authorSeed,
    [bridiClaim.envelope.id],
    "42".repeat(16),
    {
      kind: "status.set",
      target: bridiClaim.envelope.id,
      value: "deprecated",
    },
    null,
  );
  assert.equal(
    (await service.fetch(request("/events", deprecateClaim))).status,
    201,
  );
  const afterDeprecate = await read(
    await service.fetch(request(`/words/${selbriId}?spelling=selbri&inputs=1`)),
  );
  assert.deepEqual(afterDeprecate.virtuals, []);
  assert.deepEqual(await lookup(), []);
  assert.equal(afterDeprecate.ranking_inputs.groups, undefined);
  // A read that names the earlier snapshot still uses the claims of that one.
  assert.deepEqual(
    await convertedWord(
      service,
      "selbri",
      `&inputs=1&snapshot=${single.snapshot}`,
    ),
    single,
  );

  // Restore bridi's claim and add a second eligible word "brito" with claim "bri".
  const restoreClaim = createEvent(
    authorSeed,
    [deprecateClaim.envelope.id],
    "43".repeat(16),
    {
      kind: "status.set",
      target: bridiClaim.envelope.id,
      value: "active",
    },
    null,
  );
  const britoDef = createEvent(
    secondAuthorSeed,
    [],
    "44".repeat(16),
    {
      kind: "definition.publish",
      word: wordId(britoWord),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("brito", 2),
  );
  const britoClaim = createEvent(
    secondAuthorSeed,
    [britoDef.envelope.id],
    "45".repeat(16),
    {
      kind: "rafsi.publish",
      word: wordId(britoWord),
      assignment: rafsiPairId(wordId(britoWord), "bri"),
      origin: "native",
    },
    { word: britoWord, rafsi: "bri", rationale: [], sources: [], legacy: null },
  );
  for (const ev of [restoreClaim, britoDef, britoClaim]) {
    assert.equal((await service.fetch(request("/events", ev))).status, 201);
  }

  const vBrito = virtualDefinitionId(descriptor(britoDef.envelope.id, "se"));
  assert.notEqual(vBridi, vBrito);
  const both = await read(
    await service.fetch(request(`/words/${selbriId}?spelling=selbri&inputs=1`)),
  );
  assert.deepEqual((await lookup()).sort(), ["se bridi","se brito"]);
  assert.equal(both.ranking_inputs.groups.length, 2);
  assert.deepEqual(
    both.ranking_inputs.groups.map((g: any) => g.base_word),
    [wordId(bridiWord), wordId(britoWord)].sort(),
  );
  assert.deepEqual(
    both.virtuals.map((v: any) => v.id),
    [vBridi, vBrito].sort(),
  );
});

test("W7: chains and null conversion spellings return stored answers without error, and a cmavo base produces virtuals", async () => {
  const chainWord = { language: "jbo" as const, spelling: "seltervecnu" };
  const storedChain = createEvent(
    authorSeed,
    [],
    "51".repeat(16),
    {
      kind: "definition.publish",
      word: wordId(chainWord),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("seltervecnu", 2, { kind: "lujvo" }),
  );
  const duDef = createEvent(
    secondAuthorSeed,
    [],
    "52".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: "du" }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("du", 2, { kind: "cmavo", selmaho: ["GOhA"] }),
  );
  const { service } = await createFixture({ extra: [storedChain, duDef] });

  const chainRes = await read(
    await service.fetch(
      request(`/words/${wordId(chainWord)}?spelling=seltervecnu`),
    ),
  );
  assert.deepEqual(chainRes.definitions, [storedChain.envelope.id]);
  assert.deepEqual(chainRes.virtuals, []);
  assert.deepEqual(chainRes.virtual_statuses, []);
  assert.deepEqual(chainRes.layers, [[storedChain.envelope.id]]);

  for (const nullSpelling of ["se te vecnu", "selci", "velski'y'esku"]) {
    const id = wordId({ language: "jbo", spelling: nullSpelling });
    const res = await service.fetch(
      request(`/words/${id}?spelling=${encodeURIComponent(nullSpelling)}`),
    );
    assert.equal(res.status, 200, nullSpelling);
    const body = await read(res);
    assert.deepEqual(body.virtuals, []);
    assert.deepEqual(body.virtual_statuses, []);
  }

  const seDuId = wordId({ language: "jbo", spelling: "se du" });
  const seDuRes = await read(
    await service.fetch(
      request(`/words/${seDuId}?spelling=${encodeURIComponent("se du")}`),
    ),
  );
  const vDu = virtualDefinitionId(descriptor(duDef.envelope.id, "se"));
  assert.deepEqual(
    seDuRes.virtuals.map((v: any) => v.id),
    [vDu],
  );
  assert.deepEqual(seDuRes.layers, [[vDu]]);
});

test("W8: service virtual target list equals evaluator virtual target list across all fixture words and W5 definitions", async () => {
  const { withBody, missingBody } = zeiPair();
  const { service, view } = await createFixture({
    extra: [withBody, missingBody],
  });

  const baseSpellings = [
    ...new Set(reviewedCarriers.map((c) => String(c.body.word.spelling))),
    plainZei,
  ];
  const conversions: Conversion[] = ["se", "te", "ve", "xe"];

  const sessions = (
    service as unknown as { sessions: Map<string, EvaluationSession> }
  ).sessions;

  for (const baseSpelling of baseSpellings) {
    const baseWord = wordId({ language: "jbo", spelling: baseSpelling });
    for (const conversion of conversions) {
      const convertedSpelling = `${conversion} ${baseSpelling}`;
      const convertedId = wordId({
        language: "jbo",
        spelling: convertedSpelling,
      });
      const res = await read(
        await service.fetch(
          request(
            `/words/${convertedId}?spelling=${encodeURIComponent(convertedSpelling)}&inputs=1`,
          ),
        ),
      );
      const serviceTargets = res.virtuals.map((v: any) => v.id);
      assert.deepEqual(
        res.virtual_statuses.map((s: any) => s.id),
        serviceTargets,
      );

      // Compare directly against the evaluator's own virtual target list for the group.
      const session = sessions.get(`${res.snapshot}|${view.envelope.id}`)!;
      const directRank = await session.rankWord(convertedId, undefined, [
        {
          base_word: baseWord,
          conversion,
          context_word: convertedId,
        },
      ]);
      const evaluatorTargets = [
        ...directRank.scores.map((s: any) => String(s.target)),
        ...(directRank.unavailable_scores as string[]),
      ]
        .filter((t) => t.startsWith("jvv1:"))
        .sort();
      // The service makes no group when no body has the conversion. The
      // evaluator, given that group here, lists the bases without a body.
      if (
        baseSpelling === plainZei &&
        conversion !== "se" &&
        conversion !== "te"
      ) {
        assert.deepEqual(serviceTargets, []);
        assert.deepEqual(evaluatorTargets, [
          virtualDefinitionId(descriptor(missingBody.envelope.id, conversion)),
        ]);
        continue;
      }
      assert.deepEqual(
        serviceTargets,
        evaluatorTargets,
        `${conversion} ${baseSpelling}`,
      );
    }
  }
});

test("the service and the core exclude the same history reasons", async () => {
  const source = await readFile(
    new URL("../../../crates/jvc-state/src/lib.rs", import.meta.url),
    "utf8",
  );
  const list = /const EXCLUDED_HISTORY: \[&str; \d+\] = \[([^\]]*)\]/.exec(
    source,
  );
  assert.ok(list, "the core has the list");
  assert.deepEqual(
    [...list[1]!.matchAll(/"([^"]*)"/g)].map((match) => match[1]).sort(),
    [...EXCLUDED_HISTORY].sort(),
  );
});

test("a word read serializes no receipt to find the virtual targets of a kept and a discarded group", async () => {
  const seed = (n: number) => new Uint8Array(32).fill(n);
  const absent = "jve1:" + "e".repeat(64);
  // Each number of places gives another body, so no body here is known.
  const withoutBody = (
    n: number,
    spelling: string,
    places: number,
    previous: string[] = [],
  ) => ({
    envelope: define(seed(n), String(n), spelling, places, {}, previous)
      .envelope,
    body: null,
  });
  const withBody = define(authorSeed, "a1", "Vecnu", 3);
  const missing = withoutBody(55, "Vecnu", 4);
  const { service, view } = await createFixture({
    loadReviewed: false,
    extra: [
      withBody,
      missing,
      // An unknown predecessor excludes a definition from the history.
      withoutBody(56, "Vecnu", 5, [absent]),
      // No definition of this base word has content, so it gives no group.
      withoutBody(57, "vecnu", 4),
      withoutBody(58, "vecnu", 5, [absent]),
    ],
  });
  let receipts = 0;
  const readWord = async () => {
    // `JSON.stringify` asks each object for `toJSON`, also inside another one.
    Object.defineProperty(Object.prototype, "toJSON", {
      configurable: true,
      value(this: object) {
        if ("interpretation" in this) receipts++;
        return this;
      },
    });
    try {
      return await convertedWord(service, "se Vecnu");
    } finally {
      delete (Object.prototype as { toJSON?: unknown }).toJSON;
    }
  };
  const targets = [withBody, missing]
    .map((event) => virtualDefinitionId(descriptor(event.envelope.id, "se")))
    .sort();
  const ids = (word: any) => word.virtuals.map((virtual: any) => virtual.id);
  const ranked = await readWord();
  assert.equal(ranked.scores.length, 1);
  assert.deepEqual(ids(ranked), targets);
  assert.equal(ranked.unavailable_scores.length, 1);

  const { sessions, retiredSessions } = service as unknown as {
    sessions: Map<string, EvaluationSession>;
    retiredSessions: Set<string>;
  };
  const sessionKey = `${ranked.snapshot}|${view.envelope.id}`;
  const live = sessions.get(sessionKey)!;
  sessions.delete(sessionKey);
  retiredSessions.add(sessionKey);
  try {
    const unranked = await readWord();
    assert.deepEqual(unranked.scores, []);
    assert.deepEqual(ids(unranked), targets);
  } finally {
    live.free();
  }
  assert.equal(receipts, 0);
});

test("W9: ranking_inputs of an alias word ranks byte-identically in PersonalRanker to the response", async () => {
  const { service, heedAuthor, stored, base, virtual } = await aliasFixture();
  const canonicalId = lojban("te bajra");
  const contextRule = createEvent(
    rootSeed,
    [heedAuthor.envelope.id],
    "72".repeat(16),
    {
      kind: "trust.set",
      subject: identityFromSeed(secondAuthorSeed),
      scope: { kind: "definition", word: canonicalId, language: "en" },
      value: "heed",
    },
    null,
  );
  const virtualBless = createEvent(
    secondAuthorSeed,
    [],
    "73".repeat(16),
    {
      kind: "judgment.set",
      target: virtual,
      value: "bless",
      virtual: descriptor(base, "te"),
    },
    null,
  );
  const storedBless = createEvent(
    authorSeed,
    [stored],
    "74".repeat(16),
    {
      kind: "judgment.set",
      target: stored,
      value: "bless",
    },
    null,
  );
  for (const ev of [contextRule, virtualBless, storedBless]) {
    assert.equal((await service.fetch(request("/events", ev))).status, 201);
  }

  const wordRes = await convertedWord(
    service,
    "terbajra",
    "&inputs=1&reviewers=1",
  );
  // The trust rule holds for `te bajra` only, so the score depends on it.
  assert.deepEqual(groupWords(wordRes), [[lojban("bajra"), canonicalId]]);
  const net = { numerator: "3", denominator: "2" };
  assert.deepEqual(wordRes.scores.find((s: any) => s.target === virtual).net, [
    net,
    net,
  ]);
  const baseRes = await read(await service.fetch(request("/ranking-base")));
  const ranker = createPersonalRanker(baseRes.base);
  try {
    const local = ranker.rank(
      lojban("terbajra"),
      wordRes.ranking_inputs,
      undefined,
      64,
    );
    assert.equal(JSON.stringify(local.scores), JSON.stringify(wordRes.scores));
    assert.equal(JSON.stringify(local.layers), JSON.stringify(wordRes.layers));
    assert.equal(
      JSON.stringify(local.unavailable_scores),
      JSON.stringify(wordRes.unavailable_scores),
    );
    const { inventory, logical_inventory, ...calculation } =
      wordRes.calculation;
    assert.equal(
      JSON.stringify(local.calculation),
      JSON.stringify(calculation),
    );
  } finally {
    ranker.free();
  }
});

test("W10 and W11: exact base spelling preservation for Vecnu, vecnu., and coexistence with vecnu", async () => {
  // W10a: only Vecnu exists.
  const capVecnuDef = define(authorSeed, "81", "Vecnu", 3);
  const w10a = await createFixture({
    loadReviewed: false,
    extra: [capVecnuDef],
  });
  const seCapId = wordId({ language: "jbo", spelling: "se Vecnu" });
  const resCap = await convertedWord(w10a.service, "se Vecnu", "&inputs=1");
  assert.equal(resCap.virtuals.length, 1);
  assert.deepEqual(resCap.virtuals[0].word, {
    language: "jbo",
    spelling: "se Vecnu",
  });
  assert.deepEqual(resCap.virtuals[0].base_word, {
    language: "jbo",
    spelling: "Vecnu",
  });
  assert.equal(resCap.ranking_inputs.groups.length, 1);
  assert.equal(resCap.ranking_inputs.groups[0].context_word, seCapId);

  // W10b: only vecnu. exists.
  const dotVecnuDef = define(authorSeed, "82", "vecnu.", 3);
  const w10b = await createFixture({
    loadReviewed: false,
    extra: [dotVecnuDef],
  });
  const seDotId = wordId({ language: "jbo", spelling: "se vecnu." });
  const resDot = await convertedWord(w10b.service, "se vecnu.", "&inputs=1");
  assert.equal(resDot.virtuals.length, 1);
  assert.deepEqual(resDot.virtuals[0].word, {
    language: "jbo",
    spelling: "se vecnu.",
  });
  assert.deepEqual(resDot.virtuals[0].base_word, {
    language: "jbo",
    spelling: "vecnu.",
  });
  assert.equal(resDot.ranking_inputs.groups[0].context_word, seDotId);

  // W11: both Vecnu and vecnu exist.
  const lowVecnuDef = define(secondAuthorSeed, "83", "vecnu", 3);
  assert.equal(
    (await w10a.service.fetch(request("/events", lowVecnuDef))).status,
    201,
  );
  const bothCap = await convertedWord(w10a.service, "se Vecnu", "&inputs=1");
  assert.deepEqual(
    groupWords(bothCap),
    ["Vecnu", "vecnu"]
      .map((base) => [lojban(base), lojban(`se ${base}`)])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  assert.equal(bothCap.virtuals.length, 2);
  const spellingsByBase = Object.fromEntries(
    bothCap.virtuals.map((v: any) => [
      v.descriptor.base,
      [v.word.spelling, v.base_word.spelling],
    ]),
  );
  assert.deepEqual(spellingsByBase[capVecnuDef.envelope.id], [
    "se Vecnu",
    "Vecnu",
  ]);
  assert.deepEqual(spellingsByBase[lowVecnuDef.envelope.id], [
    "se vecnu",
    "vecnu",
  ]);

  const onlyLow = await convertedWord(w10a.service, "se vecnu", "&inputs=1");
  assert.equal(onlyLow.ranking_inputs.groups.length, 1);
  assert.deepEqual(
    onlyLow.virtuals.map((v: any) => v.descriptor.base),
    [lowVecnuDef.envelope.id],
  );
});

test("W12: two spellings of one word ID with and without acute accents give byte-identical ranking_inputs and layers", async () => {
  const { service } = await createFixture();
  const plain = "se vecnu";
  const accented = "se v\u00e9cnu";
  const id = wordId({ language: "jbo", spelling: plain });
  assert.equal(wordId({ language: "jbo", spelling: accented }), id);

  const resPlain = await read(
    await service.fetch(
      request(`/words/${id}?spelling=${encodeURIComponent(plain)}&inputs=1`),
    ),
  );
  const resAccented = await read(
    await service.fetch(
      request(`/words/${id}?spelling=${encodeURIComponent(accented)}&inputs=1`),
    ),
  );
  assert.equal(resPlain.ranking_inputs.groups?.length, 1);
  assert.ok(resPlain.layers.length > 0);
  assert.equal(
    JSON.stringify(resPlain.ranking_inputs),
    JSON.stringify(resAccented.ranking_inputs),
  );
  assert.equal(
    JSON.stringify(resPlain.layers),
    JSON.stringify(resAccented.layers),
  );
  assert.equal(
    JSON.stringify(resPlain.scores),
    JSON.stringify(resAccented.scores),
  );
});

test("V1 and V2: GET /virtual-definitions covers every error and status row, omits content, matches W2 score, and handles missing bodies", async () => {
  const nullFrameDef = createEvent(
    authorSeed,
    [],
    "91".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: "vecnu" }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("vecnu", 0),
  );
  const badBodyObj = { invalid: true };
  const badBodyBytes = utf8(canonicalize(utf8(JSON.stringify(badBodyObj))));
  const invalidBodyEnvelope = signHeader(secondAuthorSeed, {
    version: 1,
    issuer: identityFromSeed(secondAuthorSeed),
    previous: [],
    nonce: "92".repeat(16),
    action: {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: "vecnu" }),
      language: "en",
      parents: [],
      origin: "native",
    },
    content: {
      hash: contentHash(badBodyBytes),
      bytes: badBodyBytes.length,
    },
  });
  const unselectedDef = importedPredicateEvent(
    importerSeed,
    "93".repeat(16),
    "vecnu",
    3,
    601,
  );
  const missingSoloWord = "solo";
  const missingSoloDef = createEvent(
    authorSeed,
    [nullFrameDef.envelope.id],
    "94".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: missingSoloWord }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(missingSoloWord, 3, { kind: "cmavo" }),
  );

  const { service, view, heedAuthor } = await createFixture({
    extra: [
      nullFrameDef,
      { envelope: invalidBodyEnvelope, body: badBodyObj },
      unselectedDef,
      { envelope: missingSoloDef.envelope, body: null },
    ],
  });

  const reviewedVecnu = reviewedCarriers.find(
    (c) => c.body.word.spelling === "vecnu",
  )!;
  const vTe = virtualDefinitionId(descriptor(reviewedVecnu.envelope.id, "te"));
  const blessTe = createEvent(
    rootSeed,
    [heedAuthor.envelope.id],
    "95".repeat(16),
    {
      kind: "judgment.set",
      target: vTe,
      value: "bless",
      virtual: descriptor(reviewedVecnu.envelope.id, "te"),
    },
    null,
  );
  assert.equal((await service.fetch(request("/events", blessTe))).status, 201);

  // V1 Row 1: 400 code virtual when missing, malformed, or mismatched.
  for (const badPath of [
    `/virtual-definitions/${vTe}?conversion=te&rule=place-conversion-v1`,
    `/virtual-definitions/${vTe}?base=${reviewedVecnu.envelope.id}&rule=place-conversion-v1`,
    `/virtual-definitions/${vTe}?base=${reviewedVecnu.envelope.id}&conversion=te`,
    `/virtual-definitions/${vTe}?base=bad&conversion=te&rule=place-conversion-v1`,
    `/virtual-definitions/${vTe}?base=${reviewedVecnu.envelope.id}&conversion=zu'e&rule=place-conversion-v1`,
    `/virtual-definitions/${vTe}?base=${reviewedVecnu.envelope.id}&conversion=te&rule=place-conversion-v2`,
    `/virtual-definitions/${vTe}?base=${reviewedVecnu.envelope.id}&conversion=se&rule=place-conversion-v1`,
    `/virtual-definitions/jvv1:short?base=${reviewedVecnu.envelope.id}&conversion=te&rule=place-conversion-v1`,
  ]) {
    const res = await service.fetch(request(badPath));
    assert.equal(res.status, 400, badPath);
    assert.equal((await read(res)).code, "virtual", badPath);
  }

  // V1 Row 2: 404 code missing when base event is not in snapshot.
  const absentBase = "jve1:" + "f".repeat(64);
  const vAbsent = virtualDefinitionId(descriptor(absentBase, "te"));
  const res404 = await service.fetch(
    request(
      `/virtual-definitions/${vAbsent}?base=${absentBase}&conversion=te&rule=place-conversion-v1`,
    ),
  );
  assert.equal(res404.status, 404);
  assert.equal((await read(res404)).code, "missing");

  // V1 Row 3: 422 code invalid_virtual when not definition.publish, invalid body, or valid body lacks conversion.
  const vNotDef = virtualDefinitionId(descriptor(view.envelope.id, "te"));
  const vInvalidBody = virtualDefinitionId(
    descriptor(invalidBodyEnvelope.id, "te"),
  );
  const vNoXe = virtualDefinitionId(
    descriptor(reviewedVecnu.envelope.id, "xe"),
  );
  const vNullFrame = virtualDefinitionId(
    descriptor(nullFrameDef.envelope.id, "se"),
  );
  for (const [vid, base, conv] of [
    [vNotDef, view.envelope.id, "te"],
    [vInvalidBody, invalidBodyEnvelope.id, "te"],
    [vNoXe, reviewedVecnu.envelope.id, "xe"],
    [vNullFrame, nullFrameDef.envelope.id, "se"],
  ] as const) {
    const res = await service.fetch(
      request(
        `/virtual-definitions/${vid}?base=${base}&conversion=${conv}&rule=place-conversion-v1`,
      ),
    );
    assert.equal(res.status, 422, `${base}:${conv}`);
    assert.equal((await read(res)).code, "invalid_virtual", `${base}:${conv}`);
  }

  // V1 Row 4 & V2: 200 VirtualResponse without content, score matches word route.
  const wordIdTeVecnu = wordId({ language: "jbo", spelling: "te vecnu" });
  const wordRes = await read(
    await service.fetch(
      request(
        `/words/${wordIdTeVecnu}?spelling=${encodeURIComponent("te vecnu")}`,
      ),
    ),
  );
  const expectedScore = wordRes.scores.find((s: any) => s.target === vTe);
  assert.ok(expectedScore);

  const okRes = await service.fetch(
    request(
      `/virtual-definitions/${vTe}?base=${reviewedVecnu.envelope.id}&conversion=te&rule=place-conversion-v1`,
    ),
  );
  assert.equal(okRes.status, 200);
  const virtualBody = await read(okRes);
  assert.equal("content" in virtualBody, false);
  assert.equal(virtualBody.id, vTe);
  assert.deepEqual(
    virtualBody.descriptor,
    descriptor(reviewedVecnu.envelope.id, "te"),
  );
  assert.equal(
    virtualBody.base_body,
    reviewedVecnu.envelope.header.content.hash,
  );
  assert.deepEqual(virtualBody.word, { language: "jbo", spelling: "te vecnu" });
  assert.equal(virtualBody.status.eligibility, "eligible");
  assert.equal(
    JSON.stringify(virtualBody.score),
    JSON.stringify(expectedScore),
  );
  assert.deepEqual(virtualBody.calculation, wordRes.calculation);

  // Unselected base on virtual route: 200 with score: null and status unavailable.
  const vUnselected = virtualDefinitionId(
    descriptor(unselectedDef.envelope.id, "te"),
  );
  const unselRes = await read(
    await service.fetch(
      request(
        `/virtual-definitions/${vUnselected}?base=${unselectedDef.envelope.id}&conversion=te&rule=place-conversion-v1`,
      ),
    ),
  );
  assert.equal("content" in unselRes, false);
  assert.equal(unselRes.score, null);
  assert.equal(unselRes.status.eligibility, "unavailable");
  assert.ok(unselRes.status.reasons.includes("not_selected"));
  assert.deepEqual(unselRes.word, { language: "jbo", spelling: "te vecnu" });

  // V2 missing body: 200, word: null, score: null, calculation: null, base_body from header,
  // unchanged when a second definition of the same word with a body is added.
  const vMissingSolo = virtualDefinitionId(
    descriptor(missingSoloDef.envelope.id, "te"),
  );
  const soloBefore = await read(
    await service.fetch(
      request(
        `/virtual-definitions/${vMissingSolo}?base=${missingSoloDef.envelope.id}&conversion=te&rule=place-conversion-v1`,
      ),
    ),
  );
  assert.equal("content" in soloBefore, false);
  assert.equal(soloBefore.word, null);
  assert.equal(soloBefore.score, null);
  assert.equal(soloBefore.calculation, null);
  assert.equal(
    soloBefore.base_body,
    missingSoloDef.envelope.header.content!.hash,
  );
  assert.equal(soloBefore.status.eligibility, "unavailable");
  assert.ok(soloBefore.status.reasons.includes("body_unavailable"));

  const secondSoloWithBody = createEvent(
    secondAuthorSeed,
    [],
    "96".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: missingSoloWord }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(missingSoloWord, 3, {
      kind: "cmavo",
      text: "Second distinct sense of solo.",
    }),
  );
  assert.equal(
    (await service.fetch(request("/events", secondSoloWithBody))).status,
    201,
  );

  const soloAfter = await read(
    await service.fetch(
      request(
        `/virtual-definitions/${vMissingSolo}?base=${missingSoloDef.envelope.id}&conversion=te&rule=place-conversion-v1`,
      ),
    ),
  );
  const { snapshot: _s1, ...restBefore } = soloBefore;
  const { snapshot: _s2, ...restAfter } = soloAfter;
  assert.deepEqual(restAfter, restBefore);
});

test("no word read walks all publications, 16-group bound, CORS Retry-After headers, and snapshot expiry hold on both routes", async () => {
  // Build 17 eligible words sharing short rafsi "bri" to verify the 16-group bound.
  const extraEvents: { envelope: any; body: any }[] = [];
  let prev: string[] = [];
  for (let i = 0; i < 17; i++) {
    const vowel = "aeiou"[i % 5];
    const cons = "bcdfgjklmnprstvxz"[i];
    const sp = `bri${cons}${vowel}`;
    const w = { language: "jbo" as const, spelling: sp };
    const def = createEvent(
      authorSeed,
      prev,
      (200 + i * 2).toString().padStart(32, "0"),
      {
        kind: "definition.publish",
        word: wordId(w),
        language: "en",
        parents: [],
        origin: "native",
      },
      predicateBody(sp, 2),
    );
    const claim = createEvent(
      authorSeed,
      [def.envelope.id],
      (201 + i * 2).toString().padStart(32, "0"),
      {
        kind: "rafsi.publish",
        word: wordId(w),
        assignment: rafsiPairId(wordId(w), "bri"),
        origin: "native",
      },
      { word: w, rafsi: "bri", rationale: [], sources: [], legacy: null },
    );
    prev = [claim.envelope.id];
    extraEvents.push(def, claim);
  }

  const { service } = await createFixture({
    loadReviewed: false,
    extra: extraEvents,
  });
  service.options.corsOrigins = ["https://reader.example"];

  // Count the walks over each publications map from its materialization on.
  let publicationPasses = 0;
  const counted = new WeakMap<object, object>();
  const origEval = (service as any).evaluation.bind(service);
  (service as any).evaluation = async (...args: unknown[]) => {
    const ev = await origEval(...args);
    if (!counted.has(ev.publications))
      counted.set(
        ev.publications,
        new Proxy(ev.publications, {
          ownKeys(target) {
            publicationPasses++;
            return Reflect.ownKeys(target);
          },
        }),
      );
    return { ...ev, publications: counted.get(ev.publications) };
  };
  const later = define(secondAuthorSeed, "aa", "vecnu", 5);
  assert.equal((await service.fetch(request("/events", later))).status, 201);
  assert.equal((await service.fetch(request("/manifest"))).status, 200);
  assert.ok(publicationPasses > 0);

  const selbriId = wordId({ language: "jbo", spelling: "selbri" });
  publicationPasses = 0;
  const wordRes = await service.fetch(
    new Request(
      `http://localhost/api/v1/words/${selbriId}?spelling=selbri&inputs=1`,
      { headers: { origin: "https://reader.example" } },
    ),
  );
  assert.equal(wordRes.status, 200);
  assert.equal(wordRes.headers.get("cache-control"), "no-store");
  assert.equal(
    wordRes.headers.get("access-control-allow-origin"),
    "https://reader.example",
  );
  assert.match(
    wordRes.headers.get("access-control-expose-headers") ?? "",
    /Retry-After/,
  );
  const wordBody = await read(wordRes);
  // The first 16 of the 17 words, by word ID.
  assert.deepEqual(
    wordBody.ranking_inputs.groups.map((group: any) => group.base_word),
    extraEvents
      .filter((event) => event.envelope.header.action.kind === "rafsi.publish")
      .map((event) => event.envelope.header.action.word)
      .sort()
      .slice(0, 16),
  );
  assert.equal(wordBody.virtuals.length, 16);

  const firstRef = wordBody.virtuals[0];
  const virtualRes = await service.fetch(
    new Request(
      `http://localhost/api/v1/virtual-definitions/${firstRef.id}?base=${firstRef.descriptor.base}&conversion=${firstRef.descriptor.conversion}&rule=${firstRef.descriptor.rule}`,
      { headers: { origin: "https://reader.example" } },
    ),
  );
  assert.equal(virtualRes.status, 200);
  assert.equal(virtualRes.headers.get("cache-control"), "no-store");
  assert.equal(
    virtualRes.headers.get("access-control-allow-origin"),
    "https://reader.example",
  );
  assert.match(
    virtualRes.headers.get("access-control-expose-headers") ?? "",
    /Retry-After/,
  );

  // Two ordinary words. The materialization already indexed them.
  for (const spelling of ["vecnu", "briba"]) {
    const response = await service.fetch(request(`/words/${lojban(spelling)}`));
    assert.equal((await read(response)).definitions.length, 1, spelling);
  }
  assert.equal(publicationPasses, 0);

  const expired = "sha256:" + "0".repeat(64);
  for (const expiredPath of [
    `/words/${selbriId}?spelling=selbri&snapshot=${expired}`,
    `/virtual-definitions/${firstRef.id}?base=${firstRef.descriptor.base}&conversion=${firstRef.descriptor.conversion}&rule=${firstRef.descriptor.rule}&snapshot=${expired}`,
  ]) {
    const expRes = await service.fetch(request(expiredPath));
    assert.equal(expRes.status, 410, expiredPath);
    assert.equal((await read(expRes)).code, "snapshot_expired", expiredPath);
  }
});

test("converted reads leave a blocked ranking and keep inputs through a late body", async (t) => {
  const events = new EventEmitter();
  const started = once(events, "started");
  const stopped = once(events, "stopped");
  const wasm = await readFile(new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url));
  let now = 0;
  const runtime = new NodeEvaluationRuntime(wasm, {
    now: () => now,
    rankWorkerFactory() {
      const worker = new Worker(`
        const { parentPort } = require("node:worker_threads");
        parentPort.postMessage({id: 0});
        parentPort.once("message", () => {
          parentPort.postMessage({id: -1});
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        });
      `, { eval: true });
      worker.on("message", ({ id }) => { if (id === -1) events.emit("started"); });
      worker.once("exit", () => events.emit("stopped"));
      return worker;
    },
  });
  t.after(() => runtime.close());
  const { withBody, missingBody } = zeiPair();
  const { service } = await createFixture({
    extra: [withBody, missingBody],
    runtime,
    limits: { rankingBaseBytes: 1 },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const advance = () => {
    now += 1000;
    t.mock.timers.tick(1000);
  };
  const reading = convertedWord(service, "te djan zei ctuca", "&inputs=1");
  await Promise.race([started, reading.then(() => assert.fail("No rank worker started"))]);
  advance();
  const word = await reading;
  assert.equal(word.ranking_failure, "resource_unavailable");
  assert.ok(word.virtuals.length);
  assert.ok(word.ranking_inputs.groups.length);
  assert.equal((await service.fetch(request("/ranking-base"))).status, 503);
  const session = (service as any).sessions.get(word.snapshot + "|" + word.view) as EvaluationSession;
  const rank = session.rankWord;
  const entered = once(events, "entered");
  session.rankWord = (...args) => {
    assert.ok(args[3] instanceof AbortSignal);
    const value = rank(...args);
    events.emit("entered");
    return value;
  };
  const direct = virtualRead(service, withBody.envelope.id, "te");
  await entered;
  advance();
  assert.equal((await direct).ranking_failure, "resource_unavailable");
  assert.ok(await session.checkpoint("during rank"));
  assert.equal((await service.fetch(request("/records"))).status, 200);
  const late = define(secondAuthorSeed, "32", accentedZei, 3, { kind: "lujvo" });
  await service.admitMany([utf8(JSON.stringify(late))]);
  await service.flushMaterialization();
  const manifest = await read(await service.fetch(request("/manifest")));
  assert.notEqual(manifest.snapshot, word.snapshot);
  await stopped;
  assert.equal(session.isAvailable?.(), false);
});

test("converted spellings and place glosses share one ordered search across both adapters", async () => {
  const { service } = await createFixture({
    loadReviewed: false,
    extra: [
      define(authorSeed, "41", "vecnu", 3, { thirdGloss: "seller" }),
      define(secondAuthorSeed, "42", "tervecnu", 2, { kind: "lujvo" }),
    ],
  });
  const manifest = await read(await service.fetch(request("/packages/en")));
  const part = await read(
    await service.fetch(request("/package-parts/" + manifest.parts[0].hash)),
  );
  const entries = part.map(({ spelling, ...row }: any) => ({
    ...row,
    language: "en",
    word: { language: "jbo", spelling },
  }));
  Object.assign(globalThis, {
    location: new URL("http://local.invalid"),
    history: { state: null },
  });
  const { localSearch } = await import("../../../apps/web/src/data/search.ts");
  for (const [query, group] of [
    ["te vecnu", "lojban"],
    ["tervecnu", "lojban"],
    ["te v", "lojban"],
    ["te vec", "lojban"],
    ...["se", "te", "ve", "xe"].flatMap(prefix =>
      [prefix, prefix + " "].map(q => [q, "lojban"] as const),
    ),
    ["seller", "definitions"],
    ["se", "definitions"],
    ["se ", "definitions"],
  ] as const) {
    const path = "/search?language=en&q=" + encodeURIComponent(query) + "&group=" + group;
    const result = await read(await service.fetch(request(path)));
    const local = localSearch(entries, query, undefined, false, {
      conversions: true,
      group,
      packageView: manifest.search_view,
      includeRetired: false,
    });
    const shape = (h: any) => [h.word, h.word_id, h.match, h.definitions, h.derived];
    assert.deepEqual(result.hits.map(shape), local.map(shape), query);
    const hit = result.hits.find((h: any) => h.derived);
    if (group === "lojban" && query.trim().length === 2) {
      assert.equal(hit, undefined, query);
      continue;
    }
    assert.equal(hit?.word.spelling, "te vecnu", query);
    assert.equal(hit.preview, undefined);
    assert.equal(hit.derived.base_word.spelling, "vecnu");
    if (query === "tervecnu") assert.equal(result.hits[0].word.spelling, "tervecnu");
  }
});

test("conversion groups keep base identity and cursor context", async () => {
  const extras = ["vecnu", "Vecnu", "vecnu."].map((spelling, i) =>
    define(new Uint8Array(32).fill(100 + i), String(51 + i), spelling, 3),
  );
  const { service } = await createFixture({ loadReviewed: false, extra: extras });
  const path = "/search?q=te%20Vecnu&language=en&group=lojban";
  const whole = await read(await service.fetch(request(path)));
  const derived = whole.hits.filter((h: any) => h.derived);
  assert.equal(derived.length, 3);
  for (const hit of derived) {
    assert.equal(hit.word.spelling, "te " + hit.derived.base_word.spelling);
    const w = await convertedWord(service, hit.word.spelling);
    assert.equal(hit.definition_count, w.definitions.length + w.virtuals.length);
    assert.ok(
      w.virtuals.some((v: any) => v.base_word.spelling === hit.derived.base_word.spelling),
    );
  }
  const first = await read(await service.fetch(request(path + "&limit=1")));
  const next = path + "&after=" + first.next;
  const rest = await read(await service.fetch(request(next)));
  assert.deepEqual([...first.hits, ...rest.hits], whole.hits);
});

test("a stored canonical headword wins the single row", async () => {
  const base = define(authorSeed, "61", "vecnu", 3);
  const stored = define(secondAuthorSeed, "62", "te vecnu", 2);
  const { service } = await createFixture({ loadReviewed: false, extra: [base, stored] });
  const path = "/search?q=te%20vecnu&language=en&group=lojban";
  const { hits } = await read(await service.fetch(request(path)));
  assert.equal(hits.filter((h: any) => h.word.spelling === "te vecnu").length, 1);
  assert.deepEqual(hits[0].definitions, [stored.envelope.id]);
  assert.equal(hits[0].derived, undefined);
  const gloss = await read(await service.fetch(request("/search?q=p3-vecnu&language=en&group=definitions")));
  const derived = gloss.hits.find((h: any) => h.derived);
  assert.equal(derived.word_id, hits[0].word_id);
  assert.equal(derived.definition_count, 2);
  assert.equal(hits[0].definition_count, 2);
});

test("a converted hit uses the same accented base as its link", async () => {
  const a = define(authorSeed, "71", plainZei, 3, { kind: "lujvo" });
  const b = define(secondAuthorSeed, "72", accentedZei, 3, { kind: "lujvo" });
  const { service } = await createFixture({ loadReviewed: false, extra: [a, b] });
  const { hits } = await read(
    await service.fetch(
      request("/search?language=en&group=lojban&q=" + encodeURIComponent("te " + accentedZei)),
    ),
  );
  const converted = hits.filter((h: any) => h.derived);
  assert.equal(converted.length, 1);
  const spelling = a.envelope.id < b.envelope.id ? plainZei : accentedZei;
  assert.equal(converted[0].word.spelling, "te " + spelling);
  assert.equal(converted[0].derived.base_word.spelling, spelling);
});

test("selkla finds each eligible claim once and leaves withheld bases out", async () => {
  const extra = ["klama", "klani", "klaku"].flatMap((spelling, i) => {
    const seed = new Uint8Array(32).fill(90 + i);
    const base = define(seed, "81", spelling, 2);
    const word = { language: "jbo" as const, spelling };
    const claim = createEvent(seed, [base.envelope.id], "82".repeat(16), {
      kind: "rafsi.publish", word: wordId(word), assignment: rafsiPairId(wordId(word), "kla"), origin: "native",
    }, { word, rafsi: "kla", rationale: [], sources: [], legacy: null });
    return [base, claim];
  });
  const refusedBodies = new Set([extra[4].envelope.header.content!.hash]);
  const { service } = await createFixture({ loadReviewed: false, extra, refusedBodies });
  const path = "/search?language=en&q=selkla&group=lojban&limit=1";
  const first = await read(await service.fetch(request(path)));
  assert.ok(first.next);
  const last = await read(await service.fetch(request(path + "&after=" + first.next)));
  assert.equal(last.next, null);
  assert.deepEqual([...first.hits, ...last.hits].map(h => h.word.spelling).sort(), ["se klama", "se klani"]);
  const other = await read(await service.fetch(request("/search?q=selkla&language=fr")));
  assert.deepEqual(other.hits, []);
  const hidden = await read(await service.fetch(request("/search?q=se%20klaku&language=en&retired=1")));
  assert.deepEqual(hidden.hits, []);
});
