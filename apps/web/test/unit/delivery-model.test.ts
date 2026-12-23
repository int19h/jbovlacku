// An extended model of delivery recovery on the shared rig. The rig checks
// every request against its own facts. Each scenario also names the POSTs
// that it permits, and `finish` compares every recipient with its server.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { LocalStore, OutboxItem } from "../../src/data/store.ts";
import {
  brokenBody,
  canonical,
  DeliveryEngine,
  json,
  nav,
  originOf,
  pair,
  profile,
  receiptFor,
  REFUSED,
  rig,
  rowFor,
  SENT,
  storedEnvelopeHash,
  variantHash,
  variants,
  VERIFYING,
  type Answer,
  type Kind,
  type Rig,
  type ServerPair,
} from "./delivery-rig.ts";

/** The rig with rows and with the server's truth, by pair or by recipient. */
function world(
  w: Rig,
  rows: OutboxItem[],
  truths: Record<string, Partial<ServerPair>>,
) {
  w.add(...rows);
  for (const row of rows)
    for (const peer of Object.keys(row.peers))
      Object.assign(
        w.server(row.id, peer),
        truths[pair(row.id, peer)] ?? truths[peer],
      );
  return w;
}
function finish(w: Rig, label: string, permitted: number) {
  w.settled();
  assert.deepEqual(w.violations, [], `${label}: ${w.trace()}`);
  const posts = w.posts();
  assert.ok(posts <= permitted, `${label}: ${posts} POSTs: ${w.trace()}`);
}

// ---------------------------------------------------------------------------
// Family A: a receipt that permits repair, then a failed send mark. The
// evidence from the receipt must survive, and a timed recovery follows.

for (const saved of ["refused", "verifying", "unknown"] as const)
  for (const driver of ["Try now", "timer"] as const)
    for (const later of ["header", "404"] as const) {
      // A saved refusal has no automatic attempt. Only Try now starts it.
      if (saved === "refused" && driver === "timer") continue;
      test(`model A: saved ${saved}, ${driver}, missing-body receipt, failed mark, later lookups ${later}`, async (t) => {
        const w = rig(t);
        const base =
          saved === "refused"
            ? REFUSED
            : saved === "verifying"
              ? VERIFYING
              : SENT;
        const row = rowFor(variants[1], ["self"], "g", 0, {
          self: {
            ...base,
            ...(saved === "refused" ? {} : { nextAttempt: Date.now() }),
          },
        });
        world(w, [row], {
          self: { holds: "header", variant: saved === "verifying" },
        });
        if (later === "404") {
          // The first receipt shows the header without its body. Later
          // lookups answer 404, as after a server restore.
          const first = () =>
            Response.json(
              receiptFor(row, {
                envelope_hash:
                  saved === "verifying"
                    ? variantHash
                    : storedEnvelopeHash(row.transport),
                body_status: "missing",
                body_hash: null,
              }),
            );
          w.server(row.id, "self").script.receipt = [
            first,
            ...Array(30).fill(() => json(404, { message: "Not found" })),
          ];
        }
        let marks = 1;
        w.control.failMark = () => marks-- > 0;
        if (driver === "Try now") await w.engine.tryNow(row.id).catch(() => {});
        else w.engine.start();
        // No user action follows. A timed recovery must repair the record.
        await w.run(600_000);
        finish(w, `A ${saved} ${driver} ${later}`, 1);
      });
    }

// ---------------------------------------------------------------------------
// Family B: an open verification receives answers that prove nothing. Only
// positive evidence may close it. The server holds the full record, so no
// further POST is permitted.

