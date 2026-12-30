import { test, expect, type Locator, type Page } from "@playwright/test";
import { fixture } from "./helpers.ts";
import { meaningService } from "./meaning-fixture.ts";

const SNAPSHOT = `sha256:${"a".repeat(64)}`;
const VIEW = `jve1:${"b".repeat(64)}`;

function remoteHit(index: number) {
  const hex = index.toString(16).padStart(64, "0");
  return {
    word: { language: "jbo", spelling: `zbr${String(index).padStart(3, "0")}` },
    word_id: `jvw1:${hex}`,
    definitions: [`jve1:${hex}`],
    definition_count: 1,
    match: "token",
    preview: {
      event: `jve1:${hex}`,
      word_kind: "gismu",
      plain_text: `A long synthetic meaning entry number ${index} for pagination focus and scroll checks.`,
      status: "active",
    },
  };
}

function group(page: Page, name: string): Locator {
  return page.getByRole("region", { name, exact: true });
}

test("server search Show more keeps reader focus, never scrolls, reports no more results, and clears on new search or filter", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  let release = () => {};
  let held = Promise.resolve();
  let mode: "more" | "empty" = "more";
  let nextCalls = 0;
  const arm = () => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  await page.route("**/api/v1/words/**", (route) => route.abort());
  await page.route("**/api/v1/events/**", (route) => route.abort());
  await page.route("**/api/v1/search?*", async (route) => {
    const url = new URL(route.request().url());
    const after = url.searchParams.get("after");
    const grp = url.searchParams.get("group");
    if (grp === "lojban") {
      await route.fulfill({
        json: {
          snapshot: SNAPSHOT,
          view: VIEW,
          all_lojban: false,
          hits: [],
          next: null,
        },
      });
      return;
    }
    if (!after) {
      await route.fulfill({
        json: {
          snapshot: SNAPSHOT,
          view: VIEW,
          all_lojban: false,
          hits: Array.from({ length: 20 }, (_, i) => remoteHit(i + 1)),
          next: "cursor-2",
        },
      });
      return;
    }
    nextCalls += 1;
    await held;
    if (mode === "empty") {
      await route.fulfill({
        json: {
          snapshot: SNAPSHOT,
          view: VIEW,
          all_lojban: false,
          hits: [],
          next: null,
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        snapshot: SNAPSHOT,
        view: VIEW,
        all_lojban: false,
        hits: Array.from({ length: 5 }, (_, i) => remoteHit(i + 21)),
        next: null,
      },
    });
  });

  // 1. Reader moves focus to the search box during a slow Show more.
  arm();
  await page.goto("/search?q=meaning1&lang=en");
  const defs = group(page, "Definitions");
  await expect(defs.locator("article")).toHaveCount(20);
  const more = defs.getByRole("button", { name: "Show more", exact: true });
  await more.scrollIntoViewIfNeeded();
  await more.click();
  await expect.poll(() => nextCalls).toBe(1);
  // A second press during the wait starts nothing twice.
  await expect(more).toBeDisabled();
  await more.dispatchEvent("click");
  expect(nextCalls).toBe(1);
  const searchBox = page.getByRole("searchbox", {
    name: "Search words and meanings",
  });
  await searchBox.click();
  await searchBox.fill("klama");
  const typedY = await page.evaluate(() => window.scrollY);
  release();
  await expect(defs.locator("article")).toHaveCount(25);
  await expect(searchBox).toBeFocused();
  await expect(searchBox).toHaveValue("klama");
  expect(
    Math.abs((await page.evaluate(() => window.scrollY)) - typedY),
  ).toBeLessThan(2);

  // 2. Reader stays on Show more and scrolls away: focus goes to first new row without scrolling.
  arm();
  nextCalls = 0;
  await page.goto("/search?q=meaning2&lang=en");
  await expect(defs.locator("article")).toHaveCount(20);
  const more2 = defs.getByRole("button", { name: "Show more", exact: true });
  await more2.scrollIntoViewIfNeeded();
  await more2.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => nextCalls).toBe(1);
  await page.evaluate(() => window.scrollTo(0, 300));
  const parkedY = await page.evaluate(() => window.scrollY);
  expect(parkedY).toBeGreaterThan(200);
  release();
  await expect(defs.locator("article")).toHaveCount(25);
  await expect(defs.locator("article .hw").nth(20)).toBeFocused();
  expect(
    Math.abs((await page.evaluate(() => window.scrollY)) - parkedY),
  ).toBeLessThan(2);

  // 3. When nothing new comes, the page does not jump up and reports it where the button was.
  mode = "empty";
  arm();
  nextCalls = 0;
  await page.goto("/search?q=meaning3&lang=en");
  await expect(defs.locator("article")).toHaveCount(20);
  const more3 = defs.getByRole("button", { name: "Show more", exact: true });
  await more3.scrollIntoViewIfNeeded();
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  const bottomY = await page.evaluate(() => window.scrollY);
  expect(bottomY).toBeGreaterThan(200);
  await more3.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => nextCalls).toBe(1);
  release();
  const endNotice = defs.locator(".end-line").getByText("No more results.");
  await expect(endNotice).toBeVisible();
  await expect(endNotice).toBeFocused();
  expect(
    Math.abs((await page.evaluate(() => window.scrollY)) - bottomY),
  ).toBeLessThan(2);

  // 4. Toggling a filter or submitting a new search during a held Show more leaves no loading state behind.
  mode = "more";
  arm();
  nextCalls = 0;
  await page.goto("/search?q=meaning4&lang=en");
  await expect(defs.locator("article")).toHaveCount(20);
  const more4 = defs.getByRole("button", { name: "Show more", exact: true });
  await more4.scrollIntoViewIfNeeded();
  await more4.click();
  await expect.poll(() => nextCalls).toBe(1);
  await expect(more4).toBeDisabled();
  await page.getByRole("checkbox", { name: "Include retired results" }).check();
  await expect(page).toHaveURL(/retired=1/);
  await expect(defs.locator("article")).toHaveCount(20);
  await expect(
    defs.getByRole("button", { name: "Show more", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("region", { name: "Search results" }),
  ).toHaveAttribute("aria-busy", "false");
  release();

  arm();
  nextCalls = 0;
  const more5 = defs.getByRole("button", { name: "Show more", exact: true });
  await more5.scrollIntoViewIfNeeded();
  await more5.click();
  await expect.poll(() => nextCalls).toBe(1);
  await expect(more5).toBeDisabled();
  await searchBox.click();
  await searchBox.fill("meaning5");
  await searchBox.press("Enter");
  await expect(page).toHaveURL(/q=meaning5/);
  await expect(defs.locator("article")).toHaveCount(20);
  await expect(
    defs.getByRole("button", { name: "Show more", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("region", { name: "Search results" }),
  ).toHaveAttribute("aria-busy", "false");
  release();
});

test("meaning search Show more keeps reader focus and never scrolls on slow definitions", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  const state = await meaningService(page, 25);
  const row20Id = state.records[20].envelope.id;
  let release = () => {};
  let held = Promise.resolve();
  let holdRow20 = false;
  let heldSeen = false;
  const arm = () => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    holdRow20 = true;
    heldSeen = false;
  };
  await page.route("**/api/v1/events/*", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (holdRow20 && url.includes(row20Id)) {
      heldSeen = true;
      await held;
    }
    await route.fallback();
  });

  await page.goto("/search?q=book&lang=en");
  const meaning = group(page, "Similar in meaning");
  await meaning.getByRole("button", { name: "Allow meaning search" }).click();
  await expect(meaning.locator("article")).toHaveCount(20);

  // 1. Reader moves focus to the search box during slow meaning Show more.
  arm();
  const more = meaning.getByRole("button", { name: "Show more", exact: true });
  await more.scrollIntoViewIfNeeded();
  await more.click();
  await expect.poll(() => heldSeen).toBe(true);
  await expect(more).toBeDisabled();
  const searchBox = page.getByRole("searchbox", {
    name: "Search words and meanings",
  });
  await searchBox.click();
  await searchBox.fill("cukta");
  const typedY = await page.evaluate(() => window.scrollY);
  release();
  await expect(meaning.locator("article")).toHaveCount(25);
  await expect(searchBox).toBeFocused();
  await expect(searchBox).toHaveValue("cukta");
  expect(
    Math.abs((await page.evaluate(() => window.scrollY)) - typedY),
  ).toBeLessThan(2);

  // 2. Reader stays on Show more and scrolls away: focus goes to first new row without scrolling.
  holdRow20 = false;
  await page.goto("/search?q=book2&lang=en");
  await expect(meaning.locator("article")).toHaveCount(20);
  arm();
  const more2 = meaning.getByRole("button", { name: "Show more", exact: true });
  await more2.scrollIntoViewIfNeeded();
  await more2.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => heldSeen).toBe(true);
  await page.evaluate(() => window.scrollTo(0, 250));
  const parkedY = await page.evaluate(() => window.scrollY);
  expect(parkedY).toBeGreaterThan(150);
  release();
  await expect(meaning.locator("article")).toHaveCount(25);
  await expect(meaning.locator("article .hw").nth(20)).toBeFocused();
  expect(
    Math.abs((await page.evaluate(() => window.scrollY)) - parkedY),
  ).toBeLessThan(2);
});

