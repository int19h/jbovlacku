import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";

(globalThis as { location?: unknown }).location = {
  origin: "http://peer.test",
  host: "peer.test",
};
(globalThis as { window?: unknown }).window = globalThis;

const core = await import("../../../../packages/core/src/index.ts");
const {
  API_BYTE_LIMIT,
  ByteLimitError,
  RANKING_BASE_BYTE_LIMIT,
  RequestError,
  TransportError,
  WORD_INPUTS_BYTE_LIMIT,
  forgetWord,
  getRankingBaseBytes,
  getWord,
} = await import("../../src/data/api.ts");
const { emptyOverlay } = await import("../../src/data/store.ts");
const { effectiveOverlay, overlayDigest } =
  await import("../../src/data/overlay.ts");
const {
  Ranker,
  RankerError,
  RankingBaseShapeError,
  readRankingBase,
} = await import("../../src/data/ranker.ts");
const { RankWorker } = await import("../../src/workers/rank.ts");

import type { Overlay } from "../../src/data/store.ts";
import type {
  RankWorkerPort,
  RankingBaseData,
  WordWithInputs,
} from "../../src/data/ranker.ts";
import type {
  CoreRanking,
  RankWorkerRequest,
  RankWorkerResponse,
} from "../../src/workers/rank.ts";

before(async () => {
  await core.initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
});

const hash = (ch: string) => `sha256:${ch.repeat(64)}`;
const event = (ch: string) => `jve1:${ch.repeat(64)}`;
const word = (ch: string) => `jvw1:${ch.repeat(64)}`;
const key = (ch: string) => `ed25519:${ch.repeat(64)}`;
const allScope = {
  kind: "*" as const,
  word: "*" as const,
  language: "*" as const,
};

function makeBase(
  viewId = event("a"),
  actors: Record<string, string> = {},
  roots: string[] = [],
): RankingBaseData {
  return {
    version: 2,
    view: viewId,
    available: true,
    reasons: [],
    policy: {
      calculation: "simple-routes-shun-v1",
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      work: 1000,
      roots: roots.map((identity) => ({
        identity,
        q: { numerator: 1, denominator: 1 },
      })),
      excluded: [],
    },
    key_actor: actors,
    suspended: {},
    trust: [],
  };
}

function makeWordResponse(
  baseId: string,
  options: {
    snapshot?: string;
    view?: string;
    logicalInventory?: string;
    inputs?: unknown;
    omitInputs?: boolean;
  } = {},
): WordWithInputs {
  const snapshot = options.snapshot ?? hash("1");
  const view = options.view ?? event("a");
  if (options.omitInputs) return { snapshot, view };
  return {
    snapshot,
    view,
    ranking_inputs:
      "inputs" in options
        ? options.inputs
        : {
            version: 2,
            base: baseId,
            logical_inventory: options.logicalInventory ?? hash("9"),
            publications: [],
            judgments: {},
            trust: [],
          },
  };
}

function coreResult(overlayHash: string, target = event("d")): CoreRanking {
  return {
    calculation: {
      incomplete_identities: [],
      suspensions: [],
      algorithm: "simple-routes-shun-v1",
      budget: 1000,
      completed: 4,
      exact: true,
      overlay: overlayHash,
    },
    scores: [
      {
        target,
        support: [
          { numerator: "1", denominator: "1" },
          { numerator: "1", denominator: "1" },
        ],
        opposition: [
          { numerator: "0", denominator: "1" },
          { numerator: "0", denominator: "1" },
        ],
        net: [
          { numerator: "1", denominator: "1" },
          { numerator: "1", denominator: "1" },
        ],
        direct_reviewers: 1,
        status: "active",
        reviewers: [],
        reviewers_complete: true,
      },
    ],
    layers: [[target]],
    unavailable_scores: [],
  };
}

