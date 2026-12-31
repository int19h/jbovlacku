import { test, expect, type Page } from "@playwright/test";
import {
  createIdentity,
  createSuccessor,
  guardLinuxWebKitEd25519,
  PASSPHRASE,
  tickHandoverApprovals,
} from "./helpers.ts";

test("key creation refuses a short passphrase with a persistent inline error", async ({
  page,
}) => {
  await page.goto("/identity");
  await page.getByLabel("New passphrase", { exact: true }).fill("a");
  await page.getByLabel("Repeat passphrase").fill("a");
  await page.getByRole("button", { name: "Create a key" }).click();
  const alert = page
    .getByRole("form", { name: "Create a key" })
    .getByRole("alert");
  await expect(alert).toHaveText("Use at least 12 characters.");
  await expect(alert).toBeVisible();
  await expect(
    page.getByLabel("New passphrase", { exact: true }),
  ).toBeVisible();
  await page
    .getByLabel("New passphrase", { exact: true })
    .fill("long enough passphrase");
  await page.getByLabel("Repeat passphrase").fill("different passphrase");
  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(alert).toHaveText("The passphrases do not match.");
});

test("backup test and import errors stay inline by the field", async ({
  page,
  browser,
}) => {
  const backup = await createIdentity(page);
  await page.getByRole("button", { name: "Test the backup" }).click();
  const form = page.getByRole("form", { name: "Test the backup" });
  await form.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await form.getByLabel("Backup passphrase").fill("wrong passphrase");
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(form.getByRole("alert")).toHaveText(
    "This file did not unlock with that passphrase.",
  );
  await expect(form.getByRole("alert")).toBeVisible();

  const context = await browser.newContext();
  const restored = await context.newPage();
  await restored.goto("/identity");
  const importForm = restored.getByRole("form", {
    name: "Import an encrypted backup",
  });
  await importForm.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await importForm.getByLabel("Backup passphrase").fill("wrong");
  await restored.getByRole("button", { name: "Open backup locally" }).click();
  await expect(importForm.getByRole("alert")).toHaveText(
    "This file did not unlock with that passphrase.",
  );
  await expect(importForm.getByRole("alert")).toBeVisible();
  await context.close();
});

test("a failed import of the existing key keeps its form, alert and focus", async ({
  page,
}) => {
  const backup = await createIdentity(page);
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const form = page.getByRole("form", {
    name: "Import an encrypted backup",
  });
  await form.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await form.getByLabel("Backup passphrase").fill("wrong passphrase");
  await form.getByRole("button", { name: "Open backup locally" }).click();
  await expect(form.getByRole("alert")).toHaveText(
    "This file did not unlock with that passphrase.",
  );
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form).toBeVisible();
  await expect(form.getByLabel("Backup passphrase")).toBeFocused();
});

test("unlock uses its own message and focus lands on the Unlocked status text", async ({
  page,
}) => {
  const backup = await createIdentity(page);
  void backup;
  await page.getByRole("button", { name: "Test the backup" }).click();
  const form = page.getByRole("form", { name: "Test the backup" });
  await form.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await form.getByLabel("Backup passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Run the test" }).click();
  await expect(
    page.getByText("Your backup test passed in this browser."),
  ).toBeVisible();
  await expect(page.locator("main h1")).toBeFocused();

  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  await page.getByLabel("Passphrase", { exact: true }).fill("wrong");
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "That passphrase did not unlock the key.",
  );
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Passphrase", { exact: true }).press("Enter");
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await expect(page.getByText("Unlocked", { exact: true })).toBeFocused();
  // A second Enter must not lock the key again.
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await expect(page.getByText("Locked", { exact: true })).toHaveCount(0);
  // A held Enter, whose repeats arrive after the unlock, must not either.
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Passphrase", { exact: true }).focus();
  await page.keyboard.down("Enter");
  await page.waitForTimeout(700);
  await page.keyboard.up("Enter");
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await expect(page.getByText("Locked", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Unlocked", { exact: true })).toBeFocused();
});

