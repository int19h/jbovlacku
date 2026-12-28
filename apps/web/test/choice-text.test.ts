import { test, expect } from "@playwright/test";
import { acceptFirstSignature } from "./helpers.ts";
import { Signatory, deliver, signIn, card, action, sheet, startCore, openInApp } from "./retire-rig.ts";
import { wordId } from "../../../packages/core/src/index.ts";

test.beforeAll(startCore);

test("a search row judgment names the whole definition, not the shortened preview", async ({
  page,
}) => {
  const author = new Signatory();
  const long =
    "A meaning of zgike that is long enough to pass the preview bound. " +
    " filler".repeat(40) +
    " FINAL_ENDING_MARKER.";
  const event = author.define("zgike", long);
  await deliver(page, event);
  await signIn(page, author, { firstSignatureAcknowledged: false });
  await openInApp(page, "/search?q=zgike&lang=en");
  const row = page.locator("article.hit").first();
  await expect(row).toBeVisible();
  // The row loads the whole body; wait until the ending is on screen.
  await expect(row).toContainText("FINAL_ENDING_MARKER", { timeout: 15000 });
  await row.getByRole("button", { name: "Oppose" }).click();
  const notice = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(notice).toBeVisible();
  await expect(notice).not.toContainText("shortened preview");
  await notice
    .locator("details.disclosure > summary")
    .filter({ hasText: "Full definition" })
    .click();
  await expect(notice).toContainText("FINAL_ENDING_MARKER");
  await notice
    .getByRole("button", { name: "Sign opposition", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("Your opposition is published.");
});

test("no rafsi warning when every pair of the word is already inactive", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const author = new Signatory();
  const definition = author.define("sfasa", "A test meaning of sfasa.");
  const id = definition.envelope.id;
  const claim = author.claim("sfasa", "sfa");
  // Retiring the claim leaves the pair inactive.
  const retireClaim = author.status(claim.envelope.id, "deprecated");
  // Two independent status heads make the definition conflicted. With every
  // pair already inactive, retiring it changes nothing for the rafsi.
  const retireDef = author.status(id, "deprecated", [retireClaim.envelope.id]);
  const restoreDef = author.status(id, "active", [retireClaim.envelope.id]);
  await deliver(page, definition, claim, retireClaim, retireDef, restoreDef);
  await signIn(page, author);
  await openInApp(page, "/word/sfasa");
  const wId = wordId({ language: "jbo", spelling: "sfasa" });
  const answer = await page.evaluate(async (id) => {
    const { getWord } = await import(String("/src/data/api.ts"));
    const word = await getWord(id);
    return {
      assignments: word?.assignments.map((a: any) => a.status),
      statuses: word?.statuses.map((s: any) => s.state),
    };
  }, wId);
  expect(answer.assignments.length).toBeGreaterThan(0);
  expect(answer.assignments.every((s: string) => s === "inactive")).toBe(true);
  await action(card(page, id), "Retire").click();
  const retireSheet = sheet(page, "Retire");
  await expect(retireSheet).not.toContainText("rafsi");
  await action(retireSheet, "Cancel").click();
});
