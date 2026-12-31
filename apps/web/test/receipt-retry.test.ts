import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../server/src/storage.ts";
import { DictionaryService } from "../../../packages/service/src/service.ts";
import { expect, test, type Page } from "@playwright/test";
import type { OutboxItem } from "../src/data/store.ts";
import type { Transport } from "../src/model/types.ts";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  createSuccessor,
  tickHandoverApprovals,
  finger,
  hold,
  openWord,
  PASSPHRASE,
  press,
  presses,
} from "./helpers.ts";

async function freeze(page: Page) {
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
}

function deliveryRequests(page: Page) {
  const posts: string[] = [];
  const lookups: string[] = [];
  const events: (
    | { kind: "post"; transport: string }
    | { kind: "lookup"; id: string }
  )[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.method() === "POST" &&
      path === "/api/v1/events" &&
      !request.headers()["x-fixture-seed"]
    ) {
      const transport = request.postData()!;
      posts.push(transport);
      events.push({ kind: "post", transport });
    }
    if (request.method() === "GET" && path.startsWith("/api/v1/receipts/")) {
      const id = decodeURIComponent(path.slice("/api/v1/receipts/".length));
      lookups.push(id);
      events.push({ kind: "lookup", id });
    }
  });
  return {
    posts,
    lookups,
    lookupsBeforePost(id: string, transport: string) {
      const postIndex = events.findIndex(
        (event) => event.kind === "post" && event.transport === transport,
      );
      if (postIndex < 0) return [];
      return events
        .slice(0, postIndex)
        .flatMap((event) =>
          event.kind === "lookup" && event.id === id ? [event.id] : [],
        );
    },
  };
}

function readOutbox(page: Page, database?: string): Promise<OutboxItem[]> {
  return page.evaluate(async (name) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return new LocalStore(name).list("outbox");
  }, database);
}

for (const mode of [
  "automatic delivery",
  "Try now",
  "refused",
  "independent",
  "oversized",
] as const) {
  test(`receipt recovery after ${mode}`, async ({ page }) => {
    await page.goto("/about");
    await expect(page.locator("main h1")).toBeAttached();
    await freeze(page);
    const { posts, lookups } = deliveryRequests(page);
    if (mode === "oversized")
      await page.route("**/api/v1/events", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        // The peer takes the record. The browser receives an uncertain result.
        expect((await route.fetch()).status()).toBe(201);
        await route.fulfill({
          status: 503,
          headers: { "retry-after": "9".repeat(309) },
          json: { message: "Retry later." },
        });
      });
    const before = await page.evaluate(
      async ({ corePath, mode }) => {
        const core = await import(corePath);
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { DeliveryEngine } = await import(
          String("/src/data/delivery.ts")
        );
        const { outboxItem } = await import(String("/src/data/lifecycle.ts"));
        await core.initializeCore();
        const store = new LocalStore("receipt-retry");
        const make = (group: string): OutboxItem =>
          outboxItem(
            core.createEvent(
              crypto.getRandomValues(new Uint8Array(32)),
              [],
              "1".repeat(32),
              { kind: "identity.profile" },
              { name: "Receipt retry", bio: [], links: [] },
            ),
            group,
            0,
            {
              self: {
                origin: location.origin,
                base: "/api/v1",
                label: "This server",
              },
            },
          );
        const item = make("test");
        const other = mode === "independent" ? make("unrelated") : null;
        if (mode === "refused") {
          const seeded = await fetch("/api/v1/events", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-fixture-seed": "yes",
            },
            body: item.transport,
          });
          if (!seeded.ok) throw new Error(await seeded.text());
          Object.assign(item.peers.self, {
            state: "refused",
            nextAttempt: null,
            failure: "refused",
            attempt: "older-refusal",
          });
        }
        await store.queueGroup([item]);
        if (other) await store.queueGroup([other]);

        let failedWrites = 0;
        const failureLimit =
          mode === "oversized" ? 0 : mode === "independent" ? 2 : 1;
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (value, key) {
          const request = put.call(this, value, key);
          if (
            this.name === "outbox" &&
            key === item.id &&
            value.peers?.self?.state === "accepted" &&
            failedWrites < failureLimit
          ) {
            failedWrites++;
            if (failedWrites === failureLimit)
              IDBObjectStore.prototype.put = put;
            this.transaction.abort();
          }
          return request;
        };
        const engine = new DeliveryEngine(store);
        await (
          mode === "Try now" || mode === "refused"
            ? engine.tryNow(item.id)
            : engine.tick()
        ).catch(() => {});
        return {
          saved: (await store.get("outbox", item.id)) as OutboxItem,
          other,
          failedWrites,
        };
      },
      { corePath, mode },
    );
    expect(before.failedWrites).toBe(mode === "oversized" ? 0 : 1);
    expect(before.saved.peers.self).toMatchObject({
      state:
        mode === "refused"
          ? "refused"
          : mode === "oversized"
            ? "unknown"
            : "queued",
      receipt: null,
    });
    if (mode === "oversized")
      expect(Number.isFinite(before.saved.peers.self.nextAttempt)).toBe(true);
    if (before.saved.peers.self.state === "queued") {
      expect(before.saved.peers.self.sendStarted).toEqual(expect.any(Number));
      expect(before.saved.peers.self.sendAttempt).toEqual(expect.any(String));
    }
    const expectedPosts =
      mode === "refused"
        ? []
        : [
            before.saved.transport,
            ...(before.other ? [before.other.transport] : []),
          ];
    expect(posts).toEqual(expectedPosts);
    const expectedLookups = mode === "refused" ? [before.saved.id] : [];
    expect(lookups).toEqual(expectedLookups);
    const read = () => readOutbox(page, "receipt-retry");
    if (before.other)
      expect(
        (await read()).find((row) => row.id === before.other?.id)?.peers.self
          .state,
      ).toBe("accepted");
    // A validated answer whose write failed commits locally, with no
    // request. An uncertain answer looks up the receipt after the backoff.
    if (mode === "oversized") await page.clock.fastForward(15_000);
    // Storage answers in real time, so the fake clock moves one second per
    // check until the local write commits.
    await expect
      .poll(async () => {
        if (mode !== "oversized") await page.clock.runFor(1_000);
        return (await read()).find((row) => row.id === before.saved.id)?.peers
          .self.state;
      })
      .toBe("accepted");
    expect(posts).toEqual(expectedPosts);
    expect(lookups).toEqual(
      mode === "oversized" ? [before.saved.id] : expectedLookups,
    );
    const after = await read();
    expect(after).toHaveLength(before.other ? 2 : 1);
    expect(after.find((row) => row.id === before.saved.id)).toMatchObject({
      transport: before.saved.transport,
      peers: { self: { nextAttempt: null, receipt: { id: before.saved.id } } },
    });
  });
}

test("a failed publication receipt save reports a result that still needs saving", async ({
  page,
}) => {
  await createIdentity(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "brodi",
        kind: "gismu",
        meaning: "A disposable test meaning.",
        text: "A disposable test meaning.",
        structured: false,
        frameMode: "none",
        step: 5,
        rafsiClaims: [{ rafsi: "bro", rationale: [["Disposable claim."]] }],
      }),
    );
  });
  await page.goto("/new/publish");
  const { posts, lookups } = deliveryRequests(page);
  await abortOutboxWrites(page, "accepted", 1000);
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await freeze(page);
  await acceptFirstSignature(page);
  await expect
    .soft(page.locator("#app > [role=status]"))
    .toHaveText(
      "The records are signed and saved here. Delivery is not finished. See Not delivered.",
    );
  const saved = page.getByRole("region", { name: "Saved publication" });
  await expect(saved).toContainText(
    "Saved. A delivery result still needs saving.",
  );
  await expect(saved).toContainText("could not save a delivery result yet");
  await expect(saved).toContainText(
    "The server accepted this record. This browser still needs to save the receipt.",
  );
  await expect(saved).not.toContainText("Saved. Sending.");
  await expect(saved.getByRole("button", { name: "Try now" })).toBeVisible();
  const [first] = (await readOutbox(page)).sort((a, b) => a.order - b.order);
  expect(first.peers.self.sendAttempt).toEqual(expect.any(String));
  // The tab knows that the server accepted the first record, so the later
  // records of the group can go ahead. The first record is sent once.
  expect(posts.filter((post) => post === first.transport)).toHaveLength(1);
  expect(lookups).toEqual([]);
  await saved.getByRole("button", { name: "Try now" }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "This browser still needs to save a delivery result. It keeps trying.",
  );
  await releaseOutboxAborts(page);
  // The local write needed no request. Every record of the group went
  // once, also the later ones that went ahead meanwhile.
  await expect
    .poll(async () => {
      await page.clock.fastForward(30_000);
      return (await readOutbox(page)).filter(
        (row) => row.peers.self.state === "accepted",
      ).length;
    })
    .toBe(4);
  expect(lookups).toEqual([]);
  expect(posts).toHaveLength(4);
  expect(new Set(posts).size).toBe(posts.length);
  await expect(saved).toContainText("Published.");
  expect(
    (await readOutbox(page)).find((row) => row.id === first.id)?.transport,
  ).toBe(first.transport);
});

