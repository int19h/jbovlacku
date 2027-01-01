import { test, expect, type Page } from "@playwright/test";
import { fixture, openWord } from "./helpers.ts";

// Other tests can publish more valid claims for the seed word.
const seededRafsi = /(?:^|, )cku(?:, |$)/;

type Hit = {
  word?: { spelling?: string };
  definitions: string[];
  preview?: Record<string, unknown> & {
    event?: string;
    attribution?:
      | ({ dates: Record<string, string> } & Record<string, unknown>)
      | null;
  };
};
/**
 * Routes server search pages so that the ckusro row previews the imported
 * definition. The shared test server can hold a newer native "library"
 * definition of ckusro from another suite, and the server previews the
 * lowest event ID among equal matches, so that definition can win. The
 * imported fields below are the seed's signed values, as the server sends
 * them. `edit` then changes each hit for one test.
 */
async function routeImportedPreview(page: Page, edit?: (hit: Hit) => void) {
  const f = fixture();
  await page.route("**/api/v1/search?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { hits?: Hit[] };
    for (const hit of body.hits ?? []) {
      if (
        hit.word?.spelling === "ckusro" &&
        hit.preview &&
        hit.preview.event !== f.definitions.imported &&
        hit.definitions.includes(f.definitions.imported)
      )
        hit.preview = {
          ...hit.preview,
          event: f.definitions.imported,
          word_kind: "lujvo",
          plain_text: "x1 is a library of books x2.",
          selmaho: [],
          issuer: f.identities.importer,
          notes: false,
          attribution: {
            source: "https://lensisku.invalid",
            author: "arj",
            account: { origin: "https://lensisku.invalid", account: 8 },
            dates: { created_at: "2003-03-12T10:00:00Z" },
          },
        };
      edit?.(hit);
    }
    await route.fulfill({ response, json: body });
  });
}

test("server search rows show rafsi, attribution, date, and notes from the search response", async ({
  page,
}) => {
  // A preceding test on the shared server can add cuk beside the seeded cku.
  // The row fields come from the search response itself. Reads that used to
  // fill them per row are refused, so a row that still needs them stays empty.
  await page.route("**/api/v1/words/**", (route) => route.abort());
  await page.route("**/api/v1/events/**", (route) => route.abort());
  await page.route("**/api/v1/bodies/**", (route) => route.abort());
  await page.goto("/search?q=book&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  const cukta = results.locator("article").filter({
    has: page.getByRole("link", { name: "cukta", exact: true }),
  });
  await expect(cukta.locator(".rafsi")).toHaveText(seededRafsi);
  await expect(
    cukta.locator(".attribution-line a[href^='/identity/']"),
  ).toBeVisible();
  await expect(cukta.getByRole("link", { name: "notes" })).toBeVisible();
  // The imported row needs the imported definition as its preview.
  await routeImportedPreview(page);
  await page.goto("/search?q=library&lang=en");
  const imported = results.locator("article").filter({
    has: page.getByRole("link", { name: "ckusro", exact: true }),
  });
  await expect(imported.locator(".attribution-line")).toContainText("arj");
  await expect(imported.locator(".attribution-line")).toContainText("Mar 2003");
});

test("a server search page with an over-long preview field still shows the hit", async ({
  page,
}) => {
  // The format allows any selma'o length, so one signer's long name must
  // not cost the page. The browser drops the long name and keeps the row.
  await page.route("**/api/v1/words/**", (route) => route.abort());
  await page.route("**/api/v1/events/**", (route) => route.abort());
  await page.route("**/api/v1/bodies/**", (route) => route.abort());
  await page.route("**/api/v1/search?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const hit of body.hits ?? [])
      if (hit.preview && hit.word?.spelling === "cukta") {
        hit.preview.selmaho = ["X".repeat(200), "BAI"];
        hit.preview.rafsi = ["r".repeat(200), ...(hit.preview.rafsi ?? [])];
      }
    await route.fulfill({ response, json: body });
  });
  await page.goto("/search?q=book&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  const cukta = results.locator("article").filter({
    has: page.getByRole("link", { name: "cukta", exact: true }),
  });
  await expect(cukta.locator(".rafsi")).toHaveText(seededRafsi);
  await expect(cukta.locator(".rafsi")).not.toContainText("r".repeat(200));
  await expect(cukta.getByText("BAI", { exact: true })).toBeVisible();
  await expect(
    cukta.locator(".attribution-line a[href^='/identity/']"),
  ).toBeVisible();
  await expect(page.getByText(/invalid search page/)).toHaveCount(0);
});

