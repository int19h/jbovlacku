// The tables of the delivery summary: the outcome and the text of a
// recipient, the membership of the Not delivered list and of the file, and
// the state of a group, of a stopped record and of a handover.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { OutboxItem, PeerDelivery } from "../../src/data/store.ts";
import { profile, REFUSED, rowFor, SENT, VERIFYING } from "./delivery-rig.ts";
import {
  announce,
  groupSummary,
  handoverModel,
  noticeModel,
  headerModel,
  judgmentLabel,
  outboxModel,
  summarize,
  type ActionResult,
  type MemberResult,
  type Obstacle,
  type PairFacts,
} from "../../src/data/delivery-summary.ts";

const NOW = 100_000;
const [first, second] = [profile(1), profile(2)];
type Pair = [saved: Partial<PeerDelivery>, facts?: Partial<PairFacts>];
/** One record. Each recipient has saved fields and facts of the engine. */
function record(
  pairs: Record<string, Pair>,
  row: Partial<OutboxItem> = {},
  transport = first,
) {
  const peers = Object.keys(pairs);
  const item = rowFor(transport, peers, "g", row.order ?? 0);
  const facts: Record<string, PairFacts> = {};
  for (const [peer, [saved, known]] of Object.entries(pairs)) {
    Object.assign(item.peers[peer], { nextAttempt: NOW }, saved);
    facts[peer] = {
      held: false,
      waited: false,
      next: { kind: "send", at: NOW },
      ...known,
    };
  }
  return summarize({ ...item, ...row }, facts, NOW);
}
const one = (...pair: Pair) => record({ self: pair });
const accepted = { state: "accepted" } as const;
const at = (
  kind: "save" | "wait" | "earlier record",
  at: number,
): Obstacle => ({
  kind,
  at,
});
const unsaved = (saved: Partial<PeerDelivery>) => ({
  unsaved: { ...one({}).row.peers.self, ...saved },
  obstacle: at("save", NOW + 4_000),
});

test("the outcome comes from the saved row, or from the result that waits for its save", () => {
  const outcome = (...pair: Pair) => one(...pair).pairs[0].outcome;
  assert.equal(outcome({}), "never sent");
  assert.equal(outcome(accepted), "delivered");
  assert.equal(outcome(REFUSED), "refused");
  assert.equal(outcome(SENT), "unknown");
  assert.equal(outcome(VERIFYING), "verifying");
  assert.equal(outcome({ state: "missing-body" }), "missing body");
  assert.equal(outcome({ failure: "unresolved" }), "no address");
  assert.equal(outcome(SENT, unsaved(accepted)), "accepted, not saved");
  assert.equal(outcome(SENT, unsaved(REFUSED)), "refused, not saved");
  assert.equal(outcome({}, unsaved(SENT)), "result not saved");
  assert.equal(outcome({}, unsaved({ failure: "unresolved" })), "no address");
  assert.equal(outcome(accepted, unsaved(REFUSED)), "delivered");
  // The mark of the attempt that runs now is no earlier send.
  const mark = { sendAttempt: "mine", sendStarted: NOW };
  assert.equal(outcome(mark), "send started");
  assert.equal(
    outcome(mark, { attempt: "mine", work: "send", held: false }),
    "never sent",
  );
  assert.equal(outcome(mark, { attempt: "other" }), "send started");
});

