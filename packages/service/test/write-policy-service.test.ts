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
import type { WritePolicy } from "../src/write-gate.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";
import { waitFor } from "./fixtures/wait-for.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

let nonceCounter = 0;
function definition(seedByte: number) {
  const word = { language: "jbo" as const, spelling: "klama" };
  return createEvent(
    new Uint8Array(32).fill(seedByte),
    [],
    String(++nonceCounter).padStart(32, "0"),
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
      text: [["x1 goes to x2"]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: "go", sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: { expression: "CC0-1.0", url: null, attribution: "policy" },
      legacy: null,
    },
  );
}

function fixture() {
  let policy: WritePolicy = { writes: "open", refusedKeys: new Set(), refusedBodies: new Set<string>() };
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
      serverId: "write-policy-service",
      policyUrl: "https://example.invalid/policy",
      allowPrototypeBatch: true,
      writePolicy: () => policy,
    },
  );
  const post = (path: string, body: BodyInit, type = "application/json") =>
    service.fetch(
      new Request(`http://localhost/api/v1${path}`, {
        method: "POST",
        headers: { "content-type": type },
        body,
        duplex: "half",
      } as RequestInit),
      "198.51.100.1",
    );
  return {
    service,
    coordinator,
    puts,
    post,
    setPolicy: (next: WritePolicy) => {
      policy = next;
    },
    refuse: (key: string) => {
      policy = { writes: "open", refusedKeys: new Set([key]), refusedBodies: new Set<string>() };
    },
    stop: () => {
      policy = { writes: "stopped", refusedKeys: new Set(), refusedBodies: new Set<string>() };
    },
  };
}

test("5: an unfinished upload is released under the new key rule", async () => {
  const f = fixture();
  const event = definition(1);
  const text = utf8(JSON.stringify(event));
  let finish!: () => void;
  const rest = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let sentFirst = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        controller.enqueue(text.slice(0, 10));
        return;
      }
      await rest;
      controller.enqueue(text.slice(10));
      controller.close();
    },
  });
  const pending = f.post("/events", body);
  await waitFor(() => sentFirst, "the upload started");
  f.refuse(event.envelope.header.issuer);
  finish();
  const answer = await pending;
  assert.equal(answer.status, 403);
  assert.equal(((await answer.json()) as any).code, "admission_refused");
  assert.deepEqual(f.puts, [], "the refused upload stored nothing");
});

test("5: a waiting request is released under the new stop", async () => {
  const f = fixture();
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  // Hold inside the lock, past the inner recheck: this admission already has
  // its decision and finishes under it.
  const base = f.coordinator.applyAdmission.bind(f.coordinator);
  let hold = true;
  f.coordinator.applyAdmission = async (...args: Parameters<typeof base>) => {
    if (hold) await gate;
    return base(...args);
  };
  const first = f.post("/events", JSON.stringify(definition(1)));
  await waitFor(() => f.puts.length > 0, "the first admission stored objects");
  const waiter = f.post("/events", JSON.stringify(definition(2)));
  const queue = (f.service as any).writeQueue;
  await waitFor(() => queue.waiters.length === 1, "the second request waits");
  f.stop();
  hold = false;
  openGate();
  assert.equal((await first).status, 201, "the active admission finishes");
  const refused = await waiter;
  assert.equal(refused.status, 503);
  assert.equal(((await refused.json()) as any).code, "writes_stopped");
  assert.equal(refused.headers.get("retry-after"), "300");
});

test("5: a waiting request is released under a new key refusal", async () => {
  const f = fixture();
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  // Hold inside the lock, past the inner recheck: this admission already has
  // its decision and finishes under it.
  const base = f.coordinator.applyAdmission.bind(f.coordinator);
  let hold = true;
  f.coordinator.applyAdmission = async (...args: Parameters<typeof base>) => {
    if (hold) await gate;
    return base(...args);
  };
  const first = f.post("/events", JSON.stringify(definition(1)));
  await waitFor(() => f.puts.length > 0, "the first admission stored objects");
  const second = definition(1);
  const waiter = f.post("/events", JSON.stringify(second));
  const queue = (f.service as any).writeQueue;
  await waitFor(() => queue.waiters.length === 1, "the second request waits");
  f.refuse(second.envelope.header.issuer);
  hold = false;
  openGate();
  assert.equal((await first).status, 201);
  const refused = await waiter;
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as any).code, "admission_refused");
});

test("5: a refused issuer in a valid batch stores no part of it", async () => {
  const f = fixture();
  const good = definition(1);
  const refused = definition(2);
  f.refuse(refused.envelope.header.issuer);
  const answer = await f.post(
    "/prototype/batch",
    [good, refused].map((event) => JSON.stringify(event)).join("\n") + "\n",
    "application/x-ndjson",
  );
  assert.equal(answer.status, 403);
  assert.equal(((await answer.json()) as any).code, "admission_refused");
  assert.deepEqual(f.puts, []);
  assert.deepEqual(f.coordinator.state.events, {});
});

test("5: reads, search and the manifest work during a stop", async () => {
  const f = fixture();
  const event = definition(1);
  assert.equal((await f.post("/events", JSON.stringify(event))).status, 201);
  f.stop();
  for (const path of [
    "/manifest",
    `/events/${event.envelope.id}`,
    "/capabilities",
    "/inventory?kind=events&limit=1",
  ]) {
    const answer = await f.service.fetch(
      new Request(`http://localhost/api/v1${path}`),
    );
    assert.equal(answer.status, 200, path);
  }
  const live = await f.service.fetch(
    new Request("http://localhost/api/health/live"),
  );
  assert.equal(live.status, 200);
  // The stop still refuses a new write.
  assert.equal(
    (await f.post("/events", JSON.stringify(definition(2)))).status,
    503,
  );
});
