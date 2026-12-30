import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  createEvent,
  identityFromSeed,
  initializeCore,
  signHeader,
} from "../../../packages/core/src/index.ts";
import { corePath } from "./helpers.ts";

const snapshot = "sha256:" + "a".repeat(64);
const harness = "**/history-load-fixture";
test("an interrupted home history keeps a verified page and resumes at its cursor", async ({
  page,
}) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const seed = new Uint8Array(32).fill(71);
  const identity = identityFromSeed(seed);
  let previous: string[] = [];
  const events = Array.from({ length: 129 }, (_, n) => {
    const envelope = createEvent(
      seed,
      previous,
      n.toString(16).padStart(32, "0"),
      {
        kind: "judgment.set",
        target: "jve1:" + (n + 1).toString(16).padStart(64, "0"),
        value: "bless",
      },
      null,
    ).envelope;
    previous = [envelope.id];
    return envelope;
  });
  const sorted = [...events].sort((a, b) => (a.id < b.id ? -1 : 1));
  const cuts: (string | null)[] = [];
  let individual = 0;
  await page.route(harness, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Load history</title>",
    }),
  );
  await page.route(
    "**/api/v1/{identity-heads,events,identities}/**",
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.includes("/identity-heads/"))
        return route.fulfill({
          json: { identity, snapshot, heads: previous, next: null },
        });
      if (url.pathname.includes("/events/")) {
        individual++;
        const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
        return route.fulfill({ json: events.find((event) => event.id === id) });
      }
      const after = url.searchParams.get("after");
      cuts.push(after);
      if (cuts.length === 2) return route.abort();
      const remaining = sorted.filter((event) => !after || event.id > after);
      const envelopes = remaining.slice(0, 128);
      return route.fulfill({
        json: {
          identity,
          snapshot,
          history: "accepted",
          envelopes,
          next:
            remaining.length > envelopes.length ? envelopes.at(-1)!.id : null,
        },
      });
    },
  );
  const read = () =>
    page.evaluate(
      async ({ corePath, identity }) => {
        const core = await import(corePath);
        await core.initializeCore();
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { loadOwnHistory } = await import(String("/src/data/history.ts"));
        const store = new LocalStore();
        const history = await loadOwnHistory(store, identity).catch(() => null);
        return {
          saved: (await store.list("ownhistory")).length,
          frontier: history?.frontier ?? null,
        };
      },
      { corePath, identity },
    );
  await page.goto("/history-load-fixture");
  expect(await read()).toEqual({ saved: 128, frontier: null });
  await page.reload();
  expect(await read()).toEqual({ saved: 129, frontier: previous });
  expect(individual).toBe(0);
  expect(cuts).toEqual([null, sorted[127].id, sorted[127].id]);
});

const secondSnapshot = "sha256:" + "b".repeat(64);
const target = (n: number) => "jve1:" + n.toString(16).padStart(64, "0");
const nonce = (n: number) => n.toString(16).padStart(32, "0");
const ordered = (a: { id: string }, b: { id: string }) =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

test("reload keeps half of a slow load, then finds an expired snapshot's new branch below the cursor", async ({
  page,
}) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const seed = new Uint8Array(32).fill(83);
  const identity = identityFromSeed(seed);
  const events: any[] = [];
  for (let i = 0; i < 3000; i++)
    events.push(
      createEvent(
        seed,
        i ? [events[i - 1].id] : [],
        nonce(i),
        {
          kind: "judgment.set",
          target: target(i + 1),
          value: "bless",
        },
        null,
      ).envelope,
    );
  const ascending = [...events].sort(ordered);
  const halfway = ascending[12 * 128 - 1].id;
  let branch: any;
  for (let n = 3000; !branch || branch.id >= halfway; n++)
    branch = createEvent(
      seed,
      [events[0].id],
      nonce(n),
      {
        kind: "judgment.set",
        target: target(n + 1),
        value: "curse",
      },
      null,
    ).envelope;
  const heads = [events.at(-1).id, branch.id].sort();
  let expired = false;
  let served = 0;
  let simulated = 0;
  const singles: string[] = [];
  const cursors: (string | null)[] = [];
  await page.addInitScript(() => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + Number(sessionStorage.getItem("history-ms"));
  });
  await openHarness(page);
  await page.route(
    "**/api/v1/{identity-heads,events,identities}/**",
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.includes("/identity-heads/"))
        return route.fulfill({
          json: {
            identity,
            snapshot: expired ? secondSnapshot : snapshot,
            heads: expired ? heads : [events.at(-1).id],
            next: null,
          },
        });
      if (url.pathname.includes("/events/")) {
        const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
        singles.push(id);
        return route.fulfill({
          json: id === branch.id ? branch : events.find((e) => e.id === id),
        });
      }
      const after = url.searchParams.get("after");
      cursors.push(after);
      if (served === 12 && !expired) {
        expired = true;
        return route.abort();
      }
      if (expired && url.searchParams.get("snapshot") === snapshot)
        return route.fulfill({
          status: 410,
          json: { code: "snapshot_expired" },
        });
      const remaining = (
        expired ? [...ascending, branch].sort(ordered) : ascending
      ).filter((event) => !after || event.id > after);
      const envelopes = remaining.slice(0, 128);
      if (envelopes.length) {
        served++;
        simulated += 7500;
        await page.evaluate(
          (ms) => sessionStorage.setItem("history-ms", String(ms)),
          simulated,
        );
      }
      return route.fulfill({
        json: {
          identity,
          snapshot: expired ? secondSnapshot : snapshot,
          history: "accepted",
          envelopes,
          next:
            remaining.length > envelopes.length ? envelopes.at(-1)!.id : null,
        },
      });
    },
  );
  expect(await browserRead(page, identity)).toMatchObject({
    saved: 1536,
    frontier: null,
  });
  await page.reload();
  expect(await browserRead(page, identity)).toMatchObject({
    saved: 3001,
    frontier: heads,
  });
  expect(simulated).toBe(180000);
  expect(cursors.slice(12, 15)).toEqual([halfway, halfway, halfway]);
  expect(singles).toEqual([branch.id]);
  const sign = await browserSign(page, identity, 83, false);
  expect(sign.parents).toEqual(heads);
});

test("both offline signing paths in another tab stop before an unseen transfer", async ({
  page,
  context,
}) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const seed = new Uint8Array(32).fill(111);
  const identity = identityFromSeed(seed);
  const events: any[] = [];
  for (let i = 0; i < 128; i++)
    events.push(
      createEvent(
        seed,
        i ? [events[i - 1].id] : [],
        nonce(i),
        {
          kind: "judgment.set",
          target: target(i + 1),
          value: "bless",
        },
        null,
      ).envelope,
    );
  const transfer = createEvent(
    seed,
    [events.at(-1).id],
    nonce(255),
    {
      kind: "identity.transfer",
      successor: identityFromSeed(new Uint8Array(32).fill(112)),
    },
    null,
  ).envelope;
  const sorted = [...events, transfer].sort(ordered);
  expect(sorted.at(-1).id).toBe(transfer.id);
  await openHarness(page);
  await page.route(
    "**/api/v1/{identity-heads,events,identities}/**",
    (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.includes("/identity-heads/"))
        return route.fulfill({
          json: { identity, snapshot, heads: [transfer.id], next: null },
        });
      if (url.pathname.includes("/events/") || url.searchParams.has("after"))
        return route.abort();
      return route.fulfill({
        json: {
          identity,
          snapshot,
          history: "accepted",
          envelopes: sorted.slice(0, 128),
          next: sorted[127].id,
        },
      });
    },
  );
  expect(await browserRead(page, identity)).toMatchObject({
    saved: 128,
    frontier: null,
  });
  const other = await context.newPage();
  await openHarness(other);
  await other.route("**/api/v1/**", (route) => route.abort());
  for (const offline of [true, false]) {
    const outcome = await browserSign(other, identity, 111, offline);
    expect(outcome).toMatchObject({ signatures: 0, queued: 0 });
    expect(outcome.error).toContain("Finish loading your signing history");
  }
});