class FakeWorker implements RankWorkerPort {
  onmessage: ((event: MessageEvent<RankWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  messages: RankWorkerRequest[] = [];
  terminated = 0;
  handler: (
    request: RankWorkerRequest,
    worker: FakeWorker,
  ) => Promise<RankWorkerResponse | null> | RankWorkerResponse | null;

  constructor(
    handler?: (
      request: RankWorkerRequest,
      worker: FakeWorker,
    ) => Promise<RankWorkerResponse | null> | RankWorkerResponse | null,
  ) {
    this.handler =
      handler ??
      ((request) => ({
        type: "ranked",
        id: request.id,
        result: coreResult(overlayDigest(request.overlay)),
      }));
  }

  postMessage(message: RankWorkerRequest) {
    const copy = structuredClone(message);
    this.messages.push(copy);
    queueMicrotask(async () => {
      if (this.terminated > 0) return;
      const reply = await this.handler(copy, this);
      if (this.terminated > 0 || !reply) return;
      this.onmessage?.({ data: reply } as MessageEvent<RankWorkerResponse>);
    });
  }

  terminate() {
    this.terminated++;
  }
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

test("U1: two words share a cached or in-flight base, a third base drops the oldest, and a dropped base is requested again", async () => {
  let currentOverlay: Overlay = emptyOverlay();
  const session = { identity: key("1") as string | null };
  const baseCalls: { snapshot: string; view: string }[] = [];
  const holdD = gate();
  let dEntered!: () => void;
  const dStarted = new Promise<void>((resolve) => {
    dEntered = resolve;
  });
  const baseIdForSnapshot = new Map<string, string>([
    [hash("1"), hash("a")],
    [hash("2"), hash("b")],
    [hash("3"), hash("c")],
    [hash("4"), hash("d")],
  ]);
  const workers: FakeWorker[] = [];
  const ranker = new Ranker(
    { overlay: async () => structuredClone(currentOverlay) },
    session,
    async ({ snapshot, view }) => {
      baseCalls.push({ snapshot, view });
      const id = baseIdForSnapshot.get(snapshot)!;
      if (id === hash("d")) {
        dEntered();
        await holdD.wait;
      }
      return { id, snapshot, view, base: makeBase(view) };
    },
    () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    },
  );

  // Two words naming base A cause one base request, and the worker gets base A once.
  await ranker.rank(
    word("1"),
    makeWordResponse(hash("a"), { snapshot: hash("1") }),
  );
  await ranker.rank(
    word("2"),
    makeWordResponse(hash("a"), { snapshot: hash("1") }),
  );
  assert.equal(baseCalls.length, 1);
  assert.equal(workers[0].messages.length, 2);
  assert.notEqual(workers[0].messages[0].base, undefined);
  assert.equal(workers[0].messages[1].base, undefined);

  // Base B loads alongside base A (2 bases kept).
  await ranker.rank(
    word("3"),
    makeWordResponse(hash("b"), { snapshot: hash("2") }),
  );
  assert.equal(baseCalls.length, 2);

  // Base C is the third base and drops the oldest (base A).
  await ranker.rank(
    word("4"),
    makeWordResponse(hash("c"), { snapshot: hash("3") }),
  );
  assert.equal(baseCalls.length, 3);

  // Base B is still in memory, so another word on base B causes no request.
  await ranker.rank(
    word("5"),
    makeWordResponse(hash("b"), { snapshot: hash("2") }),
  );
  assert.equal(baseCalls.length, 3);

  // Base A was dropped, so a word naming base A causes a new request and sends base A to the worker again.
  const workerCountBeforeReadd = workers[0].messages.length;
  await ranker.rank(
    word("6"),
    makeWordResponse(hash("a"), { snapshot: hash("1") }),
  );
  assert.equal(baseCalls.length, 4);
  assert.notEqual(workers[0].messages[workerCountBeforeReadd].base, undefined);

  // Touching base B (currently older than base A) refreshes base B ahead of base A, so base D drops base A and keeps base B.
  await ranker.rank(
    word("9"),
    makeWordResponse(hash("b"), { snapshot: hash("2") }),
  );
  assert.equal(baseCalls.length, 4);

  // Two concurrent calls needing base D share one base request.
  const firstD = ranker.rank(
    word("7"),
    makeWordResponse(hash("d"), { snapshot: hash("4") }),
  );
  const secondD = ranker.rank(
    word("8"),
    makeWordResponse(hash("d"), { snapshot: hash("4") }),
  );
  await dStarted;
  assert.equal(baseCalls.length, 5);
  holdD.release();
  await Promise.all([firstD, secondD]);
  assert.equal(baseCalls.length, 5);

  // Base B stayed in the two-base cache after base D loaded, while base A was dropped.
  await ranker.rank(
    word("a"),
    makeWordResponse(hash("b"), { snapshot: hash("2") }),
  );
  assert.equal(baseCalls.length, 5);
  await ranker.rank(
    word("b"),
    makeWordResponse(hash("a"), { snapshot: hash("1") }),
  );
  assert.equal(baseCalls.length, 6);
});

test("U2: the same key ranks once, concurrent identical keys share one ranking, and result 65 drops the oldest result", async () => {
  const hold = gate();
  let holdNext = false;
  let started!: () => void;
  const rankStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const worker = new FakeWorker(async (request) => {
    if (holdNext) {
      holdNext = false;
      started();
      await hold.wait;
    }
    return {
      type: "ranked",
      id: request.id,
      result: coreResult(overlayDigest(request.overlay)),
    };
  });
  let baseCalls = 0;
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: key("1") },
    async ({ snapshot, view }) => {
      baseCalls++;
      return { id: hash("a"), snapshot, view, base: makeBase(view) };
    },
    () => worker,
  );

  // The same key twice sequentially causes one ranking.
  const r1 = await ranker.rank(word("1"), makeWordResponse(hash("a")));
  const r2 = await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.deepEqual(r2, r1);
  assert.equal(worker.messages.length, 1);
  assert.equal(baseCalls, 1);

  // Two calls with the same key at the same time share one ranking.
  holdNext = true;
  const c1 = ranker.rank(word("2"), makeWordResponse(hash("a")));
  const c2 = ranker.rank(word("2"), makeWordResponse(hash("a")));
  await rankStarted;
  hold.release();
  const [shared1, shared2] = await Promise.all([c1, c2]);
  assert.deepEqual(shared1, shared2);
  assert.equal(worker.messages.length, 2);

  // Fill the cache to 64 entries total (words 0..63, reusing word("1") and word("2") or fresh IDs).
  const freshRanker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: key("1") },
    async ({ snapshot, view }) => ({
      id: hash("a"),
      snapshot,
      view,
      base: makeBase(view),
    }),
    () => worker,
  );
  const beforeFill = worker.messages.length;
  const wordAt = (i: number) =>
    `jvw1:${i.toString(16).padStart(64, "0")}`;
  for (let i = 0; i < 64; i++)
    await freshRanker.rank(wordAt(i), makeWordResponse(hash("a")));
  assert.equal(worker.messages.length - beforeFill, 64);

  // Touch entry 0 so entry 1 becomes the one used longest ago.
  await freshRanker.rank(wordAt(0), makeWordResponse(hash("a")));
  assert.equal(worker.messages.length - beforeFill, 64);

  // Result 65 drops entry 1 (used longest ago) and keeps entry 0.
  await freshRanker.rank(wordAt(64), makeWordResponse(hash("a")));
  assert.equal(worker.messages.length - beforeFill, 65);

  await freshRanker.rank(wordAt(0), makeWordResponse(hash("a")));
  assert.equal(worker.messages.length - beforeFill, 65);

  await freshRanker.rank(wordAt(1), makeWordResponse(hash("a")));
  assert.equal(worker.messages.length - beforeFill, 66);
});

test("U3: changing saved private choices ranks again with no base request, while changing saved_name alone does not rank again", async () => {
  let saved: Overlay = emptyOverlay();
  const me = key("1");
  const subject = key("2");
  let baseCalls = 0;
  const worker = new FakeWorker();
  const ranker = new Ranker(
    { overlay: async () => structuredClone(saved) },
    { identity: me },
    async ({ snapshot, view }) => {
      baseCalls++;
      return { id: hash("a"), snapshot, view, base: makeBase(view) };
    },
    () => worker,
  );

  const first = await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(baseCalls, 1);
  assert.equal(worker.messages.length, 1);

  // Change the saved overlay: add a private trust rule.
  saved = {
    ...emptyOverlay(),
    trust: [
      {
        issuer: me,
        subject,
        scope: allScope,
        value: "heed",
        weight: null,
      },
    ],
  };
  const second = await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(baseCalls, 1);
  assert.equal(worker.messages.length, 2);
  assert.notEqual(second.overlay, first.overlay);
  assert.equal(worker.messages[1].overlay.trust.length, 1);

  // Change saved_name alone: no base request and no new ranking.
  saved = {
    ...saved,
    trust: [
      {
        ...saved.trust[0],
        saved_name: { name: "Alice", at: "2026-01-02T12:00:00.000Z" },
      },
    ],
  };
  const third = await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(baseCalls, 1);
  assert.equal(worker.messages.length, 2);
  assert.deepEqual(third, second);
});

test("U4: changing the session identity ranks again with the new public_shun_issuer and sends no request", async () => {
  const session: { identity: string | null } = { identity: key("1") };
  let baseCalls = 0;
  const worker = new FakeWorker();
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    session,
    async ({ snapshot, view }) => {
      baseCalls++;
      return { id: hash("a"), snapshot, view, base: makeBase(view) };
    },
    () => worker,
  );

  await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(baseCalls, 1);
  assert.equal(worker.messages.length, 1);
  assert.equal(worker.messages[0].overlay.public_shun_issuer, key("1"));

  session.identity = key("2");
  await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(baseCalls, 1);
  assert.equal(worker.messages.length, 2);
  assert.equal(worker.messages[1].overlay.public_shun_issuer, key("2"));

  session.identity = null;
  await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(baseCalls, 1);
  assert.equal(worker.messages.length, 3);
  assert.equal(worker.messages[2].overlay.public_shun_issuer, null);
});

