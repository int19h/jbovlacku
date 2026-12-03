// An extended model of delivery recovery. A scripted server keeps its own
// truth for every record and recipient, and a scripted store fails chosen
// writes and reads. The oracle never reads the engine's page view. It
// decides from its own record of failed outcome writes, committed send
// marks, Stop calls, Retry-After deadlines that it sent, and the server
// truth:
//
// - No request goes to a recipient whose outcome write failed until that
//   write commits or the oracle itself installs a superseding row.
// - Every POST carries a send mark that committed and was not used before.
// - After a Stop resolves, no POST starts until a later Try now or Resume.
// - No automatic request goes out before a Retry-After deadline that the
//   server sent with a usable header.
// - A failed outcome write commits within 16 s once storage works, also
//   while another request is held open.
// - When faults end, every recipient reaches the server's truth.
// - Each scenario names the POSTs it permits.
import { before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { base64url } from "jose";
import type {
  KeyBackup,
  LocalStore,
  OutboxItem,
  PeerDelivery,
} from "../../src/data/store.ts";
import type { Receipt, Transport } from "../../src/model/types.ts";
import type { Session } from "../../src/app/session.ts";

const nav = { onLine: true };
Object.defineProperties(globalThis, {
  location: { value: { origin: "http://peer.test", host: "peer.test" } },
  navigator: { value: nav },
});

const core = await import("../../../../packages/core/src/index.ts");
const { DeliveryEngine, storedEnvelopeHash } =
  await import("../../src/data/delivery.ts");
const { outboxItem } = await import("../../src/data/lifecycle.ts");
const { defaultPreferences } = await import("../../src/data/store.ts");
const { Signer } = await import("../../src/app/actions.ts");

let variantBytes: string;
let variantHash: string;
before(async () => {
  await core.initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
  variantBytes = canonical(variants[0].envelope);
  variantHash = core.contentHash(core.utf8(variantBytes));
});

const flush = async () => {
  for (let i = 0; i < 25; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};
const quota = () =>
  new DOMException("Test storage quota.", "QuotaExceededError");
const variants = JSON.parse(
  await readFile(
    new URL(
      "../../../../packages/service/test/fixtures/signature-variants.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Transport[];
const canonical = (envelope: unknown) =>
  core.canonicalize(core.utf8(JSON.stringify(envelope)));
const profile = (seed: number, previous: string[] = []) =>
  core.createEvent(
    new Uint8Array(32).fill(seed),
    previous,
    "1".repeat(32),
    { kind: "identity.profile" },
    { name: `Record ${seed}`, bio: [], links: [] },
  );

type Kind = "post" | "receipt" | "envelope";
type Holds = "none" | "header" | "full";
type Answer = (now: number) => Response | Promise<Response>;
type Truth = {
  holds: Holds;
  refuse: boolean;
  /** The server keeps the other signature variant of the stored record. */
  variant: boolean;
  /** Answers that replace the next default answers, by request kind. */
  script: Partial<Record<Kind, Answer[]>>;
  /** Fake milliseconds that each request of this kind stays open. */
  hold: Partial<Record<Kind, number>>;
};
const json = (status: number, value: unknown, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

function receiptFor(item: OutboxItem, over: Partial<Receipt> = {}): Receipt {
  const body = (JSON.parse(item.transport) as Transport).envelope.header
    .content;
  return {
    id: item.id,
    admission: "accepted",
    interpretation: "effective",
    body_status: body ? "present" : "none",
    body_hash: body?.hash ?? null,
    envelope_hash: storedEnvelopeHash(item.transport),
    cursor: "x.1",
    snapshot: null,
    view: "jve1:" + "a".repeat(64),
    reasons: [],
    ...over,
  } as Receipt;
}

type Violation = string;
const key = (id: string, peer: string) => `${id}|${peer}`;

// The observer reads the header independently of the delivery API.
function observedDeadline(header: string | null, now: number): number | null {
  if (!header) return null;
  if (/^\d+$/.test(header)) {
    const wait = now + Number(header) * 1000;
    return Number.isSafeInteger(wait) ? wait : null;
  }
  const standard =
    /^[A-Z][a-z]{2}, (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(
      header,
    );
  const old =
    /^[A-Z][a-z]+, (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(
      header,
    );
  const asctime =
    /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(
      header,
    );
  const parts =
    standard ??
    old ??
    (asctime && [header, asctime[2], asctime[1], asctime[4], asctime[3]]);
  if (!parts) return null;
  const [, day, month, year, time] = parts;
  const monthIndex = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ].indexOf(month);
  if (monthIndex < 0) return null;
  const [hour, minute, second] = time.split(":").map(Number);
  if (hour > 23 || minute > 59 || second > 59) return null;
  const at = new Date(0);
  at.setUTCHours(hour, minute, second);
  let full = Number(year);
  if (old) {
    const limit = new Date(now);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    full += Math.floor(limit.getUTCFullYear() / 100) * 100;
    at.setUTCFullYear(full, monthIndex, Number(day));
    if (at > limit) full -= 100;
  }
  at.setUTCFullYear(full, monthIndex, Number(day));
  return at.getUTCMonth() === monthIndex && at.getUTCDate() === Number(day)
    ? at.getTime()
    : null;
}

/**
 * Records, a scripted server with its own truth, and a scripted store.
 * The oracle state lives here and never reads the engine.
 */
function world(
  t: TestContext,
  rows: OutboxItem[],
  truths: Record<string, Partial<Truth>>,
) {
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: new EventTarget() },
    document: { configurable: true, value: new EventTarget() },
  });
  nav.onLine = true;
  t.after(() => {
    nav.onLine = true;
  });
  const start = Date.now();
  const records = new Map(rows.map((row) => [row.id, row]));
  const original = new Map(rows.map((row) => [row.id, row.transport]));
  const truth = new Map<string, Truth>();
  for (const row of rows)
    for (const peer of Object.keys(row.peers))
      truth.set(key(row.id, peer), {
        holds: "none",
        refuse: false,
        variant: false,
        script: {},
        hold: {},
        ...(truths[key(row.id, peer)] ?? truths[peer] ?? {}),
      });
  const violations: Violation[] = [];
  const log: string[] = [];
  const pending = new Map<string, PeerDelivery>();
  const committedMarks = new Set<string>();
  const usedMarks = new Set<string>();
  const deadlines = new Map<string, number>();
  const stoppedAt = new Map<string, number>();
  const overrides = new AsyncLocalStorage<Set<string>>();
  const fault = {
    outcome: (_id: string, _peer: string, _next: PeerDelivery) => false,
    mark: (_id: string, _peer: string) => false,
    read: (_id: string) => false,
    /** Fails every write that would change the row. */
    changes: () => false,
  };
  const at = () => Date.now() - start;
  const answerFor = (
    id: string,
    peer: string,
    kind: Kind,
  ): Response | Promise<Response> => {
    const row = { ...records.get(id)!, transport: original.get(id)! };
    const server = truth.get(key(id, peer))!;
    const scripted = server.script[kind]?.shift();
    if (scripted) return scripted(at());
    const envelopeHash = server.variant
      ? variantHash
      : storedEnvelopeHash(row.transport);
    if (kind === "envelope") return new Response(variantBytes);
    if (kind === "receipt") {
      if (server.refuse && server.holds === "none")
        return Response.json(
          receiptFor(row, { admission: "refused", reasons: ["test"] }),
        );
      if (server.holds === "none") return json(404, { message: "Not found" });
      return Response.json(
        receiptFor(row, {
          envelope_hash: envelopeHash,
          ...(server.holds === "header"
            ? { body_status: "missing", body_hash: null }
            : {}),
        }),
      );
    }
    if (server.refuse)
      return json(422, { code: "refused", message: "Refused" });
    server.holds = "full";
    return Response.json(receiptFor(row, { envelope_hash: envelopeHash }), {
      status: 201,
    });
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options?: RequestInit) => {
      const parsed = new URL(url);
      const peer = parsed.hostname.replace(/\.test$/, "");
      const kind: Kind =
        options?.method === "POST"
          ? "post"
          : url.includes("/receipts/")
            ? "receipt"
            : "envelope";
      const id =
        kind === "post"
          ? (JSON.parse(options!.body as string) as Transport).envelope.id
          : decodeURIComponent(parsed.pathname.split("/").at(-1)!);
      const k = key(id, peer);
      const label = `${at()}:${peer}:${kind}:${id.slice(5, 9)}`;
      log.push(label);
      if (pending.has(k))
        violations.push(`${label} while its outcome write is pending`);
      const manual = overrides.getStore()?.has(k);
      if (!manual && (deadlines.get(k) ?? 0) > Date.now())
        violations.push(`${label} before the server's Retry-After deadline`);
      if (kind === "post") {
        const row = records.get(id)!;
        assert.equal(options!.body, original.get(id));
        const mark = row.peers[peer].sendAttempt;
        if (!mark || !committedMarks.has(k + mark) || usedMarks.has(k + mark))
          violations.push(`${label} without its own committed mark`);
        if (mark) usedMarks.add(k + mark);
        const stopped = stoppedAt.get(id);
        if (stopped !== undefined && !manual)
          violations.push(`${label} after Stop resolved`);
      }
      const delay = truth.get(k)!.hold[kind] ?? 0;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const response = await answerFor(id, peer, kind);
      const header = response.headers.get("retry-after");
      const observed = observedDeadline(header, Date.now());
      if (observed !== null)
        deadlines.set(k, Math.max(deadlines.get(k) ?? 0, observed));
      return response;
    },
  );
  const store = {
    async get(_store: string, id: string) {
      if (fault.read(id)) throw quota();
      return records.get(id);
    },
    async list() {
      return [...records.values()];
    },
    async mergeOutbox(
      id: string,
      mutate: (s: OutboxItem, group: OutboxItem[]) => OutboxItem,
      predecessors: readonly string[] = [],
    ) {
      const current = records.get(id);
      if (!current) return undefined;
      const parents = predecessors.flatMap((id) => {
        const row = records.get(id);
        return row ? [row] : [];
      });
      const next = mutate(current, parents);
      if (next === current) return current;
      // Classify the write by the recipient that it changes.
      const commit: (() => void)[] = [];
      for (const [peer, after] of Object.entries(next.peers)) {
        const before = current.peers[peer];
        if (JSON.stringify(before) === JSON.stringify(after)) continue;
        const k = key(id, peer);
        const isMark =
          after.sendAttempt !== undefined &&
          after.sendAttempt !== before?.sendAttempt;
        const failed =
          fault.changes() ||
          (isMark ? fault.mark(id, peer) : fault.outcome(id, peer, after));
        if (failed) {
          if (!isMark && after.attempt) pending.set(k, after);
          throw quota();
        }
        commit.push(() => {
          if (isMark) committedMarks.add(k + after.sendAttempt);
          else if (pending.get(k)?.attempt === after.attempt) pending.delete(k);
        });
      }
      if (fault.changes()) throw quota();
      records.set(id, next);
      if (current.stopped && !next.stopped) stoppedAt.delete(id);
      for (const apply of commit) apply();
      return next;
    },
    async discardOutbox(id: string) {
      const row = records.get(id)!;
      if (
        !row.stopped ||
        Object.values(row.peers).every((peer) => peer.state === "accepted")
      )
        throw new Error("The saved record cannot be discarded.");
      records.delete(id);
    },
  };
  const engine = new DeliveryEngine(store as unknown as LocalStore);
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
      await flush();
      t.mock.timers.tick(Math.min(1000, ms - elapsed));
      await flush();
    }
  };
  return {
    engine,
    store,
    original,
    records,
    truth,
    violations,
    log,
    pending,
    fault,
    advance,
    at,
    /** Another tab installs a newer row. It supersedes a pending write. */
    install(id: string, peer: string, next: Partial<PeerDelivery>) {
      const row = records.get(id)!;
      records.set(id, {
        ...row,
        peers: { ...row.peers, [peer]: { ...row.peers[peer], ...next } },
      });
      if (next.sendAttempt)
        committedMarks.add(key(id, peer) + next.sendAttempt);
      const failed = pending.get(key(id, peer));
      if (
        next.state === "accepted" ||
        (failed?.state !== "accepted" &&
          ((next.sendAttempt !== undefined &&
            next.sendAttempt !== row.peers[peer].sendAttempt) ||
            (next.attempt !== undefined &&
              next.attempt !== row.peers[peer].attempt)))
      )
        pending.delete(key(id, peer));
    },
    async explicitly<T>(row: OutboxItem, run: () => Promise<T>) {
      const allowed = new Set(
        Object.keys(row.peers).map((peer) => key(row.id, peer)),
      );
      try {
        return await overrides.run(allowed, run);
      } finally {
        allowed.clear();
      }
    },
    async stop(id: string) {
      await engine.stop(id);
      stoppedAt.set(id, at());
    },
    /** Liveness: every recipient matches the server's truth. */
    settled() {
      for (const [k, server] of truth) {
        const [id, peer] = k.split("|");
        const state = records.get(id)?.peers[peer]?.state;
        const expected =
          server.holds === "full"
            ? "accepted"
            : server.holds === "header"
              ? "missing-body"
              : server.refuse
                ? "refused"
                : "unknown";
        if (state !== expected)
          violations.push(
            `${k} ends ${state}, the server truth is ${expected}`,
          );
      }
      for (const k of pending.keys())
        violations.push(`${k} keeps a pending outcome write`);
    },
    posts(id?: string, peer?: string) {
      return log.filter(
        (entry) =>
          entry.includes(":post:") &&
          (!peer || entry.includes(`:${peer}:`)) &&
          (!id || entry.endsWith(id.slice(5, 9))),
      ).length;
    },
  };
}

function rowFor(
  transport: Transport,
  peers: string[],
  group = "g",
  order = 0,
  saved: Record<string, Partial<PeerDelivery>> = {},
) {
  const row = outboxItem(
    transport,
    group,
    order,
    Object.fromEntries(
      peers.map((id) => [
        id,
        { origin: `http://${id}.test`, base: "/api/v1", label: id },
      ]),
    ),
  );
  for (const [peer, values] of Object.entries(saved))
    Object.assign(row.peers[peer], values);
  return row;
}
const SENT = {
  state: "unknown",
  attempts: 1,
  nextAttempt: 0,
  failure: "server",
  sendAttempt: "older",
  sendStarted: 1,
  attempt: "older",
} as const;
const REFUSED = {
  state: "refused",
  attempts: 1,
  nextAttempt: null,
  failure: "refused",
  sendAttempt: undefined,
  sendStarted: undefined,
  attempt: "older",
} as const;
const VERIFYING = {
  ...SENT,
  verifyReceipt: true,
} as const;

function finish(w: ReturnType<typeof world>, label: string, permitted: number) {
  w.settled();
  const posts = w.posts();
  if (posts > permitted)
    w.violations.push(`${posts} POSTs, the scenario permits ${permitted}`);
  assert.deepEqual(
    w.violations,
    [],
    `${label}\ncounterexample trace: ${w.log.join(" ")}`,
  );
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
        t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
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
        const w = world(t, [row], {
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
          w.truth.get(key(row.id, "self"))!.script.receipt = [
            first,
            ...Array(30).fill(() => json(404, { message: "Not found" })),
          ];
        }
        let marks = 1;
        w.fault.mark = () => marks-- > 0;
        if (driver === "Try now")
          await w.explicitly(row, () =>
            w.engine.tryNow(row.id).catch(() => {}),
          );
        else w.engine.start();
        // No user action follows. A timed recovery must repair the record.
        await w.advance(600_000);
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
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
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
      const w = world(t, [row], {
        self: {
          holds: "full",
          variant: true,
          script: Object.fromEntries(
            Object.entries(script).map(([kind, answers]) => [
              kind,
              answers.map((answer) => (now: number) => {
                injected++;
                return answer(now);
              }),
            ]),
          ),
        },
      });
      let writes = failSave ? 1 : 0;
      w.fault.outcome = () => writes-- > 0;
      w.engine.start();
      await w.advance(300_000);
      assert.equal(injected, 1);
      if (failSave) assert.ok(writes < 1);
      finish(w, `B ${name}`, 0);
    });

// ---------------------------------------------------------------------------
// Family C: command order and Stop.

test("model C: Stop during a held automatic lookup, then the lookup answers 404", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(variants[1], ["self"], "g", 0, {
    self: { ...SENT, nextAttempt: Date.now() },
  });
  const w = world(t, [row], { self: { hold: { receipt: 5_000 } } });
  w.engine.start();
  await w.advance(1_000);
  await w.stop(row.id);
  await w.advance(30_000);
  assert.equal(w.records.get(row.id)!.stopped, true);
  assert.deepEqual(w.violations, [], w.log.join(" "));
});
for (const order of [
  ["resume", "stop"],
  ["stop", "resume"],
  ["try", "stop"],
  ["stop", "try"],
] as const)
  test(`model C: ${order.join(" then ")} called back to back run in order`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const row = rowFor(variants[1], ["self"], "g", 0, {
      self: { ...SENT, nextAttempt: Date.now() + 3_600_000 },
    });
    row.stopped = true;
    const w = world(t, [row], { self: { hold: { receipt: 2_000 } } });
    const calls = order.map((command) =>
      command === "stop"
        ? w.stop(row.id)
        : w.explicitly(row, () =>
            (command === "resume"
              ? w.engine.resume(row.id)
              : w.engine.tryNow(row.id)
            ).catch(() => {}),
          ),
    );
    await w.advance(10_000);
    await Promise.all(calls);
    assert.deepEqual(w.violations, [], w.log.join(" "));
    const last = order.at(-1);
    assert.equal(
      w.records.get(row.id)!.stopped,
      last === "stop" || (last === "try" && order[0] === "stop"),
      `${order.join(" then ")}: ${w.log.join(" ")}`,
    );
  });