test("an outbox read failure keeps the empty state unknown", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      if (this.name === "outbox")
        throw new DOMException("Test outbox read failure.", "UnknownError");
      return getAll.apply(this, args);
    };
    window.addEventListener(
      "restore-outbox-read",
      () => {
        IDBObjectStore.prototype.getAll = getAll;
      },
      { once: true },
    );
  });
  await page.goto("/outbox");
  await expect(
    page.getByText("This browser could not read the saved records."),
  ).toBeVisible();
  await expect(page.getByText("No unfinished records.")).toHaveCount(0);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("restore-outbox-read")),
  );
  await page.getByRole("button", { name: "Retry reading" }).click();
  await expect(page.getByText("No unfinished records.")).toBeVisible();
});

const signatureVariants = () =>
  JSON.parse(
    readFileSync(
      new URL(
        "../../../packages/service/test/fixtures/signature-variants.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as Transport[];

test("the outbox shows a proved receipt mismatch after pending verification", async ({
  page,
}) => {
  const variants = signatureVariants();
  await page.goto("/about");
  await expect(page.locator("main h1")).toBeAttached();
  const seed = await page.evaluate(
    async ({ corePath, variants }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const canonical = (envelope: unknown) =>
        core.canonicalize(core.utf8(JSON.stringify(envelope)));
      const other = canonical(
        core.createEvent(
          crypto.getRandomValues(new Uint8Array(32)),
          [],
          "1".repeat(32),
          { kind: "identity.profile" },
          { name: "Other record", bio: [], links: [] },
        ).envelope,
      );
      return {
        other,
        // The receipt names the other, authenticated envelope. Only bytes
        // that match the named hash and verify prove a mismatch.
        hash: core.contentHash(core.utf8(other)),
      };
    },
    { corePath, variants },
  );
  const receipt = {
    id: variants[1].envelope.id,
    envelope_hash: seed.hash,
    body_status: "present",
    body_hash: variants[1].envelope.header.content?.hash,
    admission: "accepted",
    interpretation: "effective",
    cursor: "x.1",
    snapshot: null,
    view: "jve1:" + "a".repeat(64),
    reasons: [],
  };
  const { posts } = deliveryRequests(page);
  await page.route("**/api/v1/events", (route) =>
    route.fulfill({ status: 201, json: receipt }),
  );
  await page.route("**/api/v1/receipts/*", (route) =>
    route.fulfill({ json: receipt }),
  );
  let envelopeReads = 0;
  await page.route("**/api/v1/events/*", async (route) => {
    if (++envelopeReads === 1) return route.abort("failed");
    await route.fulfill({ body: seed.other, contentType: "application/json" });
  });
  const item = await page.evaluate(async (transport) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { outboxItem } = await import(String("/src/data/lifecycle.ts"));
    const item: OutboxItem = outboxItem(transport, "mismatch", 0, {
      self: {
        origin: location.origin,
        base: "/api/v1",
        label: "This server",
      },
    });
    await new LocalStore().queueGroup([item]);
    return item;
  }, variants[1]);
  await page.goto("/outbox");
  await expect(
    page.getByText("Delivery is unconfirmed. Receipt verification is pending."),
  ).toBeVisible();
  await expect(page.getByText(/Next receipt check/)).toBeVisible();
  expect((await readOutbox(page))[0].peers.self.verifyReceipt).toBe(true);
  await page.getByRole("button", { name: "Try now" }).click();
  await expect(
    page.getByText(
      /The receipt names an envelope that does not match the stored record\. Delivery remains unknown\. The client asks whether the record arrived before it sends the same bytes again\./,
    ),
  ).toBeVisible();
  await expect(page.getByText(/Receipt verification is pending/)).toHaveCount(
    0,
  );
  const [saved] = await readOutbox(page);
  expect(saved.peers.self).toMatchObject({ state: "unknown" });
  expect(saved.peers.self.verifyReceipt).toBe(undefined);
  // The proved mismatch permits the identical retry.
  expect(posts).toEqual([item.transport, item.transport]);
  expect(saved.transport).toBe(item.transport);
});

/**
 * Aborts the next `count` outbox writes in this page whose peer state is
 * `state` and that carry no send mark. `releaseOutboxAborts` ends it early.
 * `outboxAborts` gives the number of aborted writes.
 */
async function abortOutboxWrites(page: Page, state: string, count = 1) {
  await page.evaluate(
    ({ state, count }) => {
      let left = count;
      Object.assign(window, {
        outboxAborts: 0,
        releaseOutboxAborts: () => {
          left = 0;
        },
      });
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (
          this.name === "outbox" &&
          left > 0 &&
          Object.values(
            (value?.peers ?? {}) as Record<string, { state: string }>,
          ).some(
            (peer) =>
              peer.state === state &&
              (peer as { sendAttempt?: string }).sendAttempt === undefined,
          )
        ) {
          left--;
          (window as unknown as { outboxAborts: number }).outboxAborts++;
          this.transaction.abort();
        }
        return request;
      };
    },
    { state, count },
  );
}
const outboxAborts = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { outboxAborts: number }).outboxAborts,
  );
const releaseOutboxAborts = (page: Page) =>
  page.evaluate(() =>
    (
      window as unknown as { releaseOutboxAborts(): void }
    ).releaseOutboxAborts(),
  );

/** Queues one fresh signed profile in the app's own outbox. */
async function queueProfile(page: Page, peer: Record<string, unknown> = {}) {
  return page.evaluate(
    async ({ corePath, peer }) => {
      const core = await import(corePath);
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { outboxItem } = await import(String("/src/data/lifecycle.ts"));
      await core.initializeCore();
      const item: OutboxItem = outboxItem(
        core.createEvent(
          crypto.getRandomValues(new Uint8Array(32)),
          [],
          "1".repeat(32),
          { kind: "identity.profile" },
          { name: "Outbox view", bio: [], links: [] },
        ),
        "outbox-view",
        0,
        {
          self: {
            origin: location.origin,
            base: "/api/v1",
            label: "This server",
          },
        },
      );
      Object.assign(item.peers.self, peer);
      await new LocalStore().queueGroup([item]);
      return item;
    },
    { corePath, peer },
  );
}

/** The network comes back, or the reader selects the tab. */
const wakes = ["online", "visibilitychange"] as const;
const wake = (page: Page, event: (typeof wakes)[number]) =>
  page.evaluate(
    (event) =>
      (event === "online" ? window : document).dispatchEvent(new Event(event)),
    event,
  );
const due = { attempts: 1, lastAttempt: 1, nextAttempt: 1 };
for (const [record, peer] of [
  ["a record that was never sent", {}],
  [
    "a record with an unknown outcome",
    { ...due, state: "unknown", failure: "server", error: "Busy." },
  ],
] as const)
  for (const event of [undefined, ...wakes])
    test(`a page sends ${record} only after its core can check the answer, with ${event ?? "no"} event`, async ({
      page,
    }) => {
      await page.goto("/outbox");
      await expect(page.getByText("No unfinished records.")).toBeVisible();
      const item = await queueProfile(page, peer);
      const { posts, lookups } = deliveryRequests(page);
      const core = await hold(page, "**/*.wasm");
      await page.reload();
      await core.seen;
      await page.waitForTimeout(500);
      if (event) await wake(page, event);
      await page.waitForTimeout(1_000);
      expect([...lookups, ...posts]).toEqual([]);
      core.release();
      // Nothing failed before, so nothing waits for a retry.
      await expect
        .poll(async () => (await readOutbox(page))[0].peers.self.state, {
          timeout: 5_000,
        })
        .toBe("accepted");
      expect(posts).toEqual([item.transport]);
    });