test("U5: null, absent, or unreadable ranking_inputs fail with F1, F1, F2 and start no base request or ranking", async () => {
  let baseCalls = 0;
  let workerStarts = 0;
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: key("1") },
    async () => {
      baseCalls++;
      throw new Error("Base must not be requested.");
    },
    () => {
      workerStarts++;
      return new FakeWorker();
    },
  );

  await assert.rejects(
    ranker.rank(word("1"), makeWordResponse(hash("a"), { inputs: null })),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F1" &&
      error.message === "This server sent no ranking inputs for this word.",
  );

  await assert.rejects(
    ranker.rank(word("1"), makeWordResponse(hash("a"), { omitInputs: true })),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F1" &&
      error.message === "This server sent no ranking inputs for this word.",
  );

  for (const bad of [
    "unreadable",
    42,
    [],
    {},
    { base: "not-a-hash", logical_inventory: hash("9") },
    { base: hash("a"), logical_inventory: null },
    { base: hash("a") },
  ]) {
    await assert.rejects(
      ranker.rank(word("1"), makeWordResponse(hash("a"), { inputs: bad })),
      (error: unknown) =>
        error instanceof RankerError &&
        error.code === "F2" &&
        error.message ===
          "This browser cannot read the ranking inputs that this server sent.",
    );
  }

  assert.equal(baseCalls, 0);
  assert.equal(workerStarts, 0);
});

test("U6: a base answer with another id, snapshot, view, or base.view fails with F5 and is not kept", async () => {
  const snap = hash("1");
  const view = event("a");
  const expectedBaseId = hash("b");
  let nextAnswer: unknown = null;
  let baseCalls = 0;
  const worker = new FakeWorker();
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: key("1") },
    async () => {
      baseCalls++;
      return nextAnswer;
    },
    () => worker,
  );

  const mismatches = [
    { id: hash("c"), snapshot: snap, view, base: makeBase(view) },
    { id: expectedBaseId, snapshot: hash("2"), view, base: makeBase(view) },
    { id: expectedBaseId, snapshot: snap, view: event("b"), base: makeBase(view) },
    { id: expectedBaseId, snapshot: snap, view, base: makeBase(event("b")) },
    { id: expectedBaseId, snapshot: snap, view, base: { view, key_actor: { bad: 7 }, policy: null } },
  ];

  for (const [index, wrong] of mismatches.entries()) {
    nextAnswer = wrong;
    await assert.rejects(
      ranker.rank(
        word("1"),
        makeWordResponse(expectedBaseId, { snapshot: snap, view }),
      ),
      (error: unknown) =>
        error instanceof RankerError &&
        error.code === "F5" &&
        error.message ===
          "This server sent a ranking base that does not match this word.",
    );
    assert.equal(baseCalls, index + 1);
    assert.equal(worker.messages.length, 0);
  }

  // Because none of the mismatched bases was kept, the next call asks again and succeeds.
  nextAnswer = { id: expectedBaseId, snapshot: snap, view, base: makeBase(view) };
  await ranker.rank(
    word("1"),
    makeWordResponse(expectedBaseId, { snapshot: snap, view }),
  );
  assert.equal(baseCalls, mismatches.length + 1);
  assert.equal(worker.messages.length, 1);
});

test("U7: base request failures with 503, 410, and network error give F3, F3, F4 once per call, and the next call asks again", async () => {
  let baseCalls = 0;
  let outcome: () => Promise<unknown> = async () => {
    throw new RequestError(503, "Unavailable", "resource_unavailable");
  };
  const worker = new FakeWorker();
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: key("1") },
    async () => {
      baseCalls++;
      return outcome();
    },
    () => worker,
  );

  await assert.rejects(
    ranker.rank(word("1"), makeWordResponse(hash("a"))),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F3" &&
      error.message ===
        "This server did not send the ranking base for this snapshot.",
  );
  assert.equal(baseCalls, 1);

  outcome = async () => {
    throw new RequestError(410, "Expired", "snapshot_expired");
  };
  await assert.rejects(
    ranker.rank(word("1"), makeWordResponse(hash("a"))),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F3" &&
      error.message ===
        "This server did not send the ranking base for this snapshot.",
  );
  assert.equal(baseCalls, 2);

  outcome = async () => {
    throw new TransportError("No connection to the server.", "offline");
  };
  await assert.rejects(
    ranker.rank(word("1"), makeWordResponse(hash("a"))),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F4" &&
      error.message ===
        "The ranking base did not load. No connection to the server.",
  );
  assert.equal(baseCalls, 3);

  // No background retry happens by itself.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(baseCalls, 3);

  // The next call asks again and succeeds.
  outcome = async () => ({
    id: hash("a"),
    snapshot: hash("1"),
    view: event("a"),
    base: makeBase(event("a")),
  });
  await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(baseCalls, 4);
  assert.equal(worker.messages.length, 1);
});