// ---------------------------------------------------------------------------
// Family D: groups. A failed parent must not keep an eligible child from
// its recipient.

test("model D: explicit group publish while the browser reports offline, parent write fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const seed = base64url.decode(jwk.d!);
  const identity = core.identityFromSeed(seed);
  const genesis = profile(5);
  const heads = new Map<string, string[]>([[identity, [genesis.envelope.id]]]);
  const w = world(t, [], {});
  const outbox = w.records;
  const store = {
    async get(table: string, id: string) {
      if (table === "outbox") return outbox.get(id);
      if (table === "heads") return heads.get(id);
      return undefined;
    },
    async list(table: string) {
      if (table === "outbox") return [...outbox.values()];
      if (table === "ownhistory") return [genesis.envelope];
      return [];
    },
    async queueGroup(signed: OutboxItem[]) {
      for (const row of signed) {
        outbox.set(row.id, row);
        w.original.set(row.id, row.transport);
        w.truth.set(key(row.id, "self"), {
          holds: "none",
          refuse: false,
          variant: false,
          script: {},
          hold: {},
        });
      }
      heads.set(identity, [signed.at(-1)!.id]);
    },
    mergeOutbox: w.store.mergeOutbox,
    async discardOutbox() {},
  };
  w.fault.outcome = (id, _, next) =>
    id === [...outbox.keys()][0] && next.state === "accepted";
  const session = {
    store,
    storageAvailable: true,
    backup: {
      format: "jbovlacku-key-backup",
      version: 1,
      identity,
      jwe: "",
    } as KeyBackup,
    identity,
    workingKey: pair.privateKey,
    preferences: {
      ...defaultPreferences,
      peers: [{ id: "self", base: "http://self.test/api/v1", label: "self" }],
    },
    subscribe() {
      return () => {};
    },
    async signingDisabled() {
      return null;
    },
    touch() {},
  } as unknown as Session;
  const delivery = new DeliveryEngine(store as unknown as LocalStore);
  const signer = new Signer(session, delivery, () => true);
  nav.onLine = false;
  await signer
    .publish([
      {
        action: {
          kind: "judgment.set",
          target: "jve1:" + "b".repeat(64),
          value: "bless",
        },
        body: null,
      },
      {
        action: {
          kind: "judgment.set",
          target: "jve1:" + "c".repeat(64),
          value: "bless",
        },
        body: null,
      },
    ])
    .catch(() => {});
  const ids = [...outbox.keys()];
  assert.equal(ids.length, 2);
  // The child was already authorized by the explicit call. It gets its turn.
  assert.equal(w.posts(ids[1]), 1, `child posts: ${w.log.join(" ")}`);
  assert.deepEqual(w.violations, [], w.log.join(" "));
});
test("model D: a parent whose record reads fail does not hold a child at a recipient it finished", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const parent = rowFor(profile(21), ["a", "b"], "chain", 0, {
    a: { state: "accepted", attempts: 1, nextAttempt: null },
    b: { ...REFUSED },
  });
  const child = rowFor(profile(22, [parent.id]), ["a"], "chain", 1);
  const w = world(t, [parent, child], {
    [key(parent.id, "a")]: { holds: "full" },
    [key(parent.id, "b")]: { refuse: true },
  });
  w.fault.read = (id) => id === parent.id;
  w.engine.start();
  await w.advance(30_000);
  assert.equal(
    w.records.get(child.id)!.peers.a.state,
    "accepted",
    `child at a: ${w.log.join(" ")}`,
  );
});

