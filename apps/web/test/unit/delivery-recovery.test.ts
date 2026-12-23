// Delivery recovery after a failed local write. A failed outcome write stays
// in this tab as one immutable write and retries locally. Its recipient gets
// no new request until it commits or a newer saved row supersedes it.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { PeerDelivery } from "../../src/data/store.ts";
import {
  barrier,
  brokenBody,
  canonical,
  core,
  first,
  json,
  nav,
  notFound,
  profile,
  receiptFor,
  reported,
  rig,
  rowFor,
  SENT,
  variantBytes,
  variantHash,
  variants,
  type Kind,
  type Request,
} from "./delivery-rig.ts";
import { isDelivered } from "../../src/data/delivery-summary.ts";
const { OwnState } = await import("../../src/app/context.ts");

const otherBytes = canonical(profile(3).envelope);
const refusedBody = { code: "refused", message: "Refused" };

/** The rig with one record, which most cases use. */
function harness(t: TestContext, { peers = ["self"] } = {}) {
  const f = rig(t);
  const [item] = f.add(rowFor(variants[1], peers, "main"));
  return Object.assign(f, { item });
}
type Harness = ReturnType<typeof harness>;
/** The fields that recovery must reproduce exactly. */
const durable = (peer: PeerDelivery) => ({
  state: peer.state,
  attempts: peer.attempts,
  nextAttempt: peer.nextAttempt,
  receipt: peer.receipt?.envelope_hash ?? null,
  verifyReceipt: peer.verifyReceipt ?? false,
  failure: peer.failure,
});

// ---------------------------------------------------------------------------
// 1. A small reference model for one recipient.
//
// Saved state S, pending result P, server mode, and one user event. The model
// gives the requests after the event and the final saved state. Storage works
// again when the event starts. It does not read the engine.

type Saved = "queued" | "unknown" | "refused";
type Pending = "none" | "accepted" | "refused" | "unknown";
type Server = "holds" | "absent";
type Event = "timer" | "try" | "resume" | "discard";

function model(s: Saved, p: Pending, server: Server, event: Event) {
  // A pending write commits first. Its result becomes the saved state.
  const x: Saved | "accepted" = p === "none" ? s : p;
  const network = (state: Saved | "accepted", explicit: boolean) => {
    if (state === "accepted") return { requests: [], final: "accepted" };
    if (state === "refused" && !explicit)
      return { requests: [], final: "refused" };
    // A saved send mark exists after the first POST, so every attempt but
    // a fresh first send looks up the receipt first.
    const fresh = state === "queued" && p === "none";
    if (fresh) return { requests: ["post"], final: "accepted" };
    return server === "holds"
      ? { requests: ["receipt"], final: "accepted" }
      : { requests: ["receipt", "post"], final: "accepted" };
  };
  if (event === "discard")
    return {
      requests: [],
      final: x === "accepted" ? "accepted" : "deleted",
    };
  if (event === "timer") return network(x, false);
  // Resume makes a refusal unknown. Try now retries it.
  return network(x === "refused" && event === "resume" ? "unknown" : x, true);
}

async function buildState(f: Harness, s: Saved, p: Pending) {
  const self = f.item.peers.self;
  if (s !== "queued")
    Object.assign(self, {
      state: s,
      attempts: 1,
      nextAttempt: s === "refused" ? null : 10_000,
      failure: s === "refused" ? "refused" : "server",
      sendAttempt: "older",
      sendStarted: 1,
      attempt: "older",
    });
  if (p === "none") return;
  // One attempt computes P, and its write fails until the event.
  f.control.respond = (request) => {
    if (request.kind === "post")
      return p === "accepted"
        ? Response.json(receiptFor(f.item), { status: 201 })
        : p === "refused"
          ? json(422, refusedBody)
          : json(503, { message: "Busy" });
    return p === "accepted"
      ? Response.json(receiptFor(f.item))
      : p === "refused"
        ? Response.json(
            receiptFor(f.item, { admission: "refused", reasons: ["test"] }),
          )
        : json(500, { message: "Lookup failed" });
  };
  // Outcome rows carry no send mark. Mark writes do.
  f.control.failWrite = (_id, next) =>
    next.peers.self.sendAttempt === undefined;
  await f.engine.tryNow(f.item.id).catch(() => {});
  assert.ok(f.saving(f.item.id), `pending ${p} from ${s}`);
}

for (const s of ["queued", "unknown", "refused"] as Saved[])
  for (const p of ["none", "accepted", "refused", "unknown"] as Pending[])
    for (const server of ["holds", "absent"] as Server[])
      for (const event of ["timer", "try", "resume", "discard"] as Event[])
        test(`model: saved ${s}, pending ${p}, server ${server}, ${event}`, async (t) => {
          const f = harness(t);
          await buildState(f, s, p);
          const before = f.requests.length;
          f.control.failWrite = () => false;
          let held = server === "holds";
          f.control.respond = (request) => {
            if (request.kind === "post") {
              held = true;
              return Response.json(receiptFor(f.item), { status: 201 });
            }
            return held ? Response.json(receiptFor(f.item)) : notFound();
          };
          const expected = model(s, p, server, event);
          if (event === "timer") f.engine.start();
          if (event === "try") await f.engine.tryNow(f.item.id);
          if (event === "resume") {
            await f.engine.stop(f.item.id);
            await f.engine.resume(f.item.id);
          }
          if (event === "discard") {
            await f.engine.stop(f.item.id);
            await f.engine.discard(f.item.id).catch(() => {});
          }
          await f.run(60_000);
          const trace = {
            requests: f.requests.slice(before).map((r) => r.kind),
            final: f.records.has(f.item.id) ? f.peer().state : "deleted",
          };
          assert.deepEqual(
            trace,
            expected,
            `counterexample: ${JSON.stringify({ s, p, server, event, trace })}`,
          );
        });

test("model: two pending recipients commit in either order to the same rows", async (t) => {
  const finals: string[] = [];
  for (const first of ["a", "b"]) {
    const f = harness(t, { peers: ["a", "b"] });
    f.control.respond = (request) =>
      request.peer === "a"
        ? Response.json(receiptFor(f.item), { status: 201 })
        : json(422, refusedBody);
    // Each recipient's outcome write fails until its turn.
    const open = new Set<string>();
    f.control.failWrite = (_id, next) =>
      ["a", "b"].some(
        (peer) =>
          next.peers[peer].sendAttempt === undefined &&
          next.peers[peer].state !== "queued" &&
          !open.has(peer),
      );
    await f.engine.tick();
    assert.equal(f.engine.summary(f.row()).saving, true);
    open.add(first);
    await f.run(2_000);
    open.add(first === "a" ? "b" : "a");
    await f.run(20_000);
    finals.push(JSON.stringify([f.peer("a").state, f.peer("b").state]));
    assert.deepEqual(f.log(), ["0:post", "0:post"]);
  }
  assert.deepEqual(finals, [
    JSON.stringify(["accepted", "refused"]),
    JSON.stringify(["accepted", "refused"]),
  ]);
});