test("U8: aborting a waiting call drops it from the queue, and aborting the running call ends the worker and sends bases to the next worker", async () => {
  const holds = new Map<string, { wait: Promise<void>; release: () => void }>();
  const started = new Map<string, () => void>();
  const waitStarted = (w: string) =>
    new Promise<void>((resolve) => started.set(w, resolve));
  const workers: FakeWorker[] = [];
  let baseCalls = 0;

  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: key("1") },
    async ({ snapshot, view }) => {
      baseCalls++;
      return { id: hash("a"), snapshot, view, base: makeBase(view) };
    },
    () => {
      const w = new FakeWorker(async (request) => {
        started.get(request.word)?.();
        const hold = holds.get(request.word);
        if (hold) await hold.wait;
        return {
          type: "ranked",
          id: request.id,
          result: coreResult(overlayDigest(request.overlay)),
        };
      });
      workers.push(w);
      return w;
    },
  );

  // Hold word 1 as the running call, queue word 2 and word 3 behind it.
  const hold1 = gate();
  holds.set(word("1"), hold1);
  const w1Running = waitStarted(word("1"));

  const abortWaiting = new AbortController();
  const call1 = ranker.rank(word("1"), makeWordResponse(hash("a")));
  const call2 = ranker.rank(
    word("2"),
    makeWordResponse(hash("a")),
    abortWaiting.signal,
  );
  const call3 = ranker.rank(word("3"), makeWordResponse(hash("a")));

  await w1Running;
  assert.equal(workers.length, 1);
  assert.equal(workers[0].messages.length, 1);

  // Abort waiting call 2: it leaves the queue, worker 1 stays alive, calls 1 and 3 finish.
  abortWaiting.abort();
  await assert.rejects(
    call2,
    (error: unknown) =>
      !(error instanceof RankerError) &&
      (error as { name?: string })?.name === "AbortError",
  );
  assert.equal(workers[0].terminated, 0);

  hold1.release();
  const [res1, res3] = await Promise.all([call1, call3]);
  assert.equal(res1.scores.length, 1);
  assert.equal(res3.scores.length, 1);
  assert.deepEqual(
    workers[0].messages.map((m) => m.word),
    [word("1"), word("3")],
  );

  // Shared running call only ends when every caller leaves.
  const hold4 = gate();
  holds.set(word("4"), hold4);
  const w4Running = waitStarted(word("4"));
  const abortSharedA = new AbortController();
  const abortSharedB = new AbortController();
  const sharedA = ranker.rank(
    word("4"),
    makeWordResponse(hash("a")),
    abortSharedA.signal,
  );
  const sharedB = ranker.rank(
    word("4"),
    makeWordResponse(hash("a")),
    abortSharedB.signal,
  );
  await w4Running;
  abortSharedA.abort();
  await assert.rejects(
    sharedA,
    (error: unknown) => !(error instanceof RankerError),
  );
  assert.equal(workers[0].terminated, 0);
  hold4.release();
  const sharedResult = await sharedB;
  assert.equal(sharedResult.scores.length, 1);

  // Aborting the sole running call terminates worker 1, caches nothing, and a queued call behind it runs on worker 2 with the base sent again.
  const hold5 = gate();
  holds.set(word("5"), hold5);
  const w5Running = waitStarted(word("5"));
  const abortRunning = new AbortController();
  const call5 = ranker.rank(
    word("5"),
    makeWordResponse(hash("a")),
    abortRunning.signal,
  );
  await w5Running;
  const call6 = ranker.rank(word("6"), makeWordResponse(hash("a")));
  await new Promise((resolve) => setTimeout(resolve, 0));
  abortRunning.abort();
  await assert.rejects(
    call5,
    (error: unknown) =>
      !(error instanceof RankerError) &&
      (error as { name?: string })?.name === "AbortError",
  );
  assert.equal(workers[0].terminated, 1);

  const res6 = await call6;
  assert.equal(res6.scores.length, 1);
  assert.equal(workers.length, 2);
  assert.notEqual(workers[1].messages[0].base, undefined);

  // Word 5 was not cached when aborted, so ranking it now sends a worker request on worker 2.
  holds.delete(word("5"));
  const messagesBeforeRetry = workers[1].messages.length;
  const retried5 = await ranker.rank(word("5"), makeWordResponse(hash("a")));
  assert.equal(retried5.scores.length, 1);
  assert.equal(workers[1].messages.length, messagesBeforeRetry + 1);
  assert.equal(workers[1].messages[messagesBeforeRetry].base, undefined);
  // Base A stayed cached on the page side, so no new /ranking-base request was sent.
  assert.equal(baseCalls, 1);
});

test("U9: continuity starts null, holds the last successful ranking's snapshot, view, and key_actor, and does not change on failures", async () => {
  const oldKey = key("8");
  const currentKey = key("1");
  let failBase = false;
  let failStore = false;
  let failCore = false;
  let failWorker = false;
  const ranker = new Ranker(
    {
      overlay: async () => {
        if (failStore) throw new Error("Storage unavailable.");
        return emptyOverlay();
      },
    },
    { identity: currentKey },
    async ({ snapshot, view }) => {
      if (failBase) throw new RequestError(503, "Unavailable");
      return {
        id: snapshot === hash("1") ? hash("a") : hash("b"),
        snapshot,
        view,
        base: makeBase(
          view,
          snapshot === hash("1") ? { [oldKey]: currentKey } : { [key("7")]: key("6") },
        ),
      };
    },
    () =>
      new FakeWorker((request) => {
        if (failCore)
          return {
            type: "error",
            id: request.id,
            kind: "core",
            message: "unsupported version",
          };
        if (failWorker)
          return {
            type: "error",
            id: request.id,
            kind: "worker",
            message: "worker crashed",
          };
        return {
          type: "ranked",
          id: request.id,
          result: coreResult(overlayDigest(request.overlay)),
        };
      }),
  );

  const currentContinuity = () => ranker.continuity;
  assert.equal(currentContinuity(), null);

  await ranker.rank(
    word("1"),
    makeWordResponse(hash("a"), { snapshot: hash("1"), view: event("a") }),
  );
  const expected = {
    snapshot: hash("1"),
    view: event("a"),
    actors: { [oldKey]: currentKey },
  };
  assert.deepEqual(currentContinuity(), expected);

  // Mutating the returned copy does not mutate internal state.
  (currentContinuity()!.actors as Record<string, string>)[oldKey] = key("9");
  assert.deepEqual(currentContinuity(), expected);

  const otherWord = makeWordResponse(hash("b"), {
    snapshot: hash("2"),
    view: event("b"),
  });

  // Null inputs failure (F1) leaves continuity unchanged.
  await assert.rejects(
    ranker.rank(word("2"), { snapshot: hash("2"), view: event("b"), ranking_inputs: null }),
  );
  assert.deepEqual(ranker.continuity, expected);

  // Base 503 failure (F3) leaves continuity unchanged.
  failBase = true;
  await assert.rejects(ranker.rank(word("2"), otherWord));
  failBase = false;
  assert.deepEqual(ranker.continuity, expected);

  // Store read failure (F8) leaves continuity unchanged.
  failStore = true;
  await assert.rejects(
    ranker.rank(word("2"), otherWord),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F8" &&
      error.message ===
        "This browser did not read your private choices: Storage unavailable.",
  );
  failStore = false;
  assert.deepEqual(ranker.continuity, expected);

  // Core refusal (F6) leaves continuity unchanged.
  failCore = true;
  await assert.rejects(
    ranker.rank(word("2"), otherWord),
    (error: unknown) => error instanceof RankerError && error.code === "F6",
  );
  failCore = false;
  assert.deepEqual(ranker.continuity, expected);

  // Worker error (F7) leaves continuity unchanged.
  failWorker = true;
  await assert.rejects(
    ranker.rank(word("2"), otherWord),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F7" &&
      error.message === "The local ranking did not run: worker crashed",
  );
  failWorker = false;
  assert.deepEqual(ranker.continuity, expected);
});