// ---------------------------------------------------------------------------
// Family E: a local save while another recipient's request is held, and a
// pending write superseded by another tab's newer send mark.

test("model E: a local save commits while another recipient's POST is held", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(variants[1], ["a", "b"]);
  const w = world(t, [row], { b: { hold: { post: 5_000 } } });
  let fails = 1;
  w.fault.outcome = (_id, peer, next) =>
    peer === "a" && next.state === "accepted" && fails-- > 0;
  w.engine.start();
  await w.advance(2_000);
  assert.equal(
    w.records.get(row.id)!.peers.a.state,
    "accepted",
    `a after 2 s: ${w.log.join(" ")}`,
  );
  await w.advance(10_000);
  finish(w, "E held sibling", 2);
});
test("model E: a pending refusal superseded by a newer send mark lets its recipient continue", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(variants[1], ["self"]);
  const w = world(t, [row], { self: { refuse: true } });
  w.fault.outcome = (_id, _peer, next) => next.state === "refused";
  w.engine.start();
  await w.advance(1_000);
  assert.equal(w.pending.size, 1);
  // Another tab sends again with a newer mark, and the server now accepts.
  w.truth.get(key(row.id, "self"))!.refuse = false;
  w.truth.get(key(row.id, "self"))!.holds = "full";
  w.install(row.id, "self", {
    state: "unknown",
    attempts: 2,
    sendAttempt: "tab2",
    sendStarted: Date.now(),
    attempt: "tab2",
    nextAttempt: Date.now(),
  });
  // Rows that change still fail to save until 40 s. A transaction that
  // changes nothing still commits.
  w.fault.changes = () => w.at() < 40_000;
  const installed = w.at();
  await w.advance(29_000);
  // The newer row's own receipt schedule runs. The old refusal holds nothing.
  assert.ok(
    w.log.some(
      (entry) =>
        entry.includes(":receipt:") && Number(entry.split(":")[0]) > installed,
    ),
    `no lookup after the newer mark: ${w.log.join(" ")}`,
  );
  await w.advance(120_000);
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
    answer: () => json(404, { message: "Not found" }, { "retry-after": "60" }),
  },
  "a 503 POST": {
    kind: "post",
    answer: () => json(503, { message: "Busy" }, { "retry-after": "60" }),
  },
};
for (const [name, { kind, answer }] of Object.entries(retryAnswers))
  test(`model F: Retry-After on ${name} holds automatic requests`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const row = rowFor(
      variants[1],
      ["self"],
      "g",
      0,
      kind === "receipt" ? { self: { ...SENT, nextAttempt: Date.now() } } : {},
    );
    const w = world(t, [row], { self: { script: { [kind]: [answer] } } });
    w.engine.start();
    await w.advance(300_000);
    finish(w, `F ${name}`, kind === "receipt" ? 1 : 2);
  });
