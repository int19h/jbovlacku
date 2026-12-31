import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { rafsiPairId, wordId } from "../../../packages/core/src/index.ts";
import { Signatory, startCore } from "./retire-rig.ts";

const HEX = (n: number) => n.toString(16).padStart(64, "0");
const EVENT = (n: number) => `jve1:${HEX(n)}`;
const CURSOR = (n: number) => String(n);
const SNAPSHOT = `sha256:${HEX(1)}`;
const VIEW = `jve1:${HEX(2)}`;
const ISSUER = `ed25519:${HEX(3)}`;
const SEEN = Date.UTC(2026, 2, 15, 13, 4, 5, 6);

/**
 * Waits until the answer to a press has replaced the list. The old rows stay
 * until then, so their text does not show that the new list is there.
 */
const listReplaced = (page: Page) =>
  expect(page.getByText("Loading recent submissions…")).toHaveCount(0);

test.beforeAll(async ({ request }) => {
  await startCore();
  const present = await request.get("/api/v1/recent");
  if (present.ok()) {
    const body = await present.json();
    if (
      Array.isArray(body.items) &&
      body.items.some((item: { spelling?: string }) => item.spelling === "dján")
    )
      return;
  }
  const author = new Signatory();
  const word = { language: "jbo" as const, spelling: "dján" };
  const signed = author.sign(
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    },
    {
      word,
      language: "en",
      text: [["A name."]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: "A name.", sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "cmevla", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: null,
        attribution: "Synthetic fixture",
      },
      legacy: null,
    },
  );
  const response = await request.post("/api/v1/events", { data: signed });
  expect(response.ok(), await response.text()).toBe(true);
  await expect
    .poll(
      async () => {
        const recent = await request.get("/api/v1/recent");
        if (!recent.ok()) return false;
        const body = await recent.json();
        return (
          Array.isArray(body.items) &&
          body.items.some((item: { spelling?: string }) => item.spelling === "dján")
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);
});

function cmevlaBody(spelling: string, text: string) {
  const word = { language: "jbo" as const, spelling };
  return {
    word,
    language: "en",
    text: [[text]],
    frame: null,
    operands: [],
    glosses: [{ language: "en", text, sense: null }],
    notes: [],
    etymology: { text: [], formation: null, compound: null },
    examples: [],
    classification: { kind: "cmevla", selmaho: [] },
    labels: [],
    sources: [],
    license: {
      expression: "CC0-1.0",
      url: null,
      attribution: "Synthetic fixture",
    },
    legacy: null,
  };
}

function publishCmevla(
  author: Signatory,
  spelling: string,
  text: string,
  parents: string[] = [],
) {
  const word = { language: "jbo" as const, spelling };
  return author.sign(
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents,
      origin: "native",
    },
    cmevlaBody(spelling, text),
  );
}

function publishClaim(author: Signatory, spelling: string, rafsi: string) {
  const word = { language: "jbo" as const, spelling };
  const id = wordId(word);
  return author.sign(
    {
      kind: "rafsi.publish",
      word: id,
      assignment: rafsiPairId(id, rafsi),
      origin: "native",
    },
    { word, rafsi, rationale: [], sources: [], legacy: null },
  );
}

function item(
  n: number,
  patch: Record<string, unknown> = {},
) {
  return {
    event: EVENT(n),
    kind: "definition",
    spelling: `word${n}`,
    language: "en",
    rafsi: null,
    issuer: ISSUER,
    status: "active",
    admitted_at: SEEN,
    server: "browser-test",
    ...patch,
  };
}

function pageBody(
  items: Record<string, unknown>[],
  next: string | null,
  patch: Record<string, unknown> = {},
) {
  return { snapshot: SNAPSHOT, view: VIEW, items, next, ...patch };
}

async function shot(page: Page, name: string, fullPage = true) {
  const dir = process.env.JVC_RECENT_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const project = test.info().project.name;
  await page.screenshot({
    path: join(dir, `${project}-${name}.png`),
    fullPage,
  });
}

async function fitsWidth(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
  );
}