test("handover banner keeps the delivery link out of the sentence and follows delivery updates", async ({
  page,
}) => {
  await createIdentity(page);
  let posts = 0;
  await page.route("**/api/v1/events", async (route) => {
    posts++;
    if (posts >= 2) {
      await route.fulfill({
        status: 503,
        json: { code: "busy", message: "Later.", event: null, field: null },
      });
      return;
    }
    await route.continue();
  });
  await page.getByRole("link", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "Move to a new key" }),
  ).toBeVisible();
  await createSuccessor(page);
  const sign = page.getByRole("button", { name: "Sign the handover" });
  await tickHandoverApprovals(page);
  await expect(sign).toBeEnabled();
  await sign.click();
  const banner = page.getByRole("region", { name: "Handover status" });
  await expect(banner).toContainText(
    "Transfer delivered. Acceptance unconfirmed.",
  );
  await expect(banner.getByRole("button", { name: "Check again" })).toHaveCount(
    0,
  );
  const sentence = banner.getByText(
    "Retries reuse the stored events and look the receipt up by event ID first. No replacement acceptance is ever signed automatically. Retry or resume delivery from Not delivered.",
    { exact: true },
  );
  await expect(sentence).toBeVisible();
  await expect(sentence.getByRole("link")).toHaveCount(0);
  // Delivery from a second page of the same browser updates this banner
  // through the delivery notification, without any manual re-check.
  await page.unrouteAll({ behavior: "ignoreErrors" });
  const other = await page.context().newPage();
  await other.goto("/outbox");
  await other.getByRole("button", { name: "Try now" }).click();
  await expect(other.locator("#app > [role=status]")).toHaveText("Delivered.");
  await other.close();
  const notDelivered = banner.getByRole("link", { name: "Not delivered" });
  await notDelivered.focus();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(banner).toContainText("Both events delivered.");
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""),
    )
    .toContain("Both events delivered.");
});

test("a delayed banner refresh does not steal focus moved elsewhere", async ({
  page,
}) => {
  await createIdentity(page);
  let posts = 0;
  await page.route("**/api/v1/events", async (route) => {
    posts++;
    if (posts === 2) {
      await route.fulfill({
        status: 503,
        json: { code: "busy", message: "Later.", event: null, field: null },
      });
      return;
    }
    await route.continue();
  });
  await page.getByRole("link", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "Move to a new key" }),
  ).toBeVisible();
  await createSuccessor(page);
  const sign = page.getByRole("button", { name: "Sign the handover" });
  await tickHandoverApprovals(page);
  await expect(sign).toBeEnabled();
  await sign.click();
  const banner = page.getByRole("region", { name: "Handover status" });
  await expect(banner).toContainText(
    "Transfer delivered. Acceptance unconfirmed.",
  );
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.list;
    LocalStore.prototype.list = async function (store: string) {
      if (store === "outbox") {
        LocalStore.prototype.list = original;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return original.call(this, store);
    };
  });
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  const search = page.getByLabel("Search words and meanings");
  await search.focus();
  await expect(search).toBeFocused();
  await page.waitForTimeout(700);
  await expect(search).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("banner notifications restore focus to the same control", async ({
  page,
}) => {
  await createIdentity(page);
  let posts = 0;
  await page.route("**/api/v1/events", async (route) => {
    posts++;
    if (posts === 2) {
      await route.fulfill({
        status: 503,
        json: { code: "busy", message: "Later.", event: null, field: null },
      });
      return;
    }
    await route.continue();
  });
  await page.getByRole("link", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "Move to a new key" }),
  ).toBeVisible();
  await createSuccessor(page);
  const sign = page.getByRole("button", { name: "Sign the handover" });
  await tickHandoverApprovals(page);
  await expect(sign).toBeEnabled();
  await sign.click();
  const banner = page.getByRole("region", { name: "Handover status" });
  await expect(banner).toContainText(
    "Transfer delivered. Acceptance unconfirmed.",
  );
  const notDelivered = banner.getByRole("link", { name: "Not delivered" });
  await notDelivered.focus();
  await expect(notDelivered).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await page.waitForTimeout(300);
  await expect(notDelivered).toBeFocused();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