test("U10: the message sent to the worker contains no saved_name", async () => {
  const me = key("1");
  const saved: Overlay = {
    ...emptyOverlay(),
    trust: [
      {
        issuer: me,
        subject: key("2"),
        scope: allScope,
        value: "heed",
        weight: null,
        saved_name: {
          name: "PrivateAlice_9g4m2p8w",
          at: "2031-07-19T14:23:47.819Z",
        },
      },
    ],
    blocked: [
      {
        identity: key("3"),
        scope: allScope,
        reason: "PrivateNote_7q2t9x4z",
        saved_name: {
          name: "PrivateBob_3k8n1r6v",
          at: "2031-08-21T16:41:53.627Z",
        },
      },
    ],
  };
  const worker = new FakeWorker();
  const ranker = new Ranker(
    { overlay: async () => structuredClone(saved) },
    { identity: me },
    async ({ snapshot, view }) => ({
      id: hash("a"),
      snapshot,
      view,
      base: makeBase(view),
    }),
    () => worker,
  );

  await ranker.rank(word("1"), makeWordResponse(hash("a")));
  assert.equal(worker.messages.length, 1);
  const message = worker.messages[0];
  assert.equal(message.overlay.trust.length, 1);
  assert.equal(message.overlay.blocked.length, 1);
  const serialized = JSON.stringify(message);
  assert.equal(serialized.includes("saved_name"), false);
  assert.equal(serialized.includes("PrivateAlice_9g4m2p8w"), false);
  assert.equal(serialized.includes("PrivateBob_3k8n1r6v"), false);
  assert.equal(serialized.includes("PrivateNote_7q2t9x4z"), false);
  assert.equal(serialized.includes("2031-07-19T14:23:47.819Z"), false);
  assert.equal(serialized.includes("2031-08-21T16:41:53.627Z"), false);
});