test("B10 links the list from the footer and from empty search", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("footer .footer-inner a")).toHaveText([
    "Trust: site view",
    "Recent",
    "Settings",
    "About",
    "Source",
  ]);
  await expect(page.getByText("Type a word or a meaning to search.")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Recent submissions", exact: true }),
  ).toHaveAttribute("href", "/recent");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("packages", "en", {
      version: 3,
      search_view: "jve1:" + "a".repeat(64),
      snapshot: "sha256:" + "a".repeat(64),
      entries: [],
    });
  });
  await page.goto("/");
  await expect(page.getByText(/No downloaded search package/)).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Recent submissions", exact: true }),
  ).toBeVisible();
  await page.goto("/search?q=klama&lang=en");
  await expect(page.getByRole("heading", { name: "Search: klama" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Recent submissions", exact: true }),
  ).toHaveCount(0);
  await page.goto("/recent");
  await expect(
    page.getByRole("heading", { name: "Recent submissions", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "This list shows new definitions, revisions and rafsi claims in all languages. The newest arrivals appear first.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Seen shows when this server first accepted the record. The list does not use a date from the author. Bulk loads do not appear here.",
    ),
  ).toBeVisible();
  await expect(page.getByText("New submissions can take time to appear.")).toBeVisible();
  await expect(
    page.getByRole("checkbox", { name: "Include retired results" }),
  ).not.toBeChecked();
  await page.goto("/recent/more");
  await expect(page.getByRole("heading", { name: "Page unavailable" })).toBeVisible();
  await page.goto("/review");
  await expect(page.getByRole("heading", { name: "Review queue" })).toBeVisible();
  await expect(page.getByText("This server has no review queue.")).toBeVisible();
});

test("B10 shows real arrivals with dates, claim links and no key fetch", async ({
  page,
}) => {
  const identities: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/identities")) identities.push(request.url());
  });
  // Other tests in a full browser run admit newer rows. The seed revision is
  // then no longer on the first page. This test admits its own rows.
  const author = new Signatory();
  const defined = publishCmevla(author, "jbánrecent", "A name.");
  const revised = publishCmevla(
    author,
    "jbánrecent",
    "A revised name.",
    [defined.envelope.id],
  );
  const claimed = publishClaim(author, "zuktn", "zuk");
  for (const event of [defined, revised, claimed]) {
    const response = await page.request.post("/api/v1/events", { data: event });
    expect(response.ok(), await response.text()).toBe(true);
  }
  const wanted = new Set([
    defined.envelope.id,
    revised.envelope.id,
    claimed.envelope.id,
  ]);
  await expect
    .poll(
      async () => {
        const recent = await page.request.get("/api/v1/recent");
        if (!recent.ok()) return false;
        const body = await recent.json();
        const ids = Array.isArray(body.items)
          ? body.items.map((item: { event?: string }) => item.event)
          : [];
        return wanted.size === ids.filter((id: string) => wanted.has(id)).length;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await page.goto("/recent");
  await expect(page.getByText(/Seen \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/).first()).toBeVisible();
  await page.getByText("Receipt details").first().click();
  await expect(
    page.getByText(
      /Received by browser-test at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} UTC\./,
    ).first(),
  ).toBeVisible();
  await expect(
    page.locator(
      `a[href="/definition/${encodeURIComponent(revised.envelope.id)}"]`,
    ),
  ).toHaveText("Revision");
  await expect(
    page.locator(`a[href="/definition/${encodeURIComponent(claimed.envelope.id)}"]`),
  ).toHaveText("Rafsi claim");
  await expect(page.locator('a[href="/rafsi/zuk"]').first()).toBeVisible();
  await expect(page.locator('a[href="/word/zuktn"]').first()).toBeVisible();
  await expect(
    page.locator(`a[href="/word/${encodeURIComponent("jbánrecent")}?lang=en"]`).first(),
  ).toBeVisible();
  await expect(page.getByText("Signed by").first()).toBeVisible();
  await expect(page.locator("a.identity-link").first()).toHaveAttribute(
    "href",
    /\/identity\/ed25519/,
  );
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(identities).toEqual([]);
});