// ---------------------------------------------------------------------------
// 2. Paired traces: the same answers with a working save and with failed
// outcome writes. The failed-save trace makes no request until its write
// commits, then saves the same peer row as the control.

type OutcomeCase =
  | "accepted"
  | "refused"
  | "unknown"
  | "missing-body"
  | "unreadable variant"
  | "proved mismatch";
const outcomes: OutcomeCase[] = [
  "accepted",
  "refused",
  "unknown",
  "missing-body",
  "unreadable variant",
  "proved mismatch",
];
function answer(f: Harness, kind: OutcomeCase) {
  return (request: Request) => {
    if (request.kind === "envelope")
      return kind === "unreadable variant"
        ? Promise.reject(new TypeError("dropped"))
        : new Response(kind === "proved mismatch" ? otherBytes : variantBytes);
    if (request.kind === "receipt") return notFound();
    switch (kind) {
      case "accepted":
        return Response.json(receiptFor(f.item), { status: 201 });
      case "refused":
        return json(422, refusedBody);
      case "unknown":
        return json(503, { message: "Busy" });
      case "missing-body":
        return Response.json(
          receiptFor(f.item, { body_status: "missing", body_hash: null }),
          { status: 201 },
        );
      case "unreadable variant":
        return Response.json(
          receiptFor(f.item, { envelope_hash: variantHash }),
          { status: 201 },
        );
      case "proved mismatch":
        return Response.json(
          receiptFor(f.item, {
            envelope_hash: core.contentHash(core.utf8(otherBytes)),
          }),
          { status: 201 },
        );
    }
  };
}
for (const kind of outcomes)
  for (const failures of [1, 3, Infinity])
    test(`paired trace: ${kind} with ${failures === Infinity ? "persistent" : failures} failed outcome writes`, async (t) => {
      const control = harness(t);
      const originalTokens = {
        attempt: "previous result",
        sendAttempt: "previous mark",
        sendStarted: 1,
      };
      Object.assign(control.item.peers.self, originalTokens);
      control.control.respond = answer(control, kind);
      await control.engine.tick();
      const expected = durable(control.peer());

      const f = harness(t);
      Object.assign(f.item.peers.self, originalTokens);
      f.control.respond = answer(f, kind);
      let firstAttempt: string | undefined;
      const comparisons: boolean[] = [];
      f.control.observeMerge = (next, mutate) => {
        const outcome = next.peers.self;
        if (outcome.sendAttempt || !outcome.attempt) return;
        firstAttempt ??= outcome.attempt;
        if (firstAttempt !== outcome.attempt) return;
        // Exercise the real transaction callback against both original tokens,
        // each token changed alone, and this attempt's own mark.
        for (const [attempt, sendAttempt] of [
          [originalTokens.attempt, originalTokens.sendAttempt],
          ["another result", originalTokens.sendAttempt],
          [originalTokens.attempt, "another mark"],
          ["another result", outcome.attempt],
        ]) {
          const probe = {
            ...f.item,
            peers: { self: { ...f.item.peers.self, attempt, sendAttempt } },
          };
          const merged = mutate(probe).peers.self;
          const applies =
            outcome.state === "accepted" ||
            sendAttempt === outcome.attempt ||
            (attempt === originalTokens.attempt &&
              sendAttempt === originalTokens.sendAttempt);
          comparisons.push(
            merged.attempt === (applies ? outcome.attempt : attempt) &&
              merged.sendAttempt ===
                (applies ? outcome.sendAttempt : sendAttempt),
          );
        }
      };
      let left = failures;
      let failedAttempt: string | undefined;
      f.control.failWrite = (_id, next) => {
        const peer = next.peers.self;
        if (peer.sendAttempt !== undefined || left <= 0) return false;
        failedAttempt ??= peer.attempt;
        // Every replay carries the original attempt ID.
        assert.equal(peer.attempt, failedAttempt);
        left--;
        return true;
      };
      await f.engine.tick();
      const after = f.requests.length;
      assert.equal(f.saving(f.item.id), true);
      // Persistent failure: no request for a minute of local retries.
      await f.run(failures === Infinity ? 60_000 : 1_000);
      if (failures === Infinity) {
        assert.equal(f.requests.length, after);
        assert.equal(f.saving(f.item.id), true);
        left = 0;
      }
      await f.run(30_000);
      assert.equal(f.saving(f.item.id), false);
      // The replay that committed saved the same row as the control.
      const replay = f.writes.find(
        (write) =>
          !write.failed && write.next.peers.self.attempt === failedAttempt,
      );
      assert.ok(replay, "the original write committed");
      assert.ok(
        comparisons.length >= 8 && comparisons.every(Boolean),
        "both original tokens on every local replay",
      );
      assert.deepEqual(durable(replay.next.peers.self), expected);
      assert.equal(f.row().transport, f.item.transport);
    });

// ---------------------------------------------------------------------------
// 3. A fault at each phase. Each test fires the next timer and checks the
// operation that it runs.

test("fault: a failed list read retries the list and keeps local writes", async (t) => {
  const f = harness(t);
  f.control.respond = answer(f, "accepted");
  let failOutcome = true;
  f.control.failWrite = (_id, next) =>
    failOutcome && next.peers.self.sendAttempt === undefined;
  await f.engine.tick();
  let lists = 0;
  f.control.failList = () => ++lists === 1;
  failOutcome = false;
  // The local write retries after 1 s although the list read fails.
  await f.advance(1_000);
  assert.equal(f.peer().state, "accepted");
  assert.deepEqual(f.log(), ["0:post"]);
});
test("fault: a failed record read delays that record alone", async (t) => {
  const f = harness(t);
  // Created after the fake clock starts, so that it is due now.
  const other = rowFor(profile(31), ["self"], "other", 0);
  f.add(other);
  f.control.respond = (request) =>
    Response.json(receiptFor(f.records.get(request.id)!), { status: 201 });
  let reads = 0;
  f.control.failRead = () => ++reads === 1;
  await f.engine.tick();
  const states = () => [f.peer().state, f.peer("self", other.id).state].sort();
  assert.deepEqual(states(), ["accepted", "queued"]);
  await f.advance(15_000);
  assert.deepEqual(states(), ["accepted", "accepted"]);
});
test("fault: a failed send-mark write sends nothing and retries later", async (t) => {
  const f = harness(t);
  f.control.respond = answer(f, "accepted");
  let left = 1;
  f.control.failWrite = (_id, next) =>
    next.peers.self.sendAttempt !== undefined && left-- > 0;
  await f.engine.tick();
  assert.deepEqual(f.log(), []);
  assert.equal(f.saving(f.item.id), false);
  await f.advance(15_000);
  assert.deepEqual(f.log(), ["15000:post"]);
  assert.equal(f.peer().state, "accepted");
});
for (const phase of ["receipt", "envelope"] as const)
  test(`fault: a failed ${phase} GET backs off and the timer runs the check`, async (t) => {
    const f = harness(t);
    Object.assign(f.item.peers.self, {
      state: "unknown",
      attempts: 1,
      nextAttempt: 10_000,
      sendAttempt: "older",
      sendStarted: 1,
      attempt: "older",
    });
    let broken = true;
    f.control.respond = (request) => {
      if (request.kind === "receipt")
        return broken && phase === "receipt"
          ? json(500, { message: "Failed" })
          : Response.json(receiptFor(f.item, { envelope_hash: variantHash }));
      return broken
        ? Promise.reject(new TypeError("dropped"))
        : new Response(variantBytes);
    };
    await f.engine.tick();
    assert.equal(f.peer().state, "unknown");
    assert.equal(f.peer().nextAttempt, 10_000 + 30_000);
    // Both an open check and an unknown result look up the receipt next.
    assert.equal(f.engine.summary(f.row()).pairs[0].next?.kind, "receipt");
    broken = false;
    await f.run(30_000);
    assert.equal(f.peer().state, "accepted");
    assert.equal(f.log().filter((entry) => entry.endsWith("post")).length, 0);
  });