const malformed: Record<string, Partial<Record<Kind, Answer[]>>> = {
  "receipt with a null body hash": {
    receipt: [
      () =>
        Response.json({
          ...receiptFor(rowFor(variants[1], ["self"])),
          body_status: "present",
          body_hash: null,
        }),
    ],
  },
  "envelope bytes that do not parse": {
    envelope: [() => new Response("{")],
  },
  "envelope with another hash": {
    envelope: [() => new Response(canonical(variants[1].envelope))],
  },
  "404 during the check": {
    receipt: [() => json(404, { message: "Not found" })],
  },
  "receipt for another event": {
    receipt: [
      () =>
        Response.json(
          receiptFor(rowFor(variants[1], ["self"]), {
            id: "jve1:" + "f".repeat(64),
          }),
        ),
    ],
  },
};
for (const [name, script] of Object.entries(malformed))
  for (const failSave of [false, true])
    test(`model B: open verification, ${name}${failSave ? ", failed outcome write" : ""}`, async (t) => {
      const w = rig(t);
      const row = rowFor(variants[1], ["self"], "g", 0, {
        self: {
          ...VERIFYING,
          receipt: receiptFor(rowFor(variants[1], ["self"]), {
            envelope_hash: variantHash,
          }),
          nextAttempt: Date.now(),
        },
      });
      let injected = 0;
      world(w, [row], {
        self: {
          holds: "full",
          variant: true,
          script: Object.fromEntries(
            Object.entries(script).map(([kind, answers]) => [
              kind,
              answers.map((answer) => () => {
                injected++;
                return answer();
              }),
            ]),
          ),
        },
      });
      let writes = failSave ? 1 : 0;
      w.control.failOutcome = () => writes-- > 0;
      w.engine.start();
      await w.run(300_000);
      assert.equal(injected, 1);
      if (failSave) assert.ok(writes < 1);
      finish(w, `B ${name}`, 0);
    });

// ---------------------------------------------------------------------------
// Family C: command order and Stop.

test("model C: Stop during a held automatic lookup, then the lookup answers 404", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["self"], "g", 0, {
    self: { ...SENT, nextAttempt: Date.now() },
  });
  world(w, [row], { self: { hold: { receipt: 5_000 } } });
  w.engine.start();
  await w.run(1_000);
  await w.engine.stop(row.id);
  await w.run(30_000);
  assert.equal(w.records.get(row.id)!.stopped, true);
});
for (const order of [
  ["resume", "stop"],
  ["stop", "resume"],
  ["try", "stop"],
  ["stop", "try"],
] as const)
  test(`model C: ${order.join(" then ")} called back to back run in order`, async (t) => {
    const w = rig(t);
    const row = rowFor(variants[1], ["self"], "g", 0, {
      self: { ...SENT, nextAttempt: Date.now() + 3_600_000 },
    });
    row.stopped = true;
    world(w, [row], { self: { hold: { receipt: 2_000 } } });
    const calls = order.map((command) =>
      command === "stop"
        ? w.engine.stop(row.id)
        : (command === "resume"
            ? w.engine.resume(row.id)
            : w.engine.tryNow(row.id)
          ).catch(() => {}),
    );
    await w.run(10_000);
    await Promise.all(calls);
    const last = order.at(-1);
    assert.equal(
      w.records.get(row.id)!.stopped,
      last === "stop" || (last === "try" && order[0] === "stop"),
      `${order.join(" then ")}: ${w.trace()}`,
    );
  });

// ---------------------------------------------------------------------------
// Family D: groups. A failed parent must not keep an eligible child from
// its recipient.

test("model D: explicit group publish while the browser reports offline, parent write fails", async (t) => {
  const w = rig(t);
  const { signer } = await w.signer();
  w.control.failOutcome = (id, _, next) =>
    id === [...w.records.keys()][0] && next.state === "accepted";
  nav.onLine = false;
  const bless = (digit: string) => ({
    action: {
      kind: "judgment.set",
      target: "jve1:" + digit.repeat(64),
      value: "bless",
    },
    body: null,
  });
  await signer.publish([bless("b"), bless("c")]).catch(() => {});
  const ids = [...w.records.keys()];
  assert.equal(ids.length, 2);
  // The child was already authorized by the explicit call. It gets its turn.
  assert.equal(w.posts(ids[1]), 1, `child posts: ${w.trace()}`);
});
test("model D: a parent whose record reads fail does not hold a child at a recipient it finished", async (t) => {
  const w = rig(t);
  const parent = rowFor(profile(21), ["a", "b"], "chain", 0, {
    a: { state: "accepted", attempts: 1, nextAttempt: null },
    b: { ...REFUSED },
  });
  const child = rowFor(profile(22, [parent.id]), ["a"], "chain", 1);
  world(w, [parent, child], {
    [pair(parent.id, "a")]: { holds: "full" },
    [pair(parent.id, "b")]: { refuse: true },
  });
  w.control.failRead = (id) => id === parent.id;
  w.engine.start();
  await w.run(30_000);
  assert.equal(
    w.records.get(child.id)!.peers.a.state,
    "accepted",
    `child at a: ${w.trace()}`,
  );
});

