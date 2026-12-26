import { test, expect } from "@playwright/test";
import { fixture } from "./helpers.ts";

test("the definition page rejects a receipt for another record", async ({
  page,
}) => {
  const id = fixture().definitions.cukta1;
  const other = "jve1:" + "0".repeat(64);
  await page.route("**/api/v1/receipts/**", async (route) => {
    const response = await route.fetch();
    const receipt = await response.json();
    await route.fulfill({ response, json: { ...receipt, id: other } });
  });
  await page.goto(`/definition/${encodeURIComponent(id)}`);
  await expect(page.locator("main")).toContainText(
    "The server returned a receipt for another record.",
  );
  await expect(page.locator("main")).not.toContainText(
    "This server: admission",
  );
});