async function refusedBanner(page: Page) {
  await createIdentity(page);
  await page.route("**/api/v1/events", (route) =>
    route.fulfill({
      status: 403,
      json: { code: "refused", message: "Refused.", event: null, field: null },
    }),
  );
  await page.getByRole("link", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "Move to a new key" }),
  ).toBeVisible();
  await createSuccessor(page);
  const sign = page.getByRole("button", { name: "Sign the handover" });
  await tickHandoverApprovals(page);
  await expect(sign).toBeEnabled();
  await sign.click();
  const banner = page.getByRole("region", { name: "Handover status" });
  await expect(banner).toContainText(/Acceptance:.*refused/);
  return banner;
}

async function deliverFromOtherPage(page: Page, context: any) {
  const other = await context.newPage();
  await other.goto("/outbox");
  const row = other
    .locator("[data-outbox-record]")
    .filter({ hasText: /accept/i })
    .filter({ has: other.getByRole("button", { name: "Try now" }) });
  await row.getByRole("button", { name: "Try now" }).click();
  await expect(other.locator("#app > [role=status]")).toHaveText("Delivered.");
  const stored = await other.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().list("outbox")).map(
      (item: any) => item.peers.self.state,
    );
  });
  expect(stored).toEqual(["accepted", "accepted"]);
  await other.close();
}

test("a failed list read keeps the banner, and the next read shows a delivery of another page", async ({
  page,
  context,
}) => {
  const banner = await refusedBanner(page);
  await deliverFromOtherPage(page, context);
  await expect(banner).toContainText(/Acceptance:.*refused/);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.list;
    LocalStore.prototype.list = async function (store: string) {
      if (store !== "outbox") return original.call(this, store);
      LocalStore.prototype.list = original;
      throw new DOMException("One outbox read failed.", "AbortError");
    };
  });
  const wake = () =>
    page.evaluate(() => window.dispatchEvent(new Event("offline")));
  const notice = banner.locator("[data-handover-read-error]");
  await wake();
  await expect(notice).toBeVisible();
  await expect(banner).toContainText(/Acceptance:.*refused/);
  await wake();
  await expect(banner).toContainText("Both events delivered.");
  await expect(notice).toHaveCount(0);
});

test("stored-key unlock keeps concurrency and container errors truthful", async ({
  page,
}) => {
  const backup = await createIdentity(page);
  const messages = await page.evaluate(async () => {
    const { createKey, unlockKey } = await import(String("/src/data/keys.ts"));
    const created = await createKey("test passphrase with spaces");
    const first = unlockKey(
      created.backup,
      "test passphrase with spaces",
      true,
    );
    let concurrent = "";
    try {
      await unlockKey(created.backup, "test passphrase with spaces", true);
    } catch (error) {
      concurrent = String(error);
    }
    await first;
    let wrong = "";
    try {
      await unlockKey(created.backup, "wrong passphrase", true);
    } catch (error) {
      wrong = String(error);
    }
    let unsupported = "";
    try {
      await unlockKey({ ...created.backup, version: 2 }, "x", true);
    } catch (error) {
      unsupported = String(error);
    }
    return { concurrent, wrong, unsupported };
  });
  expect(messages.concurrent).toContain("Another backup is still opening.");
  expect(messages.wrong).toContain("That passphrase did not unlock the key.");
  const newerBackup =
    "A newer version of this app made this backup. Reload this page to get the newer version, then open the file again. The file stays as it is.";
  expect(messages.unsupported).toContain(newerBackup);
  await page.evaluate(async (value) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("keys", "selected", { ...value, version: 2 });
  }, backup);
  await page.goto("/identity");
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(newerBackup);
});

