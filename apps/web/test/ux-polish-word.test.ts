import { statusFixture, statusFixtures } from "./status-fixture.ts";
import { test, expect, type Page, type Request, type Route } from "@playwright/test";
import { openInApp } from "./retire-rig.ts";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  establishOwnHistory,
  fixture,
  openWord,
  PASSPHRASE,
  settledWord,
} from "./helpers.ts";

/** A synthetic definition record signed with a disposable seed. */
const definitionRecord = `(seed, index, word, language, patch) => {
  return core.createEvent(
    new Uint8Array(32).fill(seed),
    [],
    (index + 11).toString(16).padStart(2, "0").repeat(16),
    { kind: "definition.publish", word: core.wordId(word), language, parents: [], origin: patch.legacy ? "import" : "native" },
    {
      word, language, text: patch.text ?? [["Definition " + index]], frame: patch.frame ?? null, operands: [], glosses: patch.glosses ?? [], notes: [],
      etymology: patch.etymology ?? { text: [], formation: null, compound: null }, examples: patch.examples ?? [],
      classification: { kind: patch.kind ?? "other", selmaho: [] }, labels: [], sources: patch.sources ?? [],
      license: { expression: "CC0-1.0", url: null, attribution: "Disposable fixture" }, legacy: patch.legacy ?? null,
    },
  );
}`;

/** Serves a synthetic word with routes, based on the server's real response shape. */
async function serveWord(
  page: Page,
  records: any[],
  patch: Record<string, unknown>,
) {
  await page.route("**/api/v1/words/**", async (route) => {
    const real = await (
      await route.fetch({
        url: new URL(
          `/api/v1/words/${encodeURIComponent(fixture().words.cukta)}?spelling=cukta`,
          page.url(),
        ).href,
      })
    ).json();
    await route.fulfill({ json: { ...real, languages: Object.fromEntries(records.map(r => [r.envelope.id, r.envelope.header.action.language])), ...patch } });
  });
  await page.route("**/api/v1/events/**", (route) => {
    const record = records.find((r) =>
      decodeURIComponent(route.request().url()).includes(r.envelope.id),
    );
    return record ? route.fulfill({ json: record.envelope }) : route.continue();
  });
  await page.route("**/api/v1/bodies/**", (route) => {
    const record = records.find((r) =>
      decodeURIComponent(route.request().url()).includes(
        r.envelope.header.content.hash,
      ),
    );
    return record ? route.fulfill({ json: record.body }) : route.continue();
  });
}

const zero = { numerator: "0", denominator: "1" };
const zeroScore = (target: string) => ({
  target,
  support: [zero, zero],
  opposition: [zero, zero],
  net: [zero, zero],
  direct_reviewers: 0,
  status: "active",
});

test("personal view shows definitions while the calculation runs, then scores them", async ({
  page,
}) => {
  const f = fixture();
  await page.goto("/word/cukta");
  await settledWord(page);
  await expect(page.locator("article.definition").first()).toBeVisible();
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  // Hold the ranking base answer open. The definitions must still appear.
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.fulfill({ response }).catch(() => {});
  });
  await page.goto("/word/cukta");
  await expect(page.locator("article.definition").first()).toBeVisible({
    timeout: 4000,
  });
  await expect(
    page.getByText(/^Personal scores are not ready yet\./),
  ).toBeVisible();
  await expect(
    page
      .locator("article.definition")
      .first()
      .getByRole("img", { name: /in your personal view$/ }),
  ).toBeVisible({ timeout: 30000 });
  void f;
});

test("endorse without a key returns to the word after the key is created", async ({
  page,
}) => {
  await page.goto("/word/cukta");
  await settledWord(page);
  const first = page.locator("article.definition").first();
  await first.getByRole("button", { name: "Endorse" }).click();
  await expect(page).toHaveURL(/\/identity$/);
  await expect(page.getByText(/will continue after you create/)).toBeVisible();
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page).toHaveURL(/\/word\/cukta/, { timeout: 15000 });
  await expect(page.getByRole("status")).toContainText(
    "Your endorsement is published.",
  );
  await settledWord(page);
  await expect(
    page
      .locator("article.definition")
      .first()
      .getByRole("button", { name: "Endorse" }),
  ).toHaveAttribute("aria-pressed", "true", { timeout: 15000 });
});

test("phone language tabs stay on one row and a lujvo without compound evidence says so", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const languages = [
    "en",
    "fr",
    "de",
    "es",
    "it",
    "pt",
    "ru",
    "ja",
    "zh",
    "eo",
    "la",
    "jbo",
  ];
  await page.goto("/");
  const built = await page.evaluate(
    async ({ corePath: path, make: source, languages: langs }) => {
      const core = await import(path);
      await core.initializeCore();
      const build = new Function("core", "return " + source)(core);
      const word = { language: "jbo", spelling: "jbobautest" };
      return langs.map((language: string, index: number) =>
        build(91, index, word, language, { kind: "lujvo" }),
      );
    },
    { corePath, make: definitionRecord, languages },
  );
  const ids = built.map((r: any) => r.envelope.id);
  await serveWord(page, built, {
    word: { language: "jbo", spelling: "jbobautest" },
    definitions: ids,
    rafsi: [],
    assignments: [],
    layers: [ids],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: statusFixtures(ids),
    unavailable_scores: [],
    scores: ids.map(zeroScore),
  });
  // Every definition body has to be valid before the page can say that
  // the lujvo has no structured composition. All reads every body.
  await page.goto("/word/jbobautest?lang=all");
  await expect(
    page.getByText("No structured composition is recorded for this lujvo.", {
      exact: true,
    }),
  ).toBeVisible();
  const tops = await page
    .locator(".tabs .tab")
    .evaluateAll((nodes) =>
      nodes.map((n) => Math.round((n as HTMLElement).offsetTop)),
    );
  expect(tops.length).toBeGreaterThan(8);
  expect(new Set(tops).size).toBe(1);
  const firstTop = await page
    .locator("article.definition")
    .first()
    .evaluate((n) => n.getBoundingClientRect().top + window.scrollY);
  expect(firstTop).toBeLessThan(500);
});

test("the Place table header stays on one line", async ({ page }) => {
  await page.goto("/word/cukta");
  // A later text can become the first article while this disclosure opens.
  // The header belongs to the card that was opened.
  await settledWord(page);
  const key = await page
    .locator("article.definition")
    .first()
    .getAttribute("data-key");
  const article = page.locator(`article.definition[data-key="${key}"]`);
  await article.getByText("Places in detail", { exact: true }).click();
  const header = article.locator(".places-table th").first();
  await expect(header).toHaveText("Place");
  const height = await header.evaluate((n) => n.getBoundingClientRect().height);
  expect(height).toBeLessThan(40);
});

