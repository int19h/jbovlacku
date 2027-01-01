import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { serve } from "./server.ts";

// The API module reads the page origin at load time. Give it one before importing.
(globalThis as { location?: unknown }).location = {
  origin: "http://peer.test",
  host: "peer.test",
};
const core = await import("../../../../packages/core/src/index.ts");
const { loadOwnHistory, WORK_LIMIT } = await import("../../src/data/history.ts");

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
const seed = new Uint8Array(32).fill(5);
const otherSeed = new Uint8Array(32).fill(6);
const identity = () => core.identityFromSeed(seed);
const successor = () => core.identityFromSeed(otherSeed);
const snapshot = "sha256:" + "a".repeat(64);
function manifest() {
  return {
    snapshot,
    logical_inventory: snapshot,
    manifest: {},
    accepted_cursor: "x.1",
    materialized_cursor: "x.1",
    packages: [],
  };
}
test("the compromise preview handles a chain at the work limit without recursion", async () => {
  const { causalOrder, cutoffPreview } =
    await import("../../src/data/lifecycle.ts");
  const events = new Map();
  const issuer = identity();
  let previous: string[] = [];
  for (let n = WORK_LIMIT; n > 0; n--) {
    const id = "jve1:" + n.toString(16).padStart(64, "0");
    events.set(id, {
      id,
      header: {
        issuer,
        previous,
        action: { kind: "judgment.set" },
      },
    });
    previous = [id];
  }
  const history = {
    identity: issuer,
    events,
    frontier: previous,
    complete: true,
  } as any;
  assert.equal(causalOrder(history).order.length, WORK_LIMIT);
  const preview = cutoffPreview(history, [
    "jve1:" + (WORK_LIMIT / 2 + 1).toString(16).padStart(64, "0"),
  ]);
  assert.equal(preview.retained.length, WORK_LIMIT / 2);
  assert.equal(preview.excluded.length, WORK_LIMIT / 2);
});