test("U11: getWord adds inputs=1 for the home peer only with separate cache entries, enforces exact byte limits, and readRankingBase turns non-JSON 200 into RankingBaseShapeError", async () => {
  assert.equal(API_BYTE_LIMIT, 16 * 1024 * 1024);
  assert.equal(RANKING_BASE_BYTE_LIMIT, 16 * 1024 * 1024 + 4 * 1024);
  assert.equal(
    WORD_INPUTS_BYTE_LIMIT,
    16 * 1024 * 1024 + 4 * 1024 * 1024 + 4 * 1024,
  );

  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  let responder: (url: string) => Response = () =>
    new Response("unhandled", { status: 500 });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    seenUrls.push(url);
    return responder(url);
  }) as typeof fetch;

  const streamBytes = (bodyText: string) => {
    const encoded = new TextEncoder().encode(bodyText);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const step = 1024 * 1024;
        for (let offset = 0; offset < encoded.length; offset += step)
          controller.enqueue(encoded.subarray(offset, offset + step));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  };

  const validWordJson = (
    targetSize: number,
    extra: Record<string, unknown> = {},
  ) => {
    const template = {
      status_version: 3,
      outside_retained_history: { definitions: [], rafsi: [] },
      cutoff_pending: { definitions: [], rafsi: [] },
      snapshot: hash("1"),
      view: event("a"),
      calculation: null,
      word: { language: "jbo", spelling: "" },
      definitions: [],
      rafsi: [],
      assignments: [],
      scores: [],
      statuses: [],
      layers: [],
      unavailable_scores: [],
      ...extra,
    };
    const emptyBytes = new TextEncoder().encode(JSON.stringify(template)).length;
    assert.ok(targetSize >= emptyBytes);
    template.word.spelling = "a".repeat(targetSize - emptyBytes);
    const result = JSON.stringify(template);
    assert.equal(new TextEncoder().encode(result).length, targetSize);
    return result;
  };

  const validBaseJson = (targetSize: number) => {
    const template = {
      id: hash("b"),
      snapshot: hash("1"),
      view: event("a"),
      base: {
        view: event("a"),
        policy: { roots: [] },
        key_actor: {} as Record<string, string>,
        padding: "",
      },
    };
    const emptyBytes = new TextEncoder().encode(JSON.stringify(template)).length;
    assert.ok(targetSize >= emptyBytes);
    template.base.padding = "x".repeat(targetSize - emptyBytes);
    const result = JSON.stringify(template);
    assert.equal(new TextEncoder().encode(result).length, targetSize);
    return result;
  };

  try {
    const targetWord = word("9");
    forgetWord(targetWord);

    // 1. Home peer adds inputs=1 with inputs: true; other peer does not. Two cache entries on home peer.
    responder = (url) =>
      streamBytes(
        validWordJson(
          512,
          url.includes("inputs=1")
            ? { ranking_inputs: "unreadable-inputs-still-load-word" }
            : {},
        ),
      );
    const withoutFlag = await getWord(targetWord);
    const withFlag = await getWord(targetWord, { inputs: true });
    assert.equal(withoutFlag.ranking_inputs, undefined);
    assert.equal(withFlag.ranking_inputs, "unreadable-inputs-still-load-word");
    // Repeat calls hit their separate cache entries without new fetches.
    await getWord(targetWord);
    await getWord(targetWord, { inputs: true });
    assert.deepEqual(seenUrls, [
      `/api/v1/words/${encodeURIComponent(targetWord)}`,
      `/api/v1/words/${encodeURIComponent(targetWord)}?inputs=1`,
    ]);

    // forgetWord removes both cached entries.
    forgetWord(targetWord);
    seenUrls.length = 0;
    await getWord(targetWord);
    await getWord(targetWord, { inputs: true });
    assert.equal(seenUrls.length, 2);

    // Non-home peer omits inputs=1 even when inputs: true is passed.
    const otherPeer = {
      id: "mirror",
      base: "https://other.test/api/v1",
      label: "other.test",
    };
    seenUrls.length = 0;
    await getWord(targetWord, { peer: otherPeer, inputs: true, fresh: true });
    assert.deepEqual(seenUrls, [
      `https://other.test/api/v1/words/${encodeURIComponent(targetWord)}`,
    ]);

    // 2. Exact byte limits on getWord without and with inputs=1.
    const limitWord = word("8");
    forgetWord(limitWord);
    responder = () => streamBytes(validWordJson(API_BYTE_LIMIT));
    const atDefaultLimit = await getWord(limitWord, { fresh: true });
    assert.equal(atDefaultLimit.snapshot, hash("1"));

    responder = () => streamBytes(validWordJson(API_BYTE_LIMIT + 1));
    await assert.rejects(
      getWord(limitWord, { fresh: true }),
      (err: unknown) => err instanceof ByteLimitError,
    );
    // Non-home peer with inputs: true still enforces the 16 MiB limit (no flag).
    await assert.rejects(
      getWord(limitWord, { peer: otherPeer, inputs: true, fresh: true }),
      (err: unknown) => err instanceof ByteLimitError,
    );

    responder = () => streamBytes(validWordJson(WORD_INPUTS_BYTE_LIMIT));
    const atInputsLimit = await getWord(limitWord, {
      inputs: true,
      fresh: true,
    });
    assert.equal(atInputsLimit.snapshot, hash("1"));

    responder = () => streamBytes(validWordJson(WORD_INPUTS_BYTE_LIMIT + 1));
    await assert.rejects(
      getWord(limitWord, { inputs: true, fresh: true }),
      (err: unknown) => err instanceof ByteLimitError,
    );
    forgetWord(limitWord);

    // 3. Base read enforces 16 MiB + 4 KiB, and turns HTTP 200 non-JSON into RankingBaseShapeError (F5).
    const ctrl = new AbortController();
    responder = () => streamBytes(validBaseJson(RANKING_BASE_BYTE_LIMIT));
    const baseBytes = await getRankingBaseBytes({
      snapshot: hash("1"),
      view: event("a"),
      signal: ctrl.signal,
    });
    assert.equal(baseBytes.byteLength, RANKING_BASE_BYTE_LIMIT);

    responder = () => streamBytes(validBaseJson(RANKING_BASE_BYTE_LIMIT + 1));
    await assert.rejects(
      readRankingBase({
        snapshot: hash("1"),
        view: event("a"),
        signal: ctrl.signal,
      }),
      (err: unknown) => err instanceof ByteLimitError,
    );

    // Ranker maps ByteLimitError on base read to F4.
    const defaultRanker = new Ranker(
      { overlay: async () => emptyOverlay() },
      { identity: null },
      readRankingBase,
      () => new FakeWorker(),
    );
    await assert.rejects(
      defaultRanker.rank(word("1"), makeWordResponse(hash("b"))),
      (err: unknown) =>
        err instanceof RankerError &&
        err.code === "F4" &&
        err.message ===
          "The ranking base did not load. The response exceeds the browser byte limit.",
    );

    // HTTP 200 non-JSON throws RankingBaseShapeError and Ranker maps it to F5.
    responder = () => new Response("<html>not json</html>", { status: 200 });
    await assert.rejects(
      readRankingBase({
        snapshot: hash("1"),
        view: event("a"),
        signal: ctrl.signal,
      }),
      (err: unknown) => err instanceof RankingBaseShapeError,
    );
    await assert.rejects(
      defaultRanker.rank(word("1"), makeWordResponse(hash("b"))),
      (err: unknown) =>
        err instanceof RankerError &&
        err.code === "F5" &&
        err.message ===
          "This server sent a ranking base that does not match this word.",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("U12: the worker keeps two base rankers and frees the third, and a core error returns F6 while the worker stays usable", async () => {
  let initCalls = 0;
  const freed: string[] = [];
  const created: string[] = [];
  const spyWorker = new RankWorker(
    async () => {
      initCalls++;
    },
    (base) => {
      const tag = String((base as unknown as { view: string }).view);
      created.push(tag);
      return {
        rank: () => coreResult(hash("f")),
        free: () => {
          freed.push(tag);
        },
      };
    },
  );
  // Constructing the worker does not load WebAssembly before the first ranking.
  assert.equal(initCalls, 0);

  const send = (id: number, baseId: string, viewTag?: string) =>
    spyWorker.handle({
      type: "rank",
      id,
      baseId,
      ...(viewTag ? { base: makeBase(viewTag) } : {}),
      word: word("1"),
      inputs: {},
      overlay: effectiveOverlay(emptyOverlay(), event("a"), { identity: null }, []),
      reviewers: 64,
    });

  await send(1, hash("1"), event("1"));
  assert.equal(initCalls, 1);
  await send(2, hash("2"), event("2"));
  assert.deepEqual(spyWorker.retainedBases, [hash("1"), hash("2")]);
  assert.deepEqual(freed, []);

  // Touch base 1 so base 2 is oldest, then load base 3 -> base 2 is freed.
  await send(3, hash("1"));
  await send(4, hash("3"), event("3"));
  assert.deepEqual(spyWorker.retainedBases, [hash("1"), hash("3")]);
  assert.deepEqual(freed, [event("2")]);
  assert.equal(created.length, 3);

  // If worker startup or runtime crashes, Ranker fails with F7 and starts a new worker on the next call.
  let attempts = 0;
  const crashRanker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: null },
    async ({ snapshot, view }) => ({
      id: hash("a"),
      snapshot,
      view,
      base: makeBase(view),
    }),
    () => {
      attempts++;
      if (attempts === 1) throw new Error("Worker blocked.");
      if (attempts === 2) {
        const w = new FakeWorker(() => null);
        queueMicrotask(() => {
          w.onerror?.({ message: "Worker script error." } as ErrorEvent);
        });
        return w;
      }
      return new FakeWorker();
    },
  );
  await assert.rejects(
    crashRanker.rank(word("1"), makeWordResponse(hash("a"))),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F7" &&
      error.message === "The local ranking did not run: Worker blocked.",
  );
  await assert.rejects(
    crashRanker.rank(word("1"), makeWordResponse(hash("a"))),
    (error: unknown) =>
      error instanceof RankerError &&
      error.code === "F7" &&
      error.message === "The local ranking did not run: Worker script error.",
  );
  const recovered = await crashRanker.rank(
    word("1"),
    makeWordResponse(hash("a")),
  );
  assert.equal(recovered.scores.length, 1);
  assert.equal(attempts, 3);

  // Real WebAssembly core through RankWorker and Ranker: core refusal gives F6 and worker stays usable.
  const seed = (n: number) => new Uint8Array(32).fill(n);
  const [readerSeed, annSeed, bobSeed] = [31, 32, 33].map(seed);
  const definitionBody = JSON.parse(
    await readFile(
      new URL(
        "../../../../crates/jvc-core/tests/fixtures/definition.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const realWordId = core.wordId(definitionBody.word);
  const viewEvent = core.createEvent(
    readerSeed,
    [],
    "1".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "Unit test view",
      description: [],
      roots: [
        {
          identity: core.identityFromSeed(annSeed),
          q: { numerator: 1, denominator: 1 },
        },
      ],
      rafsi_threshold: { numerator: 1, denominator: 1 },
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation: "simple-routes-shun-v1",
      work: 1000,
      import_sets: [],
      account_witnesses: [],
      account_authority: false,
      notes: [],
    },
  );
  const defEvent = core.createEvent(
    annSeed,
    [],
    "2".repeat(32),
    {
      kind: "definition.publish",
      word: realWordId,
      language: definitionBody.language,
      parents: [],
      origin: "native",
    },
    definitionBody,
  );
  const blessEvent = core.createEvent(
    bobSeed,
    [],
    "3".repeat(32),
    { kind: "judgment.set", target: defEvent.envelope.id, value: "bless" },
    null,
  );
  const evalSession = core.evaluateSession({
    events: [viewEvent, defEvent, blessEvent].map((e) =>
      JSON.stringify(e.envelope),
    ),
    bodies: {
      [viewEvent.envelope.id]: core.canonicalize(
        core.utf8(JSON.stringify(viewEvent.body)),
      ),
      [defEvent.envelope.id]: core.canonicalize(
        core.utf8(JSON.stringify(defEvent.body)),
      ),
    },
    selected_view: viewEvent.envelope.id,
    import_selections: {},
  });
  try {
    const baseText = evalSession.rankingBase();
    const baseId = core.contentHash(core.utf8(baseText));
    const parsedBase = JSON.parse(baseText) as RankingBaseData;
    const wordInputs = evalSession.rankingInputs(realWordId);
    const snap = hash("7");
    const logicalInv = hash("8");

    const realRankWorker = new RankWorker();
    let realWorkerStarts = 0;
    let realWorkerTerminates = 0;
    const bridgePort = (): RankWorkerPort => {
      realWorkerStarts++;
      const port: RankWorkerPort = {
        onmessage: null,
        onerror: null,
        postMessage(req) {
          queueMicrotask(async () => {
            const reply = await realRankWorker.handle(req);
            port.onmessage?.({
              data: reply,
            } as MessageEvent<RankWorkerResponse>);
          });
        },
        terminate() {
          realWorkerTerminates++;
        },
      };
      return port;
    };

    const me = core.identityFromSeed(readerSeed);
    const savedOverlay: Overlay = {
      ...emptyOverlay(),
      trust: [
        {
          issuer: me,
          subject: core.identityFromSeed(bobSeed),
          scope: allScope,
          value: "heed",
          weight: null,
        },
      ],
    };
    let serveBaseV1 = false;
    const baseV1Id = hash("6");
    const ranker = new Ranker(
      { overlay: async () => structuredClone(savedOverlay) },
      { identity: me },
      async ({ snapshot, view }) =>
        serveBaseV1
          ? {
              id: baseV1Id,
              snapshot,
              view,
              base: { ...parsedBase, version: 1 },
            }
          : {
              id: baseId,
              snapshot,
              view,
              base: parsedBase,
            },
      bridgePort,
    );

    // Core refuses version 1 and unknown future versions (browser makes no check of version) -> F6.
    for (const badVersion of [1, 3]) {
      await assert.rejects(
        ranker.rank(realWordId, {
          snapshot: snap,
          view: viewEvent.envelope.id,
          ranking_inputs: {
            ...wordInputs,
            version: badVersion,
            base: baseId,
            logical_inventory: logicalInv,
          },
        }),
        (error: unknown) =>
          error instanceof RankerError &&
          error.code === "F6" &&
          error.message ===
            "The local ranking failed: ranking input version is unsupported",
      );
    }
    serveBaseV1 = true;
    await assert.rejects(
      ranker.rank(realWordId, {
        snapshot: snap,
        view: viewEvent.envelope.id,
        ranking_inputs: {
          ...wordInputs,
          base: baseV1Id,
          logical_inventory: logicalInv,
        },
      }),
      (error: unknown) =>
        error instanceof RankerError &&
        error.code === "F6" &&
        error.message ===
          "The local ranking failed: ranking input version is unsupported",
    );
    serveBaseV1 = false;
    assert.equal(realWorkerStarts, 1);
    assert.equal(realWorkerTerminates, 0);

    // Version 2 omits default fields on the wire and ranks identically to explicit defaults.
    assert.equal(wordInputs.version, 2);
    assert.equal("groups" in wordInputs, false);
    assert.equal("imported" in wordInputs.publications[0], false);
    assert.equal("missing_body" in wordInputs.publications[0], false);

    // The same worker stays usable and produces the exact full-session ranking.
    const ranked = await ranker.rank(realWordId, {
      snapshot: snap,
      view: viewEvent.envelope.id,
      ranking_inputs: {
        ...wordInputs,
        base: baseId,
        logical_inventory: logicalInv,
      },
    });
    const rankedWithExplicitDefaults = await ranker.rank(realWordId, {
      snapshot: hash("5"),
      view: viewEvent.envelope.id,
      ranking_inputs: {
        ...wordInputs,
        groups: [],
        publications: wordInputs.publications.map((pub) => ({
          ...pub,
          imported: pub.imported ?? false,
          conversions: pub.conversions ?? [],
          frame_reviewed: pub.frame_reviewed ?? false,
          missing_body: pub.missing_body ?? false,
        })),
        base: baseId,
        logical_inventory: logicalInv,
      },
    });
    assert.deepEqual(rankedWithExplicitDefaults.scores, ranked.scores);
    assert.deepEqual(rankedWithExplicitDefaults.layers, ranked.layers);
    assert.equal(realWorkerStarts, 1);
    assert.equal(realWorkerTerminates, 0);
    // Only the evaluation workers of the server reserve 18,432 pages.
    const { memory } = (await core.initializeCore()) as {
      memory: WebAssembly.Memory;
    };
    assert.ok(memory.buffer.byteLength / 65536 < 2048);

    const expectedOverlay = effectiveOverlay(
      savedOverlay,
      viewEvent.envelope.id,
      { identity: me, actors: parsedBase.key_actor },
      parsedBase.policy!.roots.map((r) => r.identity),
    );
    const fullWithOverlay = evalSession.withOverlay(expectedOverlay);
    try {
      const expectedCore = fullWithOverlay.rankWord(realWordId, 64);
      assert.equal(ranked.snapshot, snap);
      assert.equal(ranked.view, viewEvent.envelope.id);
      assert.equal(ranked.overlay, overlayDigest(expectedOverlay));
      assert.deepEqual(ranked.scores, expectedCore.scores);
      assert.deepEqual(ranked.layers, expectedCore.layers);
      assert.deepEqual(
        ranked.unavailable_scores,
        expectedCore.unavailable_scores,
      );
      assert.deepEqual(ranked.calculation, {
        ...expectedCore.calculation,
        inventory: snap,
        logical_inventory: logicalInv,
      });
    } finally {
      fullWithOverlay.free();
    }
  } finally {
    evalSession.free();
  }
});

test("U13: aborting a shared signal across 20 queued words starts no second worker and posts no further inputs unless another live caller shares a job", async () => {
  const wordAt = (index: number) =>
    `jvw1:${index.toString(16).padStart(2, "0")}${"0".repeat(62)}`;

  // Case 1: all 20 distinct queued words share one AbortController.
  {
    const hold1 = gate();
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    const workers: FakeWorker[] = [];
    const postedWords: string[] = [];

    const ranker = new Ranker(
      { overlay: async () => emptyOverlay() },
      { identity: key("1") },
      async ({ snapshot, view }) => ({
        id: hash("a"),
        snapshot,
        view,
        base: makeBase(view),
      }),
      () => {
        const w = new FakeWorker(async (request) => {
          postedWords.push(request.word);
          if (request.word === wordAt(1)) {
            resolveFirstStarted();
            await hold1.wait;
          }
          return {
            type: "ranked",
            id: request.id,
            result: coreResult(overlayDigest(request.overlay)),
          };
        });
        workers.push(w);
        return w;
      },
    );

    const shared = new AbortController();
    const calls = Array.from({ length: 20 }, (_, i) =>
      ranker.rank(wordAt(i + 1), makeWordResponse(hash("a")), shared.signal),
    );

    await firstStarted;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(workers.length, 1);
    assert.deepEqual(postedWords, [wordAt(1)]);

    shared.abort();
    for (const call of calls) {
      await assert.rejects(
        call,
        (error: unknown) =>
          !(error instanceof RankerError) &&
          (error as { name?: string })?.name === "AbortError",
      );
    }
    hold1.release();
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, 1);
    assert.deepEqual(postedWords, [wordAt(1)]);
  }

  // Case 2: a second live caller shares word 15 while the shared controller aborts all 20 calls.
  {
    const hold1 = gate();
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    const workers: FakeWorker[] = [];
    const postedWords: string[] = [];

    const ranker = new Ranker(
      { overlay: async () => emptyOverlay() },
      { identity: key("1") },
      async ({ snapshot, view }) => ({
        id: hash("a"),
        snapshot,
        view,
        base: makeBase(view),
      }),
      () => {
        const w = new FakeWorker(async (request) => {
          postedWords.push(request.word);
          if (request.word === wordAt(1)) {
            resolveFirstStarted();
            await hold1.wait;
          }
          return {
            type: "ranked",
            id: request.id,
            result: coreResult(overlayDigest(request.overlay)),
          };
        });
        workers.push(w);
        return w;
      },
    );

    const sharedA = new AbortController();
    const liveB = new AbortController();
    const callsA = Array.from({ length: 20 }, (_, i) =>
      ranker.rank(wordAt(i + 1), makeWordResponse(hash("a")), sharedA.signal),
    );
    const liveCall15 = ranker.rank(
      wordAt(15),
      makeWordResponse(hash("a")),
      liveB.signal,
    );

    await firstStarted;
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(workers.length, 1);
    assert.deepEqual(postedWords, [wordAt(1)]);

    sharedA.abort();
    for (const call of callsA) {
      await assert.rejects(
        call,
        (error: unknown) =>
          !(error instanceof RankerError) &&
          (error as { name?: string })?.name === "AbortError",
      );
    }

    const res15 = await liveCall15;
    hold1.release();
    assert.equal(res15.scores.length, 1);
    assert.equal(workers.length, 2);
    assert.equal(workers[0].terminated, 1);
    assert.equal(workers[1].terminated, 0);
    assert.deepEqual(postedWords, [wordAt(1), wordAt(15)]);
    assert.notEqual(workers[1].messages[0].base, undefined);
  }
});

test("a shared public base gets a separate ranker for each pin and reader", async () => {
  const worker = new FakeWorker();
  const session = { identity: key("1") };
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    session,
    async ({ snapshot, view }) => ({
      id: hash("a"),
      snapshot,
      view,
      base: makeBase(view),
    }),
    () => worker,
  );
  const read = (snapshot: string, logicalInventory: string) =>
    ranker.rank(
      word("1"),
      makeWordResponse(hash("a"), { snapshot, logicalInventory }),
    );
  await read(hash("1"), hash("2"));
  await read(hash("3"), hash("2"));
  await read(hash("3"), hash("4"));
  session.identity = key("2");
  await read(hash("3"), hash("4"));
  assert.equal(new Set(worker.messages.map((m) => m.baseId)).size, 4);
});

