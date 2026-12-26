import { test, before, afterEach } from "node:test";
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
import { DictionaryService, type ServiceOptions } from "../src/service.ts";
import type { EvaluationSession } from "../src/evaluation.ts";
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
                  text: `p${index + 1}-${spelling}`,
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

async function createFixture(
  options: {
    loadReviewed?: boolean;
    importSets?: { importer: string; selection: string; source: string }[];
    extra?: { envelope: any; body: any }[];
    selections?: string[][];
    limits?: ServiceOptions["limits"];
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
  const aliasWord = { language: "jbo" as const, spelling: "terbajra" };
  const storedAlias = createEvent(
    authorSeed,
    [],
    "21".repeat(16),
    {
      kind: "definition.publish",
      word: wordId(aliasWord),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("terbajra", 3, { kind: "lujvo" }),
  );
  const { service, heedAuthor } = await createFixture({ extra: [storedAlias] });
  const baseBajra = reviewedCarriers.find(
    (c) => c.body.word.spelling === "bajra",
  )!;
  const baseWordId = wordId({ language: "jbo", spelling: "bajra" });
  const baseBefore = await read(
    await service.fetch(request(`/words/${baseWordId}`)),
  );

  const aliasId = wordId(aliasWord);
  const before = await read(
    await service.fetch(request(`/words/${aliasId}?spelling=terbajra`)),
  );
  assert.deepEqual(before.definitions, [storedAlias.envelope.id]);
  const virtualId = virtualDefinitionId(
    descriptor(baseBajra.envelope.id, "te"),
  );
  assert.deepEqual(
    before.virtuals.map((v: any) => v.id),
    [virtualId],
  );
  assert.deepEqual(
    new Set(before.layers.flat()),
    new Set([storedAlias.envelope.id, virtualId]),
  );

  const blessVirtual = createEvent(
    rootSeed,
    [heedAuthor.envelope.id],
    "22".repeat(16),
    {
      kind: "judgment.set",
      target: virtualId,
      value: "bless",
      virtual: descriptor(baseBajra.envelope.id, "te"),
    },
    null,
  );
  const postRes = await service.fetch(request("/events", blessVirtual));
  assert.equal(postRes.status, 201);

  const after = await read(
    await service.fetch(request(`/words/${aliasId}?spelling=terbajra`)),
  );
  assert.deepEqual(after.layers, [[virtualId], [storedAlias.envelope.id]]);

  const baseAfter = await read(
    await service.fetch(request(`/words/${baseWordId}`)),
  );
  assert.deepEqual(baseAfter.scores, baseBefore.scores);
});

test("W5: base-state table rows (active, deprecated, conflicted, missing body, not selected) and accent-preserving missing body", async () => {
  // Use base word "djan zei ctuca" / "dján zei ctuca" (same wordId).
  const plainZei = "djan zei ctuca";
  const accentedZei = "dj\u00e1n zei ctuca";
  const zeiWordId = wordId({ language: "jbo", spelling: plainZei });
  assert.equal(wordId({ language: "jbo", spelling: accentedZei }), zeiWordId);

  const activeDef = createEvent(
    authorSeed,
    [],
    "31".repeat(16),
    {
      kind: "definition.publish",
      word: zeiWordId,
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(plainZei, 3, { kind: "lujvo" }),
  );
  const missingBodyDef = createEvent(
    secondAuthorSeed,
    [],
    "32".repeat(16),
    {
      kind: "definition.publish",
      word: zeiWordId,
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(accentedZei, 3, { kind: "lujvo" }),
  );

  const depSeed = new Uint8Array(32).fill(55);
  const deprecatedDef = createEvent(
    depSeed,
    [],
    "33".repeat(16),
    {
      kind: "definition.publish",
      word: zeiWordId,
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(plainZei, 3, { kind: "lujvo", text: "Deprecated sense." }),
  );
  const deprecateStatus = createEvent(
    depSeed,
    [deprecatedDef.envelope.id],
    "34".repeat(16),
    {
      kind: "status.set",
      target: deprecatedDef.envelope.id,
      value: "deprecated",
    },
    null,
  );

  const confSeed = new Uint8Array(32).fill(56);
  const conflictedDef = createEvent(
    confSeed,
    [],
    "35".repeat(16),
    {
      kind: "definition.publish",
      word: zeiWordId,
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(plainZei, 3, { kind: "lujvo", text: "Conflicted sense." }),
  );
  const confStatusA = createEvent(
    confSeed,
    [conflictedDef.envelope.id],
    "36".repeat(16),
    {
      kind: "status.set",
      target: conflictedDef.envelope.id,
      value: "active",
    },
    null,
  );
  const confStatusB = createEvent(
    confSeed,
    [conflictedDef.envelope.id],
    "37".repeat(16),
    {
      kind: "status.set",
      target: conflictedDef.envelope.id,
      value: "deprecated",
    },
    null,
  );

  const unselectedDef = importedPredicateEvent(
    importerSeed,
    "38".repeat(16),
    plainZei,
    3,
    501,
  );

  // Also a separate word whose ONLY definition has no body -> no group.
  const onlyMissingWord = "bob zei ctuca";
  const onlyMissingDef = createEvent(
    authorSeed,
    [activeDef.envelope.id],
    "39".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: onlyMissingWord }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(onlyMissingWord, 3, { kind: "lujvo" }),
  );

  const { service, view } = await createFixture({
    loadReviewed: false,
    extra: [
      activeDef,
      { envelope: missingBodyDef.envelope, body: null },
      deprecatedDef,
      deprecateStatus,
      conflictedDef,
      confStatusA,
      confStatusB,
      unselectedDef,
      { envelope: onlyMissingDef.envelope, body: null },
    ],
  });

  const vActive = virtualDefinitionId(descriptor(activeDef.envelope.id, "te"));
  const vMissing = virtualDefinitionId(
    descriptor(missingBodyDef.envelope.id, "te"),
  );
  const vDeprecated = virtualDefinitionId(
    descriptor(deprecatedDef.envelope.id, "te"),
  );
  const vConflicted = virtualDefinitionId(
    descriptor(conflictedDef.envelope.id, "te"),
  );
  const vUnselected = virtualDefinitionId(
    descriptor(unselectedDef.envelope.id, "te"),
  );

  const targetId = wordId({ language: "jbo", spelling: "te djan zei ctuca" });
  const plainRes = await read(
    await service.fetch(
      request(
        `/words/${targetId}?spelling=${encodeURIComponent("te djan zei ctuca")}`,
      ),
    ),
  );
  const expectedVirtualIds = [
    vActive,
    vMissing,
    vDeprecated,
    vConflicted,
  ].sort();
  assert.deepEqual(
    plainRes.virtuals.map((v: any) => v.id),
    expectedVirtualIds,
  );
  assert.deepEqual(
    plainRes.virtual_statuses.map((s: any) => s.id),
    expectedVirtualIds,
  );
  assert.equal(plainRes.definitions.includes(vUnselected), false);
  assert.equal(
    plainRes.virtuals.some((v: any) => v.id === vUnselected),
    false,
  );
  assert.equal(
    plainRes.scores.some((s: any) => s.target === vUnselected),
    false,
  );
  assert.equal(plainRes.unavailable_scores.includes(vUnselected), false);

  assert.deepEqual(plainRes.layers, [[vActive], [vDeprecated]]);
  assert.deepEqual(
    plainRes.scores.map((s: any) => [s.target, s.status]),
    [
      [vActive, "active"],
      [vDeprecated, "deprecated"],
    ].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
  );
  assert.deepEqual(plainRes.unavailable_scores, [vMissing, vConflicted].sort());

  const byRef = Object.fromEntries(
    plainRes.virtuals.map((v: any) => [v.id, v]),
  );
  const byStatus = Object.fromEntries(
    plainRes.virtual_statuses.map((s: any) => [s.id, s]),
  );

  assert.deepEqual(byRef[vActive].word, {
    language: "jbo",
    spelling: "te djan zei ctuca",
  });
  assert.deepEqual(byRef[vActive].base_word, {
    language: "jbo",
    spelling: "djan zei ctuca",
  });
  assert.equal(byStatus[vActive].eligibility, "eligible");

  assert.equal(byStatus[vDeprecated].eligibility, "inactive");
  assert.equal(byStatus[vDeprecated].base_status.state, "deprecated");

  assert.equal(byStatus[vConflicted].eligibility, "unavailable");
  assert.equal(byStatus[vConflicted].base_status.state, "conflicted");

  // Missing body rule: word and base_word are both null, base_body is header.content.hash.
  assert.equal(byRef[vMissing].word, null);
  assert.equal(byRef[vMissing].base_word, null);
  assert.equal(
    byRef[vMissing].base_body,
    missingBodyDef.envelope.header.content!.hash,
  );
  assert.equal(byStatus[vMissing].eligibility, "unavailable");
  assert.ok(byStatus[vMissing].reasons.includes("body_unavailable"));
  assert.equal(byStatus[vMissing].base_status.state, "active");

  // The virtual route gives the same word and status for each of them.
  for (const reference of plainRes.virtuals) {
    const { base, conversion, rule } = reference.descriptor;
    const direct = await read(
      await service.fetch(
        request(
          `/virtual-definitions/${reference.id}?base=${base}&conversion=${conversion}&rule=${rule}`,
        ),
      ),
    );
    assert.deepEqual(direct.word, reference.word);
    assert.equal(direct.base_body, reference.base_body);
    assert.deepEqual(direct.status, byStatus[reference.id]);
    assert.deepEqual(
      direct.score,
      plainRes.scores.find((s: any) => s.target === reference.id) ?? null,
    );
  }

  // Request with accented "te dján zei ctuca" gives identical references.
  const accentedRes = await read(
    await service.fetch(
      request(
        `/words/${targetId}?spelling=${encodeURIComponent("te dj\u00e1n zei ctuca")}`,
      ),
    ),
  );
  assert.deepEqual(accentedRes.virtuals, plainRes.virtuals);
  assert.deepEqual(accentedRes.virtual_statuses, plainRes.virtual_statuses);

  // Base word with ONLY a missing-body definition creates no group.
  const onlyMissingTargetId = wordId({
    language: "jbo",
    spelling: "te bob zei ctuca",
  });
  const onlyMissingRes = await read(
    await service.fetch(
      request(
        `/words/${onlyMissingTargetId}?spelling=${encodeURIComponent("te bob zei ctuca")}`,
      ),
    ),
  );
  assert.deepEqual(onlyMissingRes.virtuals, []);
  assert.deepEqual(onlyMissingRes.virtual_statuses, []);
  assert.deepEqual(onlyMissingRes.unavailable_scores, []);

  // Fallback without ranking session puts every virtual and stored target in unavailable_scores.
  const sessions = (
    service as unknown as {
      sessions: Map<string, EvaluationSession>;
      retiredSessions: Set<string>;
    }
  ).sessions;
  const retired = (service as unknown as { retiredSessions: Set<string> })
    .retiredSessions;
  const sessionKey = `${plainRes.snapshot}|${view.envelope.id}`;
  const live = sessions.get(sessionKey)!;
  sessions.delete(sessionKey);
  retired.add(sessionKey);
  try {
    const fallback = await read(
      await service.fetch(
        request(
          `/words/${targetId}?spelling=${encodeURIComponent("te djan zei ctuca")}`,
        ),
      ),
    );
    assert.equal(fallback.calculation, null);
    assert.deepEqual(fallback.scores, []);
    assert.deepEqual(fallback.layers, []);
    assert.deepEqual(fallback.unavailable_scores, expectedVirtualIds);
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
  assert.equal(afterDeprecate.ranking_inputs.groups, undefined);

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
  const plainZei = "djan zei ctuca";
  const accentedZei = "dj\u00e1n zei ctuca";
  const zeiWordId = wordId({ language: "jbo", spelling: plainZei });
  const zeiWithBody = createEvent(
    authorSeed,
    [],
    "61".repeat(16),
    {
      kind: "definition.publish",
      word: zeiWordId,
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(plainZei, 3, { kind: "lujvo" }),
  );
  const zeiMissingBody = createEvent(
    secondAuthorSeed,
    [],
    "62".repeat(16),
    {
      kind: "definition.publish",
      word: zeiWordId,
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody(accentedZei, 3, { kind: "lujvo" }),
  );
  const { service, view } = await createFixture({
    extra: [zeiWithBody, { envelope: zeiMissingBody.envelope, body: null }],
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
          virtualDefinitionId(
            descriptor(zeiMissingBody.envelope.id, conversion),
          ),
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

test("W9: ranking_inputs of an alias word ranks byte-identically in PersonalRanker to the response", async () => {
  const aliasWord = { language: "jbo" as const, spelling: "terbajra" };
  const aliasId = wordId(aliasWord);
  const canonicalId = wordId({ language: "jbo", spelling: "te bajra" });
  const storedAlias = createEvent(
    authorSeed,
    [],
    "71".repeat(16),
    {
      kind: "definition.publish",
      word: aliasId,
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("terbajra", 3, { kind: "lujvo" }),
  );
  const { service, heedAuthor } = await createFixture({ extra: [storedAlias] });
  const baseBajra = reviewedCarriers.find(
    (c) => c.body.word.spelling === "bajra",
  )!;
  const virtualId = virtualDefinitionId(
    descriptor(baseBajra.envelope.id, "te"),
  );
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
      target: virtualId,
      value: "bless",
      virtual: descriptor(baseBajra.envelope.id, "te"),
    },
    null,
  );
  const storedBless = createEvent(
    authorSeed,
    [storedAlias.envelope.id],
    "74".repeat(16),
    {
      kind: "judgment.set",
      target: storedAlias.envelope.id,
      value: "bless",
    },
    null,
  );
  for (const ev of [contextRule, virtualBless, storedBless]) {
    assert.equal((await service.fetch(request("/events", ev))).status, 201);
  }

  const wordRes = await read(
    await service.fetch(
      request(`/words/${aliasId}?spelling=terbajra&inputs=1&reviewers=1`),
    ),
  );
  assert.equal(wordRes.ranking_inputs.groups?.length, 1);
  assert.ok(wordRes.layers.flat().includes(virtualId));
  const baseRes = await read(await service.fetch(request("/ranking-base")));
  const ranker = createPersonalRanker(baseRes.base);
  try {
    const local = ranker.rank(aliasId, wordRes.ranking_inputs, undefined, 64);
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
  const capVecnuDef = createEvent(
    authorSeed,
    [],
    "81".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: "Vecnu" }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("Vecnu", 3),
  );
  const w10a = await createFixture({
    loadReviewed: false,
    extra: [capVecnuDef],
  });
  const seCapId = wordId({ language: "jbo", spelling: "se Vecnu" });
  const resCap = await read(
    await w10a.service.fetch(
      request(
        `/words/${seCapId}?spelling=${encodeURIComponent("se Vecnu")}&inputs=1`,
      ),
    ),
  );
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
  const dotVecnuDef = createEvent(
    authorSeed,
    [],
    "82".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: "vecnu." }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("vecnu.", 3),
  );
  const w10b = await createFixture({
    loadReviewed: false,
    extra: [dotVecnuDef],
  });
  const seDotId = wordId({ language: "jbo", spelling: "se vecnu." });
  const resDot = await read(
    await w10b.service.fetch(
      request(
        `/words/${seDotId}?spelling=${encodeURIComponent("se vecnu.")}&inputs=1`,
      ),
    ),
  );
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
  const lowVecnuDef = createEvent(
    secondAuthorSeed,
    [],
    "83".repeat(16),
    {
      kind: "definition.publish",
      word: wordId({ language: "jbo", spelling: "vecnu" }),
      language: "en",
      parents: [],
      origin: "native",
    },
    predicateBody("vecnu", 3),
  );
  assert.equal(
    (await w10a.service.fetch(request("/events", lowVecnuDef))).status,
    201,
  );
  const bothCap = await read(
    await w10a.service.fetch(
      request(
        `/words/${seCapId}?spelling=${encodeURIComponent("se Vecnu")}&inputs=1`,
      ),
    ),
  );
  assert.equal(bothCap.ranking_inputs.groups.length, 2);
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

  const seLowId = wordId({ language: "jbo", spelling: "se vecnu" });
  const onlyLow = await read(
    await w10a.service.fetch(
      request(
        `/words/${seLowId}?spelling=${encodeURIComponent("se vecnu")}&inputs=1`,
      ),
    ),
  );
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

test("single pass over publications, 16-group bound, CORS Retry-After headers, and snapshot expiry hold on both routes", async () => {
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

  // Warm package materialization first so the counter measures the word request itself.
  assert.equal((await service.fetch(request("/manifest"))).status, 200);

  // Instrument evaluation() once to count passes over evaluation.publications.
  let publicationPasses = 0;
  const origEval = (service as any).evaluation.bind(service);
  (service as any).evaluation = async (...args: unknown[]) => {
    const ev = await origEval(...args);
    const pubs = new Proxy(ev.publications, {
      ownKeys(target) {
        publicationPasses++;
        return Reflect.ownKeys(target);
      },
    });
    return { ...ev, publications: pubs };
  };

  const selbriId = wordId({ language: "jbo", spelling: "selbri" });
  publicationPasses = 0;
  const wordRes = await service.fetch(
    new Request(
      `http://localhost/api/v1/words/${selbriId}?spelling=selbri&inputs=1`,
      { headers: { origin: "https://reader.example" } },
    ),
  );
  assert.equal(wordRes.status, 200);
  assert.equal(publicationPasses, 1);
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
  assert.equal(wordBody.ranking_inputs.groups.length, 16);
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