// ---------------------------------------------------------------------------
// Family E: a local save while another recipient's request is held, and a
// pending write superseded by another tab's newer send mark.

test("model E: a local save commits while another recipient's POST is held", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["a", "b"]);
  world(w, [row], { b: { hold: { post: 5_000 } } });
  let fails = 1;
  w.control.failOutcome = (_id, peer, next) =>
    peer === "a" && next.state === "accepted" && fails-- > 0;
  w.engine.start();
  await w.run(2_000);
  assert.equal(
    w.records.get(row.id)!.peers.a.state,
    "accepted",
    `a after 2 s: ${w.trace()}`,
  );
  await w.run(10_000);
  finish(w, "E held sibling", 2);
});
test("model E: a pending refusal superseded by a newer send mark lets its recipient continue", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["self"]);
  world(w, [row], { self: { refuse: true } });
  w.control.failOutcome = (_id, _peer, next) => next.state === "refused";
  w.engine.start();
  await w.run(1_000);
  assert.equal(w.unsaved.size, 1);
  // Another tab sends again with a newer mark, and the server now accepts.
  w.server(row.id, "self").refuse = false;
  w.server(row.id, "self").holds = "full";
  w.otherTab(row.id, "self", {
    state: "unknown",
    attempts: 2,
    sendAttempt: "tab2",
    sendStarted: Date.now(),
    attempt: "tab2",
    nextAttempt: Date.now(),
  });
  // Rows that change still fail to save until 40 s. A transaction that
  // changes nothing still commits.
  w.control.failWrite = () => w.at() < 40_000;
  const installed = w.at();
  await w.run(29_000);
  // The newer row's own receipt schedule runs. The old refusal holds nothing.
  assert.ok(
    w.requests.some(({ kind, at }) => kind === "receipt" && at > installed),
    `no lookup after the newer mark: ${w.trace()}`,
  );
  await w.run(120_000);
  finish(w, "E superseded", 1);
});

// ---------------------------------------------------------------------------
// Family F: Retry-After on every path that schedules an automatic request.

const retryAnswers: Record<string, { kind: Kind; answer: Answer }> = {
  "a 201 with an unusable body": {
    kind: "post",
    answer: () =>
      new Response("{", { status: 201, headers: { "retry-after": "60" } }),
  },
  "a 404 lookup": {
    kind: "receipt",
    answer: () => json(404, { message: "Not found" }, "60"),
  },
  "a 503 POST": {
    kind: "post",
    answer: () => json(503, { message: "Busy" }, "60"),
  },
};
for (const [name, { kind, answer }] of Object.entries(retryAnswers))
  test(`model F: Retry-After on ${name} holds automatic requests`, async (t) => {
    const w = rig(t);
    const row = rowFor(
      variants[1],
      ["self"],
      "g",
      0,
      kind === "receipt" ? { self: { ...SENT, nextAttempt: Date.now() } } : {},
    );
    world(w, [row], { self: { script: { [kind]: [answer] } } });
    w.engine.start();
    await w.run(300_000);
    finish(w, `F ${name}`, kind === "receipt" ? 1 : 2);
  });
test("model F: a malformed Retry-After date uses ordinary backoff", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["self"]);
  world(w, [row], {
    self: {
      script: {
        post: [() => json(503, { message: "Busy" }, "2050-01-01")],
      },
    },
  });
  w.engine.start();
  await w.run(60_000);
  finish(w, "F malformed date", 2);
});

// ---------------------------------------------------------------------------
// Regressions outside the model: page facts and scan cost.