test("personal limit starts at dispatch and leaves nineteen rows to run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const started = gate();
  const slow = new FakeWorker(() => {
    started.release();
    return null;
  });
  const next = new FakeWorker();
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: null },
    async ({ snapshot, view }) => ({ snapshot, view, id: hash("a"), base: makeBase(view) }),
    () => slow.terminated ? next : slow,
  );
  const read = (i: number) =>
    ranker.rank("jvw1:" + i.toString(16).padStart(64, "0"), makeWordResponse(hash("a")));
  const [first, ...rest] = Array.from({ length: 20 }, (_, i) => read(i));
  const failure = assert.rejects(first!, /Ranking was not calculated/);
  await started.wait;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(59_999);
  assert.equal(slow.terminated, 0);
  t.mock.timers.tick(1);
  assert.equal(slow.terminated, 1);
  await failure;
  for (const answer of await Promise.all(rest)) assert.equal(answer.scores.length, 1);
  await assert.rejects(read(0), /Ranking was not calculated/);
  assert.equal(next.messages.length, 19);
  assert.ok(next.messages[0]!.base);
});

for (const change of ["identity", "choices"]) {
  test(`personal limit rechecks ${change} before returning a score`, async () => {
    const session = { identity: key("1") };
    const overlay = emptyOverlay();
    const hold = gate();
    const started = gate();
    const worker = new FakeWorker(async (request) => {
      started.release();
      await hold.wait;
      return {
        type: "ranked",
        id: request.id,
        result: coreResult(overlayDigest(request.overlay)),
      };
    });
    const ranker = new Ranker(
      { overlay: async () => structuredClone(overlay) },
      session,
      async ({ snapshot, view }) => ({ snapshot, view, id: hash("a"), base: makeBase(view) }),
      () => worker,
    );
    const answer = ranker.rank(word("1"), makeWordResponse(hash("a")));
    await started.wait;
    if (change === "identity") session.identity = key("2");
    else overlay.work = 10000;
    hold.release();
    const ranking = await answer;
    assert.equal(worker.messages.length, 2);
    assert.equal(ranking.overlay, overlayDigest(worker.messages[1]!.overlay));
    assert.notEqual(ranking.overlay, overlayDigest(worker.messages[0]!.overlay));
  });
}