test("fault: a POST that fails before headers leaves an unknown outcome with a lookup next", async (t) => {
  const f = harness(t);
  let broken = true;
  f.control.respond = (request) =>
    request.kind === "post"
      ? broken
        ? Promise.reject(new TypeError("dropped"))
        : Response.json(receiptFor(f.item), { status: 201 })
      : broken
        ? notFound()
        : Response.json(receiptFor(f.item));
  await f.engine.tick();
  assert.equal(f.peer().state, "unknown");
  assert.equal(f.engine.summary(f.row()).pairs[0].next?.kind, "receipt");
  broken = false;
  await f.run(15_000);
  assert.deepEqual(f.log(), ["0:post", "15000:receipt"]);
  assert.equal(f.peer().state, "accepted");
});
for (const status of [201, 429])
  test(`fault: an interrupted ${status} body leaves the outcome unknown and keeps its Retry-After`, async (t) => {
    const f = harness(t);
    f.control.respond = (request) => {
      if (request.kind !== "post") return Response.json(receiptFor(f.item));
      return brokenBody(status, "600");
    };
    await f.engine.tick();
    assert.equal(f.peer().state, "unknown");
    // A damaged body never proves acceptance.
    assert.equal(f.peer().nextAttempt, 610_000);
  });
test("fault: a listener error after the outcome commit stops nothing", async (t) => {
  const f = harness(t);
  f.control.respond = answer(f, "unknown");
  let thrown = 0;
  f.engine.watch((items) => {
    if (items[0]?.peers.self.state === "unknown" && thrown++ === 0)
      throw new Error("Test listener failure.");
  });
  await f.flush();
  await f.engine.tick();
  assert.equal(f.peer().state, "unknown");
  assert.equal(f.engine.summary(f.row()).pairs[0].next?.at, 25_000);
  await f.run(15_000);
  assert.deepEqual(f.log(), ["0:post", "15000:receipt", "15000:post"]);
});

// ---------------------------------------------------------------------------
// 4. Commands on each outcome while its write is pending.

for (const kind of [...outcomes, "missing address"] as const)
  for (const action of ["Stop", "Try now", "Resume", "Discard", "reload"])
    test(`command: ${action} while a ${kind} result awaits its save`, async (t) => {
      const f = harness(t);
      if (kind === "missing address") f.item.recipients = {};
      else f.control.respond = answer(f, kind);
      let storageWorks = false;
      // Outcome writes fail. Mark writes and stop writes work.
      f.control.failWrite = (_id, next) =>
        !storageWorks &&
        next.peers.self.sendAttempt === undefined &&
        next.stopped === f.row().stopped;
      await f.engine.tick();
      assert.equal(f.saving(f.item.id), true);
      const posts = () => f.log().filter((entry) => entry.endsWith("post"));
      const sent = posts().length;
      if (action === "Stop") {
        await f.engine.stop(f.item.id);
        assert.equal(f.row().stopped, true);
        // Local writes still run while the record is stopped.
        storageWorks = true;
        await f.run(2_000);
        assert.equal(f.saving(f.item.id), false);
        assert.equal(f.row().stopped, true);
      }
      if (action === "Try now") {
        // Storage still fails: Try now reports it and sends nothing.
        await assert.rejects(reported(f.engine.tryNow(f.item.id)), {
          name: "QuotaExceededError",
        });
        assert.equal(posts().length, sent);
        storageWorks = true;
        await f.engine.tryNow(f.item.id).catch(() => {});
        assert.equal(f.saving(f.item.id), false);
      }
      if (action === "Resume") {
        await f.engine.stop(f.item.id);
        await assert.rejects(reported(f.engine.resume(f.item.id)), {
          name: "QuotaExceededError",
        });
        // A Resume that could not save leaves the stop as it was.
        assert.equal(f.row().stopped, true);
        assert.equal(posts().length, sent);
      }
      if (action === "Discard") {
        f.records.set(f.item.id, { ...f.row(), stopped: true });
        await assert.rejects(
          reported(f.engine.discard(f.item.id)),
          /Discard did not run/,
        );
        assert.ok(f.records.has(f.item.id));
        storageWorks = true;
        await f.engine.discard(f.item.id).catch(() => {});
        // A saved acceptance keeps the record. Anything else may go.
        assert.equal(f.records.has(f.item.id), kind === "accepted");
      }
      if (action === "reload") {
        // The pending write is lost with the tab. The new engine follows the
        // saved row, which keeps its send mark when a POST started.
        const engine = f.reload();
        storageWorks = true;
        assert.equal(f.saving(f.item.id), false);
        if (kind !== "missing address")
          assert.ok(f.peer().sendAttempt, "the saved mark survives a reload");
        const before = f.requests.length;
        f.control.respond = () => Response.json(receiptFor(f.item));
        await engine.tick();
        assert.deepEqual(
          f.requests.slice(before).map((request) => request.kind),
          kind === "missing address" ? [] : ["receipt"],
        );
        if (kind !== "missing address")
          assert.equal(f.peer().state, "accepted");
        else assert.equal(f.peer().failure, "unresolved");
      }
      assert.equal(
        f.records.get(f.item.id)?.transport ?? f.item.transport,
        f.item.transport,
      );
    });

test("command: a missing address shows export text while its result awaits a save", async (t) => {
  const f = harness(t);
  f.item.recipients = {};
  f.control.failWrite = (_id, next) => next.peers.self.attempt !== undefined;
  await f.engine.tick();
  const [self] = f.engine.summary(f.row()).pairs;
  assert.equal(self.outcome, "no address");
  assert.match(self.text, /not configured in this record/);
  assert.equal(self.next?.kind, "save");
  assert.deepEqual(f.requests, []);
});

// ---------------------------------------------------------------------------
// 5. Races held open with barriers.

