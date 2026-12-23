import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PeerDelivery } from "../../src/data/store.ts";
import {
  barrier,
  first,
  json,
  notFound,
  nth,
  profile,
  receiptFor,
  REFUSED,
  rig,
  rowFor,
  variantBytes,
  variantHash,
  variants,
} from "./delivery-rig.ts";

/** The rig with one record and one recipient. */
function fixture(t: TestContext, signed = profile(9)) {
  const f = rig(t);
  const [item] = f.add(rowFor(signed));
  return Object.assign(f, {
    item,
    /** Fails the next saves of one kind of outcome for the record. */
    failSaves(count: number, kind: (next: PeerDelivery) => boolean) {
      f.control.failOutcome = (id, _peer, next) =>
        id === item.id && kind(next) && count-- > 0;
    },
    kinds: () => f.requests.map(({ kind }) => kind),
  });
}
const isAccepted = (next: PeerDelivery) => next.state === "accepted";

test("automatic delivery replays a failed receipt write locally with its send mark", async (t) => {
  const f = fixture(t);
  f.failSaves(2, isAccepted);
  await f.engine.tick().catch(() => {});
  const sent = f.peer();
  assert.ok(sent.sendAttempt);
  assert.equal(sent.sendStarted, Date.now());
  assert.deepEqual(f.kinds(), ["post"]);
  // The first local retry runs after 1 s and fails. The second runs 2 s
  // later and commits. No request goes to the server.
  await f.advance(999);
  assert.deepEqual(f.peer(), sent);
  await f.advance(1);
  assert.deepEqual(f.peer(), sent);
  await f.advance(2_000);
  assert.equal(f.peer().state, "accepted");
  assert.deepEqual(f.kinds(), ["post"]);
  assert.equal(f.row().transport, f.item.transport);
  await f.advance(120_000);
  assert.deepEqual(f.kinds(), ["post"]);
});

test("a direct delivery failure rejects to the caller and still retries", async (t) => {
  const f = fixture(t);
  f.failSaves(1, isAccepted);
  await assert.rejects(f.engine.deliver(f.item.id, true), {
    name: "QuotaExceededError",
  });
  await f.advance(1_000);
  assert.deepEqual(f.kinds(), ["post"]);
  assert.equal(f.peer().state, "accepted");
});

test("a failed acceptance save of a refused record replays locally without a request", async (t) => {
  const f = fixture(t);
  Object.assign(f.item.peers.self, REFUSED, { attempts: 0 });
  f.server(f.item.id, "self").holds = "full";
  f.failSaves(1, isAccepted);
  await assert.rejects(f.engine.tryNow(f.item.id), {
    name: "QuotaExceededError",
  });
  assert.equal(f.peer().state, "refused");
  assert.deepEqual(f.kinds(), ["receipt"]);
  // The saved refusal hides the pending acceptance until the local write
  // commits. It recovers without a user action.
  await f.advance(1_000);
  assert.deepEqual(f.kinds(), ["receipt"]);
  assert.equal(f.peer().state, "accepted");
  assert.equal(f.row().transport, f.item.transport);
});

for (const failSave of [true, false]) {
  test(`a failed envelope read retries verification ${failSave ? "after a failed receipt save" : "after reopening the engine"}`, async (t) => {
    const f = fixture(t, variants[1]);
    const receipt = receiptFor(f.item, { envelope_hash: variantHash });
    assert.notEqual(receipt.envelope_hash, receiptFor(f.item).envelope_hash);
    let reads = 0;
    f.control.respond = ({ kind }) => {
      if (kind !== "envelope")
        return json(kind === "post" ? 201 : 200, receipt);
      if (++reads === (failSave ? 2 : 1))
        throw new TypeError("The connection to the envelope endpoint dropped.");
      return new Response(variantBytes);
    };
    if (failSave) {
      // The first envelope read verifies the variant. The acceptance save
      // fails, and a local replay commits it without another request.
      f.failSaves(1, isAccepted);
      await assert.rejects(f.engine.tryNow(f.item.id), {
        name: "QuotaExceededError",
      });
      await f.advance(1_000);
    } else {
      // Reuse only persisted state after the envelope read fails.
      const saved = await f.engine.tryNow(f.item.id);
      assert.equal(saved?.peers.self.verifyReceipt, true);
      f.reload();
      await f.advance(15_000);
      await f.engine.tick();
    }
    assert.deepEqual(
      f.kinds(),
      failSave
        ? ["post", "envelope"]
        : ["post", "envelope", "receipt", "envelope"],
    );
    assert.equal(f.peer().state, "accepted");
    assert.equal(f.row().transport, f.item.transport);
  });
}