test("a page whose core does not load sends nothing", async ({ page }) => {
  await page.goto("/outbox");
  await expect(page.getByText("No unfinished records.")).toBeVisible();
  await queueProfile(page, { ...due, state: "unknown", failure: "server" });
  await queueProfile(page);
  const { posts, lookups } = deliveryRequests(page);
  await page.route("**/*.wasm", (route) => route.abort());
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Shared core unavailable" }),
  ).toBeVisible();
  for (const event of wakes) await wake(page, event);
  await page.waitForTimeout(1_500);
  expect([...lookups, ...posts]).toEqual([]);
});

test("a second click on Try now during a slow lookup starts no second attempt", async ({
  page,
}) => {
  await page.goto("/outbox");
  await expect(page.getByText("No unfinished records.")).toBeVisible();
  await queueProfile(page, {
    state: "refused",
    nextAttempt: null,
    failure: "refused",
    attempt: "older-refusal",
  });
  const { posts, lookups } = deliveryRequests(page);
  let answer!: () => void;
  const slow = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/v1/receipts/*", async (route) => {
    await slow;
    await route.fulfill({ status: 503, json: { message: "Busy." } });
  });
  await page.reload();
  const asks = page.getByText(/until you try again/);
  // The paragraph and the row.
  await expect(asks).toHaveCount(2);
  const retry = page.getByRole("button", { name: "Try now" });
  await retry.click();
  await expect(page.getByText(/Checking whether the server/)).toBeVisible();
  await expect(asks).toHaveCount(0);
  await expect(retry).toBeDisabled();
  await expect(retry).toBeFocused();
  await retry.click({ force: true });
  answer();
  await expect(retry).toBeEnabled();
  expect(lookups).toHaveLength(1);
  expect(posts).toEqual([]);
});

test("Stop and Resume on the outbox send again after an unsaved refusal", async ({
  page,
}) => {
  await page.goto("/outbox");
  await expect(page.getByText("No unfinished records.")).toBeVisible();
  const { posts } = deliveryRequests(page);
  let refuse = true;
  await page.route("**/api/v1/events", (route) =>
    refuse
      ? route.fulfill({
          status: 422,
          json: {
            code: "refused",
            message: "Refused.",
            event: null,
            field: null,
          },
        })
      : route.continue(),
  );
  await abortOutboxWrites(page, "refused", 1000);
  const item = await queueProfile(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => posts.length).toBe(1);
  await expect(
    page.getByText(/This browser still needs to save that answer\./),
  ).toBeVisible();
  await expect(page.getByText(/Next save attempt/)).toBeVisible();
  expect((await readOutbox(page))[0].peers.self.state).toBe("queued");
  refuse = false;
  await page.getByRole("button", { name: "Stop retrying" }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  // Resume cannot take effect while the refusal is not saved.
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  expect((await readOutbox(page))[0].stopped).toBe(true);
  expect(posts).toEqual([item.transport]);
  await releaseOutboxAborts(page);
  await page.getByRole("button", { name: "Resume" }).click();
  await expect
    .poll(async () => (await readOutbox(page))[0].peers.self.state)
    .toBe("accepted");
  expect(posts).toEqual([item.transport, item.transport]);
});

test("a judgment whose outcome save fails still reports a saved record, and no open delivery", async ({
  page,
}) => {
  await createIdentity(page);
  await openWord(page, "cukta");
  await abortOutboxWrites(page, "accepted", 1000);
  const { posts } = deliveryRequests(page);
  const key = await page
    .locator("article.definition")
    .first()
    .getAttribute("data-key");
  const entry = page.locator(`article.definition[data-key="${key}"]`);
  const endorse = entry.getByRole("button", { name: "Endorse" });
  await endorse.click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toContainText(
    "Your judgment is signed and saved here. Delivery is not finished.",
  );
  await expect.poll(() => posts.length).toBe(1);
  const rows = await readOutbox(page);
  expect(rows).toHaveLength(1);
  expect(rows[0].transport).toBe(posts[0]);
  expect(rows[0].peers.self.state).toBe("queued");
  await expect(entry.locator(".own-judgment")).toHaveText("");
  await expect(endorse).toHaveAttribute("aria-pressed", "true");
  await expect(endorse).not.toHaveClass(/pending/);
});

/**
 * Queues one record for the given recipients in its own database, POSTs it
 * through a page engine and aborts the acceptance writes of the recipients
 * in `failing` until `releaseOutboxAborts`.
 */
async function acceptedWithFailedWrites(
  page: Page,
  database: string,
  peers: string[],
  failing: string[],
) {
  return page.evaluate(
    async ({ corePath, database, peers, failing }) => {
      const core = await import(corePath);
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
      const { outboxItem } = await import(String("/src/data/lifecycle.ts"));
      await core.initializeCore();
      const store = new LocalStore(database);
      const item: OutboxItem = outboxItem(
        core.createEvent(
          crypto.getRandomValues(new Uint8Array(32)),
          [],
          "1".repeat(32),
          { kind: "identity.profile" },
          { name: "Discard guard", bio: [], links: [] },
        ),
        "discard",
        0,
        Object.fromEntries(
          peers.map((peer) => [
            peer,
            { origin: location.origin, base: "/api/v1", label: peer },
          ]),
        ),
      );
      await store.queueGroup([item]);
      let released = false;
      Object.assign(window, {
        releaseOutboxAborts: () => {
          released = true;
        },
      });
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (
          !released &&
          this.name === "outbox" &&
          key === item.id &&
          failing.some(
            (peer) =>
              value.peers?.[peer]?.state === "accepted" &&
              value.peers?.[peer]?.sendAttempt === undefined,
          )
        )
          this.transaction.abort();
        return request;
      };
      const engine = new DeliveryEngine(store);
      Object.assign(window, { discardEngine: engine });
      await engine.tryNow(item.id).catch(() => {});
      await engine.stop(item.id);
      return item;
    },
    { corePath, database, peers, failing },
  );
}
const discardResult = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const engine = (
      window as unknown as {
        discardEngine: {
          discard(id: string): Promise<{ error?: { error: Error } }>;
        };
      }
    ).discardEngine;
    const { error } = await engine.discard(id);
    return error ? error.error.message : "discarded";
  }, id);

for (const [label, peers, failing] of [
  ["a pending acceptance", ["self"], ["self"]],
  ["saved and pending acceptances", ["self", "copy"], ["copy"]],
] as const)
  test(`Discard keeps a record with ${label}`, async ({ page }) => {
    await page.goto("/about");
    await expect(page.locator("main h1")).toBeAttached();
    const database = `discard-${peers.length}`;
    const item = await acceptedWithFailedWrites(
      page,
      database,
      [...peers],
      [...failing],
    );
    const [row] = await readOutbox(page, database);
    expect(row.stopped).toBe(true);
    // The pending write cannot commit yet, so Discard does not run.
    expect(await discardResult(page, item.id)).toMatch(/Discard did not run/);
    expect(await readOutbox(page, database)).toHaveLength(1);
    // Once it commits, the storage guard sees every acceptance.
    await releaseOutboxAborts(page);
    expect(await discardResult(page, item.id)).toMatch(
      /delivered to every recipient/,
    );
    const [kept] = await readOutbox(page, database);
    expect(kept.transport).toBe(item.transport);
    expect(Object.values(kept.peers).map((peer) => peer.state)).toEqual(
      peers.map(() => "accepted"),
    );
    expect(kept.stopped).toBe(true);
    const marker = await page.evaluate(
      async ({ database, id }) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return new LocalStore(database).get("keys", `discarded:${id}`);
      },
      { database, id: item.id },
    );
    expect(marker).toBeUndefined();
  });