test("compromise unlock of a stored key uses the stored-key sentence", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: /^Report ed25519 / }).click();
  await expect(
    page.getByRole("heading", { name: "Report a stolen key" }),
  ).toBeVisible();
  await page.getByLabel(/I'm reporting/).check();
  await page.getByLabel(/disabling all authority/).check();
  await page.getByRole("button", { name: "Sign the notice" }).click();
  const dialog = page.locator("dialog[open]");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('input[type="file"]')).toHaveCount(0);
  await dialog.locator('input[type="password"]').fill("wrong");
  await dialog.getByRole("button", { name: "Unlock" }).click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "That passphrase did not unlock the key.",
  );
});

test("key work does not steal focus moved to the search field", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  const search = page.getByLabel("Search words and meanings");
  await page.getByLabel("Passphrase", { exact: true }).fill("wrong passphrase");
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await search.focus();
  await expect(page.getByRole("alert")).toHaveText(
    "That passphrase did not unlock the key.",
  );
  await expect(search).toBeFocused();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await search.focus();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await expect(search).toBeFocused();
});

test("unlock keeps the reading position when the reader clicks prose during the wait", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 550 });
  await createIdentity(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.evaluate(async () => {
    const { Session } = await import(String("/src/app/session.ts"));
    const original = Session.prototype.unlock;
    Session.prototype.unlock = async function (...args: any[]) {
      await new Promise<void>(
        (resolve) => ((window as any).releaseUnlock = resolve),
      );
      return original.apply(this, args as any);
    };
  });
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await page
    .getByText(/This site supplies the code that uses your key/)
    .click();
  const during = await page.evaluate(() => ({
    y: window.scrollY,
    tag: document.activeElement?.tagName,
  }));
  expect(during.tag).toBe("BODY");
  await page.evaluate(() => (window as any).releaseUnlock());
  await expect(page.getByText("Unlocked", { exact: true })).toBeAttached();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "Your key is unlocked for this session.",
  );
  await page.waitForTimeout(300);
  const settled = await page.evaluate(() => ({
    y: window.scrollY,
    tag: document.activeElement?.tagName,
  }));
  expect(settled.tag).toBe("BODY");
  expect(Math.abs(settled.y - during.y)).toBeLessThanOrEqual(40);
});

test("a failed import keeps focus moved to the backup file field", async ({
  page,
}) => {
  const backup = await createIdentity(page);
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const form = page.getByRole("form", {
    name: "Import an encrypted backup",
  });
  await form.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await form.getByLabel("Backup passphrase").fill("incorrect passphrase");
  await page.evaluate(() => {
    const original = File.prototype.text;
    File.prototype.text = async function () {
      File.prototype.text = original;
      await new Promise<void>(
        (resolve) => ((window as any).continueFile = resolve),
      );
      return original.call(this);
    };
  });
  await form.getByRole("button", { name: "Open backup locally" }).click();
  await form.getByLabel("Backup file").focus();
  await expect(form.getByLabel("Backup file")).toBeFocused();
  await page.evaluate(() => (window as any).continueFile());
  await expect(form.getByRole("alert")).toBeVisible();
  await expect(form.getByLabel("Backup file")).toBeFocused();
});

test("a passing backup test keeps focus moved to the download control", async ({
  page,
}) => {
  const backup = await createIdentity(page);
  const download = page.getByRole("button", {
    name: "Download the encrypted backup",
  });
  await page.getByRole("button", { name: "Test the backup" }).click();
  const testForm = page.getByRole("form", { name: "Test the backup" });
  await testForm.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await testForm.getByLabel("Backup passphrase").fill(PASSPHRASE);
  await page.evaluate(() => {
    const original = File.prototype.text;
    File.prototype.text = async function () {
      File.prototype.text = original;
      await new Promise<void>(
        (resolve) => ((window as any).continueFile = resolve),
      );
      return original.call(this);
    };
  });
  await testForm.getByRole("button", { name: "Run the test" }).click();
  await download.focus();
  await expect(download).toBeFocused();
  await page.evaluate(() => (window as any).continueFile());
  await expect(
    page.getByText("Your backup test passed in this browser."),
  ).toBeVisible();
  await expect(download).toBeFocused();
});