test("source locators show exactly as signed in the Source disclosure", async ({
  page,
}) => {
  await page.goto("/");
  const built = await page.evaluate(
    async ({ corePath: path, make: source }) => {
      const core = await import(path);
      await core.initializeCore();
      const build = new Function("core", "return " + source)(core);
      const word = { language: "jbo", spelling: "brodatest" };
      return [
        build(92, 0, word, "en", {
          sources: [
            {
              label: "Public domain notice",
              url: null,
              event: null,
              locator: "footer.publicDomainNotice",
            },
          ],
          legacy: {
            source: "https://example.invalid",
            snapshot: "sha256:" + "d".repeat(64),
            extraction: "fixture-v1",
            record: { kind: "definition", id: 583 },
            locator: "definitions/definitionid=583/cached_username",
            original: {
              author: "Fixture author",
              value: { $source_number: "123456789012345678901.25" },
            },
            attribution: {
              author: "Fixture author",
              editor: "Fixture editor",
              dates: { created: "2026-10-11" },
              author_account: {
                origin: "https://example.invalid",
                account: 7,
                username: "Fixture author",
                evidence: {
                  kind: "source-id",
                  source: {
                    label: "Fixture",
                    url: null,
                    event: null,
                    locator: null,
                  },
                },
              },
            },
            conversion: {
              method: "literal",
              tool: "fixture",
              version: "1",
              model: null,
              review: "unreviewed",
              mappings: [],
              warnings: [],
            },
            limitations: [],
          },
        }),
      ];
    },
    { corePath, make: definitionRecord },
  );
  const id = built[0].envelope.id;
  await serveWord(page, built, {
    word: { language: "jbo", spelling: "brodatest" },
    definitions: [id],
    rafsi: [],
    assignments: [],
    layers: [[id]],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: [statusFixture(id)],
    unavailable_scores: [],
    scores: [zeroScore(id)],
  });
  await page.goto(`/definition/${encodeURIComponent(id)}`);
  const source = page.locator("details.disclosure", {
    has: page.locator("summary", { hasText: /^Source$/ }),
  });
  await source.locator("summary").click();
  // Signed text stays literal: no case, separator or key rewriting.
  await expect(
    source.getByText("Position definitions/definitionid=583/cached_username.", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    source.getByText(/ · footer\.publicDomainNotice$/),
  ).toBeVisible();
  await expect(source).not.toContainText("footer · public");
  await expect(source).not.toContainText("cached username");
});

test("a tied layer gives a reason that holds for every kind of layer", async ({
  page,
}) => {
  await page.goto("/");
  const built = await page.evaluate(
    async ({ corePath: path, make: source }) => {
      const core = await import(path);
      await core.initializeCore();
      const build = new Function("core", "return " + source)(core);
      const word = { language: "jbo", spelling: "brodatest" };
      return [0, 1].map((index) => build(93, index, word, "en", {}));
    },
    { corePath, make: definitionRecord },
  );
  const ids = built.map((r: any) => r.envelope.id);
  await serveWord(page, built, {
    word: { language: "jbo", spelling: "brodatest" },
    definitions: ids,
    rafsi: [],
    assignments: [],
    layers: [ids],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: statusFixtures(ids),
    unavailable_scores: [],
    scores: ids.map(zeroScore),
  });
  await page.goto("/word/brodatest");
  await expect(
    page.getByText(
      "2 alternatives with unresolved order. The pairwise comparisons do not put the definitions in this group in one order. Every score in this group is zero. The order within this group does not indicate a preference.",
    ),
  ).toBeVisible();
  // The layer may come from a comparison cycle, which this client cannot
  // see, so no claim that nothing is ahead.
  await expect(page.getByText(/clearly ahead|certified ahead/)).toHaveCount(0);
});

test("compare links name the comparison in the page title", async ({
  page,
}) => {
  const f = fixture();
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.definitions.cukta1)}`,
  );
  await expect(page).toHaveTitle("Compare: cukta · jbovlacku");
  await expect(
    page.getByText(/The comparison with the parent revision is below/),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Compare with the parent revision" }),
  ).toBeVisible();
});

test("the deprecated layer says that its definitions are not ranked against each other", async ({
  page,
}) => {
  await page.goto("/");
  const built = await page.evaluate(
    async ({ corePath: path, make: source }) => {
      const core = await import(path);
      await core.initializeCore();
      const build = new Function("core", "return " + source)(core);
      const word = { language: "jbo", spelling: "brodatest" };
      return [0, 1, 2].map((index) => build(94, index, word, "en", {}));
    },
    { corePath, make: definitionRecord },
  );
  const ids = built.map((r: any) => r.envelope.id);
  const one = { numerator: "1", denominator: "1" };
  await serveWord(page, built, {
    word: { language: "jbo", spelling: "brodatest" },
    definitions: ids,
    rafsi: [],
    assignments: [],
    // The ranking puts deprecated definitions last without comparing them.
    // One of them has a clearly higher score than the other.
    layers: [[ids[0]], [ids[1], ids[2]]],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: statusFixtures(ids, (index) =>
      index === 0 ? "active" : "deprecated",
    ),
    unavailable_scores: [],
    scores: [
      zeroScore(ids[0]),
      {
        ...zeroScore(ids[1]),
        support: [one, one],
        net: [one, one],
        direct_reviewers: 1,
      },
      zeroScore(ids[2]),
    ],
  });
  await page.goto("/word/brodatest");
  await expect(page.locator("article.definition")).toHaveCount(3);
  await expect(
    page.getByText(
      "2 alternatives with unresolved order. Retired definitions are not ranked against each other. The order within this group does not indicate a preference.",
    ),
  ).toBeVisible();
});

test("a compare link names the comparison only when it shows one with the parent", async ({
  page,
}) => {
  const f = fixture();
  const lead = page.locator("main > p.meta").first();
  // A revision that is not the parent of this one.
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.definitions.cukta2)}`,
  );
  // The target is not the parent, so the heading does not call it one.
  await expect(
    page.getByRole("heading", { name: "Compare with another revision" }),
  ).toBeVisible();
  await expect(lead).toHaveText(
    "One immutable revision. Its exact event ID identifies this publication.",
  );
  // A comparison that does not load.
  const missing = `jve1:${"0".repeat(64)}`;
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(missing)}`,
  );
  await expect(page.getByText(/^Comparison unavailable:/)).toBeVisible();
  await expect(lead).toHaveText(
    "One immutable revision. Its exact event ID identifies this publication.",
  );
});

test("a rafsi claim ends on the word page that the claim opens", async ({
  page,
}) => {
  // The claim stays in this browser. A claim on the shared test server
  // would change the rafsi that later suites expect for cukta. The claim
  // page opens the word page whatever the delivery outcome.
  await page.route("**/api/v1/**", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  await createIdentity(page);
  await openInApp(page, "/claim/cukta");
  await page.getByLabel("Rafsi spelling").fill("cuk");
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  await page
    .getByRole("button", { name: "Sign and publish the claim" })
    .click();
  await acceptFirstSignature(page);
  await expect(page.getByRole("status")).toContainText(
    "The claim is signed and saved here.",
    { timeout: 15000 },
  );
  await expect(page).toHaveURL(/\/word\/cukta\?fresh=1$/);
  await expect(page.locator("main h1").first()).toHaveText("cukta");
  // Nothing sends the reader back to the empty claim form afterwards.
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(/\/word\/cukta\?fresh=1$/);
  await expect(page.getByLabel("Rafsi spelling")).toHaveCount(0);
});

test("a page path with a doubled slash never becomes another origin after the key is created", async ({
  page,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const leaving: string[] = [];
  page.on("request", (request) => {
    if (
      request.isNavigationRequest() &&
      new URL(request.url()).origin !== origin
    )
      leaving.push(request.url());
  });
  // "//word/cukta" renders the word page, but as a URL it names the host "word".
  await page.goto(`${origin}//word/cukta`);
  await page
    .locator("article.definition")
    .first()
    .getByRole("button", { name: "Endorse" })
    .click();
  await expect(page).toHaveURL(/\/identity$/);
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toContainText(
    "Your endorsement is published.",
    { timeout: 15000 },
  );
  await page.waitForTimeout(1500);
  // The unsafe return path is dropped: the reader stays on this site.
  expect(leaving).toEqual([]);
  expect(page.url()).toBe(`${origin}/identity`);
});

/** Turns on the personal view through the Trust page. */
async function personalMode(page: Page) {
  await page.goto("/word/cukta");
  await settledWord(page);
  await expect(page.locator("article.definition").first()).toBeVisible();
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
}

test("scores that arrive later keep focus, scroll position and the status line", async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  if (browserName === "chromium")
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
  await personalMode(page);
  let releaseBase = () => {};
  const baseHeld = new Promise<void>((resolve) => {
    releaseBase = resolve;
  });
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    await baseHeld;
    await route.continue();
  });
  await page.goto("/word/cukta");
  const articles = page.locator("article.definition");
  await expect(articles.first()).toBeVisible({ timeout: 4000 });
  await expect(
    page.getByText(/^Personal scores are not ready yet\./),
  ).toBeVisible();
  // The page must never go blank while the scores arrive.
  await page.evaluate(() => {
    const w = window as unknown as { blanks: number };
    w.blanks = 0;
    const main = document.querySelector("main")!;
    new MutationObserver(() => {
      if (main.childElementCount === 0) w.blanks++;
    }).observe(main, { childList: true });
  });
  // A real announcement from the reader's own action.
  await page.getByRole("button", { name: "Copy cukta" }).click();
  const status = page.getByRole("status");
  await expect(status).toHaveText(
    /^(?:Copied cukta\.|The browser did not allow copying\.)$/,
  );
  const announced = await status.textContent();
  const last = articles.last();
  await last.scrollIntoViewIfNeeded();
  const endorse = last.getByRole("button", { name: "Endorse" });
  await endorse.focus();
  const before = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement;
    return {
      scrollY: window.scrollY,
      top: active.getBoundingClientRect().top,
      // The definition block that holds focus, named by its heading.
      key: active.closest("article")?.getAttribute("aria-labelledby") ?? null,
      label: active.getAttribute("aria-label"),
    };
  });
  expect(before.scrollY).toBeGreaterThan(300);
  expect(before.key).not.toBeNull();
  releaseBase();
  await expect(
    articles.first().getByRole("img", { name: /in your personal view$/ }),
  ).toBeVisible({ timeout: 40000 });
  await expect(
    page.getByText(/^Personal scores are (?:not ready yet|unavailable)/),
  ).toHaveCount(0);
  const after = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement;
    return {
      url: location.pathname + location.search,
      scrollY: window.scrollY,
      top: active.getBoundingClientRect().top,
      // The definition block that holds focus, named by its heading.
      key: active.closest("article")?.getAttribute("aria-labelledby") ?? null,
      label: active.getAttribute("aria-label"),
      blanks: (window as unknown as { blanks: number }).blanks,
    };
  });
  console.log(
    `scored update: before ${JSON.stringify(before)} after ${JSON.stringify(after)}`,
  );
  expect(after.url).toBe("/word/cukta");
  expect(after.blanks).toBe(0);
  expect(after.key).toBe(before.key);
  expect(after.label).toBe("Endorse");
  // The reader's control stays where it was on screen.
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
  expect(after.scrollY).toBeGreaterThan(300);
  await expect(status).toHaveText(announced!);
});

test("after a failed ranking, a later word page shows the not-ready state and then its scores", async ({
  page,
}) => {
  await page.goto("/word/cukta");
  await settledWord(page);
  await expect(page.locator("article.definition").first()).toBeVisible();
  await page.route("**/api/v1/ranking-base?*", (route) => route.abort());
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  await page.goBack();
  const unavailableNote = page.getByText(/^Personal scores are unavailable:/);
  await expect(unavailableNote).toContainText(
    "The ranking base did not load. No connection to the server.",
    { timeout: 30000 },
  );
  // The connection comes back slowly. A later word page starts a new ranking.
  await page.unroute("**/api/v1/ranking-base?*");
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.fulfill({ response }).catch(() => {});
  });
  await page.locator(".tabs .tab").last().click();
  await expect(page).toHaveURL(/lang=all/);
  const notReadyNote = page.getByText(/^Personal scores are not ready yet\./);
  // While the new ranking runs, the old failure is not the page state.
  await expect(notReadyNote).toBeVisible();
  await expect(unavailableNote).toHaveCount(0);
  // The scores replace the note when the ranking settles.
  await expect(
    page
      .locator("article.definition")
      .first()
      .getByRole("img", { name: /in your personal view$/ }),
  ).toBeVisible({ timeout: 40000 });
  await expect(notReadyNote).toHaveCount(0);
});