test("absent, missing, unverified, and unsaved history stay distinct", async ({
  page,
}) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  await openHarness(page);
  const modes = [
    "absent",
    "missing parent",
    "bad signature",
    "foreign record",
    "foreign head",
    "wrong history mode",
    "invalid action",
    "quota",
    "rediscovery",
  ] as const;
  for (const [n, mode] of modes.entries()) {
    const fill = 122 + n;
    const seed = new Uint8Array(32).fill(fill);
    const identity = identityFromSeed(seed);
    const original = createEvent(
      (mode === "foreign record" || mode === "foreign head") ? new Uint8Array(32).fill(140) : seed,
      mode === "missing parent" ? [target(9000)] : [],
      nonce(1),
      {
        kind: "judgment.set",
        target: target(1),
        value: "bless",
      },
      null,
    );
    // An envelope can use all 32 JSON levels before it is wrapped in a page.
    let invalidSuccessor: unknown = false;
    for (let depth = 0; depth < 29; depth++) invalidSuccessor = [invalidSuccessor];
    const envelope =
      mode === "bad signature"
        ? {
            ...original.envelope,
            signature: "A" + original.envelope.signature.slice(1),
          }
        : mode === "invalid action"
          ? signHeader(seed, {
              ...original.envelope.header,
              action: { kind: "identity.transfer", successor: invalidSuccessor },
            })
          : original.envelope;
    await page.route(
      "**/api/v1/{identity-heads,events,identities}/**",
      (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.includes("/identity-heads/"))
          return route.fulfill({
            json: {
              identity,
              snapshot,
              heads: mode === "absent" ? [] : [envelope.id],
              next: null,
            },
          });
        if (url.pathname.includes("/events/"))
          return mode === "foreign head" ? route.fulfill({ json: envelope }) : route.fulfill({
            status: 404,
            json: { code: "missing", message: "The parent record is missing." },
          });
        return route.fulfill({
          json: {
            identity,
            snapshot,
            history: mode === "wrong history mode" ? "evaluated" : "accepted",
            envelopes: mode === "foreign head" ? [] : [envelope],
            next: null,
          },
        });
      },
    );
    if (mode === "rediscovery")
      await page.evaluate(
        async ({ identity, original }) => {
          const { LocalStore } = await import(String("/src/data/store.ts"));
          const store = new LocalStore();
          await store.queueGroup([
            {
              id: original.envelope.id,
              identity,
              transport: JSON.stringify(original),
              stopped: true,
              peers: {},
              group: "discard",
              order: 0,
              signedAt: Date.now(),
            },
          ]);
          await store.discardOutbox(original.envelope.id);
        },
        { identity, original },
      );
    const outcome = await browserRead(page, identity, mode === "quota");
    if (mode === "absent")
      expect(outcome).toMatchObject({ saved: 0, frontier: [], pending: false });
    if (mode === "missing parent") {
      expect(outcome).toMatchObject({
        saved: 1,
        frontier: null,
        pending: true,
      });
      expect(outcome.error).toContain("parent record is missing");
    }
    if (mode === "bad signature" || mode === "foreign record" || mode === "quota")
      expect(outcome).toMatchObject({
        saved: 0,
        frontier: null,
        pending: true,
      });
    if (mode === "foreign record" || mode === "wrong history mode")
      expect(outcome.error).toContain("The server sent an invalid page");
    if (mode === "foreign head") expect(outcome.error).toContain("signed record for another key");
    if (mode === "invalid action")
      expect(outcome).toMatchObject({
        saved: 1,
        frontier: [envelope.id],
        invalid: [envelope.id],
      });
    if (mode === "rediscovery")
      expect(outcome).toMatchObject({
        saved: 1,
        frontier: [envelope.id],
        pending: false,
        rediscovered: [envelope.id],
      });
    await page.unroute("**/api/v1/{identity-heads,events,identities}/**");
  }
});

async function openHarness(page: Page) {
  await page.route(harness, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>Load history</title>",
    }),
  );
  await page.goto("/history-load-fixture");
}
async function browserRead(
  page: Page,
  identity: string,
  quota: boolean | "complete" = false,
) {
  return page.evaluate(
    async ({ corePath, identity, quota }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { LocalStore, ownLoadKey } = await import(
        String("/src/data/store.ts")
      );
      const { loadOwnHistory } = await import(String("/src/data/history.ts"));
      const store = new LocalStore();
      const put = IDBObjectStore.prototype.put;
      if (quota)
        IDBObjectStore.prototype.put = function (value, key) {
          if (
            quota === "complete"
              ? this.name === "keys" &&
                key === ownLoadKey(identity) &&
                value.complete &&
                !value.pending
              : this.name === "ownhistory"
          )
            throw new DOMException("Full disk", "QuotaExceededError");
          return put.call(this, value, key);
        };
      let frontier = null;
      let error;
      let invalid: string[] = [];
      try {
        const result = await loadOwnHistory(store, identity);
        frontier = result.frontier;
        invalid = [...(result.invalidActions ?? [])];
      } catch (failure) {
        error = String(failure);
      } finally {
        IDBObjectStore.prototype.put = put;
      }
      const saved = (await store.list("ownhistory")).filter(
        (event: { header: { issuer: string } }) =>
          event.header.issuer === identity,
      ).length;
      return {
        frontier,
        error,
        saved,
        invalid,
        pending: !!(
          await store.get(
            "keys",
            ownLoadKey?.(identity) ?? `own-load:${identity}`,
          )
        )?.pending,
        rediscovered: await store.takeOwnRediscoveries(identity),
      };
    },
    { corePath, identity, quota },
  );
}
async function browserSign(
  page: Page,
  identity: string,
  fill: number,
  offline: boolean,
  hold = false,
) {
  return page.evaluate(
    async ({ corePath, identity, fill, offline, hold }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { Signer } = await import(String("/src/app/actions.ts"));
      const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
      const pkcs8 = Uint8Array.from([
        48,
        46,
        2,
        1,
        0,
        48,
        5,
        6,
        3,
        43,
        101,
        112,
        4,
        34,
        4,
        32,
        ...new Uint8Array(32).fill(fill),
      ]);
      const workingKey = await crypto.subtle.importKey(
        "pkcs8",
        pkcs8,
        "Ed25519",
        false,
        ["sign"],
      );
      const store = new LocalStore();
      const session = {
        backup: { identity },
        workingKey,
        storageAvailable: true,
        preferences: { peers: [] },
        signingDisabled: async () => null,
        touch() {},
        store,
      };
      const signer = new Signer(
        session,
        new DeliveryEngine(store),
        () => offline,
      );
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      let signatures = 0;
      crypto.subtle.sign = (...args) => {
        signatures++;
        return sign(...args);
      };
      let parents: string[] | undefined;
      let error;
      try {
        const group = await signer.sign([
          {
            action: {
              kind: "judgment.set",
              target: "jve1:" + "2".repeat(64),
              value: "bless",
            },
            body: null,
            checkHistory: hold
              ? () =>
                  new Promise<void>((resolve) => {
                    (window as any).releaseChoice = resolve;
                  })
              : undefined,
          },
        ]);
        parents = JSON.parse(group.items[0].transport).envelope.header.previous;
        group.action.release();
      } catch (failure) {
        error = String(failure);
      } finally {
        crypto.subtle.sign = sign;
      }
      return {
        parents,
        error,
        signatures,
        queued: (await store.list("outbox")).length,
      };
    },
    { corePath, identity, fill, offline, hold },
  );
}

for (const leave of [false, true]) {
  test(leave ? "leaving handover leaves no signing history notice" : "the history notice shows progress and a retry after a stopped page", async ({
    page,
    browserName,
  }) => {
    await initializeCore(
      await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
    );
    const seed = new Uint8Array(32).fill(91);
    const identity = identityFromSeed(seed);
    const parent = createEvent(
      seed,
      [],
      nonce(1),
      { kind: "judgment.set", value: "bless", target: target(1) },
      null,
    ).envelope;
    const child = createEvent(
      seed,
      [parent.id],
      nonce(2),
      { kind: "judgment.set", value: "bless", target: target(2) },
      null,
    ).envelope;
    const [first, last] = [parent, child].sort(ordered);
    await openHarness(page);
    await page.evaluate(async (identity) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().put("keys", "selected", {
        format: "jbovlacku-key-backup",
        version: 1,
        identity,
        jwe: "fixture",
      });
    }, identity);
    let fail = true;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/v1/identity-heads/**", (route) =>
      route.fulfill({
        json: { snapshot, identity, heads: [child.id], next: null },
      }),
    );
    await page.route("**/api/v1/identities/**/activity?**", async (route) => {
      const after = new URL(route.request().url()).searchParams.get("after");
      if (after && fail) {
        await hold;
        return route.abort();
      }
      return route.fulfill({
        json: {
          identity,
          snapshot,
          history: "accepted",
          envelopes: after ? [last] : [first],
          next: after ? null : first.id,
        },
      });
    });
    const secondPage = page.waitForRequest((request) =>
      request.url().includes("/activity?") && new URL(request.url()).searchParams.has("after"),
    );
    await page.goto(leave ? "/identity/transfer" : "/trust");
    await secondPage;
    const notice = page.getByRole("region", { name: "Signing history" });
    const capture = async (state: string) => {
      if (leave || !process.env.JVC_HISTORY_SCREENSHOTS || browserName !== "chromium")
        return;
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await page.screenshot({
          path: `${process.env.JVC_HISTORY_SCREENSHOTS}/history-${state}-${width}.png`,
        });
      }
    };
    if (leave) {
      await expect(page.locator("main")).toContainText("Saved 1 record.");
      await expect(notice).toBeHidden();
      await page.getByRole("link", { name: "About", exact: true }).click();
      release();
      await expect(notice).toBeHidden();
      return;
    }
    await expect(notice).toContainText(
      "Loading your signing history. Saved 1 record.",
    );
    await capture("running");
    release();
    await expect(notice).toContainText("History load stopped. Saved 1 record.");
    await expect(notice).toContainText(
      "Signing waits until your history is ready.",
    );
    if (!leave)
      await expect(page.getByText("Your public choices are unknown", { exact: false }).first()).toBeVisible();
    await capture("stopped");
    fail = false;
    await notice.getByRole("button", { name: "Retry" }).click();
    await expect(notice).toBeHidden();
    if (!leave)
      await expect(page.getByText("Nobody yet.", { exact: false }).first()).toBeVisible();
  });
}

test("one timed out page halves its request limit and a stalled single record stops", async ({
  page,
}) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const seed = new Uint8Array(32).fill(95);
  const identity = identityFromSeed(seed);
  const envelope = createEvent(
    seed,
    [],
    nonce(1),
    { kind: "judgment.set", target: target(1), value: "bless" },
    null,
  ).envelope;
  await openHarness(page);
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({
      json: { identity, snapshot, heads: [envelope.id], next: null },
    }),
  );
  await page.evaluate(() => {
    const actualFetch = window.fetch;
    (window as any).usedLimits = [];
    window.fetch = (input, options) => {
      const url = new URL(String(input), location.origin);
      if (url.searchParams.get("envelopes") !== "1")
        return actualFetch(input, options);
      (window as any).usedLimits.push(Number(url.searchParams.get("limit")));
      return Promise.reject(
        new DOMException("Simulated 20-second timeout", "TimeoutError"),
      );
    };
  });
  const outcome = await browserRead(page, identity);
  expect(outcome).toMatchObject({ saved: 0, frontier: null, pending: true });
  expect(outcome.error).toContain("did not answer in time");
  expect(await page.evaluate(() => (window as any).usedLimits)).toEqual([
    128, 64, 32, 16, 8, 4, 2, 1,
  ]);
});