test("six emoji do not satisfy the 12-character minimum", async ({ page }) => {
  const emoji = "😀".repeat(6);
  expect([...emoji].length).toBe(6);
  await page.goto("/identity");
  await page.getByLabel("New passphrase", { exact: true }).fill(emoji);
  await page.getByLabel("Repeat passphrase").fill(emoji);
  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(
    page.getByRole("form", { name: "Create a key" }).getByRole("alert"),
  ).toHaveText("Use at least 12 characters.");
  await createIdentity(page);
  await page.getByRole("link", { name: "Start" }).click();
  await page.getByLabel("New passphrase for the new key").fill(emoji);
  await page.getByLabel("Repeat passphrase").fill(emoji);
  await page.getByRole("button", { name: "Create the new key" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Use at least 12 characters.",
  );
});

test("a failed import keeps focus on the body after the reader clicks prose", async ({
  page,
}) => {
  const backup = await createIdentity(page);
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const form = page.getByRole("form", {
    name: "Import an encrypted backup",
  });
  await form.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await form.getByLabel("Backup passphrase").fill("incorrect passphrase");
  await page.evaluate(() => {
    const original = File.prototype.text;
    File.prototype.text = async function () {
      File.prototype.text = original;
      await new Promise<void>(
        (resolve) => ((window as any).continueFile = resolve),
      );
      return original.call(this);
    };
  });
  // Submit with focus on the body, then click prose while the read is held.
  await page
    .getByText(/This site supplies the code that uses your key/)
    .click();
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe(
    "BODY",
  );
  await page.evaluate(() => {
    document
      .querySelector<HTMLFormElement>(
        'form[aria-label="Import an encrypted backup"]',
      )!
      .requestSubmit();
  });
  await page
    .getByText(/This site supplies the code that uses your key/)
    .click();
  await page.evaluate(() => (window as any).continueFile());
  await expect(form.getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe(
    "BODY",
  );
});

test("successful key work removes its window focus listeners", async ({
  page,
}) => {
  const backup = await (async () => {
    await page.goto("/identity");
    await page.evaluate(() => {
      const w = window as any;
      w.__added = 0;
      w.__removed = 0;
      const add = EventTarget.prototype.addEventListener;
      const remove = EventTarget.prototype.removeEventListener;
      EventTarget.prototype.addEventListener = function (
        type: string,
        ...rest: any[]
      ) {
        if (this === window && (type === "pointerdown" || type === "keydown"))
          w.__added++;
        return (add as any).apply(this, [type, ...rest]);
      };
      EventTarget.prototype.removeEventListener = function (
        type: string,
        ...rest: any[]
      ) {
        if (this === window && (type === "pointerdown" || type === "keydown"))
          w.__removed++;
        return (remove as any).apply(this, [type, ...rest]);
      };
    });
    await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
    await page.getByRole("button", { name: "Create a key" }).click();
    await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
    const afterCreate = await page.evaluate(() => {
      const w = window as any;
      return { added: w.__added, removed: w.__removed };
    });
    expect(afterCreate.removed).toBe(afterCreate.added);
    return page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return new LocalStore().get("keys", "selected");
    });
  })();
  for (let round = 0; round < 2; round++) {
    await page.getByRole("button", { name: "Import", exact: true }).click();
    const form = page.getByRole("form", {
      name: "Import an encrypted backup",
    });
    await form.getByLabel("Backup file").setInputFiles({
      name: "backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await form.getByLabel("Backup passphrase").fill(PASSPHRASE);
    await form.getByRole("button", { name: "Open backup locally" }).click();
    await expect(page.locator("#app > [role=status]")).toHaveText(
      "The backup opened locally. Keep the file in a safe place.",
    );
    await expect(form).toBeHidden();
    const afterImport = await page.evaluate(() => {
      const w = window as any;
      return { added: w.__added, removed: w.__removed };
    });
    expect(afterImport.removed).toBe(afterImport.added);
  }
  const counts = await page.evaluate(() => {
    const w = window as any;
    return { added: w.__added, removed: w.__removed };
  });
  expect(counts.added).toBeGreaterThan(0);
  expect(counts.removed).toBe(counts.added);
});

test("identity intro paragraphs and empty editor links have visible separation", async ({
  page,
}) => {
  await page.goto("/identity");
  await expect(page.getByRole("form", { name: "Create a key" })).toBeVisible();
  const gap = await page.evaluate(() => {
    const paragraphs = [
      ...document.querySelectorAll("main > .stack > p"),
    ] as HTMLElement[];
    if (paragraphs.length < 2) return 0;
    return (
      paragraphs[1].getBoundingClientRect().top -
      paragraphs[0].getBoundingClientRect().bottom
    );
  });
  expect(gap).toBeGreaterThanOrEqual(8);
  const margin = await page.evaluate(() => {
    const span = document.createElement("span");
    span.className = "rich-word-link";
    document.querySelector("main")!.append(span);
    const value = parseFloat(getComputedStyle(span).marginLeft);
    span.remove();
    return value;
  });
  expect(margin).toBeGreaterThan(0);
});

test("same-row action buttons keep their gap at 600 px", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 844 });
  await page.goto("/identity");
  await expect(page.getByRole("form", { name: "Create a key" })).toBeVisible();
  const boxes = await page.evaluate(() => {
    const form = document.querySelector('form[aria-label="Create a key"]')!;
    const buttons = [...form.querySelectorAll("button")];
    const create = buttons.find(
      (b) => b.textContent?.trim() === "Create a key",
    )!;
    const reveal = buttons.find(
      (b) => b.textContent?.trim() === "Reveal passphrases",
    )!;
    const a = create.getBoundingClientRect();
    const b = reveal.getBoundingClientRect();
    return { sameRow: Math.abs(a.top - b.top) < 4, gap: b.left - a.right };
  });
  expect(boxes.sameRow).toBe(true);
  expect(boxes.gap).toBeGreaterThanOrEqual(0);
});