/** Serves the synthetic 12-language lujvo used by the tab tests. */
async function manyLanguages(page: Page) {
  const languages = [
    "en",
    "fr",
    "de",
    "es",
    "it",
    "pt",
    "ru",
    "ja",
    "zh",
    "eo",
    "la",
    "jbo",
  ];
  await page.goto("/");
  const built = await page.evaluate(
    async ({ corePath: path, make: source, languages: langs }) => {
      const core = await import(path);
      await core.initializeCore();
      const build = new Function("core", "return " + source)(core);
      const word = { language: "jbo", spelling: "jbobautest" };
      return langs.map((language: string, index: number) =>
        build(91, index, word, language, { kind: "lujvo" }),
      );
    },
    { corePath, make: definitionRecord, languages },
  );
  const ids = built.map((r: any) => r.envelope.id);
  await serveWord(page, built, {
    word: { language: "jbo", spelling: "jbobautest" },
    definitions: ids,
    rafsi: [],
    assignments: [],
    layers: [ids],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: statusFixtures(ids),
    unavailable_scores: [],
    scores: ids.map(zeroScore),
  });
}

test("desktop language tabs all stay visible", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await manyLanguages(page);
  await page.goto("/word/jbobautest?lang=en");
  await expect(page.locator(".tabs .tab")).toHaveCount(13);
  const geometry = await page.locator(".tabs").evaluate((strip) => {
    const box = strip.getBoundingClientRect();
    return {
      overflowX: getComputedStyle(strip).overflowX,
      scrollWidth: strip.scrollWidth,
      clientWidth: strip.clientWidth,
      hidden: [...strip.children].filter((tab) => {
        const r = tab.getBoundingClientRect();
        return r.left < box.left || r.right > box.right;
      }).length,
    };
  });
  expect(geometry.overflowX).toBe("visible");
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth);
  expect(geometry.hidden).toBe(0);
});

test("phone language tabs show the selected tab, with unclipped focus ring and underline", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await manyLanguages(page);
  const strip = page.locator(".tabs");
  const current = strip.locator('.tab[aria-current="true"]');
  const inStrip = () => current.evaluate((tab) => {
    const visible = tab.parentElement!.getBoundingClientRect();
    const box = tab.getBoundingClientRect();
    return box.left >= visible.left - 0.5 && box.right <= visible.right + 0.5;
  });
  const starting = (route: Route) =>
    route.fulfill({
      status: 503,
      headers: { "retry-after": "1" },
      json: { code: "starting", message: "The server is starting." },
    });
  let ready = false;
  await page.route("**/api/v1/manifest", (route) =>
    ready ? route.fallback() : starting(route));
  const check = expect.configure({ soft: true });
  for (const [language, label] of [["zh", "Chinese"], ["all", "All"]]) {
    ready = false;
    await page.route("**/api/v1/identities/*", starting, { times: 1 });
    await page.goto(`/word/jbobautest?lang=${language}`);
    await expect(page.getByRole("region", { name: "Page status" }))
      .toContainText("The server is starting.");
    await expect(strip.locator(".tab")).toHaveCount(13);
    await expect(current).toHaveText(new RegExp(`^${label}`));
    await expect.poll(inStrip).toBe(true);
    ready = true;
    await expect(page.locator("#app > [role=status]"))
      .toHaveText("The server is ready. This page reads again.");
    await expect(strip.locator(".tab")).toHaveCount(13);
    await expect(current).toHaveText(new RegExp(`^${label}`));
    await check.poll(inStrip, { message: `${label} is visible after recovery` }).toBe(true);
    await page.keyboard.press("Home");
    await check.poll(inStrip, { message: `${label} is visible after the first input` }).toBe(true);
  }
  const geometry = await strip.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const tab = node
      .querySelector('[aria-current="true"]')!
      .getBoundingClientRect();
    const tops = [...node.children].map((t) =>
      Math.round(t.getBoundingClientRect().top),
    );
    return {
      windowScrollY: window.scrollY,
      rows: new Set(tops).size,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
      // The active underline is the tab's bottom border.
      underlineInside:
        tab.bottom <= box.top + node.clientTop + node.clientHeight + 0.5,
    };
  });
  expect(geometry.windowScrollY).toBe(0);
  expect(geometry.rows).toBe(1);
  expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight);
  expect(geometry.underlineInside).toBe(true);
  // Keyboard focus on a tab: the whole ring stays inside the strip.
  await strip.locator(".tab").nth(11).focus();
  await page.keyboard.press("Tab");
  await expect(current).toBeFocused();
  const ring = await strip.evaluate((node) => {
    const active = document.activeElement as HTMLElement;
    const style = getComputedStyle(active);
    const spread =
      parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    const r = active.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const inner = {
      top: box.top + node.clientTop,
      left: box.left + node.clientLeft,
      bottom: box.top + node.clientTop + node.clientHeight,
      right: box.left + node.clientLeft + node.clientWidth,
    };
    return {
      focusVisible: active.matches(":focus-visible"),
      spread,
      inside:
        r.top - spread >= inner.top - 0.5 &&
        r.bottom + spread <= inner.bottom + 0.5 &&
        r.left - spread >= inner.left - 0.5 &&
        r.right + spread <= inner.right + 0.5,
    };
  });
  expect(ring.focusVisible).toBe(true);
  expect(ring.inside).toBe(true);
});

// Round 3: the in-place update of personal scores, and the key-creation return.

/** Turns on the personal view and holds the ranking base until released. */
async function heldPersonal(page: Page) {
  await page.goto("/trust");
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response }).catch(() => {});
  });
  return release;
}
const block = (page: Page, key: string) =>
  page.locator(`article.definition[data-key="${key}"]`);
const scored = (page: Page, key?: string) =>
  expect(
    (key
      ? block(page, key)
      : page.locator("article.definition").first()
    ).getByRole("img", { name: /in your personal view$/ }),
  ).toBeVisible({ timeout: 40000 });
const order = (page: Page) =>
  page
    .locator("article.definition")
    .evaluateAll((n) => n.map((a) => (a as HTMLElement).dataset.key));
/** A curator profile name that arrives after the identity link is drawn. */
async function namedCurator(page: Page) {
  const f = fixture();
  await page.route(
    `**/api/v1/identities/${encodeURIComponent(f.identities.curator)}*`,
    async (route) => {
      const real = await (await route.fetch()).json();
      await route.fulfill({
        json: {
          ...real,
          profile: {
            state: "known",
            claims: [
              {
                id: "jve1:" + "a".repeat(64),
                body: { name: "Curator Alice", bio: [], links: [] },
              },
            ],
          },
        },
      });
    },
  );
}

test("a reader at the top of a word page stays there when personal scores reorder it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  await expect(page.locator("article.definition").first()).toBeVisible();
  const before = await order(page);
  release();
  await scored(page);
  await page.waitForTimeout(300);
  // The fixture's ranked order differs from the provisional event order.
  expect((await order(page))[0]).not.toBe(before[0]);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator("main h1")).toBeInViewport();
});

test("a heading that the app focused stays focused and on screen when scores arrive", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const release = await heldPersonal(page);
  await openWord(page, "cukta");
  await expect(page.locator("article.definition").first()).toBeVisible();
  await expect(page.locator("main h1")).toBeFocused();
  release();
  await scored(page);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator("main h1")).toBeFocused();
  await expect(page.locator("main h1")).toBeInViewport();
});

test("focus on a link inside an open disclosure survives the scores", async ({
  page,
}) => {
  const f = fixture();
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  const cukta1 = block(page, f.definitions.cukta1);
  await expect(cukta1).toBeVisible();
  await cukta1.getByText("Notes", { exact: true }).click();
  const note = () =>
    block(page, f.definitions.cukta1).locator("details#notes a", {
      hasText: "ckusro",
    });
  await expect(note()).toBeVisible();
  await note().focus();
  release();
  await scored(page, f.definitions.cukta1);
  await page.waitForTimeout(300);
  await expect(note()).toBeFocused();
});

test("focus on an identity link that shows a profile name survives the scores", async ({
  page,
}) => {
  const f = fixture();
  await namedCurator(page);
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  const author = () =>
    block(page, f.definitions.cukta1)
      .locator(".byline a.identity-link")
      .first();
  await expect(author()).toHaveText("Curator Alice");
  await author().focus();
  release();
  await scored(page, f.definitions.cukta1);
  await page.waitForTimeout(300);
  await expect(author()).toBeFocused();
});

test("a nested open disclosure stays open when the scores arrive", async ({
  page,
}) => {
  const release = await heldPersonal(page);
  await page.goto("/word/ckusro");
  // The imported definition. Other tests can add native revisions.
  const source = () =>
    block(page, fixture().definitions.imported).locator("details.disclosure", {
      has: page.locator("summary", { hasText: /^Source$/ }),
    });
  const evidence = () =>
    source().locator("details.disclosure", {
      has: page.locator("summary", { hasText: /Original source author/ }),
    });
  await source().locator("summary").click();
  await evidence().locator("summary").click();
  await expect(evidence().locator("pre.json")).toBeVisible();
  release();
  await scored(page);
  await page.waitForTimeout(300);
  await expect(source()).toHaveAttribute("open", "");
  await expect(evidence()).toHaveAttribute("open", "");
  await expect(evidence().locator("pre.json")).toBeVisible();
});

test("open disclosures above a focused control do not push it down after the scores", async ({
  page,
}) => {
  const f = fixture();
  await page.setViewportSize({ width: 390, height: 600 });
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  const c1 = block(page, f.definitions.cukta1);
  const c2 = block(page, f.definitions.cukta2);
  await expect(c1).toBeVisible();
  await c1.getByText("Places in detail", { exact: true }).click();
  await expect(c1.locator(".places-table")).toBeVisible();
  await c1.getByText("Signed record", { exact: true }).click();
  await expect(c1.locator("pre.json")).toBeVisible();
  await c2.scrollIntoViewIfNeeded();
  await c2.getByRole("button", { name: "Endorse" }).focus();
  const top = () =>
    page.evaluate(
      () => (document.activeElement as HTMLElement).getBoundingClientRect().top,
    );
  const before = await top();
  release();
  await scored(page, f.definitions.cukta1);
  await page.waitForTimeout(500);
  await expect(
    block(page, f.definitions.cukta2).getByRole("button", { name: "Endorse" }),
  ).toBeFocused();
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2);
  await expect(
    block(page, f.definitions.cukta1).locator("pre.json"),
  ).toBeVisible();
});

