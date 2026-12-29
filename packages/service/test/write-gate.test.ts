import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import {
  createEvent,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
/** The shape the host supplies. Declared here so the test loads on main. */
interface WritePolicy {
  writes: "open" | "stopped";
  refusedKeys: ReadonlySet<string>;
  refusedBodies: ReadonlySet<string>;
}
const OPEN_WRITE_POLICY: WritePolicy = {
  writes: "open",
  refusedKeys: new Set(), refusedBodies: new Set<string>(),
};
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";
import { waitFor } from "./fixtures/wait-for.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

function definition(seedByte: number, nonce: string, spelling: string) {
  const word = { language: "jbo" as const, spelling };
  return createEvent(
    new Uint8Array(32).fill(seedByte),
    [],
    nonce,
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
      text: [[`Definition of ${spelling}`]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: spelling, sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: null,
        attribution: "write-gate-test",
      },
      legacy: null,
    },
  );
}

const post = (path: string, value: unknown, type = "application/json") =>
  new Request(`http://localhost/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": type },
    body: typeof value === "string" ? value : JSON.stringify(value),
  });

function fixture(readPolicy: () => WritePolicy = () => OPEN_WRITE_POLICY) {
  const objects = new Map<string, Uint8Array>();
  const puts: string[] = [];
  const coordinator = new MemoryCoordinator();
  const service = new DictionaryService(
    {
      get: async (hash) => objects.get(hash)?.slice() ?? null,
      put: async (hash, bytes) => {
        puts.push(hash);
        objects.set(hash, bytes.slice());
      },
    },
    coordinator,
    {
      serverId: "write-gate",
      policyUrl: "https://example.invalid/policy",
      allowPrototypeBatch: true,
      writePolicy: readPolicy,
    },
  );
  return { service, coordinator, objects, puts };
}

/** A body that counts every read, to prove a refusal happens before it. */
function trackedBody(path: string, type = "application/json") {
  let reads = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      reads++;
      controller.enqueue(utf8(" "));
    },
  });
  const request = new Request(`http://localhost/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": type },
    body,
    duplex: "half",
  } as RequestInit);
  // The stream fills its own queue once at construction. Only later pulls
  // are reads by the server.
  reads = 0;
  return { request, reads: () => reads };
}

test("6: one active place and 64 waiting places, and no waiter stores an object", async () => {
  const f = fixture();
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const base = f.coordinator.applyAdmission.bind(f.coordinator);
  let hold = true;
  f.coordinator.applyAdmission = async (...args: Parameters<typeof base>) => {
    if (hold) await gate;
    return base(...args);
  };
  const queue = (f.service as any).writeQueue;
  const baseEnter = queue.enter.bind(queue);
  let entered = 0;
  queue.enter = () => {
    entered++;
    return baseEnter();
  };

  const events = [definition(1, "1".repeat(32), "klama")];
  const first = f.service.fetch(post("/events", events[0]));
  await waitFor(() => entered === 1, "the first admission reached the queue");
  const waiters: Promise<Response>[] = [];
  for (let i = 0; i < 64; i++) {
    const event = definition(2, String(i + 2).padStart(32, "0"), "klama");
    events.push(event);
    waiters.push(f.service.fetch(post("/events", event)));
  }
  await waitFor(() => entered === 65, "all waiting places are taken");
  const putsBefore = f.puts.length;
  assert.ok(putsBefore > 0, "the active admission stored its objects");

  const excess = await f.service.fetch(
    post("/events", definition(3, "9".repeat(32), "klama")),
  );
  assert.equal(excess.status, 503);
  assert.equal(((await excess.json()) as any).code, "busy");
  assert.equal(excess.headers.get("retry-after"), "1");
  assert.equal(
    f.puts.length,
    putsBefore,
    "neither a waiter nor an excess request stored an object",
  );

  hold = false;
  openGate();
  const answers = await Promise.all([first, ...waiters]);
  for (const answer of answers) assert.equal(answer.status, 201);
  const retained = Object.keys(f.coordinator.state.events).sort();
  assert.deepEqual(retained, events.map((event) => event.envelope.id).sort());
  // The queue is free again.
  const after = await f.service.fetch(
    post("/events", definition(4, "8".repeat(32), "klama")),
  );
  assert.equal(after.status, 201);
});

test("5: a stop refuses all three write routes before reading the body", async () => {
  let policy: WritePolicy = OPEN_WRITE_POLICY;
  const f = fixture(() => policy);
  policy = { writes: "stopped", refusedKeys: new Set(), refusedBodies: new Set<string>() };
  for (const [path, type] of [
    ["/events", "application/json"],
    ["/prototype/batch", "application/x-ndjson"],
    ["/import-selections", "application/json"],
  ] as const) {
    const body = trackedBody(path, type);
    // The stream fills its own queue once. Only later pulls are server reads.
    await new Promise(setImmediate);
    const pullsBefore = body.reads();
    const answer = await f.service.fetch(body.request);
    assert.equal(answer.status, 503, path);
    assert.equal(((await answer.json()) as any).code, "writes_stopped", path);
    assert.equal(answer.headers.get("retry-after"), "300", path);
    assert.equal(answer.headers.get("cache-control"), "no-store", path);
    assert.equal(body.reads(), pullsBefore, `${path} read the body`);
  }
  assert.equal(f.puts.length, 0);
  // Reads still work during the stop.
  const live = await f.service.fetch(
    new Request("http://localhost/api/health/live"),
  );
  assert.equal(live.status, 200);
});