test("Discard is offered for a stopped leaf only after its pending refusal commits", async ({
  page,
}) => {
  await page.goto("/outbox");
  await expect(page.getByText("No unfinished records.")).toBeVisible();
  await page.route("**/api/v1/events", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 422,
          json: {
            code: "refused",
            message: "Refused.",
            event: null,
            field: null,
          },
        })
      : route.continue(),
  );
  await abortOutboxWrites(page, "refused", 1000);
  await queueProfile(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(
    page.getByText(/This browser still needs to save that answer\./),
  ).toBeVisible();
  await page.getByRole("button", { name: "Stop retrying" }).click();
  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  const discard = page.getByRole("button", { name: "Discard" });
  const saving = page.getByText(
    "This browser is still saving a delivery result. Discard is available after it is saved.",
  );
  const unavailable = page.getByText(/Local history is unavailable/);
  await expect(saving.or(unavailable)).toBeVisible();
  await expect(discard).toHaveCount(0);
  await releaseOutboxAborts(page);
  await expect
    .poll(async () => (await readOutbox(page))[0].peers.self.state)
    .toBe("refused");
  await expect(saving).toHaveCount(0);
  expect((await readOutbox(page))[0].stopped).toBe(true);
  if (await unavailable.isVisible()) return;
  page.on("dialog", (dialog) => void dialog.accept());
  await discard.click();
  await expect(page.getByRole("status")).toContainText("Discarded");
  expect(await readOutbox(page)).toHaveLength(0);
});

test("the stopped publication, an empty group and the handover headline read one summary", async ({
  page,
}) => {
  await page.goto("/about");
  await expect(page.locator("main h1")).toBeAttached();
  const database = "summary-text";
  const item = await acceptedWithFailedWrites(
    page,
    database,
    ["self"],
    ["self"],
  );
  const texts = await page.evaluate(
    async ({ database, id }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { groupSummary, handoverModel } = await import(
        String("/src/data/delivery-summary.ts")
      );
      const { discardEngine: engine } = window as unknown as {
        discardEngine: { summary(row: unknown): never };
      };
      const rows = (await new LocalStore(database).list(
        "outbox",
      )) as OutboxItem[];
      const row = rows.find((candidate) => candidate.id === id)!;
      const pending = engine.summary(row);
      const handover = (transfer: unknown, accept: unknown) =>
        handoverModel(transfer, accept).headline;
      return {
        stopped: groupSummary([pending], [row.id]),
        empty: groupSummary([], []),
        handover: handover(pending, pending),
        savedAndPending: handover(
          engine.summary({
            ...row,
            id: "jve1:" + "c".repeat(64),
            peers: { self: { ...row.peers.self, state: "accepted" } },
          }),
          pending,
        ),
        pendingAccept: handover(
          pending,
          engine.summary({
            ...row,
            stopped: false,
            id: "jve1:" + "d".repeat(64),
            peers: {
              self: {
                ...row.peers.self,
                state: "queued",
                sendAttempt: undefined,
                sendStarted: undefined,
              },
            },
          }),
        ),
      };
    },
    { database, id: item.id },
  );
  expect(texts.stopped.headline).toBe(
    "Saved. A delivery result still needs saving.",
  );
  expect(texts.stopped.lines.join(" ")).toContain(
    "The server accepted this record. This browser still needs to save the receipt. Automatic delivery is stopped.",
  );
  expect(texts.empty.headline).toBe("Saved. Delivery state unavailable.");
  expect(texts.empty.headline).not.toBe("Published.");
  expect(texts.handover).toBe(
    "Transfer accepted, saving the receipt. Acceptance accepted, saving the receipt.",
  );
  expect(texts.savedAndPending).toBe(
    "Transfer delivered. Acceptance accepted, saving the receipt.",
  );
  expect(texts.pendingAccept).toBe(
    "Transfer accepted, saving the receipt. Acceptance waiting.",
  );
});

test("a failed Stop on the outbox says that it did not take effect", async ({
  page,
}) => {
  await page.goto("/outbox");
  await expect(page.getByText("No unfinished records.")).toBeVisible();
  await page.route("**/api/v1/events", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 503, json: { message: "Busy." } })
      : route.continue(),
  );
  await queueProfile(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(
    page.getByRole("button", { name: "Stop retrying" }),
  ).toBeVisible();
  // Abort the next write that sets the stop flag.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = put.call(this, value, key);
      if (this.name === "outbox" && value?.stopped === true) {
        IDBObjectStore.prototype.put = put;
        this.transaction.abort();
      }
      return request;
    };
  });
  await page.getByRole("button", { name: "Stop retrying" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Stop did not take effect.",
  );
  expect((await readOutbox(page))[0].stopped).toBe(false);
});

test("a handover without its records shows the notice until a read works", async ({
  page,
}) => {
  await page.goto("/about");
  const notices = await page.evaluate(async () => {
    const { renderExisting } = await import(String("/src/pages/handover.ts"));
    let draw!: (rows: unknown[], unreadable: boolean) => void;
    const container = document.createElement("div");
    document.body.append(container);
    renderExisting(
      container,
      {
        delivery: {
          watch: (fn: typeof draw) => {
            draw = fn;
            return () => {};
          },
        },
      },
      { old: "old", successor: "new", transfer: "transfer", accept: "accept" },
    );
    const shown = (unreadable: boolean) => {
      draw([], unreadable);
      return {
        // A reader who does not see the page hears it too.
        notice: !!container.querySelector(
          "[aria-live] [data-handover-read-error]",
        ),
        text: container.innerText,
      };
    };
    const result = [shown(true), shown(false), shown(true), shown(false)];
    container.remove();
    return result;
  });
  expect(notices.map(({ notice }) => notice)).toEqual([
    true,
    false,
    true,
    false,
  ]);
  // Without a read, nothing shows that the records are gone.
  const gone =
    "Transfer unavailable in this browser. Acceptance unavailable in this browser.";
  expect(notices[0].text).not.toContain(gone);
  for (const { text } of notices.slice(1)) expect(text).toContain(gone);
});

async function publishDraft(page: Page) {
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "brodu",
        kind: "gismu",
        meaning: "A disposable example definition.",
        text: "A disposable example definition.",
        structured: false,
        frameMode: "none",
        step: 5,
      }),
    );
  });
  await page.goto("/new/publish");
}

test("the label of the endorsement that a publication sends follows its delivery", async ({
  page,
}) => {
  await createIdentity(page);
  await publishDraft(page);
  await page.clock.install();
  const { posts } = deliveryRequests(page);
  await page.route("**/api/v1/events", (route) =>
    posts.length === 2
      ? route.fulfill({ status: 503, json: { message: "Busy." } })
      : route.continue(),
  );
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await acceptFirstSignature(page);
  // The definition is on the server. Its endorsement is not.
  await expect(page).toHaveURL(/\/word\/brodu/);
  const url = page.url();
  // Other tests publish this word too. The arrow is pressed on one definition.
  const endorse = page.getByRole("button", {
    name: "Endorse",
    exact: true,
    pressed: true,
  });
  const label = page
    .locator("article.definition")
    .filter({ has: endorse })
    .locator(".own-judgment");
  await expect(label).toHaveText(
    "Delivery of your endorsement is not confirmed. See Not delivered.",
  );
  await expect(endorse).toHaveCount(1);
  await page.clock.fastForward(16_000);
  await expect(label).toHaveText("");
  await expect(endorse).toHaveCount(1);
  expect(posts).toHaveLength(3);
  expect(posts[2]).toBe(posts[1]);
  expect(page.url()).toBe(url);
});

/** The file of the waiting records, or of all records, from the outbox page. */
async function savedFile(page: Page, name = "Save them as a file") {
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name }).click();
  return (await (await downloading).createReadStream())
    .toArray()
    .then((chunks) => Buffer.concat(chunks as Buffer[]).toString());
}