test("B10 renders every row kind, wraps a narrow screen and records the page", async ({
  page,
}) => {
  const markup = "<img src=x onerror=alert(1)>";
  const long = "x".repeat(80);
  await page.route("**/api/v1/recent*", (route) =>
    route.fulfill({
      json: pageBody([
        item(1, { spelling: "dján", language: "en" }),
        item(2, { kind: "revision", spelling: long }),
        item(3, {
          kind: "rafsi",
          spelling: "cukta",
          language: null,
          rafsi: "cku",
        }),
        item(4, { spelling: "oldword", status: "deprecated" }),
        item(5, { spelling: "clash", status: "conflicted" }),
        item(6, { spelling: "unsure", status: "uncertain" }),
        item(7, { spelling: "gone", status: "unavailable" }),
        item(8, { spelling: markup, server: "node α" }),
      ], null),
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/recent");
  await expect(page.getByRole("link", { name: "New definition" }).first()).toBeVisible();
  await expect(page.getByText("End of the list.")).toBeVisible();
  expect(
    await page.locator("main").evaluate((main) => {
      const rows = main.querySelectorAll("article");
      const row = rows[rows.length - 1];
      const end = [...main.querySelectorAll("p")].find(
        (node) => node.textContent === "End of the list.",
      );
      if (!row || !end) return false;
      return Boolean(
        row.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }),
  ).toBe(true);
  await expect(page.getByRole("link", { name: "Revision", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Rafsi claim", exact: true })).toBeVisible();
  await expect(page.getByText("Retired", { exact: true })).toBeVisible();
  await expect(page.getByText("Status conflict", { exact: true })).toBeVisible();
  await expect(page.getByText("Status uncertain", { exact: true })).toBeVisible();
  await expect(page.getByText("Status unavailable", { exact: true })).toBeVisible();
  await expect(page.getByText("Seen 2026-03-15 13:04 UTC").first()).toBeVisible();
  await expect(page.locator("article", { hasText: "dján" })).not.toContainText("Retired");
  await expect(page.locator("main")).toContainText(markup);
  await expect(page.locator("main img")).toHaveCount(0);
  await shot(page, "mixed-390x844");
  await page.setViewportSize({ width: 1360, height: 900 });
  await shot(page, "mixed-1360x900");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("article", { hasText: markup }).getByText("Receipt details").click();
  await expect(page.getByText(/Received by node α at 2026-03-15 13:04:05\.006 UTC\./)).toBeVisible();
  await shot(page, "receipt-390x844");
  await page.setViewportSize({ width: 1360, height: 900 });
  await shot(page, "receipt-1360x900");
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await fitsWidth(page)).toBe(true);
});

test("B10 records an empty list and a failed load", async ({ page }) => {
  await page.route("**/api/v1/recent*", (route) =>
    route.fulfill({ json: pageBody([], null) }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/recent");
  await expect(page.getByText("There are no submissions yet.")).toBeVisible();
  await expect(page.getByText("Could not load recent submissions. Try again.")).toHaveCount(0);
  await shot(page, "empty-390x844");
  await page.setViewportSize({ width: 1360, height: 900 });
  await shot(page, "empty-1360x900");
  await page.unroute("**/api/v1/recent*");
  await page.route("**/api/v1/recent*", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        code: "storage_unavailable",
        message: "Retained body is unavailable.",
        event: EVENT(9),
      }),
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/recent");
  await expect(page.getByText("Could not load recent submissions. Try again.")).toBeVisible();
  await expect(page.getByText("Retained body is unavailable.")).toHaveCount(0);
  await expect(page.getByText("No submissions match this filter.")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await shot(page, "failure-390x844");
  await page.setViewportSize({ width: 1360, height: 900 });
  await shot(page, "failure-1360x900");
});

test("B10 keyboard, Back and Forward restore the retired filter", async ({ page }) => {
  await page.goto("/recent");
  const box = page.getByRole("checkbox", { name: "Include retired results" });
  await box.focus();
  const retired = page.waitForRequest(
    (request) =>
      request.url().includes("/api/v1/recent") && request.url().includes("retired=1"),
  );
  await page.keyboard.press("Space");
  await retired;
  await expect(page).toHaveURL(/\/recent\?retired=1$/);
  await expect(box).toBeChecked();
  await page.goBack();
  await expect(page).toHaveURL(/\/recent$/);
  await expect(box).not.toBeChecked();
  await page.goForward();
  await expect(page).toHaveURL(/\/recent\?retired=1$/);
  await expect(box).toBeChecked();
});

test("B11 a delayed page does not land after the filter changes", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("retired") === "1") {
      await route.fulfill({
        json: pageBody([item(2, { kind: "revision", spelling: "revword" })], null),
      });
      return;
    }
    await held;
    try {
      await route.fulfill({
        json: pageBody([item(1, { spelling: "newword" })], null),
      });
    } catch {
      // The page left this request behind.
    }
  });
  await page.goto("/recent");
  await expect(page.getByText("Loading recent submissions…")).toBeVisible();
  await page.getByRole("checkbox", { name: "Include retired results" }).click();
  await expect(page.getByRole("link", { name: "Revision", exact: true })).toBeVisible();
  release();
  await expect(page.getByText("newword")).toHaveCount(0);
  await expect(page.getByText("revword")).toBeVisible();
});

test("B11 a failed continuation keeps the rows and the same retry", async ({ page }) => {
  let older = 0;
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get("after")) {
      await route.fulfill({
        json: pageBody(
          Array.from({ length: 20 }, (_, index) => item(index + 1)),
          CURSOR(40),
        ),
      });
      return;
    }
    older += 1;
    if (older === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "resource_unavailable", message: "boom" }),
      });
      return;
    }
    await route.fulfill({ json: pageBody([item(21)], null) });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/recent");
  await expect(page.getByText("word1", { exact: true })).toBeVisible();
  const button = page.getByRole("button", { name: "Show older submissions" });
  await button.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(0);
  await button.click();
  await expect(page.getByText("Could not load older submissions. Try again.")).toBeVisible();
  await expect(page.getByText("No submissions match this filter.")).toHaveCount(0);
  await expect(page.getByText("boom")).toHaveCount(0);
  await expect(page.getByText("word1", { exact: true })).toBeVisible();
  const failed = await page.evaluate(() => ({
    y: window.scrollY,
    text: document.activeElement?.textContent ?? "",
  }));
  expect(Math.abs(failed.y - before)).toBeLessThan(2);
  expect(failed.text).toContain("Try again");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("word21", { exact: true })).toBeVisible();
  await expect(page.getByText("word1", { exact: true })).toBeVisible();
  await expect(page.getByText("End of the list.")).toBeVisible();
  expect(older).toBe(2);
});

test("B11 a bad page, a repeated cursor and an empty part do not loop", async ({
  page,
}) => {
  const after: string[] = [];
  let phase = 0;
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get("after");
    if (!cursor) {
      await route.fulfill({ json: pageBody([item(1)], CURSOR(40)) });
      return;
    }
    after.push(cursor);
    phase += 1;
    if (phase === 1) {
      await route.fulfill({
        json: pageBody([{ event: "not-an-event" }], null),
      });
      return;
    }
    if (phase === 2) {
      await route.fulfill({ json: pageBody([item(2)], CURSOR(40)) });
      return;
    }
    if (phase === 3) {
      await route.fulfill({ json: pageBody([], CURSOR(30)) });
      return;
    }
    await route.fulfill({ json: pageBody([item(3)], null) });
  });
  await page.goto("/recent");
  await expect(page.getByText("word1")).toBeVisible();
  await page.getByRole("button", { name: "Show older submissions" }).click();
  await expect(page.getByText("Could not load older submissions. Try again.")).toBeVisible();
  await expect(page.getByText("word2")).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(after).toEqual([CURSOR(40)]);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Could not load older submissions. Try again.")).toBeVisible();
  await expect(page.getByText("word2")).toHaveCount(0);
  expect(after).toEqual([CURSOR(40), CURSOR(40)]);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(
    page.getByText("No matching submissions in this part of the list."),
  ).toBeVisible();
  await expect(page.getByText("No submissions match this filter.")).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(after).toEqual([CURSOR(40), CURSOR(40), CURSOR(40)]);
  await page.getByRole("button", { name: "Show older submissions" }).click();
  await expect(page.getByText("word3")).toBeVisible();
  await expect(page.getByText("word1")).toBeVisible();
  expect(after.filter((value) => value === CURSOR(30))).toEqual([CURSOR(30)]);
});

