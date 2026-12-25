// Sequences that once showed a wrong state, step by step. Each test asks
// every reader at the moments that matter, also while work runs.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { barrier, first, json, rig, type Rig } from "./delivery-rig.ts";
import { drawAll } from "./delivery-readers.ts";
import {
  announce,
  isDelivered,
  type ActionResult,
} from "../../src/data/delivery-summary.ts";
import type { OutboxItem } from "../../src/data/store.ts";
import type { Envelope } from "../../src/model/types.ts";

const profileItem = (name: string) => ({
  action: { kind: "identity.profile" },
  body: { name, bio: [], links: [] },
});
/** What every reader shows now, by the order of the signed records. */
function look(w: Rig) {
  const rows = [...w.records.values()];
  const drawn = drawAll(w.engine, rows);
  const orders = (ids: { id: string }[]) =>
    ids.map(({ id }) => rows.findIndex((row) => row.id === id));
  return {
    count: drawn.count,
    listed: orders(drawn.outbox.rows.map(({ record }) => record.row)),
    file: orders(drawn.outbox.file.items),
    /** The text of one recipient. */
    text: (order: number, peer = 0) => drawn.records[order].pairs[peer].text,
    next: (order: number, peer = 0) => drawn.records[order].pairs[peer].next,
    headline: () => {
      const ids = rows.map(({ id }) => id);
      return drawAll(w.engine, rows, null, new Map([["g", ids]])).groups.get(
        "g",
      )!.headline;
    },
  };
}
/** Signs a group and gives it its first turns, as a page does. */
async function publish(w: Rig, names: string[], peers = ["self"]) {
  const { signer } = await w.signer(peers);
  return { done: signer.publish(names.map(profileItem), peers) };
}
/** Holds the POST of one record at one recipient until the test opens it. */
function holdPost(w: Rig, order: number, peer = "self") {
  const gate = barrier();
  w.control.hold = (work) =>
    work.type === "request" &&
    work.request.kind === "post" &&
    work.request.peer === peer &&
    w.records.get(work.id!)?.order === order
      ? gate.opened
      : undefined;
  return gate.open;
}
const orderOf = (w: Rig, id: string) => w.records.get(id)!.order;

test("a record whose send mark failed stays listed while a later record is sent", async (t: TestContext) => {
  const w = rig(t);
  w.control.failMark = first(1);
  const open = holdPost(w, 1);
  const { done } = await publish(w, ["first", "second"]);
  await w.flush();
  // The first send of the second record runs, and it is not listed.
  assert.deepEqual(look(w).listed, [0]);
  assert.equal(look(w).count, 1);
  assert.deepEqual(look(w).file, [0, 1]);
  assert.match(look(w).text(0), /Next try in 15 seconds/);
  // A failed mark is a failure. The page offers Try now from here on.
  assert.equal(look(w).headline(), "Saved. Not delivered yet.");
  // The wait ends while the action still runs.
  await w.advance(20_000);
  assert.deepEqual(look(w).listed, [0]);
  assert.match(look(w).text(0), /continues after the delivery that runs now/);
  assert.equal(look(w).next(0), null);
  // The timer sends the record after the action. It stays listed until then.
  const again = holdPost(w, 0);
  open();
  await w.flush();
  await w.advance(250);
  assert.equal(w.requests.at(-1)?.kind, "post");
  assert.deepEqual(look(w).listed, [0]);
  assert.equal(look(w).headline(), "Saved. Not delivered yet.");
  again();
  await done;
  await w.flush();
  assert.equal(look(w).count, 0);
  assert.equal(look(w).headline(), "Published.");
});

test("a record behind an unsaved result is listed with its reason", async (t) => {
  const w = rig(t);
  let failing = true;
  w.control.failOutcome = (id, peer) =>
    failing && peer === "a" && orderOf(w, id) === 0;
  const open = holdPost(w, 1, "b");
  w.control.respond = (request) =>
    request.peer === "a" && orderOf(w, request.id) === 0
      ? json(503, {})
      : w.answer(request);
  const { done } = await publish(w, ["1", "2", "3", "4"], ["a", "b"]);
  await w.flush();
  // The second record waits at a, and its send to b runs.
  const held = /waits until this browser saves a delivery result of an earlier/;
  assert.match(look(w).text(0), /result is not saved yet/);
  assert.match(look(w).text(1), held);
  assert.match(look(w).text(1, 1), /^A send started/);
  assert.deepEqual(look(w).listed, [0, 1, 2, 3]);
  assert.match(look(w).text(3), held);
  assert.match(look(w).text(3, 1), /^Waiting for its turn/);
  // The save works during the same send. The turn at a is over.
  failing = false;
  await w.advance(1_000);
  assert.match(look(w).text(1), /continues after the delivery that runs now/);
  assert.ok(look(w).listed.includes(1));
  assert.deepEqual(look(w).file, [0, 1, 2, 3]);
  // The later records still have their turns at both recipients to come.
  assert.deepEqual(look(w).listed, [0, 1]);
  w.control.respond = undefined;
  open();
  await done;
  await w.run(60_000);
  assert.equal(look(w).count, 0);
  assert.equal(w.posts(undefined, "a"), 5);
});