test("a previously prepared choice cannot sign after another tab starts an unfinished load", async ({
  page,
  context,
}) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const seed = new Uint8Array(32).fill(86);
  const identity = identityFromSeed(seed);
  const parent = createEvent(
    seed,
    [],
    nonce(1),
    { kind: "judgment.set", target: target(1), value: "bless" },
    null,
  ).envelope;
  const later = createEvent(
    seed,
    [parent.id],
    nonce(2),
    { kind: "judgment.set", target: target(2), value: "bless" },
    null,
  ).envelope;
  await openHarness(page);
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({
      json: { identity, snapshot, heads: [parent.id], next: null },
    }),
  );
  await page.route("**/api/v1/identities/**/activity?**", (route) =>
    route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [parent],
        next: null,
      },
    }),
  );
  expect(await browserRead(page, identity)).toMatchObject({
    frontier: [parent.id],
    pending: false,
  });
  const prepared = browserSign(page, identity, 86, true, true);
  await page.waitForFunction(
    () => typeof (window as any).releaseChoice === "function",
  );
  const other = await context.newPage();
  await openHarness(other);
  await other.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({
      json: {
        identity,
        snapshot: secondSnapshot,
        heads: [later.id],
        next: null,
      },
    }),
  );
  await other.route("**/api/v1/events/**", (route) => route.abort());
  const stopped = await browserRead(other, identity);
  expect(stopped).toMatchObject({ saved: 1, frontier: null, pending: true });
  await page.evaluate(() => (window as any).releaseChoice());
  expect(await prepared).toMatchObject({
    signatures: 0,
    queued: 0,
    error: expect.stringContaining("Finish loading"),
  });
});

test("a resumed load checks fresh heads even when its saved pages close the previous graph", async ({
  page,
}) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const seed = new Uint8Array(32).fill(75);
  const identity = identityFromSeed(seed);
  const parent = createEvent(
    seed,
    [],
    nonce(1),
    {
      kind: "judgment.set",
      target: target(1),
      value: "bless",
    },
    null,
  ).envelope;
  let branch = parent;
  for (let n = 2; branch.id >= parent.id; n++)
    branch = createEvent(
      seed,
      [],
      nonce(n),
      {
        kind: "judgment.set",
        target: target(n),
        value: "curse",
      },
      null,
    ).envelope;
  let restarted = false;
  let heads = 0;
  await openHarness(page);
  await page.route(
    "**/api/v1/{identity-heads,events,identities}/**",
    (route) => {
      const url = new URL(route.request().url());
      const pin = restarted ? secondSnapshot : snapshot;
      if (url.pathname.includes("/identity-heads/")) {
        heads++;
        return route.fulfill({
          json: {
            identity,
            snapshot: pin,
            heads: restarted ? [branch.id, parent.id] : [parent.id],
            next: null,
          },
        });
      }
      if (url.pathname.includes("/events/"))
        return route.fulfill({ json: branch });
      return route.fulfill({
        json: {
          identity,
          snapshot: pin,
          history: "accepted",
          envelopes: restarted ? [] : [parent],
          next: null,
        },
      });
    },
  );
  expect(await browserRead(page, identity, "complete")).toMatchObject({
    saved: 1,
    pending: true,
  });
  restarted = true;
  await page.reload();
  expect(await browserRead(page, identity)).toMatchObject({
    saved: 2,
    frontier: [branch.id, parent.id],
    pending: false,
  });
  expect(heads).toBe(2);
});

