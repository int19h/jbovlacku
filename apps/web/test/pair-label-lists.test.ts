import { test, expect } from "@playwright/test";
import { createIdentity, acceptFirstSignature } from "./helpers.ts";
import { openInApp, settled } from "./retire-rig.ts";
import { typeRichText } from "./rich-helpers.ts";
test("saved pair names appear in both own record lists", async ({ page }) => {
  const key = (await createIdentity(page)).identity;
  await openInApp(page, "/claim/vlacku");
  await page.getByLabel("Rafsi spelling").fill("cku");
  await typeRichText(
    page.getByLabel("Rationale", { exact: true }),
    "Test claim.",
  );
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  await page
    .getByRole("button", { name: "Sign and publish the claim" })
    .click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("vlacku · jbovlacku");
  const item = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const j = (await new LocalStore().list("outbox")).find(
      (e: any) =>
        JSON.parse(e.transport).envelope.header.action.kind === "judgment.set",
    );
    return {
      id: j.id,
      label: j.label,
      target: JSON.parse(j.transport).envelope.header.action.target,
    };
  });

  await settled(page, item.id);
  await page.goto("/identity/" + encodeURIComponent(key));
  const row = page
    .getByRole("list", { name: "Recent activity" })
    .locator('li[data-key="' + item.id + '"]');
  await expect(row).toBeVisible();
  await expect(row).toContainText("cku for vlacku");
  await page.goto("/identity/compromise?key=" + encodeURIComponent(key));
  const list = page.getByRole("list", { name: "Own records in causal order" });
  const choice = list.locator('label[for="safe-' + item.id.slice(5, 21) + '"]');
  await expect(choice).toBeVisible();
  await expect(choice).toContainText("cku for vlacku");
  const li = choice.locator("..");
  await li.getByRole("button", { name: "Show record" }).click();
  await expect(li).toContainText(item.id);
});