test("the text names the last result, and then what happens now or next", () => {
  const text = (saved: Pair[0], facts?: Pair[1], row?: Partial<OutboxItem>) =>
    record({ self: [saved, facts] }, row).pairs[0].text;
  const unknown =
    "The server did not answer. The client asks whether the record arrived before it sends the same bytes again.";
  const timeout = { ...SENT, failure: "timeout" } as const;
  const refused = { ...REFUSED, error: "Too long." };
  const receipt = (at: number) => ({ next: { kind: "receipt", at } as const });
  const rows: [string, string][] = [
    [text(accepted), "Delivered."],
    [text({}), "Waiting to send. Next try now."],
    [
      text(
        { attempts: 1 },
        {
          obstacle: at("wait", NOW + 9_000),
          next: { kind: "send", at: NOW + 9_000 },
        },
      ),
      "Waiting to send again. Next try in 9 seconds.",
    ],
    [text({}, { work: "turn" }), "Waiting for its turn in this delivery."],
    [text({}, { work: "mark" }), "Delivery is in progress."],
    [
      text({}, { work: "send" }),
      "A send started. Its outcome is not confirmed yet.",
    ],
    [
      text({}, { obstacle: { kind: "connection" } }),
      "Waiting for a connection.",
    ],
    [
      text({}, { held: true }),
      "Waiting to send. Delivery of this record continues after the delivery that runs now.",
    ],
    [
      text({}, { obstacle: at("earlier record", Infinity) }),
      "Waiting to send. This record waits until this browser saves a delivery result of an earlier record of the same group.",
    ],
    [
      text({}, { obstacle: at("earlier record", NOW + 9_000) }),
      "Waiting to send. This record waits until this browser can read an earlier record of the same group again.",
    ],
    [
      text(timeout, {
        obstacle: at("wait", NOW + 9_000),
        ...receipt(NOW + 9_000),
      }),
      `${unknown} Next receipt check in 9 seconds.`,
    ],
    [
      text(timeout, { obstacle: { kind: "stopped" } }, { stopped: true }),
      `${unknown} Automatic delivery is stopped.`,
    ],
    [
      text(timeout, { obstacle: { kind: "connection" } }),
      `${unknown} Waiting for a connection.`,
    ],
    [
      text(refused, { obstacle: { kind: "refused" } }),
      "Too long. Retries are paused until you try again.",
    ],
    [
      text({}, { work: "lookup" }),
      "Checking whether the server already has this record.",
    ],
    [
      text(timeout, { work: "lookup" }),
      `${unknown} Checking whether the server already has this record.`,
    ],
    // A running lookup does not ask for another try.
    [
      text(refused, { obstacle: { kind: "refused" }, work: "lookup" }),
      "Too long. Checking whether the server already has this record.",
    ],
    [
      text(refused, { obstacle: { kind: "refused" }, work: "turn" }),
      "Too long. Waiting for its turn in this delivery.",
    ],
    [
      text(SENT, unsaved(accepted), { stopped: true }),
      "The server accepted this record. This browser still needs to save the receipt. Automatic delivery is stopped. Next save attempt in 4 seconds.",
    ],
    [
      text({ state: "missing-body", error: "No body." }, unsaved(accepted)),
      "The server accepted this record. This browser still needs to save the receipt. Next save attempt in 4 seconds.",
    ],
    [
      text({}, unsaved(refused)),
      "Too long. This browser still needs to save that answer. Next save attempt in 4 seconds.",
    ],
    [
      text({}, unsaved(SENT)),
      "The latest delivery result is not saved yet. This browser saves it before it contacts the server again. Next save attempt in 4 seconds.",
    ],
  ];
  for (const [actual, expected] of rows) assert.equal(actual, expected);
  assert.match(
    text(
      { failure: "unresolved", error: "No address." },
      { obstacle: { kind: "no address" } },
    ),
    /^No address\. The signed bytes are kept here\. .*save the record as a file/,
  );
});

test("each shown time is the time of the next operation", () => {
  const next = (...pair: Pair) => one(...pair).pairs[0].next;
  const request = { kind: "receipt", at: NOW + 9_000 } as const;
  assert.deepEqual(next(SENT, { next: request }), request);
  assert.deepEqual(next(SENT, unsaved(REFUSED)), at("save", NOW + 4_000));
  for (const facts of [
    { work: "lookup" },
    { held: true },
    { obstacle: { kind: "stopped" } },
    { obstacle: { kind: "refused" } },
    { obstacle: { kind: "connection" } },
    { obstacle: at("earlier record", NOW + 9_000) },
  ] as Partial<PairFacts>[])
    assert.equal(next(SENT, { next: request, ...facts }), null);
});