for (const later of [
  "held by the unsaved result",
  "in its first send",
] as const)
  test(`the count, the list and the file hold a failed record and a later record ${later}`, async ({
    page,
  }) => {
    const held = later === "held by the unsaved result";
    await createIdentity(page);
    await publishDraft(page);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { posts } = deliveryRequests(page);
    await page.route("**/api/v1/events", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (posts.length === 1)
        return route.fulfill({ status: 503, json: { message: "Busy." } });
      await gate;
      await route.continue();
    });
    if (held) await abortOutboxWrites(page, "unknown", 1000);
    await page
      .locator("aside")
      .getByRole("button", { name: "Publish", exact: true })
      .click();
    await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await freeze(page);
    await acceptFirstSignature(page);
    await expect.poll(() => posts.length).toBe(held ? 1 : 2);
    const listed = held ? 2 : 1;
    await page
      .getByRole("link", { name: `${listed} not delivered`, exact: true })
      .click();
    await expect(page).toHaveTitle("Not delivered · jbovlacku");
    await expect(page.getByRole("button", { name: "Try now" })).toHaveCount(
      listed,
    );
    const reason = page.getByText(
      /This record waits until this browser saves a delivery result of an earlier record/,
    );
    await expect(reason).toHaveCount(held ? 1 : 0);
    const text = await savedFile(page);
    const rows = (await readOutbox(page)).sort((a, b) => a.order - b.order);
    expect(rows).toHaveLength(2);
    expect(text).toBe(rows.map(({ transport }) => `${transport}\n`).join(""));
    open();
    if (held) await releaseOutboxAborts(page);
    await expect
      .poll(async () => {
        await page.clock.fastForward(30_000);
        return (await readOutbox(page)).map((row) => row.peers.self.state);
      })
      .toEqual(["accepted", "accepted"]);
    await expect(page.getByText("No unfinished records.")).toBeVisible();
    await expect(page.getByRole("link", { name: /not delivered/ })).toHaveCount(
      0,
    );
  });

test("both files of the outbox hold a record that another window signed", async ({
  page,
  context,
}) => {
  await createIdentity(page);
  await openWord(page, "cukta");
  const entries = page.locator("article.definition");
  const judge = async (index: number, name: string) => {
    const arrow = entries.nth(index).getByRole("button", { name });
    await arrow.click();
    if (!index && name === "Endorse")
      await acceptFirstSignature(page, "Sign endorsement");
    await expect(arrow).toHaveAttribute("aria-pressed", "true");
    await expect(arrow).toBeEnabled();
  };
  await judge(0, "Endorse");
  await expect(entries.first().locator(".own-judgment")).toHaveText("");
  // The server asks for a long wait, so no timer reads the outbox again.
  await context.route("**/api/v1/events", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 503,
          headers: { "retry-after": "900" },
          json: { message: "Busy." },
        })
      : route.continue(),
  );
  await judge(0, "Oppose");
  const other = await context.newPage();
  // Keep the list stale so a successful export must read the store.
  await other.addInitScript(() => { Object.defineProperty(window, "BroadcastChannel", { value: undefined }); });
  await other.goto("/outbox");
  const list = other.getByRole("list", { name: "Unfinished records" });
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("Next receipt check in");
  await judge(1, "Endorse");
  await expect.poll(async () => (await readOutbox(page)).length).toBe(3);
  const [first, second, third] = (await readOutbox(page))
    .sort((a, b) => a.signedAt - b.signedAt)
    .map(({ transport }) => transport);
  await expect(list.getByRole("listitem")).toHaveCount(1);
  const lines = async (name?: string) =>
    (await savedFile(other, name)).trimEnd().split("\n").sort();
  expect(await lines()).toEqual([second, third].sort());
  await other.getByText(/^Retained records/).click();
  expect(await lines("Export every retained record")).toEqual(
    [first, second, third].sort(),
  );
  // Without a read, the file holds the records that the page knows.
  await other.evaluate(() => {
    IDBObjectStore.prototype.getAll = () => {
      throw new DOMException("Test outbox read failure.", "UnknownError");
    };
  });
  expect(await lines()).toEqual([second]);
});

test("a handover whose results cannot be saved yet shows them on every page", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Start" }).click();
  await createSuccessor(page);
  await tickHandoverApprovals(page);
  const { posts } = deliveryRequests(page);
  await abortOutboxWrites(page, "accepted", 1000);
  await page.getByRole("button", { name: "Sign the handover" }).click();
  const banner = page.getByRole("region", { name: "Handover status" });
  await expect(banner).toContainText(
    "Transfer accepted, saving the receipt. Acceptance accepted, saving the receipt.",
  );
  expect(posts).toHaveLength(2);
  await page
    .getByRole("link", { name: "2 not delivered", exact: true })
    .click();
  await expect(page.locator("[data-outbox-record]")).toHaveCount(2);
  await expect(
    page.getByText(/could not save some delivery results yet/),
  ).toBeVisible();
  const text = await savedFile(page);
  const rows = (await readOutbox(page)).sort((a, b) => a.order - b.order);
  expect(rows.map(({ peers }) => peers.self.state)).toEqual([
    "queued",
    "queued",
  ]);
  expect(text).toBe(rows.map(({ transport }) => `${transport}\n`).join(""));
  // Storage works again. The local retries need no request.
  await releaseOutboxAborts(page);
  await expect(page.getByText("No unfinished records.")).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByRole("link", { name: /not delivered/ })).toHaveCount(
    0,
  );
  await page.getByRole("link", { name: /key (unlocked|locked)/ }).click();
  await expect(banner).toContainText("Both events delivered.");
  expect(posts).toHaveLength(2);
});

for (const entry of ["wizard", "rafsi claim"] as const)
  test(`the ${entry} announces acceptance saved during the last group member`, async ({
    page,
    context,
  }) => {
    await createIdentity(page);
    if (entry === "wizard") await publishDraft(page);
    else {
      await page.goto("/claim/vlacku");
      await page.getByLabel("Rafsi spelling").fill("vlak");
      await page
        .getByRole("button", { name: "Check claims and preview" })
        .click();
    }
    const other = await context.newPage();
    await other.goto("/about");
    await expect(other.locator("main h1")).toBeAttached();
    let firstId: string | undefined;
    let oldLookups = 0;
    let postCount = 0;
    await page.route("**/api/v1/receipts/**", async (route) => {
      if (
        postCount === 1 &&
        decodeURIComponent(route.request().url()).endsWith("/" + firstId)
      ) {
        oldLookups++;
        return route.fulfill({ status: 503, json: { message: "Busy." } });
      }
      return route.continue();
    });
    await page.route("**/api/v1/events", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const timing = ++postCount;
      if (timing === 1) {
        firstId = (route.request().postDataJSON() as Transport).envelope.id;
        expect((await route.fetch()).status()).toBe(201);
        return route.fulfill({
          status: 503,
          json: { message: "Answer lost." },
        });
      }
      if (timing === 2) {
        await other.evaluate(
          async ({ id, corePath }) => {
            const core = await import(corePath);
            await core.initializeCore();
            const { LocalStore } = await import(String("/src/data/store.ts"));
            const { DeliveryEngine } = await import(
              String("/src/data/delivery.ts")
            );
            const engine = new DeliveryEngine(new LocalStore());
            const { members } = await engine.tryNow(id);
            if (!members[0].record.delivered)
              throw new Error("Receipt did not save.");
          },
          { id: firstId!, corePath },
        );
      }
      return route.continue();
    });
    const publish =
      entry === "wizard"
        ? page
            .locator("aside")
            .getByRole("button", { name: "Publish", exact: true })
        : page.getByRole("button", { name: "Sign and publish the claim" });
    await publish.click();
    await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await freeze(page);
    await acceptFirstSignature(page);
    await expect
      .poll(async () =>
        (await readOutbox(page)).map((row) => row.peers.self.state).sort(),
      )
      .toEqual(["accepted", "accepted"]);
    await expect(page.locator("#app > [role=status]")).toContainText(
      entry === "wizard"
        ? "Published brodu with your endorsement."
        : "Published the claim vlak for vlacku with your endorsement.",
    );
    await expect(page).toHaveURL(
      entry === "wizard" ? /\/word\/brodu/ : /\/word\/vlacku/,
    );
    expect(postCount).toBe(2);
    expect(oldLookups).toBe(0);
  });

