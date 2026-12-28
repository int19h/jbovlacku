import { test, expect, type Page } from "@playwright/test";
import { fixture } from "./helpers.ts";
import {
  Signatory,
  action,
  deliver,
  openInApp,
  settled,
  signIn,
  startCore,
} from "./retire-rig.ts";

/** A server without an evaluation refuses only the reads that need one. */
const EVALUATING =
  /\/api\/v1\/(?:manifest|recent|search|words\/|identities\/[^?]*(?:\?(?!.*accepted=1)|$)|account-control|embedding-profiles|packages\/|ranking-base)/;

/** Refuses `paths` as a starting server does. */
async function start(page: Page, paths: RegExp) {
  await page.route(paths, (route) =>
    route.fulfill({
      status: 503,
      headers: { "retry-after": "5" },
      json: {
        code: "starting",
        message: "The server is starting. Try again soon.",
        event: null,
        field: null,
      },
    }),
  );
}

test.beforeAll(startCore);

test("a signature follows the newest accepted record while the server has no evaluation", async ({
  page,
}) => {
  const reader = new Signatory();
  await signIn(page, reader);
  const known = reader.bless(fixture().definitions.vlacku);
  await deliver(page, known);
  await openInApp(page, "/word/cukta");
  const entry = page.locator("article.definition").first();
  await expect(action(entry, "Endorse")).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  // The server starts again under the open page, and another device signs.
  await start(page, EVALUATING);
  const newer = reader.bless(fixture().definitions.lo);
  const sent = await page.request.post("/api/v1/events", { data: newer });
  expect(sent.ok()).toBe(true);
  const post = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/api/v1/events"),
  );
  await action(entry, "Endorse").click();
  const { envelope } = (await post).postDataJSON();
  expect(envelope.header.previous).toEqual([newer.envelope.id]);
  await settled(page, envelope.id);
});

test("a failed read of a rafsi claim does not hide the rafsi on the next visit", async ({
  page,
}) => {
  let failed = 0;
  let fail = true;
  await page.route(/\/api\/v1\/search\?/, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    // A row reads the claim itself when its preview names no rafsi.
    for (const hit of json.hits) if (hit.preview) delete hit.preview.rafsi;
    await route.fulfill({ response, json });
  });
  const claims = new Set<string>();
  const word = await page.request.get("/api/v1/search?q=cukta&language=en");
  const { word_id } = (await word.json()).hits[0];
  const answer = await page.request.get(
    `/api/v1/words/${encodeURIComponent(word_id)}`,
  );
  for (const assignment of (await answer.json()).assignments)
    for (const claim of assignment.claims) claims.add(claim);
  expect(claims.size).toBeGreaterThan(0);
  await page.route(/\/api\/v1\/events\/[^?]/, (route) => {
    const id = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").pop()!,
    );
    if (!fail || !claims.has(id)) return route.fallback();
    failed++;
    return route.abort();
  });
  const search = "/search?q=cukta&lang=en";
  await page.goto(search);
  await expect.poll(() => failed).toBeGreaterThan(0);
  fail = false;
  await openInApp(page, "/about");
  await openInApp(page, search);
  await expect(
    page.locator("main .rafsi:visible", { hasText: "cku" }).first(),
  ).toBeVisible();
});