test("race: Stop then Resume during an automatic lookup runs a fresh attempt after it", async (t) => {
  const f = harness(t);
  unknownRow(f);
  const hold = barrier();
  let lookups = 0;
  f.control.respond = async (request) => {
    if (request.kind === "post")
      return Response.json(receiptFor(f.item), { status: 201 });
    if (++lookups === 1) await hold.opened;
    return notFound();
  };
  const first = f.engine.tick();
  await f.flush();
  await f.engine.stop(f.item.id);
  const resumed = f.engine.resume(f.item.id);
  await f.flush();
  hold.open();
  await first;
  await resumed;
  // The old attempt saved its own result. Resume then ran a fresh attempt.
  assert.equal(f.row().stopped, false);
  assert.equal(f.peer().state, "accepted");
});
test("race: Discard waits for an open POST and keeps the accepted record", async (t) => {
  const f = harness(t);
  const hold = barrier();
  f.control.respond = async () => {
    await hold.opened;
    return Response.json(receiptFor(f.item), { status: 201 });
  };
  const sending = f.engine.tick();
  await f.flush();
  await f.engine.stop(f.item.id);
  const discarding = f.engine.discard(f.item.id);
  await f.flush();
  hold.open();
  await sending;
  await assert.rejects(reported(discarding), /delivered to every recipient/);
  assert.ok(f.records.has(f.item.id));
  assert.equal(f.peer().state, "accepted");
});
test("race: Try now during a held outcome commit joins it and then decides", async (t) => {
  const f = harness(t);
  f.control.respond = answer(f, "accepted");
  const hold = barrier();
  let holding = true;
  f.control.hold = ({ type }) => {
    if (type !== "write" || !holding || !f.requests.length) return;
    holding = false;
    return hold.opened;
  };
  const sending = f.engine.tick();
  await f.flush();
  const trying = f.engine.tryNow(f.item.id);
  await f.flush();
  hold.open();
  await sending;
  await trying;
  assert.equal(f.peer().state, "accepted");
  assert.deepEqual(f.log(), ["0:post"]);
});
for (const other of ["acceptance", "refusal", "send mark"] as const)
  test(`race: another tab's ${other} during a pending write is not undone`, async (t) => {
    const f = harness(t);
    f.control.respond = answer(f, "refused");
    let fail = true;
    f.control.failWrite = (_id, next) =>
      fail && next.peers.self.sendAttempt === undefined;
    await f.engine.tick();
    const self = f.peer();
    // Another tab writes meanwhile.
    f.records.set(f.item.id, {
      ...f.row(),
      peers: {
        self:
          other === "acceptance"
            ? {
                ...self,
                state: "accepted",
                receipt: receiptFor(f.item),
                attempt: "tab2",
                sendAttempt: undefined,
                sendStarted: undefined,
                nextAttempt: null,
              }
            : other === "refusal"
              ? {
                  ...self,
                  state: "refused",
                  error: "Tab 2",
                  attempt: "tab2",
                  sendAttempt: undefined,
                  sendStarted: undefined,
                  nextAttempt: null,
                }
              : {
                  ...self,
                  sendAttempt: "tab2-mark",
                  sendStarted: Date.now(),
                  nextAttempt: Date.now() + 3_600_000,
                },
      },
    });
    const before = { ...f.peer() };
    fail = false;
    await f.run(2_000);
    assert.equal(f.saving(f.item.id), false);
    // The stale refusal does not replace the newer row.
    assert.equal(f.peer().attempt === before.attempt, true);
    assert.equal(f.peer().state, before.state);
  });

// ---------------------------------------------------------------------------
// 6. Retry-After. The request starts at 10 s and its headers arrive at 18 s.

async function slowAnswer(
  f: Harness,
  phase: Kind,
  retryAfter: string,
  status = 429,
) {
  f.control.respond = async (request) => {
    if (request.kind === phase) {
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      return json(status, { code: "busy", message: "Wait" }, retryAfter);
    }
    if (request.kind === "receipt")
      return phase === "envelope"
        ? Response.json(receiptFor(f.item, { envelope_hash: variantHash }))
        : notFound();
    return new Response(variantBytes);
  };
}
function unknownRow(f: Harness) {
  Object.assign(f.item.peers.self, SENT, { nextAttempt: Date.now() });
}
for (const phase of ["post", "receipt", "envelope"] as Kind[])
  for (const [header, at] of [
    ["60", 78_000],
    [new Date(100_000).toUTCString(), 100_000],
  ] as const)
    test(`Retry-After ${header.length > 3 ? "date" : header} on the ${phase} counts from the headers`, async (t) => {
      const f = harness(t);
      if (phase !== "post") unknownRow(f);
      await slowAnswer(f, phase, header);
      const ticking = f.engine.tick();
      await f.advance(8_000);
      await ticking;
      assert.equal(f.peer().nextAttempt, at);
      assert.equal(f.engine.summary(f.row()).pairs[0].next?.at, at);
      // No automatic request before the deadline.
      const count = f.requests.length;
      await f.run(at - 18_000 - 1_000);
      assert.equal(f.requests.length, count);
    });
for (const [label, header] of [
  ["malformed", "soon"],
  ["oversized", "9".repeat(309)],
] as const)
  test(`Retry-After ${label} falls back to ordinary backoff`, async (t) => {
    const f = harness(t);
    await slowAnswer(f, "post", header, 503);
    const ticking = f.engine.tick();
    await f.advance(8_000);
    await ticking;
    assert.equal(f.peer().nextAttempt, 25_000);
  });
test("Retry-After above the timer cap re-evaluates on wake and never sends early", async (t) => {
  const f = harness(t);
  const days = 30 * 24 * 3600;
  await slowAnswer(f, "post", String(days), 503);
  const ticking = f.engine.tick();
  await f.advance(8_000);
  await ticking;
  assert.equal(f.peer().nextAttempt, 18_000 + days * 1000);
  const count = f.requests.length;
  // The timer wakes after its 2^31 - 1 ms cap and finds nothing due.
  await f.advance(2 ** 31);
  assert.equal(f.requests.length, count);
});
test("Retry-After: a manual action may override the deadline", async (t) => {
  const f = harness(t);
  await slowAnswer(f, "post", "600", 503);
  const ticking = f.engine.tick();
  await f.advance(8_000);
  await ticking;
  f.control.respond = (request) =>
    request.kind === "post"
      ? Response.json(receiptFor(f.item), { status: 201 })
      : notFound();
  await f.engine.tryNow(f.item.id);
  assert.equal(f.peer().state, "accepted");
});
test("Retry-After: a local write commits during the server's wait without a request", async (t) => {
  const f = harness(t);
  await slowAnswer(f, "post", "600", 503);
  let fail = true;
  f.control.failWrite = (_id, next) =>
    fail && next.peers.self.sendAttempt === undefined;
  const ticking = f.engine.tick();
  await f.advance(8_000);
  await ticking.catch(() => {});
  assert.equal(f.saving(f.item.id), true);
  fail = false;
  await f.run(2_000);
  assert.equal(f.saving(f.item.id), false);
  // The saved network time is the server's, untouched by local retries.
  assert.equal(f.peer().nextAttempt, 618_000);
  assert.equal(f.requests.length, 1);
});

// ---------------------------------------------------------------------------
// 7. Verification through repeated 503s, with a working and a failed save.