test("model F: a malformed Retry-After date uses ordinary backoff", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(variants[1], ["self"]);
  const w = world(t, [row], {
    self: {
      script: {
        post: [
          () => json(503, { message: "Busy" }, { "retry-after": "2050-01-01" }),
        ],
      },
    },
  });
  w.engine.start();
  await w.advance(60_000);
  finish(w, "F malformed date", 2);
});

// ---------------------------------------------------------------------------
// Regressions outside the model: page facts and scan cost.

test("page facts: a held first lookup is not a send, and an unknown outcome is unconfirmed", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(variants[1], ["self"]);
  const w = world(t, [row], { self: { hold: { receipt: 5_000 } } });
  nav.onLine = false;
  const trying = w.explicitly(row, () =>
    w.engine.tryNow(row.id).catch(() => {}),
  );
  await w.advance(1_000);
  const held = w.engine.peerView(w.records.get(row.id)!, "self");
  assert.equal(held.status, "queued");
  assert.equal(held.phase, "lookup");
  assert.equal(w.engine.view(w.records.get(row.id)!).sending, false);
  assert.doesNotMatch(held.text, /send started/);
  assert.match(
    held.text,
    /Checking whether the server already has this record/,
  );
  await w.advance(5_000);
  await trying;
  nav.onLine = true;
  const unknown = rowFor(variants[1], ["self"], "g", 0, {
    self: { ...SENT, nextAttempt: Date.now() + 60_000 },
  });
  const view = w.engine.view(unknown);
  assert.equal(view.unconfirmed, true);
  assert.equal(view.peers.self.next?.kind, "receipt");
});
test("page facts: a record without recipients is not delivered", () => {
  const empty = { ...rowFor(variants[1], ["self"]), peers: {} };
  const engine = new DeliveryEngine({} as unknown as LocalStore);
  assert.equal(engine.view(empty).delivered, false);
  assert.equal(engine.view(empty).notDelivered, true);
});
test("an idle outbox reads group keys in linear time", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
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
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: new EventTarget() },
    document: { configurable: true, value: new EventTarget() },
  });
  const engine = new DeliveryEngine({
    async list() {
      return proxies;
    },
    async get(_store: string, id: string) {
      return proxies.find((row) => row.id === id);
    },
  } as unknown as LocalStore);
  await engine.tick();
  await flush();
  for (const row of proxies) engine.view(row);
  assert.ok(reads <= 8 * count, `${reads} group reads for ${count} records`);
});

