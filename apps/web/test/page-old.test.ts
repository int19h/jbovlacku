import { randomBytes } from "node:crypto";
import { expect, test, type Page, type Route } from "@playwright/test";
import { clickPageStatus, fixture } from "./helpers.ts";
import {
  action as cardAction,
  card as definitionCard,
  choose,
  deliver,
  openInApp,
  own,
  publishOne,
  Signatory,
  signIn,
  startCore,
} from "./retire-rig.ts";

test.beforeAll(startCore);

const action = (page: Page) =>
  page.getByRole("button", { name: "Update this page", exact: true });
const refuse = (route: Route, status = 410, code = "snapshot_expired") =>
  route.fulfill({
    status,
    json: { code, message: "The requested result is unavailable." },
  });

for (const pageType of ["word", "definition"] as const) {
  test(`${pageType} keeps the definition on a late 410 from the reviewer read`, async ({
    page,
  }, testInfo) => {
    if (pageType === "word")
      await page.setViewportSize({ width: 390, height: 844 });
    const target = fixture().definitions.cukta1;
    await page.goto(
      pageType === "word"
        ? "/word/cukta?lang=en"
        : `/definition/${encodeURIComponent(target)}`,
    );
    const card = page.locator(
      `article.definition[aria-labelledby="def-${target.slice(5, 17)}"]`,
    );
    const details = card.locator("details.judgment-details");
    await expect(details).toBeVisible();
    let expired = false;
    await page.route(/\/api\/v1\/words\/.*[?&]reviewers=1(?:&|$)/, (route) => {
      expired = true;
      expect(
        new URL(route.request().url()).searchParams.get("snapshot"),
      ).toMatch(/^sha256:/);
      return refuse(route);
    });
    await details.locator("summary").click();
    await expect.poll(() => expired).toBe(true);
    await expect(card).toBeVisible();
    await expect(action(page)).toHaveCount(1, { timeout: 4000 });
    await expect(
      page.getByRole("region", { name: "Page status" }),
    ).toContainText("The dictionary has changed since this page was loaded.");
    if (pageType === "word" && testInfo.project.name === "chromium")
      await page.screenshot({ path: testInfo.outputPath("old-page-390.png") });
    const address = page.url();
    await page.unroute(/\/api\/v1\/words\/.*[?&]reviewers=1(?:&|$)/);
    await clickPageStatus(page, "Update this page");
    await expect(action(page)).toHaveCount(0);
    await expect(card).toBeInViewport();
    await expect(details).toHaveJSProperty("open", true);
    expect(page.url()).toBe(address);
  });
}

test("profile update asks before dropping a changed name", async ({ page }) => {
  const reader = new Signatory();
  await signIn(page, reader);
  const record = reader.define("broda", "An activity item for this key.");
  await deliver(page, record);
  let expired = false;
  await page.route(/\/activity(?:\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("snapshot")) return route.fallback();
    if (url.searchParams.has("after")) {
      expired = true;
      return refuse(route);
    }
    const response = await route.fetch();
    const body = await response.json();
    const activity = {
      id: record.envelope.id,
      action: record.envelope.header.action,
      interpretation: "effective",
      body_status: "available",
      reasons: [],
      seen: null,
    };
    return route.fulfill({
      response,
      json: { ...body, items: [activity], next: activity.id },
    });
  });
  await openInApp(page, `/identity/${encodeURIComponent(reader.id)}`);
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await name.fill("Unsaved name");
  await page
    .getByRole("button", { name: "More activity", exact: true })
    .click();
  await expect.poll(() => expired).toBe(true);
  await expect(
    page.getByRole("list", { name: "Recent activity" }).locator("li"),
  ).toHaveCount(1);
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await clickPageStatus(page, "Update this page");
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(name).toHaveValue("Unsaved name");
});