test("a first send with its saved mark is not listed beside a failed record", async (t) => {
  const w = rig(t);
  w.control.respond = (request) =>
    w.requests.length === 1 ? json(503, {}) : w.answer(request);
  const open = holdPost(w, 1);
  const { done } = await publish(w, ["first", "second"]);
  await w.flush();
  const second = [...w.records.values()][1];
  assert.ok(second.peers.self.sendAttempt, "the mark is saved");
  assert.deepEqual(look(w).listed, [0]);
  assert.match(look(w).text(1), /^A send started/);
  assert.deepEqual(look(w).file, [0, 1]);
  open();
  await done;
  await w.run(30_000);
  assert.equal(look(w).count, 0);
});

test("the file keeps a record during the retry of its failed read", async (t) => {
  const w = rig(t);
  // The turn reads the row, and the end of the action reads it again.
  w.control.failRead = first(2);
  const { done } = await publish(w, ["only"]);
  await done.catch(() => {});
  await w.flush();
  assert.deepEqual(look(w).listed, [0]);
  assert.match(look(w).text(0), /Next try in 15 seconds/);
  assert.equal(w.requests.length, 0);
  const open = holdPost(w, 0);
  await w.advance(15_000);
  assert.equal(w.posts(), 1);
  // The retry read the row, so this is an ordinary first send again.
  assert.equal(look(w).count, 0);
  assert.deepEqual(look(w).file, [0]);
  open();
  await w.flush();
  assert.deepEqual(look(w).file, []);
});

test("a signed group keeps its order while its first record cannot be read", async (t) => {
  const w = rig(t);
  w.control.failList = () => Date.now() < 12_000;
  w.control.failRead = (id) => orderOf(w, id) === 0 && Date.now() < 12_000;
  const { done } = await publish(w, ["first", "second"]);
  await done.catch(() => {});
  await w.flush();
  assert.equal(w.requests.length, 0);
  assert.deepEqual(look(w).listed, [0, 1]);
  assert.match(look(w).text(1), /until this browser can read an earlier/);
  await w.run(20_000);
  assert.deepEqual(
    w.requests.map(({ id }) => orderOf(w, id)),
    [0, 1],
  );
  assert.equal(look(w).count, 0);
});

test("the page drops the wait for an unreadable record while another send runs", async (t) => {
  const w = rig(t);
  // The first record reaches a. Its read before b fails for two seconds.
  let reads = 0;
  w.control.failRead = (id) =>
    orderOf(w, id) === 0 && ++reads > 1 && Date.now() < 12_000;
  const open = holdPost(w, 1, "a");
  const { done } = await publish(w, ["first", "second", "third"], ["a", "b"]);
  let texts: string[] = [];
  let count = 0;
  w.engine.watch((items) => {
    const drawn = drawAll(w.engine, items);
    texts = drawn.records.map(({ pairs }) => pairs[1].text);
    count = drawn.count;
  });
  await w.flush();
  assert.match(texts[2], /until this browser can read an earlier/);
  assert.equal(count, 3);
  // The send of the second record still runs when that wait ends.
  await w.advance(15_000);
  assert.match(texts[2], /^Waiting for its turn/);
  assert.equal(count, 1);
  open();
  await done;
  await w.run(1_000);
  assert.equal(count, 0);
});

test("the page shows that a time came while a save and the full read still run", async (t) => {
  const w = rig(t);
  w.control.respond = (request) =>
    request.peer === "a" ? json(503, {}) : w.answer(request);
  w.control.failOutcome = (_id, peer) => peer === "b";
  const { done } = await publish(w, ["first"], ["a", "b"]);
  await done;
  let text = "";
  w.engine.watch(() => (text = look(w).text(0)));
  await w.run(14_000);
  assert.match(text, /Next receipt check in/);
  const slow = barrier();
  w.control.hold = ({ type }) =>
    type === "write" || type === "list" ? slow.opened : undefined;
  await w.advance(1_000);
  assert.match(text, /Next receipt check now\./);
  slow.open();
});