for (const scenario of ["conflict", "quota", "missing found", "missing still", "cached success", "cached failure", "leave", "overlap",
  "complete elsewhere", "cancel after commit", "first read", "first read with subscriber", "saved page record",
  "discard before heads arrive", "completion before heads arrive", "503 after known heads", "saved gap keeps notice", "discard during a home read"]) {
  test(`history interruption and refresh: ${scenario}`, async ({ page }) => {
    await openHarness(page);
    const result = await page.evaluate(async ({ corePath, scenario }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { LocalStore, ownLoadKey } = await import(String("/src/data/store.ts"));
      const { OwnState } = await import(String("/src/app/context.ts"));
      const { Signer } = await import(String("/src/app/actions.ts"));
      const seed = new Uint8Array(32).fill(71);
      const identity = core.identityFromSeed(seed);
      const action = (n: string) => ({ kind: "judgment.set", target: "jve1:" + n.repeat(64), value: "bless" });
      const a = core.createEvent(seed, [], "1".repeat(32), action("1"), null).envelope;
      const b = core.createEvent(seed, [a.id], "2".repeat(32), action("2"), null).envelope;
      const workingKey = await crypto.subtle.importKey("pkcs8", Uint8Array.from([
        48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32, ...seed,
      ]), "Ed25519", false, ["sign"]);
      const store = new LocalStore(scenario);
      const session = (store: any) => ({
        store, identity, storageAvailable: true, backup: { identity }, workingKey,
        subscribe() {}, preferences: { peers: [] }, signingDisabled: async () => null, touch() {},
      });
      let notice: any;
      let offlineView = false;
      const own = new OwnState(store, session(store), () => offlineView, (status: unknown) => { notice = status; });
      let fallback = false;
      const ownStore = store;
      const sign = (store: any, offline: boolean) =>
        new Signer(session(store), {
          holdAutomatic() { return { saved() {}, release() {} }; },
        }, () => offline, store !== ownStore ? undefined : {
          invalidate: () => own.invalidate(),
          load: (identity: string, options: { offline?: boolean; registers?: boolean }) => {
            fallback ||= !offline && !!options.offline;
            return own.load(identity, options);
          },
        })
          .sign([{ action: action("3"), body: null }], [])
          .then(() => true, () => false);
      const pin = (n: string) => "sha256:" + n.repeat(64);
      let latest = pin("1");
      const versions = new Map([[latest, [a]]]);
      const set = (n: string, rows: any[]) => { latest = pin(n); versions.set(latest, rows); };
      const fault = () => Response.json({ code: "busy", message: "Temporarily unavailable." }, { status: 503 });
      let down = false;
      let hold: ((signal: AbortSignal) => Promise<Response>) | undefined;
      let heads: string[] = [];
      let beforeHeads: (() => Promise<void>) | undefined;
      let requests = 0;
      window.fetch = async (input, options) => {
        requests++;
        const url = new URL(String(input), location.origin);
        const snapshot = url.searchParams.get("snapshot") ?? latest;
        const rows = versions.get(snapshot)!;
        if (down) return fault();
        if (url.pathname.includes("/identity-heads/")) {
          heads.push(snapshot);
          if (scenario.startsWith("first read") && heads.length > 1) return fault();
          await beforeHeads?.();
          const head = rows.at(-1).id;
          return Response.json({ identity, snapshot, next: scenario === "503 after known heads" && down ? head : null, heads: [head] });
        }
        if (hold) return hold(options!.signal!);
        if (url.pathname.includes("/events/")) {
          const record = rows.find((row) => url.pathname.endsWith(encodeURIComponent(row.id)));
          return record ? Response.json(record) : Response.json({ code: "missing", message: "Parent is missing." }, { status: 404 });
        }
        const after = url.searchParams.get("after") ?? "";
        return Response.json({
          identity, snapshot, history: "accepted", next: null,
          envelopes: rows.filter((row) => row.id > after).sort((a, b) => a.id < b.id ? -1 : 1),
        });
      };
      const read = (signal?: AbortSignal) => own.load(identity, { signal }).then(() => true, () => false);
      if (scenario.startsWith("missing")) {
        set("2", [b]);
        const before = await read();
        heads = [];
        set("3", scenario.endsWith("found") ? [a, b] : [b]);
        return { before, after: await read(), heads, notice };
      }
      if (scenario.startsWith("first read")) {
        if (scenario.endsWith("with subscriber"))
          own.subscribe(() => { void own.registers(); });
        const registers = await own.registers();
        return { requests, absent: !!registers?.complete && !registers.judgments.has(action("2").target) };
      }
      await own.registers();
      set("2", [a, b]);
      if (scenario === "discard during a home read") {
        const c = core.createEvent(seed, [a.id], "3".repeat(32), action("3"), null).envelope;
        await store.queueGroup([{
          id: c.id, identity, transport: JSON.stringify({ envelope: c, body: null }),
          group: c.id, order: 0, peers: {}, recipients: {}, stopped: true,
        }]);
        let requested!: () => void;
        const entered = new Promise<void>((resolve) => { requested = resolve; });
        hold = (signal) => {
          requested();
          return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        };
        own.invalidate();
        const interrupted = own.registers();
        await entered;
        await store.discardOutbox(c.id);
        hold = undefined;
        own.invalidate();
        const updated = await own.registers();
        await interrupted;
        return { complete: updated?.complete ?? false, notice };
      }
      if (scenario.endsWith("before heads arrive") || scenario === "503 after known heads") {
        const other = new LocalStore(scenario);
        if (scenario === "503 after known heads") latest = pin("1");
        if (scenario.startsWith("discard")) {
          await store.queueGroup([{
            id: b.id, identity, transport: JSON.stringify({ envelope: b, body: null }),
            group: b.id, order: 0, peers: {}, recipients: {}, stopped: true,
          }]);
        }
        beforeHeads = async () => {
          beforeHeads = undefined;
          if (scenario.startsWith("discard")) await other.discardOutbox(b.id);
          if (scenario.startsWith("completion")) {
            const { loadOwnHistory } = await import(String("/src/data/history.ts"));
            await loadOwnHistory(other, identity);
          }
          down = true;
        };
        const signed = await sign(store, false);
        const pending = !!(await store.get("keys", ownLoadKey(identity)))?.pending;
        const [item] = await store.list("outbox");
        return { signed, fallback, pending, parents: item && JSON.parse(item.transport).envelope.header.previous,
          expected: [scenario.startsWith("completion") ? b.id : a.id] };
      }
      if (scenario === "saved page record") {
        const c = core.createEvent(seed, [b.id], "3".repeat(32), action("3"), null).envelope;
        set("3", [a, b, c]);
        const save = store.saveOwnLoad.bind(store);
        let rewrites = 0;
        store.saveOwnLoad = async (...args: any[]) => {
          rewrites += args[3].filter((record: any) => record.id === a.id).length;
          return save(...args);
        };
        return { success: await read(), rewrites };
      }
      if (scenario === "complete elsewhere" || scenario === "cancel after commit" || scenario === "saved gap keeps notice") {
        const controller = new AbortController();
        if (scenario === "cancel after commit") {
          const save = store.saveOwnLoad.bind(store);
          store.saveOwnLoad = async (...args: any[]) => {
            const committed = await save(...args);
            if (args[4]?.includes(b.id)) controller.abort();
            return committed;
          };
        } else hold = async () => fault();
        const completed = await read(controller.signal);
        if (scenario === "complete elsewhere") {
          hold = undefined;
          const { loadOwnHistory } = await import(String("/src/data/history.ts"));
          await loadOwnHistory(new LocalStore(scenario), identity);
        }
        down = true;
        const saved = await store.get("heads", identity);
        const stopped = notice;
        offlineView = true;
        const signed = await sign(store, true);
        const registers = await own.registers();
        return { completed, saved, expected: [b.id], signed, stopped, notice,
          visibleChoice: registers?.judgments.get(action("2").target)?.value ?? null };
      }
      if (scenario === "conflict" || scenario === "quota") {
        const save = store.saveOwnLoad.bind(store);
        const put = IDBObjectStore.prototype.put;
        let competing = true;
        store.saveOwnLoad = async (...args: any[]) => {
          if (!down && args[2]?.observed.includes(b.id)) {
            if (scenario === "conflict") competing = await sign(new LocalStore(scenario), true);
            else IDBObjectStore.prototype.put = function (value, key) {
              if (key === ownLoadKey(identity) && value.pending)
                throw new DOMException("Full disk", "QuotaExceededError");
              return put.call(this, value, key);
            };
            down = true;
          }
          return save(...args);
        };
        const signed = await sign(store, false);
        IDBObjectStore.prototype.put = put;
        store.saveOwnLoad = save;
        if (scenario !== "quota") return { competing, signed, fallback };
        const later = await sign(store, true);
        const [item] = await store.list("outbox");
        down = false;
        const history = await own.load(identity, { signal: new AbortController().signal });
        return { signed, fallback, later, joined: history.frontier,
          expected: [b.id, item?.id].sort() };
      }
      if (scenario.startsWith("cached")) {
        let updates = 0;
        own.subscribe(() => { updates++; });
        if (scenario.endsWith("failure")) hold = async () => fault();
        const success = await read();
        const registers = await own.registers();
        return { success, complete: registers?.complete ?? false, judgment: registers?.judgments.has(action("2").target) ?? false, updates };
      }
      const first = new AbortController();
      const second = new AbortController();
      let calls = 0;
      let enter!: () => void;
      let entered = new Promise<void>((resolve) => { enter = resolve; });
      hold = (signal) => {
        calls++;
        enter();
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      };
      const readFirst = read(first.signal);
      await entered;
      let readSecond: Promise<boolean> | undefined;
      if (scenario === "overlap") {
        entered = new Promise<void>((resolve) => { enter = resolve; });
        readSecond = read(second.signal);
        await entered;
      }
      first.abort();
      await readFirst;
      const whileSecond = notice;
      second.abort();
      await readSecond;
      return { calls, whileSecond, notice };
    }, { corePath, scenario });
    if (scenario === "conflict")
      expect(result).toMatchObject({ competing: true, signed: false, fallback: false });
    else if (scenario === "quota")
      expect(result).toMatchObject({ signed: false, fallback: false, later: true, joined: result.expected });
    else if (scenario.startsWith("first read"))
      expect(result).toMatchObject({ requests: 2, absent: true });
    else if (scenario === "discard before heads arrive")
      expect(result).toMatchObject({ signed: false, fallback: false });
    else if (scenario === "completion before heads arrive" || scenario === "503 after known heads")
      expect(result).toMatchObject({ signed: true, fallback: true, pending: false, parents: result.expected });
    else if (scenario === "complete elsewhere" || scenario === "cancel after commit")
      expect(result).toMatchObject({ completed: false, saved: result.expected, signed: true,
        stopped: { cause: expect.any(String) }, notice: null, visibleChoice: "bless" });
    else if (scenario === "saved gap keeps notice")
      expect(result).toMatchObject({ completed: false, signed: false,
        notice: { saved: 1, cause: expect.any(String) }, visibleChoice: null });
    else if (scenario === "discard during a home read")
      expect(result).toMatchObject({ complete: true, notice: null });
    else if (scenario === "saved page record")
      expect(result).toMatchObject({ success: true, rewrites: 0 });
    else if (scenario.startsWith("missing"))
      expect(result).toMatchObject({ before: false, after: scenario.endsWith("found"), heads: ["sha256:" + "3".repeat(64)] });
    else if (scenario.startsWith("cached")) {
      const success = scenario.endsWith("success");
      expect(result).toMatchObject({ success, complete: success, judgment: success });
      expect(result.updates).toBeGreaterThan(0);
    } else {
      if (scenario === "overlap") {
        expect(result).toMatchObject({ calls: 2, whileSecond: { saved: 1 } });
        expect(result.whileSecond?.cause).toBeUndefined();
      }
      expect(result).toMatchObject({ notice: { saved: 1, cause: expect.any(String) } });
    }
  });
}

test("an interrupted chain waits for history in both offline signing paths", async ({ page }) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const fill = 71;
  const seed = new Uint8Array(32).fill(fill);
  const identity = identityFromSeed(seed);
  let parents: string[] = [];
  const chain = Array.from({ length: 389 }, (_, index) => {
    const n = index + 1;
    const { envelope } = createEvent(seed, parents, nonce(n), {
      kind: "judgment.set", target: target(n), value: "bless",
    }, null);
    parents = [envelope.id];
    return envelope;
  });
  const first = chain[0];
  const tip = chain.at(-1)!;
  let growing = false;
  let fail = true;
  const requests: string[] = [];
  await openHarness(page);
  await page.route("**/api/v1/{identity-heads,events,identities}/**", (route) => {
    const url = new URL(route.request().url());
    const pin = growing ? secondSnapshot : snapshot;
    if (url.pathname.includes("/identity-heads/")) {
      requests.push("heads");
      return route.fulfill({
        json: { snapshot: pin, identity, heads: [growing ? tip.id : first.id], next: null },
      });
    }
    if (url.pathname.includes("/events/")) {
      const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
      requests.push("record");
      return route.fulfill({ json: chain.find((record) => record.id === id) });
    }
    const after = url.searchParams.get("after") ?? "";
    if (after && fail) {
      requests.push("503");
      return route.fulfill({ status: 503, json: { code: "busy", message: "Temporarily unavailable." } });
    }
    requests.push("page");
    const rows = (growing ? chain : [first]).filter((row) => row.id > after).sort(ordered);
    const envelopes = rows.slice(0, 128);
    return route.fulfill({
      json: {
        identity, snapshot: pin, history: "accepted", envelopes,
        next: rows.length > 128 ? envelopes.at(-1)!.id : null,
      },
    });
  });
  expect(await browserRead(page, identity)).toMatchObject({ saved: 1, pending: false });
  growing = true;
  requests.length = 0;
  const automatic = await browserSign(page, identity, fill, false);
  expect(requests).toEqual(["heads", "record", "page", "503"]);
  const explicit = await browserSign(page, identity, fill, true);
  for (const outcome of [automatic, explicit])
    expect.soft(outcome).toMatchObject({
      error: expect.stringContaining("Finish loading your signing history"),
      signatures: 0, queued: 0,
    });
  const partial = await page.evaluate(async (identity) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { loadOwnHistory } = await import(String("/src/data/history.ts"));
    const store = new LocalStore();
    const history = await loadOwnHistory(store, identity, { offline: true });
    await store.put("keys", "selected", {
      format: "jbovlacku-key-backup", version: 1, identity, jwe: "fixture",
    });
    return { complete: history.complete, pending: history.pending, ends: history.frontier.length };
  }, identity);
  expect(partial).toMatchObject({ complete: false, pending: true });
  expect(partial.ends).toBeGreaterThan(64);
  await page.goto("/identity");
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  await page.getByRole("link", { name: "Start", exact: true }).click();
  const knownHistory = page.getByRole("region", { name: "Known history", exact: true });
  const handoverNotice = knownHistory.locator(".notice");
  await expect(handoverNotice).toContainText("This browser has not finished loading this key's history.");
  await expect(handoverNotice).not.toContainText("more than 64 branches");
  await expect(knownHistory).not.toContainText(/known heads|separate device branches/);
  await page.locator('header a[href="/identity"]').click();
  await page.getByRole("link", { name: /^Report / }).click();
  const compromiseNotice = page.locator("main .notice");
  await expect(compromiseNotice).toHaveText(
    'This browser has not finished loading this key\'s history. Clear "Sign from history saved in this browser only" on Your key and connect.',
  );
  await expect(compromiseNotice).not.toContainText(/missing|server/i);
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
  fail = false;
  expect(await browserRead(page, identity)).toMatchObject({
    saved: chain.length, frontier: [tip.id], pending: false,
  });
});