for (const failSave of [false, true])
  test(`verification: repeated 503s back off 15, 30 and 60 s (${failSave ? "failed" : "working"} save)`, async (t) => {
    const f = harness(t);
    let envelopes = 0;
    f.control.respond = (request) => {
      if (request.kind === "post")
        return Response.json(
          receiptFor(f.item, { envelope_hash: variantHash }),
          { status: 201 },
        );
      if (request.kind === "envelope")
        return ++envelopes === 1
          ? Promise.reject(new TypeError("dropped"))
          : new Response(variantBytes);
      return json(503, { message: "Busy" });
    };
    let left = failSave ? 1 : 0;
    f.control.failWrite = (_id, next) =>
      next.peers.self.verifyReceipt === true && left-- > 0;
    await f.engine.tick();
    await f.run(120_000);
    const lookups = f.log().filter((entry) => entry.endsWith("receipt"));
    // A failed local commit consumes no network attempt.
    assert.deepEqual(lookups, [
      "15000:receipt",
      "45000:receipt",
      "105000:receipt",
    ]);
    assert.equal(f.peer().verifyReceipt, true);
    assert.equal(f.log().filter((entry) => entry.endsWith("post")).length, 1);
  });
for (const phase of ["receipt", "envelope"] as const)
  test(`verification: an offline ${phase} failure keeps the saved check and its schedule`, async (t) => {
    const f = harness(t);
    Object.assign(f.item.peers.self, {
      state: "unknown",
      attempts: 2,
      verifyReceipt: true,
      receipt: receiptFor(f.item, { envelope_hash: variantHash }),
      nextAttempt: 625_000,
      sendAttempt: "older",
      sendStarted: 1,
      attempt: "older",
    });
    f.control.respond = (request) =>
      request.kind === phase
        ? Promise.reject(new TypeError("offline"))
        : Response.json(receiptFor(f.item, { envelope_hash: variantHash }));
    nav.onLine = false;
    await f.engine.tryNow(f.item.id);
    assert.equal(f.peer().nextAttempt, 625_000);
    assert.equal(f.peer().verifyReceipt, true);
    assert.equal(f.peer().attempts, 2);
  });
test("verification: a newly observed variant keeps its check when the envelope GET fails offline", async (t) => {
  const f = harness(t);
  unknownRow(f);
  f.control.respond = (request) =>
    request.kind === "receipt"
      ? Response.json(receiptFor(f.item, { envelope_hash: variantHash }))
      : Promise.reject(new TypeError("offline"));
  nav.onLine = false;
  await f.engine.tryNow(f.item.id);
  assert.equal(f.peer().verifyReceipt, true);
  assert.ok(Number.isFinite(f.peer().nextAttempt));
  assert.equal(f.log().filter((entry) => entry.endsWith("post")).length, 0);
});
test("verification: a completed check then a 422 pauses sends", async (t) => {
  const f = harness(t);
  Object.assign(f.item.peers.self, {
    state: "unknown",
    attempts: 1,
    verifyReceipt: true,
    nextAttempt: 10_000,
    sendAttempt: "older",
    sendStarted: 1,
    attempt: "older",
  });
  f.control.respond = (request) =>
    request.kind === "receipt"
      ? Response.json(
          receiptFor(f.item, {
            envelope_hash: variantHash,
            body_status: "missing",
            body_hash: null,
          }),
        )
      : request.kind === "envelope"
        ? new Response(variantBytes)
        : json(422, refusedBody);
  await f.engine.tick();
  assert.equal(f.peer().state, "refused");
  assert.equal(f.peer().verifyReceipt, undefined);
  await f.run(120_000);
  assert.deepEqual(f.log(), ["0:receipt", "0:envelope", "0:post"]);
});
test("verification: a lost POST answer then a 404 permits the identical retry", async (t) => {
  const f = harness(t);
  let lost = true;
  f.control.respond = (request) =>
    request.kind === "post"
      ? lost
        ? Promise.reject(new TypeError("dropped"))
        : Response.json(receiptFor(f.item), { status: 201 })
      : notFound();
  await f.engine.tick();
  lost = false;
  await f.run(15_000);
  assert.deepEqual(f.log(), ["0:post", "15000:receipt", "15000:post"]);
  assert.equal(f.peer().state, "accepted");
});

// ---------------------------------------------------------------------------
// 8. Two recipients, unrelated groups, and a child that names its parent.

for (const order of [
  ["a", "b"],
  ["b", "a"],
])
  test(`peers ${order.join(", ")}: a failing write for one never moves the other`, async (t) => {
    const f = harness(t, { peers: order });
    const unrelated = rowFor(profile(41), order, "unrelated", 0);
    const child = rowFor(profile(42), order, "main", 1);
    f.add(unrelated);
    f.add(child);
    f.control.respond = (request) =>
      request.kind === "post"
        ? Response.json(receiptFor(f.records.get(request.id)!), { status: 201 })
        : notFound();
    // A's write for the first record fails for good. B works.
    f.control.failWrite = (id, next) =>
      id === f.item.id &&
      next.peers.a.state === "accepted" &&
      next.peers.a.sendAttempt === undefined;
    await f.engine.tick();
    await f.run(120_000);
    const count = (peer: string, id: string) =>
      f.requests.filter((r) => r.peer === peer && r.id === id).length;
    for (const id of [f.item.id, unrelated.id, child.id])
      for (const peer of ["a", "b"]) assert.equal(count(peer, id), 1);
    assert.equal(f.peer("b").state, "accepted");
    // A's pending acceptance lets the child go to A.
    assert.equal(f.peer("a", child.id).state, "accepted");
    assert.equal(
      f.engine.summary(f.row()).pairs[order.indexOf("a")].outcome,
      "accepted, not saved",
    );
  });
test("group: a pending nonacceptance holds the child for that recipient only, until it commits", async (t) => {
  const f = harness(t, { peers: ["a", "b"] });
  const child = rowFor(profile(43), ["a", "b"], "main", 1);
  f.add(child);
  f.control.respond = (request) =>
    request.kind === "post"
      ? request.id === f.item.id && request.peer === "a"
        ? json(503, { message: "Busy" }, "600")
        : Response.json(receiptFor(f.records.get(request.id)!), { status: 201 })
      : notFound();
  let fail = true;
  f.control.failWrite = (id, next) =>
    fail &&
    id === f.item.id &&
    next.peers.a.state === "unknown" &&
    next.peers.a.sendAttempt === undefined;
  await f.engine.tick();
  assert.equal(f.peer("b", child.id).state, "accepted");
  assert.equal(f.peer("a", child.id).state, "queued");
  // Early recovery: the write commits and the child goes at once.
  fail = false;
  await f.run(2_000);
  assert.equal(f.peer("a", child.id).state, "accepted");
  // The parent's saved 600 s wait was never copied into the child.
  assert.equal(f.peer("a").nextAttempt, 610_000);
});
test("group: a saved future delay on the parent gives the child its turn", async (t) => {
  const f = harness(t);
  Object.assign(f.item.peers.self, {
    state: "unknown",
    attempts: 1,
    nextAttempt: 600_000,
    sendAttempt: "older",
    sendStarted: 1,
    attempt: "older",
  });
  const child = rowFor(profile(44), ["self"], "main", 1);
  f.add(child);
  f.control.respond = (request) =>
    Response.json(receiptFor(f.records.get(request.id)!), { status: 201 });
  await f.engine.tick();
  assert.equal(f.peer("self", child.id).state, "accepted");
  assert.equal(f.peer().state, "unknown");
});

