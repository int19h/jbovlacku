import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { serve } from "./server.ts";
import type { TrustRow } from "../../src/data/history.ts";
import type { CheckedOwn, OwnCapture, OwnLoad } from "../../src/data/store.ts";
import type { Envelope, TrustScope } from "../../src/model/types.ts";

// The API module reads the page origin at load time. Give it one before importing.
(globalThis as { location?: unknown }).location = {
  origin: "http://peer.test",
  host: "peer.test",
};
const core = await import("../../../../packages/core/src/index.ts");
const {
  deriveRegisters,
  loadOwnHistory,
  trustRowCurrent,
  trustRows,
  trustSubjects,
  scopeKey,
  undoTrust,
  WORK_LIMIT,
} = await import("../../src/data/history.ts");
const { ownCheckVersion } = await import("../../src/data/store.ts");
const { OwnState } = await import("../../src/app/context.ts");

before(async () =>
  core.initializeCore(
    await readFile(
      new URL(
        "../../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  ),
);
const snapshot = "sha256:" + "a".repeat(64);
const view = "jve1:" + "5".repeat(64);
const target = "jve1:" + "b".repeat(64);
const all: TrustScope = { kind: "*", word: "*", language: "*" };
const rafsi: TrustScope = { kind: "rafsi", word: "*", language: "*" };

/** Signs a chain of records with a disposable key. */
function author(fill: number) {
  const seed = new Uint8Array(32).fill(fill);
  let count = 0;
  const events: Envelope[] = [];
  const sign = (action: Record<string, unknown>, previous?: string[]) => {
    const { envelope } = core.createEvent(
      seed,
      previous ?? (events.length ? [events.at(-1)!.id] : []),
      (++count).toString(16).padStart(32, "0"),
      action as any,
      null,
    );
    events.push(envelope as Envelope);
    return envelope as Envelope;
  };
  return {
    identity: core.identityFromSeed(seed),
    events,
    sign,
    judge: (value: string, on = target) =>
      sign({ kind: "judgment.set", target: on, value }),
    trust: (
      subject: string,
      value = "heed",
      scope: TrustScope = all,
      previous?: string[],
    ) => sign({ kind: "trust.set", subject, scope, value }, previous),
  };
}
type Author = ReturnType<typeof author>;
const subject = (fill: number) =>
  core.identityFromSeed(new Uint8Array(32).fill(fill));

/** A home server that holds the records present when it answers. */
function home(reader: Author) {
  const state = {
    events: [...reader.events],
    actors: new Map<string, string>(),
    successors: new Map<string, string>(),
    historyDown: false,
    actorsDown: false,
    snapshot,
    requests: [] as URL[],
    count: (part: string) =>
      state.requests.filter((url) => url.pathname.startsWith(`/api/v1/${part}`) &&
        (part !== "identities/" || !url.pathname.endsWith("/activity")))
        .length,
  };
  const logged = (answer: (url: URL) => unknown) => (url: URL) => {
    state.requests.push(url);
    return answer(url);
  };
  const key = (url: URL) => decodeURIComponent(url.pathname.split("/").at(-1)!);
  const down = () => new Response("{}", { status: 503 });
  serve({
    "/api/v1/manifest": logged(() => ({
      snapshot: state.snapshot,
      view,
      manifest: {},
      packages: [],
    })),
    "/api/v1/identity-heads/": logged((url) =>
      state.historyDown
        ? down()
        : {
            snapshot: state.snapshot,
            identity: key(url),
            heads: frontier(state.events, key(url)),
            next: null,
          },
    ),
    "/api/v1/events/": logged(
      (url) =>
        state.events.find((event) => event.id === key(url)) ??
        new Response("{}", { status: 404 }),
    ),
    "/api/v1/identities/": logged((url) => {
      if (url.pathname.endsWith("/activity") && url.searchParams.get("envelopes") === "1") {
        const identity = decodeURIComponent(url.pathname.split("/").at(-2)!);
        const after = url.searchParams.get("after") ?? "";
        const limit = Number(url.searchParams.get("limit"));
        const remaining = state.events.filter((e) => e.header.issuer === identity && e.id > after)
          .sort((a, b) => a.id < b.id ? -1 : 1);
        const envelopes = remaining.slice(0, limit);
        return { identity, snapshot: state.snapshot, history: "accepted", envelopes,
          next: remaining.length > limit ? envelopes.at(-1)!.id : null };
      }
      return state.actorsDown
        ? down()
        : {
            snapshot: state.snapshot,
            view,
            identity: key(url),
            actor: state.actors.get(key(url)) ?? key(url),
            successor: state.successors.get(key(url)) ?? null,
            suspended: false,
            profile: { state: "none", claims: [] },
            counts: {},
          };
    }),
  });
  return state;
}
function frontier(events: Envelope[], issuer: string) {
  const own = events.filter((event) => event.header.issuer === issuer);
  const followed = new Set(own.flatMap((event) => event.header.previous));
  return own
    .map((event) => event.id)
    .filter((id) => !followed.has(id))
    .sort();
}
/** The parts of the browser store that the history read uses. */
function browser(reader: Author, saved: Envelope[] = []) {
  const outbox = saved.filter((row) => !("ownCheck" in row));
  const fetched = new Map(saved.filter((row) => "ownCheck" in row).map((row) => [row.id, row]));
  const meta = new Map<string, unknown>();
  if (saved.length) meta.set(`own-load:${reader.identity}`, { complete: true });
  const pageRows = new Map<string, Map<string, any>>();
  let writes = 0;
  const own = () => [...outbox, ...fetched.values()];
  const store = {
    get: async (name: string, key: string) =>
      name === "heads" ? frontier(own(), key) : meta.get(key),
    put: async (_name: string, key: string, value: unknown) => {
      writes++;
      meta.set(key, value);
    },
    list: async (name: string) =>
      name === "ownhistory"
        ? [...fetched.values()]
        : outbox.map((envelope) => ({
            id: envelope.id,
            identity: envelope.header.issuer,
            transport: JSON.stringify({ envelope, body: null }),
          })),
    ownPages: async (scope: string, id?: string) => [...pageRows.get(scope)?.values() ?? []].filter((row) => !id || row.id === id),
    saveOwnPages: async (scope: string, state: object, pending: unknown, events: any[]) => {
      const rows = pageRows.get(scope) ?? new Map();
      for (const event of events) rows.set(event.id, event);
      pageRows.set(scope, rows);
      const next = { ...state, pending };
      meta.set(scope, next);
      return next;
    },
    saveOwnLoad: async (issuer: string, state: OwnLoad, pending: OwnCapture | undefined, events: CheckedOwn[], heads?: string[], _signal?: AbortSignal, pages?: { scope: string }) => {
      const saved = pages ? pageRows.get("own-evidence") ?? new Map() : fetched;
      for (const event of events) saved.set(event.id, event);
      if (pages) {
        pageRows.set("own-evidence", saved);
        pageRows.delete(pages.scope);
        meta.delete(pages.scope);
      }
      const next = { ...state, pending, complete: heads && !pages ? true : state.complete, revision: crypto.randomUUID() };
      meta.set(`own-load:${issuer}`, next);
      return next;
    },
  };
  const actorKey = `own-trust-actors:${reader.identity}`;
  return {
    store: store as any,
    outbox,
    meta,
    writes: () => writes,
    actors: () => new Map(meta.get(actorKey) as [string, string][] | undefined),
    saveActors: (...pairs: [string, string][]) => meta.set(actorKey, pairs),
  };
}
function ownState(reader: Author, local: ReturnType<typeof browser>) {
  const listeners = new Set<() => void>();
  const session = {
    identity: reader.identity as string | null,
    storageAvailable: true,
    subscribe: (listener: () => void) => listeners.add(listener),
  };
  return {
    own: new OwnState(local.store, session as any, () => false),
    use(identity: string | null) {
      session.identity = identity;
      for (const listener of listeners) listener();
    },
  };
}
const saved = (reader: Author, events = reader.events) =>
  loadOwnHistory(browser(reader, events).store, reader.identity, {
    offline: true,
    registers: true,
  });

test("the history read is complete without trust actors and never asks for them", async () => {
  const reader = author(21);
  reader.judge("bless");
  reader.trust(subject(31));
  reader.trust(subject(32));
  const offline = await saved(reader);
  assert.equal(offline.complete, true);
  assert.equal(offline.snapshot, null);
  const server = home(reader);
  const online = await loadOwnHistory(browser(reader).store, reader.identity, {
    registers: true,
  });
  assert.equal(online.complete, true);
  assert.equal(server.count("identities/"), 0);
});

test("only a complete online read confirms the registers", async () => {
  const reader = author(21);
  reader.judge("bless");
  assert.equal(deriveRegisters(await saved(reader)).complete, false);
  home(reader);
  assert.equal(
    deriveRegisters(
      await loadOwnHistory(browser(reader).store, reader.identity, {
        registers: true,
      }),
    ).complete,
    true,
  );
});

test("trust rows group subjects by person and keep the signed subject", async () => {
  const reader = author(22);
  const [first, second, other] = [31, 32, 33].map(subject);
  reader.trust(first);
  const later = reader.trust(second);
  const narrow = reader.trust(second, "shun", rafsi);
  const stranger = reader.trust(other);
  const history = await saved(reader);
  const person = new Map([
    [first, first],
    [second, first],
  ]);
  const entry = (
    who: string,
    scope: TrustScope,
    id: string,
    signed: string,
    value: "heed" | "shun",
  ): TrustRow => ({
    person: who,
    scope,
    heads: [{ id, subject: signed, value }],
    value,
    conflicted: false,
  });
  // The walk starts at the newest record. The order of rows is not a rule.
  const sorted = (rows: readonly TrustRow[]) =>
    [...rows].sort((a, b) => (a.heads[0].id < b.heads[0].id ? -1 : 1));
  assert.deepEqual(
    sorted(trustRows(history, person)),
    sorted([
      entry(first, all, later.id, second, "heed"),
      entry(first, rafsi, narrow.id, second, "shun"),
      entry(other, all, stranger.id, other, "heed"),
    ]),
  );
  assert.deepEqual(
    trustRows(history, new Map())
      .filter((row) => row.scope.kind === "*")
      .map((row) => row.person)
      .sort(),
    [first, second, other].sort(),
  );
  assert.deepEqual(
    trustSubjects(history),
    new Map([
      [scopeKey(all), new Set([first, second, other])],
      [scopeKey(rafsi), new Set([second])],
    ]),
  );
});

test("a trust conflict row keeps the subject and the value of each head", async () => {
  const reader = author(23);
  const [first, second] = [31, 32].map(subject);
  const root = reader.judge("bless");
  const heads = [
    reader.trust(first, "heed", all, [root.id]),
    reader.trust(second, "shun", all, [root.id]),
  ];
  const [row, ...rest] = trustRows(
    await saved(reader),
    new Map([[second, first]]),
  );
  assert.equal(rest.length, 0);
  assert.equal(row.conflicted, true);
  assert.equal(row.value, null);
  assert.deepEqual(
    row.heads,
    heads
      .map(({ id, header }) => ({
        id,
        subject: header.action.subject,
        value: header.action.value,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  );
});

test("trust rows hold the rules of a retired own key before its transfer", async () => {
  const [old, current] = [author(24), author(25)];
  const kept = old.trust(subject(31));
  const replaced = old.trust(subject(32));
  const transfer = old.sign({
    kind: "identity.transfer",
    successor: current.identity,
  });
  const accept = current.sign({
    kind: "identity.accept",
    transfer: transfer.id,
  });
  const newer = current.trust(subject(32), "shun");
  const history = {
    identity: current.identity,
    snapshot: null,
    frontier: [newer.id],
    storedHeads: [newer.id],
    events: new Map(
      [...old.events, ...current.events].map((event) => [event.id, event]),
    ),
    inherited: new Map([[accept.id, transfer.id]]),
    complete: true,
  };
  assert.deepEqual(
    trustRows(history, new Map()).map((row) => row.heads),
    [
      [{ id: kept.id, subject: subject(31), value: "heed" }],
      [{ id: newer.id, subject: subject(32), value: "shun" }],
    ],
  );
  assert(
    !trustRows(history, new Map()).some(
      (row) => row.heads[0].id === replaced.id,
    ),
  );
});

test("the Undo check accepts only the row that the page drew", async () => {
  const reader = author(26);
  const [first, second, other, stranger] = [31, 32, 33, 34].map(subject);
  reader.trust(first);
  reader.trust(other);
  const drawn = await saved(reader);
  const actors = new Map([first, second, other].map((key) => [key, key]));
  actors.set(second, first);
  const row = trustRows(drawn, actors).find((row) => row.person === first)!;
  const view = { actors, subjects: trustSubjects(drawn) };
  const after = async (change: (next: Author) => void) => {
    const next = author(26);
    next.trust(first);
    next.trust(other);
    change(next);
    return trustRowCurrent(await saved(next), row, view);
  };
  assert.equal(await after(() => {}), true);
  assert.equal(await after((next) => next.trust(first, "shun")), false);
  assert.equal(await after((next) => next.trust(second)), false);
  assert.equal(await after((next) => next.trust(stranger)), false);
  assert.equal(
    await after((next) => next.trust(stranger, "heed", rafsi)),
    true,
  );
  assert.equal(await after((next) => next.trust(other, "shun")), true);
  assert.equal(
    trustRowCurrent({ ...drawn, complete: false }, row, view),
    false,
  );
});

test("a failed online read shows every saved judgment as unconfirmed", async () => {
  const reader = author(27);
  reader.judge("bless");
  const server = home(reader);
  const local = browser(reader);
  const { own } = ownState(reader, local);
  assert.equal((await own.registers())?.complete, true);
  server.historyDown = true;
  const later = "jve1:" + "c".repeat(64);
  local.outbox.push(reader.judge("curse", later));
  own.invalidate();
  const registers = await own.registers();
  assert.equal(registers?.complete, false);
  const value = (id: string) => {
    const state = registers?.judgments.get(id);
    return state?.known ? state.value : undefined;
  };
  assert.equal(value(target), "bless");
  assert.equal(value(later), "curse");
});

test("a saved result lasts for one page and a confirmed result lasts longer", async () => {
  const reader = author(27);
  reader.judge("bless");
  const server = home(reader);
  const { own } = ownState(reader, browser(reader, reader.events));
  server.historyDown = true;
  assert.equal((await own.registers())?.complete, false);
  await own.registers();
  await own.trust();
  assert.equal(server.count("identity-heads/"), 1);
  server.historyDown = false;
  own.navigated();
  assert.equal((await own.registers())?.complete, true);
  assert.equal(server.count("identity-heads/"), 2);
  own.navigated();
  assert.equal((await own.registers())?.complete, true);
  assert.equal(server.count("identity-heads/"), 2);
});

test("no readable history gives no choices, and the next page reads again", async () => {
  const reader = author(27);
  reader.trust(subject(31));
  home(reader);
  const local = browser(reader, reader.events);
  const { list } = local.store;
  local.store.list = async () => {
    throw new Error("The browser store does not answer.");
  };
  const { own } = ownState(reader, local);
  assert.equal(await own.registers(), null);
  assert.equal(await own.trust({ ask: true }), null);
  local.store.list = list;
  assert.equal(await own.trust(), null);
  own.navigated();
  assert.equal((await own.trust())?.complete, true);
});

test("a partial online read lasts for one page", async () => {
  const [old, current] = [author(24), author(25)];
  old.trust(subject(31));
  const transfer = old.sign({
    kind: "identity.transfer",
    successor: current.identity,
  });
  current.sign({ kind: "identity.accept", transfer: transfer.id });
  // The snapshot of the server does not hold the handover yet.
  const server = home(current);
  server.events = [];
  const { own } = ownState(current, browser(current, current.events));
  await own.history(true);
  const first = await own.trust();
  assert.equal(first?.history.snapshot, snapshot);
  assert.equal(first?.history.complete, false);
  assert.deepEqual(first?.rows, []);
  await own.registers();
  assert.equal(server.count("identity-heads/"), 1);
  server.events = [...old.events, ...current.events];
  server.successors.set(old.identity, current.identity);
  own.navigated();
  const second = await new Promise<Awaited<ReturnType<typeof own.trust>>>((resolve) => {
    const check = async () => {
      const value = await own.trust();
      if (value?.complete) resolve(value);
    };
    own.subscribe(() => void check());
    void check();
  });
  assert.equal(server.count("identity-heads/"), 3);
  assert.equal(second?.complete, true);
  assert.equal(second?.rows[0].heads[0].subject, subject(31));
});

test("without an evaluation the history has the newest record and a link that the server confirmed before", async () => {
  const [old, current] = [author(24), author(25)];
  old.trust(subject(31));
  const transfer = old.sign({
    kind: "identity.transfer",
    successor: current.identity,
  });
  current.sign({ kind: "identity.accept", transfer: transfer.id });
  const server = home(current);
  server.events = [...old.events, ...current.events];
  server.successors.set(old.identity, current.identity);
  const local = browser(current, current.events);
  const read = (store = local.store) =>
    loadOwnHistory(store, current.identity, { registers: true });
  assert.equal((await read()).complete, true);
  // Another device signs, and the server starts again.
  const newer = current.judge("bless");
  server.events = [...old.events, ...current.events];
  server.actorsDown = true;
  const confirmed = await read();
  assert.deepEqual(confirmed.frontier, [newer.id]);
  assert.equal(confirmed.complete, true);
  // A browser that never saw a confirmation keeps the frontier and says so.
  const other = await read(browser(current).store);
  assert.deepEqual(other.frontier, [newer.id]);
  assert.equal(other.complete, false);
});

test("a caller that waits across an identity change gets no choices", async () => {
  const reader = author(27);
  reader.judge("bless");
  reader.trust(subject(31));
  home(reader);
  const { own, use } = ownState(reader, browser(reader));
  const waiting = [own.registers(), own.trust({ ask: true })];
  use(subject(40));
  assert.deepEqual(await Promise.all(waiting), [null, null]);
});

/** The signed subject of each row, by person. */
const people = (view: { rows: TrustRow[] } | null) =>
  new Map(view?.rows.map((row) => [row.person, row.heads[0].subject]));

test("the trust view makes no request without the ask option", async () => {
  const reader = author(28);
  const subjects = Array.from({ length: 9 }, (_, index) => subject(31 + index));
  for (const key of subjects) reader.trust(key);
  const server = home(reader);
  const { own } = ownState(reader, browser(reader));
  await own.registers();
  const before = server.requests.length;
  // A key without a saved answer is its own person.
  assert.deepEqual(
    people(await own.trust()),
    new Map(subjects.map((key) => [key, key])),
  );
  assert.equal(server.requests.length, before);
});

test("the asking trust view asks once for each subject without a saved answer", async () => {
  const reader = author(28);
  const [first, second, other, unrelated] = [31, 32, 33, 35].map(subject);
  reader.trust(first);
  reader.trust(second);
  reader.trust(other, "heed", rafsi);
  const server = home(reader);
  server.actors.set(second, first);
  const local = browser(reader);
  local.saveActors([unrelated, first], [first, first]);
  const { own } = ownState(reader, local);
  await own.registers();
  const manifests = server.count("manifest");
  const expected = new Map([
    [first, second],
    [other, other],
  ]);
  const trust = await own.trust({ ask: true });
  assert.equal(trust?.complete, true);
  assert.deepEqual(people(trust), expected);
  assert.equal(server.count("manifest"), manifests + 1);
  const asked = server.requests.filter((url) =>
    url.pathname.startsWith("/api/v1/identities/") && !url.pathname.endsWith("/activity"),
  );
  assert.deepEqual(
    asked.map((url) => decodeURIComponent(url.pathname.split("/").at(-1)!)),
    [
      ...new Set([...trust!.subjects.values()].flatMap((keys) => [...keys])),
    ].filter((key) => key !== first),
  );
  for (const url of asked) {
    assert.equal(url.searchParams.get("snapshot"), snapshot);
    assert.equal(url.searchParams.get("view"), view);
  }
  assert.deepEqual(
    local.actors(),
    new Map([
      [unrelated, first],
      [first, first],
      [second, first],
      [other, other],
    ]),
  );
  // A new snapshot needs no second answer and no second write.
  const writes = local.writes();
  server.snapshot = "sha256:" + "d".repeat(64);
  own.invalidate();
  await own.registers();
  const before = server.requests.length;
  assert.deepEqual(people(await own.trust({ ask: true })), expected);
  assert.equal(server.requests.length, before);
  assert.equal(local.writes(), writes);
});

test("a failed question leaves the saved answers, and the next asking view asks again", async () => {
  const reader = author(29);
  const [first, second, other] = [31, 32, 33].map(subject);
  reader.trust(first);
  reader.trust(second);
  reader.trust(other);
  const server = home(reader);
  server.actors.set(other, first);
  const local = browser(reader, reader.events);
  local.saveActors([first, first], [second, first]);
  const { own } = ownState(reader, local);
  const separate = new Map([
    [first, second],
    [other, other],
  ]);
  server.actorsDown = true;
  const failed = await own.trust({ ask: true });
  assert.deepEqual(people(failed), separate);
  assert.equal(failed?.complete, true);
  assert.equal(server.count("identity-heads/"), 1);
  server.actorsDown = false;
  assert.deepEqual(people(await own.trust()), separate);
  assert.deepEqual(
    people(await own.trust({ ask: true })),
    new Map([[first, other]]),
  );
  assert.equal(server.count("identity-heads/"), 1);
  // A saved read asks nothing and uses the saved answers.
  server.historyDown = true;
  own.invalidate();
  await own.registers();
  const before = server.requests.length;
  const offline = await own.trust({ ask: true });
  assert.equal(offline?.complete, false);
  assert.deepEqual(people(offline), new Map([[first, other]]));
  assert.equal(server.requests.length, before);
});

test("an identity page joins two keys of one person and saves only what a rule names", async () => {
  const reader = author(30);
  const [first, second, stranger] = [31, 32, 33].map(subject);
  reader.trust(first);
  const server = home(reader);
  const local = browser(reader);
  const { own } = ownState(reader, local);
  const hints = [
    [second, first],
    [stranger, first],
  ] as const;
  await own.trust({ hints });
  assert.equal(local.writes(), 0);
  server.events.push(reader.trust(second, "shun"));
  own.invalidate();
  assert.deepEqual(
    people(await own.trust({ hints })),
    new Map([[first, second]]),
  );
  assert.deepEqual(local.actors(), new Map([[second, first]]));
  assert.deepEqual(people(await own.trust()), new Map([[first, second]]));
  assert.equal(local.writes(), 1);
  assert.equal(server.count("identities/"), 0);
});

// Use the same headers as a verified local read without signing thousands of fixtures.
function fillSaved(reader: Author, size: number) {
  const base = reader.events.at(-1)!;
  while (reader.events.length < size) {
    const row = {
      ...base, id: "jve1:" + reader.identity.slice(-32) + reader.events.length.toString(16).padStart(32, "0"),
      header: { ...base.header, previous: [reader.events.at(-1)!.id] },
      ownCheck: { version: ownCheckVersion, valid: true },
    };
    reader.events.push(row);
  }
}

test("a signature must fit the entire group under the per-key limit", async () => {
  const { Signer } = await import("../../src/app/actions.ts");
  const reader = author(77);
  reader.judge("bless");
  fillSaved(reader, 16_383);
  const local = browser(reader, reader.events);
  const workingKey = await crypto.subtle.importKey("pkcs8",
    Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 77)]),
    "Ed25519", false, ["sign"]);
  local.store.requireOwnRevision = async () => {};
  local.store.queueGroup = async (rows: { transport: string }[]) => {
    for (const row of rows) local.outbox.push(JSON.parse(row.transport).envelope);
  };
  const signer = new Signer({
    backup: { identity: reader.identity }, workingKey, storageAvailable: true,
    store: local.store, signingDisabled: async () => null, touch() {},
  } as any, { holdAutomatic: () => ({ saved() {}, release() {} }) } as any, () => true);
  const item = { action: { kind: "judgment.set", target, value: "clear" }, body: null };
  await assert.rejects(signer.sign([item, item], []), /16384 events/);
  (await signer.sign([item], [])).action.release();
  await assert.rejects(signer.sign([item], []), /16384 events/);
  assert.equal(local.outbox.length, 2);
});

/** An earlier key with `size` records before its transfer, and its successor. */
function retiredKey(fill: number, size: number) {
  const old = author(fill);
  const current = author(fill + 1);
  if (size >= WORK_LIMIT) {
    old.judge("bless");
    fillSaved(old, size);
  } else for (let i = 0; i < size; i++) old.judge(i % 2 ? "bless" : "clear");
  const transfer = old.sign({
    kind: "identity.transfer",
    successor: current.identity,
  });
  current.sign({ kind: "identity.accept", transfer: transfer.id });
  const server = home(current);
  server.events.push(...old.events);
  server.successors.set(old.identity, current.identity);
  return { old, current, server };
}

test("the work limit counts the records of each key on its own", async () => {
  const other = subject(31);
  const { old, current, server } = retiredKey(40, WORK_LIMIT);
  const add = () => {
    const event = current.trust(other);
    server.events.push(event);
    return event;
  };
  add();
  fillSaved(current, WORK_LIMIT);
  server.events.push(...current.events.slice(2));
  const local = browser(current, [...old.events, ...current.events]);
  const read = (offline: boolean, registers = true) =>
    loadOwnHistory(local.store, current.identity, { offline, registers });
  for (const offline of [false, true]) {
    const history = await read(offline);
    assert.equal(history.complete, true);
    assert.equal(history.events.size, 2 * WORK_LIMIT + 1);
    const judgment = deriveRegisters(history, target).judgments.get(target);
    assert.equal(judgment?.known && judgment.value, "bless");
  }
  local.outbox.push(add());
  for (const registers of [true, false])
    await assert.rejects(
      read(true, registers),
      /exceeds the browser work limit of 16384 events/,
    );
});

test("an earlier key over the work limit leaves a partial read of the current key", async () => {
  const { old, current } = retiredKey(42, WORK_LIMIT + 1);
  const local = browser(current, [...old.events, ...current.events]);
  // The link is saved, as after a read before the last old record arrived.
  local.meta.set(`own-continuity:${current.identity}`, [
    [current.events[0].id, old.events.at(-1)!.id],
  ]);
  for (const offline of [false, true]) {
    const history = await loadOwnHistory(local.store, current.identity, {
      offline,
      registers: true,
    });
    assert.equal(history.complete, false);
    assert.deepEqual([...history.events.keys()], [current.events[0].id]);
    assert.deepEqual(history.frontier, [current.events[0].id]);
  }
});

test("a read keeps the records of an earlier key that it fetched before it ended", async (t) => {
  const { old, current, server } = retiredKey(44, 399);
  for (let i = 0; i < 5; i++)
    server.events.push(current.judge(i % 2 ? "bless" : "clear"));
  const local = browser(current, [...current.events]);
  const read = (signal?: AbortSignal) => {
    server.requests.length = 0;
    return loadOwnHistory(local.store, current.identity, {
      registers: true,
      signal,
    });
  };
  const stop = new AbortController();
  const send = globalThis.fetch;
  t.after(() => (globalThis.fetch = send));
  let seen = 0;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    if (String(args[0]).includes(`/identities/${encodeURIComponent(old.identity)}/activity`) && ++seen === 3)
      stop.abort(new DOMException("The deadline passed.", "TimeoutError"));
    return send(...args);
  }) as typeof fetch;
  await assert.rejects(read(stop.signal), /The deadline passed/);
  globalThis.fetch = send;
  assert.equal(seen, 3);
  // The signed link was confirmed before loading the earlier records.
  assert.equal(local.meta.has(`own-continuity:${current.identity}`), true);
  const saved = await loadOwnHistory(local.store, current.identity, {
    offline: true,
    registers: true,
  });
  assert.equal(saved.complete, false);
  assert.equal(saved.events.size, current.events.length);

  const second = await read();
  assert.equal(second.complete, true);
  assert.equal(second.events.size, old.events.length + current.events.length);
  assert(server.count("events/") <= 2, `${server.count("events/")} requests`);
  const writes = local.writes();
  assert.equal((await read()).complete, true);
  assert(server.count("events/") <= 1);
  assert.equal(local.writes(), writes);
});

/** Counts how often the check of a row reads a record of the history. */
class CountingMap extends Map<string, Envelope> {
  reads = 0;
  get(id: string) {
    this.reads++;
    return super.get(id);
  }
  *values() {
    for (const value of super.values()) {
      this.reads++;
      yield value;
    }
    return undefined;
  }
}
const manySubjects = (length: number) =>
  Array.from({ length }, (_, index) => {
    const seed = new Uint8Array(32);
    new DataView(seed.buffer).setUint32(0, index + 1);
    return core.identityFromSeed(seed);
  });

test("the rows of one scope share one set of known subjects", async () => {
  for (const size of [256, 1024]) {
    const reader = author(46);
    for (const key of manySubjects(size)) reader.trust(key);
    const { own } = ownState(reader, browser(reader, reader.events));
    home(reader);
    const view = (await own.trust())!;
    assert.equal(view.rows.length, size);
    const sets = new Set(
      view.rows.map((row) => view.subjects.get(scopeKey(row.scope))!),
    );
    const members = [...sets].reduce((sum, set) => sum + set.size, 0);
    assert.equal(members, size);
  }
});

test("one Undo press checks its row once, in proportion to the history", async () => {
  const reader = author(47);
  const [first, second, ...others] = manySubjects(1024);
  reader.judge("bless");
  for (const value of ["shun", "heed"])
    for (const key of others) reader.trust(key, value);
  const base = reader.events.at(-1)!;
  // Two keys of one person, on two branches.
  const older = [first, second].map((key) =>
    reader.trust(key, "shun", all, [base.id]),
  );
  reader.trust(first, "heed", all, [older[0].id]);
  reader.trust(second, "heed", all, [older[1].id]);
  const history = await saved(reader);
  const view = {
    actors: new Map([[second, first]]),
    subjects: trustSubjects(history),
  };
  const row = trustRows(history, view.actors).find(
    ({ person }) => person === first,
  )!;
  assert.equal(row.heads.length, 2);
  const items = undoTrust(row, view);
  assert.deepEqual(
    items.map((item) => item.action.subject).sort(),
    [first, second].sort(),
  );
  const checks = items.flatMap((item) => item.checkHistory ?? []);
  assert.equal(checks.length, 1);
  const events = new CountingMap(history.events);
  events.reads = 0;
  checks[0]({ ...history, events });
  assert(events.reads >= history.events.size);
  assert(
    events.reads <= 5 * history.events.size,
    `${events.reads} reads of ${history.events.size} records`,
  );
  assert.throws(
    () => checks[0]({ ...history, complete: false }),
    /Nothing was signed/,
  );
});

test("late lookups match a separate walk from every valid judgment", async () => {
  let seed = 72;
  const pick = (n: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  const reader = author(82);
  const base = reader.judge("bless");
  for (let round = 0; round < 40; round++) {
    const events = new Map<string, Envelope>();
    const invalidActions = new Set<string>();
    const inherited = new Map([["16", "15"]]);
    for (let i = 0; i < 32; i++) {
      const id = String(i);
      const start = i < 16 ? 0 : 16;
      const previous = i === start ? [] : [...new Set([0, 1].map(() => String(start + pick(i - start))))];
      const action = i === 16 ? { kind: "identity.accept", transfer: "15" }
        : { kind: "judgment.set", target: String(pick(7)), value: ["bless", "curse", "clear"][pick(3)] };
      if (i !== 16 && !pick(9)) invalidActions.add(id);
      events.set(id, { ...base, id, header: { ...base.header, previous, action } });
    }
    const history = { events, invalidActions, inherited, identity: reader.identity,
      frontier: [], storedHeads: [], complete: false, snapshot };
    const result = deriveRegisters(history);
    assert.equal(result.complete, false);
    const follows = (id: string, ancestor: string): boolean =>
      [...events.get(id)!.header.previous, inherited.get(id)].some(
        (parent) => !!parent && (parent === ancestor || follows(parent, ancestor)),
      );
    for (let n = 0; n <= 7; n++) {
      const id = String(n);
      const writes = [...events.values()].filter((e) => !invalidActions.has(e.id) && e.header.action.target === id);
      const heads = writes.filter((e) => !writes.some((other) => follows(other.id, e.id)));
      const values = new Set(heads.map((e) => e.header.action.value));
      const choice = result.judgments.get(id);
      assert.deepEqual(choice, heads.length ? {
        known: true, conflicted: values.size > 1, value: values.size > 1 ? null : heads[0].header.action.value,
        events: heads.map((e) => e.id).sort(),
      } : undefined);
      assert.equal(result.judgments.get(id), choice);
    }
  }
});
