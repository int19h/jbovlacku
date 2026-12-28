import { test, expect, type Page } from "@playwright/test";
import { acceptFirstSignature, createIdentity } from "./helpers.ts";

const indicator = (page: Page) => page.locator(".action-bar [role=status]");
const meaning = (page: Page) =>
  page.getByRole("textbox", { name: "Meaning", exact: true });
/** What storage holds now for the current draft. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().get("drafts", "current")) ?? null;
  });

/** Opens the app, saves one complete draft and shows it at the given step. */
async function openDraft(page: Page, path: string, changes: object = {}) {
  await page.evaluate(async (changes) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    await store.put(
      "drafts",
      "current",
      newDraft({
        spelling: "cukte",
        kind: "gismu",
        meaning: "First meaning.",
        text: "First meaning.",
        structured: false,
        frameMode: "none",
        step: 5,
        ...changes,
      }),
    );
  }, changes);
  // A link keeps the unlocked key, which a load of the page drops.
  await page.evaluate((href) => {
    const anchor = document.createElement("a");
    anchor.href = href;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }, path);
  if (path === "/new/meaning")
    await expect(meaning(page)).toHaveValue("First meaning.");
}

const held = (page: Page) => page.waitForFunction(() => (window as any).allow);
const allow = (page: Page) => page.evaluate(() => (window as any).allow());

/** Presses Publish and holds the first signature, after the last check. */
async function holdPublication(page: Page) {
  await page.evaluate(() => {
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    crypto.subtle.sign = async (...args: Parameters<typeof sign>) => {
      await new Promise<void>((resolve) => {
        (window as any).allow = resolve;
      });
      crypto.subtle.sign = sign;
      return sign(...args);
    };
  });
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await acceptFirstSignature(page);
  await held(page);
}

for (const outcome of ["signed here", "published by another tab"])
  test(`a page opened during a publication keeps its text when the draft is ${outcome}`, async ({
    page,
  }) => {
    await createIdentity(page);
    await openDraft(page, "/new/publish");
    await holdPublication(page);
    await page.getByRole("link", { name: "Add a word" }).click();
    await expect(meaning(page)).toHaveValue("First meaning.");
    if (outcome !== "signed here")
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const store = new LocalStore();
        const { revision } = await store.get("drafts", "current");
        await store.put("drafts", `published:${revision}`, {
          revision,
          draftKey: "current",
          group: "other",
          ids: ["jve1:" + "1".repeat(64)],
          identity: "ed25519:" + "1".repeat(64),
          signedAt: Date.now(),
        });
        await store.deleteDraft("current", { revision });
      });
    // The page is off until the held publication ends. Then the author types.
    await allow(page);
    await expect.poll(() => stored(page)).toBeNull();
    await expect(page.locator("main")).not.toHaveAttribute("inert");
    await meaning(page).press("End");
    await meaning(page).pressSequentially(" More.");
    await expect(indicator(page)).toContainText("Not saved:");
    // The page does not go away with the text, and says how to keep it.
    await page.getByRole("link", { name: "About" }).first().click();
    await expect(indicator(page)).toContainText("Your unsaved edits stay");
    await expect(page).toHaveURL(/\/new\/meaning/);
    await indicator(page)
      .getByRole("button", { name: "keep this copy" })
      .click();
    await expect(indicator(page)).toHaveText("Saved in this browser");
    await page.reload();
    await expect(meaning(page)).toHaveValue("First meaning. More.");
  });

/** Holds one method of the store of this page until `allow` is called. */
const holdStore = (page: Page, method: string) =>
  page.evaluate(async (method) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype[method];
    LocalStore.prototype[method] = async function (...args: unknown[]) {
      LocalStore.prototype[method] = original;
      const result = await original.apply(this, args);
      await new Promise<void>((resolve) => {
        (window as any).allow = resolve;
      });
      return result;
    };
  }, method);
const discard = (page: Page) =>
  page.getByRole("button", { name: "Discard draft" }).click();

test("a page that the author opens during Discard keeps its text", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/about");
  await openDraft(page, "/new/meaning");
  await holdStore(page, "deleteDraft");
  await discard(page);
  await held(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await allow(page);
  await expect(meaning(page)).toHaveValue("");
  await meaning(page).fill("Second meaning.");
  await expect(indicator(page)).toHaveText("Saved in this browser");
  await page.waitForTimeout(300);
  await page.reload();
  await expect(meaning(page)).toHaveValue("Second meaning.");
});

test("Discard during a save of this page discards the draft", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/about");
  await openDraft(page, "/new/meaning");
  await holdStore(page, "saveDraft");
  await meaning(page).fill("Second meaning.");
  await held(page);
  await discard(page);
  await page.waitForTimeout(200);
  await allow(page);
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(await stored(page)).toBeNull();
});

test("Discard keeps unsaved text when another tab changed the draft", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/about");
  await openDraft(page, "/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const draft = await store.get("drafts", "current");
    await store.put("drafts", "current", {
      ...draft,
      meaning: "Other tab.",
      revision: crypto.randomUUID(),
    });
  });
  await meaning(page).evaluate((input) => {
    (input as HTMLTextAreaElement).value = "Second meaning.";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Discard draft")!
      .click();
  });
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The draft changed in another tab. Nothing was discarded. Your unsaved edits stay on this page.",
  );
  await expect(meaning(page)).toHaveValue("Second meaning.");
  await indicator(page)
    .getByRole("button", { name: "Keep both copies" })
    .click();
  await expect(indicator(page)).toHaveText("Saved in this browser");
  expect((await stored(page)).meaning).toBe("Second meaning.");
  await expect(
    page.getByRole("link", { name: "Return to the saved draft" }),
  ).toBeVisible();
});
