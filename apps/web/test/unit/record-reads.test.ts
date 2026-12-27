import { before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  initializeCore,
  createEvent,
  canonicalize,
  utf8,
  wordId,
} from "../../../../packages/core/src/index.ts";

(globalThis as { location?: unknown }).location = {
  host: "local.test",
  origin: "http://local.test",
};

const seed = new Uint8Array(32).fill(83);
const definition = {
  word: { language: "jbo" as const, spelling: "broda" },
  language: "en",
  text: [["A minimal definition."]],
  classification: { kind: "gismu" },
  license: { expression: "CC0-1.0" },
};
const snapshot = "sha256:" + "ab".repeat(32);

type Mode = "ok" | "body-500" | "tamper-body" | "tamper-envelope";

let publication: { envelope: { id: string }; body: unknown };
let bodyText = "";
let mode: Mode = "ok";
let events = 0;
let bodies = 0;

before(async () => {
  await initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
  publication = createEvent(
    seed,
    [],
    "1".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(definition.word),
      language: "en",
      parents: [],
      origin: "native",
    },
    definition,
  );
  bodyText = canonicalize(utf8(JSON.stringify(publication.body)));
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/events/")) {
      events += 1;
      if (mode === "tamper-envelope") {
        return new Response(JSON.stringify({ id: "tampered" }), { status: 200 });
      }
      return new Response(JSON.stringify(publication.envelope), { status: 200 });
    }
    if (url.includes("/bodies/")) {
      bodies += 1;
      if (mode === "body-500") {
        return new Response(
          JSON.stringify({ message: "The body failed.", code: "failed" }),
          { status: 500 },
        );
      }
      if (mode === "tamper-body") {
        return new Response(
          JSON.stringify({ text: [["SECRET TEXT"]] }),
          { status: 200 },
        );
      }
      return new Response(bodyText, { status: 200 });
    }
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
});

async function api() {
  return import("../../src/data/api.ts");
}

async function reset() {
  mode = "ok";
  events = 0;
  bodies = 0;
  (await api()).clearRecordCache();
}

test("a failed body keeps the verified envelope for the next read", async () => {
  await reset();
  mode = "body-500";
  const client = await api();
  const failed = await client.loadRecord(publication.envelope.id);
  assert.equal(failed.body, null);
  assert.match(failed.bodyError ?? "", /The body failed/);
  mode = "ok";
  const loaded = await client.loadRecord(publication.envelope.id);
  assert.equal(loaded.bodyError, null);
  assert.equal(JSON.stringify(loaded.body).includes("A minimal definition."), true);
  assert.equal(events, 1, `events ${events} bodies ${bodies}`);
  assert.equal(bodies, 2, `events ${events} bodies ${bodies}`);
  assert.equal(
    (failed.bodyCause as { status?: number } | undefined)?.status,
    500,
  );
});

test("loadEnvelope and loadRecord share one envelope read", async () => {
  await reset();
  const client = await api();
  const envelope = await client.loadEnvelope(publication.envelope.id);
  const loaded = await client.loadRecord(publication.envelope.id);
  assert.equal(envelope.id, loaded.envelope.id);
  assert.equal(events, 1, `events ${events} bodies ${bodies}`);
  assert.equal(bodies, 1, `events ${events} bodies ${bodies}`);
});

test("releaseRecord reads the body again and keeps the envelope", async () => {
  await reset();
  const client = await api();
  await client.loadRecord(publication.envelope.id);
  client.releaseRecord(publication.envelope.id);
  await client.loadRecord(publication.envelope.id);
  assert.equal(events, 1, `events ${events} bodies ${bodies}`);
  assert.equal(bodies, 2, `events ${events} bodies ${bodies}`);
});

test("an aborted caller does not cancel the shared read", async () => {
  await reset();
  const client = await api();
  const signal = AbortSignal.abort();
  const loaded = await client.loadRecord(publication.envelope.id, undefined, {
    signal,
  });
  assert.equal(loaded.bodyError, null);
  assert.equal(JSON.stringify(loaded.body).includes("A minimal definition."), true);
  assert.equal(events, 1);
});

test("a different snapshot or peer does not share the envelope", async () => {
  await reset();
  const client = await api();
  await client.loadRecord(publication.envelope.id);
  await client.loadRecord(publication.envelope.id, snapshot);
  await client.loadRecord(publication.envelope.id, undefined, {
    peer: { id: "peer-b", base: "/api/v1", label: "b" },
  });
  assert.equal(events, 3);
  assert.equal(bodies, 3);
});

test("clearRecordCache reads the envelope again", async () => {
  await reset();
  const client = await api();
  await client.loadRecord(publication.envelope.id);
  client.clearRecordCache();
  await client.loadRecord(publication.envelope.id);
  assert.equal(events, 2);
  assert.equal(bodies, 2);
});

test("a body that fails its hash check does not become text", async () => {
  await reset();
  mode = "tamper-body";
  const loaded = await (await api()).loadRecord(publication.envelope.id);
  assert.equal(loaded.body, null);
  assert.match(loaded.bodyError ?? "", /hash/);
  assert.equal(JSON.stringify(loaded).includes("SECRET TEXT"), false);
});

test("a tampered envelope is not cached", async () => {
  await reset();
  mode = "tamper-envelope";
  const client = await api();
  await assert.rejects(() => client.loadRecord(publication.envelope.id));
  mode = "ok";
  const loaded = await client.loadRecord(publication.envelope.id);
  assert.equal(loaded.bodyError, null);
  assert.equal(events, 2, `events ${events} bodies ${bodies}`);
});
