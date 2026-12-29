import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";
import { createEvent, initializeCore, wordId } from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import { WriteRates, type WriteRateSetting } from "../src/write-gate.ts";
import { MemoryCoordinator } from "./fixtures/memory-coordinator.ts";

before(async () => {
  await initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  );
});

function definition(seedByte: number, nonce: string) {
  const word = { language: "jbo" as const, spelling: "klama" };
  return createEvent(
    new Uint8Array(32).fill(seedByte),
    [],
    nonce,
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    },
    {
      word,
      language: "en",
      text: [["x1 goes to x2"]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: "go", sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: { expression: "CC0-1.0", url: null, attribution: "rates" },
      legacy: null,
    },
  );
}

let nonceCounter = 0;
const nextEvent = (seedByte = 1) =>
  definition(seedByte, String(++nonceCounter).padStart(32, "0"));

function fixture(
  setting: WriteRateSetting,
  readPolicy: () => {
    writes: "open" | "stopped";
    refusedKeys: ReadonlySet<string>;
    refusedBodies: ReadonlySet<string>;
  } = () => ({ writes: "open", refusedKeys: new Set(), refusedBodies: new Set<string>() }),
) {
  let clock = 0;
  const objects = new Map<string, Uint8Array>();
  const coordinator = new MemoryCoordinator();
  const service = new DictionaryService(
    {
      get: async (hash) => objects.get(hash)?.slice() ?? null,
      put: async (hash, bytes) => {
        objects.set(hash, bytes.slice());
      },
    },
    coordinator,
    {
      serverId: "write-rates",
      policyUrl: "https://example.invalid/policy",
      now: () => clock,
      elapsed: () => clock,
      writeRates: setting,
      writePolicy: readPolicy,
    },
  );
  const send = (event: unknown, network = "198.51.100.1") =>
    service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
      }),
      network,
    );
  return {
    service,
    coordinator,
    send,
    at: (seconds: number) => {
      clock = seconds * 1000;
    },
  };
}

const limitBody = async (answer: Response) => {
  assert.equal(answer.status, 429);
  const body = (await answer.json()) as any;
  assert.equal(body.code, "write_limit");
  assert.equal(body.event, null);
  assert.equal(body.field, null);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  return body;
};

test("1: the minute window counts (now - 60, now] and never moves on a refusal", async () => {
  const f = fixture({ minute: 30, day: null });
  f.at(59);
  for (let i = 0; i < 30; i++)
    assert.equal((await f.send(nextEvent())).status, 201);
  f.at(61);
  const refused = await f.send(nextEvent());
  const body = await limitBody(refused);
  assert.equal(
    body.message,
    "This network reached the limit of 30 records each minute on this server. The browser sends the record again later.",
  );
  assert.equal(refused.headers.get("retry-after"), "58");
  f.at(118.999);
  assert.equal((await f.send(nextEvent())).headers.get("retry-after"), "1");
  // The refusals added no charge, so the deadline is still 119 s.
  f.at(119);
  assert.equal((await f.send(nextEvent())).status, 201);
});

test("1: distinct keys on one network share the network limit", async () => {
  const f = fixture({ minute: 30, day: null });
  f.at(0);
  for (let i = 0; i < 30; i++)
    assert.equal((await f.send(nextEvent(i + 1))).status, 201);
  const body = await limitBody(await f.send(nextEvent(99)));
  assert.match(body.message, /^This network reached the limit of 30/);
});

test("1: one key across distinct networks shares the key limit", async () => {
  const f = fixture({ minute: 30, day: null });
  f.at(0);
  for (let i = 0; i < 15; i++)
    assert.equal((await f.send(nextEvent(7), "198.51.100.1")).status, 201);
  for (let i = 0; i < 15; i++)
    assert.equal((await f.send(nextEvent(7), "198.51.100.2")).status, 201);
  const body = await limitBody(await f.send(nextEvent(7), "198.51.100.3"));
  assert.equal(
    body.message,
    "This key reached the limit of 30 records each minute on this server. The browser sends the record again later.",
  );
  // The third network still has its own allowance for another key.
  assert.equal((await f.send(nextEvent(8), "198.51.100.3")).status, 201);
});

test("1: the empty network is one shared bucket", async () => {
  const f = fixture({ minute: 2, day: null });
  f.at(0);
  assert.equal((await f.send(nextEvent(), "")).status, 201);
  assert.equal((await f.send(nextEvent(), "")).status, 201);
  const body = await limitBody(await f.send(nextEvent(), ""));
  assert.match(body.message, /^This network/);
  // Another key on a named network has its own network and key allowance.
  assert.equal((await f.send(nextEvent(9), "198.51.100.7")).status, 201);
});