for (const action of ["Resume", "Discard", "Stop retrying"] as const)
  test(`outbox ${action} reports a row discarded in another page`, async ({
    page,
    context,
  }) => {
    await page.goto("/about");
    const id = await page.evaluate(
      async ({ corePath, action }) => {
        const core = await import(corePath);
        await core.initializeCore();
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { outboxItem } = await import(String("/src/data/lifecycle.ts"));
        const item = outboxItem(
          core.createEvent(
            crypto.getRandomValues(new Uint8Array(32)),
            [],
            "1".repeat(32),
            { kind: "identity.profile" },
            { name: "Stale action", bio: [], links: [] },
          ),
          "stale",
          0,
          {
            self: {
              origin: location.origin,
              base: "/api/v1",
              label: "This server",
            },
          },
        );
        item.stopped = action !== "Stop retrying";
        Object.assign(item.peers.self, {
          state: "unknown",
          nextAttempt: Date.now() + 600_000,
        });
        await new LocalStore().queueGroup([item]);
        return item.id;
      },
      { corePath, action },
    );
    await page.goto("/outbox");
    const button = page.getByRole("button", { name: action, exact: true });
    await expect(button).toBeVisible();
    if (action === "Resume")
      await expect
        .soft(page.locator("main"))
        .toContainText(
          "Automatic sends stay paused until you select Resume. A send you already requested can still start.",
        );
    const other = await context.newPage();
    await other.goto("/about");
    await other.evaluate(async (id) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
      const engine = new DeliveryEngine(new LocalStore());
      await engine.stop(id);
      await engine.discard(id);
    }, id);
    if (action === "Discard") page.once("dialog", (dialog) => dialog.accept());
    await expect(button).toBeAttached();
    await button.evaluate((node) => (node as HTMLButtonElement).click());
    await expect(page.locator("#app > [role=status]")).toContainText(
      "This record is no longer in this browser's outbox.",
    );
    expect(await readOutbox(page)).toEqual([]);
  });