test("own registers inherit only the accepted transfer ancestry across two handovers", async () => {
  const { deriveRegisters } = await import("../../src/data/history.ts");
  const currentSeed = new Uint8Array(32).fill(7);
  const current = core.identityFromSeed(currentSeed);
  const view = "jve1:" + "5".repeat(64);
  const target = "jve1:" + "a".repeat(64);
  const judge = (
    key: Uint8Array,
    previous: string[],
    nonce: string,
    value: string,
  ) =>
    core.createEvent(
      key,
      previous,
      nonce.repeat(32),
      { kind: "judgment.set", target, value },
      null,
    ).envelope;
  const first = judge(seed, [], "1", "bless");
  const firstTransfer = core.createEvent(
    seed,
    [first.id],
    "2".repeat(32),
    { kind: "identity.transfer", successor: successor() },
    null,
  ).envelope;
  const firstAccept = core.createEvent(
    otherSeed,
    [],
    "3".repeat(32),
    { kind: "identity.accept", transfer: firstTransfer.id },
    null,
  ).envelope;
  const secondTransfer = core.createEvent(
    otherSeed,
    [firstAccept.id],
    "4".repeat(32),
    { kind: "identity.transfer", successor: current },
    null,
  ).envelope;
  const secondAccept = core.createEvent(
    currentSeed,
    [],
    "5".repeat(32),
    { kind: "identity.accept", transfer: secondTransfer.id },
    null,
  ).envelope;
  const outside = judge(seed, [first.id], "6", "curse");
  const clear = judge(currentSeed, [secondAccept.id], "7", "clear");
  const all = new Map(
    [
      first,
      firstTransfer,
      firstAccept,
      secondTransfer,
      secondAccept,
      clear,
      outside,
    ].map((event) => [event.id, event]),
  );
  const local = new Map([[outside.id, outside]]);
  const meta = new Map<string, unknown>();
  const pageRows = new Map<string, Map<string, any>>();
  let head = secondAccept.id;
  let linked = true;
  const records = (issuer: string) => [...all.values()].filter((record) =>
    record.header.issuer === issuer && (record.id !== clear.id || head === clear.id),
  );
  serve({
    "/api/v1/manifest": () => ({ ...manifest(), view }),
    "/api/v1/identity-heads/": (url) => {
      const issuer = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const ids = issuer === current ? [head] : issuer === successor() ? [secondTransfer.id] : [firstTransfer.id, outside.id].sort();
      return { snapshot, identity: issuer, heads: ids, next: null };
    },
    "/api/v1/events/": (url) => {
      assert.equal(url.searchParams.get("snapshot"), snapshot);
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      assert.notEqual(id, outside.id);
      return all.get(id);
    },
    "/api/v1/identities/": (url) => {
      assert.equal(url.searchParams.get("snapshot"), snapshot);
      const issuer = decodeURIComponent(url.pathname.split("/")[4]);
      if (url.searchParams.get("envelopes") === "1")
        return { snapshot, history: "accepted", identity: issuer,
          envelopes: records(issuer).sort((a, b) => a.id.localeCompare(b.id)), next: null };
      assert.equal(url.searchParams.get("view"), view);
      return {
        snapshot,
        view,
        identity: issuer,
        actor: identity(),
        successor: linked
          ? issuer === identity()
            ? successor()
            : current
          : null,
        suspended: false,
        profile: { state: "none", claims: [] },
        counts: {},
      };
    },
  });
  const store = {
    get: async (name: string, key: string) =>
      meta.get(name === "heads" ? `heads:${key}` : key),
    put: async (_name: string, key: string, value: unknown) =>
      meta.set(key, value),
    list: async (name: string) =>
      name === "ownhistory" ? [...local.values()] : [],
    ownPages: async (scope: string, id?: string) => [...pageRows.get(scope)?.values() ?? []].filter((row) => !id || row.id === id),
    saveOwnPages: async (scope: string, state: object, pending: unknown, events: any[]) => {
      const rows = pageRows.get(scope) ?? new Map();
      for (const event of events) rows.set(event.id, event);
      pageRows.set(scope, rows);
      const next = { ...state, pending };
      meta.set(scope, next);
      return next;
    },
    saveOwnLoad: async (issuer: string, state: object, pending: unknown, events: (typeof first)[], frontier?: string[], _signal?: AbortSignal, pages?: { scope: string }) => {
      const saved = pages ? pageRows.get("own-evidence") ?? new Map() : local;
      for (const event of events) saved.set(event.id, event);
      if (pages) {
        pageRows.set("own-evidence", saved);
        pageRows.delete(pages.scope);
        meta.delete(pages.scope);
      }
      const next = { ...state, pending, ...(frontier && !pages && { complete: true }), revision: crypto.randomUUID() };
      if (frontier && !pages) meta.set(`heads:${issuer}`, frontier);
      meta.set(`own-load:${issuer}`, next);
      return next;
    },
  };
  const firstRead = await loadOwnHistory(store as any, current, {
    registers: true,
  });
  assert.deepEqual(firstRead.frontier, [secondAccept.id]);
  assert.deepEqual(deriveRegisters(firstRead).judgments.get(target), {
    known: true,
    value: "bless",
    conflicted: false,
    events: [first.id],
  });
  assert(!firstRead.events.has(outside.id));
  head = clear.id;
  const next = await loadOwnHistory(store as any, current, { registers: true });
  assert.deepEqual(next.frontier, [clear.id]);
  assert.deepEqual(deriveRegisters(next).judgments.get(target), {
    known: true,
    value: "clear",
    conflicted: false,
    events: [clear.id],
  });
  const offline = await loadOwnHistory(store as any, current, {
    registers: true,
    offline: true,
  });
  assert.equal(offline.complete, true);
  assert.deepEqual(deriveRegisters(offline).judgments.get(target), {
    known: true,
    value: "clear",
    conflicted: false,
    events: [clear.id],
  });
  linked = false;
  const separate = await loadOwnHistory(store as any, current, {
    registers: true,
  });
  assert(!separate.events.has(first.id));
  assert.deepEqual(deriveRegisters(separate).judgments.get(target), {
    known: true,
    value: "clear",
    conflicted: false,
    events: [clear.id],
  });
});