test("a complete history with 65 branches still gives the branch limit", async ({ page }) => {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const fill = 91;
  const seed = new Uint8Array(32).fill(fill);
  const identity = identityFromSeed(seed);
  const records = Array.from({ length: 65 }, (_, n) => createEvent(
    seed, [], nonce(n), { kind: "judgment.set", target: target(n + 1), value: "bless" }, null,
  ).envelope);
  await openHarness(page);
  await page.evaluate(async ({ corePath, identity, records }) => {
    const core = await import(corePath);
    await core.initializeCore();
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await (await import(String("/test/seed-own.ts"))).seedOwn(new LocalStore(), identity, records);
  }, { corePath, identity, records });
  expect(await browserSign(page, identity, fill, true)).toMatchObject({
    error: expect.stringContaining("Own history has more than 64 branches, which is the format limit for one record."),
    signatures: 0, queued: 0,
  });
});

async function seedSelectedHistory(
  page: Page,
  fill: number,
  count: number,
) {
  await initializeCore(
    await readFile("packages/core/generated/jvc_runtime_bg.wasm"),
  );
  const seed = new Uint8Array(32).fill(fill);
  const identity = identityFromSeed(seed);
  let previous: string[] = [];
  const records = Array.from({ length: count }, (_, index) => {
    const envelope = createEvent(
      seed,
      previous,
      nonce(index + 1),
      { kind: "judgment.set", value: "bless", target: target(index + 1) },
      null,
    ).envelope;
    previous = [envelope.id];
    return envelope;
  });
  const pages = [...records].sort(ordered);
  await openHarness(page);
  await page.evaluate(async (identity) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("keys", "selected", {
      format: "jbovlacku-key-backup",
      version: 1,
      identity,
      jwe: "fixture",
    });
  }, identity);
  return { seed, identity, head: previous[0], pages };
}

async function watchHistoryLayoutAndSpeech(page: Page) {
  await page.addInitScript(() => {
    const scope = window as any;
    scope.historyWatch = { shown: 0, live: [] as string[], tops: [] as number[] };
    const seen = new WeakMap<Element, string>();
    const sample = () => {
      const main = document.querySelector("main");
      if (main && main.childElementCount > 0) {
        const top = Math.round(main.getBoundingClientRect().top);
        const tops: number[] = scope.historyWatch.tops;
        if (tops[tops.length - 1] !== top) tops.push(top);
      }
      const notice = document.querySelector<HTMLElement>(
        'section[aria-label="Signing history"]',
      );
      if (notice && !notice.hidden && notice.getBoundingClientRect().height > 0)
        scope.historyWatch.shown++;
      for (const el of document.querySelectorAll("[aria-live]")) {
        const text = (el.textContent ?? "").trim();
        const prev = seen.get(el) ?? "";
        if (text !== prev) {
          seen.set(el, text);
          if (/(?:signing history|History load stopped)/i.test(text))
            scope.historyWatch.live.push(text);
        }
      }
    };
    new MutationObserver(sample).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "style", "class"],
    });
  });
}

test("a short signing-history read shows nothing and moves nothing", async ({
  page,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 96, 2);
  await watchHistoryLayoutAndSpeech(page);
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    const index = after ? pages.findIndex((item) => item.id === after) + 1 : 0;
    const item = pages[index];
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: item ? [item] : [],
        next: index + 1 < pages.length ? item.id : null,
      },
    });
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.goto("/trust");
  await expect(
    page.getByText("Nobody yet.", { exact: false }).first(),
  ).toBeVisible();
  await page.clock.runFor(1500);
  const watch = await page.evaluate(() => (window as any).historyWatch);
  expect(watch.shown).toBe(0);
  expect(watch.live).toEqual([]);
  expect(watch.tops).toHaveLength(1);
});

test("a long signing-history read waits one second, speaks once, and moves nothing", async ({
  page,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 97, 3);
  await watchHistoryLayoutAndSpeech(page);
  const releases: (() => void)[] = [];
  const holds = [0, 1].map(
    () => new Promise<void>((resolve) => releases.push(resolve)),
  );
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    const index = after ? pages.findIndex((item) => item.id === after) + 1 : 0;
    if (index === 1) await holds[0];
    if (index === 2) await holds[1];
    const item = pages[index];
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: item ? [item] : [],
        next: index + 1 < pages.length ? item.id : null,
      },
    });
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const secondPage = page.waitForRequest(
    (request) =>
      request.url().includes("/activity?") &&
      new URL(request.url()).searchParams.get("after") === pages[0].id,
  );
  await page.goto("/trust");
  await secondPage;
  const notice = page.getByRole("region", { name: "Signing history" });
  const radio = page.getByRole("radio", { name: "Mine: site view + my choices" });
  await expect(radio).toBeVisible();
  const radioTopBefore = (await radio.boundingBox())!.y;
  // At 999 ms the notice is still hidden; at 1000 ms it appears.
  await page.clock.runFor(999);
  await expect(notice).toBeHidden();
  await page.clock.runFor(1);
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(
    "Loading your signing history. Saved 1 record.",
  );
  expect(Math.abs((await radio.boundingBox())!.y - radioTopBefore)).toBeLessThanOrEqual(1);
  const thirdPage = page.waitForRequest(
    (request) =>
      request.url().includes("/activity?") &&
      new URL(request.url()).searchParams.get("after") === pages[1].id,
  );
  releases[0]();
  await thirdPage;
  await expect(notice).toContainText(
    "Loading your signing history. Saved 2 records.",
  );
  expect(Math.abs((await radio.boundingBox())!.y - radioTopBefore)).toBeLessThanOrEqual(1);
  const watchDuring = await page.evaluate(() => (window as any).historyWatch);
  expect(watchDuring.live).toHaveLength(1);
  releases[1]();
  await expect(notice).toBeHidden();
  await expect(
    page.getByText("Nobody yet.", { exact: false }).first(),
  ).toBeVisible();
  expect(Math.abs((await radio.boundingBox())!.y - radioTopBefore)).toBeLessThanOrEqual(1);
  const watchAfter = await page.evaluate(() => (window as any).historyWatch);
  expect(watchAfter.tops).toHaveLength(1);
});

test("a signing-history read that stops within one second shows its cause and Retry at once", async ({
  page,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 98, 2);
  await watchHistoryLayoutAndSpeech(page);
  let fail = true;
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    if (after && fail)
      return route.fulfill({
        status: 503,
        json: { code: "busy", message: "History server temporarily unavailable." },
      });
    const index = after ? 1 : 0;
    const item = pages[index];
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [item],
        next: index === 0 ? item.id : null,
      },
    });
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  await page.goto("/trust");
  const notice = page.getByRole("region", { name: "Signing history" });
  // Stopped notice appears at 0 ms while the browser clock is paused.
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("History load stopped. Saved 1 record.");
  await expect(notice).toContainText("History server temporarily unavailable.");
  await expect(notice.getByRole("button", { name: "Retry" })).toBeVisible();
  const watch = await page.evaluate(() => (window as any).historyWatch);
  expect(watch.tops).toHaveLength(1);
  expect(
    watch.live.some((line: string) =>
      line.includes("History server temporarily unavailable."),
    ),
  ).toBe(true);
  // Pressing Retry with the keyboard when it fails again keeps focus on Retry.
  const retryBtn = notice.getByRole("button", { name: "Retry" });
  await retryBtn.focus();
  await expect(retryBtn).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(notice).toContainText("History server temporarily unavailable.");
  await expect(retryBtn).toBeFocused();
  fail = false;
  await retryBtn.click();
  await expect(notice).toBeHidden();
  await expect(
    page.getByText("Nobody yet.", { exact: false }).first(),
  ).toBeVisible();
  await page.clock.runFor(1500);
  await expect(notice).toBeHidden();
  const watchAfter = await page.evaluate(() => (window as any).historyWatch);
  expect(watchAfter.tops).toHaveLength(1);
});

test("a press near the top of Trust succeeds while the signing-history notice comes and goes", async ({
  page,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 99, 2);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    if (after) await hold;
    const index = after ? 1 : 0;
    const item = pages[index];
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [item],
        next: index === 0 ? item.id : null,
      },
    });
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const secondPage = page.waitForRequest(
    (request) =>
      request.url().includes("/activity?") &&
      new URL(request.url()).searchParams.get("after") === pages[0].id,
  );
  await page.goto("/trust");
  await secondPage;
  const notice = page.getByRole("region", { name: "Signing history" });
  const radio = page.getByRole("radio", { name: "Mine: site view + my choices" });
  await expect(radio).toBeVisible();
  await expect(radio).not.toBeChecked();
  await page.clock.runFor(1000);
  await expect(notice).toBeVisible();
  const before = (await radio.boundingBox())!;
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.mouse.down();
  release();
  await expect(notice).toBeHidden();
  await page.mouse.up();
  await expect(radio).toBeChecked();
  const after = (await radio.boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
});