test("person More activity keeps focus, does not scroll, and reports no more activity", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  const fx = fixture();
  let release = () => {};
  let held = Promise.resolve();
  let calls = 0;
  let mode: "more" | "empty" = "more";
  const arm = () => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  const makeItem = (i: number) => ({
    id: `jve1:${i.toString(16).padStart(64, "1")}`,
    action: { kind: "identity.profile" },
    interpretation: "effective",
    body_status: "present",
    reasons: [],
  });
  await page.route("**/api/v1/identities/*/activity*", async (route) => {
    const url = new URL(route.request().url());
    const after = url.searchParams.get("after");
    const snapshot = url.searchParams.get("snapshot") ?? SNAPSHOT;
    const view = url.searchParams.get("view") ?? VIEW;
    if (!after) {
      await route.fulfill({
        json: {
          snapshot,
          view,
          identity: fx.identities.author,
          items: Array.from({ length: 20 }, (_, i) => makeItem(i + 1)),
          next: makeItem(20).id,
        },
      });
      return;
    }
    calls += 1;
    await held;
    await route.fulfill({
      json: {
        snapshot,
        view,
        identity: fx.identities.author,
        items: mode === "empty" ? [] : [makeItem(21), makeItem(22)],
        next: null,
      },
    });
  });

  // 1. Reader stays on More activity when new rows come: focus moves to row 21 without scrolling.
  arm();
  await page.goto(`/identity/${encodeURIComponent(fx.identities.author)}`);
  const list = page.getByRole("list", { name: "Recent activity" });
  await expect(list.locator("li")).toHaveCount(20);
  const more = page.getByRole("button", { name: "More activity", exact: true });
  await more.scrollIntoViewIfNeeded();
  await more.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls).toBe(1);
  await page.evaluate(() => window.scrollTo(0, 200));
  const parkedY = await page.evaluate(() => window.scrollY);
  release();
  await expect(list.locator("li")).toHaveCount(22);
  await expect(list.locator("li").nth(20)).toBeFocused();
  expect(
    Math.abs((await page.evaluate(() => window.scrollY)) - parkedY),
  ).toBeLessThan(2);

  // 2. When nothing new comes, the page does not jump up and reports it where the button was.
  mode = "empty";
  calls = 0;
  arm();
  await page.goto(`/identity/${encodeURIComponent(fx.identities.author)}`);
  await expect(list.locator("li")).toHaveCount(20);
  const more2 = page.getByRole("button", { name: "More activity", exact: true });
  await more2.scrollIntoViewIfNeeded();
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  const bottomY = await page.evaluate(() => window.scrollY);
  await more2.focus();
  await page.keyboard.press("Enter");
  await expect.poll(() => calls).toBe(1);
  release();
  const note = page.getByText(/No more activity\./);
  await expect(note).toBeVisible();
  await expect(note).toBeFocused();
  expect(
    Math.abs((await page.evaluate(() => window.scrollY)) - bottomY),
  ).toBeLessThan(2);
});