// ---------------------------------------------------------------------------
// The signing boundary: a committed group returns after a failed delivery.

test("Signer.publish reports the saved record after a failed outcome save", async (t) => {
  const f = rig(t);
  const { signer, session } = await f.signer();
  const own = new OwnState(session.store, session, () => true);
  f.control.failOutcome = first(1);
  const target = "jve1:" + "b".repeat(64);
  const { members } = await signer.publish([
    { action: { kind: "judgment.set", target, value: "bless" }, body: null },
  ]);
  own.invalidate();
  assert.equal(members.length, 1);
  assert.equal(f.records.size, 1);
  const [{ id, record, saving }] = members;
  assert.ok(typeof record === "object" && record.accepted && saving);
  assert.equal(record.row.transport, f.row(id).transport);
  const judgment = (await own.registers())?.judgments.get(target);
  assert.equal(
    judgment && "value" in judgment ? judgment.value : undefined,
    "bless",
  );
  assert.deepEqual(f.log(), ["0:post"]);
  assert.notEqual(f.peer().state, "accepted");
  // The pending acceptance commits locally. Nothing is sent again.
  await f.advance(1_000);
  assert.equal(f.peer().state, "accepted");
  assert.deepEqual(f.log(), ["0:post"]);
});

for (const probe of ["repair", "offline"] as const)
  test(`a failed send mark keeps the ${probe} lookup deadline`, async (t) => {
    const f = harness(t);
    if (probe === "repair") unknownRow(f);
    else nav.onLine = false;
    f.control.respond = () => json(probe === "repair" ? 404 : 503, {}, "120");
    f.control.failWrite = (_id, next) =>
      next.peers.self.sendAttempt !== f.item.peers.self.sendAttempt;
    await assert.rejects(reported(f.engine.tryNow(f.item.id)));
    assert.deepEqual(
      f.requests.map((r) => r.kind),
      ["receipt"],
    );
    nav.onLine = true;
    f.control.failWrite = () => false;
    f.control.respond = (r) =>
      r.kind === "receipt" ? notFound() : Response.json(receiptFor(f.item));
    await f.advance(15_000);
    await f.engine.tick();
    assert.equal(f.requests.length, 1);
    await f.advance(104_999);
    assert.equal(f.requests.length, 1);
    await f.advance(1);
    assert.equal(f.peer().state, "accepted");
  });

test("a resumed predecessor holds the child at its next recipient", async (t) => {
  const f = harness(t, { peers: ["a", "b"] });
  f.item.stopped = true;
  const child = rowFor(profile(35, [f.item.id]), ["a", "b"], "main", 1);
  f.add(child);
  const held = barrier();
  f.control.respond = async (r) => {
    if (r.id === child.id && r.peer === "a") await held.opened;
    if (r.id === f.item.id && r.peer === "b") return json(503, {});
    return Response.json(receiptFor(f.records.get(r.id)!));
  };
  f.control.failWrite = (id, next) =>
    id === f.item.id &&
    next.peers.b.state === "unknown" &&
    !next.peers.b.sendAttempt;
  await f.open();
  const sending = f.engine.tryNow(child.id);
  await f.flush();
  await assert.rejects(reported(f.engine.resume(f.item.id)));
  assert.equal(f.saving(f.item.id), true);
  held.open();
  await sending;
  assert.equal(f.peer("b", child.id).state, "queued");
  assert.equal(
    f.requests.some((r) => r.id === child.id && r.peer === "b"),
    false,
  );
  f.control.failWrite = () => false;
  await f.run(2_000);
  assert.equal(f.peer("b", child.id).state, "accepted");
});

for (const result of ["accepted", "unknown", "refused"] as const)
  test(`handover names a pending ${result} result with another recipient waiting`, async (t) => {
    const f = harness(t, { peers: ["a", "b"] });
    const { handoverModel } =
      await import("../../src/data/delivery-summary.ts");
    f.control.respond = () =>
      result === "accepted"
        ? Response.json(receiptFor(f.item))
        : json(result === "refused" ? 422 : 503, refusedBody);
    f.control.failWrite = (_id, next) =>
      next.peers.a.state === result && !next.peers.a.sendAttempt;
    f.peer("b").nextAttempt = 600_000;
    await f.engine.tick();
    for (const stopped of [false, true]) {
      if (stopped) await f.engine.stop(f.item.id);
      const { headline } = handoverModel(f.engine.summary(f.row()), undefined);
      assert.match(headline, /saving a delivery result/);
      if (stopped) assert.match(headline, /stopped/);
    }
  });

test("a manual retry with a shorter wait keeps the first header for automatic work", async (t) => {
  const f = harness(t);
  unknownRow(f);
  f.control.respond = () => json(503, {}, "240");
  await f.engine.tryNow(f.item.id);
  f.control.respond = () => json(503, {}, "10");
  await f.engine.resume(f.item.id);
  assert.equal(f.requests.length, 2);
  await f.advance(120_000);
  await f.engine.tick();
  assert.equal(f.requests.length, 2);
  await f.advance(120_000);
  assert.equal(f.requests.length, 3);
});

test("a manual repair stores the lookup deadline before its POST finishes", async (t) => {
  const f = harness(t);
  unknownRow(f);
  const held = barrier();
  f.control.respond = async (r) => {
    if (r.kind === "receipt") return json(404, {}, "120");
    await held.opened;
    return Response.json(receiptFor(f.item));
  };
  const attempt = f.engine.tryNow(f.item.id);
  try {
    await f.flush();
    assert.equal(f.requests.at(-1)?.kind, "post");
    assert.equal(f.peer().nextAttempt, 130_000);
  } finally {
    held.open();
    await attempt;
  }
});

for (const sameRecipients of [false, true])
  test(`concurrent children get their parent's turn at each recipient (same list: ${sameRecipients})`, async (t) => {
    const f = harness(t, { peers: ["a", "b"] });
    nav.onLine = false;
    const parent = f.item;
    const children = (["b", "a"] as const).map((peer, index) => {
      const child = rowFor(
        profile(35, [parent.id], String(index + 1)),
        sameRecipients ? ["a", "b"] : [peer],
        parent.group,
        index + 1,
      );
      if (sameRecipients) {
        const other = peer === "a" ? "b" : "a";
        child.peers[other] = {
          ...child.peers[other],
          state: "accepted",
          nextAttempt: null,
          receipt: receiptFor(child),
        };
      }
      f.add(child);
      return child;
    });
    const held = barrier();
    f.control.respond = async (request) => {
      if (
        request.id === parent.id &&
        request.peer === "b" &&
        request.kind === "receipt"
      )
        await held.opened;
      return request.kind === "post"
        ? Response.json(receiptFor(f.records.get(request.id)!))
        : notFound();
    };
    await f.open();
    const first = f.engine.tryNow(children[0].id);
    await f.flush();
    assert.equal(f.requests[0]?.peer, "b");
    const second = f.engine.tryNow(children[1].id);
    await f.flush();
    held.open();
    await Promise.all([first, second]);
    assert.deepEqual(
      f.requests.filter((r) => r.peer === "a").map((r) => [r.id, r.kind]),
      [
        [parent.id, "receipt"],
        [parent.id, "post"],
        [children[1].id, "receipt"],
        [children[1].id, "post"],
      ],
    );
  });