test("phone Reveal passphrase aligns with the import button edge", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/identity");
  await expect(
    page.getByRole("form", { name: "Import an encrypted backup" }),
  ).toBeVisible();
  const positions = await page.evaluate(() => {
    const form = document.querySelector(
      'form[aria-label="Import an encrypted backup"]',
    )!;
    const buttons = [...form.querySelectorAll("button")];
    const submit = buttons.find(
      (b) => b.textContent?.trim() === "Open backup locally",
    )!;
    const reveal = buttons.find(
      (b) => b.textContent?.trim() === "Reveal passphrase",
    )!;
    const textX = (node: HTMLElement) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects()[0]?.left ?? 0;
    };
    return {
      submitLeft: submit.getBoundingClientRect().left,
      revealTextLeft: textX(reveal),
    };
  });
  expect(
    Math.abs(positions.revealTextLeft - positions.submitLeft),
  ).toBeLessThanOrEqual(2);
});

test("key creation explains browser failures in plain words and recovers on the next try", async ({
  page,
}) => {
  const genericError =
    "This browser did not create the key. Try again. If this repeats, reload the page or use another browser.";
  const unsupportedError =
    "This browser does not support Ed25519 keys. Use a newer browser to create a key.";

  await guardLinuxWebKitEd25519(page);
  await page.goto("/identity");
  await page.evaluate(() => {
    const errors = [
      new DOMException(
        "The operation failed for an operation-specific reason",
        "OperationError",
      ),
      new DOMException("The algorithm is not supported", "NotSupportedError"),
    ];
    crypto.subtle.generateKey = (async function (
      this: SubtleCrypto,
      ...args: any[]
    ) {
      const next = errors.shift();
      if (next) throw next;
      delete (crypto.subtle as { generateKey?: unknown }).generateKey;
      return (crypto.subtle.generateKey as any).apply(this, args);
    }) as typeof crypto.subtle.generateKey;
  });

  const form = page.getByRole("form", { name: "Create a key" });
  const alert = form.getByRole("alert");
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);

  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(alert).toHaveText(genericError);
  await expect(alert).toBeVisible();
  await expect(page.locator("#app > [role=status]")).toHaveText(genericError);
  await expect(
    page.getByRole("button", { name: "Create a key" }),
  ).toBeEnabled();

  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(alert).toHaveText(unsupportedError);
  await expect(page.locator("#app > [role=status]")).toHaveText(
    unsupportedError,
  );

  // The passphrases stay filled and the next try succeeds.
  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();

  // Handover successor key creation uses the same plain-English error.
  await page.getByRole("link", { name: "Start" }).click();
  await expect(
    page.getByRole("heading", { name: "Move to a new key" }),
  ).toBeVisible();
  await page.evaluate(() => {
    crypto.subtle.generateKey = (async () => {
      delete (crypto.subtle as { generateKey?: unknown }).generateKey;
      throw new DOMException(
        "The operation failed for an operation-specific reason",
        "OperationError",
      );
    }) as typeof crypto.subtle.generateKey;
  });
  await page.getByLabel("New passphrase for the new key").fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create the new key" }).click();
  await expect(page.getByRole("alert")).toHaveText(genericError);
  await expect(
    page.getByRole("button", { name: "Create the new key" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Create the new key" }).click();
  await expect(
    page.getByRole("button", { name: "Download the new key's backup" }),
  ).toBeVisible();
});

test("key focus reaches the heading after creating a key", async ({ page }) => {
  await createIdentity(page);
  await expect(page.locator("main h1")).toBeFocused();
});

for (const label of ["Skip for now", "Download again"]) {
  test(`key focus reaches the heading when a passing test removes ${label}`, async ({
    page,
  }) => {
    const backup = await createIdentity(page);
    await page.getByRole("button", { name: "Test the backup" }).click();
    const form = page.getByRole("form", { name: "Test the backup" });
    await form.getByLabel("Backup file").setInputFiles({
      name: "backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await form.getByLabel("Backup passphrase").fill(PASSPHRASE);
    await page.evaluate(() => {
      const original = File.prototype.text;
      File.prototype.text = async function () {
        File.prototype.text = original;
        await new Promise<void>((resolve) =>
          Object.assign(window, { releaseKeyWork: resolve }),
        );
        return original.call(this);
      };
    });
    await form.getByRole("button", { name: "Run the test" }).click();
    await page.waitForFunction(() => "releaseKeyWork" in window);
    const target = page.getByRole("button", { name: label, exact: true });
    await target.focus();
    await expect(target).toBeFocused();
    await page.evaluate(() =>
      (window as unknown as { releaseKeyWork: () => void }).releaseKeyWork(),
    );
    await expect(form).toHaveCount(0);
    await expect(page.locator("main h1")).toBeFocused();
  });
}

for (const move of [false, true]) {
  test(`key focus after a slow unlock ${move ? "keeps the download control" : "reaches Unlocked after an arrow key"}`, async ({
    page,
  }) => {
    await createIdentity(page);
    await page.getByRole("button", { name: "Lock", exact: true }).click();
    const passphrase = page.getByLabel("Passphrase", { exact: true });
    await passphrase.fill(PASSPHRASE);
    await page.evaluate(() => {
      const original = crypto.subtle.decrypt.bind(crypto.subtle);
      crypto.subtle.decrypt = async (...args) => {
        await new Promise<void>((resolve) =>
          Object.assign(window, { releaseKeyWork: resolve }),
        );
        return original(...args);
      };
    });
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await page.waitForFunction(() => "releaseKeyWork" in window);
    const download = page.getByRole("button", {
      name: "Download the encrypted backup",
    });
    if (move) await download.focus();
    else await page.keyboard.press("ArrowLeft");
    await page.evaluate(() =>
      (window as unknown as { releaseKeyWork: () => void }).releaseKeyWork(),
    );
    const unlocked = page.getByText("Unlocked", { exact: true });
    await expect(unlocked).toBeVisible();
    await expect(move ? download : unlocked).toBeFocused();
  });
}

test("pressing Skip for now focuses the key heading", async ({ page }) => {
  await createIdentity(page);
  await page.getByRole("button", { name: "Test the backup" }).press("Enter");
  await page.getByRole("button", { name: "Skip for now" }).press("Enter");
  await expect(
    page.getByRole("form", { name: "Test the backup" }),
  ).toBeHidden();
  await expect(page.locator("main h1")).toBeFocused();
});

test("an unlock finishes after the reader leaves the key page", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  const passphrase = page.getByLabel("Passphrase", { exact: true });
  await passphrase.fill(PASSPHRASE);
  await page.evaluate(() => {
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    crypto.subtle.decrypt = async (...args) => {
      crypto.subtle.decrypt = decrypt;
      await new Promise<void>((resolve) =>
        Object.assign(window, { finishUnlock: resolve }),
      );
      return decrypt(...args);
    };
  });
  await passphrase.press("Enter");
  await page.waitForFunction(() => "finishUnlock" in window);
  await page.getByRole("link", { name: "jbovlacku" }).click();
  await expect(page).toHaveURL(/\/$/);
  await page.evaluate(() =>
    (window as unknown as { finishUnlock: () => void }).finishUnlock(),
  );
  await expect(page.locator("header a[href='/identity']")).toContainText(
    "key unlocked",
  );
  await expect(page.locator(".status")).toHaveText(
    "Your key is unlocked for this session.",
  );
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const path of [
  "leave the key page",
  "skip the backup test",
  "stay in the form",
] as const) {
  test(`a late key error has one live source when readers ${path}`, async ({
    page,
  }) => {
    const backup = await createIdentity(page);
    const testing = path === "skip the backup test";
    const backupForm = page.getByRole("form", { name: "Test the backup" });
    if (testing) {
      await page.getByRole("button", { name: "Test the backup" }).click();
      await backupForm
        .getByLabel("Backup file")
        .setInputFiles({
          name: "backup.json",
          mimeType: "application/json",
          buffer: Buffer.from(JSON.stringify(backup)),
        });
    } else {
      await page.getByRole("button", { name: "Lock", exact: true }).click();
    }
    await (testing ? backupForm : page)
      .getByLabel(testing ? "Backup passphrase" : "Passphrase", { exact: true })
      .fill("wrong passphrase");
    await page.evaluate(async (testing) => {
      const { Session } = await import(String("/src/app/session.ts"));
      const method = testing ? "testBackup" : "unlock";
      const original = Session.prototype[method] as (
        ...args: unknown[]
      ) => Promise<void>;
      Session.prototype[method] = async function (...args: unknown[]) {
        await new Promise<void>((resolve) =>
          addEventListener("test:finish-key-work", () => resolve(), {
            once: true,
          }),
        );
        return original.apply(this, args);
      };
    }, testing);
    await page
      .getByRole("button", {
        name: testing ? "Run the test" : "Unlock",
        exact: true,
      })
      .click();
    if (testing) {
      await page.getByRole("button", { name: "Skip for now" }).click();
    } else if (path === "leave the key page") {
      await page.locator(".wordmark").click();
      await expect(page.locator("main h1")).not.toHaveText("Your key");
    }
    await page.evaluate(() => dispatchEvent(new Event("test:finish-key-work")));
    const message = testing
      ? "This file did not unlock with that passphrase."
      : "That passphrase did not unlock the key.";
    const copy = page.locator(".status");
    const alert = page.getByRole("alert").filter({ hasText: message });
    await expect(copy).toHaveText(message);
    if (path === "stay in the form") {
      await expect(alert).toBeVisible();
      await expect(copy).toHaveAttribute("aria-live", "off");
    } else {
      await expect(alert).toHaveCount(0);
      await expect(copy).toHaveAttribute("aria-live", "polite", {
        timeout: 1000,
      });
    }
  });
}