test("B11 an older page keeps its rows when the response is 410", async ({ page }) => {
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get("after")) {
      await route.fulfill({ json: pageBody([item(1)], CURSOR(40)) });
      return;
    }
    await route.fulfill({
      status: 410,
      contentType: "application/json",
      body: JSON.stringify({
        code: "snapshot_expired",
        message: "The snapshot expired.",
      }),
    });
  });
  await page.goto("/recent");
  await expect(page.getByText("word1")).toBeVisible();
  await page.getByRole("button", { name: "Show older submissions" }).click();
  await expect(page.getByText("Could not load older submissions. Try again.")).toBeVisible();
  await expect(page.getByText("The list changed. Refresh to see the latest submissions.")).toHaveCount(0);
  await expect(page.getByText("The snapshot expired.")).toHaveCount(0);
  await expect(page.getByText("word1")).toBeVisible();
});

test("B11 a later page appends even when its snapshot field differs", async ({ page }) => {
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get("after")) {
      await route.fulfill({ json: pageBody([item(1)], CURSOR(40)) });
      return;
    }
    await route.fulfill({
      json: pageBody([item(2, { spelling: "other" })], null, {
        snapshot: `sha256:${HEX(9)}`,
      }),
    });
  });
  await page.goto("/recent");
  await expect(page.getByText("word1")).toBeVisible();
  await page.getByRole("button", { name: "Show older submissions" }).click();
  await expect(page.getByText("The list changed. Refresh to see the latest submissions.")).toHaveCount(0);
  await expect(page.getByText("word1")).toBeVisible();
  await expect(page.getByRole("link", { name: "other", exact: true })).toBeVisible();
});

test("B11 lost connectivity keeps the rows", async ({ page }) => {
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    const online = await page.evaluate(() => navigator.onLine).catch(() => false);
    if (!online) {
      await route.abort("internetdisconnected");
      return;
    }
    if (!url.searchParams.get("after")) {
      await route.fulfill({ json: pageBody([item(1)], CURSOR(40)) });
      return;
    }
    await route.fulfill({ json: pageBody([item(2)], null) });
  });
  await page.goto("/recent");
  await expect(page.getByText("word1")).toBeVisible();
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "Show older submissions" }).click();
  await expect(page.getByText("Could not load older submissions. Try again.")).toBeVisible();
  await expect(page.getByText("word1")).toBeVisible();
  await expect(page.getByText("word2")).toHaveCount(0);
  await page.context().setOffline(false);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("word2")).toBeVisible();
  await expect(page.getByText("word1")).toBeVisible();
});

test("B11 a double press loads older submissions once", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let older = 0;
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get("after")) {
      await route.fulfill({ json: pageBody([item(1)], CURSOR(40)) });
      return;
    }
    older += 1;
    await held;
    await route.fulfill({ json: pageBody([item(2)], null) });
  });
  await page.goto("/recent");
  const button = page.getByRole("button", { name: "Show older submissions" });
  await expect(button).toBeVisible();
  await button.dblclick();
  await expect.poll(() => older).toBe(1);
  release();
  await expect(page.getByText("word2")).toBeVisible();
  expect(older).toBe(1);
});

test("a spelling the server accepted is drawn, including U+FEFF", async ({ page }) => {
  const spelling = "\uFEFFklama";
  await page.route("**/api/v1/recent*", (route) =>
    route.fulfill({ json: pageBody([item(1, { spelling })], null) }),
  );
  await page.goto("/recent");
  await expect(page.getByText("Could not load recent submissions. Try again.")).toHaveCount(0);
  await expect(page.locator("article a").nth(1)).toHaveText(spelling);
});

test("the receipt, the row, and the blocks match the rest of the site", async ({ page }) => {
  await page.route("**/api/v1/recent*", (route) =>
    route.fulfill({
      json: pageBody([
        item(1, { spelling: "klama" }),
        item(2, { kind: "rafsi", spelling: "klama", language: null, rafsi: "kla" }),
      ], null),
    }),
  );
  await page.goto("/recent");
  await expect(page.locator("article.hit")).toHaveCount(2);
  await expect(page.locator('a[lang="jbo"]')).toHaveCount(3);
  await expect(page.locator("summary svg.chev")).toHaveCount(2);
  const gap = await page.evaluate(() => {
    const heading = document.querySelector("main h1");
    const paragraph = document.querySelector("main p");
    if (!heading || !paragraph) return 0;
    return paragraph.getBoundingClientRect().top - heading.getBoundingClientRect().bottom;
  });
  expect(gap).toBeGreaterThan(4);
});

test("an unknown address parameter and retired=0 still load the list", async ({ page }) => {
  await page.goto("/recent?utm_source=share");
  await expect(page.getByText("Could not load recent submissions. Try again.")).toHaveCount(0);
  await expect(page.locator("article").first()).toBeVisible();
  await page.goto("/recent?retired=0");
  await expect(page.getByRole("checkbox", { name: "Include retired results" })).not.toBeChecked();
  await expect(page.getByText("Could not load recent submissions. Try again.")).toHaveCount(0);
  await expect(page.locator("article").first()).toBeVisible();
});

test("Show older submissions stays at the first new row", async ({ page }) => {
  const older = Array.from({ length: 20 }, (_, index) => item(index + 21));
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get("after")) {
      await route.fulfill({
        json: pageBody(
          Array.from({ length: 20 }, (_, index) => item(index + 1)),
          CURSOR(40),
        ),
      });
      return;
    }
    await route.fulfill({ json: pageBody(older, null) });
  });
  const readPlace = async (width: number, height: number, name: string) => {
    await page.setViewportSize({ width, height });
    await page.goto("/recent");
    const button = page.getByRole("button", { name: "Show older submissions" });
    await button.scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => window.scrollY);
    expect(before).toBeGreaterThan(0);
    await button.click();
    await expect(page.getByText("word21")).toBeVisible();
    const place = await page.evaluate(() => ({
      y: window.scrollY,
      tag: document.activeElement?.tagName ?? "",
      text: document.activeElement?.textContent ?? "",
    }));
    expect(Math.abs(place.y - before)).toBeLessThan(2);
    expect(place.tag).toBe("ARTICLE");
    expect(place.text).toContain("word21");
    await expect(page.getByText("End of the list.")).toBeVisible();
    expect(place.text).not.toContain("End of the list.");
    await shot(page, name, false);
  };
  await readPlace(1360, 900, "older-1360x900");
  await readPlace(390, 844, "older-390x844");
});