test("the list leaves out a record only while its first send is under way", () => {
  const mark = { sendAttempt: "mine", sendStarted: NOW };
  const listed = (...pair: Pair) => one(...pair).listed;
  assert.equal(listed({}, { work: "mark" }), false);
  assert.equal(listed({}, { work: "turn" }), false);
  assert.equal(listed(mark, { work: "send", attempt: "mine" }), false);
  assert.equal(listed({}), false, "due, and nothing holds it");
  assert.equal(listed(accepted), false);
  // Its turn ended, and the action still runs.
  assert.equal(listed({}, { held: true }), true);
  // A step failed. It stays listed during the next try.
  assert.equal(listed({}, { waited: true, work: "turn" }), true);
  assert.equal(listed({}, { waited: true, work: "mark" }), true);
  assert.equal(listed({}, { obstacle: at("earlier record", Infinity) }), true);
  for (const kind of ["connection", "stopped"] as const)
    for (const work of [undefined, "turn", "mark"] as const)
      assert.equal(listed({}, { obstacle: { kind }, work }), true);
  assert.equal(listed(mark), true);
  assert.equal(listed({}, unsaved(accepted)), true);
  for (const saved of [REFUSED, SENT, VERIFYING, { attempts: 1 }])
    assert.equal(listed(saved, { work: "turn" }), true);
  // One recipient of two is enough. A record without recipients never left.
  const both = (saved: Partial<PeerDelivery>) =>
    record({ a: [{}, { work: "send" }], b: [saved, { work: "turn" }] });
  assert.equal(both({}).listed, false);
  assert.equal(both(accepted).listed, false);
  assert.equal(both(SENT).listed, true);
  assert.equal(record({}).listed, true);
  assert.equal(record({}).delivered, false);
});

test("a group has one state, and the first match wins", () => {
  const group = (...records: ReturnType<typeof record>[]) => {
    const ids = records.map(({ row }) => row.id);
    return groupSummary(records, ids);
  };
  const status = (...records: ReturnType<typeof record>[]) =>
    group(...records).status;
  const done = one(accepted);
  const other = (...pair: Pair) => record({ self: pair }, {}, second);
  assert.equal(status(done, other(accepted)), "delivered");
  assert.equal(groupSummary([], ["a"]).status, "unavailable");
  assert.equal(groupSummary([], ["a"]).failed, false);
  const missing = groupSummary([done], [done.row.id, "gone"]);
  assert.equal(missing.status, "missing");
  assert.equal(missing.failed, true);
  assert.equal(missing.headline, "Saved. Some records are missing here.");
  assert.match(missing.explanation, /^1 of 2 signed records/);
  assert.equal(status(done, other({}, { work: "turn" })), "in progress");
  // The mark of another page is no failure.
  const mark = { sendAttempt: "other", sendStarted: NOW };
  assert.equal(status(done, other(mark, { work: "lookup" })), "in progress");
  // After a failure, only the page's own Try now is progress.
  for (const [failed, answer] of [
    [one(SENT, { work: "lookup" }), "unconfirmed"],
    [one(SENT, { work: "send" }), "unconfirmed"],
    [one({ state: "missing-body" }, { work: "lookup" }), "not delivered"],
    [one({}, { waited: true, work: "mark" }), "not delivered"],
    [one(mark, { waited: true, work: "lookup" }), "unconfirmed"],
    [one({}, unsaved(SENT)), "saving"],
    [one({}, unsaved(accepted)), "saving"],
  ] as const) {
    const records = [failed, other({}, { work: "send" })];
    const ids = records.map(({ row }) => row.id);
    assert.equal(group(...records).status, answer);
    assert.equal(group(...records).failed, true);
    assert.equal(groupSummary(records, ids, true).status, "in progress");
  }
  assert.equal(group(done, other({}, { work: "send" })).failed, false);
  // A hold of the scheduler is no work.
  assert.equal(status(done, other({}, { held: true })), "not delivered");
  assert.equal(status(one(SENT), other({}, unsaved(SENT))), "saving");
  assert.equal(status(one(SENT), other(REFUSED)), "unconfirmed");
  assert.equal(status(done, other(REFUSED)), "not delivered");
  assert.equal(group(done, other(REFUSED)).failed, true);
  const mixed = group(
    record({ self: [SENT] }, { stopped: true }),
    other(VERIFYING),
  );
  assert.equal(mixed.headline, "Saved. Outcome unconfirmed.");
  assert.match(
    mixed.explanation,
    /keeps the exact signed bytes and will check the receipt again when online/,
  );
  // A missing address is an answer of this browser, not of a server.
  assert.doesNotMatch(
    group(one({}, unsaved({ failure: "unresolved" }))).explanation,
    /A server answered/,
  );
  assert.match(
    groupSummary([record({ self: [SENT] }, { stopped: true })], [done.row.id])
      .explanation,
    /Automatic delivery is stopped/,
  );
});