for (const failure of ["expired", "busy", "advanced"] as const) {
  test(`a late search read handles a snapshot that is ${failure}`, async ({
    page,
  }) => {
    await page.goto("/about");
    const token = `z${randomBytes(5).toString("hex")}`;
    const writer = new Signatory();
    const events = [];
    for (const c of "bcdfgklmn")
      for (const v of "aeiou")
        events.push(
          writer.define(`${c}${v}zgi`, `A ${token} meaning for ${c}${v}.`),
        );
    await deliver(page, ...events);
    await page.goto(`/search?q=${token}&lang=en`);
    const results = page.getByRole("region", {
      name: "Definitions",
      exact: true,
    });
    const rows = results.locator("article");
    await expect(rows).toHaveCount(20);
    await results.getByRole("button", { name: "Show more" }).click();
    await expect(rows).toHaveCount(40);
    let late = false;
    let probes = 0;
    let previous: string | null = null;
    const nextBatch = /\/api\/v1\/search\?.*[?&]after=/;
    await page.route("**/api/v1/manifest", async (route) => {
      if (!late) return route.fallback();
      probes++;
      if (failure !== "busy") return route.fallback();
      const response = await route.fetch();
      return route.fulfill({
        response,
        json: { ...(await response.json()), snapshot: previous },
      });
    });
    if (failure === "advanced")
      await deliver(page, writer.define("nuzgi", "A separate new definition."));
    await page.route(nextBatch, (route) => {
      late = true;
      previous = new URL(route.request().url()).searchParams.get("snapshot");
      return failure === "expired"
        ? refuse(route)
        : refuse(route, 503, "resource_unavailable");
    });
    await results.getByRole("button", { name: "Show more" }).click();
    await expect.poll(() => late).toBe(true);
    await expect(rows).toHaveCount(40);
    if (failure !== "busy") {
      await expect(action(page)).toHaveCount(1, { timeout: 4000 });
      const row = rows.nth(24).locator(".hw");
      const word = await row.innerText();
      await row.focus();
      expect(probes).toBe(failure === "expired" ? 0 : 1);
      await page.unroute(nextBatch);
      let updatePin: string | null = null;
      await page.route(/\/api\/v1\/search\?/, async (route) => {
        const pin = new URL(route.request().url()).searchParams.get("snapshot");
        expect(pin).toMatch(/^sha256:/);
        if (updatePin) expect(pin).toBe(updatePin);
        updatePin = pin;
        if (failure !== "advanced") return route.fallback();
        const response = await route.fetch();
        const data = await response.json();
        // The new view no longer returns the entry the reader was on.
        data.hits = data.hits.filter(
          (hit: { word: { spelling: string } }) => hit.word.spelling !== word,
        );
        return route.fulfill({ response, json: data });
      });
      await clickPageStatus(page, "Update this page");
      if (failure === "expired") {
        await expect(rows).toHaveCount(40);
        await expect(
          results.getByRole("link", { name: word, exact: true }),
        ).toBeFocused();
      } else {
        await expect(
          page.getByText("The entry you were reading is unavailable here."),
        ).toBeVisible();
        expect(updatePin).not.toBe(previous);
        await expect(rows).toHaveCount(40);
        await expect(rows.locator(".hw:focus")).toBeInViewport();
      }
    } else {
      await expect(results).toContainText(
        "The requested result is unavailable.",
      );
      await expect.poll(() => probes).toBe(1);
      await expect(action(page)).toHaveCount(0);
    }
  });
}

test("Trust keeps its view field when the pinned view has expired", async ({
  page,
}) => {
  const id = fixture().view;
  let expired = false;
  await page.route(`**/api/v1/events/${encodeURIComponent(id)}?*`, (route) => {
    if (!new URL(route.request().url()).searchParams.has("snapshot"))
      return route.fallback();
    expired = true;
    return refuse(route);
  });
  await page.goto("/trust");
  await expect.poll(() => expired).toBe(true);
  const view = page.getByRole("textbox", { name: "Signed view event ID" });
  await view.fill("A view I have not saved");
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await clickPageStatus(page, "Update this page");
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(view).toHaveValue("A view I have not saved");
  await page.unroute(`**/api/v1/events/${encodeURIComponent(id)}?*`);
  await clickPageStatus(page, "Update this page");
  await page.getByRole("button", { name: "Leave without saving" }).click();
  await expect(action(page)).toHaveCount(0);
  await expect(view).toHaveValue("");
});

