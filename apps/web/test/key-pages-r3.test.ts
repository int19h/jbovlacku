import { test, expect, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  corePath,
  createIdentity,
  hold,
  transferFixture,
} from "./helpers.ts";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const status = (page: Page) => page.locator("#app > [role=status]");

async function touching(page: Page) {
  return page.evaluate(() => {
    const shown = (node: Element) => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const gap = (a: HTMLElement, b: HTMLElement) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      const overlap =
        Math.min(ar.right, br.right) - Math.max(ar.left, br.left);
      if (overlap <= 1) return null;
      return Math.round(br.top - ar.bottom);
    };
    const name = (node: HTMLElement) =>
      `${node.tagName}.${String(node.className)} ${node.getAttribute("aria-label") ?? ""}`.slice(
        0,
        90,
      );
    const hits: string[] = [];
    for (const root of document.querySelectorAll(
      "main form, main section, main .notice",
    )) {
      if (!(root instanceof HTMLElement) || !shown(root)) continue;
      const kids = [...root.children].filter(shown) as HTMLElement[];
      for (let i = 0; i + 1 < kids.length; i += 1) {
        const space = gap(kids[i], kids[i + 1]);
        if (space !== null && space <= 0)
          hits.push(
            `${name(root)}: ${name(kids[i])} -> ${name(kids[i + 1])} ${space}`,
          );
      }
      if (!root.classList.contains("notice")) continue;
      const next = root.nextElementSibling;
      if (!(next instanceof HTMLElement) || !shown(next)) continue;
      const space = gap(root, next);
      if (space !== null && space <= 0)
        hits.push(`beside notice: ${name(root)} -> ${name(next)} ${space}`);
    }
    return hits;
  });
}

async function focusState(page: Page) {
  return page.evaluate(() => {
    const node = document.activeElement as HTMLElement | null;
    const disabled =
      node instanceof HTMLInputElement ||
      node instanceof HTMLButtonElement ||
      node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement
        ? node.disabled
        : false;
    return {
      tag: node?.tagName ?? "",
      disabled,
      shown: node ? node.getClientRects().length > 0 : false,
    };
  });
}

test("a redraw lands on the first enabled control", async ({ page }) => {
  test.setTimeout(180000);
  const identity = await createIdentity(page);
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        code: "busy",
        message: "The history read failed.",
        event: null,
        field: null,
      }),
    }),
  );
  await page.goto(
    `/identity/compromise?key=${encodeURIComponent(identity.identity)}`,
  );
  const retry = page.locator("main").getByRole("button", { name: "Retry", exact: true });
  await retry.focus();
  await page.unroute("**/api/v1/identity-heads/**");
  await retry.press("Enter");
  await expect(
    page.getByText("This key has no known records."),
  ).toBeVisible();
  const afterRetry = await focusState(page);
  expect(afterRetry.tag).not.toBe("BODY");
  expect(afterRetry.disabled).toBe(false);
  expect(afterRetry.shown).toBe(true);
  await expect(
    page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }),
  ).toBeFocused();

  await page
    .getByRole("checkbox", { name: /disabling all authority/ })
    .check();
  await page
    .getByRole("checkbox", { name: /I'm reporting .+ as stolen/ })
    .check();
  const gate = await hold(page, "**/api/v1/identity-heads/**");
  await page.getByRole("button", { name: "Sign the notice" }).click();
  const dialog = page.getByRole("dialog", { name: /^Unlock / });
  await dialog.getByLabel(/^Passphrase for /).fill(PASSPHRASE);
  await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
  await gate.seen;
  const posted = await page.evaluate(
    async ({ corePath, passphrase }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { unlockKey, createKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      const backup = await store.get("keys", "selected");
      const successor = await createKey(passphrase);
      const transfer = await signWith(
        await unlockKey(backup, passphrase),
        backup.identity,
        [],
        {
          kind: "identity.transfer",
          successor: successor.backup.identity,
        },
      );
      const response = await fetch("/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(transfer),
      });
      return response.ok ? "posted" : await response.text();
    },
    { corePath, passphrase: PASSPHRASE },
  );
  expect(posted).toBe("posted");
  gate.release();
  await expect(status(page)).toContainText(
    "The history changed. Review it and approve again.",
    { timeout: 20000 },
  );
  const afterHistory = await focusState(page);
  expect(afterHistory.tag).not.toBe("BODY");
  expect(afterHistory.disabled).toBe(false);
  expect(afterHistory.shown).toBe(true);
});