test("the file holds every record without a saved acceptance, also outside the list", () => {
  const sending = one({}, { work: "send" });
  const held = record(
    { self: [{}, { obstacle: at("earlier record", Infinity) }] },
    {},
    second,
  );
  const done = record({ self: [accepted] }, {}, profile(3));
  const model = outboxModel([sending, held, done], []);
  assert.deepEqual(
    model.rows.map(({ record }) => record.row.id),
    [held.row.id],
  );
  assert.equal(headerModel([sending, held, done]), 1);
  assert.deepEqual(
    model.file.items.map(({ transport }) => transport),
    [sending.row.transport, held.row.transport],
  );
  assert.match(model.file.before, /also a record that this list does not show/);
  assert.deepEqual(
    model.delivered.map(({ id }) => id),
    [done.row.id],
  );
});

test("the controls follow the stop and the dependencies of a record", () => {
  const stopped = (row: Partial<OutboxItem> = {}, facts?: Pair[1]) =>
    record({ self: [SENT, facts] }, { stopped: true, ...row });
  const model = (
    records: Parameters<typeof outboxModel>[0],
    own: Parameters<typeof outboxModel>[1] = [],
  ) =>
    outboxModel(records, own).rows.map(({ discard, controls }) => [
      discard,
      controls.join(" "),
    ]);
  assert.deepEqual(model([one(SENT)]), [[undefined, "try stop"]]);
  // Another try is not available while this tab works for the record.
  const busy = (facts?: Pair[1]) =>
    outboxModel([one(REFUSED, facts)], []).rows[0].busy;
  assert.equal(busy(), false);
  assert.equal(busy({ work: "lookup" }), true);
  assert.equal(busy({ held: true }), true);
  assert.deepEqual(model([stopped()]), [["leaf", "resume export discard"]]);
  assert.deepEqual(model([stopped()], null), [
    ["unavailable", "resume export"],
  ]);
  // A result that still needs saving keeps Discard away.
  assert.deepEqual(model([stopped({}, unsaved(SENT))]), [
    ["leaf", "resume export"],
  ]);
  const later = profile(1, [first.envelope.id], "2");
  assert.deepEqual(model([stopped(), record({ self: [SENT] }, {}, later)]), [
    ["dependent", "resume export"],
    [undefined, "try stop"],
  ]);
  assert.deepEqual(model([stopped()], [later.envelope]), [
    ["dependent", "resume export"],
  ]);
  const compromise = structuredClone(first);
  compromise.envelope.header.action = { kind: "identity.compromise" };
  assert.deepEqual(
    model([stopped({ transport: JSON.stringify(compromise) })]),
    [["lifecycle", "resume export"]],
  );
  assert.deepEqual(model([stopped({ transport: "{" })]), [
    ["unavailable", "resume export"],
  ]);
});