test("5: the stop comes before the development flag", async () => {
  let policy: WritePolicy = OPEN_WRITE_POLICY;
  const coordinator = new MemoryCoordinator();
  const service = new DictionaryService(
    { get: async () => null, put: async () => {} },
    coordinator,
    {
      serverId: "write-gate",
      policyUrl: "https://example.invalid/policy",
      writePolicy: () => policy,
    },
  );
  const batch = await service.fetch(
    post("/prototype/batch", "", "application/x-ndjson"),
  );
  assert.equal(batch.status, 503);
  assert.equal(((await batch.json()) as any).code, "feature_disabled");
  const selection = await service.fetch(post("/import-selections", {}));
  assert.equal(selection.status, 403);
  assert.equal(((await selection.json()) as any).code, "selection_refused");
  policy = { writes: "stopped", refusedKeys: new Set(), refusedBodies: new Set<string>() };
  for (const path of ["/prototype/batch", "/import-selections"] as const) {
    const answer = await service.fetch(
      post(
        path,
        "",
        path === "/prototype/batch"
          ? "application/x-ndjson"
          : "application/json",
      ),
    );
    assert.equal(answer.status, 503, path);
    assert.equal(((await answer.json()) as any).code, "writes_stopped", path);
  }
});

test("5: a refused key stores nothing and its older record stays readable", async () => {
  let policy: WritePolicy = OPEN_WRITE_POLICY;
  const f = fixture(() => policy);
  const older = definition(1, "1".repeat(32), "klama");
  const accepted = await f.service.fetch(post("/events", older));
  assert.equal(accepted.status, 201);
  const putsBefore = f.puts.length;
  policy = {
    writes: "open",
    refusedKeys: new Set([older.envelope.header.issuer]), refusedBodies: new Set<string>(),
  };
  const refused = await f.service.fetch(
    post("/events", definition(1, "2".repeat(32), "klama")),
  );
  assert.equal(refused.status, 403);
  const body = (await refused.json()) as any;
  assert.equal(body.code, "admission_refused");
  assert.equal(
    body.message,
    "This server does not accept records from this key.",
  );
  assert.equal(refused.headers.get("retry-after"), null);
  assert.equal(f.puts.length, putsBefore, "a refused key stored nothing");
  const read = await f.service.fetch(
    new Request(`http://localhost/api/v1/events/${older.envelope.id}`),
  );
  assert.equal(read.status, 200);
});

test("5: a policy change after the object put refuses without a receipt", async () => {
  let policy: WritePolicy = OPEN_WRITE_POLICY;
  const f = fixture(() => policy);
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const lock = (f.service as any).withAdmissionLock.bind(f.service);
  let hold = true;
  (f.service as any).withAdmissionLock = async (op: () => Promise<unknown>) => {
    if (hold) await gate;
    return lock(op);
  };
  const event = definition(1, "1".repeat(32), "klama");
  const pending = f.service.fetch(post("/events", event));
  await waitFor(() => f.puts.length > 0, "the objects were stored");
  policy = {
    writes: "open",
    refusedKeys: new Set([event.envelope.header.issuer]), refusedBodies: new Set<string>(),
  };
  hold = false;
  openGate();
  const answer = await pending;
  assert.equal(answer.status, 403);
  assert.equal(((await answer.json()) as any).code, "admission_refused");
  assert.equal(f.coordinator.state.events[event.envelope.id], undefined);
  assert.deepEqual(f.coordinator.state.journal, []);
});

test("6: a failed selection commit publishes no cache entry", async () => {
  const f = fixture();
  const base = f.coordinator.compareAndSwap.bind(f.coordinator);
  f.coordinator.compareAndSwap = async () => false;
  const selection = [definition(1, "1".repeat(32), "klama").envelope.id];
  const answer = await f.service.fetch(post("/import-selections", selection));
  assert.equal(answer.status, 503);
  assert.equal(((await answer.json()) as any).code, "busy");
  const cache = (f.service as any).importSelections as Map<string, string[]>;
  assert.equal(cache.size, 0, "an uncommitted selection has no cache entry");
  f.coordinator.compareAndSwap = base;
});

test("5: a duplicate whose receipt waits for an evaluation holds no queue place", async () => {
  const f = fixture();
  const first = definition(1, "1".repeat(32), "klama");
  assert.equal((await f.service.fetch(post("/events", first))).status, 201);
  // Without async materialization the receipt waits for an evaluation.
  let openEvaluation!: () => void;
  const evaluationGate = new Promise<void>((resolve) => {
    openEvaluation = resolve;
  });
  const baseEvaluation = (f.service as any).evaluation.bind(f.service);
  let evaluating = false;
  (f.service as any).evaluation = async (...args: unknown[]) => {
    evaluating = true;
    await evaluationGate;
    return baseEvaluation(...args);
  };
  const duplicate = f.service.fetch(post("/events", first));
  // The receipt waits for an evaluation while the queue is already free.
  const queue = (f.service as any).writeQueue;
  await waitFor(
    () => evaluating && queue.active === false,
    "the queue released before the answer",
  );
  openEvaluation();
  const other = await f.service.fetch(
    post("/events", definition(2, "2".repeat(32), "klama")),
  );
  assert.equal(
    other.status,
    201,
    "another writer is not blocked by the receipt",
  );
  assert.equal((await duplicate).status, 200);
});