test("a parent's failed write during the child's lookup holds the repair POST", async (t) => {
  const f = harness(t);
  const parent = f.item;
  parent.stopped = true;
  const child = rowFor(profile(53), ["self"], parent.group, 1);
  Object.assign(child.peers.self, {
    state: "unknown",
    attempts: 1,
    attempt: "older",
  });
  f.add(child);
  const held = barrier();
  f.control.respond = async (request) => {
    if (request.id === parent.id) return json(503, {});
    if (request.kind === "receipt") {
      await held.opened;
      return notFound();
    }
    return Response.json(receiptFor(child));
  };
  f.control.failWrite = (id, next) =>
    id === parent.id &&
    next.peers.self.state === "unknown" &&
    !next.peers.self.sendAttempt;
  await f.open();
  const retry = f.engine.tryNow(child.id);
  await f.flush();
  assert.equal(f.requests[0]?.id, child.id);
  await assert.rejects(reported(f.engine.resume(parent.id)));
  held.open();
  await retry;
  assert.equal(f.saving(parent.id), true);
  assert.equal(
    f.requests.some((r) => r.id === child.id && r.kind === "post"),
    false,
  );
  f.control.failWrite = () => false;
  await f.run(2_000);
  assert.equal(f.peer("self", child.id).state, "accepted");
});

for (const action of ["Try now", "Resume"] as const)
  test(`one ${action} visits each failed predecessor once per recipient`, async (t) => {
    const f = harness(t, { peers: ["a", "b"] });
    const rows = [f.item];
    for (let order = 1; order < 4; order++) {
      const row = rowFor(
        profile(35, [rows.at(-1)!.id], String(order)),
        ["a", "b"],
        f.item.group,
        order,
      );
      rows.push(row);
      f.add(row);
    }
    f.control.respond = (request) =>
      request.kind === "post" ? json(503, {}, "600") : notFound();
    const last = rows.at(-1)!;
    await f.open();
    if (action === "Resume") {
      last.stopped = true;
      await f.engine.resume(last.id);
    } else await f.engine.tryNow(last.id);
    for (const row of rows)
      for (const peer of ["a", "b"])
        assert.equal(
          f.requests.filter((r) => r.id === row.id && r.peer === peer).length,
          1,
          `${row.order}: ${peer}`,
        );
  });

for (const input of [
  "missing body",
  "absent receipt",
  "receipt variant",
  "POST variant",
  "POST missing body",
] as const)
  test(`a repeated deadline leaves time for the postponed request after ${input}`, async (t) => {
    const f = harness(t);
    const firstIsPost = input.startsWith("POST");
    if (!firstIsPost) {
      Object.assign(f.item.peers.self, {
        state: "unknown",
        attempts: 1,
        attempt: "older",
        nextAttempt: Date.now(),
      });
    }
    const variant = input.endsWith("variant");
    f.control.respond = (r) => {
      if (r.kind === "envelope") return new Response(variantBytes);
      if ((!firstIsPost && r.kind === "receipt") || f.requests.length === 1) {
        if (input === "absent receipt") return json(404, {}, "10");
        return json(
          200,
          receiptFor(
            f.item,
            variant
              ? { envelope_hash: variantHash }
              : { body_status: "missing", body_hash: null },
          ),
          "10",
        );
      }
      return Response.json(receiptFor(f.item), { status: 201 });
    };
    await f.engine.tick();
    const first = firstIsPost ? "post" : "receipt";
    assert.deepEqual(f.log(), [`0:${first}`]);
    await f.run(9_000);
    assert.deepEqual(f.log(), [`0:${first}`]);
    await f.run(1_000);
    assert.deepEqual(f.log(), [
      `0:${first}`,
      `10000:${variant ? "envelope" : "post"}`,
    ]);
    assert.equal(f.peer().state, "accepted");
  });

test("a superseding send mark invalidates a postponed repair", async (t) => {
  const f = harness(t);
  Object.assign(f.item.peers.self, {
    state: "unknown",
    attempts: 1,
    nextAttempt: Date.now(),
  });
  f.control.respond = () => json(404, {}, "10");
  await f.engine.tick();
  await f.store.mergeOutbox(f.item.id, (row) => ({
    ...row,
    peers: {
      self: {
        ...row.peers.self,
        sendAttempt: "newer",
        sendStarted: Date.now(),
      },
    },
  }));
  f.control.respond = () => Response.json(receiptFor(f.item));
  await f.run(31_000);
  assert.deepEqual(
    f.requests.map((r) => r.kind),
    ["receipt", "receipt"],
  );
  assert.equal(f.peer().state, "accepted");
});

test("offline Resume clears local send-mark backoff", async (t) => {
  const f = harness(t);
  f.control.failWrite = (_, next) => !!next.peers.self.sendAttempt;
  await f.engine.tick();
  await f.engine.stop(f.item.id);
  nav.onLine = false;
  f.control.failWrite = () => false;
  f.control.respond = () => {
    throw new TypeError("Network unavailable");
  };
  await f.engine.resume(f.item.id);
  nav.onLine = true;
  f.control.respond = () => Response.json(receiptFor(f.item));
  await f.engine.tick();
  assert.equal(f.peer().state, "accepted");
});

test("a receipt and its envelope can postpone two different requests", async (t) => {
  const f = harness(t);
  Object.assign(f.item.peers.self, {
    state: "unknown",
    nextAttempt: Date.now(),
  });
  f.control.respond = (request) => {
    if (request.kind === "receipt")
      return json(
        200,
        receiptFor(f.item, {
          envelope_hash: variantHash,
          body_status: "missing",
          body_hash: null,
        }),
        "10",
      );
    if (request.kind === "envelope")
      return new Response(variantBytes, { headers: { "Retry-After": "10" } });
    return Response.json(receiptFor(f.item), { status: 201 });
  };
  await f.engine.tick();
  assert.deepEqual(f.log(), ["0:receipt"]);
  await f.run(10_000);
  assert.deepEqual(f.log(), ["0:receipt", "10000:envelope"]);
  await f.run(9_000);
  assert.equal(f.requests.length, 2);
  await f.run(1_000);
  assert.deepEqual(f.log(), ["0:receipt", "10000:envelope", "20000:post"]);
  assert.equal(f.peer().state, "accepted");
});

