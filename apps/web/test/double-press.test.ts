import { expect, test, type Page } from "@playwright/test";
import { acceptFirstSignature, createIdentity, fixture, openWord } from "./helpers.ts";
import { openInApp } from "./retire-rig.ts";
import { secondClick } from "./second-click.ts";

const signed = (page: Page): Promise<{ kind: string; value: string }[]> => page.evaluate(async () => {
  const { LocalStore } = await import(String("/src/data/store.ts"));
  return (await new LocalStore().list("outbox"))
    .map((item: any) => JSON.parse(item.transport).envelope.header.action);
});

test.beforeEach(async ({ page }) => {
  await createIdentity(page);
  await page.route("**/api/v1/events", route => route.abort());
});

test("a second click on Continue cannot accept a new public trust notice", async ({ page }) => {
  await openInApp(page, "/identity/" + encodeURIComponent(fixture().identities.author));
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  await page.getByRole("radio", { name: /Publicly/ }).check();
  const trust = page.getByRole("button", { name: "Trust", exact: true });
  await trust.click();
  await page.getByRole("dialog").getByRole("button", { name: "Trust", exact: true }).click();
  const proceed = page.getByRole("button", { name: "Continue", exact: true });
  expect(await secondClick(proceed)).toEqual([]);
  expect(await signed(page)).toEqual([]);
  await proceed.press("Enter");
  await expect.poll(() => signed(page)).toMatchObject([{ kind: "trust.set" }]);
});

test("a second click cannot reverse a saved judgment", async ({ page }) => {
  await openWord(page, "cukta");
  const card = page.locator("article.definition").first();
  const arrow = card.getByRole("button", { name: "Endorse" });
  await arrow.click();
  await acceptFirstSignature(page);
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await arrow.click();
  await expect(arrow).toHaveAttribute("aria-pressed", "false");
  expect(await secondClick(arrow)).toEqual([]);
  expect((await signed(page)).map(a => a.value).sort()).toEqual(["bless", "clear"]);
  await arrow.press("Space");
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await card.locator(".judgment-details > summary").click();
  expect(await secondClick(card.getByRole("button", { name: "Clear my judgment" }))).toEqual([]);
  expect(await secondClick(card.getByRole("button", { name: "Oppose" }))).toEqual([]);
  await arrow.click();
  await expect.poll(() => signed(page)).toHaveLength(4);
});

test.describe("touch approval", () => {
  test.use({ hasTouch: true });
  test("a double tap on the label checks once, and a fresh press can uncheck", async ({ page }) => {
    await page.evaluate(async () => {
      const { checkbox } = await import(String("/src/lib/dom.ts"));
      const { onePress } = await import(String("/src/lib/double-press.ts"));
      const label = checkbox("Test approval", false, () => {});
      label.setAttribute(Object.keys(onePress)[0], "");
      label.style.cssText = "position:fixed;top:100px;left:30px;z-index:1000";
      document.body.append(label);
    });
    const label = page.getByText("Test approval", { exact: true });
    const box = page.getByRole("checkbox", { name: "Test approval" });
    const rect = (await label.boundingBox())!;
    const tap = () => page.touchscreen.tap(rect.x + rect.width - 12, rect.y + rect.height / 2);
    await Promise.all([tap(), tap()]);
    await expect(box).toBeChecked();
    await box.click();
    await expect(box).not.toBeChecked();
    await box.evaluate(node => (node as HTMLElement).click());
    await expect(box).toBeChecked();
  });
});

test("a canceled second press releases a waiting redraw with the click", async ({ page }) => {
  await openWord(page, "cukta");
  const arrow = page.locator("article.definition").first().getByRole("button", { name: "Endorse" });
  await arrow.hover();
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 5000));
  await page.mouse.down({ clickCount: 2 });
  await page.evaluate(async () => {
    const { redraw } = await import(String("/src/lib/redraw.ts"));
    const label = document.createElement("bdi");
    label.id = "waiting-name";
    document.body.append(label);
    redraw(label, [document.createTextNode("Name")]);
  });
  const label = page.locator("#waiting-name");
  expect(await label.textContent()).toBe("");
  await page.mouse.up({ clickCount: 2 });
  await page.clock.runFor(5);
  expect(await label.textContent()).toBe("Name");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test.describe("meaning search choice", () => {
  test.use({ hasTouch: true });
  for (const pointer of ["mouse", "touch"] as const) {
    test(`${pointer} double press turns meaning search off and on once`, async ({ page }) => {
      const { meaningService } = await import("./meaning-fixture.ts");
      const meaning = await meaningService(page, 1);
      await page.goto("/search?q=cukta&lang=en");
      await page.getByRole("button", { name: "Allow meaning search" }).click();
      await expect.poll(() => meaning.calls.length).toBe(1);
      await expect(page.getByRole("link", { name: "meaning0" })).toBeVisible();
      const off = page.getByRole("button", { name: "Turn off meaning search" });
      const on = page.getByRole("button", { name: "Turn on meaning search" });
      const pair = async (first: typeof off, next: typeof on) => {
        await expect(async () => first.scrollIntoViewIfNeeded()).toPass();
        const box = (await first.boundingBox())!;
        const x = box.x + 18, y = box.y + box.height / 2;
        if (pointer === "mouse") {
          await page.mouse.move(x, y);
          await page.mouse.down({ clickCount: 1 });
          await page.mouse.up({ clickCount: 1 });
        } else await page.touchscreen.tap(x, y);
        await expect(next).toBeVisible();
        if (pointer === "mouse") {
          await page.mouse.down({ clickCount: 2 });
          await page.mouse.up({ clickCount: 2 });
        } else await page.touchscreen.tap(x, y);
        await page.waitForTimeout(300);
      };
      await pair(off, on);
      await expect(on).toBeVisible();
      expect(meaning.calls).toHaveLength(1);
      await page.waitForTimeout(600);
      await pair(on, off);
      await expect(off).toBeVisible();
      await expect.poll(() => meaning.calls.length).toBe(2);
      await page.waitForTimeout(300);
      expect(meaning.calls).toHaveLength(2);
    });
  }
});