test("a held older page leaves a reader who scrolled or typed", async ({ page }) => {
  let release = () => {};
  let held = Promise.resolve();
  let waiting = false;
  let mode: "success" | "failure" = "success";
  const arm = () => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  await page.route("**/api/v1/recent*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.get("after")) {
      await route.fulfill({
        json: pageBody(
          Array.from({ length: 20 }, (_, index) => item(index + 1)),
          CURSOR(40),
        ),
      });
      return;
    }
    waiting = true;
    await held;
    waiting = false;
    if (mode === "success") {
      await route.fulfill({ json: pageBody([item(21)], null) });
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ code: "resource_unavailable", message: "boom" }),
    });
  });
  await page.setViewportSize({ width: 1360, height: 900 });
  const search = page.getByRole("searchbox", { name: "Search words and meanings" });
  const settle = async (outcome: "success" | "failure") => {
    if (outcome === "success")
      await expect(page.getByText("word21", { exact: true })).toHaveCount(1);
    else
      await expect(
        page.getByText("Could not load older submissions. Try again."),
      ).toHaveCount(1);
  };
  for (const outcome of ["success", "failure"] as const) {
    mode = outcome;
    arm();
    await page.goto("/recent");
    const button = page.getByRole("button", { name: "Show older submissions" });
    await button.scrollIntoViewIfNeeded();
    await button.click();
    await expect.poll(() => waiting).toBe(true);
    await expect(page.getByText("Loading older submissions…")).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 400));
    const parked = await page.evaluate(() => window.scrollY);
    expect(parked).toBeGreaterThan(300);
    release();
    await settle(outcome);
    const scrolled = await page.evaluate(() => ({
      y: window.scrollY,
      tag: document.activeElement?.tagName ?? "",
      text: document.activeElement?.textContent ?? "",
    }));
    expect(Math.abs(scrolled.y - parked)).toBeLessThan(2);
    if (outcome === "success") {
      expect(scrolled.tag).toBe("ARTICLE");
      expect(scrolled.text).toContain("word21");
    } else expect(scrolled.text).toContain("Try again");

    arm();
    await page.goto("/recent");
    await page.getByRole("button", { name: "Show older submissions" }).click();
    await expect.poll(() => waiting).toBe(true);
    await search.click();
    await search.fill("klama");
    const typedAt = await page.evaluate(() => window.scrollY);
    release();
    await settle(outcome);
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("klama");
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - typedAt)).toBeLessThan(2);
  }
});

test("a held Refresh or Try again leaves a reader who typed", async ({ page }) => {
  let release = () => {};
  let held = Promise.resolve();
  let waiting = false;
  let hold = false;
  let fail = false;
  const arm = () => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    waiting = false;
    hold = true;
  };
  const rows = pageBody(
    Array.from({ length: 20 }, (_, index) => item(index + 1)),
    CURSOR(40),
  );
  await page.route("**/api/v1/recent*", async (route) => {
    if (!hold) {
      await route.fulfill({ json: rows });
      return;
    }
    waiting = true;
    await held;
    waiting = false;
    if (!fail) {
      await route.fulfill({ json: rows });
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ code: "resource_unavailable", message: "boom" }),
    });
  });
  await page.setViewportSize({ width: 360, height: 740 });
  const search = page.getByRole("searchbox", { name: "Search words and meanings" });
  const typeDuring = async (press: () => Promise<void>) => {
    arm();
    await press();
    await expect.poll(() => waiting).toBe(true);
    await search.click();
    await search.fill("klama");
    const parked = await page.evaluate(() => window.scrollY);
    release();
    return parked;
  };
  const stayed = async (parked: number) => {
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("klama");
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - parked)).toBeLessThan(2);
  };
  await page.goto("/recent");
  await expect(page.getByText("word1", { exact: true })).toBeVisible();
  fail = true;
  let parked = await typeDuring(() =>
    page.getByRole("button", { name: "Refresh" }).click(),
  );
  await expect(page.getByText("Could not load recent submissions. Try again.")).toBeVisible();
  await stayed(parked);
  parked = await typeDuring(() => page.getByRole("button", { name: "Try again" }).click());
  await expect(page.getByText("Could not load recent submissions. Try again.")).toBeVisible();
  await stayed(parked);
  hold = false;
  fail = false;
  await page.goto("/recent");
  await expect(page.getByText("word1", { exact: true })).toBeVisible();
  parked = await typeDuring(() => page.getByRole("button", { name: "Refresh" }).click());
  await listReplaced(page);
  await expect(page.getByText("word20", { exact: true })).toBeVisible();
  await expect(page.getByText("Could not load recent submissions. Try again.")).toHaveCount(0);
  await stayed(parked);

  arm();
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect.poll(() => waiting).toBe(true);
  const signer = page.locator("article.hit a.identity-link").first();
  await signer.focus();
  const original = (await signer.elementHandle())!;
  release();
  await listReplaced(page);
  await expect(signer).toBeFocused();
  expect(await signer.evaluate((node, old) => node === old, original)).toBe(true);
});