test("definition editor place table headings do not break inside words at 390 px", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    const p1 = newPlace(1);
    p1.description = ["x"];
    p1.glosses = [{ text: "book", sense: "printed volume" }];
    p1.kind = "object";
    const p2 = newPlace(2);
    p2.description = [];
    p2.glosses = [{ text: "subject-with-long-unbroken-gloss-token", sense: "topic matter" }];
    p2.kind = "property";
    const draft = newDraft({
      spelling: "zelpu",
      kind: "gismu",
      meaning: "A test book definition.",
      text: "A test book definition.",
      structured: true,
      frameMode: "fixed",
      places: [p1, p2],
      step: 5,
    });
    await new LocalStore().put("drafts", "current", draft);
  });
  await page.goto("/new/publish");
  const card = page.locator(".preview-card");
  await expect(card).toBeVisible();
  await card.getByText("Places in detail", { exact: true }).click();
  const table = card.locator(".places-table");
  await expect(table).toBeVisible();
  const metrics = await table.evaluate((node) => {
    const headers = [...node.querySelectorAll("thead th")].map((cell) => {
      const text = cell.textContent?.trim() ?? "";
      const textNode = cell.firstChild!;
      const words: { word: string; rects: number }[] = [];
      for (const match of text.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(textNode, match.index);
        range.setEnd(textNode, match.index + match[0].length);
        words.push({
          word: match[0],
          rects: range.getClientRects().length,
        });
      }
      return { text, width: cell.getBoundingClientRect().width, words };
    });
    const rowWidth = Math.max(
      ...[...node.querySelectorAll("tr")].map(
        (tr) => tr.getBoundingClientRect().width,
      ),
    );
    return {
      headers,
      rowWidth,
      pageWidth: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    };
  });
  expect(metrics.pageWidth).toBeLessThanOrEqual(metrics.viewport);
  expect(metrics.rowWidth).toBeLessThanOrEqual(metrics.viewport);
  for (const header of metrics.headers) {
    for (const item of header.words) {
      expect(
        item.rects,
        `Heading "${header.text}" word "${item.word}" broke across lines`,
      ).toBe(1);
    }
  }
});