test("a missing calculation keeps the score unknown and offers an update", async ({
  page,
}) => {
  const id = fixture().words.cukta;
  let missed = false;
  await page.route(
    new RegExp(`/api/v1/words/${encodeURIComponent(id)}\\?`),
    async (route) => {
      const response = await route.fetch();
      const word = await response.json();
      missed = true;
      return route.fulfill({
        response,
        json: {
          ...word,
          calculation: null,
          scores: [],
          layers: [],
          unavailable_scores: word.definitions,
        },
      });
    },
  );
  await page.route("**/api/v1/manifest", async (route) => {
    if (!missed) return route.fallback();
    const response = await route.fetch();
    return route.fulfill({
      response,
      json: {
        ...(await response.json()),
        snapshot: "sha256:" + "1".repeat(64),
      },
    });
  });
  await page.goto("/search?q=book&lang=en");
  const row = page
    .getByRole("article")
    .filter({ has: page.getByRole("link", { name: "cukta", exact: true }) })
    .first();
  await expect(
    row.getByRole("img", { name: "Score unavailable" }),
  ).toBeVisible();
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
});

test("an expired signing history capture can recover without marking the word page old", async ({
  page,
}) => {
  const reader = new Signatory();
  await signIn(page, reader);
  const other = reader.define("broda", "A record sent from another browser.");
  await deliver(page, other);
  let reads = 0;
  await page.route(
    `**/api/v1/identities/${encodeURIComponent(reader.id)}/activity?*`,
    (route) => {
      if (!new URL(route.request().url()).searchParams.has("envelopes"))
        return route.fallback();
      return ++reads === 1 ? refuse(route) : route.fallback();
    },
  );
  await page.goto("/word/cukta?lang=en");
  await expect.poll(() => reads).toBeGreaterThan(1);
  await expect(
    page.getByRole("heading", { name: "cukta", exact: true }),
  ).toBeVisible();
  await expect(action(page)).toHaveCount(0);
});

test("restoring search and activity holds pagination and respects a scroll", async ({ page }) => {
  await page.goto("/about");
  const token = `z${randomBytes(5).toString("hex")}`;
  const writer = new Signatory();
  await deliver(page, ...[..."bcdfgklmn"].flatMap((c) =>
    [..."aeiou"].map((v) => writer.define(`${c}${v}zgi`, `A ${token} meaning.`))));
  for (const person of [false, true]) {
    await page.goto(person ? `/identity/${encodeURIComponent(writer.id)}` : `/search?q=${token}&lang=en`);
    const host = person ? page.locator("main") : page.getByRole("region", { name: "Definitions", exact: true });
    const rows = person ? host.getByRole("list", { name: "Recent activity" }).locator("li") : host.locator("article");
    const more = host.getByRole("button", { name: person ? "More activity" : "Show more", exact: true });
    await expect(rows).toHaveCount(20);
    await more.click();
    await expect(rows).toHaveCount(40);
    const next = person ? /\/activity\?.*[?&]after=/ : /\/api\/v1\/search\?.*[?&]after=/;
    await page.route(next, (route) => refuse(route));
    await more.click();
    await expect(action(page)).toBeVisible();
    await page.unroute(next);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reads = 0;
    await page.route(next, async (route) => {
      reads++;
      await gate;
      await route.fallback();
    });
    if (!person) await rows.nth(24).locator(".hw").focus();
    await clickPageStatus(page, "Update this page");
    await expect.poll(() => reads).toBe(1);
    await expect(rows).toHaveCount(20);
    try {
      await expect.soft(more).toBeDisabled({ timeout: 1000 });
      if (!person) {
        const scroll = () => page.evaluate(() => scrollY);
        const before = await scroll();
        await page.mouse.move(320, 200);
        await page.mouse.wheel(0, before > 300 ? -250 : 250);
        await expect.poll(scroll).not.toBe(before);
        const chosen = await scroll();
        release();
        await expect(rows).toHaveCount(40);
        await expect(more).toBeEnabled();
        await expect.soft(rows.nth(24).locator(".hw")).not.toBeFocused();
        expect.soft(Math.abs(await scroll() - chosen)).toBeLessThan(20);
      }
    } finally {
      release();
    }
    await expect(rows).toHaveCount(40);
    await expect(more).toBeEnabled();
    expect(reads).toBe(1);
    await page.unroute(next);
  }
});