test("focus and messages follow each recent-list case", async ({ page }) => {
  let release = () => {};
  let held = Promise.resolve();
  let waiting = false;
  let hold = false;
  let fail = false;
  const rows = pageBody(
    Array.from({ length: 20 }, (_, index) => item(index + 1)),
    CURSOR(40),
  );
  const arm = () => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    waiting = false;
    hold = true;
  };
  await page.route("**/api/v1/recent*", async (route) => {
    if (hold) {
      waiting = true;
      await held;
      waiting = false;
    }
    if (fail) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ code: "resource_unavailable", message: "boom" }),
      });
      return;
    }
    const after = new URL(route.request().url()).searchParams.get("after");
    await route.fulfill({
      json: after ? pageBody([item(21)], null) : rows,
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const search = page.getByRole("searchbox", { name: "Search words and meanings" });
  const read = () =>
    page.evaluate(() => {
      const box = (node: Element | null) => {
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      };
      const buttonNamed = (name: string) =>
        [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === name) ??
        null;
      const message = (needle: string) =>
        [...document.querySelectorAll("[role=status]")].find((node) =>
          node.textContent?.includes(needle),
        ) ?? null;
      const active = document.activeElement;
      const field =
        active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
          ? active.value
          : "";
      return {
        tag: active?.tagName ?? "",
        text: (active?.textContent ?? "").replace(/\s+/g, " ").trim(),
        value: field,
        focus: box(active instanceof Element ? active : null),
        height: window.innerHeight,
        scroll: window.scrollY,
        rows: document.querySelectorAll("article.hit").length,
        refresh: box(buttonNamed("Refresh")),
        older: box(buttonNamed("Show older submissions")),
        again: box(buttonNamed("Try again")),
        filter: box(document.querySelector("label.check")),
        list: box(document.querySelector("article.hit")),
        recent: box(message("Could not load recent submissions")),
        olderNote: box(message("Could not load older submissions")),
      };
    });
  type Spot = Awaited<ReturnType<typeof read>>;
  const seen = (spot: { top: number; bottom: number } | null, height: number) =>
    !!spot && spot.bottom > 1 && spot.top < height - 1;
  const failures: string[] = [];
  const cell = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      failures.push(`${name}: ${reason}`);
    }
  };
  const want = (name: string, spot: Spot, text: string) => {
    if (!spot.text.includes(text))
      failures.push(`${name}: focused ${spot.tag} ${spot.text.slice(0, 80)}`);
    if (!seen(spot.focus, spot.height))
      failures.push(`${name}: focused element is outside the window (${spot.focus?.top})`);
  };
  const loadRows = async () => {
    fail = false;
    hold = false;
    await page.goto("/recent");
    await expect(page.getByText("word1", { exact: true })).toBeVisible();
  };

  await cell("open success", async () => {
    await loadRows();
    const spot = await read();
    if (spot.tag !== "BODY") failures.push(`open success: tag ${spot.tag}`);
    if (!seen(spot.focus, spot.height))
      failures.push("open success: focused element is outside the window");
  });
  await cell("open by link success", async () => {
    await page.goto("/");
    await page.getByRole("link", { name: "Recent submissions", exact: true }).click();
    await expect(page.getByText("word1", { exact: true })).toBeVisible();
    const spot = await read();
    want("open by link success", spot, "Recent submissions");
    if (spot.tag !== "H1") failures.push(`open by link success: tag ${spot.tag}`);
  });
  await cell("open failure", async () => {
    fail = true;
    await page.goto("/recent");
    await expect(page.getByText("Could not load recent submissions. Try again.")).toBeVisible();
    const spot = await read();
    want("open failure", spot, "Recent submissions");
    if (!seen(spot.recent, spot.height)) failures.push("open failure: message is outside the window");
    if (!spot.filter || !spot.recent || spot.recent.top < spot.filter.bottom - 2)
      failures.push("open failure: message is not under the filter");
  });
  await cell("filter success", async () => {
    await loadRows();
    await page.getByRole("checkbox", { name: "Include retired results" }).click();
    await expect(page).toHaveURL(/retired=1/);
    await expect(page.getByText("word1", { exact: true })).toBeVisible();
    const spot = await read();
    want("filter success", spot, "Recent submissions");
    if (spot.tag !== "H1") failures.push(`filter success: tag ${spot.tag}`);
  });
  await cell("filter failure", async () => {
    await loadRows();
    fail = true;
    await page.getByRole("checkbox", { name: "Include retired results" }).click();
    await expect(page.getByText("Could not load recent submissions. Try again.")).toBeVisible();
    const spot = await read();
    want("filter failure", spot, "Recent submissions");
    if (!seen(spot.recent, spot.height)) failures.push("filter failure: message is outside the window");
    if (!spot.filter || !spot.recent || spot.recent.top < spot.filter.bottom - 2)
      failures.push("filter failure: message is not under the filter");
  });
  await cell("refresh failure", async () => {
    await loadRows();
    fail = true;
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByText("Could not load recent submissions. Try again.")).toBeVisible();
    const spot = await read();
    want("refresh failure", spot, "Refresh");
    if (spot.tag !== "BUTTON") failures.push(`refresh failure: tag ${spot.tag}`);
    if (spot.rows !== 20) failures.push(`refresh failure: rows ${spot.rows}`);
    if (!seen(spot.recent, spot.height))
      failures.push("refresh failure: message is outside the window");
    if (!spot.list || !spot.recent || !spot.refresh || !(spot.recent.top < spot.list.top))
      failures.push("refresh failure: message is not above the list");
    if (!spot.refresh || !spot.recent || spot.recent.top < spot.refresh.top - 2)
      failures.push("refresh failure: message is not next to Refresh");
  });
  await cell("try again above failure", async () => {
    const before = await read();
    fail = true;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("Could not load recent submissions. Try again.")).toBeVisible();
    const spot = await read();
    want("try again above failure", spot, "Try again");
    if (spot.tag !== "BUTTON") failures.push(`try again above failure: tag ${spot.tag}`);
    if (!before.again || !spot.again || Math.abs(spot.again.top - before.again.top) > 8)
      failures.push("try again above failure: button moved");
    if (Math.abs(spot.scroll - before.scroll) > 2)
      failures.push("try again above failure: page scrolled");
  });
  await cell("try again above success", async () => {
    const before = await read();
    fail = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await listReplaced(page);
    await expect(page.getByText("word1", { exact: true })).toBeVisible();
    const spot = await read();
    want("try again above success", spot, " word1 ");
    if (spot.tag !== "ARTICLE") failures.push(`try again above success: tag ${spot.tag}`);
    if (Math.abs(spot.scroll - before.scroll) > 2)
      failures.push("try again above success: page scrolled");
    const firstTop = await page.locator("article.hit").first().evaluate((node) => {
      return node.getBoundingClientRect().top;
    });
    if (!spot.focus || Math.abs(spot.focus.top - firstTop) > 2)
      failures.push("try again above success: focus is not the first row");
  });
  await cell("refresh success", async () => {
    fail = false;
    await page.getByRole("button", { name: "Refresh" }).click();
    await listReplaced(page);
    await expect(page.getByText("word20", { exact: true })).toBeVisible();
    const spot = await read();
    want("refresh success", spot, "Refresh");
    if (spot.tag !== "BUTTON") failures.push(`refresh success: tag ${spot.tag}`);
  });
  await cell("show older failure", async () => {
    const button = page.getByRole("button", { name: "Show older submissions" });
    await button.scrollIntoViewIfNeeded();
    const before = await read();
    fail = true;
    await button.click();
    await expect(page.getByText("Could not load older submissions. Try again.")).toBeVisible();
    const spot = await read();
    want("show older failure", spot, "Try again");
    if (spot.tag !== "BUTTON") failures.push(`show older failure: tag ${spot.tag}`);
    if (Math.abs(spot.scroll - before.scroll) > 2) failures.push("show older failure: page scrolled");
    if (!before.older || !spot.again || Math.abs(spot.again.top - before.older.top) > 80)
      failures.push("show older failure: Try again is not where Show older was");
  });
  await cell("try again below failure", async () => {
    const before = await read();
    fail = true;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("Could not load older submissions. Try again.")).toBeVisible();
    const spot = await read();
    want("try again below failure", spot, "Try again");
    if (spot.tag !== "BUTTON") failures.push(`try again below failure: tag ${spot.tag}`);
    if (Math.abs(spot.scroll - before.scroll) > 2)
      failures.push("try again below failure: page scrolled");
    if (!before.again || !spot.again || Math.abs(spot.again.top - before.again.top) > 8)
      failures.push("try again below failure: button moved");
  });
  await cell("try again below success", async () => {
    const before = await read();
    fail = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("word21", { exact: true })).toBeVisible();
    const spot = await read();
    want("try again below success", spot, "word21");
    if (spot.tag !== "ARTICLE") failures.push(`try again below success: tag ${spot.tag}`);
    if (Math.abs(spot.scroll - before.scroll) > 2)
      failures.push("try again below success: page scrolled");
  });
  await cell("show older success", async () => {
    await loadRows();
    const button = page.getByRole("button", { name: "Show older submissions" });
    await button.scrollIntoViewIfNeeded();
    const before = await read();
    await button.click();
    await expect(page.getByText("word21", { exact: true })).toBeVisible();
    const spot = await read();
    want("show older success", spot, "word21");
    if (spot.tag !== "ARTICLE") failures.push(`show older success: tag ${spot.tag}`);
    if (Math.abs(spot.scroll - before.scroll) > 2) failures.push("show older success: page scrolled");
  });
  const moved = async (name: string, press: () => Promise<void>, bad: boolean) => {
    await loadRows();
    if (name.includes("older")) {
      await page.getByRole("button", { name: "Show older submissions" }).scrollIntoViewIfNeeded();
    }
    arm();
    fail = bad;
    await press();
    await expect.poll(() => waiting).toBe(true);
    await search.click();
    await search.fill("klama");
    const parked = await page.evaluate(() => window.scrollY);
    release();
    if (bad)
      await expect(page.getByText(/Could not load (recent|older) submissions/)).toBeVisible();
    else {
      await listReplaced(page);
      await expect(page.getByText("word1", { exact: true })).toBeVisible();
    }
    const spot = await read();
    if (spot.tag !== "INPUT" || spot.value !== "klama")
      failures.push(`${name}: focused ${spot.tag} ${spot.value}`);
    if (!seen(spot.focus, spot.height))
      failures.push(`${name}: focused element is outside the window`);
    if (Math.abs(spot.scroll - parked) > 2) failures.push(`${name}: page scrolled`);
    hold = false;
  };
  await cell("moved failure", () =>
    moved("moved failure", () => page.getByRole("button", { name: "Refresh" }).click(), true),
  );
  await cell("moved success", () =>
    moved("moved success", () => page.getByRole("button", { name: "Refresh" }).click(), false),
  );
  expect(failures, failures.join("\n")).toEqual([]);
});