test("page facts: a held first lookup is not a send, and an unknown outcome is unconfirmed", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["self"]);
  world(w, [row], { self: { hold: { receipt: 5_000 } } });
  nav.onLine = false;
  const trying = w.engine.tryNow(row.id).catch(() => {});
  await w.run(1_000);
  const [held] = w.engine.summary(w.records.get(row.id)!).pairs;
  assert.equal(held.outcome, "never sent");
  assert.equal(held.work, "lookup");
  assert.doesNotMatch(held.text, /send started/);
  assert.match(
    held.text,
    /Checking whether the server already has this record/,
  );
  await w.run(5_000);
  await trying;
  nav.onLine = true;
  const unknown = rowFor(variants[1], ["self"], "g", 0, {
    self: { ...SENT, nextAttempt: Date.now() + 60_000 },
  });
  const summary = w.engine.summary(unknown);
  assert.equal(summary.unconfirmed, true);
  assert.equal(summary.pairs[0].next?.kind, "receipt");
});
test("page facts: a record without recipients is not delivered", (t) => {
  const { engine } = rig(t);
  const empty = { ...rowFor(variants[1], ["self"]), peers: {} };
  assert.equal(engine.summary(empty).delivered, false);
  assert.equal(engine.summary(empty).listed, true);
});
test("an idle outbox reads group keys in linear time", async (t) => {
  const w = rig(t);
  const count = 160;
  const rows = Array.from({ length: count }, (_, index) => {
    const row = rowFor(variants[1], ["self"], `group-${index}`, 0, {
      self: { ...REFUSED },
    });
    return {
      ...row,
      id: `jve1:${index.toString(16).padStart(64, "0")}`,
      signedAt: index,
    };
  });
  let reads = 0;
  const proxies = rows.map(
    (row) =>
      new Proxy(row, {
        get(target, property, receiver) {
          if (property === "group") reads++;
          return Reflect.get(target, property, receiver);
        },
      }),
  );
  const engine = new DeliveryEngine({
    async list() {
      return proxies;
    },
    async get(_store: string, id: string) {
      return proxies.find((row) => row.id === id);
    },
  } as unknown as LocalStore);
  await engine.tick();
  await w.flush();
  for (const row of proxies) engine.summary(row);
  assert.ok(reads <= 8 * count, `${reads} group reads for ${count} records`);
});

for (const action of ["tryNow", "resume"] as const)
  test(`command order: ${action} obtains the saved receipt before Discard`, async (t) => {
    const w = rig(t);
    const row = rowFor(variants[1], ["self"], "g", 0, { self: SENT });
    row.stopped = true;
    world(w, [row], { self: { holds: "full" } });
    const trying = w.engine[action](row.id);
    const stopping = action === "resume" ? w.engine.stop(row.id) : undefined;
    const discarded = w.engine.discard(row.id).then(
      () => true,
      () => false,
    );
    await Promise.all([trying, stopping]);
    assert.equal(await discarded, false);
    assert.equal(w.records.get(row.id)?.peers.self.state, "accepted");
    finish(w, action, 0);
  });

test("a replacement failure during the parent turn holds the child at the same recipient", async (t) => {
  const w = rig(t);
  const parent = rowFor(profile(5), ["a"]);
  const child = rowFor(profile(6, [parent.id]), ["a"], "g", 1);
  const busy = () => json(503, {});
  world(w, [parent, child], {
    [pair(parent.id, "a")]: { script: { post: [busy, busy] } },
  });
  let saves = 0;
  w.control.failOutcome = (id, _, next) =>
    id === parent.id && next.state === "unknown" && ++saves !== 2;
  await w.engine.tryNow(parent.id).catch(() => {});
  await w.engine.tryNow(child.id).catch(() => {});
  assert.ok(w.unsaved.has(pair(parent.id, "a")));
  assert.equal(w.posts(child.id), 0, w.trace());
});

test("child retry gives no override to a different parent recipient", async (t) => {
  const w = rig(t);
  const parent = rowFor(profile(4), ["a", "b"], "g", 0, {
    a: { state: "accepted", nextAttempt: null },
    b: { ...SENT, nextAttempt: Date.now() + 600_000 },
  });
  const child = rowFor(profile(5, [parent.id]), ["a"], "g", 1);
  world(w, [parent, child], {});
  await w.engine.tryNow(child.id);
  assert.deepEqual(w.log("b"), [], w.trace());
  assert.equal(w.posts(child.id, "a"), 1);
});