for (const action of ["tryNow", "resume"] as const)
  test(`command order: ${action} obtains the saved receipt before Discard`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const row = rowFor(variants[1], ["self"], "g", 0, { self: SENT });
    row.stopped = true;
    const w = world(t, [row], { self: { holds: "full" } });
    const trying = w.engine[action](row.id);
    const stopping = action === "resume" ? w.stop(row.id) : undefined;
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
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const parent = rowFor(profile(5), ["a"]);
  const child = rowFor(profile(6, [parent.id]), ["a"], "g", 1);
  const busy = () => json(503, {});
  const w = world(t, [parent, child], {
    [key(parent.id, "a")]: { script: { post: [busy, busy] } },
  });
  let saves = 0;
  w.fault.outcome = (id, _, next) =>
    id === parent.id && next.state === "unknown" && ++saves !== 2;
  await w.engine.tryNow(parent.id).catch(() => {});
  await w.engine.tryNow(child.id).catch(() => {});
  assert.ok(w.pending.has(key(parent.id, "a")));
  assert.equal(w.posts(child.id), 0, w.log.join(" "));
});

test("child retry gives no override to a different parent recipient", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const parent = rowFor(profile(4), ["a", "b"], "g", 0, {
    a: { state: "accepted", nextAttempt: null },
    b: { ...SENT, nextAttempt: Date.now() + 600_000 },
  });
  const child = rowFor(profile(5, [parent.id]), ["a"], "g", 1);
  const w = world(t, [parent, child], {});
  await w.engine.tryNow(child.id);
  assert.equal(
    w.log.filter((line) => line.includes(":b:")).length,
    0,
    w.log.join(" "),
  );
  assert.equal(w.posts(child.id, "a"), 1);
});

