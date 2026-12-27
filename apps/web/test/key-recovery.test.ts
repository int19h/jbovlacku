import { test, expect, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  createIdentity,
  fingerprintText,
  hold,
  transferFixture,
} from "./helpers.ts";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const status = (page: Page) => page.locator("#app > [role=status]");

async function stored(page: Page, store: string, key: string) {
  return page.evaluate(
    async ({ store, key }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return new LocalStore().get(store, key);
    },
    { store, key },
  );
}

test("Start names the selected key", async ({ page }) => {
  const me = await createIdentity(page);
  await expect(page.getByRole("link", { name: "Start", exact: true })).toHaveAttribute(
    "href",
    `/identity/transfer?key=${encodeURIComponent(me.identity)}`,
  );
});

test("Your key opens recovery for a transfer learned on Trust", async ({
  page,
}) => {
  test.setTimeout(180000);
  const data = await transferFixture(page);
  await page.goto("/trust");
  await expect
    .poll(() => stored(page, "keys", `transfer-known:${data.old.identity}`))
    .toBe(data.transfer.id);
  await page.goto("/identity");
  const link = page.getByRole("link", { name: "Check existing transfer", exact: true });
  await expect(link).toHaveAttribute(
    "href",
    `/identity/transfer?key=${encodeURIComponent(data.old.identity)}`,
  );
  const gate = await hold(page, "**/api/v1/identity-heads/**");
  await link.click();
  await expect(page.getByText("Checking for an acceptance…")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create the new key" }),
  ).toHaveCount(0);
  gate.release();
  const form = page.getByRole("form", { name: "Recover a lost acceptance" });
  await expect(form).toBeVisible();
  await expect(form).toContainText(
    `From ${fingerprintText(data.old.identity)} to ${fingerprintText(data.successor.identity)}`,
  );
  await expect(
    page.getByRole("button", { name: "Create the new key" }),
  ).toHaveCount(0);
  await form.getByLabel("Successor backup file").setInputFiles({
    name: "successor.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(data.successor)),
  });
  await form.getByLabel("Successor backup passphrase").fill(PASSPHRASE);
  for (const box of await form.getByRole("checkbox").all()) await box.check();
  await form.getByRole("button", { name: "Sign one recovery acceptance" }).click();
  await expect(status(page)).toContainText("One recovery acceptance is saved");
  expect(await stored(page, "keys", "selected")).toMatchObject({
    identity: data.successor.identity,
  });
});

test("a search that loses the known transfer does not offer another", async ({
  page,
}) => {
  const me = await createIdentity(page);
  await page.evaluate(async (identity) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put(
      "keys",
      `transfer-known:${identity}`,
      "jve1:" + "ab".repeat(32),
    );
  }, me.identity);
  await page.goto("/identity");
  const lost = page.getByRole("link", {
    name: "Check existing transfer",
    exact: true,
  });
  await expect(lost).toBeVisible();
  await lost.click();
  await expect(page.getByText("Could not verify the transfer.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create the new key" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign the handover" })).toHaveCount(0);
});

test("a backup for another key stays out of this profile", async ({ page }) => {
  const original = await createIdentity(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("drafts", "kept-draft", { spelling: "brodu" });
  });
  const before = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    return {
      selected: (await store.get("keys", "selected")).identity as string,
      outbox: (await store.list("outbox")).length,
      draft: await store.get("drafts", "kept-draft"),
    };
  });
  const candidate = await page.evaluate(async () => {
    const { createKey } = await import(String("/src/data/keys.ts"));
    return (await createKey("another passphrase")).backup;
  });
  await page.getByRole("button", { name: "Import", exact: true }).click();
  const form = page.getByRole("form", { name: "Import an encrypted backup" });
  await form.getByLabel("Backup file").setInputFiles({
    name: "other.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(candidate)),
  });
  await form.getByLabel("Backup passphrase").fill("another passphrase");
  await form.getByRole("button", { name: "Open backup locally" }).click();
  await expect(form.getByRole("alert")).toHaveText(
    "This backup is for a different key. This browser kept its key. If you changed keys on another device, open the new backup in a fresh browser profile. Keep this profile. Your drafts and unsent records stay here.",
  );
  await expect(form.getByLabel("Backup file")).toHaveValue(/other\.json/);
  const after = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    return {
      selected: (await store.get("keys", "selected")).identity as string,
      outbox: (await store.list("outbox")).length,
      draft: await store.get("drafts", "kept-draft"),
    };
  });
  expect(after).toEqual(before);
  expect(after.selected).toBe(original.identity);
});