test("an empty part names the gap, the filter, or the end", async ({ page }) => {
  const pages = new Map<string, { items: ReturnType<typeof item>[]; next: string | null }>();
  await page.route("**/api/v1/recent*", async (route) => {
    const after = new URL(route.request().url()).searchParams.get("after") ?? "";
    const step = pages.get(after);
    if (!step) throw new Error(`No recent page for ${after || "the start"}`);
    await route.fulfill({ json: pageBody(step.items, step.next) });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const failures: string[] = [];
  const cell = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
      failures.push(`${name}: ${reason}`);
    }
  };
  const older = () => page.getByRole("button", { name: "Show older submissions" });
  await cell("first part empty", async () => {
    pages.clear();
    pages.set("", { items: [], next: CURSOR(40) });
    await page.goto("/recent");
    await expect(page.getByText("No matching submissions in this part of the list.")).toBeVisible();
    await expect(older()).toBeVisible();
    await expect(page.getByText("End of the list.")).toHaveCount(0);
    await expect(page.getByText("No submissions match this filter.")).toHaveCount(0);
    expect(
      await page.evaluate(() => {
        const text = [...document.querySelectorAll("p")].find(
          (node) => node.textContent === "No matching submissions in this part of the list.",
        );
        const button = [...document.querySelectorAll("button")].find(
          (node) => node.textContent?.trim() === "Show older submissions",
        );
        if (!text || !button) return false;
        return Boolean(
          text.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
        );
      }),
    ).toBe(true);
  });
  await cell("whole list empty after presses", async () => {
    pages.clear();
    pages.set("", { items: [], next: CURSOR(40) });
    pages.set(CURSOR(40), { items: [], next: CURSOR(30) });
    pages.set(CURSOR(30), { items: [], next: null });
    await page.goto("/recent");
    await older().click();
    await older().click();
    await expect(page.getByText("No submissions match this filter.")).toBeVisible();
    await expect(page.getByText("End of the list.")).toHaveCount(0);
    await expect(older()).toHaveCount(0);
    await expect(page.getByText("No matching submissions in this part of the list.")).toHaveCount(0);
  });
  await cell("last part empty", async () => {
    pages.clear();
    pages.set("", { items: [item(1)], next: CURSOR(40) });
    pages.set(CURSOR(40), { items: [], next: null });
    await page.goto("/recent");
    await expect(page.getByText("word1", { exact: true })).toBeVisible();
    const button = older();
    await button.scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => window.scrollY);
    await button.click();
    await expect(page.getByText("End of the list.")).toBeVisible();
    await expect(page.getByText("word1", { exact: true })).toBeVisible();
    const place = await page.evaluate(() => {
      const row = document.querySelector("article");
      const end = [...document.querySelectorAll("p")].find(
        (node) => node.textContent === "End of the list.",
      );
      const active = document.activeElement;
      const rect = active instanceof Element ? active.getBoundingClientRect() : null;
      return {
        follows:
          !!row &&
          !!end &&
          Boolean(row.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING),
        tag: active?.tagName ?? "",
        text: (active?.textContent ?? "").replace(/\s+/g, " ").trim(),
        top: rect?.top ?? null,
        bottom: rect?.bottom ?? null,
        height: window.innerHeight,
        scroll: window.scrollY,
      };
    });
    if (!place.follows) throw new Error("end is not below the rows");
    if (place.tag !== "P" || place.text !== "End of the list.")
      throw new Error(`focused ${place.tag} ${place.text}`);
    if (
      place.top === null ||
      place.bottom === null ||
      place.bottom <= 1 ||
      place.top >= place.height - 1
    )
      throw new Error(`focused element is outside the window (${place.top})`);
    if (Math.abs(place.scroll - before) > 2) throw new Error("page scrolled");
    await expect(page.getByText("No submissions match this filter.")).toHaveCount(0);
    await expect(page.getByText("No matching submissions in this part of the list.")).toHaveCount(0);
  });
  expect(failures, failures.join("\n")).toEqual([]);
});