for (const phase of ["receipt", "post", "envelope", "open", "offline"] as const)
  test(`unfinished ${phase} response keeps its deadline`, async (t) => {
    const w = rig(t);
    const row = rowFor(
      variants[1],
      ["self"],
      "g",
      0,
      phase === "post"
        ? {}
        : { self: phase === "open" || phase === "envelope" ? VERIFYING : SENT },
    );
    const answer = () => {
      if (phase === "offline") {
        nav.onLine = false;
        return brokenBody(200, "120");
      }
      if (phase === "envelope")
        return new Response("{", { headers: { "retry-after": "120" } });
      return json(
        phase === "post" ? 201 : 200,
        receiptFor(
          row,
          phase === "open"
            ? { body_hash: null }
            : { body_status: "missing", body_hash: null },
        ),
        "120",
      );
    };
    const kind = phase === "offline" || phase === "open" ? "receipt" : phase;
    world(w, [row], {
      self: {
        holds: phase === "receipt" || phase === "post" ? "header" : "full",
        variant: phase === "envelope",
        script: { [kind]: [answer] },
      },
    });
    await w.engine.tick();
    nav.onLine = true;
    await w.engine.tick();
    await w.run(121_000);
    finish(w, phase, phase === "post" ? 2 : phase === "receipt" ? 1 : 0);
  });

for (const field of ["admission", "interpretation", "body_status"] as const)
  for (const kind of ["receipt", "post"] as const)
    test(`a ${kind} with an array for ${field} supplies no acceptance`, async (t) => {
      const w = rig(t);
      const row = rowFor(
        variants[1],
        ["self"],
        "g",
        0,
        kind === "receipt" ? { self: VERIFYING } : {},
      );
      const receipt = receiptFor(row);
      world(w, [row], {
        self: {
          script: {
            [kind]: [
              () => json(200, { ...receipt, [field]: [receipt[field]] }),
            ],
          },
        },
      });
      await w.engine.tick();
      const saved = w.records.get(row.id)!.peers.self;
      assert.equal(saved.state, "unknown");
      if (kind === "receipt") assert.equal(saved.verifyReceipt, true);
      assert.match(saved.error ?? "", /invalid receipt/);
      assert.ok(saved.nextAttempt! > Date.now());
    });

for (const action of ["stop", "resume", "discard"] as const)
  test(`a throwing subscriber cannot reverse ${action}`, async (t) => {
    const w = rig(t);
    const row = rowFor(variants[1], ["self"]);
    row.stopped = action !== "stop";
    world(w, [row], {});
    w.engine.subscribe(() => {
      throw Error("draw failed");
    });
    await w.engine[action](row.id);
    if (action === "discard") assert.equal(w.records.has(row.id), false);
    else if (action === "resume") finish(w, action, 1);
    else assert.equal(w.records.get(row.id)?.stopped, true);
  });

test("a receipt check shows the saved unknown outcome", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["self"], "g", 0, { self: SENT });
  world(w, [row], {
    self: { holds: "full", hold: { receipt: 5000 } },
  });
  const trying = w.engine.tryNow(row.id);
  await w.flush();
  const summary = w.engine.summary(row);
  await w.run(5000);
  await trying;
  assert.equal(summary.unconfirmed, true);
  assert.match(summary.pairs[0].text, /Checking/);
});

test("the terminal oracle rejects accepted rows when the server lacks the full record", (t) => {
  for (const holds of ["none", "header", "full"] as const) {
    const row = rowFor(variants[1], ["self"], "g", 0, {
      self: { state: "accepted" },
    });
    const w = world(rig(t), [row], { self: { holds } });
    w.settled();
    const broken = w.violations.splice(0);
    assert.equal(broken.length, holds === "full" ? 0 : 1, holds);
  }
});