test("a saved refusal hides a pending verification until its local write commits", async (t) => {
  const f = fixture(t, variants[1]);
  Object.assign(f.item.peers.self, REFUSED, { attempts: 0 });
  const receipt = receiptFor(f.item, { envelope_hash: variantHash });
  let lookups = 0;
  let envelopes = 0;
  f.control.respond = ({ kind }) => {
    assert.notEqual(kind, "post");
    if (kind === "receipt")
      return ++lookups === 2 ? notFound() : json(200, receipt);
    if (++envelopes === 1) throw new TypeError("The envelope read failed.");
    return new Response(variantBytes);
  };
  f.failSaves(1, (next) => next.verifyReceipt === true);
  await assert.rejects(f.engine.tryNow(f.item.id), {
    name: "QuotaExceededError",
  });
  assert.equal(lookups, 1);
  assert.equal(f.peer().state, "refused");
  // The local write saves the open verification. No request runs meanwhile.
  await f.advance(1_000);
  assert.equal(lookups, 1);
  assert.equal(f.peer().verifyReceipt, true);
  // The saved check runs on its network time. A 404 keeps it open.
  await f.advance(14_000);
  assert.equal(lookups, 2);
  assert.equal(f.peer().verifyReceipt, true);
  assert.equal(f.peer().state, "unknown");
  await f.advance(30_000);
  assert.equal(lookups, 3);
  assert.equal(envelopes, 2);
  assert.equal(f.peer().state, "accepted");
  assert.equal(f.row().transport, f.item.transport);
});

test("one record's repeated receipt write failure leaves other records due", async (t) => {
  const f = fixture(t);
  const [independent, dependent] = f.add(
    rowFor(profile(10), ["self"], "unrelated"),
    rowFor(profile(11), ["self"], f.item.group, 1),
  );
  const sent = () => f.requests.map(({ id }) => id);
  f.failSaves(3, isAccepted);
  await f.engine.tick();
  // The tab knows that the server accepted the first record, so its
  // dependent does not wait for the failed save.
  assert.deepEqual(sent(), [f.item.id, dependent.id, independent.id]);
  assert.equal(f.records.get(independent.id)?.peers.self.state, "accepted");
  // Local retries after 1 s and 2 s fail, the one 4 s later commits.
  for (let second = 1; second <= 6; second++) {
    await f.advance(1_000);
    assert.equal(f.peer().state, "queued");
  }
  await f.advance(1_000);
  assert.equal(f.peer().state, "accepted");
  assert.equal(f.row().transport, f.item.transport);
  assert.deepEqual(f.kinds(), ["post", "post", "post"]);
  assert.deepEqual(sent(), [f.item.id, dependent.id, independent.id]);
});

test("an unrepresentable Retry-After falls back to a finite receipt retry", async (t) => {
  const f = fixture(t);
  f.control.respond = ({ kind }) =>
    kind === "post"
      ? json(503, { message: "Retry later" }, "9".repeat(309))
      : json(200, receiptFor(f.item));
  await f.engine.tick();
  assert.equal(f.peer().nextAttempt, Date.now() + 15_000);
  await f.advance(15_000);
  assert.deepEqual(f.kinds(), ["post", "receipt"]);
  assert.equal(f.peer().state, "accepted");
  assert.equal(f.row().transport, f.item.transport);
});

test("a failed refusal save replays the refusal locally without another request", async (t) => {
  const f = fixture(t);
  f.control.respond = ({ kind }) =>
    kind === "post" ? json(422, { message: "Refused" }) : notFound();
  f.failSaves(1, (next) => next.state === "refused");
  await f.engine.tick();
  assert.ok(f.peer().sendAttempt);
  await f.advance(1_000);
  assert.deepEqual(f.kinds(), ["post"]);
  assert.equal(f.peer().state, "refused");
  assert.equal(f.peer().nextAttempt, null);
  await f.advance(60_000);
  assert.deepEqual(f.kinds(), ["post"]);
  assert.equal(f.row().transport, f.item.transport);
});