test("signing-history, rediscovered, and page-status notices coexist without covering each other or focus", async ({
  page,
  browserName,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 100, 3);
  let failAt = 1;
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    const index = after ? pages.findIndex((item) => item.id === after) + 1 : 0;
    if (index === failAt)
      return route.fulfill({
        status: 503,
        json: { code: "busy", message: "History server busy." },
      });
    const item = pages[index];
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [item],
        next: index + 1 < pages.length ? item.id : null,
      },
    });
  });
  await page.route(/\/api\/v1\/(?:manifest|words\/)/, (route) =>
    route.fulfill({
      status: 503,
      headers: { "retry-after": "30" },
      json: {
        code: "starting",
        message: "The server is starting. Try again soon.",
        event: null,
        field: null,
      },
    }),
  );
  await page.goto("/search?q=e&lang=en");
  const hits = page.locator("main article.hit");
  await expect(hits.nth(3)).toBeVisible();
  const historyNotice = page.getByRole("region", { name: "Signing history" });
  const pageNotice = page.getByRole("region", { name: "Page status" });
  await expect(historyNotice).toBeVisible();
  await expect(pageNotice).toContainText("The server is starting.");
  const box = async (target: ReturnType<Page["locator"]>) =>
    (await target.boundingBox())!;
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(async () => {
      const pBox = await box(pageNotice);
      const hBox = await box(historyNotice);
      expect(pBox.y + pBox.height).toBeLessThanOrEqual(hBox.y + 1);
    }).toPass({ timeout: 2000 });
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(overflow).toBe(false);
    if (process.env.JVC_HISTORY_SCREENSHOTS && browserName === "chromium") {
      await page.screenshot({
        path: `${process.env.JVC_HISTORY_SCREENSHOTS}/both-notices-${width}.png`,
      });
    }
    const lastLink = hits.last().locator(".hw");
    await lastLink.focus();
    await expect(async () => {
      const focused = await box(lastLink);
      const pBox = await box(pageNotice);
      const hBox = await box(historyNotice);
      expect(
        focused.y + focused.height <= pBox.y + 1 ||
          focused.y >= hBox.y + hBox.height,
      ).toBe(true);
    }).toPass({ timeout: 2000 });
  }
  // Trigger rediscovered notice via a real history retry while the page is in use.
  await page.evaluate(() => scrollTo(0, 0));
  const mainTopBefore = (await box(page.locator("main"))).y;
  await page.evaluate(
    async ({ identity, id }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().put("keys", `discarded:${id}`, {
        id,
        identity,
        discardedAt: "2026-12-29T00:00:00.000Z",
      });
    },
    { identity, id: pages[1].id },
  );
  failAt = 2;
  await historyNotice.getByRole("button", { name: "Retry" }).click();
  const recovered = page.getByRole("region", {
    name: "Rediscovered public record",
    exact: true,
  });
  await expect(recovered).toBeVisible();
  await expect(historyNotice).toContainText("Saved 2 records.");
  expect(
    Math.abs((await box(page.locator("main"))).y - mainTopBefore),
  ).toBeLessThanOrEqual(1);
  await expect(async () => {
    const pBox = await box(pageNotice);
    const hBox = await box(historyNotice);
    const rBox = await box(recovered);
    expect(pBox.y + pBox.height).toBeLessThanOrEqual(hBox.y + 1);
    expect(hBox.y + hBox.height).toBeLessThanOrEqual(rBox.y + 1);
  }).toPass({ timeout: 2000 });
  await recovered.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(recovered).toBeHidden();
  expect(
    Math.abs((await box(page.locator("main"))).y - mainTopBefore),
  ).toBeLessThanOrEqual(1);
  // In a low viewport (open phone keyboard), both notices stay static below main without overlapping.
  await page.setViewportSize({ width: 390, height: 240 });
  await expect(async () => {
    const mBox = await box(page.locator("main"));
    const pBox = await box(pageNotice);
    const hBox = await box(historyNotice);
    expect(mBox.y + mBox.height).toBeLessThanOrEqual(pBox.y + 1);
    expect(pBox.y + pBox.height).toBeLessThanOrEqual(hBox.y + 1);
  }).toPass({ timeout: 2000 });
});

test("three bottom notices keep half the viewport free, keep buttons reachable, and keep status on screen", async ({
  page,
  browserName,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 101, 2);
  await page.evaluate(
    async ({ identity, id }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().put("keys", `discarded:${id}`, {
        id,
        identity,
        discardedAt: "2026-12-29T00:00:00.000Z",
      });
    },
    { identity, id: pages[0].id },
  );
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    if (after)
      return route.fulfill({
        status: 503,
        json: { code: "busy", message: "History server busy." },
      });
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [pages[0]],
        next: pages[0].id,
      },
    });
  });
  await page.route(/\/api\/v1\/(?:manifest|words\/)/, (route) =>
    route.fulfill({
      status: 503,
      headers: { "retry-after": "30" },
      json: {
        code: "starting",
        message: "The server is starting. Try again soon.",
        event: null,
        field: null,
      },
    }),
  );
  await page.goto("/search?q=e&lang=en");
  const hits = page.locator("main article.hit");
  await expect(hits.nth(3)).toBeVisible();
  const recovered = page.getByRole("region", {
    name: "Rediscovered public record",
    exact: true,
  });
  const historyNotice = page.getByRole("region", { name: "Signing history" });
  const pageNotice = page.getByRole("region", { name: "Page status" });
  await expect(recovered).toBeVisible();
  await expect(historyNotice).toBeVisible();
  await expect(pageNotice).toContainText("The server is starting.");
  const statusToast = page.locator("#app > .status");
  await statusToast.evaluate((node) => {
    node.textContent = "The server is ready. This page reads again.";
  });
  const measureFixedStack = () =>
    page.evaluate(() => {
      const fixed = [
        ...document.querySelectorAll<HTMLElement>(".shell-notices, .page-status"),
      ].filter(
        (el) =>
          getComputedStyle(el).position === "fixed" &&
          el.getBoundingClientRect().height > 0,
      );
      const top = fixed.length
        ? Math.min(...fixed.map((el) => el.getBoundingClientRect().top))
        : innerHeight;
      const status = document.querySelector<HTMLElement>("#app > .status")!.getBoundingClientRect();
      return {
        fixedCount: fixed.length,
        freeTop: top,
        half: innerHeight / 2,
        statusTop: status.top,
        statusBottom: status.bottom,
        innerHeight,
        overflow:
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      };
    });
  const checkReachable = async (
    label: string,
    region: ReturnType<Page["getByRole"]>,
  ) => {
    const btn = region.getByRole("button", { name: label, exact: true });
    await btn.focus();
    await expect(btn).toBeFocused();
    await expect(async () => {
      const hit = await btn.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const cx = Math.min(Math.max(rect.left + rect.width / 2, 1), innerWidth - 1);
        const cy = Math.min(Math.max(rect.top + rect.height / 2, 1), innerHeight - 1);
        const topEl = document.elementFromPoint(cx, cy);
        return {
          inView:
            rect.top >= -1 &&
            rect.bottom <= innerHeight + 1 &&
            rect.height > 0,
          hit: Boolean(topEl && (topEl === el || el.contains(topEl))),
        };
      });
      expect(hit).toEqual({ inView: true, hit: true });
    }).toPass({ timeout: 2000 });
  };
  const doubledCss =
    "html { font-size: 32px } .page-status, .shell-notice, .status { font-size: 28px }";
  // 1) 390 x 844 with doubled text: at least half the window stays free, status stays on screen, every button reachable.
  await page.setViewportSize({ width: 390, height: 844 });
  const styleTag = await page.addStyleTag({ content: doubledCss });
  await expect(async () => {
    const m = await measureFixedStack();
    expect(m.freeTop).toBeGreaterThanOrEqual(m.half - 1);
    expect(m.statusTop).toBeGreaterThanOrEqual(0);
    expect(m.statusBottom).toBeLessThanOrEqual(m.freeTop + 1);
    expect(m.overflow).toBe(false);
  }).toPass({ timeout: 2000 });
  if (process.env.JVC_HISTORY_SCREENSHOTS && browserName === "chromium") {
    await page.screenshot({
      path: `${process.env.JVC_HISTORY_SCREENSHOTS}/three-notices-390x844-doubled.png`,
    });
  }
  await checkReachable("Dismiss", recovered);
  await checkReachable("Retry", historyNotice);
  await checkReachable("Retry reading", pageNotice);
  await checkReachable("Close notice", pageNotice);

  // 2) 390 x 400 with doubled text (open keyboard + doubled text).
  await page.setViewportSize({ width: 390, height: 400 });
  await page.evaluate(() => {
    document.querySelector(".shell-notices")!.scrollTop = 0;
  });
  await expect(async () => {
    const m = await measureFixedStack();
    expect(m.freeTop).toBeGreaterThanOrEqual(m.half - 1);
    expect(m.statusTop).toBeGreaterThanOrEqual(0);
    expect(m.statusBottom).toBeLessThanOrEqual(m.freeTop + 1);
    expect(m.overflow).toBe(false);
  }).toPass({ timeout: 2000 });
  if (process.env.JVC_HISTORY_SCREENSHOTS && browserName === "chromium") {
    await page.screenshot({
      path: `${process.env.JVC_HISTORY_SCREENSHOTS}/three-notices-390x400.png`,
    });
  }
  await checkReachable("Dismiss", recovered);
  await checkReachable("Retry", historyNotice);
  await checkReachable("Close notice", pageNotice);
  await styleTag.evaluate((node) => node.parentNode?.removeChild(node));

  // 3) 195 x 350 (browser 200% zoom).
  await page.setViewportSize({ width: 195, height: 350 });
  await expect(async () => {
    const m = await measureFixedStack();
    expect(m.freeTop).toBeGreaterThanOrEqual(m.half - 1);
    expect(m.statusTop).toBeGreaterThanOrEqual(0);
    expect(m.statusBottom).toBeLessThanOrEqual(m.freeTop + 1);
    expect(m.overflow).toBe(false);
  }).toPass({ timeout: 2000 });
  await checkReachable("Dismiss", recovered);
  await checkReachable("Retry", historyNotice);
  await checkReachable("Close notice", pageNotice);

  // 4) 390 x 240 (open keyboard, too low for fixed notices): notices stand in flow, zero reserved padding, status on screen.
  await page.setViewportSize({ width: 390, height: 240 });
  await expect(async () => {
    const state = await page.evaluate(() => {
      const notices = document.querySelector<HTMLElement>(".shell-notices")!;
      const appStyle = getComputedStyle(document.querySelector("#app")!);
      const htmlStyle = getComputedStyle(document.documentElement);
      const status = document
        .querySelector<HTMLElement>("#app > .status")!
        .getBoundingClientRect();
      return {
        position: getComputedStyle(notices).position,
        appPad: parseFloat(appStyle.paddingBottom) || 0,
        scrollPad: parseFloat(htmlStyle.scrollPaddingBottom) || 0,
        statusTop: status.top,
        statusBottom: status.bottom,
        innerHeight,
      };
    });
    expect(state.position).toBe("static");
    expect(state.appPad).toBe(0);
    expect(state.scrollPad).toBe(0);
    expect(state.statusTop).toBeGreaterThanOrEqual(0);
    expect(state.statusBottom).toBeLessThanOrEqual(state.innerHeight + 1);
  }).toPass({ timeout: 2000 });

  // 5) 1280 x 800 (desktop).
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(async () => {
    const m = await measureFixedStack();
    expect(m.freeTop).toBeGreaterThanOrEqual(m.half - 1);
    expect(m.statusTop).toBeGreaterThanOrEqual(0);
    expect(m.statusBottom).toBeLessThanOrEqual(m.freeTop + 1);
    expect(m.overflow).toBe(false);
  }).toPass({ timeout: 2000 });
  if (process.env.JVC_HISTORY_SCREENSHOTS && browserName === "chromium") {
    await page.screenshot({
      path: `${process.env.JVC_HISTORY_SCREENSHOTS}/three-notices-1280.png`,
    });
  }
});