test("a Source link in the URL does not pull the reader back when the scores arrive", async ({
  page,
}) => {
  const f = fixture();
  await page.setViewportSize({ width: 390, height: 600 });
  const release = await heldPersonal(page);
  await page.goto(`/word/cukta#source-${f.definitions.cukta1}`);
  await expect(page.locator("article.definition").first()).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(0);
  // The reader goes back to the top while the calculation runs.
  await page.evaluate(() => window.scrollTo(0, 0));
  release();
  await scored(page);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("Continue in the first-signature notice still publishes when the scores arrive behind it", async ({
  page,
}) => {
  const f = fixture();
  await createIdentity(page);
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response }).catch(() => {});
  });
  await openWord(page, "cukta");
  await expect(block(page, f.definitions.cukta1)).toBeVisible();
  await block(page, f.definitions.cukta1)
    .getByRole("button", { name: "Endorse" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(dialog).toBeVisible();
  release();
  // Let the ranking finish while the notice is open.
  await scored(page, f.definitions.cukta1);
  await dialog.getByRole("button", { name: "Sign endorsement" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Your endorsement is published.",
    { timeout: 15000 },
  );
  await scored(page, f.definitions.cukta1);
  await expect(
    block(page, f.definitions.cukta1).getByRole("button", { name: "Endorse" }),
  ).toHaveAttribute("aria-pressed", "true", { timeout: 15000 });
});

test("a return path never becomes another host after dot segments collapse", async ({
  page,
}) => {
  await page.goto("/");
  const results = await page.evaluate(async () => {
    const { returnPath } = await import(String("/src/app/router.ts"));
    return [
      "/foo/..//evil.example/path?x=1#y",
      "/a/b/../..//evil.example",
      "/./\\evil.example",
      "/word/cukta?lang=all#x",
    ].map((value) => returnPath(value));
  });
  expect(results).toEqual([null, null, null, "/word/cukta?lang=all#x"]);
});

test("declining the first-signature notice does not carry the key page's status to the word", async ({
  page,
}) => {
  await page.goto("/word/cukta");
  await page
    .locator("article.definition")
    .first()
    .getByRole("button", { name: "Endorse" })
    .click();
  await expect(page).toHaveURL(/\/identity$/);
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Not now" }).click();
  await expect(page).toHaveURL(/\/word\/cukta$/);
  await expect(page.locator("main h1")).toHaveText("cukta");
  await page.waitForTimeout(500);
  // The shell's status line, found by its element so that an empty line
  // still matches.
  const line = page.locator("#app > .status[role=status]");
  await expect(line).toHaveCount(1);
  // Read once: a retrying "not" assertion would also pass if some later
  // render cleared the line.
  expect(await line.textContent()).not.toContain("Test it below");
});

// Round 4: the reader's own action right after the swap wins.
for (const withOpenDisclosure of [false, true])
  test(`a summary that the reader opens right after the scores stays in view${withOpenDisclosure ? ", with a disclosure already open" : ""}`, async ({
    page,
  }) => {
    const f = fixture();
    await page.setViewportSize({ width: 1280, height: 900 });
    const release = await heldPersonal(page);
    await page.goto("/word/cukta");
    const c1 = () => block(page, f.definitions.cukta1);
    const c2 = () => block(page, f.definitions.cukta2);
    await expect(c2()).toBeVisible();
    if (withOpenDisclosure) {
      // An open disclosure keeps the swap's watch for late content running.
      await c2().getByText("Signed record", { exact: true }).click();
      await expect(c2().locator("pre.json")).toBeVisible();
    }
    await c2().getByRole("button", { name: "Endorse" }).focus();
    release();
    await scored(page, f.definitions.cukta1);
    // Within the two seconds after the swap, the reader opens a disclosure
    // above the control that held focus.
    const summary = c1().locator("summary", { hasText: /^Signed record$/ });
    await summary.scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => window.scrollY);
    await summary.click();
    await expect(c1().locator("pre.json")).toBeVisible();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.scrollY)).toBe(before);
    await expect(summary).toBeInViewport();
    await expect(summary).toBeFocused();
  });

test("a lujvo with a definition that did not load makes no claim about its composition", async ({
  page,
}) => {
  await page.goto("/");
  const built = await page.evaluate(
    async ({ corePath: path, make: source }) => {
      const core = await import(path);
      await core.initializeCore();
      const build = new Function("core", "return " + source)(core);
      const word = { language: "jbo", spelling: "jbobautest" };
      return [0, 1].map((index) =>
        build(95, index, word, "en", { kind: "lujvo" }),
      );
    },
    { corePath, make: definitionRecord },
  );
  const ids = built.map((r: any) => r.envelope.id);
  // The second definition is listed but does not load. It could carry the
  // compound evidence that the first one lacks.
  const missing = `jve1:${"e".repeat(64)}`;
  await serveWord(page, built, {
    word: { language: "jbo", spelling: "jbobautest" },
    definitions: [...ids, missing],
    languages: Object.fromEntries([...ids, missing].map(id => [id, "en"])),
    rafsi: [],
    assignments: [],
    layers: [[...ids, missing]],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: statusFixtures([...ids, missing]),
    unavailable_scores: [],
    scores: [...ids, missing].map(zeroScore),
  });
  await page.route(
    `**/api/v1/events/${encodeURIComponent(missing)}*`,
    (route) => route.fulfill({ status: 404, body: "missing" }),
  );
  await page.goto("/word/jbobautest");
  await expect(
    page.getByText("Could not load this definition.", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("article.definition")).toHaveCount(2);
  // The line says nothing at all, in either wording.
  await expect(page.locator(".composition-line")).toBeHidden();
});

// Round 5: scores update the existing nodes in place.

test("a judgment in flight keeps both buttons disabled when scores arrive, so only one is signed", async ({
  page,
}) => {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  // The personal calculation waits; the first delivery stays open.
  let allowScore!: () => void;
  const scoreHeld = new Promise<void>((resolve) => (allowScore = resolve));
  let allowPost!: () => void;
  const postHeld = new Promise<void>((resolve) => (allowPost = resolve));
  const signed: { target: string; value: string }[] = [];
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    const response = await route.fetch();
    await scoreHeld;
    await route.fulfill({ response }).catch(() => {});
  });
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  // Every judgment that reaches delivery is counted, and none is delivered.
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const action = route.request().postDataJSON().envelope.header.action;
    if (action.kind === "judgment.set")
      signed.push({ target: action.target, value: action.value });
    await postHeld;
    await route.abort();
  });
  try {
    await openWord(page, "cukta");
    const entry = block(page, target);
    const endorse = entry.getByRole("button", { name: "Endorse" });
    await endorse.click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect.poll(() => signed.length).toBe(1);
    await expect(endorse).toBeDisabled();
    allowScore();
    await scored(page, target);
    // A second press while the first delivery is open signs nothing.
    await endorse.click({ force: true });
    await page.waitForTimeout(1000);
    expect(signed).toEqual([{ target, value: "bless" }]);
    // The buttons stay disabled while the delivery is open.
    await expect(endorse).toBeDisabled();
    await expect(entry.getByRole("button", { name: "Oppose" })).toBeDisabled();
  } finally {
    allowPost();
    allowScore();
  }
});

/** A phone-sized page whose personal calculation waits until released. */
async function heldSmall(page: Page, word = "cukta") {
  await page.setViewportSize({ width: 390, height: 360 });
  const release = await heldPersonal(page);
  await page.goto(`/word/${word}`);
  await expect(page.locator("article.definition").first()).toBeVisible();
  return release;
}

test("a reader who focused a control and wheeled back to the top keeps that control still", async ({
  page,
}) => {
  const release = await heldSmall(page);
  const key = await page
    .locator("article.definition")
    .first()
    .getAttribute("data-key");
  const first = block(page, key!);
  await first.getByRole("button", { name: "Endorse" }).focus();
  // The not-ready note is inserted above the cards after one second.
  // A focused card stays still, so that insert moves the scroll.
  // Return to the top after the note is on the page.
  await expect(
    page.getByText(/^Personal scores are not ready yet\./),
  ).toBeVisible();
  await page.mouse.move(12, 105);
  for (let i = 0; i < 10 && (await page.evaluate(() => scrollY)) > 0; i++) {
    await page.mouse.wheel(0, -650);
    await page.waitForTimeout(200);
  }
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  const endorse = block(page, key!).getByRole("button", { name: "Endorse" });
  // The wheel can drop focus. Put it back without moving the page.
  await endorse.evaluate((node) => {
    if (node instanceof HTMLElement) node.focus({ preventScroll: true });
  });
  await expect(endorse).toBeFocused();
  expect(await page.evaluate(() => scrollY)).toBe(0);
  const before = await endorse.evaluate((node) =>
    Math.round(node.getBoundingClientRect().top),
  );
  release();
  await scored(page, key!);
  await page.waitForTimeout(300);
  // The focused card stays. A score offer above the list can move the scroll.
  const after = await endorse.evaluate((node) =>
    Math.round(node.getBoundingClientRect().top),
  );
  expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
  await expect(endorse).toBeFocused();
});