test("recent filters keep their choices across reload, Back and older pages", async ({ page }) => {
  const requests: URLSearchParams[] = [];
  await page.route("**/api/v1/recent*", async (route) => {
    const { searchParams } = new URL(route.request().url());
    requests.push(searchParams);
    const older = searchParams.has("after");
    await route.fulfill({
      json: pageBody([item(older ? 1 : 2, { spelling: older ? "olderword" : "newerword" })],
        older ? null : CURSOR(2)),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/recent");
  const boxes = ["Include retired results", "New words", "Not yet reviewed by others"]
    .map((name) => page.getByRole("checkbox", { name, exact: true }));
  for (const box of boxes) {
    await expect(box).toBeVisible();
    await expect(box).not.toBeChecked();
    await box.check();
  }
  await page.goBack();
  await expect(page).toHaveURL(/\/recent\?retired=1&new=1$/);
  await expect(boxes[2]).not.toBeChecked();
  await page.goForward();
  await expect(page).toHaveURL(/\/recent\?retired=1&new=1&unreviewed=1$/);
  for (const box of boxes) await expect(box).toBeChecked();
  await page.reload();
  for (const box of boxes) await expect(box).toBeChecked();
  await expect(page.getByText("newerword")).toBeVisible();
  await expect(page.getByText("A word is new if this server had no definition of it before.")).toBeVisible();
  await expect.poll(() => fitsWidth(page)).toBe(true);
  await page.getByRole("button", { name: "Show older submissions" }).click();
  await expect(page.getByText("olderword")).toBeVisible();
  expect(Object.fromEntries(requests.at(-1)!)).toEqual({
    retired: "1", new: "1", unreviewed: "1", after: "2",
  });
  await shot(page, "filters-390");
  await page.setViewportSize({ width: 1280, height: 900 });
  await shot(page, "filters-1280");
});