test("1: a listed origin exposes Retry-After", async () => {
  const objects = new Map<string, Uint8Array>();
  let clock = 0;
  const service = new DictionaryService(
    {
      get: async (hash) => objects.get(hash)?.slice() ?? null,
      put: async (hash, bytes) => {
        objects.set(hash, bytes.slice());
      },
    },
    new MemoryCoordinator(),
    {
      serverId: "write-rates",
      policyUrl: "https://example.invalid/policy",
      now: () => clock,
      elapsed: () => clock,
      writeRates: { minute: 1, day: null },
      corsOrigins: ["https://dict.example"],
    },
  );
  const send = () =>
    service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://dict.example",
        },
        body: JSON.stringify(nextEvent()),
      }),
      "198.51.100.1",
    );
  assert.equal((await send()).status, 201);
  const refused = await send();
  assert.equal(refused.status, 429);
  assert.equal(
    refused.headers.get("access-control-expose-headers"),
    "Retry-After",
  );
  assert.equal(
    refused.headers.get("access-control-allow-origin"),
    "https://dict.example",
  );
  clock = 60_000;
  assert.equal((await send()).status, 201);
});

test("2: the day window binds after 20 groups of 25 and expires at hour 24", async () => {
  const f = fixture({ minute: 30, day: 500 });
  for (let minute = 0; minute < 20; minute++) {
    f.at(minute * 60);
    for (let i = 0; i < 25; i++)
      assert.equal((await f.send(nextEvent())).status, 201);
  }
  f.at(20 * 60);
  const body = await limitBody(await f.send(nextEvent()));
  assert.equal(
    body.message,
    "This network reached the limit of 500 records each day on this server. The browser sends the record again later.",
  );
  // The first group was charged at 0 s, so it leaves at 86,400 s.
  assert.equal(
    (await f.send(nextEvent())).headers.get("retry-after"),
    String(86_400 - 20 * 60),
  );
  f.at(86_400);
  assert.equal((await f.send(nextEvent())).status, 201);
});

test("2: both windows bind together and the longer wait wins, ties to the day", async () => {
  const f = fixture({ minute: 2, day: 3 });
  f.at(0);
  assert.equal((await f.send(nextEvent())).status, 201);
  assert.equal((await f.send(nextEvent())).status, 201);
  // The minute binds first and gives the shorter wait.
  assert.equal((await f.send(nextEvent())).headers.get("retry-after"), "60");
  f.at(60);
  assert.equal((await f.send(nextEvent())).status, 201);
  const day = await limitBody(await f.send(nextEvent()));
  assert.match(day.message, /each day/);
  assert.equal(day.message.includes("3 records"), true);
  // At 60 s the minute wait is 60 s and the day wait is 86,340 s.
  f.at(86_340);
  const tie = await f.send(nextEvent());
  assert.equal(tie.status, 429);
  assert.match(((await tie.json()) as any).message, /each day/);
});

test("2: each window can be disabled on its own, and a restart clears charges", async () => {
  const dayOnly = fixture({ minute: null, day: 2 });
  dayOnly.at(0);
  assert.equal((await dayOnly.send(nextEvent())).status, 201);
  assert.equal((await dayOnly.send(nextEvent())).status, 201);
  assert.match(
    ((await (await dayOnly.send(nextEvent())).json()) as any).message,
    /each day/,
  );
  const minuteOnly = fixture({ minute: 2, day: null });
  minuteOnly.at(0);
  assert.equal((await minuteOnly.send(nextEvent())).status, 201);
  assert.equal((await minuteOnly.send(nextEvent())).status, 201);
  assert.match(
    ((await (await minuteOnly.send(nextEvent())).json()) as any).message,
    /each minute/,
  );
  minuteOnly.at(60);
  assert.equal((await minuteOnly.send(nextEvent())).status, 201);
  // A new process at the same instant holds no charges.
  const restarted = fixture({ minute: 2, day: 2 });
  restarted.at(60);
  assert.equal((await restarted.send(nextEvent())).status, 201);
  // Two disabled windows allocate no histories.
  const off = fixture({ minute: null, day: null });
  off.at(0);
  for (let i = 0; i < 5; i++)
    assert.equal((await off.send(nextEvent())).status, 201);
  assert.equal((off.service as any).writeRates, undefined);
});