for (const groupedFirst of [true, false]) {
  test(`plain and grouped reads do not share a running or timed out job, grouped first = ${groupedFirst}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const started = gate();
    const slow = new FakeWorker(() => { started.release(); return null; });
    const next = new FakeWorker();
    const ranker = new Ranker(
      { overlay: async () => emptyOverlay() },
      { identity: null },
      async ({ snapshot, view }) => ({ snapshot, view, id: hash("a"), base: makeBase(view) }),
      () => slow.terminated ? next : slow,
    );
    const read = (withSpelling: boolean) => ranker.rank(word("1"), {
      ...makeWordResponse(hash("a")), withSpelling,
    });
    const first = assert.rejects(read(groupedFirst), /took too long/);
    await started.wait;
    const second = read(!groupedFirst);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(60_000);
    await first;
    assert.equal((await second).scores.length, 1);
    await assert.rejects(read(groupedFirst), /took too long/);
    await read(!groupedFirst);
    assert.equal(next.messages.length, 1);
  });
}

test("completed plain and grouped rankings survive a held reply separately", async () => {
  const hold = gate();
  const started = gate();
  const worker = new FakeWorker(async request => {
    started.release();
    await hold.wait;
    return {
      type: "ranked", id: request.id,
      result: coreResult(overlayDigest(request.overlay)),
    };
  });
  const ranker = new Ranker(
    { overlay: async () => emptyOverlay() },
    { identity: null },
    async ({ snapshot, view }) => ({ snapshot, view, id: hash("a"), base: makeBase(view) }),
    () => worker,
  );
  const read = (withSpelling: boolean) =>
    ranker.rank(word("1"), { ...makeWordResponse(hash("a")), withSpelling });
  const grouped = read(true);
  await started.wait;
  const plain = read(false);
  await new Promise(resolve => setImmediate(resolve));
  hold.release();
  await Promise.all([plain, grouped]);
  assert.equal(worker.messages.length, 2);
  await Promise.all([read(true), read(false)]);
  assert.equal(worker.messages.length, 2);
});