test("forms, sections, and notices keep a gap at 390 px", async ({ page }) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 390, height: 844 });
  const hits: string[] = [];
  const collect = async (label: string, target: Page) => {
    for (const hit of await touching(target)) hits.push(`${label}: ${hit}`);
  };
  const identity = await createIdentity(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await collect("identity", page);
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await expect(
    page.getByRole("form", { name: "Import an encrypted backup" }),
  ).toBeVisible();
  await collect("import", page);
  await page.getByRole("button", { name: "Test the backup", exact: true }).click();
  await expect(
    page.getByRole("form", { name: "Test the backup" }),
  ).toBeVisible();
  await collect("backup test", page);

  await page.goto(
    `/identity/compromise?key=${encodeURIComponent("ed25519:" + "aa".repeat(32))}`,
  );
  await expect(page.getByText("This browser can't find that key.")).toBeVisible();
  await collect("unknown key", page);

  await page.goto(
    `/identity/compromise?key=${encodeURIComponent(identity.identity)}`,
  );
  await expect(
    page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }),
  ).toBeVisible();
  await collect("compromise", page);

  await page.goto("/identity/transfer");
  await expect(
    page.getByRole("heading", { name: "1. Create and back up the new key" }),
  ).toBeVisible();
  await collect("handover", page);

  const origin = new URL(page.url()).origin;
  const bare = await page.context().browser()!.newContext();
  const empty = await bare.newPage();
  await empty.setViewportSize({ width: 390, height: 844 });
  await empty.goto(`${origin}/identity`);
  await expect(empty.getByRole("form", { name: "Create a key" })).toBeVisible();
  await collect("create", empty);
  await empty.goto(`${origin}/identity/transfer`);
  await expect(empty.getByText("Create or restore your key first.")).toBeVisible();
  await collect("handover empty", empty);
  await empty.goto(
    `${origin}/identity/compromise?key=${encodeURIComponent("ed25519:" + "aa".repeat(32))}`,
  );
  await expect(empty.getByText("There is no key in this browser.")).toBeVisible();
  await collect("compromise empty", empty);
  await bare.close();

  const recoveryBrowser = await page.context().browser()!.newContext();
  const recoveryPage = await recoveryBrowser.newPage();
  await recoveryPage.setViewportSize({ width: 390, height: 844 });
  const data = await transferFixture(recoveryPage);
  await recoveryPage.setViewportSize({ width: 390, height: 844 });
  await recoveryPage.goto("/identity");
  await expect(
    recoveryPage.getByRole("textbox", { name: "Passphrase", exact: true }),
  ).toBeVisible();
  await collect("identity locked", recoveryPage);
  await recoveryPage.goto("/identity/transfer");
  await expect(
    recoveryPage.getByRole("form", { name: "Recover a lost acceptance" }),
  ).toBeVisible();
  await collect("recovery", recoveryPage);
  await recoveryBrowser.close();
  expect(data.transfer.id).toBeTruthy();
  expect(hits).toEqual([]);
});