test("bundled cross-origin peers expose Retry-After on both reads and POST", async ({
  page,
}) => {
  await page.goto("/about");
  const appOrigin = new URL(page.url()).origin;
  const directory = await mkdtemp(join(tmpdir(), "delivery-headers-"));
  const coordinator = new SqliteCoordinator(join(directory, "records.sqlite"));
  const service = new DictionaryService(
    new FileObjectStore(join(directory, "objects")),
    coordinator,
    {
      serverId: "delivery-headers",
      policyUrl: "https://example.invalid/policy",
      corsOrigins: [appOrigin],
    },
  );
  const server = createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = [];
      for await (const bytes of incoming) chunks.push(bytes);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const response = await service.fetch(
        new Request(`http://${incoming.headers.host}${incoming.url}`, {
          method: incoming.method,
          headers: Object.entries(incoming.headers).flatMap<[string, string]>(
            ([name, value]) =>
              value === undefined ? [] : [[name, String(value)]],
          ),
          body,
        }),
      );
      const headers = Object.fromEntries(response.headers);
      if (incoming.method === "OPTIONS") {
        outgoing.writeHead(response.status, headers).end();
      } else {
        // The proxy adds the same delay to all three response shapes.
        await response.body?.cancel();
        outgoing
          .writeHead(503, {
            ...headers,
            "retry-after": "120",
            "content-type": "application/json",
          })
          .end(JSON.stringify({ message: "Busy." }));
      }
    } catch (error) {
      outgoing.destroy(error as Error);
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(
        Number(process.env.JVC_TEST_PEER_PORT ?? 0),
        "127.0.0.1",
        resolve,
      );
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No peer port.");
    const results = await page.evaluate(async (port) => {
      const { getReceipt, objectBytes, postEvent, retryAtOf } = await import(
        String("/src/data/api.ts")
      );
      const peer = {
        id: "other",
        label: "Other",
        base: `http://127.0.0.1:${port}/api/v1`,
      };
      const id = "jve1:" + "a".repeat(64);
      const operations = [
        (options: { peer: typeof peer }) => getReceipt(id, options),
        (options: { peer: typeof peer }) =>
          objectBytes(`/events/${encodeURIComponent(id)}`, 20480, options),
        (options: { peer: typeof peer }) => postEvent("{}", options),
      ];
      return Promise.all(
        operations.map(async (operation) => {
          const start = Date.now();
          let floor: number | undefined;
          const options = {
            peer,
            onRetryAfter(at: number) {
              floor = at;
            },
          };
          try {
            await operation(options);
            throw new Error("The proxy did not reply 503.");
          } catch (error) {
            return {
              status: (error as { status?: number }).status,
              floor: floor === undefined ? null : floor - start,
              deadline: retryAtOf(error) === floor,
            };
          }
        }),
      );
    }, address.port);
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(result).toMatchObject({ status: 503, deadline: true });
      expect(result.floor).toBeGreaterThanOrEqual(120_000);
    }
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const action of ["publication", "Try now"] as const)
  test(`the saved publication shows one progress status from the start of the ${action} to the result`, async ({
    page,
  }) => {
    await createIdentity(page);
    await publishDraft(page);
    let failing = action === "Try now";
    await page.route("**/api/v1/events", (route) =>
      failing
        ? route.fulfill({ status: 503, json: { message: "Busy." } })
        : route.continue(),
    );
    // Records each status text and box style that the page shows.
    await page.evaluate(() => {
      const shown: string[] = ((window as any).shownStatus = []);
      new MutationObserver(() => {
        const box = document.querySelector('[aria-label="Saved publication"]');
        if (!box) return;
        const now = `${box.className}: ${box.querySelector("[aria-live]")!.textContent}`;
        if (shown.at(-1) !== now) shown.push(now);
      }).observe(document.body, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
    });
    const shown = () =>
      page.evaluate(() => (window as any).shownStatus as string[]);
    await page
      .locator("aside")
      .getByRole("button", { name: "Publish", exact: true })
      .click();
    await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await acceptFirstSignature(page);
    const progress = "saved-publication-progress: Saved. Sending.";
    const failedAttempt = [progress, "notice: Saved. Outcome unconfirmed."];
    if (action === "publication") await expect(page).toHaveURL(/\/word\/brodu/);
    else {
      const saved = page.getByRole("region", { name: "Saved publication" });
      const retry = saved.getByRole("button", { name: "Try now" });
      await expect(retry).toBeVisible();
      await expect
        .poll(async () =>
          (await readOutbox(page)).map((row) => row.peers.self.state),
        )
        .toEqual(["unknown", "unknown"]);
      // A real failure shows its warning, also while the last record is sent.
      expect(await shown()).toEqual(failedAttempt);
      failing = false;
      await retry.click();
      await expect(saved).toContainText("All 2 signed records were accepted.");
      await expect(retry).toHaveCount(0);
    }
    expect(await shown()).toEqual([
      ...(action === "Try now" ? failedAttempt : []),
      progress,
      "notice: Published.",
    ]);
  });

/** Opens the outbox with refused records, the first one on top. */
async function refusedRecords(page: Page, count: number) {
  await page.goto("/outbox");
  await expect(page.getByText("No unfinished records.")).toBeVisible();
  const items: OutboxItem[] = [];
  for (let index = 0; index < count; index++)
    items.push(
      await queueProfile(page, {
        state: "refused",
        nextAttempt: null,
        failure: "refused",
        attempt: "older-refusal",
      }),
    );
  await page.reload();
  const list = page.getByRole("list", { name: "Unfinished records" });
  await expect(list.getByRole("listitem")).toHaveCount(count);
  return items.map((item) => {
    const row = list.locator(`[data-outbox-record="${item.id}"]`);
    return {
      item,
      row,
      retry: row.getByRole("button", { name: "Try now" }),
      stop: row.getByRole("button", { name: "Stop retrying" }),
      saved: async () =>
        (await readOutbox(page)).find(({ id }) => id === item.id)!,
      /** Holds the next lookup of the receipt of this record. */
      hold: () => hold(page, `**/api/v1/receipts/*${item.id.slice(5)}`),
    };
  });
}
/**
 * Opens the page of the compromise notice and approves a cutoff. The key is
 * the selected one, or one that a handover retired. Returns the last step.
 */
async function approvedNotice(page: Page, key: "selected" | "retired") {
  const { identity } = await createIdentity(page);
  await openWord(page, "cukta");
  await page
    .locator("article.definition")
    .first()
    .getByRole("button", { name: "Endorse" })
    .click();
  await acceptFirstSignature(page, "Sign endorsement");
  const status = page.locator("#app > [role=status]");
  await expect(status).toHaveText("Your endorsement is published.");
  await page.getByRole("link", { name: /key (unlocked|locked)/ }).click();
  if (key === "retired") {
    await page.getByRole("link", { name: "Start" }).click();
    await createSuccessor(page);
    await tickHandoverApprovals(page);
    await page.getByRole("button", { name: "Sign the handover" }).click();
    await expect(
      page.getByRole("region", { name: "Handover status" }),
    ).toContainText("Both events delivered.");
    await expect
      .poll(async () =>
        (await readOutbox(page)).every(
          ({ peers }) => peers.self.state === "accepted",
        ),
      )
      .toBe(true);
  }
  await page.getByRole("link", { name: /^Report ed25519 / }).click();
  if (key === "retired")
    await page.getByLabel("Which key").selectOption(identity);
  await page
    .getByRole("list", { name: "Own records in causal order" })
    .getByRole("checkbox")
    .first()
    .check();
  await page
    .getByRole("checkbox", { name: /I'm reporting .+ as stolen/ })
    .check();
  return async () => {
    await page.getByRole("button", { name: "Sign the notice" }).click();
    if (key === "retired") {
      const dialog = page.getByRole("dialog", {
        name: /^Unlock /,
      });
      await dialog.getByLabel(/^Passphrase for /).fill(PASSPHRASE);
      await dialog.getByRole("button", { name: "Unlock" }).click();
    }
    await expect(status).toContainText("This browser saved a theft notice");
  };
}
const savedNotice = async (page: Page) =>
  (await readOutbox(page)).find(
    ({ label }) => label.action === "compromise notice",
  )!;
for (const [key, failure] of [
  ["selected", "503"],
  ["selected", "403"],
  ["selected", "lost reply"],
  ["selected", "failed save"],
  ["retired", "503"],
  ["retired", "403"],
] as const)
  test(`a compromise notice of a ${key} key gets one first attempt with a ${failure}`, async ({
    page,
  }) => {
    const sign = await approvedNotice(page, key);
    await page.route("**/api/v1/events", async (route) => {
      if (failure === "lost reply") {
        expect((await route.fetch()).status()).toBe(201);
        return route.abort("connectionreset");
      }
      return route.fulfill({
        status: failure === "403" ? 403 : 503,
        headers: failure === "403" ? {} : { "retry-after": "120" },
        json: { message: "Not now." },
      });
    });
    if (failure === "failed save") {
      // Without a timer, only another turn can try the save again.
      await freeze(page);
      await abortOutboxWrites(page, "unknown", 100);
    }
    const { posts, lookups } = deliveryRequests(page);
    await sign();
    if (failure === "failed save")
      await expect.poll(() => outboxAborts(page)).toBeGreaterThan(0);
    else
      await expect
        .poll(async () => (await savedNotice(page)).peers.self.attempts)
        .toBeGreaterThan(0);
    await page.waitForTimeout(2_000);
    const { id, transport, peers } = await savedNotice(page);
    expect(posts).toEqual([transport]);
    // A page can ask for the receipt of the earlier judgment, until the view
    // shows that record.
    expect(lookups).not.toContain(id);
    if (failure === "failed save")
      return expect(await outboxAborts(page)).toBe(1);
    expect(peers.self).toMatchObject({
      attempts: 1,
      state: failure === "403" ? "refused" : "unknown",
    });
    if (failure === "503")
      expect(peers.self.nextAttempt! - Date.now()).toBeGreaterThan(100_000);
  });

test("a compromise notice is sent at once in a browser that reports no connection", async ({
  page,
}) => {
  const sign = await approvedNotice(page, "selected");
  const { posts, lookupsBeforePost } = deliveryRequests(page);
  // The report of a browser can be wrong. The attempt then asks for a receipt
  // first, so that a failed request shows that nothing was sent.
  await page.evaluate(() =>
    Object.defineProperty(navigator, "onLine", { get: () => false }),
  );
  await sign();
  await expect
    .poll(async () =>
      (await readOutbox(page)).every(
        ({ peers }) => peers.self.state === "accepted",
      ),
    )
    .toBe(true);
  const { id, transport } = await savedNotice(page);
  expect(posts).toEqual([transport]);
  // A page can also ask for the receipt after admission while the view catches up.
  expect(lookupsBeforePost(id, transport)).toHaveLength(1);
});

/** The number of attempts of each record that ended with an outcome. */
const attempts = async (page: Page) =>
  (await readOutbox(page)).map((row) => row.peers.self.attempts);
const busyServer = async (page: Page) => {
  const server = { busy: true };
  await page.route("**/api/v1/events", (route) =>
    server.busy
      ? route.fulfill({ status: 503, json: { message: "Busy." } })
      : route.continue(),
  );
  return server;
};
/** Publishes to a busy server. The page stays on the saved publication. */
async function failedPublication(page: Page) {
  await createIdentity(page);
  await publishDraft(page);
  await page.clock.install();
  const server = await busyServer(page);
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await acceptFirstSignature(page);
  const saved = page.getByRole("region", { name: "Saved publication" });
  const retry = saved.getByRole("button", { name: "Try now" });
  await expect.poll(() => attempts(page)).toEqual([1, 1]);
  await expect(retry).toBeEnabled();
  return { server, saved, retry, status: saved.locator("[aria-live]") };
}
/** Signs a handover while the server is busy. */
async function failedHandover(page: Page) {
  await createIdentity(page);
  await page.getByRole("link", { name: "Start" }).click();
  await createSuccessor(page);
  await tickHandoverApprovals(page);
  await page.clock.install();
  const server = await busyServer(page);
  await page.getByRole("button", { name: "Sign the handover" }).click();
  const banner = page.getByRole("region", { name: "Handover status" });
  await expect(banner).toContainText(
    "Transfer unconfirmed. Acceptance unconfirmed.",
  );
  await expect.poll(() => attempts(page)).toEqual([1, 1]);
  return { server, banner };
}
/**
 * Lets the time of the next automatic attempts come. `during` runs while the
 * first of them asks for its receipt. The result comes after both failed.
 */
async function failAgain(
  page: Page,
  wait: number,
  ended: number,
  during: () => Promise<unknown>,
) {
  const lookup = await hold(page, "**/api/v1/receipts/*");
  await page.clock.fastForward(wait);
  await lookup.seen;
  await during();
  lookup.release();
  await expect.poll(() => attempts(page)).toEqual([ended, ended]);
}
/** Changes the state of each waiting record two times, with no new attempt. */
async function loseConnection(page: Page) {
  for (const offline of [true, false]) {
    await page.context().setOffline(offline);
    await page.waitForTimeout(300);
  }
}
const historyLength = (page: Page) => page.evaluate(() => history.length);

for (const how of [...presses, finger]) {
  for (const change of ["changes", "leaves"] as const)
    test(`Try now pressed with ${how} works once while the record above ${change}`, async ({
      page,
      browserName,
    }) => {
      test.skip(how === finger && browserName !== "chromium");
      const [first, second] = await refusedRecords(page, 2);
      if (change === "changes")
        await page.route("**/api/v1/events", (route) =>
          route.fulfill({ status: 503, json: { message: "Busy." } }),
        );
      const { posts, lookups } = deliveryRequests(page);
      const lookup = await first.hold();
      await first.retry.click();
      await lookup.seen;
      const release = await press(page, second.retry, how);
      lookup.release();
      await expect
        .poll(async () => (await first.saved()).peers.self.state)
        .toBe(change === "changes" ? "unknown" : "accepted");
      await page.waitForTimeout(300);
      await release();
      await expect.poll(() => posts.length).toBe(2);
      await expect(first.row).toHaveCount(change === "changes" ? 1 : 0);
      await page.waitForTimeout(300);
      expect(lookups).toEqual([first.item.id, second.item.id]);
      expect(posts).toEqual([first.item.transport, second.item.transport]);
    });

  test(`a press with ${how} on a control of a record that finishes does nothing`, async ({
    page,
    browserName,
  }) => {
    test.skip(how === finger && browserName !== "chromium");
    const [first, second] = await refusedRecords(page, 2);
    const lookup = await first.hold();
    await first.retry.click();
    await lookup.seen;
    const box = (await first.stop.boundingBox())!;
    const release = await press(page, first.stop, how);
    lookup.release();
    await expect(first.row).toHaveCount(0);
    // The same control of the next record is under the pointer now.
    const next = (await second.stop.boundingBox())!;
    expect(Math.abs(next.y - box.y)).toBeLessThan(box.height / 2);
    await release();
    await page.waitForTimeout(700);
    await expect(page.locator("#app > [role=status]")).toHaveText("Delivered.");
    expect((await first.saved()).stopped).toBe(false);
    expect((await second.saved()).stopped).toBe(false);
  });

  test(`Try now of a saved publication pressed with ${how} works once while its records change`, async ({
    page,
    browserName,
  }) => {
    test.skip(how === finger && browserName !== "chromium");
    const { server, saved, retry } = await failedPublication(page);
    server.busy = false;
    const { posts, lookups } = deliveryRequests(page);
    const release = await press(page, retry, how);
    await loseConnection(page);
    await release();
    await expect(saved).toContainText("All 2 signed records were accepted.");
    expect(lookups).toHaveLength(2);
    expect(posts).toHaveLength(2);
  });

  test(`Try now of a saved publication pressed with ${how} works once while an automatic attempt starts`, async ({
    page,
    browserName,
  }) => {
    test.skip(how === finger && browserName !== "chromium");
    const { server, saved, retry, status } = await failedPublication(page);
    server.busy = false;
    const url = page.url();
    const { posts, lookups } = deliveryRequests(page);
    const lookup = await hold(page, "**/api/v1/receipts/*");
    const release = await press(page, retry, how);
    await page.clock.fastForward(16_000);
    await lookup.seen;
    await page.waitForTimeout(300);
    await expect(status).toHaveText("Saved. Outcome unconfirmed.");
    await release();
    // Now the page's own Try now waits for the attempt that runs.
    await expect(status).toHaveText("Saved. Sending.");
    await expect(retry).toBeDisabled();
    lookup.release();
    await expect(saved).toContainText("All 2 signed records were accepted.");
    expect(lookups).toHaveLength(2);
    expect(posts).toHaveLength(2);
    expect(page.url()).toBe(url);
  });
}

test("automatic attempts after a failure change only the lines of a saved publication", async ({
  page,
}) => {
  const { saved, retry } = await failedPublication(page);
  await retry.focus();
  const shown = await saved.evaluateHandle((box) => {
    const shown: string[] = [];
    const look = () => {
      const now = [
        box.className,
        box.querySelector("[aria-live]")!.textContent,
        ...[...box.querySelectorAll("a, button")].map(
          (control) =>
            `${control.textContent}${control === document.activeElement ? " has the focus" : ""}`,
        ),
      ].join(", ");
      if (shown.at(-1) !== now) shown.push(now);
    };
    look();
    new MutationObserver(look).observe(box, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    return shown;
  });
  const lines = saved.getByRole("list");
  for (const [index, wait] of [16_000, 31_000].entries())
    await failAgain(page, wait, index + 2, () =>
      expect(lines).toContainText("Checking whether the server already has"),
    );
  expect(await shown.jsonValue()).toEqual([
    "notice, Saved. Outcome unconfirmed., See Not delivered, Try now has the focus, Open the record, Retry reading",
  ]);
});

test("the handover status announces its headline and no step of an attempt", async ({
  page,
}) => {
  const { server, banner } = await failedHandover(page);
  const heard = await banner.evaluateHandle((box) => {
    const heard: string[] = [];
    const listen = () => {
      const now = [box, ...box.querySelectorAll<HTMLElement>("*")]
        .filter((node) => node.matches("[aria-live]"))
        .map((node) => (node as HTMLElement).innerText)
        .join(" ");
      if (heard.at(-1) !== now) heard.push(now);
    };
    listen();
    new MutationObserver(listen).observe(box, {
      characterData: true,
      childList: true,
      subtree: true,
    });
    return heard;
  });
  await failAgain(page, 16_000, 2, () =>
    expect(banner).toContainText("Checking whether the server already has"),
  );
  expect(await heard.jsonValue()).toEqual([
    "Transfer unconfirmed. Acceptance unconfirmed.",
  ]);
  server.busy = false;
  await page.clock.fastForward(31_000);
  await expect(banner).toContainText("Both events delivered.");
  expect((await heard.jsonValue()).at(-1)).toMatch(/^Both events delivered\./);
});

test("the link of a handover pressed with the mouse opens one page while its records change", async ({
  page,
}) => {
  const { banner } = await failedHandover(page);
  const before = await historyLength(page);
  const release = await press(
    page,
    banner.getByRole("link", { name: "Not delivered" }),
    "mouse",
  );
  await loseConnection(page);
  await release();
  await expect(page).toHaveTitle("Not delivered · jbovlacku");
  expect(await historyLength(page)).toBe(before + 1);
});

test("the header marker pressed with the mouse opens one page while a record changes", async ({
  page,
}) => {
  await refusedRecords(page, 1);
  await page.goto("/about");
  await expect(page.locator("main h1")).toBeAttached();
  const before = await historyLength(page);
  const release = await press(
    page,
    page.getByRole("link", { name: "1 not delivered" }),
    "mouse",
  );
  await loseConnection(page);
  await release();
  await expect(page).toHaveTitle("Not delivered · jbovlacku");
  expect(await historyLength(page)).toBe(before + 1);
});

for (const how of ["mouse", finger] as const)
  test(`Retained records pressed with ${how} opens while a record leaves the list above`, async ({
    page,
    browserName,
  }) => {
    test.skip(how === finger && browserName !== "chromium");
    const [first, second] = await refusedRecords(page, 3);
    await first.retry.click();
    const retained = page.locator("details", { hasText: "Retained records" });
    await expect(retained).toBeVisible();
    const lookup = await second.hold();
    await second.retry.click();
    await lookup.seen;
    const release = await press(page, retained.locator("summary"), how);
    lookup.release();
    await expect
      .poll(async () => (await second.saved()).peers.self.state)
      .toBe("accepted");
    await page.waitForTimeout(300);
    await release();
    await expect(retained).toHaveAttribute("open", "");
    await expect(retained.getByRole("listitem")).toHaveCount(2);
  });

test("a list read for another tab keeps the retry saved while it runs", async ({ page, context }) => {
  const other = await context.newPage();
  await other.goto("/outbox");
  await expect(other.getByText("No unfinished records.")).toBeVisible();
  await page.goto("/outbox");
  await expect(page.getByText("No unfinished records.")).toBeVisible();
  await freeze(page);
  const item = await queueProfile(page);
  const { posts } = deliveryRequests(page);
  await page.route("**/api/v1/events", (route) =>
    posts.length === 1
      ? route.fulfill({ status: 503, json: { message: "Busy." } })
      : route.continue(),
  );
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
    const store = LocalStore.prototype;
    const engine = DeliveryEngine.prototype;
    const merge = store.mergeOutbox;
    const items = engine.items;
    const tick = engine.tick;
    let read!: () => void, finish!: () => void;
    const reading = new Promise<void>((resolve) => { read = resolve; });
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    engine.tick = async function () {
      await tick.call(this);
      finish();
    };
    store.mergeOutbox = async function (...args: unknown[]) {
      const result = await merge.apply(this, args);
      if (result?.peers.self.state === "unknown") {
        store.mergeOutbox = merge;
        // Delay the return of the saved 503 until the other tab's read starts.
        engine.items = async function () {
          engine.items = items;
          read();
          await finished;
          return items.call(this);
        };
        document.body.dataset.saving = "yes";
        await reading;
      }
      return result;
    };
  });
  await wake(page, "online");
  await expect(page.locator("body")).toHaveAttribute("data-saving", "yes");
  await other.evaluate(async () => {
    const { tellOtherTabs } = await import(String("/src/data/api.ts"));
    tellOtherTabs();
  });
  await expect.poll(async () => {
    await page.clock.runFor(250);
    return page.getByText(/Next receipt check in/).count();
  }).toBe(1);
  const due = (await readOutbox(page))[0].peers.self.nextAttempt!;
  await page.clock.fastForward(due - await page.evaluate(() => Date.now()) + 1);
  await expect.poll(() => posts).toEqual([item.transport, item.transport]);
});
