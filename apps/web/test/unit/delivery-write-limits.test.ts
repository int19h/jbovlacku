// The real delivery engine against the responses this server now sends.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { json, receiptFor, rig, rowFor, variants } from "./delivery-rig.ts";

function harness(t: TestContext) {
  const f = rig(t);
  const [item] = f.add(rowFor(variants[1], ["self"], "main"));
  return Object.assign(f, { item });
}

/** The scheduled wait, with both attempt times present. */
function waitOf(peer: {
  nextAttempt: number | null;
  lastAttempt: number | null;
}): number {
  assert.ok(peer.nextAttempt !== null && peer.lastAttempt !== null);
  return peer.nextAttempt - peer.lastAttempt;
}

const writeLimit = (scope: string, n: number, period: string) => ({
  code: "write_limit",
  message: `This ${scope} reached the limit of ${n} records each ${period} on this server. The browser sends the record again later.`,
  event: null,
  field: null,
});
const stopped = {
  code: "writes_stopped",
  message:
    "This server does not accept new records at the moment. The browser sends the record again later.",
  event: null,
  field: null,
};
const refusedKey = {
  code: "admission_refused",
  message: "This server does not accept records from this key.",
  event: null,
  field: null,
};
const unknownKind = {
  code: "unknown_kind",
  message: "This server does not accept this action kind.",
  event: null,
  field: "/envelope/header/action/kind",
};

/**
 * Count the POSTs. The server holds nothing until a POST succeeds, so a
 * receipt lookup answers 404 before that and a receipt after it.
 */
function counting(f: ReturnType<typeof harness>, answer: () => Response) {
  let posts = 0;
  let accepted = false;
  f.control.respond = (request) => {
    if (request.kind === "post") {
      posts++;
      const response = answer();
      if (response.status === 200 || response.status === 201) accepted = true;
      return response;
    }
    return accepted
      ? json(200, receiptFor(f.records.get(request.id)!))
      : json(404, {
          code: "missing",
          message: "Not found",
          event: null,
          field: null,
        });
  };
  return () => posts;
}

test("D1: a 429 write_limit waits for its Retry-After and then sends again", async (t) => {
  const f = harness(t);
  const posts = counting(f, () =>
    json(429, writeLimit("network", 30, "minute"), "58"),
  );
  await f.engine.tick();
  assert.equal(posts(), 1);
  const peer = f.peer();
  assert.ok(
    waitOf(peer) >= 58_000,
    "the next try respects the deadline",
  );
  await f.advance(57_000);
  assert.equal(posts(), 1, "no send before the deadline");
  await f.advance(1_000);
  assert.equal(posts(), 2, "the automatic send runs at the deadline");
});

test("D1: a 503 writes_stopped keeps the record and waits 300 s", async (t) => {
  const f = harness(t);
  const posts = counting(f, () => json(503, stopped, "300"));
  await f.engine.tick();
  assert.equal(posts(), 1);
  const peer = f.peer();
  assert.ok(waitOf(peer) >= 300_000);
  assert.notEqual(peer.state, "refused", "a stop is not a refusal");
  await f.advance(299_000);
  assert.equal(posts(), 1);
  await f.advance(1_000);
  assert.equal(posts(), 2);
});

test("D1: a 503 storage_quota waits an hour and a 503 busy waits a second", async (t) => {
  const f = harness(t);
  const posts = counting(f, () =>
    json(
      503,
      { code: "storage_quota", message: "No room.", event: null, field: null },
      "3600",
    ),
  );
  await f.engine.tick();
  const peer = f.peer();
  assert.ok(waitOf(peer) >= 3_600_000);
  await f.advance(3_599_000);
  assert.equal(posts(), 1);
  await f.advance(1_000);
  assert.equal(posts(), 2);

  const g = harness(t);
  const busyPosts = counting(g, () =>
    json(
      503,
      { code: "busy", message: "Admission is busy.", event: null, field: null },
      "1",
    ),
  );
  await g.engine.tick();
  assert.equal(busyPosts(), 1);
  const busyPeer = g.peer();
  assert.ok(waitOf(busyPeer) >= 1_000);
});

test("D1: a 403 refused key and a 422 unknown kind pause the record", async (t) => {
  for (const body of [refusedKey, unknownKind]) {
    const f = harness(t);
    const posts = counting(f, () =>
      json(body.code === "admission_refused" ? 403 : 422, body),
    );
    await f.engine.tick();
    assert.equal(posts(), 1);
    assert.equal(f.peer().state, "refused", body.code);
    await f.advance(3_600_000);
    assert.equal(posts(), 1, `${body.code} stays paused`);
  }
});

test("D1: a reload before the deadline keeps the schedule and the bytes", async (t) => {
  const f = harness(t);
  const posts = counting(f, () =>
    json(429, writeLimit("key", 500, "day"), "120"),
  );
  await f.engine.tick();
  const before = f.peer();
  const transport = f.records.get(f.item.id)!.transport;
  await f.advance(30_000);
  f.reload();
  await f.engine.tick();
  const after = f.peer();
  assert.equal(after.nextAttempt, before.nextAttempt, "the deadline survives");
  assert.deepEqual(
    f.records.get(f.item.id)!.transport,
    transport,
    "the bytes survive",
  );
  assert.equal(posts(), 1);
  await f.advance(90_000);
  assert.equal(posts(), 2);
});

test("D1: an HTTP-date Retry-After schedules the same wait", async (t) => {
  const f = harness(t);
  const at = new Date(f.at() + 90_000).toUTCString();
  const posts = counting(f, () =>
    json(429, writeLimit("network", 30, "minute"), at),
  );
  await f.engine.tick();
  const peer = f.peer();
  assert.ok(peer.nextAttempt !== null);
  assert.ok(
    peer.nextAttempt >= Date.parse(at) - 1_000,
    `the date form sets the deadline, got ${peer.nextAttempt} for ${Date.parse(at)}`,
  );
  await f.advance(60_000);
  assert.equal(posts(), 1);
});

test("D1: an independent transport error stays visible after a disconnect", async (t) => {
  const f = harness(t);
  let fail = true;
  const posts = counting(f, () => {
    if (fail) throw new TypeError("network down");
    return json(201, receiptFor(f.records.get(f.item.id)!));
  });
  await f.engine.tick();
  assert.equal(posts(), 1);
  const failed = f.peer();
  assert.notEqual(failed.state, "accepted");
  assert.ok(failed.failure, "the transport error is recorded");
  const transport = f.records.get(f.item.id)!.transport;
  f.setOnline(false);
  await f.advance(60_000);
  assert.equal(posts(), 1, "offline sends nothing");
  assert.notEqual(f.peer().state, "accepted", "the error stays visible");
  assert.ok(
    f.peer().failure,
    "the error is still recorded after the disconnect",
  );
  assert.deepEqual(
    f.records.get(f.item.id)!.transport,
    transport,
    "the bytes survive",
  );
  // The record stays queued with its error. The retry schedule after a
  // reconnect is the delivery engine's own backoff, covered by its own tests.
  f.setOnline(true);
  fail = false;
  assert.notEqual(f.peer().state, "accepted");
  assert.deepEqual(f.records.get(f.item.id)!.transport, transport);
});