test("ten redraws leave one watch for each visible card", async ({ page }) => {
  test.setTimeout(180000);
  const backup = await createIdentity(page);
  const retired = "ed25519:" + "ab".repeat(32);
  await page.evaluate(async ({ identity, retired }) => {
    const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = DeliveryEngine.prototype.follow;
    (window as unknown as { __deliveryWatches: number }).__deliveryWatches = 0;
    DeliveryEngine.prototype.follow = function (listener: () => void) {
      const state = window as unknown as { __deliveryWatches: number };
      state.__deliveryWatches += 1;
      const end = original.call(this, listener);
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        state.__deliveryWatches -= 1;
        return end();
      };
    };
    const store = new LocalStore();
    await store.put("keys", `handover-of:${identity}`, {
      old: retired,
      successor: identity,
      transfer: "jve1:" + "ab".repeat(32),
      accept: "jve1:" + "ef".repeat(32),
      signedAt: 1,
    });
  }, { identity: backup.identity, retired });
  await page.evaluate(() => {
    const anchor = document.createElement("a");
    anchor.href = "/identity";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  });
  const card = page.getByRole("region", { name: "Handover status" });
  await expect(card).toBeVisible();
  const counts = () =>
    page.evaluate(() => {
      const state = window as unknown as { __deliveryWatches: number };
      const cards = document.querySelectorAll(
        'main [aria-label="Handover status"], main [aria-label^="Notice status"], main [aria-label^="Delivery for"]',
      ).length;
      return { watches: state.__deliveryWatches, cards };
    });
  const oneEach = async () => {
    const got = await counts();
    return got.cards > 0 && got.watches === got.cards
      ? "ok"
      : JSON.stringify(got);
  };
  await expect.poll(oneEach).toBe("ok");
  const file = {
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  };
  for (let time = 0; time < 10; time += 1) {
    await page.getByRole("button", { name: "Import", exact: true }).click();
    const form = page.getByRole("form", { name: "Import an encrypted backup" });
    const pass = form.getByLabel("Backup passphrase");
    await form.getByLabel("Backup file").setInputFiles(file);
    await pass.fill(PASSPHRASE);
    await form.getByRole("button", { name: "Open backup locally" }).click();
    await expect(pass).toBeHidden();
    await expect(status(page)).toContainText("The backup opened locally.");
    await expect(card).toBeVisible();
  }
  await expect.poll(oneEach, { timeout: 15000 }).toBe("ok");
  const parked = await page.evaluate(async () => {
    const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { renderExisting } = await import(String("/src/pages/handover.ts"));
    const state = window as unknown as { __deliveryWatches: number };
    const before = state.__deliveryWatches;
    const container = document.createElement("div");
    renderExisting(
      container,
      { delivery: new DeliveryEngine(new LocalStore()) } as never,
      {
        old: "ed25519:" + "11".repeat(32),
        successor: "ed25519:" + "22".repeat(32),
        transfer: "jve1:" + "33".repeat(32),
        accept: "jve1:" + "44".repeat(32),
        signedAt: 1,
      },
      "Handover status",
      AbortSignal.abort(),
    );
    return {
      before,
      after: state.__deliveryWatches,
      connected: container.isConnected,
    };
  });
  expect(parked.connected).toBe(false);
  expect(parked.after).toBe(parked.before);
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(page.getByRole("heading", { name: "About jbovlacku" })).toBeVisible();
  await expect.poll(counts).toEqual({ watches: 0, cards: 0 });
});

test("a changed recovery search focuses the new form", async ({ page }) => {
  test.setTimeout(180000);
  const data = await transferFixture(page);
  await page.goto("/identity/transfer");
  const form = page.getByRole("form", { name: "Recover a lost acceptance" });
  await expect(form).toBeVisible();
  const file = {
    name: "successor.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(data.successor)),
  };
  await form.getByLabel("Successor backup file").setInputFiles(file);
  await form.getByLabel("Successor backup passphrase").fill(PASSPHRASE);
  await form
    .getByRole("checkbox", { name: /I checked the successor fingerprint/ })
    .check();
  await form
    .getByRole("checkbox", { name: /undiscovered acceptance/ })
    .check();
  const gate = await hold(page, "**/api/v1/identity-heads/**");
  await form
    .getByRole("button", { name: "Sign one recovery acceptance" })
    .click();
  await gate.seen;
  const posted = await page.evaluate(
    async ({ corePath, passphrase, old, previous }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const judgment = await signWith(
        await unlockKey(old, passphrase),
        old.identity,
        [previous],
        { kind: "judgment.set", target: previous, value: "bless" },
      );
      const response = await fetch("/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(judgment),
      });
      return response.ok ? "posted" : await response.text();
    },
    {
      corePath,
      passphrase: PASSPHRASE,
      old: data.old,
      previous: data.transfer.id,
    },
  );
  expect(posted).toBe("posted");
  gate.release();
  await expect(status(page)).toContainText(
    "The acceptance search changed. Review the new result before recovery.",
    { timeout: 20000 },
  );
  const after = await focusState(page);
  expect(after.tag).not.toBe("BODY");
  expect(after.disabled).toBe(false);
  expect(after.shown).toBe(true);
  await expect(page.getByLabel("Successor backup file")).toBeFocused();
});
