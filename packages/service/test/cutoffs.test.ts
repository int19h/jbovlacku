import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEvent,
  identityFromSeed,
  initializeCore,
  rafsiPairId,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import type { CheckpointStore } from "../src/checkpoint.ts";
import { FileCheckpointStore } from "../../../apps/server/src/checkpoint.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";

let id: string;
let pair: string;
before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
  id = wordId(word);
  pair = rafsiPairId(id, "ban");
});

type Signed = { envelope: { id: string }; body: unknown };
const word = { language: "jbo" as const, spelling: "bangu" };
const outside = "outside_retained_history";
/** A list of a word answer: its definitions, then its rafsi claims. */
const named = (definitions: string[], rafsi: string[] = []) => ({
  definitions,
  rafsi,
});

let nonce = 0;
/** A disposable key. Each record follows the last one unless parents are given. */
class Key {
  readonly identity: string;
  private last: string[] = [];
  constructor(readonly seed: Uint8Array) {
    this.identity = identityFromSeed(seed);
  }
  sign(
    action: Record<string, unknown>,
    body: unknown = null,
    previous = this.last,
  ) {
    const event = createEvent(
      this.seed,
      [...previous].sort(),
      (++nonce).toString(16).padStart(32, "0"),
      action,
      body,
    ) as Signed;
    this.last = [event.envelope.id];
    return event;
  }
  define(text: string, previous?: string[]) {
    return this.sign(
      {
        kind: "definition.publish",
        word: id,
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word,
        language: "en",
        text: [[text]],
        classification: { kind: "gismu" },
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
        },
      },
      previous,
    );
  }
  claim(previous?: string[]) {
    return this.sign(
      { kind: "rafsi.publish", word: id, assignment: pair, origin: "native" },
      { word, rafsi: "ban", rationale: [], sources: [], legacy: null },
      previous,
    );
  }
  notice(safe: string[] = [], previous?: string[]) {
    return this.sign({ kind: "identity.compromise", safe }, null, previous);
  }
}
const key = (n: number) => new Key(new Uint8Array(32).fill(n));
const view = () =>
  key(200).sign(
    { kind: "view.publish", parents: [] },
    {
      name: "Cutoff test view",
      description: [],
      roots: [
        { identity: key(2).identity, q: { numerator: 1, denominator: 1 } },
      ],
      rafsi_threshold: { numerator: 1, denominator: 1 },
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation: "simple-routes-shun-v1",
      work: 10000,
      import_sets: [],
      account_witnesses: [],
      account_authority: false,
      notes: [],
    },
  );
const ids = (...events: Signed[]) => events.map((e) => e.envelope.id).sort();

