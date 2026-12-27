import assert from "node:assert/strict";
import { test, before, afterEach } from "node:test";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  initializeCore,
  identityFromSeed,
  createEvent,
  wordId,
  rafsiPairId,
  signHeader,
  contentHash,
  canonicalize,
  utf8,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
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

const seed = new Uint8Array(32).fill(23);
const importSeed = new Uint8Array(32).fill(24);
const request = (path: string) => new Request(`http://localhost/api/v1${path}`);
const cases = new Set<string>();
const coordinators = new Set<SqliteCoordinator>();
afterEach(async () => {
  for (const coordinator of coordinators) coordinator.close();
  coordinators.clear();
  for (const directory of cases)
    await rm(directory, { recursive: true, force: true });
  cases.clear();
});
async function instance() {
  await mkdir(process.env.JVC_TEST_ROOT ?? tmpdir(), { recursive: true });
  const directory = await mkdtemp(
    join(process.env.JVC_TEST_ROOT ?? tmpdir(), "jvc-rafsi-gate-"),
  );
  cases.add(directory);
  const objects = new FileObjectStore(join(directory, "objects"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
    16,
  );
  coordinators.add(coordinator);
  const options = {
    serverId: "test-node",
    policyUrl: "https://example.invalid/policy",
  };
  return { objects, coordinator, options };
}

const word = { language: "jbo" as const, spelling: "bangu" };
const definitionBody = {
  word,
  language: "en",
  text: [["language token entry"]],
  frame: null,
  operands: [],
  glosses: [{ language: "en", text: "language", sense: null }],
  notes: [],
  etymology: { text: [], formation: null, compound: null },
  examples: [],
  classification: { kind: "gismu", selmaho: [] },
  labels: [],
  sources: [],
  license: {
    expression: "CC0-1.0",
    url: null,
    attribution: "Synthetic rafsi gate fixture",
  },
  legacy: null,
};
const claimBody = {
  word,
  rafsi: "ban",
  rationale: [["fixture"]],
  sources: [],
  legacy: null,
};
// A valid imported claim of the same pair. The view selects no imports, so
// the evaluation marks it not_selected.
const importClaimBody = {
  word,
  rafsi: "ban",
  rationale: [["Imported rafsi evidence."]],
  sources: [],
  legacy: {
    source: "https://dictionary.example",
    snapshot:
      "sha256:" + "0".repeat(64),
    extraction: "x-v1",
    record: { id: 11, kind: "definition" },
    locator: "definitions/definitionid=11/official_rafsi",
    original: { valsiword: "bangu", official_rafsi: "ban" },
    attribution: {
      author: null,
      editor: null,
      author_account: null,
      dates: {},
    },
    conversion: {
      method: "literal",
      tool: "t",
      version: "1",
      model: null,
      review: "unreviewed",
      mappings: [],
      warnings: [],
    },
    limitations: [],
  },
};

test("an unselected import does not return a retired rafsi to search", async () => {
  const { objects, coordinator, options } = await instance();
  const wid = wordId(word);
  const pair = rafsiPairId(wid, "ban");
  const definition = createEvent(
    seed,
    [],
    "1".repeat(32),
    {
      kind: "definition.publish",
      word: wid,
      language: "en",
      parents: [],
      origin: "native",
    },
    definitionBody,
  );
  const claim = createEvent(
    seed,
    [],
    "2".repeat(32),
    { kind: "rafsi.publish", word: wid, assignment: pair, origin: "native" },
    claimBody,
  );
  const view = createEvent(
    seed,
    [],
    "3".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "No imports",
      description: [],
      roots: [
        { identity: identityFromSeed(seed), q: { numerator: 1, denominator: 1 } },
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
  const service = new DictionaryService(objects, coordinator, {
    ...options,
    selectedView: view.envelope.id,
  });
  await service.admitMany(
    [definition, claim, view].map((value) => utf8(JSON.stringify(value))),
  );
  const retire = createEvent(
    seed,
    [view.envelope.id],
    "4".repeat(32),
    { kind: "status.set", target: claim.envelope.id, value: "deprecated" },
    null,
  );
  await service.admitMany([utf8(JSON.stringify(retire))]);

  const previewRafsi = async () => {
    const response = await service.fetch(
      request("/search?q=language&language=en"),
    );
    const body: any = await response.json();
    assert.equal(body.hits.length, 1);
    return body.hits[0].preview.rafsi;
  };
  const assignmentStatus = async () => {
    const response = await service.fetch(request(`/words/${wid}`));
    const body: any = await response.json();
    const assignment = body.assignments.find((a: any) => a.id === pair);
    return assignment?.status;
  };

  // The retired claim makes the pair inactive: search hides the rafsi.
  assert.deepEqual(await previewRafsi(), []);
  assert.equal(await assignmentStatus(), "inactive");

  // An import the view does not select changes nothing.
  const importClaim = createEvent(
    importSeed,
    [view.envelope.id],
    "5".repeat(32),
    { kind: "rafsi.publish", word: wid, assignment: pair, origin: "import" },
    importClaimBody,
  );
  await service.admitMany([utf8(JSON.stringify(importClaim))]);
  assert.deepEqual(await previewRafsi(), []);
  assert.equal(await assignmentStatus(), "inactive");
  coordinator.close();
});

test("a stranger's invalid body does not return a retired rafsi to search", async () => {
  const { objects, coordinator, options } = await instance();
  const wid = wordId(word);
  const pair = rafsiPairId(wid, "ban");
  const definition = createEvent(
    seed,
    [],
    "1".repeat(32),
    {
      kind: "definition.publish",
      word: wid,
      language: "en",
      parents: [],
      origin: "native",
    },
    definitionBody,
  );
  const claim = createEvent(
    seed,
    [],
    "2".repeat(32),
    { kind: "rafsi.publish", word: wid, assignment: pair, origin: "native" },
    claimBody,
  );
  const view = createEvent(
    seed,
    [],
    "3".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "No imports",
      description: [],
      roots: [
        { identity: identityFromSeed(seed), q: { numerator: 1, denominator: 1 } },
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
  const service = new DictionaryService(objects, coordinator, {
    ...options,
    selectedView: view.envelope.id,
  });
  await service.admitMany(
    [definition, claim, view].map((value) => utf8(JSON.stringify(value))),
  );
  const retire = createEvent(
    seed,
    [view.envelope.id],
    "4".repeat(32),
    { kind: "status.set", target: claim.envelope.id, value: "deprecated" },
    null,
  );
  await service.admitMany([utf8(JSON.stringify(retire))]);

  const previewRafsi = async () => {
    const response = await service.fetch(
      request("/search?q=language&language=en"),
    );
    const body: any = await response.json();
    assert.equal(body.hits.length, 1);
    return body.hits[0].preview.rafsi;
  };
  const assignmentStatus = async () => {
    const response = await service.fetch(request(`/words/${wid}`));
    const body: any = await response.json();
    const assignment = body.assignments.find((a: any) => a.id === pair);
    return assignment?.status;
  };
  assert.deepEqual(await previewRafsi(), []);
  assert.equal(await assignmentStatus(), "inactive");

  // A stranger signs a same-word claim header but supplies a body naming
  // another word. The hash authenticates those exact bytes, so the body is
  // invalid forever. It decides nothing: the retired pair stays inactive.
  const strangerSeed = new Uint8Array(32).fill(25);
  const badBody = { ...claimBody, word: { language: "jbo", spelling: "blanu" } };
  const badBytes = utf8(canonicalize(utf8(JSON.stringify(badBody))));
  const badEnvelope = signHeader(strangerSeed, {
    version: 1,
    issuer: identityFromSeed(strangerSeed),
    previous: [view.envelope.id],
    nonce: "6".repeat(32),
    action: { kind: "rafsi.publish", word: wid, assignment: pair, origin: "native" },
    content: { hash: contentHash(badBytes), bytes: badBytes.length },
  });
  await service.admitMany([
    utf8(JSON.stringify({ envelope: badEnvelope, body: badBody })),
  ]);
  assert.deepEqual(await previewRafsi(), []);
  assert.equal(await assignmentStatus(), "inactive");
  coordinator.close();
});