test("the paragraph names each reason once, from the same facts as the rows", () => {
  const reasons = (...records: ReturnType<typeof record>[]) =>
    outboxModel(records, []).reasons;
  assert.equal(reasons(one(accepted)), "");
  const paused = { obstacle: { kind: "refused" } } as const;
  const refused = reasons(
    one(REFUSED, paused),
    record({ self: [REFUSED, paused] }, {}, second),
  );
  assert.equal(refused.match(/A server refused some records/g)?.length, 1);
  assert.match(refused, /Waiting records stay in this browser/);
  // The user tried again, so the page does not ask for that step.
  for (const work of ["turn", "lookup", "mark", "send"] as const) {
    const trying = one(REFUSED, { ...paused, work });
    assert.doesNotMatch(reasons(trying), /A server refused/);
    assert.match(
      reasons(trying, record({ self: [REFUSED, paused] }, {}, second)),
      /A server refused/,
    );
  }
  assert.match(
    reasons(one({}, { obstacle: { kind: "connection" } })),
    /Some records wait for a connection/,
  );
  assert.match(
    reasons(one({ ...SENT, failure: "offline" })),
    /No connection to the server was reported for some records/,
  );
  // A result that waits for its save hides the older saved reason.
  const missing = { state: "missing-body" } as const;
  const offline = { ...SENT, failure: "offline" } as const;
  for (const [saved, reason, facts] of [
    [REFUSED, /A server refused/, paused],
    [missing, /stored a signed header without its required body/],
    [offline, /No connection to the server was reported/],
  ] as const) {
    const other = record({ self: [SENT] }, {}, second);
    assert.match(reasons(one(saved, facts), other), reason);
    const saving = reasons(one(saved, unsaved(accepted)), other);
    assert.match(saving, /could not save some delivery results/);
    assert.match(saving, /Some delivery outcomes are unknown/);
    assert.doesNotMatch(saving, reason);
  }
  assert.match(
    reasons(one({}, unsaved({ failure: "unresolved" }))),
    /could not save some delivery results/,
  );
  const stop = reasons(record({ self: [REFUSED] }, { stopped: true }));
  assert.match(stop, /^Stopped records stay in this browser/);
});

test("a handover is complete only with both saved acceptances", () => {
  const headline = (...pairs: (Pair | undefined)[]) =>
    handoverModel(
      ...(pairs.map((pair) => pair && one(...pair)) as [never, never]),
    ).headline;
  const receipt = unsaved(accepted);
  const pending = {
    state: "accepted" as const,
    receipt: { interpretation: "pending", reasons: ["index_lag"] },
  } as Partial<PeerDelivery>;
  assert.equal(headline([pending], [pending]), "Both events delivered.");
  assert.doesNotMatch(headline([pending], [pending]), /active/);
  assert.equal(headline([accepted], [accepted]), "Both events delivered.");
  assert.equal(
    headline([accepted], undefined),
    "Transfer delivered. Acceptance unavailable in this browser.",
  );
  assert.equal(
    headline([accepted], [SENT, receipt]),
    "Transfer delivered. Acceptance accepted, saving the receipt.",
  );
  assert.equal(
    headline([SENT, receipt], [{}]),
    "Transfer accepted, saving the receipt. Acceptance waiting.",
  );
  assert.equal(headline([{}], [{}]), "Transfer waiting. Acceptance waiting.");
  assert.equal(
    headline([accepted], [SENT]),
    "Transfer delivered. Acceptance unconfirmed.",
  );
  assert.equal(
    headline([REFUSED], [accepted]),
    "Transfer refused. Acceptance delivered.",
  );
  assert.equal(
    headline([REFUSED], [REFUSED]),
    "Transfer refused. Acceptance refused.",
  );
  assert.equal(
    headline([SENT, { work: "lookup" }], undefined),
    "Transfer unconfirmed. Acceptance unavailable in this browser.",
  );
  const empty = record({});
  assert.doesNotMatch(handoverModel(empty, empty).headline, /complete/);
  const stopped = record({ self: [{}] }, { stopped: true });
  assert.equal(
    handoverModel(stopped, stopped).headline,
    "Transfer stopped. Acceptance stopped.",
  );
  // The other recipient still waits.
  for (const saved of [accepted, SENT, REFUSED])
    for (const stopped of [false, true]) {
      const pairs: Record<string, Pair> = { a: [{}, unsaved(saved)], b: [{}] };
      const text = handoverModel(record(pairs, { stopped }), undefined);
      assert.match(text.headline, /saving a delivery result/);
      if (stopped) assert.match(text.headline, /stopped/);
    }
  assert.deepEqual(handoverModel(one(accepted), undefined).lines, [
    "Transfer: self: Delivered.",
    "Acceptance: not in this browser's outbox.",
  ]);
  assert.equal(noticeModel(one(accepted)).headline, "Notice delivered.");
  assert.equal(
    noticeModel(undefined).headline,
    "Notice unavailable in this browser.",
  );
  assert.equal(noticeModel(one({})).headline, "Notice waiting.");
  assert.match(noticeModel(one(accepted)).lines[0], /^Notice: self: /);
});