const freshWord = () => {
  const b = randomBytes(4);
  const c = "bcdfgjklmnprstv";
  const v = "aeiou";
  const pair = [
    "bl", "br", "cl", "cr", "dr", "fl", "fr", "gl",
    "gr", "kl", "kr", "pl", "pr", "sk", "sp", "st",
  ];
  return `${c[b[0] % c.length]}${v[b[1] % 5]}${pair[b[2] % pair.length]}${v[b[3] % 5]}`;
};

const expireBodyOnce = (page: Page, id: string) =>
  page.route(
    `**/api/v1/events/${encodeURIComponent(id)}?*`,
    (route) =>
      new URL(route.request().url()).searchParams.has("snapshot")
        ? refuse(route)
        : route.fallback(),
    { times: 1 },
  );

test("retire and Refresh status read the current dictionary after an update", async ({
  page,
}) => {
  const spelling = freshWord();
  let secondWord = freshWord();
  while (secondWord === spelling) secondWord = freshWord();
  const { author, id, path } = await publishOne(page, spelling);
  const second = author.define(secondWord, "Second definition to retire.");
  await deliver(page, second);
  await signIn(page, author);
  await expireBodyOnce(page, id);
  await openInApp(page, path);
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await clickPageStatus(page, "Update this page");
  await expect(action(page)).toHaveCount(0);
  const first = definitionCard(page, id);
  await expect(cardAction(first, "Retire")).toBeVisible();
  // Fail the automatic refresh once so "Refresh status" is exercised too.
  await page.route(
    /\/api\/v1\/words\/[^?]+$/,
    (route) => refuse(route, 503, "resource_unavailable"),
    { times: 1 },
  );
  await choose(page, first, "Retire");
  await expect(own(first)).toContainText(
    "Could not update the status. Try again.",
  );
  const refresh = cardAction(first, "Refresh status");
  await expect(refresh).toBeVisible();
  await refresh.click();
  await expect(cardAction(first, "Restore")).toBeVisible();
  await expect(own(first)).not.toContainText("does not show the result yet");

  // Automatic refresh after Retire also drops the update pin.
  await expireBodyOnce(page, second.envelope.id);
  await openInApp(page, `/word/${secondWord}?lang=en`);
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await clickPageStatus(page, "Update this page");
  await expect(action(page)).toHaveCount(0);
  const secondCard = definitionCard(page, second.envelope.id);
  await expect(cardAction(secondCard, "Retire")).toBeVisible();
  await choose(page, secondCard, "Retire");
  await expect(cardAction(secondCard, "Restore")).toBeVisible();
  await expect(own(secondCard)).not.toContainText("does not show the result yet");
});

test("reloading an updated page loads writes made after the update", async ({
  page,
}) => {
  const spelling = freshWord();
  const { id, path } = await publishOne(
    page,
    spelling,
    "First meaning before update.",
  );
  await expireBodyOnce(page, id);
  await page.goto(`${path}?lang=en`);
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await clickPageStatus(page, "Update this page");
  await expect(action(page)).toHaveCount(0);
  await expect(page.getByText("First meaning before update.")).toBeVisible();
  await deliver(
    page,
    new Signatory().define(spelling, "Second meaning written later."),
  );
  await page.reload();
  await expect(page.getByText("Second meaning written later.")).toBeVisible();
});