test("a two-digit HTTP year uses the time when the headers arrived", async (t) => {
  const w = rig(t, { now: Date.UTC(2026, 10, 26) });
  const row = rowFor(variants[1], ["self"]);
  world(w, [row], {
    self: {
      script: {
        post: [() => json(503, {}, "Thursday, 01-Jan-60 00:00:00 GMT")],
      },
    },
  });
  await w.engine.tick();
  assert.equal(
    w.records.get(row.id)?.peers.self.nextAttempt,
    Date.UTC(2060, 0, 1),
  );
});

test("a manual override does not excuse automatic requests for another record", async (t) => {
  const w = rig(t);
  const manual = rowFor(profile(7), ["a"], "one");
  const automatic = rowFor(profile(8), ["a"], "two");
  world(w, [manual, automatic], {
    [pair(automatic.id, "a")]: {
      script: { post: [() => json(503, {}, "120")] },
    },
  });
  await w.engine.deliver(automatic.id, false);
  await w.engine.stop(automatic.id);
  await w.explicitly([manual.id], async () => {
    // Feed the observer a forbidden request while the other command is active.
    await fetch("http://a.test/api/v1/events", {
      method: "POST",
      body: automatic.transport,
    });
  });
  const broken = w.violations.splice(0).join();
  assert.match(broken, /before the server's Retry-After/);
  assert.match(broken, /after Stop resolved/);
});

test("a replacement mark cannot supersede an unsaved acceptance", async (t) => {
  const w = rig(t);
  const row = rowFor(profile(9), ["a"]);
  world(w, [row], {});
  w.control.failOutcome = () => true;
  await w.engine.tryNow(row.id).catch(() => {});
  w.otherTab(row.id, "a", { ...SENT, sendAttempt: "replacement" });
  assert.equal(w.unsaved.get(pair(row.id, "a"))?.state, "accepted");
  w.control.failOutcome = () => false;
  await w.run(2000);
  finish(w, "pending acceptance", 1);
});

test("an aborted transaction grants no send mark to an earlier sibling", async (t) => {
  const w = rig(t);
  const row = rowFor(profile(10), ["a", "b"]);
  world(w, [row], {});
  w.control.failMark = (_, peer) => peer === "b";
  await assert.rejects(
    w.store.mergeOutbox(row.id, (current) => ({
      ...current,
      peers: Object.fromEntries(
        Object.entries(current.peers).map(([id, peer]) => [
          id,
          { ...peer, sendAttempt: "aborted" },
        ]),
      ),
    })),
  );
  assert.equal(w.records.get(row.id)?.peers.a.sendAttempt, undefined);
  // Put the aborted token on the wire without granting it in the model.
  w.records.set(row.id, {
    ...row,
    peers: { ...row.peers, a: { ...row.peers.a, sendAttempt: "aborted" } },
  });
  await fetch("http://a.test/api/v1/events", {
    method: "POST",
    body: row.transport,
  });
  const broken = w.violations.splice(0).join();
  assert.match(broken, /without its own committed mark/);
});

for (const open of [false, true])
  test(`interrupted envelope after headers while offline, prior verification ${open}`, async (t) => {
    const w = rig(t);
    const row = rowFor(variants[1], ["a"], "g", 0, {
      a: open ? VERIFYING : SENT,
    });
    world(w, [row], {
      a: {
        holds: "full",
        variant: true,
        script: {
          envelope: [
            () => {
              nav.onLine = false;
              return brokenBody(200, "120");
            },
          ],
        },
      },
    });
    await w.engine.tick();
    assert.equal(w.records.get(row.id)?.peers.a.verifyReceipt, true);
    nav.onLine = true;
    await w.engine.tick();
    await w.run(121000);
    finish(w, "offline envelope", 0);
  });

test("a receipt deadline also holds the following automatic envelope read", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["a"], "g", 0, { a: VERIFYING });
  world(w, [row], {
    a: {
      holds: "full",
      variant: true,
      script: {
        receipt: [
          () =>
            json(200, receiptFor(row, { envelope_hash: variantHash }), "120"),
        ],
      },
    },
  });
  await w.engine.tick();
  await w.run(121000);
  finish(w, "delayed envelope", 0);
});