const member = (
  record: MemberResult["record"],
  saving = false,
): MemberResult => ({ id: first.envelope.id, record, saving });
const result = (members: MemberResult[], error?: string): ActionResult => ({
  members,
  ...(error
    ? { error: { id: first.envelope.id, error: new Error(error) } }
    : {}),
});
const FULL = "The storage is full.";

test("a signature is published only with every receipt, and it never names a storage error", () => {
  const says = (members: MemberResult[], error?: string) =>
    announce.signed(result(members, error), "published", "saved");
  const done = member(one(accepted));
  const both = record({ self: [accepted], mirror: [accepted] });
  const partial = record({ self: [accepted], mirror: [REFUSED] });
  assert.equal(says([done]), "published");
  assert.equal(says([done, member(both)]), "published");
  assert.equal(says([member(partial)]), "saved");
  assert.equal(says([done, member(partial)]), "saved");
  assert.equal(says([]), "saved");
  assert.equal(says([member(record({}))]), "saved");
  assert.equal(says([done, member("gone")]), "saved");
  assert.equal(says([done, member("not read")], FULL), "saved");
  // An accepted record is not published before its receipt is saved.
  assert.equal(says([member(one(SENT, unsaved(accepted)), true)]), "saved");
  // Another record can fail to save after both have their receipts.
  assert.equal(says([done, member(both)], FULL), "published");
});