test("Retry reading after a 503 on an updated page reads the moved-on dictionary", async ({
  page,
}) => {
  const spelling = freshWord();
  const { id, path } = await publishOne(page, spelling, "Original meaning.");
  await expireBodyOnce(page, id);
  await page.goto(`${path}?lang=en`);
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await page.route(
    /\/api\/v1\/words\/.*[?&]snapshot=/,
    (route) => refuse(route, 503, "resource_unavailable"),
    { times: 1 },
  );
  await clickPageStatus(page, "Update this page");
  const retry = page.getByRole("button", {
    name: "Retry reading",
    exact: true,
  });
  await expect(retry).toBeVisible();
  await deliver(
    page,
    new Signatory().define(spelling, "Meaning added while busy."),
  );
  await retry.click();
  await expect(page.getByText("Meaning added while busy.")).toBeVisible();
});

test("Back and Forward keep an updated snapshot and offer one update if it expired", async ({
  page,
}) => {
  const spelling = freshWord();
  const { id, path } = await publishOne(
    page,
    spelling,
    "Meaning before update.",
  );
  await expireBodyOnce(page, id);
  await page.goto(`${path}?lang=en`);
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await deliver(
    page,
    new Signatory().define(spelling, "Meaning in updated snapshot."),
  );
  await clickPageStatus(page, "Update this page");
  await expect(action(page)).toHaveCount(0);
  await expect(page.getByText("Meaning in updated snapshot.")).toBeVisible();
  await deliver(
    page,
    new Signatory().define(spelling, "Meaning after update."),
  );
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
  await page.goBack();
  await expect(page.getByText("Meaning in updated snapshot.")).toBeVisible();
  await expect(page.getByText("Meaning after update.")).toHaveCount(0);
  await page.goForward();
  await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
  await page.goBack();
  await expect(page.getByText("Meaning in updated snapshot.")).toBeVisible();
  await page.goto("/about");
  await expect(page.getByRole("heading", { name: "About" })).toBeVisible();
  await page.route(
    /\/api\/v1\/words\/.*[?&]snapshot=/,
    (route) => refuse(route),
    { times: 1 },
  );
  await page.goBack();
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await clickPageStatus(page, "Update this page");
  await expect(action(page)).toHaveCount(0);
  await expect(page.getByText("Meaning after update.")).toBeVisible();
});

test("updating a word whose definitions are all excluded clears old height and announces fallback", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const spelling = freshWord();
  const longText = Array.from(
    { length: 60 },
    (_, i) =>
      `Sentence ${i + 1} of a long definition that fills more than one screen.`,
  ).join(" ");
  const { author, id, path } = await publishOne(page, spelling, longText);
  await deliver(page, new Signatory().bless(id));
  await page.goto(`${path}?lang=en`);
  const card = definitionCard(page, id);
  const details = card.locator("details.judgment-details");
  await expect(details).toBeVisible();
  await details.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(200);
  await deliver(page, author.sign({ kind: "identity.compromise", safe: [] }));
  await page.route(
    /\/api\/v1\/words\/.*[?&]reviewers=1(?:&|$)/,
    (route) => refuse(route),
    { times: 1 },
  );
  await details.locator("summary").click();
  await expect(action(page)).toHaveCount(1, { timeout: 4000 });
  await clickPageStatus(page, "Update this page");
  await expect(action(page)).toHaveCount(0);
  await expect(page.locator(".definition-list")).toHaveAttribute(
    "data-headers",
    "ready",
  );
  await expect
    .poll(() => page.locator("main").evaluate((node) => node.style.flexBasis))
    .toBe("");
  await expect(page.getByText("Records that do not count")).toBeInViewport();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.activeElement !== null &&
          document.activeElement !== document.body &&
          document.querySelector("main")!.contains(document.activeElement),
      ),
    )
    .toBe(true);
  await expect(page.locator("#app > [role=status]")).toContainText(
    "The entry you were reading is unavailable here.",
  );
});