test("a server row upgrades its attribution line from the signed record", async ({
  page,
}) => {
  // With the reads allowed, the imported author links to the source-account
  // evidence, as the row did before the preview carried the fields.
  await routeImportedPreview(page);
  await page.goto("/search?q=library&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  const imported = results.locator("article").filter({
    has: page.getByRole("link", { name: "ckusro", exact: true }),
  });
  const author = imported.locator(".attribution-line a", { hasText: "arj" });
  await expect(author).toHaveAttribute("href", /^https:\/\//);
  await expect(author).toHaveAttribute("title", /evidence/);
  await expect(imported.locator(".attribution-line")).toContainText("Mar 2003");
});

test("a refused body read keeps the preview attribution line", async ({
  page,
}) => {
  // The envelope read succeeds and the body read fails. The record line
  // would then lose the source author, the date, and the notes link.
  let refused = 0;
  await page.route("**/api/v1/bodies/**", (route) => {
    refused += 1;
    return route.abort();
  });
  const results = page.getByRole("region", { name: "Search results" });
  await routeImportedPreview(page);
  await page.goto("/search?q=library&lang=en");
  const imported = results.locator("article").filter({
    has: page.getByRole("link", { name: "ckusro", exact: true }),
  });
  await expect(imported.locator(".hit-judgment")).not.toBeEmpty();
  await expect.poll(() => refused).toBeGreaterThan(0);
  // Give the row time to apply the failed read.
  await page.waitForTimeout(1500);
  const line = imported.locator(".attribution-line");
  await expect(line).toContainText("arj");
  await expect(line).toContainText("imported by");
  await expect(line).toContainText("Mar 2003");
  refused = 0;
  await page.goto("/search?q=book&lang=en");
  const cukta = results.locator("article").filter({
    has: page.getByRole("link", { name: "cukta", exact: true }),
  });
  await expect(cukta.locator(".hit-judgment")).not.toBeEmpty();
  await expect.poll(() => refused).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  await expect(cukta.getByRole("link", { name: "notes" })).toBeVisible();
});

test("the preview date bound keeps the date label the row reads", async ({
  page,
}) => {
  // The row keeps the preview line, so the date comes from the bounded
  // preview dates. Nine labels exceed the bound of eight.
  await page.route("**/api/v1/words/**", (route) => route.abort());
  await page.route("**/api/v1/events/**", (route) => route.abort());
  await page.route("**/api/v1/bodies/**", (route) => route.abort());
  await routeImportedPreview(page, (hit) => {
    if (hit.preview?.attribution && hit.word?.spelling === "ckusro")
      hit.preview.attribution.dates = {
        a: "1",
        b: "2",
        c: "3",
        created_at: "2020-01-15T12:00:00Z",
        d: "4",
        e: "5",
        f: "6",
        g: "7",
        time: "1000000000",
      };
  });
  await page.goto("/search?q=library&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  const imported = results.locator("article").filter({
    has: page.getByRole("link", { name: "ckusro", exact: true }),
  });
  await expect(imported.locator(".attribution-line")).toContainText("arj");
  // The SQL time label wins over created_at, as on the definition page.
  await expect(imported.locator(".attribution-line")).toContainText("Sep 2001");
  await expect(imported.locator(".attribution-line")).not.toContainText(
    "Jan 2020",
  );
});