test("Try now says what the action found out about its record", () => {
  const says = (...args: Parameters<typeof member>) =>
    announce.tryNow(result([member(...args)], FULL));
  const rows: [string, RegExp][] = [
    [says("gone"), /no longer in this browser's outbox/],
    [says("not read"), /The storage is full/],
    [says(one(accepted)), /^Delivered\.$/],
    [
      says(one(SENT, unsaved(accepted)), true),
      /still needs to save the receipt/,
    ],
    [
      says(one({}, unsaved(REFUSED)), true),
      /still needs to save a delivery result/,
    ],
    [says(one(SENT)), /^Delivery is unconfirmed/],
    [says(one(REFUSED)), /^Still not delivered/],
    [says(one({})), /^Still not delivered/],
  ];
  for (const [text, expected] of rows) assert.match(text, expected);
});

test("Resume, Stop and Discard name a storage error only when the command did not save", () => {
  const stopped = member(record({ self: [{}] }, { stopped: true }));
  const active = member(one({}));
  const resumed = /^Delivery resumed/;
  assert.match(announce.resume(result([active])), resumed);
  assert.match(announce.resume(result([active], FULL)), resumed);
  assert.match(announce.resume(result([stopped], FULL)), /storage is full/);
  assert.match(announce.resume(result([member("not read")], FULL)), /is full/);
  assert.match(
    announce.resume(result([{ ...stopped, saving: true }], FULL)),
    /still needs to save a delivery result/,
  );
  assert.match(announce.resume(result([member("gone")], FULL)), /no longer in/);
  assert.match(announce.stop(result([stopped])), /^Stopped\./);
  assert.match(
    announce.stop(result([active], FULL)),
    /^Stop did not take effect\. .*storage is full/,
  );
  assert.match(announce.discard(result([member("gone")])), /^Discarded/);
  assert.match(announce.discard(result([stopped], FULL)), /storage is full/);
});

test("the retry of a publication announces only what its page does not show", () => {
  const says = (members: MemberResult[], error?: string) =>
    announce.groupRetry(result(members, error));
  assert.equal(says([member(one(accepted)), member(one(REFUSED))]), undefined);
  assert.equal(says([member(one(accepted))], FULL), undefined);
  assert.match(says([member("not read")], FULL)!, /storage is full/);
  assert.match(
    says([member("not read"), member(one({}, unsaved(REFUSED)), true)], FULL)!,
    /still needs to save a delivery result/,
  );
});

test("the label of a judgment names the state of each current head once", () => {
  const judged = (
    value: string,
    pairs: Record<string, Pair>,
    row: Partial<OutboxItem> = {},
  ) => {
    const { envelope } = structuredClone(first);
    const { header } = envelope;
    return record(pairs, row, {
      ...first,
      envelope: {
        ...envelope,
        header: {
          ...header,
          action: { kind: "judgment.set", target: "jve1:x", value },
        },
      },
    });
  };
  const label = (pair: Pair, row?: Partial<OutboxItem>, value = "bless") =>
    judgmentLabel([judged(value, { self: pair }, row)]);
  const kept = (state: string, judgment = "endorsement") =>
    `Delivery of your ${judgment} is ${state}. See Not delivered.`;
  const waits = "Your endorsement is not delivered yet.";
  assert.equal(judgmentLabel([]), "");
  assert.equal(label([{}, { work: "send" }]), waits);
  assert.equal(label([{}, { obstacle: { kind: "connection" } }]), waits);
  assert.equal(label([{ state: "missing-body" }]), waits);
  // A check of an unknown outcome does not change the label.
  assert.equal(label([SENT]), kept("not confirmed"));
  assert.equal(label([SENT, { work: "lookup" }]), kept("not confirmed"));
  // The server accepted it, so nothing is open for the reader.
  assert.equal(label([SENT, unsaved(accepted)]), "");
  assert.equal(label([{}, unsaved(accepted)], { stopped: true }), "");
  assert.equal(label([{}, unsaved(SENT)]), kept("not confirmed"));
  assert.equal(label([REFUSED]), kept("refused"));
  assert.equal(label([SENT, unsaved(REFUSED)]), kept("refused"));
  assert.equal(label([{ failure: "unresolved" }]), kept("not possible"));
  for (const saved of [{}, SENT, REFUSED])
    assert.equal(label([saved], { stopped: true }), kept("stopped"));
  assert.equal(label([REFUSED], {}, "curse"), kept("refused", "opposition"));
  assert.equal(label([SENT], {}, "clear"), kept("not confirmed", "clear"));
  // One recipient of several can keep the record from its end.
  assert.equal(
    judgmentLabel([judged("bless", { self: [accepted], mirror: [REFUSED] })]),
    kept("refused"),
  );
  assert.equal(
    judgmentLabel([
      judged("bless", { self: [{}, unsaved(accepted)], mirror: [{}] }),
    ]),
    waits,
  );
  const heads = [
    judged("bless", { self: [{}] }),
    judged("bless", { self: [{}] }),
    judged("bless", { self: [REFUSED] }),
    judged("curse", { self: [SENT] }, { stopped: true }),
  ];
  assert.equal(
    judgmentLabel(heads),
    `${waits} ${kept("refused")} ${kept("stopped", "opposition")}`,
  );
});
