import { expect, test, type Locator, type Page } from "@playwright/test";
import { hold } from "./helpers.ts";
import {
  action,
  actionsOf,
  card,
  definitionPath,
  deliver,
  openInApp,
  own,
  posts,
  publishOne,
  quiet,
  saved,
  sheet,
  signIn,
  startCore,
} from "./retire-rig.ts";

test.use({ actionTimeout: 30_000, viewport: { width: 360, height: 740 } });
test.beforeAll(startCore);

const LONG = "This is a long definition. ".repeat(32);

/** Scrolls until a control of the page lies where a button of a sheet was. */
async function overlap(
  page: Page,
  control: Locator,
  buttons: { x: number; y: number; width: number; height: number }[],
) {
  const start = (await control.boundingBox())!;
  const target = buttons.find(
    ({ x, width }) =>
      Math.min(x + width, start.x + start.width) - Math.max(x, start.x) > 8,
  )!;
  expect(target).toBeDefined();
  await page.evaluate(
    (by) => scrollBy({ top: by, behavior: "instant" }),
    start.y + start.height / 2 - target.y - target.height / 2,
  );
  const now = (await control.boundingBox())!;
  const middle = (from: number, to: number) => (from + to) / 2;
  const point = {
    x: middle(
      Math.max(now.x, target.x),
      Math.min(now.x + now.width, target.x + target.width),
    ),
    y: middle(
      Math.max(now.y, target.y),
      Math.min(now.y + now.height, target.y + target.height),
    ),
  };
  for (const box of [now, target]) {
    expect(point.y).toBeGreaterThan(box.y);
    expect(point.y).toBeLessThan(box.y + box.height);
  }
  return point;
}
/** Where the buttons of the sheet appear. The sheet is closed again. */
async function sheetButtons(page: Page, opener: Locator, dialog: Locator) {
  await opener.click();
  const boxes = await dialog
    .getByRole("button")
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().toJSON()),
    );
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  // This visit of the sheet must not count for the double click that follows.
  await page.waitForTimeout(700);
  return boxes;
}
/** Double-clicks a point. The result is what each of the two clicks met. */
async function doubleClick(
  page: Page,
  { x, y }: { x: number; y: number },
  between: () => Promise<unknown>,
) {
  await page.evaluate(() => {
    const met: string[] = ((window as any).met = []);
    addEventListener(
      "mouseup",
      ({ target, detail }) => {
        const control = (target as Element).closest("a, button");
        const place = control?.closest("dialog") ? "sheet" : "page";
        met.push(`${detail} ${place}`);
        if (!control) met.push("no control");
      },
      true,
    );
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
  await between();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  return page.evaluate(() => (window as any).met as string[]);
}
/** Double-clicks the opener where the second click meets the open sheet. */
async function openTwice(page: Page, opener: Locator, dialog: Locator) {
  const buttons = await sheetButtons(page, opener, dialog);
  const point = await overlap(page, opener, buttons);
  expect(await doubleClick(page, point, () => dialog.waitFor())).toEqual([
    "1 page",
    "2 sheet",
  ]);
}

const cases = [
  { verb: "Retire", place: "word", spelling: "lunra" },
  { verb: "Restore", place: "definition", spelling: "tarci" },
  { verb: "Retire", place: "definition", spelling: "solri", conflict: true },
  { verb: "Restore", place: "word", spelling: "plini", conflict: true },
] as const;
for (const { verb, place, spelling, ...rest } of cases)
  test(`a double click on ${verb} ${"conflict" in rest ? "in a conflict " : ""}only opens the sheet on the ${place} page`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const { author, id, path } = await publishOne(page, spelling, LONG);
    if ("conflict" in rest)
      await deliver(
        page,
        author.status(id, "deprecated", [id]),
        author.status(id, "active", [id]),
      );
    else if (verb === "Restore")
      await deliver(page, author.status(id, "deprecated"));
    await signIn(page, author);
    const sent = posts(page);
    await openInApp(page, place === "word" ? path : definitionPath(id));
    const opener = action(card(page, id), verb);
    const dialog = sheet(page, verb);
    await expect(opener).toBeVisible();
    await quiet(page);
    await openTwice(page, opener, dialog);
    await quiet(page);
    expect(await saved(page)).toHaveLength(0);
    expect(sent).toHaveLength(0);
    await expect(dialog).toBeVisible();

    const events = await hold(page, "**/api/v1/events");
    await action(dialog, verb).click();
    await events.seen;
    await expect(card(page, id)).toBeFocused();
    events.release();
    await expect(actionsOf(page, id)).toHaveText(
      [verb === "Retire" ? "Restore" : "Retire"],
      { timeout: 45_000 },
    );
    expect(sent).toHaveLength(1);
    const [record, ...others] = await saved(page);
    expect(others).toHaveLength(0);
    expect(record.envelope.header.action).toEqual({
      kind: "status.set",
      target: id,
      value: verb === "Retire" ? "deprecated" : "active",
    });
  });

test("a double click on the approval opens no link under the sheet", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { author, id, path } = await publishOne(page, "terdi", LONG);
  await signIn(page, author);
  const sent = posts(page);
  await openInApp(page, path);
  const entry = card(page, id);
  const retire = action(entry, "Retire");
  const dialog = sheet(page, "Retire");
  await expect(retire).toBeVisible();
  await quiet(page);
  const [approval] = await sheetButtons(page, retire, dialog);
  const revise = entry.getByRole("link", { name: "Revise", exact: true });
  const point = await overlap(page, revise, [approval]);
  await retire.evaluate((node) => (node as HTMLElement).click());
  // The page stays as it is until the second click.
  const history = await hold(page, "**/api/v1/identity-heads/**");
  expect(
    await doubleClick(page, point, async () => {
      await expect(dialog).toHaveCount(0);
      // The focus on the definition can scroll the page.
      await overlap(page, revise, [approval]);
    }),
  ).toEqual(["1 sheet", "2 page"]);
  history.release();
  await expect(own(entry)).toContainText("You signed a request to retire");
  await expect(action(entry, "Restore")).toBeVisible({ timeout: 45_000 });
  expect(sent).toHaveLength(1);
  // The next click on the link works.
  await revise.click();
  await expect(page).toHaveURL(/\/new\//);
});

for (const [name, open, title, approval, url] of [
  [
    "word check",
    "Check this word on the server",
    "Check this word on this server?",
    "Check",
    "**/api/v1/words/**",
  ],
  [
    "meaning search",
    "allow server search",
    "Search this server?",
    "Search",
    "**/api/v1/search",
  ],
] as const)
  test(`a double click sends nothing for the ${name} of the wizard`, async ({
    page,
  }) => {
    let requests = 0;
    await page.route(url, (route) => {
      requests++;
      return route.continue();
    });
    await page.goto("/new/meaning");
    if (approval === "Check")
      await page.getByLabel("Lojban word").fill("cukta");
    else await page.getByLabel("Meaning", { exact: true }).fill("book");
    const opener = page.getByRole("button", { name: open, exact: true });
    const dialog = page.getByRole("dialog", { name: title, exact: true });
    await expect(opener).toBeVisible();
    await quiet(page);
    await openTwice(page, opener, dialog);
    await quiet(page);
    expect(requests).toBe(0);
    await expect(dialog).toBeVisible();
    await action(dialog, approval).click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => requests).toBeGreaterThan(0);
  });