test("the unavailable note follows the latest ranking failure", async ({
  page,
}) => {
  await page.route("**/api/v1/ranking-base?*", (route) =>
    route.fulfill({ status: 500, body: "broken" }),
  );
  await page.goto("/trust");
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await openWord(page, "cukta");
  const note = page.getByText(/Personal scores are unavailable:/);
  await expect(note).toContainText(
    "The ranking base did not load. Request failed (500).",
  );
  // A retry that fails in a new way shows the new reason.
  await page.unroute("**/api/v1/ranking-base?*");
  await page.route("**/api/v1/ranking-base?*", (route) => route.abort());
  await note.getByRole("button", { name: "Try again" }).click();
  await expect(note).toContainText(
    "The ranking base did not load. No connection to the server.",
  );
  await expect(note).not.toContainText("Request failed (500).");
});

test("focus stays on a row link when the signed record upgrades the attribution line", async ({
  page,
}) => {
  await routeImportedPreview(page);
  for (const [query, spelling, selector] of [
    ["book", "cukta", ".attribution-line a[href$='#notes']"],
    ["library", "ckusro", ".attribution-line a.identity-link"],
  ] as const) {
    let release = () => {};
    let held = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/v1/bodies/**", async (route) => {
      held += 1;
      await gate;
      await route.continue();
    });
    await page.goto(`/search?q=${query}&lang=en`);
    const row = page
      .getByRole("region", { name: "Search results" })
      .locator("article")
      .filter({ has: page.getByRole("link", { name: spelling, exact: true }) });
    const target = row.locator(selector);
    await expect(target).toBeVisible();
    await expect.poll(() => held).toBeGreaterThan(0);
    await target.focus();
    await expect(target).toBeFocused();
    release();
    // The upgraded line carries the signed record's date or author link.
    if (spelling === "ckusro")
      await expect(
        row.locator(".attribution-line a", { hasText: "arj" }),
      ).toHaveAttribute("href", /^https:\/\//);
    else await expect(row.getByRole("img", { name: "place 1" })).toBeVisible();
    await expect(row.locator(selector)).toBeFocused();
    await page.unroute("**/api/v1/bodies/**");
  }
});

test("a malformed preview list takes the documented fallback", async ({
  page,
}) => {
  await page.route("**/api/v1/search?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    for (const hit of body.hits ?? [])
      if (hit.preview && hit.word?.spelling === "cukta")
        hit.preview.rafsi = [42];
    await route.fulfill({ response, json: body });
  });
  await page.goto("/search?q=book&lang=en");
  const cukta = page
    .getByRole("region", { name: "Search results" })
    .locator("article")
    .filter({ has: page.getByRole("link", { name: "cukta", exact: true }) });
  // The row reads the rafsi from the word's claims, as an older response does.
  await expect(cukta.locator(".rafsi")).toHaveText(seededRafsi);
});

test("quiet actions and place notes align on sunk backgrounds", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => {
    const fixture = document.createElement("div");
    fixture.id = "leftovers-fixture";
    fixture.innerHTML = `<div class="sunk"><button class="btn btn-quiet">Change</button></div>
      <div class="place-strip"><span><span>1</span><bdi>book</bdi></span><a class="tail" href="#">Add descriptions</a></div>`;
    document.body.append(fixture);
  });
  const button = page.locator("#leftovers-fixture button");
  await button.hover();
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    const colors = await button.evaluate((node) => [getComputedStyle(node).backgroundColor, getComputedStyle(node.parentElement!).backgroundColor]);
    expect(colors[0]).not.toBe(colors[1]);
  }
  const boxes = await page.locator("#leftovers-fixture .place-strip > *").evaluateAll((nodes) => nodes.map((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect().top;
  }));
  expect(Math.abs(boxes[0] - boxes[1])).toBeLessThanOrEqual(2);
});