for (const phase of ["receipt", "post", "envelope", "open", "offline"] as const)
  test(`unfinished ${phase} response keeps its deadline`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const row = rowFor(
      variants[1],
      ["self"],
      "g",
      0,
      phase === "post"
        ? {}
        : { self: phase === "open" || phase === "envelope" ? VERIFYING : SENT },
    );
    const headers = { "Retry-After": "120" };
    const answer = () => {
      if (phase === "offline") {
        nav.onLine = false;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError("interrupted"));
            },
          }),
          { headers },
        );
      }
      if (phase === "envelope") return new Response("{", { headers });
      return json(
        phase === "post" ? 201 : 200,
        receiptFor(
          row,
          phase === "open"
            ? { body_hash: null }
            : { body_status: "missing", body_hash: null },
        ),
        headers,
      );
    };
    const kind = phase === "offline" || phase === "open" ? "receipt" : phase;
    const w = world(t, [row], {
      self: {
        holds: phase === "receipt" || phase === "post" ? "header" : "full",
        variant: phase === "envelope",
        script: { [kind]: [answer] },
      },
    });
    await w.engine.tick();
    nav.onLine = true;
    await w.engine.tick();
    await w.advance(121_000);
    finish(w, phase, phase === "post" ? 2 : phase === "receipt" ? 1 : 0);
  });