test("shrinking or hiding a bottom notice or changing root style never scrolls the page", async ({
  page,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 102, 2);
  let fail = true;
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    if (after && fail)
      return route.fulfill({
        status: 503,
        json: { code: "busy", message: "History server busy." },
      });
    const index = after ? 1 : 0;
    const item = pages[index];
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [item],
        next: index === 0 ? item.id : null,
      },
    });
  });
  await page.route(/\/api\/v1\/(?:manifest|words\/)/, (route) =>
    route.fulfill({
      status: 503,
      headers: { "retry-after": "30" },
      json: {
        code: "starting",
        message: "The server is starting. Try again soon.",
        event: null,
        field: null,
      },
    }),
  );
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto("/search?q=e&lang=en");
  const hits = page.locator("main article.hit");
  await expect(hits.nth(3)).toBeVisible();
  const historyNotice = page.getByRole("region", { name: "Signing history" });
  const pageNotice = page.getByRole("region", { name: "Page status" });
  await expect(historyNotice).toBeVisible();
  await expect(pageNotice).toContainText("The server is starting.");
  // Focus a link lower in main, then scroll back to the top while keeping focus there.
  await hits.last().locator(".hw").focus();
  await page.evaluate(() => scrollTo(0, 0));
  expect(await page.evaluate(() => scrollY)).toBe(0);
  // Changing another root style property (like overflowAnchor from page update) must not scroll.
  await page.evaluate(async () => {
    document.documentElement.style.overflowAnchor = "none";
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  expect(await page.evaluate(() => scrollY)).toBe(0);
  // Shrinking the bottom notices (closing page status) must not scroll.
  await page.evaluate(() => {
    const close = document.querySelector<HTMLButtonElement>(
      '.page-status button:last-of-type',
    );
    close?.click();
  });
  await expect(pageNotice).toHaveCount(0);
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  expect(await page.evaluate(() => scrollY)).toBe(0);
  // Hiding the remaining signing-history notice must not scroll.
  fail = false;
  await page.evaluate(() => {
    const retry = document.querySelector<HTMLButtonElement>(
      'section[aria-label="Signing history"] button',
    );
    retry?.click();
  });
  await expect(historyNotice).toBeHidden();
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

for (const doubled of [false, true]) {
  test(
    doubled
      ? "shrinking the window with doubled text keeps the focused input above fixed notices"
      : "shrinking the window keeps the focused input above fixed notices and growing does not scroll",
    async ({ page }) => {
      const { identity, head, pages } = await seedSelectedHistory(
        page,
        doubled ? 104 : 103,
        2,
      );
      await page.route("**/api/v1/identity-heads/**", (route) =>
        route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
      );
      await page.route("**/api/v1/identities/**/activity?**", async (route) => {
        const after = new URL(route.request().url()).searchParams.get("after");
        if (after)
          return route.fulfill({
            status: 503,
            json: { code: "busy", message: "History server busy." },
          });
        return route.fulfill({
          json: {
            identity,
            snapshot,
            history: "accepted",
            envelopes: [pages[0]],
            next: pages[0].id,
          },
        });
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/trust");
      const historyNotice = page.getByRole("region", { name: "Signing history" });
      await expect(historyNotice).toBeVisible();
      if (doubled) {
        await page.addStyleTag({
          content:
            "html { font-size: 32px } .page-status, .shell-notice, .status { font-size: 28px }",
        });
      }
      const field = page.getByRole("textbox", { name: "Signed view event ID" });
      await field.focus();
      await expect(field).toBeFocused();
      const uncovered = async () => {
        const state = await field.evaluate((el) => {
          const input = el.getBoundingClientRect();
          const bar = document
            .querySelector<HTMLElement>(".shell-notices")!
            .getBoundingClientRect();
          return {
            top: input.top,
            bottom: input.bottom,
            barTop: bar.top,
          };
        });
        expect(state.top).toBeGreaterThanOrEqual(-1);
        expect(state.bottom).toBeLessThanOrEqual(state.barTop + 1);
      };
      await expect(uncovered).toPass({ timeout: 2000 });
      // Shrink the window so the fixed notices move upward over the focused field.
      await page.setViewportSize({ width: 390, height: doubled ? 400 : 440 });
      await expect(uncovered).toPass({ timeout: 2000 });
      // Growing the window back must not scroll the page.
      if (!doubled) {
        const scrollBeforeGrow = await page.evaluate(() => scrollY);
        expect(scrollBeforeGrow).toBeGreaterThan(0);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        expect(await page.evaluate(() => scrollY)).toBe(scrollBeforeGrow);
      }
    },
  );
}

for (const place of ["bottom", "top"] as const) {
  test(`hiding a bottom notice keeps the footer link still at the ${place} of the page so a press works`, async ({
    page,
  }) => {
    const { identity, head, pages } = await seedSelectedHistory(
      page,
      place === "bottom" ? 105 : 106,
      2,
    );
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/v1/identity-heads/**", (route) =>
      route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
    );
    await page.route("**/api/v1/identities/**/activity?**", async (route) => {
      const after = new URL(route.request().url()).searchParams.get("after");
      if (after) await hold;
      const index = after ? 1 : 0;
      const item = pages[index];
      return route.fulfill({
        json: {
          identity,
          snapshot,
          history: "accepted",
          envelopes: [item],
          next: index === 0 ? item.id : null,
        },
      });
    });
    await page.setViewportSize(
      place === "bottom" ? { width: 390, height: 844 } : { width: 1280, height: 1050 },
    );
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 1000);
    const secondPage = page.waitForRequest(
      (request) =>
        request.url().includes("/activity?") &&
        new URL(request.url()).searchParams.get("after") === pages[0].id,
    );
    await page.goto("/trust");
    await secondPage;
    const notice = page.getByRole("region", { name: "Signing history" });
    await page.clock.runFor(1000);
    await expect(notice).toBeVisible();
    await page.clock.resume();
    await page.getByRole("link", { name: "About", exact: true }).click();
    await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Source and notices" }),
    ).toBeVisible();
    if (place === "bottom") {
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    } else {
      await page.evaluate(() => scrollTo(0, 0));
    }
    const recentLink = page.locator("footer").getByRole("link", { name: "Recent", exact: true });
    const before = (await recentLink.boundingBox())!;
    const scrollBefore = await page.evaluate(() => scrollY);
    if (place === "bottom") expect(scrollBefore).toBeGreaterThan(0);
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await page.mouse.down();
    release();
    await expect(notice).toBeHidden();
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    const after = (await recentLink.boundingBox())!;
    const scrollAfter = await page.evaluate(() => scrollY);
    expect(Math.abs(after.y - before.y)).toBeLessThanOrEqual(1);
    expect(scrollAfter).toBe(scrollBefore);
    await page.mouse.up();
    await expect(page).toHaveURL(/\/recent$/);
    // Next page starts with zero reserved bottom padding when no notice is visible.
    const nextPad = await page.evaluate(
      () => parseFloat(getComputedStyle(document.querySelector("#app")!).paddingBottom) || 0,
    );
    expect(nextPad).toBe(0);
  });
}