test("a press that started before the scores still opens the summary on release", async ({
  page,
}) => {
  const f = fixture();
  const release = await heldSmall(page);
  const summary = block(page, f.definitions.cukta1).locator("summary", {
    hasText: /^Signed record$/,
  });
  await summary.scrollIntoViewIfNeeded();
  await summary.hover();
  await page.mouse.down();
  const baseLoaded = page.waitForResponse(
    (r) => r.url().includes("/api/v1/ranking-base") && r.ok(),
  );
  release();
  // The ranking finishes while the button is still down.
  await baseLoaded;
  await page.waitForTimeout(800);
  await page.mouse.up();
  await expect(summary.locator("xpath=..")).toHaveAttribute("open", "");
  await expect(
    block(page, f.definitions.cukta1).locator("pre.json"),
  ).toBeVisible();
  // The scores arrive once the press is over.
  await scored(page, f.definitions.cukta1);
});

test("an open record keeps its own scroll position when the scores arrive", async ({
  page,
}) => {
  const f = fixture();
  const release = await heldSmall(page);
  const definition = block(page, f.definitions.cukta1);
  await definition.getByText("Signed record", { exact: true }).click();
  const record = definition.locator("pre.json");
  await record.scrollIntoViewIfNeeded();
  await record.hover();
  await page.mouse.wheel(0, 270);
  await expect
    .poll(() => record.evaluate((n) => n.scrollTop))
    .toBeGreaterThan(100);
  const before = await record.evaluate((n) => n.scrollTop);
  release();
  await scored(page, f.definitions.cukta1);
  await page.waitForTimeout(300);
  expect(
    Math.abs((await record.evaluate((n) => n.scrollTop)) - before),
  ).toBeLessThanOrEqual(1);
});

test("a text selection in a definition survives the scores", async ({
  page,
}) => {
  const release = await heldSmall(page);
  const key = await page
    .locator("article.definition")
    .first()
    .getAttribute("data-key");
  const prose = block(page, key!).locator(".prose");
  await prose.click({ clickCount: 3 });
  const selection = () => page.evaluate(() => getSelection()?.toString() ?? "");
  const before = await selection();
  expect(before.trim()).not.toBe("");
  release();
  await scored(page, key!);
  await page.waitForTimeout(300);
  expect(await selection()).toBe(before);
});

test("a nested disclosure inside a closed one is still open when the reader reopens it", async ({
  page,
}) => {
  const release = await heldSmall(page, "ckusro");
  // The imported definition. Other tests can add native revisions.
  const source = block(page, fixture().definitions.imported)
    .locator("details.disclosure")
    .filter({ has: page.locator(":scope > summary", { hasText: /^Source$/ }) });
  const evidence = source.locator("details.disclosure").filter({
    has: page.locator("summary", { hasText: /Original source author/ }),
  });
  const summary = source.locator(":scope > summary");
  await summary.click();
  await evidence.locator(":scope > summary").click();
  await expect(evidence.locator("pre.json")).toBeVisible();
  // The reader closes only the outer disclosure.
  await summary.click();
  release();
  await scored(page);
  await page.waitForTimeout(300);
  await summary.click();
  await expect(evidence).toHaveAttribute("open", "");
  await expect(evidence.locator("pre.json")).toBeVisible();
});

test("after reader input the order stays, and Show in score order applies it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  await expect(page.locator("article.definition").first()).toBeVisible();
  const before = await order(page);
  // Any input counts: here a key press on the page.
  await page.keyboard.press("Shift");
  release();
  await scored(page);
  await page.waitForTimeout(300);
  expect(await order(page)).toEqual(before);
  const offer = page.getByText("Personal scores changed the order.");
  await expect(offer).toBeVisible();
  await page.getByRole("button", { name: "Show in score order" }).click();
  const after = await order(page);
  expect(after).not.toEqual(before);
  expect([...after].sort()).toEqual([...before].sort());
  await expect(offer).toHaveCount(0);
  await expect(page.locator("article.definition").first()).toBeFocused();
});