for (const field of ["admission", "interpretation", "body_status"] as const)
  for (const kind of ["receipt", "post"] as const)
    test(`a ${kind} with an array for ${field} supplies no acceptance`, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
      const row = rowFor(
        variants[1],
        ["self"],
        "g",
        0,
        kind === "receipt" ? { self: VERIFYING } : {},
      );
      const receipt = receiptFor(row);
      const w = world(t, [row], {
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
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const row = rowFor(variants[1], ["self"]);
    row.stopped = action !== "stop";
    const w = world(t, [row], {});
    w.engine.subscribe(() => {
      throw Error("draw failed");
    });
    await w.engine[action](row.id);
    if (action === "discard") assert.equal(w.records.has(row.id), false);
    else if (action === "resume") finish(w, action, 1);
    else assert.equal(w.records.get(row.id)?.stopped, true);
  });

test("a receipt check shows the saved unknown outcome", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(variants[1], ["self"], "g", 0, { self: SENT });
  const w = world(t, [row], {
    self: { holds: "full", hold: { receipt: 5000 } },
  });
  const trying = w.engine.tryNow(row.id);
  await flush();
  const view = w.engine.view(row);
  await w.advance(5000);
  await trying;
  assert.equal(view.unconfirmed, true);
  assert.match(view.peers.self.text, /Checking/);
});

test("the terminal oracle rejects accepted rows when the server lacks the full record", (t) => {
  for (const holds of ["none", "header", "full"] as const) {
    const row = rowFor(variants[1], ["self"], "g", 0, {
      self: { state: "accepted" },
    });
    const w = world(t, [row], { self: { holds } });
    w.settled();
    assert.equal(w.violations.length, holds === "full" ? 0 : 1, holds);
  }
});

test("a two-digit HTTP year uses the time when the headers arrived", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout"],
    now: Date.UTC(2026, 10, 26),
  });
  const row = rowFor(variants[1], ["self"]);
  const w = world(t, [row], {
    self: {
      script: {
        post: [
          () =>
            json(
              503,
              {},
              { "Retry-After": "Thursday, 01-Jan-60 00:00:00 GMT" },
            ),
        ],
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
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const manual = rowFor(profile(7), ["a"], "one");
  const automatic = rowFor(profile(8), ["a"], "two");
  const w = world(t, [manual, automatic], {
    [key(automatic.id, "a")]: {
      script: { post: [() => json(503, {}, { "retry-after": "120" })] },
    },
  });
  await w.engine.deliver(automatic.id, false);
  await w.stop(automatic.id);
  await w.explicitly(manual, async () => {
    // Feed the observer a forbidden request while the other command is active.
    await fetch("http://a.test/api/v1/events", {
      method: "POST",
      body: automatic.transport,
    });
  });
  assert.ok(
    w.violations.some((message) =>
      message.includes("before the server's Retry-After"),
    ),
  );
  assert.ok(
    w.violations.some((message) => message.includes("after Stop resolved")),
  );
});

test("a replacement mark cannot supersede an unsaved acceptance", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(profile(9), ["a"]);
  const w = world(t, [row], {});
  w.fault.outcome = () => true;
  await w.engine.tryNow(row.id).catch(() => {});
  w.install(row.id, "a", { ...SENT, sendAttempt: "replacement" });
  assert.equal(w.pending.get(key(row.id, "a"))?.state, "accepted");
  w.fault.outcome = () => false;
  await w.advance(2000);
  finish(w, "pending acceptance", 1);
});

test("an aborted transaction grants no send mark to an earlier sibling", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(profile(10), ["a", "b"]);
  const w = world(t, [row], {});
  w.fault.mark = (_, peer) => peer === "b";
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
  assert.ok(
    w.violations.some((message) =>
      message.includes("without its own committed mark"),
    ),
  );
});