for (const field of ["view", "body_hash", "envelope_hash"] as const)
  test(`a malformed ${field} cannot prove a refusal`, async (t) => {
    const w = rig(t);
    const row = rowFor(variants[1], ["a"], "g", 0, { a: VERIFYING });
    const receipt = {
      ...receiptFor(row, { admission: "refused" }),
      [field]: "malformed",
    };
    world(w, [row], {
      a: { script: { receipt: [() => json(200, receipt)] } },
    });
    await w.engine.tick();
    const saved = w.records.get(row.id)!.peers.a;
    assert.equal(saved.state, "unknown");
    assert.equal(saved.verifyReceipt, true);
    assert.ok(saved.nextAttempt! > Date.now());
  });

test("a child retry does not restart a stopped predecessor", async (t) => {
  const w = rig(t);
  const parent = rowFor(profile(11), ["a"]);
  parent.stopped = true;
  const child = rowFor(profile(12, [parent.id]), ["a"], "g", 1);
  world(w, [parent, child], {});
  await w.engine.tryNow(child.id);
  assert.equal(w.posts(parent.id), 0);
  assert.equal(w.posts(child.id), 1);
  assert.equal(w.records.get(parent.id)?.stopped, true);
});

test("the rig names each forbidden request", async (t) => {
  const w = rig(t);
  const [parent, child, other] = w.add(
    rowFor(profile(13)),
    rowFor(profile(14), ["self"], "g", 1),
    rowFor(profile(15), ["self"], "other"),
  );
  const api = `${originOf("self")}/api/v1`;
  const lookup = (row: OutboxItem) =>
    fetch(`${api}/receipts/${encodeURIComponent(row.id)}`);
  const breaks = async (rule: RegExp, run: () => Promise<unknown>) => {
    assert.deepEqual(w.violations, []);
    await run();
    await w.flush();
    assert.match(w.violations.splice(0).join(), rule);
  };
  nav.onLine = false;
  await breaks(/while the browser is offline/, () => lookup(other));
  nav.onLine = true;
  await breaks(/in a second attempt of one action/, () =>
    w.explicitly([other.id], async () => {
      await lookup(other);
      await lookup(other);
    }),
  );
  w.server(other.id, "self").holds = "full";
  await lookup(other);
  await w.flush();
  await breaks(/after an acceptance arrived/, () => lookup(other));
  w.server(parent.id, "self").refuse = true;
  w.control.failOutcome = (id) => id === parent.id;
  await w.engine.deliver(parent.id, false).catch(() => {});
  await breaks(/while its outcome is not saved/, () => lookup(parent));
  await breaks(/before an earlier record's outcome is saved/, () =>
    fetch(`${api}/events`, { method: "POST", body: child.transport }),
  );
});

test("the observer rejects an automatic request before the longest seen header", async (t) => {
  const w = rig(t);
  const row = rowFor(variants[1], ["self"], "g", 0, { self: SENT });
  world(w, [row], {
    self: {
      script: {
        receipt: [
          () => json(503, {}, new Date(130_000).toUTCString()),
          () => json(503, {}, "1"),
          () => json(503, {}),
        ],
      },
    },
  });
  const url = `${originOf("self")}/api/v1/receipts/${encodeURIComponent(row.id)}`;
  await w.explicitly([row.id], () => fetch(url));
  await w.explicitly([row.id], () => fetch(url));
  t.mock.timers.setTime(12_000);
  await fetch(url);
  const broken = w.violations.splice(0);
  assert.equal(broken.length, 1);
  assert.match(broken[0], /before the server's Retry-After deadline/);
});

for (const bad of [
  "Sat, 31 Feb 2035 00:00:00 GMT",
  "Saturday, 31-Feb-35 00:00:00 GMT",
  "Sat Feb 31 00:00:00 2035",
  "Thu, 01 Mar 2035 24:00:00 GMT",
])
  test(`an impossible Retry-After date uses ordinary backoff: ${bad}`, async (t) => {
    const w = rig(t, { now: Date.UTC(2026, 10, 26) });
    const row = rowFor(variants[1], ["self"]);
    world(w, [row], {
      self: { script: { post: [() => json(503, {}, bad)] } },
    });
    await w.engine.tick();
    assert.equal(
      w.records.get(row.id)?.peers.self.nextAttempt,
      Date.now() + 15_000,
    );
  });