async function withService(
  run: (
    open: () => DictionaryService,
    send: (service: DictionaryService, ...events: Signed[]) => Promise<void>,
    restored: () => number,
  ) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "cutoffs-"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
  );
  const objects = new FileObjectStore(join(directory, "objects"));
  const files = new FileCheckpointStore(
    join(directory, "evaluation-cache"),
    coordinator,
  );
  const selected = view();
  let restored = 0;
  const checkpoints: CheckpointStore = {
    latestBinding: () => files.latestBinding(),
    save: (binding, payload) => files.save(binding, payload),
    load: async (binding) => {
      const payload = await files.load(binding);
      if (payload) restored++;
      return payload;
    },
  };
  try {
    await run(
      () =>
        new DictionaryService(objects, coordinator, {
          serverId: "cutoff-node",
          policyUrl: "https://example.invalid/policy",
          selectedView: selected.envelope.id,
          asyncMaterialization: true,
          coreVersion: "cutoff-core:1",
          checkpoints,
          checkpointIntervalMs: 0,
        }),
      async (service, ...events) => {
        await service.admitMany(
          [selected, ...events].map((e) => utf8(JSON.stringify(e))),
        );
        await service.flushMaterialization();
      },
      () => restored,
    );
  } finally {
    coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const read = async (service: DictionaryService, path: string): Promise<any> => {
  const response = await service.fetch(
    new Request(`https://cutoff.test/api/v1${path}`),
  );
  assert.equal(response.status, 200, `${path}: ${response.status}`);
  return response.json();
};
const answer = (service: DictionaryService) => read(service, `/words/${id}`);
/** The records that the ranking inputs keep as context, and whether each counts. */
const context = async (service: DictionaryService) =>
  new Map<string, boolean>(
    (
      await read(service, `/words/${id}?inputs=1`)
    ).ranking_inputs.publications.map((item: any) => [item.id, item.effective]),
  );
/** No ordinary list of a word answer names these records. */
const unlisted = (word: any, ...events: string[]) => {
  const { definitions, rafsi, assignments, statuses, scores, layers } = word;
  const lists = JSON.stringify([
    [definitions, rafsi, assignments],
    [statuses, scores, layers],
  ]);
  for (const event of events) assert.ok(!lists.includes(event), event);
};
const receipt = (service: DictionaryService, event: Signed) =>
  read(service, `/receipts/${event.envelope.id}`);
const activity = async (service: DictionaryService, who: Key) =>
  new Map<string, any>(
    (await read(service, `/identities/${who.identity}/activity`)).items.map(
      (item: any) => [item.id, item],
    ),
  );

test("a word answer names its cut-off records, keeps the others, and does not change after a restart from a checkpoint", () =>
  withService(async (open, send, restored) => {
    const [a, b, c, e] = [key(1), key(2), key(3), key(4)];
    const definition = a.define("A language.");
    const claim = c.claim();
    const other = e.define("A tongue.");
    const otherClaim = e.claim();
    const vote = b.sign({
      kind: "judgment.set",
      target: definition.envelope.id,
      value: "bless",
    });
    const pairVote = b.sign({
      kind: "judgment.set",
      target: pair,
      value: "bless",
    });
    const service = open();
    await send(service, definition, claim, vote, pairVote, other, otherClaim);
    const before = await answer(service);
    assert.deepEqual(before[outside], named([]));
    assert.deepEqual(before.cutoff_pending, named([]));
    assert.deepEqual(before.definitions, ids(definition, other));

    await send(service, a.notice(), c.notice());
    const check = async (current: DictionaryService) => {
      const after = await answer(current);
      assert.deepEqual(after[outside], named(ids(definition), ids(claim)));
      assert.deepEqual(after.definitions, ids(other));
      assert.deepEqual(after.rafsi, ids(otherClaim));
      assert.deepEqual(after.assignments, [
        { id: pair, status: "eligible", claims: ids(otherClaim) },
      ]);
      unlisted(after, ...ids(definition, claim));
      const inputs = await context(current);
      for (const event of ids(definition, claim))
        assert.equal(inputs.get(event), false);
      for (const event of ids(other, otherClaim))
        assert.equal(inputs.get(event), true);
      for (const event of [definition, claim]) {
        const state = await receipt(current, event);
        assert.equal(state.interpretation, "inert");
        assert.ok(state.reasons.includes(outside));
      }
      return after;
    };
    const live = await check(service);
    await service.prepareEvaluationShutdown();
    assert.equal(restored(), 0);
    const again = open();
    await again.initialize();
    assert.deepEqual(await check(again), live);
    assert.equal(restored(), 1, "the second start reads the checkpoint file");
    // The restored state also takes a late record into account.
    const late = a.define("A late text.", []);
    await send(again, late);
    assert.deepEqual(
      (await answer(again))[outside],
      named(ids(definition, late), ids(claim)),
    );
    await again.prepareEvaluationShutdown();
  }));

test("a word whose definitions are all cut off names them, with or without a body", () =>
  withService(async (open, send) => {
    const a = key(5);
    const readable = a.define("A language.");
    const missing = a.define("Another text.");
    const service = open();
    await send(service, readable, { ...missing, body: null }, a.notice());
    const word = await answer(service);
    assert.deepEqual(word.definitions, []);
    assert.deepEqual(word[outside], named(ids(readable, missing)));
    assert.equal((await receipt(service, missing)).body_status, "missing");
    const rows = await activity(service, a);
    assert.equal(rows.get(missing.envelope.id).body_status, "missing");
    assert.equal(rows.get(readable.envelope.id).body_status, "present");
    assert.ok(rows.get(readable.envelope.id).reasons.includes(outside));
    await service.prepareEvaluationShutdown();
  }));

test("a transfer names a record on another branch, and not the history that it keeps", () =>
  withService(async (open, send) => {
    const [a, successor] = [key(6), key(7)];
    const kept = a.define("A kept text.");
    const branch = a.define("A text on another branch.", []);
    const transfer = a.sign(
      { kind: "identity.transfer", successor: successor.identity },
      null,
      [kept.envelope.id],
    );
    const accept = successor.sign({
      kind: "identity.accept",
      transfer: transfer.envelope.id,
    });
    const service = open();
    await send(service, kept, branch, transfer, accept);
    const word = await answer(service);
    assert.deepEqual(word.definitions, ids(kept));
    assert.deepEqual(word[outside], named(ids(branch)));
    await service.prepareEvaluationShutdown();
  }));

test("a notice lists the IDs that it skips in its receipt and in the history of the key", () =>
  withService(async (open, send) => {
    const [a, foreign] = [key(8), key(9)];
    const target = foreign.define("A foreign text.");
    const vote = a.sign({
      kind: "judgment.set",
      target: target.envelope.id,
      value: "bless",
    });
    const clear = a.sign({
      kind: "judgment.set",
      target: target.envelope.id,
      value: "clear",
    });
    const notice = a.notice(ids(vote, target));
    const service = open();
    await send(service, target, vote, clear, notice);
    const skipped = [target.envelope.id];
    assert.deepEqual((await receipt(service, notice)).ignored_safe, skipped);
    const rows = await activity(service, a);
    assert.deepEqual(rows.get(notice.envelope.id).ignored_safe, skipped);
    assert.deepEqual(rows.get(notice.envelope.id).reasons, [
      "safe_entries_ignored",
    ]);
    assert.ok(rows.get(clear.envelope.id).reasons.includes(outside));
    assert.equal("ignored_safe" in rows.get(clear.envelope.id), false);
    assert.equal(rows.get(vote.envelope.id).interpretation, "effective");
    await service.prepareEvaluationShutdown();
  }));

test("a notice that waits for a record leaves the records of its key pending, and names none as cut off", () =>
  withService(async (open, send) => {
    const [a, subject] = [key(10), key(11)];
    const definition = a.define("A language.");
    const claim = a.claim();
    const profile = a.sign(
      { kind: "identity.profile" },
      { name: "Author", bio: [], links: [] },
    );
    const middle = a.sign({
      kind: "trust.set",
      subject: subject.identity,
      scope: { kind: "*", word: "*", language: "*" },
      value: "heed",
    });
    const notice = a.notice();
    const service = open();
    await send(service, definition, claim, profile, notice);
    const waiting = await answer(service);
    assert.deepEqual(waiting[outside], named([]));
    assert.deepEqual(
      waiting.cutoff_pending,
      named(ids(definition), ids(claim)),
    );
    assert.deepEqual(waiting.definitions, []);
    assert.deepEqual(waiting.rafsi, []);
    assert.deepEqual(waiting.assignments, []);
    unlisted(waiting, ...ids(definition, claim));
    const inputs = await context(service);
    for (const event of ids(definition, claim))
      assert.equal(inputs.get(event), false);
    // The profile waits too, and the answer says that the key is suspended.
    const identity = await read(service, `/identities/${a.identity}`);
    assert.equal(identity.profile.state, "none");
    assert.equal(identity.suspended, true);
    const rows = await activity(service, a);
    assert.ok(
      rows.get(definition.envelope.id).reasons.includes("cutoff_pending"),
    );
    assert.ok(
      rows.get(notice.envelope.id).reasons.includes("own_history_pending"),
    );
    await send(service, middle);
    const decided = await answer(service);
    assert.deepEqual(decided[outside], named(ids(definition), ids(claim)));
    assert.deepEqual(decided.cutoff_pending, named([]));
    await service.prepareEvaluationShutdown();
  }));

for (const cause of ["theft", "second transfer"])
  test(`the home server stops naming a successor after a ${cause}`, () =>
    withService(async (open, send) => {
      const service = open();
      const [old, next] = [key(21), key(22)];
      const transfer = old.sign({ kind: "identity.transfer", successor: next.identity });
      const acceptance = next.sign({ kind: "identity.accept", transfer: transfer.envelope.id });
      const check = async (retired: boolean, successor: string | null, compromised = false) => {
        const state = await read(service, `/identities/${old.identity}`);
        assert.equal(state.retired, retired);
        assert.equal(state.successor, successor);
        assert.equal(state.compromised, compromised);
        assert.equal(state.suspended, false);
      };
      await send(service, acceptance);
      await check(false, null);
      await send(service, transfer);
      await check(true, next.identity);
      await send(service, cause === "theft" ? old.notice()
        : old.sign({ kind: "identity.transfer", successor: key(23).identity }, null, []));
      await check(true, null, cause === "theft");
      await service.prepareEvaluationShutdown();
    }));

test("a theft notice is visible while a missing parent keeps the old key suspended", () =>
  withService(async (open, send) => {
    const service = open();
    const [old, next] = [key(24), key(25)];
    const transfer = old.sign({ kind: "identity.transfer", successor: next.identity });
    const accept = next.sign({ kind: "identity.accept", transfer: transfer.envelope.id });
    const notice = old.notice();
    const thief = key(24);
    thief.define("missing parent");
    await send(service, transfer, accept, thief.define("child"));
    for (const compromised of [false, true]) {
      if (compromised) await send(service, notice);
      const state = await read(service, `/identities/${old.identity}`);
      assert.equal(state.successor, compromised ? null : next.identity);
      assert.equal(state.suspended, true);
      assert.equal(state.compromised, compromised);
    }
    await service.prepareEvaluationShutdown();
  }));
