import { test, expect, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  createIdentity,
  createSuccessor,
  fingerprintText,
} from "./helpers.ts";

function shortIdentity(identity: string): string {
  const hex = identity.split(":")[1] ?? identity;
  return `${hex.slice(0, 4)}…${hex.slice(-4)}`;
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const status = (page: Page) => page.locator("#app > [role=status]");

test("delivery names each record and a notice stays beside the new key", async ({
  page,
}) => {
  test.setTimeout(180000);
  const old = await createIdentity(page);
  await page.getByRole("link", { name: "Start", exact: true }).click();
  const successor = await createSuccessor(page);
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "Sign the handover" }).click();
  const banner = page.getByRole("region", { name: "Handover status" });
  await expect(status(page)).toContainText(
    `This browser switched from ${shortIdentity(old.identity)} to ${shortIdentity(successor)}.`,
  );
  await expect(banner).toContainText(
    "Whether trust and votes carry over depends on the history each server knows.",
  );
  await expect(banner).not.toContainText("active");
  await expect(banner).toContainText(
    /Both events delivered\.|Transfer .+ Acceptance .+/,
  );
  await page
    .getByRole("link", {
      name: `Report ${fingerprintText(successor)}`,
      exact: true,
    })
    .click();
  await expect(page.getByRole("heading", { name: /Preview for / })).toBeVisible();
  const records = page.getByRole("list", { name: "Own records in causal order" });
  if (await records.getByRole("checkbox").count())
    await records.getByRole("checkbox").first().check();
  const empty = page.getByRole("checkbox", { name: /disabling all authority/ });
  if (await empty.count()) await empty.check();
  await page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }).check();
  await page.getByRole("button", { name: "Sign the notice" }).click();
  const dialog = page.getByRole("dialog");
  if (await dialog.isVisible().catch(() => false)) {
    await dialog.getByLabel(/Passphrase for /).fill(PASSPHRASE);
    await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
  }
  await expect(status(page)).toContainText("saved a theft notice");
  await page.reload();
  const notice = page.getByRole("region", { name: "Notice status" });
  await expect(notice).toContainText(
    /Notice (delivered|waiting|unconfirmed|accepted|refused|stopped|saving|unavailable)/,
  );
  await expect(notice).not.toContainText("active");
  await expect(page.locator("main")).not.toContainText("published a compromise");
  await expect(page.locator("main")).not.toContainText("new key is active");
  await expect(page.locator("main")).toContainText(
    `Ordinary actions with ${shortIdentity(successor)} are disabled.`,
  );
  await expect(
    page.getByRole("region", { name: "Handover status" }),
  ).toContainText(/Both events delivered\.|Transfer /);
  await expect(
    page.getByRole("region", {
      name: `Delivery for ${shortIdentity(old.identity)}`,
    }),
  ).toHaveCount(0);
});