for (const open of [false, true])
  test(`interrupted envelope after headers while offline, prior verification ${open}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const row = rowFor(variants[1], ["a"], "g", 0, {
      a: open ? VERIFYING : SENT,
    });
    const w = world(t, [row], {
      a: {
        holds: "full",
        variant: true,
        script: {
          envelope: [
            () => {
              nav.onLine = false;
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(new TypeError("interrupted"));
                  },
                }),
                { headers: { "Retry-After": "120" } },
              );
            },
          ],
        },
      },
    });
    await w.engine.tick();
    assert.equal(w.records.get(row.id)?.peers.a.verifyReceipt, true);
    nav.onLine = true;
    await w.engine.tick();
    await w.advance(121000);
    finish(w, "offline envelope", 0);
  });

test("a receipt deadline also holds the following automatic envelope read", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const row = rowFor(variants[1], ["a"], "g", 0, { a: VERIFYING });
  const w = world(t, [row], {
    a: {
      holds: "full",
      variant: true,
      script: {
        receipt: [
          () =>
            json(200, receiptFor(row, { envelope_hash: variantHash }), {
              "Retry-After": "120",
            }),
        ],
      },
    },
  });
  await w.engine.tick();
  await w.advance(121000);
  finish(w, "delayed envelope", 0);
});

for (const field of ["view", "body_hash", "envelope_hash"] as const)
  test(`a malformed ${field} cannot prove a refusal`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
    const row = rowFor(variants[1], ["a"], "g", 0, { a: VERIFYING });
    const receipt = {
      ...receiptFor(row, { admission: "refused" }),
      [field]: "malformed",
    };
    const w = world(t, [row], {
      a: { script: { receipt: [() => json(200, receipt)] } },
    });
    await w.engine.tick();
    const saved = w.records.get(row.id)!.peers.a;
    assert.equal(saved.state, "unknown");
    assert.equal(saved.verifyReceipt, true);
    assert.ok(saved.nextAttempt! > Date.now());
  });

test("a child retry does not restart a stopped predecessor", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const parent = rowFor(profile(11), ["a"]);
  parent.stopped = true;
  const child = rowFor(profile(12, [parent.id]), ["a"], "g", 1);
  const w = world(t, [parent, child], {});
  await w.engine.tryNow(child.id);
  assert.equal(w.posts(parent.id), 0);
  assert.equal(w.posts(child.id), 1);
  assert.equal(w.records.get(parent.id)?.stopped, true);
});

test("the observer rejects an automatic request before the longest seen header", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  const row = rowFor(variants[1], ["self"], "g", 0, { self: SENT });
  const w = world(t, [row], {
    self: {
      script: {
        receipt: [
          () =>
            json(503, {}, { "Retry-After": new Date(130_000).toUTCString() }),
          () => json(503, {}, { "Retry-After": "1" }),
          () => json(503, {}),
        ],
      },
    },
  });
  const url = `http://self.test/api/v1/receipts/${encodeURIComponent(row.id)}`;
  await w.explicitly(row, () => fetch(url));
  await w.explicitly(row, () => fetch(url));
  t.mock.timers.setTime(12_000);
  await fetch(url);
  assert.equal(w.violations.length, 1);
  assert.match(w.violations[0], /before the server's Retry-After deadline/);
});

for (const bad of [
  "Sat, 31 Feb 2035 00:00:00 GMT",
  "Saturday, 31-Feb-35 00:00:00 GMT",
  "Sat Feb 31 00:00:00 2035",
  "Thu, 01 Mar 2035 24:00:00 GMT",
])
  test(`an impossible Retry-After date uses ordinary backoff: ${bad}`, async (t) => {
    t.mock.timers.enable({
      apis: ["Date", "setTimeout"],
      now: Date.UTC(2026, 10, 26),
    });
    const row = rowFor(variants[1], ["self"]);
    const w = world(t, [row], {
      self: { script: { post: [() => json(503, {}, { "Retry-After": bad })] } },
    });
    await w.engine.tick();
    assert.equal(
      w.records.get(row.id)?.peers.self.nextAttempt,
      Date.now() + 15_000,
    );
  });