test("3: an earlier network charge stands after a later failure or refusal", async () => {
  let policy = { writes: "open" as const, refusedKeys: new Set<string>(), refusedBodies: new Set<string>() };
  const f = fixture({ minute: 1, day: null }, () => policy);
  f.at(0);
  const broken = nextEvent(5);
  const signature = broken.envelope.signature;
  broken.envelope.signature =
    signature.slice(0, -2) + (signature.endsWith("AA") ? "BB" : "AA");
  const bad = await f.send(broken, "198.51.100.1");
  assert.ok(bad.status >= 400 && bad.status < 500, `got ${bad.status}`);
  // The network slot was spent before the signature check.
  assert.equal((await f.send(nextEvent(5), "198.51.100.1")).status, 429);
  // The same key is admitted from another network.
  assert.equal((await f.send(nextEvent(5), "198.51.100.2")).status, 201);
  const issuer = broken.envelope.header.issuer;
  policy = { writes: "open", refusedKeys: new Set([issuer]), refusedBodies: new Set<string>() };
  assert.equal((await f.send(nextEvent(5), "198.51.100.3")).status, 403);
  // That refusal spent the third network's slot, so another key there is limited.
  const other = await f.send(nextEvent(6), "198.51.100.3");
  assert.equal(other.status, 429);
  assert.match(((await other.json()) as any).message, /^This network/);
});

test("3: a bounded store refuses extra charges, keeps live ones and reclaims", () => {
  const rates = new WriteRates({ minute: 1, day: null }, 3);
  assert.equal(rates.take("network", "a", 0).kind, "ok");
  assert.equal(rates.take("network", "b", 0).kind, "ok");
  assert.equal(rates.take("key", "k", 0).kind, "ok");
  assert.equal(rates.take("network", "c", 0).kind, "capacity");
  // The live charges still bind their own scopes, and a refusal adds none.
  const limited = rates.take("network", "a", 0);
  assert.equal(limited.kind, "limit");
  assert.equal(rates.take("network", "c", 1000).kind, "capacity");
  // After the minute passes, the expired charges free the room.
  assert.equal(rates.take("network", "c", 60_000).kind, "ok");
  assert.equal(rates.take("network", "a", 60_000).kind, "ok");
});

test("3: idle identities are removed once their last charge expires", () => {
  const rates = new WriteRates({ minute: null, day: 5 }, 100);
  for (let i = 0; i < 20; i++) rates.take("network", `n${i}`, 0);
  assert.equal((rates as any).scopes.size, 20);
  rates.take("network", "fresh", 86_400_000);
  assert.equal((rates as any).scopes.size, 1);
  assert.equal((rates as any).order.length - (rates as any).head, 1);
});

test("3: two disabled windows allocate no history and enforce no capacity", async () => {
  const f = fixture({ minute: null, day: null });
  f.at(0);
  for (let i = 0; i < 5; i++)
    assert.equal((await f.send(nextEvent())).status, 201);
  assert.equal(
    (f.service as any).writeRates,
    undefined,
    "no rate store at all",
  );
  // The adapter passes the same shape when both settings are off.
  const g = fixture({ minute: null, day: null });
  assert.equal((g.service as any).writeRates, undefined);
});

test("3: a small capacity still binds when a window is on", () => {
  const rates = new WriteRates({ minute: 10, day: null }, 2);
  assert.equal(rates.take("network", "a", 0).kind, "ok");
  assert.equal(rates.take("network", "b", 0).kind, "ok");
  assert.equal(rates.take("network", "c", 0).kind, "capacity");
});

test("4: a wall-clock step back of an hour does not hold the window", async () => {
  let wall = 10_000_000;
  let elapsed = 0;
  const objects = new Map<string, Uint8Array>();
  const service = new DictionaryService(
    {
      get: async (hash) => objects.get(hash)?.slice() ?? null,
      put: async (hash, bytes) => {
        objects.set(hash, bytes.slice());
      },
    },
    new MemoryCoordinator(),
    {
      serverId: "clock-step",
      policyUrl: "https://example.invalid/policy",
      now: () => wall,
      elapsed: () => elapsed,
      writeRates: { minute: 3, day: null },
    },
  );
  const send = () =>
    service.fetch(
      new Request("http://localhost/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(nextEvent()),
      }),
      "198.51.100.1",
    );
  for (let i = 0; i < 3; i++) assert.equal((await send()).status, 201);
  assert.equal((await send()).status, 429);
  // The wall clock steps back an hour; elapsed time keeps going.
  wall -= 3_600_000;
  elapsed += 60_000;
  assert.equal(
    (await send()).status,
    201,
    "the window expired on elapsed time",
  );
});