test("a comparison whose parent body is missing says so in the lead", async ({
  page,
  request,
}) => {
  const f = fixture();
  const parent = f.definitions.cukta1;
  const envelope = await (
    await request.get(`/api/v1/events/${encodeURIComponent(parent)}`)
  ).json();
  await page.route(
    `**/api/v1/bodies/${encodeURIComponent(envelope.header.content.hash)}*`,
    (route) =>
      route.fulfill({
        status: 404,
        json: { code: "missing", message: "Missing body" },
      }),
  );
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(parent)}`,
  );
  await expect(
    page.getByText(
      "One of the two bodies is unavailable, so the comparison cannot show changed fields.",
    ),
  ).toBeVisible();
  const lead = page.locator("main > p.meta").first();
  await expect(lead).toContainText("One of the two bodies is unavailable");
  await expect(lead).not.toContainText(
    "The comparison with the parent revision is below.",
  );
});

test("a lujvo whose etymology text gives the composition points to it", async ({
  page,
}) => {
  await page.goto("/");
  const built = await page.evaluate(
    async ({ corePath: path, make: source }) => {
      const core = await import(path);
      await core.initializeCore();
      const build = new Function("core", "return " + source)(core);
      const word = { language: "jbo", spelling: "jbobautest" };
      return [
        build(96, 0, word, "en", {
          kind: "lujvo",
          etymology: {
            text: [["From valsi (vla) and cukta (cku)."]],
            formation: null,
            compound: null,
          },
        }),
      ];
    },
    { corePath, make: definitionRecord },
  );
  const ids = built.map((r: any) => r.envelope.id);
  await serveWord(page, built, {
    word: { language: "jbo", spelling: "jbobautest" },
    definitions: ids,
    rafsi: [],
    assignments: [],
    layers: [ids],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: statusFixtures(ids),
    unavailable_scores: [],
    scores: ids.map(zeroScore),
  });
  await page.goto("/word/jbobautest?lang=en");
  const line = page.locator(".composition-line");
  await expect(line).toHaveText(
    "No structured composition is recorded for this lujvo. At least one definition has etymology information. Check all languages.",
  );
  await page.getByText("Etymology", { exact: true }).click();
  await expect(
    page.getByText("From valsi (vla) and cukta (cku)."),
  ).toBeVisible();
});

test("rotating to a phone brings the selected language into the tab strip", async ({
  page,
}) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await manyLanguages(page);
  await page.goto("/word/jbobautest?lang=all");
  const strip = page.locator(".tabs");
  await expect(strip.locator('.tab[aria-current="true"]')).toHaveText(/^All/);
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      strip.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const tab = node
          .querySelector('[aria-current="true"]')!
          .getBoundingClientRect();
        return (
          node.scrollWidth > node.clientWidth &&
          tab.left >= box.left - 0.5 &&
          tab.right <= box.right + 0.5
        );
      }),
    )
    .toBe(true);
});

/**
 * A word page whose first definition carries the reader's delivered
 * endorsement. Every later judgment.set that reaches delivery is counted
 * by record ID and held open until `allowPost` runs.
 */
async function endorsedAndHeld(page: Page) {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, target);
  const endorse = entry.getByRole("button", { name: "Endorse" });
  await endorse.click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toContainText(
    "Your endorsement is published.",
  );
  await expect(endorse).toHaveAttribute("aria-pressed", "true", {
    timeout: 20000,
  });
  let allowPost!: () => void;
  const postHeld = new Promise<void>((resolve) => (allowPost = resolve));
  const signed = new Set<string>();
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const envelope = route.request().postDataJSON().envelope;
    if (envelope.header.action.kind === "judgment.set") signed.add(envelope.id);
    await postHeld;
    await route.abort();
  });
  await entry.locator("details.judgment-details > summary").click();
  const clear = entry.getByRole("button", { name: "Clear my judgment" });
  await expect(clear).toBeVisible();
  return { entry, endorse, clear, signed, allowPost };
}

test("Clear my judgment in Score details uses the in-flight rule, so only one judgment is signed", async ({
  page,
}) => {
  const { entry, endorse, clear, signed, allowPost } =
    await endorsedAndHeld(page);
  try {
    await clear.click();
    await expect.poll(() => signed.size).toBe(1);
    // A second press while the first delivery is open signs nothing.
    await expect(clear).toHaveCount(0);
    await endorse.click({ force: true });
    await page.waitForTimeout(1000);
    expect(signed.size).toBe(1);
    // Every control that can sign for this target waits for the delivery.
    await expect(endorse).toBeDisabled();
    await expect(entry.getByRole("button", { name: "Oppose" })).toBeDisabled();
  } finally {
    allowPost();
  }
  // The actions return when the delivery ends.
  await expect(endorse).toBeEnabled({ timeout: 20000 });
});

test("a pressed Endorse retires Clear in Score details while delivery is open", async ({
  page,
}) => {
  const { endorse, clear, signed, allowPost } = await endorsedAndHeld(page);
  try {
    // Endorse on an endorsed definition clears it. The saved clear retires
    // the older action while delivery is still open.
    await endorse.click();
    await expect.poll(() => signed.size).toBe(1);
    await expect(clear).toHaveCount(0);
    await page.waitForTimeout(1000);
    expect(signed.size).toBe(1);
  } finally {
    allowPost();
  }
});

test("a right-button press that never ends does not hold back the scores", async ({
  page,
}) => {
  const f = fixture();
  const release = await heldSmall(page);
  const summary = block(page, f.definitions.cukta1).locator("summary", {
    hasText: /^Signed record$/,
  });
  await summary.scrollIntoViewIfNeeded();
  await summary.hover();
  // A context menu takes the release, so the page sees no pointerup.
  await page.mouse.down({ button: "right" });
  try {
    release();
    await scored(page, f.definitions.cukta1);
  } finally {
    await page.mouse.up({ button: "right" });
  }
});

test("a press that the window loses does not hold back the scores", async ({
  page,
}) => {
  const f = fixture();
  const release = await heldSmall(page);
  await page.locator("main h1").hover();
  await page.mouse.down();
  try {
    // The reader switches to another window while the button is down.
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    release();
    await scored(page, f.definitions.cukta1);
  } finally {
    await page.mouse.up();
  }
});

test("Show in score order from the keyboard puts a visible focus ring on the first definition", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  await expect(page.locator("article.definition").first()).toBeVisible();
  await page.keyboard.press("Shift");
  release();
  await scored(page);
  const show = page.getByRole("button", { name: "Show in score order" });
  await show.focus();
  await page.keyboard.press("Enter");
  await expect(show).toHaveCount(0);
  await expect(page.locator("article.definition").first()).toBeFocused();
  const focused = await page.evaluate(() => {
    const node = document.activeElement as HTMLElement;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return {
      first: node === document.querySelector("article.definition"),
      width: rect.width,
      height: rect.height,
      focusVisible: node.matches(":focus-visible"),
      outline: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth),
    };
  });
  // The focused node has a visible size and draws its focus ring.
  expect(focused.width).toBeGreaterThan(200);
  expect(focused.height).toBeGreaterThan(40);
  expect(focused.focusVisible).toBe(true);
  expect(focused.outline).not.toBe("none");
  expect(focused.outlineWidth).toBeGreaterThanOrEqual(2);
  expect(focused.first).toBe(true);
  await expect(page.locator("article.definition").first()).toBeInViewport();
});

// Round 7.

test("after Clear my judgment succeeds, no second clear is offered before the history read ends", async ({
  page,
}) => {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, target);
  const endorse = entry.getByRole("button", { name: "Endorse" });
  await endorse.click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toContainText(
    "Your endorsement is published.",
  );
  await expect(endorse).toHaveAttribute("aria-pressed", "true", {
    timeout: 20000,
  });
  // Deliveries and the read for the signature go through. The read that
  // starts at the commit waits.
  const signed = new Set<string>();
  let reads = 0;
  let releaseHistory!: () => void;
  const historyHeld = new Promise<void>(
    (resolve) => (releaseHistory = resolve),
  );
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const envelope = route.request().postDataJSON().envelope;
    if (envelope.header.action.kind === "judgment.set") signed.add(envelope.id);
    await route.continue();
  });
  await page.route("**/api/v1/identity-heads/**", async (route) => {
    if (++reads > 1) await historyHeld;
    await route.continue();
  });
  await entry.locator("details.judgment-details > summary").click();
  const clear = entry.getByRole("button", { name: "Clear my judgment" });
  await expect(clear).toBeEnabled();
  try {
    await clear.click();
    await expect(page.getByRole("status")).toContainText(
      "Your judgment is cleared.",
    );
    expect(signed.size).toBe(1);
    await expect(clear).toHaveCount(0);
  } finally {
    releaseHistory();
  }
  // The finished read shows no judgment to clear.
  await expect(clear).toHaveCount(0, { timeout: 20000 });
  // A second signature can wait for the history read. Give it time.
  await page.waitForTimeout(2000);
  expect(signed.size).toBe(1);
});

test("a press that starts while the definitions load holds back the reorder", async ({
  page,
}) => {
  const f = fixture();
  const word = await page.request.get(
    `/api/v1/words/${encodeURIComponent(f.words.cukta)}`,
  );
  expect(word.ok()).toBe(true);
  const { definitions } = await word.json();
  await page.setViewportSize({ width: 1280, height: 900 });
  const releaseScores = await heldPersonal(page);
  let releaseDefinition!: () => void;
  const definitionHeld = new Promise<void>(
    (resolve) => (releaseDefinition = resolve),
  );
  await page.route(
    `**/api/v1/events/${encodeURIComponent(f.definitions.cukta1)}*`,
    async (route) => {
      await definitionHeld;
      await route.continue();
    },
  );
  await page.goto("/word/cukta");
  const copy = page.getByRole("button", { name: "Copy cukta" });
  await expect(copy).toBeVisible();
  // The other definitions can be on the page. The held one is not.
  await expect(
    page.locator(
      `article.definition[data-key="${f.definitions.cukta1}"]`,
    ),
  ).toHaveCount(0);
  await copy.hover();
  await page.mouse.down();
  let before: (string | undefined)[] = [];
  try {
    releaseDefinition();
    await expect(page.locator("article.definition")).toHaveCount(
      definitions.length,
    );
    before = await order(page);
    const baseLoaded = page.waitForResponse(
      (r) => r.url().includes("/api/v1/ranking-base") && r.ok(),
    );
    releaseScores();
    // The ranking finishes while the button is down. The scores wait
    // for the release, and the order stays meanwhile.
    await baseLoaded;
    await page.waitForTimeout(1500);
    expect(await order(page)).toEqual(before);
  } finally {
    await page.mouse.up();
  }
  await scored(page);
  await page.waitForTimeout(300);
  expect(await order(page)).toEqual(before);
  await expect(
    page.getByRole("button", { name: "Show in score order" }),
  ).toBeVisible();
});

test("a word whose definitions all fail to load shows only the failure notices", async ({
  page,
}) => {
  const f = fixture();
  const definitions = new Set<string>();
  await page.route("**/api/v1/words/**", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const id of json.definitions ?? []) definitions.add(id);
    await route.fulfill({ response, json });
  });
  await page.route("**/api/v1/events/**", (route) => {
    const url = decodeURIComponent(route.request().url());
    return [...definitions].some((id) => url.includes(id))
      ? route.fulfill({ status: 404, body: "missing" })
      : route.continue();
  });
  await page.goto("/word/cukta");
  await expect.poll(() => definitions.has(f.definitions.cukta1)).toBe(true);
  await expect(
    page.getByText("Could not load this definition.", { exact: true }),
  ).toHaveCount(definitions.size);
  const list = page.locator(".definition-list");
  // Each failure stays in its own place in the list. No definition card is shown.
  await expect(list.locator(":scope > .definition")).toHaveCount(
    definitions.size,
  );
  await expect(list.locator("article.definition")).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("undefined");
});

test("Show in score order by pointer puts a visible focus ring on the first definition until focus leaves", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  await expect(page.locator("article.definition").first()).toBeVisible();
  // A pointer click on Copy while the scores are pending.
  await page.getByRole("button", { name: "Copy cukta" }).click();
  release();
  await scored(page);
  const show = page.getByRole("button", { name: "Show in score order" });
  await show.click();
  await expect(show).toHaveCount(0);
  await expect(page.locator("article.definition").first()).toBeFocused();
  const ring = () =>
    page.evaluate(() => {
      const first = document.querySelector("article.definition")!;
      const style = getComputedStyle(first);
      return {
        focused: document.activeElement === first,
        outline: style.outlineStyle,
        outlineWidth: parseFloat(style.outlineWidth),
      };
    });
  const shown = await ring();
  expect(shown.focused).toBe(true);
  expect(shown.outline).not.toBe("none");
  expect(shown.outlineWidth).toBeGreaterThanOrEqual(2);
  // Focus leaves: the ring goes.
  await page.getByRole("button", { name: "Copy cukta" }).focus();
  const gone = await ring();
  expect(gone.focused).toBe(false);
  expect(gone.outline === "none" || gone.outlineWidth === 0).toBe(true);
});

test("a rotation to a narrower one-row strip brings the selected language back into it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await manyLanguages(page);
  await page.goto("/word/jbobautest?lang=all");
  const strip = page.locator(".tabs");
  await expect(strip.locator('.tab[aria-current="true"]')).toHaveText(/^All/);
  const inside = () =>
    strip.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const tab = node
        .querySelector('[aria-current="true"]')!
        .getBoundingClientRect();
      return {
        overflowing: node.scrollWidth > node.clientWidth,
        inside: tab.left >= box.left - 0.5 && tab.right <= box.right + 0.5,
      };
    });
  // Both widths use the one-row strip.
  await expect.poll(inside).toEqual({ overflowing: true, inside: true });
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 360, height: 640 });
  await expect.poll(inside).toEqual({ overflowing: true, inside: true });
});

test("a selection in the Source and scores line survives the scores", async ({
  page,
}) => {
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  await expect(page.locator("article.definition").first()).toBeVisible();
  const source = page.locator("details.word-source");
  await source.locator("summary").click();
  const line = source.locator(".body > p.meta").first();
  await expect(line).toContainText("Snapshot");
  // The reader selects the snapshot and view part of the line.
  const selected = await line.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node.firstChild!);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    return getSelection()!.toString();
  });
  expect(selected).toContain("Snapshot");
  release();
  await scored(page);
  await expect(line).toContainText("personal view calculated in this browser");
  expect(await page.evaluate(() => getSelection()!.toString())).toBe(selected);
});

for (const path of ["reopened Score details", "the Endorse arrow"] as const)
  test(`after a clear through ${path}, Score details offers no second clear`, async ({
    page,
  }) => {
    const target = fixture().definitions.cukta1;
    await createIdentity(page);
    await openWord(page, "cukta");
    const entry = block(page, target);
    const endorse = entry.getByRole("button", { name: "Endorse" });
    const summary = entry.locator("details.judgment-details > summary");
    const clear = entry.getByRole("button", { name: "Clear my judgment" });
    await endorse.click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(page.getByRole("status")).toContainText(
      "Your endorsement is published.",
    );
    await expect(endorse).toHaveAttribute("aria-pressed", "true", {
      timeout: 20000,
    });
    await summary.click();
    await expect(clear).toBeEnabled();
    // Every signed clear for the target is counted. In the reopened case,
    // the first delivery waits until the disclosure is open again.
    const signed = new Set<string>();
    let releaseDelivery!: () => void;
    const deliveryHeld = new Promise<void>(
      (resolve) => (releaseDelivery = resolve),
    );
    await page.route("**/api/v1/events", async (route) => {
      if (route.request().method() === "POST") {
        const envelope = route.request().postDataJSON().envelope;
        if (
          envelope.header.action.kind === "judgment.set" &&
          envelope.header.action.target === target
        ) {
          signed.add(envelope.id);
          if (signed.size === 1 && path === "reopened Score details")
            await deliveryHeld;
        }
      }
      await route.continue();
    });
    try {
      if (path === "reopened Score details") {
        await clear.click();
        await expect.poll(() => signed.size).toBe(1);
        await summary.click();
        await summary.click();
        await expect(clear).toHaveCount(0);
        releaseDelivery();
      } else {
        await endorse.click();
        await expect.poll(() => signed.size).toBe(1);
      }
      await expect(page.getByRole("status")).toContainText(
        "Your judgment is cleared.",
      );
      await expect(endorse).toHaveAttribute("aria-pressed", "false", {
        timeout: 20000,
      });
      // Give the history read time to finish, then press any Clear that is
      // still offered, as a reader would.
      await page.waitForTimeout(1000);
      if ((await clear.count()) && (await clear.isEnabled()))
        await clear.click();
      await page.waitForTimeout(2000);
    } finally {
      releaseDelivery();
    }
    expect(signed.size).toBe(1);
    // The fresh history read finds no judgment to clear.
    await expect(clear).toHaveCount(0);
  });

test("a focused note says at once that matching personal scores arrived", async ({
  page,
}) => {
  const release = await heldPersonal(page);
  await page.goto("/word/cukta");
  const useSite = page.getByRole("button", {
    name: "Use the site view",
  });
  await expect(useSite).toBeVisible();
  await useSite.focus();
  const note = useSite.locator("..");
  await expect(note).toContainText("Personal scores are not ready yet.");
  release();
  await scored(page);
  await expect(useSite).toBeFocused();
  await expect(note).toContainText("Personal scores are shown.");
  await expect(note).not.toContainText("Personal scores are not ready yet.");
  // The note leaves when focus does.
  await page.keyboard.press("Tab");
  await expect(useSite).toHaveCount(0);
});

test("Score details opened and closed during a history read stop redrawing after the reader leaves", async ({
  page,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  await createIdentity(page);
  await openWord(page, "cukta");
  const other = block(page, cukta2).getByRole("button", { name: "Endorse" });
  await other.click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(other).toHaveAttribute("aria-pressed", "true", {
    timeout: 20000,
  });
  // The next clear of cukta2 reads the signer's history two times: before the
  // signature and after the commit. The second read waits, so each opening of
  // cukta1's Score details waits on it.
  let reads = 0;
  let pressed = false;
  let held = false;
  let returned = false;
  let releaseHistory!: () => void;
  const historyHeld = new Promise<void>(
    (resolve) => (releaseHistory = resolve),
  );
  await page.route("**/api/v1/identity-heads/**", async (route) => {
    if (!pressed || ++reads !== 2) return route.continue();
    held = true;
    const response = await route.fetch();
    await historyHeld;
    await route.fulfill({ response });
    returned = true;
  });
  try {
    pressed = true;
    await other.click();
    await expect(page.getByRole("status")).toContainText(
      "Your judgment is cleared.",
    );
    await expect.poll(() => held).toBe(true);
    const summary = block(page, cukta1).locator(
      "details.judgment-details > summary",
    );
    for (let i = 0; i < 4; i++) {
      await summary.click();
      await page.waitForTimeout(75);
      await summary.click();
      await page.waitForTimeout(75);
    }
    await page.getByRole("link", { name: /^Trust:/ }).click();
    releaseHistory();
    await expect.poll(() => returned).toBe(true);
    await page.waitForTimeout(400);
  } finally {
    releaseHistory();
  }
  await openWord(page, "cukta");
  const endorse = block(page, cukta1).getByRole("button", { name: "Endorse" });
  await expect(endorse).toHaveAttribute("aria-pressed", "false");
  // Count every redraw of a Score details action container that is not
  // in the page.
  await page.evaluate(() => {
    const original = Element.prototype.replaceChildren;
    (window as any).detachedDraws = 0;
    Element.prototype.replaceChildren = function (...nodes) {
      if (
        !this.isConnected &&
        String(new Error().stack).includes("components/judgment.ts")
      )
        (window as any).detachedDraws += 1;
      return original.apply(this, nodes);
    };
  });
  await endorse.click();
  await expect(endorse).toHaveAttribute("aria-pressed", "true");
  await endorse.click();
  await expect(endorse).toHaveAttribute("aria-pressed", "false");
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => (window as any).detachedDraws)).toBe(0);
});

test("a focused note on a page with no score says that the ranking finished", async ({
  page,
}) => {
  const release = await heldPersonal(page);
  // Every definition record of ckusro fails to load, so the page has no
  // score. Earlier tests in a full run can add revisions to ckusro, so the
  // test does not rely on its one imported definition.
  await page.route("**/api/v1/events/jve1%3A*", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          status: 404,
          json: { code: "missing", message: "Record unavailable" },
        })
      : route.continue(),
  );
  await page.goto("/word/ckusro");
  await expect(page.locator(".definition .notice").first()).toBeVisible();
  const useSite = page.getByRole("button", {
    name: "Use the site view",
  });
  await expect(useSite).toBeVisible();
  await useSite.focus();
  const note = useSite.locator("..");
  await expect(note).toContainText("Personal scores are not ready yet.");
  release();
  await expect(note).toContainText("The personal ranking finished.");
  await expect(useSite).toBeFocused();
  await expect(note).not.toContainText("are shown");
  expect(await page.locator("main .judgment .score").count()).toBe(0);
});

for (const key of ["no key", "a key"] as const)
  test(`with judgments first and ${key}, the note claims ranked order only once it applies`, async ({
    page,
  }) => {
    if (key === "a key") await createIdentity(page);
    await page.goto("/preferences");
    await page.getByLabel("Show my judgments first on word pages").check();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const { LocalStore } = await import(String("/src/data/store.ts"));
          return (await new LocalStore().preferences()).myJudgmentsFirst;
        }),
      )
      .toBe(true);
    await page.goto("/trust");
    await page
      .getByRole("radio", { name: "Mine: site view + my choices" })
      .check();
    await expect(
      page.getByRole("link", { name: "Trust: personal view" }),
    ).toBeVisible();
    // The ranking waits for the base. The reader's own history,
    // which a key needs, does not.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/v1/ranking-base?*", async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response }).catch(() => {});
    });
    await page.goto("/word/cukta?lang=en");
    await expect(page.locator("article.definition").first()).toBeVisible();
    const note = page.locator("main p.meta").filter({
      hasText:
        key === "no key"
          ? "You have no key in this browser"
          : "Definitions with your judgments appear first",
    });
    await expect(note).toHaveCount(1);
    const before = await order(page);
    // A press while the calculation is pending keeps the reader's order.
    await page.getByRole("button", { name: "Copy cukta" }).click();
    release();
    await scored(page);
    const offer = page.getByText("Personal scores changed the order.");
    await expect(offer).toBeVisible();
    expect(await order(page)).toEqual(before);
    // The order on screen is event order, and the note says so.
    await expect(note).not.toContainText("ranking layer");
    await expect(note).toContainText(
      key === "no key"
        ? "You have no key in this browser, so no judgments of yours change this order. Shown in a fixed order unrelated to quality."
        : "Definitions with your judgments appear first, then the rest in a fixed order unrelated to quality.",
    );
    await page.getByRole("button", { name: "Show in score order" }).click();
    expect(await order(page)).not.toEqual(before);
    await expect(note).toContainText(
      key === "no key"
        ? "You have no key in this browser, so no judgments of yours change this order. Definitions follow ranking layers. Unranked definitions appear in a fixed order unrelated to quality."
        : "Definitions with your judgments appear first within each ranking layer and within the unranked group.",
    );
  });

test("a selection in the judgments-first explanation survives the scores", async ({
  page,
}) => {
  await page.goto("/preferences");
  await page.getByLabel("Show my judgments first on word pages").check();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().preferences()).myJudgmentsFirst;
      }),
    )
    .toBe(true);
  const release = await heldPersonal(page);
  await page.goto("/word/ckusro?lang=en");
  const note = page
    .locator("main p.meta")
    .filter({ hasText: "You have no key in this browser" });
  await expect(note).toContainText("Shown in a fixed order unrelated to quality.");
  // Select the word "browser" in the explanation, as a double-click would.
  await note.evaluate((paragraph) => {
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf("browser");
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + "browser".length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      return;
    }
  });
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("browser");
  release();
  await scored(page);
  await expect(note).toContainText(
    "Definitions follow ranking layers. Unranked definitions appear in a fixed order unrelated to quality.",
  );
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("browser");
});

/**
 * Holds one history response while later reads and signed actions proceed. A
 * press reads for its signature and again at its commit. The second read can
 * start before the upload, so the caller names the held read by its number.
 */
async function holdJudgmentHistory(
  page: Page,
  target: string,
  held = Infinity,
) {
  const signed: { id: string; value: string; previous: string[] }[] = [];
  let reads = 0;
  let captured = false;
  let request: Request | undefined;
  let canceled = false;
  page.on("requestfailed", (failed) => { if (failed === request) canceled = true; });
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/events", (route) => {
    if (route.request().method() === "POST") {
      const { id, header } = route.request().postDataJSON().envelope;
      if (
        header.action.kind === "judgment.set" &&
        header.action.target === target
      )
        signed.push({
          id,
          value: header.action.value,
          previous: header.previous,
        });
    }
    return route.continue();
  });
  await page.route("**/api/v1/identity-heads/**", async (route) => {
    if (++reads !== held) return route.continue();
    request = route.request();
    const response = await route.fetch();
    captured = true;
    await waiting;
    await route.fulfill({ response }).catch(() => {});
  });
  return {
    signed,
    waitForCapture: () => expect.poll(() => captured).toBe(true),
    waitForCancel: () => expect.poll(() => canceled).toBe(true),
    release,
  };
}

for (const [arrow, value, noun] of [
  ["Endorse", "bless", "endorsement"],
  ["Oppose", "curse", "opposition"],
] as const)
  test(`delayed judgment history cannot repeat ${arrow} after success`, async ({
    page,
  }) => {
    const target = fixture().definitions.cukta1;
    await createIdentity(page);
    await openWord(page, "cukta");
    const press = block(page, target).getByRole("button", { name: arrow });
    await expect(press).toHaveAttribute("aria-pressed", "false");
    const history = await holdJudgmentHistory(page, target, 2);
    try {
      await press.click();
      await acceptFirstSignature(page, `Sign ${noun}`);
      const status = page.getByRole("status");
      await expect(status).toHaveText(`Your ${noun} is published.`);
      await history.waitForCapture();
      await expect(press).toBeDisabled();
      history.release();
      await press.click();
      await expect
        .poll(() => history.signed.map(({ value }) => value))
        .toEqual([value, "clear"]);
      expect(history.signed[1].previous).toContain(history.signed[0].id);
      await expect(status).toHaveText("Your judgment is cleared.");
    } finally {
      history.release();
    }
  });

test("delayed judgment history cannot turn Endorse after Score details Clear into another clear", async ({
  page,
}) => {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, target);
  const endorse = entry.getByRole("button", { name: "Endorse" });
  await expect(endorse).toHaveAttribute("aria-pressed", "false");
  const history = await holdJudgmentHistory(page, target, 4);
  const status = page.getByRole("status");
  try {
    await endorse.click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(endorse).toHaveAttribute("aria-pressed", "true");
    await entry.locator("details.judgment-details > summary").click();
    const clear = entry.getByRole("button", { name: "Clear my judgment" });
    await clear.click();
    await expect(status).toContainText("Your judgment is cleared.");
    await history.waitForCapture();
    await expect(endorse).toBeDisabled();
    history.release();
    await endorse.click();
    await expect
      .poll(() => history.signed.map(({ value }) => value))
      .toEqual(["bless", "clear", "bless"]);
    expect(history.signed[2].previous).toContain(history.signed[1].id);
    await expect(status).toHaveText("Your endorsement is published.");
  } finally {
    history.release();
  }
});

test("delayed judgment history cannot overwrite a newer arrow or Score details", async ({
  page,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, cukta1);
  const endorse = entry.getByRole("button", { name: "Endorse" });
  const oppose = entry.getByRole("button", { name: "Oppose" });
  const summary = entry.locator("details.judgment-details > summary");
  await expect(endorse).toHaveAttribute("aria-pressed", "false");
  // The held read belongs to a judgment of another definition.
  const history = await holdJudgmentHistory(page, cukta2, 2);
  try {
    await block(page, cukta2).getByRole("button", { name: "Endorse" }).click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(page.getByRole("status")).toHaveText(
      "Your endorsement is published.",
    );
    await history.waitForCapture();
    await summary.click();
    await oppose.click();
    await expect(page.getByRole("status")).toHaveText(
      "Your opposition is published.",
    );
    await expect(oppose).toHaveAttribute("aria-pressed", "true");
    await expect(
      entry.getByRole("button", { name: "Clear my judgment" }),
    ).toBeEnabled();
    history.release();
    await history.waitForCancel();
    await expect(oppose).toHaveAttribute("aria-pressed", "true");
    await expect(endorse).toHaveAttribute("aria-pressed", "false");
    await expect(
      entry.getByRole("button", { name: "Clear my judgment" }),
    ).toBeEnabled();
  } finally {
    history.release();
  }
});

test("delayed judgment history in newly opened Score details follows later own history", async ({
  page,
  context,
}) => {
  const { cukta1, cukta2, cukta3 } = fixture().definitions;
  await createIdentity(page);
  await openWord(page, "cukta");
  const other = block(page, cukta2);
  await other.getByRole("button", { name: "Endorse" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toHaveText(
    "Your endorsement is published.",
  );
  await expect(other.getByRole("button", { name: "Endorse" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const history = await holdJudgmentHistory(page, cukta2, 2);
  const second = await context.newPage();
  try {
    await other.getByRole("button", { name: "Endorse" }).click();
    await expect(page.getByRole("status")).toHaveText(
      "Your judgment is cleared.",
    );
    await history.waitForCapture();
    const entry = block(page, cukta1);
    await entry.locator("details.judgment-details > summary").click();

    await second.goto("/word/cukta");
    await block(second, cukta1)
      .getByRole("button", { name: "Endorse" })
      .click();
    const unlock = second.getByRole("dialog", { name: "Unlock your key" });
    await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
    await unlock.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(second.getByRole("status")).toHaveText(
      "Your endorsement is published.",
    );

    await block(page, cukta3).getByRole("button", { name: "Oppose" }).click();
    await expect(page.getByRole("status")).toHaveText(
      "Your opposition is published.",
    );
    const clear = entry.getByRole("button", { name: "Clear my judgment" });
    await expect(clear).toBeEnabled();
    history.release();
    await history.waitForCancel();
    await expect(clear).toBeEnabled();
  } finally {
    history.release();
    await second.close();
  }
});

test("an incomplete local judgment history refuses to sign", async ({
  page,
}) => {
  await createIdentity(page);
  await establishOwnHistory(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const own = await store.list("ownhistory");
    const clear = own.find(
      (record: any) => record.header.action.value === "clear",
    );
    await store.delete("ownhistory", clear.header.previous[0]);
  });
  await openWord(page, "cukta");
  const target = fixture().definitions.cukta1;
  const history = await holdJudgmentHistory(page, target);
  await block(page, target).getByRole("button", { name: "Endorse" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Finish loading your signing history before signing.",
  );
  expect(history.signed).toHaveLength(0);
  expect(
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return (await new LocalStore().list("outbox")).length;
    }),
  ).toBe(0);
});

test("an offline arrow signs a first judgment for its own target", async ({
  page,
}) => {
  await createIdentity(page);
  await establishOwnHistory(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  await openWord(page, "vlacku");
  const entry = block(page, fixture().definitions.vlacku);
  await expect(entry).toContainText("Your judgment is unknown here");
  const oppose = entry.getByRole("button", { name: "Oppose" });
  await oppose.click();
  await expect(oppose).toHaveAttribute("aria-pressed", "true");
  expect(
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return (await new LocalStore().list("outbox")).map(
        (item: any) => JSON.parse(item.transport).envelope.header.action,
      );
    }),
  ).toEqual([
    {
      kind: "judgment.set",
      target: fixture().definitions.vlacku,
      value: "curse",
    },
  ]);
});

test("a later clear replaces an earlier pending endorsement on the word page", async ({
  page,
}) => {
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, fixture().definitions.cukta1);
  const endorse = entry.getByRole("button", { name: "Endorse" });
  await page.route(
    "**/api/v1/events",
    async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      await route.abort();
    },
    { times: 1 },
  );
  await endorse.click();
  await acceptFirstSignature(page, "Sign endorsement");
  const label = entry.locator(".own-judgment");
  await expect(label).toHaveText(
    "Delivery of your endorsement is not confirmed. See Not delivered.",
  );
  await endorse.click();
  await expect(page.getByRole("status")).toHaveText(
    "Your judgment is cleared.",
  );
  await page.reload();
  await expect(endorse).toHaveAttribute("aria-pressed", "false");
  await expect(label).toHaveText("");
});

test("an open score for missing text keeps Clear focused when the ranking arrives", async ({ page, request }) => {
  const id = fixture().definitions.cukta1;
  await createIdentity(page);
  await openWord(page, "cukta");
  await block(page, id).getByRole("button", { name: "Endorse" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toHaveText("Your endorsement is published.");
  const release = await heldPersonal(page);
  const envelope = await (await request.get(`/api/v1/events/${encodeURIComponent(id)}`)).json();
  await page.route(`**/api/v1/bodies/${encodeURIComponent(envelope.header.content.hash)}*`,
    route => route.fulfill({ status: 404, json: { code: "missing", message: "Missing body" } }));
  await page.goto(`/definition/${encodeURIComponent(id)}`);
  const details = page.locator(".judgment-details");
  await details.locator("summary").click({ timeout: 10000 });
  await expect(details).toContainText("Personal scores are not ready yet.");
  const clear = details.getByRole("button", { name: "Clear my judgment" });
  await expect(clear).toBeVisible();
  await clear.focus();
  release();
  await expect(details.locator("summary")).toContainText("reviewer");
  await expect(details).not.toContainText("Personal scores are not ready yet.");
  await expect(clear).toBeFocused();
});

test("an open score redraw moves focus from a removed Trust link to the summary without scrolling", async ({
  page,
  request,
}) => {
  const id = fixture().definitions.cukta1;
  await page.setViewportSize({ width: 390, height: 700 });
  const release = await heldPersonal(page);
  const envelope = await (
    await request.get(`/api/v1/events/${encodeURIComponent(id)}`)
  ).json();
  await page.route(
    `**/api/v1/bodies/${encodeURIComponent(envelope.header.content.hash)}*`,
    (route) =>
      route.fulfill({
        status: 404,
        json: { code: "missing", message: "Missing body" },
      }),
  );
  await page.goto(`/definition/${encodeURIComponent(id)}`);
  const details = page.locator(".judgment-details");
  const summary = details.locator("summary");
  await summary.click({ timeout: 10000 });
  const trustLink = details.getByRole("link", {
    name: "Open the Trust page",
    exact: true,
  });
  await expect(trustLink).toBeVisible();
  await trustLink.focus();
  await expect(trustLink).toBeFocused();
  const before = await page.evaluate(() => window.scrollY);
  release();
  await expect(details.locator("dl")).toBeVisible();
  await expect(summary).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
});

test("judgment focus returns to Score details when a clear removes its button", async ({ page }) => {
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, fixture().definitions.cukta1);
  const endorse = entry.getByRole("button", { name: "Endorse" });
  await endorse.click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(endorse).toHaveAttribute("aria-pressed", "true");
  const summary = entry.locator(".judgment-details summary");
  await summary.click();
  const clear = entry.getByRole("button", { name: "Clear my judgment" });
  await clear.press("Enter");
  await expect(clear).toHaveCount(0);
  await expect(summary).toBeFocused();
});