test("a postponed repair waits for its local commit and a new mark", async (t) => {
  const f = harness(t);
  Object.assign(f.item.peers.self, {
    state: "unknown",
    nextAttempt: Date.now(),
  });
  f.control.respond = (request) =>
    request.kind === "receipt"
      ? json(404, {}, "10")
      : Response.json(receiptFor(f.item), { status: 201 });
  let failSave = true;
  f.control.failWrite = (_, next) => {
    const fail = failSave && !next.peers.self.sendAttempt;
    if (fail) failSave = false;
    return fail;
  };
  await f.engine.tick();
  assert.equal(f.saving(f.item.id), true);
  await f.run(9_000);
  assert.equal(f.saving(f.item.id), false);
  assert.deepEqual(f.log(), ["0:receipt"]);
  await f.run(1_000);
  assert.deepEqual(f.log(), ["0:receipt", "10000:post"]);
  assert.equal(f.peer().state, "accepted");
});

/** A group whose records form one chain, as a signing action saves it. */
function chain(f: Harness, count: number) {
  const rows = [f.item];
  for (let order = 1; order < count; order++) {
    const row = rowFor(
      profile(60 + order),
      Object.keys(f.item.peers),
      f.item.group,
      order,
    );
    rows.push(row);
    f.add(row);
  }
  return rows;
}

for (const [records, peers] of [
  [2, ["self"]],
  [4, ["self"]],
  [4, ["a", "b"]],
] as const)
  test(`cost: a publication of ${records} records to ${peers.length} recipients makes no full outbox read`, async (t) => {
    const f = harness(t, { peers: [...peers] });
    const rows = chain(f, records);
    f.control.respond = ({ id }) =>
      Response.json(receiptFor(f.records.get(id)!));
    f.engine.subscribe(() => {});
    await f.flush();
    const before = f.reads.list;
    const action = f.engine.holdAutomatic(rows.map((row) => row.id));
    action.saved(rows);
    const { members, error } = await f.engine.deliverGroup(
      rows.map(({ id }) => id),
      action,
    );
    action.release();
    await f.flush();
    assert.equal(error, undefined);
    assert.ok(members.every(isDelivered));
    assert.equal(f.reads.get, records * peers.length);
    assert.equal(f.requests.length, records * peers.length);
    assert.equal(f.writes.length, 2 * records * peers.length);
    assert.equal(f.reads.list, before);
  });

for (const [records, peers] of [
  [2, ["self"]],
  [4, ["self"]],
  [4, ["a", "b"]],
] as const)
  test(`cost: a publication of ${records} records that ${peers.length} recipients do not accept reads each record once more`, async (t) => {
    const f = harness(t, { peers: [...peers] });
    f.records.clear();
    f.control.respond = () => json(503, { message: "Busy" });
    f.engine.subscribe(() => {});
    await f.flush();
    const { signer } = f.signer([...peers]);
    const items = Array.from({ length: records }, (_, index) => ({
      action: { kind: "identity.profile" },
      body: { name: `Record ${index}`, bio: [], links: [] },
    }));
    const before = f.reads.list;
    const { members } = await signer.publish(items, [...peers]);
    await f.flush();
    assert.ok(!members.some(isDelivered));
    const attempts = records * peers.length;
    assert.equal(f.requests.length, attempts);
    // The last turn just read the last record. It needs no second read.
    assert.equal(f.reads.get, attempts + records - 1);
    assert.equal(f.writes.length, 2 * attempts);
    assert.equal(f.reads.list, before);
  });

test("cost: Try now reads each unfinished earlier record once more, and never the list", async (t) => {
  const f = harness(t);
  const rows = chain(f, 4);
  for (const row of rows) f.server(row.id, "self").refuse = true;
  await f.open();
  await f.engine.deliverGroup(rows.map(({ id }) => id));
  const reads = { ...f.reads };
  const requests = f.requests.length;
  await f.engine.tryNow(rows[3].id);
  await f.flush();
  // The lookup of each record finds its refusal.
  assert.equal(f.requests.length - requests, 4);
  // One read before each of the four attempts, one look at each of the three
  // earlier records, and the row again after their turns.
  assert.equal(f.reads.get - reads.get, 8);
  assert.equal(f.reads.list, reads.list);
});

for (const navigations of [0, 3])
  test(`cost: 20 due records with slow answers and ${navigations} page changes go out one after the other`, async (t) => {
    const f = harness(t);
    for (let index = 1; index < 20; index++)
      f.add(rowFor(profile(100 + index), ["self"], `group ${index}`));
    for (const id of f.records.keys()) f.server(id, "self").hold.post = 2_000;
    let open = 0;
    f.control.observe = (work) => {
      if (work.type !== "request") return;
      open += work.open ? 1 : -1;
      assert.ok(open <= 1, "two requests at the same time");
    };
    f.engine.start();
    for (let index = 0; index < navigations; index++) {
      await f.advance(1_500);
      void f.engine.invalidate();
    }
    await f.run(60_000);
    assert.ok(
      [...f.records.values()].every((row) => f.engine.summary(row).delivered),
    );
    assert.equal(f.posts(), 20);
    assert.equal(f.reads.list, 1 + navigations);
  });

for (const command of [
  "Try now",
  "Try now on a group",
  "Resume",
  "Discard",
] as const)
  test(`cost: ${command} with a held request makes no reads while it waits, and its end arms the timer`, async (t) => {
    const f = harness(t);
    const rows = chain(f, command === "Try now on a group" ? 2 : 1);
    unknownRow(f);
    // The automatic retry of the row passes during the held request.
    f.peer().nextAttempt = 15_000;
    for (const row of rows.slice(1)) row.peers.self = { ...f.peer() };
    f.item.stopped = command === "Resume";
    const held = barrier();
    f.control.respond = async () => {
      await held.opened;
      return json(503, { message: "Busy" });
    };
    f.engine.start();
    await f.advance(3_000);
    const work =
      command === "Resume"
        ? f.engine.resume(f.item.id)
        : command === "Try now on a group"
          ? f.engine.deliverGroup(rows.map(({ id }) => id))
          : f.engine.tryNow(f.item.id);
    // Discard waits for the open attempt. Storage then refuses it.
    const discarded =
      command === "Discard"
        ? assert.rejects(reported(f.engine.discard(f.item.id)))
        : undefined;
    const before = f.reads.list;
    await f.run(12_000);
    assert.equal(f.reads.list, before);
    assert.deepEqual(f.log(), ["3000:receipt"]);
    held.open();
    await work;
    await discarded;
    await f.flush();
    // Only a refused Discard reads the list, for changes of another tab.
    assert.equal(f.reads.list - before, command === "Discard" ? 1 : 0);
    // The failed attempt started at 3 s, and it was the second one.
    assert.equal(f.engine.summary(f.row()).pairs[0].next?.at, 43_000);
    await f.run(18_000);
    assert.deepEqual(
      f.requests.filter((r) => r.id === f.item.id).map((r) => r.at),
      [3_000, 33_000],
    );
  });