test("a progress listener cannot interrupt a send after the mark commits", async (t) => {
  const f = fixture(t);
  let received = false;
  f.engine.subscribe((items) => {
    if (items[0]?.peers.self.sendAttempt)
      throw new Error("Test listener failure.");
  });
  f.engine.subscribe((items) => {
    received ||= items[0]?.peers.self.state === "accepted";
  });
  await f.flush();
  await f.engine.tick();
  assert.deepEqual(f.kinds(), ["post"]);
  assert.ok(received);
  assert.equal(f.peer().state, "accepted");
});

for (const source of ["tick", "schedule", "dependencies"] as const) {
  test(`delivery recovers after the ${source} list read fails`, async (t) => {
    const f = fixture(t);
    f.control.failList = nth(1);
    if (source === "tick") await f.engine.tick();
    // The end of a hold reads the list only to arm the timer.
    else if (source === "schedule")
      f.engine.holdAutomatic([f.item.id]).release();
    else {
      // Only a later record of a group reads the list for earlier members.
      f.item.order = 1;
      await assert.rejects(f.engine.deliver(f.item.id, true));
    }
    assert.deepEqual(f.kinds(), []);
    await f.advance(15_000);
    assert.deepEqual(f.kinds(), ["post"]);
    assert.equal(f.peer().state, "accepted");
  });
}

for (const [read, source] of [
  [1, "initial"],
  [2, "after dependencies"],
  [3, "before the peer"],
  [4, "final"],
] as const) {
  test(`delivery recovers after the ${source} record read fails`, async (t) => {
    const f = fixture(t);
    f.control.failRead = nth(read);
    await f.engine.deliver(f.item.id, true).catch(() => {});
    await f.advance(15_000);
    assert.deepEqual(f.kinds(), ["post"]);
    assert.equal(f.peer().state, "accepted");
  });
}

test("a failed mark write sends nothing until a later attempt commits a mark", async (t) => {
  const f = fixture(t);
  f.control.failMark = first(1);
  await f.engine.tick();
  // Nothing was sent, so nothing is saved. The row stays as it was.
  assert.deepEqual(f.kinds(), []);
  assert.equal(f.peer().state, "queued");
  assert.equal(f.peer().sendAttempt, undefined);
  await f.advance(15_000);
  // The later attempt rereads the row and commits its own mark.
  assert.deepEqual(f.kinds(), ["post"]);
  assert.equal(f.peer().state, "accepted");
});

test("an older schedule read cannot remove the retry timer for a failed write", async (t) => {
  const f = fixture(t);
  const list = f.store.list;
  const older = barrier();
  let reads = 0;
  f.store.list = async () => {
    if (++reads !== 2) return list();
    await older.opened;
    return [];
  };
  f.item.peers.self.nextAttempt = Date.now() + 1000;
  await f.engine.tick();
  f.engine.holdAutomatic([f.item.id]).release();
  f.item.peers.self.nextAttempt = Date.now();
  f.failSaves(1, isAccepted);
  await f.engine.deliver(f.item.id, true).catch(() => {});
  older.open();
  await f.advance(15_000);
  // The local write retry survives the older read. It needs no request.
  assert.deepEqual(f.kinds(), ["post"]);
  assert.equal(f.peer().state, "accepted");
});

for (const action of ["invalidate", "discard", "resume"] as const) {
  test(`${action} keeps delivery active after a listener throws`, async (t) => {
    const f = fixture(t);
    if (action === "resume") f.item.stopped = true;
    let failNotice = false;
    f.engine.subscribe(() => {
      if (!failNotice) return;
      failNotice = false;
      throw new Error("Test listener failure.");
    });
    await f.flush();
    failNotice = true;
    // Storage refuses to discard a record that is not stopped.
    if (action === "discard")
      await assert.rejects(f.engine.discard(f.item.id), /Stop retrying/);
    else await f.engine[action](f.item.id);
    await f.advance(250);
    assert.deepEqual(f.kinds(), ["post"]);
    assert.equal(f.peer().state, "accepted");
  });
}