test("focused buttons inside the bottom notice container stay visible when notices arrive above them or the window shrinks", async ({
  page,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 107, 2);
  // Seed a discarded marker so Signing history + Rediscovered already cap .shell-notices at 50vh before Page status arrives.
  await page.evaluate(
    async ({ identity, id }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().put("keys", `discarded:${id}`, {
        id,
        identity,
        discardedAt: "2026-12-29T00:00:00.000Z",
      });
    },
    { identity, id: pages[0].id },
  );
  let releaseStarting!: () => void;
  const holdStarting = new Promise<void>((resolve) => (releaseStarting = resolve));
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [head], next: null } }),
  );
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    if (after)
      return route.fulfill({
        status: 503,
        json: { code: "busy", message: "History server busy." },
      });
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [pages[0]],
        next: pages[0].id,
      },
    });
  });
  await page.route(/\/api\/v1\/(?:manifest|words\/)/, async (route) => {
    await holdStarting;
    return route.fulfill({
      status: 503,
      headers: { "retry-after": "30" },
      json: {
        code: "starting",
        message: "The server is starting. Try again soon.",
        event: null,
        field: null,
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 310 });
  await page.goto("/trust");
  const historyNotice = page.getByRole("region", { name: "Signing history" });
  await expect(historyNotice).toBeVisible();
  const retry = historyNotice.getByRole("button", { name: "Retry" });
  await retry.focus();
  await expect(retry).toBeFocused();
  const inNoticeView = async () => {
    const state = await retry.evaluate((el) => {
      const btn = el.getBoundingClientRect();
      const bar = document
        .querySelector<HTMLElement>(".shell-notices")!
        .getBoundingClientRect();
      return {
        top: btn.top,
        bottom: btn.bottom,
        barTop: bar.top,
        barBottom: bar.bottom,
        innerHeight,
      };
    });
    expect(state.top).toBeGreaterThanOrEqual(state.barTop - 1);
    expect(state.bottom).toBeLessThanOrEqual(state.barBottom + 1);
    expect(state.bottom).toBeLessThanOrEqual(state.innerHeight + 1);
  };
  await expect(inNoticeView).toPass({ timeout: 2000 });
  // Release 503 starting so Page status prepends above Signing history while outer height is already capped.
  releaseStarting();
  const pageNotice = page.getByRole("region", { name: "Page status" });
  await expect(pageNotice).toContainText("The server is starting.");
  await expect(retry).toBeFocused();
  await expect(inNoticeView).toPass({ timeout: 2000 });
  // With both notices present, grow to 390 x 844 and shrink back to 390 x 310 without refocusing Retry.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(retry).toBeFocused();
  await page.setViewportSize({ width: 390, height: 310 });
  await expect(retry).toBeFocused();
  await expect(inNoticeView).toPass({ timeout: 2000 });
});

test("a slow first history heads request shows Loading without a count after one second, also on Retry", async ({
  page,
}) => {
  const { identity, head, pages } = await seedSelectedHistory(page, 108, 2);
  await watchHistoryLayoutAndSpeech(page);
  let headsAttempt = 0;
  let releaseHeads!: () => void;
  let holdHeads = new Promise<void>((resolve) => (releaseHeads = resolve));
  let failHeads = false;
  await page.route("**/api/v1/identity-heads/**", async (route) => {
    headsAttempt++;
    if (failHeads)
      return route.fulfill({
        status: 503,
        json: { code: "busy", message: "Heads unavailable." },
      });
    await holdHeads;
    return route.fulfill({ json: { snapshot, identity, heads: [head], next: null } });
  });
  await page.route("**/api/v1/identities/**/activity?**", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after");
    const index = after ? 1 : 0;
    const item = pages[index];
    return route.fulfill({
      json: {
        identity,
        snapshot,
        history: "accepted",
        envelopes: [item],
        next: index === 0 ? item.id : null,
      },
    });
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const firstHeads = page.waitForRequest((req) =>
    req.url().includes("/api/v1/identity-heads/"),
  );
  await page.goto("/trust");
  await firstHeads;
  const notice = page.getByRole("region", { name: "Signing history" });
  await page.clock.runFor(999);
  await expect(notice).toBeHidden();
  await page.clock.runFor(1);
  await expect(notice).toBeVisible();
  await expect(notice.locator("p")).toHaveText("Loading your signing history.");
  await expect(notice.getByRole("button", { name: "Retry" })).toBeHidden();
  releaseHeads();
  await expect(notice).toBeHidden();
  await expect(
    page.getByText("Nobody yet.", { exact: false }).first(),
  ).toBeVisible();
  // Now test a failed first heads request followed by a slow Retry.
  await page.evaluate(async (id) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    await store.delete("heads", id);
    await store.delete("keys", `own-load:${id}`);
    for (const row of (await store.list("ownhistory")) as { id: string }[])
      await store.delete("ownhistory", row.id);
  }, identity);
  failHeads = true;
  await page.goto("/trust");
  await expect(notice).toContainText("History load stopped.");
  await expect(notice).toContainText("Heads unavailable.");
  failHeads = false;
  holdHeads = new Promise<void>((resolve) => (releaseHeads = resolve));
  const retryHeads = page.waitForRequest((req) =>
    req.url().includes("/api/v1/identity-heads/"),
  );
  await notice.getByRole("button", { name: "Retry" }).click();
  await retryHeads;
  await page.clock.runFor(999);
  await expect(notice).toBeHidden();
  await page.clock.runFor(1);
  await expect(notice).toBeVisible();
  await expect(notice.locator("p")).toHaveText("Loading your signing history.");
  await expect(notice.getByRole("button", { name: "Retry" })).toBeHidden();
  releaseHeads();
  await expect(notice).toBeHidden();
  expect(headsAttempt).toBeGreaterThanOrEqual(3);
});

test("replacing a fixed notice with an equal-height notice inside one task keeps the footer link uncovered", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        code: "starting",
        message: "The server is starting. Try again soon.",
        event: null,
        field: null,
      }),
    );
    window.fetch = (input, init) => {
      const address = input instanceof Request ? input.url : String(input);
      if (!address.includes("/api/v1/")) return original(input, init);
      return Promise.resolve({
        ok: false,
        status: 503,
        headers: new Headers({
          "content-type": "application/json",
          "retry-after": "60",
        }),
        body: {
          getReader() {
            let sent = false;
            return {
              read: () =>
                sent
                  ? Promise.resolve({ done: true, value: undefined })
                  : ((sent = true), Promise.resolve({ done: false, value: bytes })),
              cancel: () => Promise.resolve(),
              releaseLock: () => {},
            };
          },
        },
      } as unknown as Response);
    };
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/word/cukta?lang=en");
  const status = page.getByRole("region", { name: "Page status" });
  const assertFooterHit = async (href: string) => {
    await expect(status).toContainText("The server is starting.");
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const state = await page.evaluate((targetHref) => {
      const app = document.querySelector<HTMLElement>("#app")!;
      const bar = document
        .querySelector<HTMLElement>(".shell-notices")!
        .getBoundingClientRect();
      const link = document.querySelector<HTMLAnchorElement>(
        `footer a[href="${targetHref}"]`,
      )!;
      const box = link.getBoundingClientRect();
      const hit = document.elementFromPoint(
        box.x + box.width / 2,
        box.y + box.height / 2,
      );
      return {
        padding: parseFloat(getComputedStyle(app).paddingBottom) || 0,
        barHeight: bar.height,
        barTop: bar.top,
        linkBottom: box.bottom,
        hitIsLink: hit === link || link.contains(hit),
      };
    }, href);
    expect(state.barHeight).toBeGreaterThan(0);
    expect(state.padding).toBeGreaterThanOrEqual(state.barHeight - 1);
    expect(state.linkBottom).toBeLessThanOrEqual(state.barTop + 1);
    expect(state.hitIsLink).toBe(true);
  };
  await assertFooterHit("/recent");
  // Retry reading aborts and removes the old notice, resets bottom space, and
  // immediately replaces it with an equal-height notice inside one task.
  await status.getByRole("button", { name: "Retry reading", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toContainText("Still unavailable after retry 1.");
  await assertFooterHit("/recent");
  // Navigating by a footer link to another reading page with an equal-height
  // notice must also keep the footer link uncovered.
  await page.locator('footer a[href="/recent"]').click();
  await expect(page).toHaveURL(/\/recent$/);
  await assertFooterHit("/about");
});

test("Stop during initial heads keeps focus and going offline ends the next read", async ({ page }) => {
  await seedSelectedHistory(page, 109, 2);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/v1/identity-heads/**", async route => {
    await held;
    await route.abort();
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const heads = () => page.waitForRequest("**/api/v1/identity-heads/**");
  const first = heads();
  await page.goto("/trust");
  await first;
  await page.clock.runFor(1000);
  const notice = page.getByRole("region", { name: "Signing history" });
  const stop = notice.getByRole("button", { name: "Stop" });
  await expect(stop).toBeVisible();
  await stop.focus();
  await stop.press("Enter");
  const retry = notice.getByRole("button", { name: "Retry" });
  await expect(retry).toBeFocused();
  const next = heads();
  await retry.press("Enter");
  await next;
  await page.clock.runFor(1000);
  await expect(stop).toBeFocused();
  await page.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/identity";
    document.body.append(link);
    link.click();
  });
  await page.getByText("Offline signing", { exact: true }).evaluate((el: HTMLElement) => el.click());
  await page.getByLabel("Sign from history saved in this browser only").evaluate((el: HTMLElement) => el.click());
  await expect(notice).toBeHidden();
  release();
});