test("an unsaved result is saved also when the browser runs timers early", async (t) => {
  const w = rig(t, { early: true });
  w.control.failOutcome = first(8);
  const { done } = await publish(w, ["first"]);
  await done;
  // The page has no other event, so only the timer of the save can end this.
  while (look(w).count && w.tick(Date.now() + 20_000)) await w.flush();
  assert.equal(look(w).count, 0);
  assert.equal(w.requests.length, 1);
  assert.equal(w.writes.filter(({ failed }) => failed).length, 8);
});

test("no automatic retry of a record runs during its signing action", async (t) => {
  const w = rig(t);
  w.control.respond = (request) =>
    w.requests.length === 1 ? json(503, {}) : w.answer(request);
  const open = holdPost(w, 1);
  const { done } = await publish(w, ["first", "second"]);
  // The first record is due after 15 seconds. The action still runs.
  await w.run(40_000);
  assert.equal(w.requests.length, 2);
  open();
  await done;
  await w.advance(250);
  assert.deepEqual(w.log().slice(2), ["40250:receipt", "40250:post"]);
  assert.equal(look(w).count, 0);
});

/** The members of a result, by order. True means delivered to everyone. */
const delivered = (w: Rig, { members }: ActionResult) =>
  members.map((member) => [orderOf(w, member.id), isDelivered(member)]);

test("an action keeps an acceptance that a full read took from the working set", async (t) => {
  const w = rig(t);
  const open = holdPost(w, 1);
  const { done } = await publish(w, ["first", "second"]);
  await w.flush();
  assert.equal(w.posts(), 2);
  // The first record is delivered. A page change reads the whole list.
  await w.engine.invalidate();
  const reads = w.reads.get;
  open();
  assert.deepEqual(delivered(w, await done), [
    [0, true],
    [1, true],
  ]);
  assert.equal(w.reads.get, reads);
});

test("an action finds the receipt that another tab saved during a later turn", async (t) => {
  const w = rig(t);
  w.control.respond = (request) => {
    // The server has the record, and this tab loses the answer.
    if (w.requests.length === 1) {
      w.answer(request);
      throw new TypeError("dropped");
    }
    return w.answer(request);
  };
  const open = holdPost(w, 1);
  const { done } = await publish(w, ["first", "second"]);
  await w.flush();
  const first = [...w.records.values()][0];
  assert.equal(first.peers.self.state, "unknown");
  const second = w.openSecond();
  await second.run(() => second.engine.tryNow(first.id));
  const requests = w.requests.length;
  open();
  assert.deepEqual(delivered(w, await done), [
    [0, true],
    [1, true],
  ]);
  assert.equal(w.requests.length, requests);
});

test("Try now serves an earlier record that another tab resumed", async (t) => {
  const w = rig(t);
  w.control.respond = (request) =>
    request.kind === "post"
      ? json(422, { code: "refused", message: "Refused" })
      : w.answer(request);
  let rows: OutboxItem[] = [];
  w.engine.watch((items) => (rows = items));
  const { done } = await publish(w, ["first", "second"]);
  await done;
  const [first, last] = [...w.records.values()];
  await w.engine.stop(first.id);
  const second = w.openSecond();
  await second.run(() => second.engine.resume(first.id));
  // This page did not read the change.
  assert.deepEqual(
    rows.map(({ stopped }) => stopped),
    [true, false],
  );
  w.control.respond = undefined;
  const before = w.requests.length;
  await w.engine.tryNow(last.id);
  assert.deepEqual(
    w.requests.slice(before).map(({ id, kind }) => `${orderOf(w, id)} ${kind}`),
    ["0 receipt", "0 post", "1 receipt", "1 post"],
  );
  assert.equal(look(w).count, 0);
});

test("a refused Discard brings the record of another tab that depends on this one", async (t) => {
  const w = rig(t);
  w.control.respond = (request) =>
    request.kind === "post"
      ? json(422, { code: "refused", message: "Refused" })
      : w.answer(request);
  let rows: OutboxItem[] = [];
  w.engine.watch((items) => (rows = items));
  const { done } = await publish(w, ["leaf"]);
  await done;
  const [leaf] = w.records.values();
  await w.engine.stop(leaf.id);
  const second = w.openSecond();
  await second.run(() =>
    w.signer(["self"], second).signer.publish([profileItem("later")], ["self"]),
  );
  assert.deepEqual(
    rows.map(({ id }) => id),
    [leaf.id],
  );
  const lists = w.reads.list;
  const result = await w.engine.discard(leaf.id);
  assert.match(announce.discard(result), /Later records depend on this record/);
  await w.flush();
  assert.equal(w.reads.list, lists + 1);
  const own = (await w.store.list("ownhistory")) as Envelope[];
  const { outbox } = drawAll(w.engine, rows, own);
  assert.equal(outbox.rows.length, 2);
  const shown = outbox.rows.find(({ record }) => record.row.id === leaf.id);
  assert.equal(shown?.discard, "dependent");
});
