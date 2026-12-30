import { test, expect, type Page, type Route } from "@playwright/test";
import { fixture } from "./helpers.ts";
import {
  Signatory,
  deliver,
  openInApp,
  signIn,
  startCore,
} from "./retire-rig.ts";

const again = (page: Page) => page.getByRole("region", { name: "Page status" });
const FAILED = "The server reported that it was starting. Some parts may be missing.";
const STARTING = "The server is starting. Some parts may be missing.";
const AGAIN = "The server is ready. This page reads again.";
/** The notice after the server is ready, if the page did not read again. */
const offered = (page: Page) =>
  expect(page.locator(".page-status p")).toHaveText(FAILED, {
    timeout: 15_000,
  });
/** A server that loads its dictionary refuses every read. */
const LOADING = /\/api\/v1\//;
/** A server without an evaluation refuses only the reads that need one. */
const EVALUATING =
  /\/api\/v1\/(?:manifest|recent|search|words\/|identities\/[^?]*(?:\?(?!.*accepted=1)|$)|account-control|embedding-profiles|packages\/|ranking-base)/;

const refuse = (route: Route, status: number, code: string, message: string) =>
  route.fulfill({
    status,
    headers: code === "starting" ? { "retry-after": "1" } : {},
    json: { code, message, event: null, field: null },
  });
/** Refuses `paths` as a starting server does, until `end` runs. */
async function start(page: Page, paths: RegExp) {
  let starting = true;
  let polls = 0;
  let refused = 0;
  await page.route(paths, async (route) => {
    if (!starting) return route.fallback();
    refused++;
    if (/\/manifest$/.test(route.request().url())) polls++;
    return refuse(
      route,
      503,
      "starting",
      "The server is starting. Try again soon.",
    );
  });
  return {
    refused: () => refused,
    polls: () => polls,
    end: () => (starting = false),
  };
}
/** The text of the page after its last change. */
async function text(page: Page) {
  let last = "";
  await expect
    .poll(
      async () => {
        const now = await page.locator("main").innerText();
        const same = now !== "" && now === last;
        last = now;
        return same && !/Loading|Checking|Searching/.test(now);
      },
      { intervals: [700], timeout: 20_000 },
    )
    .toBe(true);
  return last;
}
/** Waits for the page to show the same text after its reads finish. */
const sameText = (page: Page, expected: string) =>
  expect
    .poll(() => page.locator("main").innerText(), { timeout: 20_000 })
    .toBe(expected);

/** Waits for the seeded search row to show its definition and score. */
async function searchRowReady(page: Page) {
  const row = page.locator("main article.hit").first();
  await expect(
    row.getByRole("img", { name: "place 1", exact: true }),
  ).toBeVisible();
  await expect(row.getByRole("img", { name: /^Score -?\d/ })).toBeVisible();
}

/** Counts how often the page is drawn from the start. */
const countDraws = async (page: Page) => {
  await expect(page.locator("main")).toBeAttached();
  await page.evaluate(() => {
    const scope = window as any;
    scope.draws = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (
            node instanceof Element &&
            (node.matches("h1") || node.querySelector("h1"))
          )
            scope.draws++;
    }).observe(document.querySelector("main")!, { childList: true });
  });
};
const draws = (page: Page) => page.evaluate(() => (window as any).draws);

test.beforeAll(startCore);

const pages: Record<string, (f: ReturnType<typeof fixture>) => string> = {
  word: () => "/word/cukta",
  search: () => "/search?q=cukta&lang=en",
  recent: () => "/recent",
  definition: (f) => `/definition/${encodeURIComponent(f.definitions.cukta1)}`,
  record: (f) => `/definition/${encodeURIComponent(f.view)}`,
  rafsi: () => "/rafsi/cku",
  "rafsi pair": (f) => `/rafsi-pair/${encodeURIComponent(f.pair)}`,
  identity: (f) => `/identity/${encodeURIComponent(f.identities.author)}`,
  trust: () => "/trust",
};
for (const [phase, paths] of [
  ["loads its dictionary", LOADING],
  ["evaluates its dictionary", EVALUATING],
] as const)
  for (const surface of Object.keys(pages)) {
    // The page of another record needs no evaluation.
    if (surface === "record" && paths === EVALUATING) continue;
    test(`the ${surface} page reads again by itself after the server ${phase}`, async ({
      page,
    }) => {
      const url = pages[surface](fixture());
      await page.goto(url);
      await countDraws(page);
      await openInApp(page, url);
      if (surface === "search") await searchRowReady(page);
      if (surface === "rafsi" || surface === "rafsi pair")
        await expect(
          page.getByText("Classic assignment.", { exact: true }),
        ).toBeVisible();
      const ordinary = await text(page);
      const once = await draws(page);
      const server = await start(page, paths);
      await page.reload();
      await expect(again(page)).toContainText(STARTING);
      const first = server.polls();
      await expect.poll(server.polls).toBeGreaterThan(first + 1);
      await expect(again(page)).toHaveCount(1);
      // One poll asks. The page does not repeat its own reads.
      const others = server.refused() - server.polls();
      await page.waitForTimeout(1500);
      expect(server.refused() - server.polls()).toBe(others);
      const search = page.getByRole("searchbox").first();
      await search.fill("vlacku");
      await countDraws(page);
      server.end();
      await expect(again(page)).toHaveCount(0, { timeout: 15_000 });
      await sameText(page, ordinary);
      const drawn = await draws(page);
      expect(drawn).toBeGreaterThan(0);
      expect(drawn).toBeLessThanOrEqual(once);
      await expect(search).toHaveValue("vlacku");
      await expect(search).toBeFocused();
    });
  }

test("leaving a page that waits ends its poll, and the next page starts its own", async ({
  page,
}) => {
  const f = fixture();
  await page.goto(pages.word(f));
  const ordinary = await text(page);
  await page.goto("/about");
  const server = await start(page, EVALUATING);
  await openInApp(page, pages.definition(f));
  await expect(again(page)).toContainText(STARTING);
  // The word page asks for the word that the definition page also asked for.
  await openInApp(page, pages.word(f));
  await expect(again(page)).toHaveCount(1);
  await expect(again(page)).toContainText(STARTING);
  await openInApp(page, "/about");
  await expect(again(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  const left = server.polls();
  await page.waitForTimeout(2500);
  expect(server.polls()).toBe(left);
  await page.goBack();
  await expect(again(page)).toContainText(STARTING);
  server.end();
  await expect(again(page)).toHaveCount(0, { timeout: 15_000 });
  await sameText(page, ordinary);
});

const RETRY = { name: "Retry reading", exact: true };
for (const busy of [
  "a dialog",
  "the focus in the page",
  "typed text",
  "a press",
  "a selected text",
  "the focus on the offer",
])
  test(`a waiting page with ${busy} offers the read and keeps its place`, async ({
    page,
  }) => {
    const server = await start(page, EVALUATING);
    await page.goto(pages.definition(fixture()));
    await expect(again(page)).toContainText(STARTING);
    const here = page.locator("main a").first();
    const offer = again(page).getByRole("button", RETRY);
    if (busy === "the focus in the page") await here.focus();
    else if (busy === "the focus on the offer") await offer.focus();
    else if (busy === "a selected text")
      await page.evaluate(() =>
        getSelection()!.selectAllChildren(document.querySelector("main p")!),
      );
    else
      await page.evaluate((busy) => {
        const main = document.querySelector("main")!;
        const add = (tag: string) => {
          const node = document.createElement(tag);
          main.append(node);
          return node;
        };
        if (busy === "a dialog") (add("dialog") as any).showModal();
        else if (busy === "a press") add("button").click();
        else add("input").dispatchEvent(new Event("input", { bubbles: true }));
      }, busy);
    await countDraws(page);
    server.end();
    // A dialog makes the rest of the page inert, so this looks by its text.
    const retry = page.locator(".page-status button", {
      hasText: "Retry reading",
    });
    await offered(page);
    expect(await draws(page)).toBe(0);
    if (busy === "the focus in the page") await expect(here).toBeFocused();
    if (busy === "the focus on the offer") await expect(offer).toBeFocused();
    if (busy === "a selected text")
      expect(await page.evaluate(() => String(getSelection()))).not.toBe("");
    await page.evaluate(() => document.querySelector("dialog")?.close());
    await retry.click();
    await expect(again(page)).toHaveCount(0);
    await expect.poll(() => draws(page)).toBeGreaterThan(0);
  });

test("a typed report stays open when the server is ready, and the person signs it", async ({
  page,
}) => {
  await signIn(page, new Signatory());
  // The page has the person, and only their activity is missing.
  const server = await start(
    page,
    /\/api\/v1\/(?:manifest|identities\/[^?]*\/activity)/,
  );
  await openInApp(page, pages.identity(fixture()));
  await expect(again(page)).toContainText(STARTING);
  await page.getByRole("button", { name: "Report abuse", exact: true }).click();
  const report = page.getByRole("dialog");
  const reason = report.getByRole("textbox", {
    name: "Explanation",
    exact: true,
  });
  await reason.click();
  await reason.pressSequentially("Many false records");
  await countDraws(page);
  server.end();
  const retry = page.locator(".page-status button", {
    hasText: "Retry reading",
  });
  await offered(page);
  await page.waitForTimeout(1500);
  expect(await draws(page)).toBe(0);
  await expect(reason).toContainText("Many false records");
  await expect(reason).toBeFocused();
  await report
    .getByRole("button", { name: "Preview the public report", exact: true })
    .click();
  const post = page.waitForRequest(
    (request) =>
      request.method() === "POST" && request.url().endsWith("/api/v1/events"),
  );
  await report
    .getByRole("button", { name: "Sign and publish the report", exact: true })
    .click();
  await post;
  await expect(report).toHaveCount(0);
  await retry.click();
  await expect(again(page)).toHaveCount(0);
  await expect.poll(() => draws(page)).toBeGreaterThan(0);
});

test("the focus on the heading and the scroll position stay", async ({
  page,
}) => {
  await page.setViewportSize({ width: 500, height: 260 });
  await page.goto("/about");
  await expect(page.getByRole("heading", { name: "About jbovlacku" })).toBeVisible();
  const server = await start(page, EVALUATING);
  await openInApp(page, pages.definition(fixture()));
  await expect(again(page)).toContainText(STARTING);
  await expect(page.locator("main h1")).toBeFocused();
  await page.evaluate(() => scrollTo(0, 60));
  const scroll = () => page.evaluate(() => scrollY);
  const before = await scroll();
  expect(before).toBeGreaterThan(0);
  server.end();
  await expect(again(page)).toHaveCount(0, { timeout: 15_000 });
  await text(page);
  await expect(page.locator("main h1")).toBeFocused();
  expect(await scroll()).toBe(before);
  await expect(page.locator("#app > [role=status]")).toHaveText(AGAIN);
});

test("the editor never waits for the start and never reads itself again", async ({
  page,
}) => {
  const server = await start(page, LOADING);
  await page.goto("/new/meaning");
  const meaning = page.getByRole("textbox", { name: "Meaning", exact: true });
  await meaning.fill("water");
  await page.waitForTimeout(1500);
  await expect(again(page)).toHaveCount(0);
  server.end();
  await expect(meaning).toHaveValue("water");
});

test("another failure ends the poll and offers a press", async ({ page }) => {
  await start(page, EVALUATING);
  let broken = false;
  await page.route("**/api/v1/manifest", (route) =>
    broken
      ? refuse(route, 503, "service_unavailable", "The evaluation failed.")
      : route.fallback(),
  );
  await page.goto(pages.recent(fixture()));
  await expect(again(page)).toContainText(STARTING);
  broken = true;
  await expect(again(page)).toContainText(`${FAILED} The evaluation failed.`, {
    timeout: 15_000,
  });
  await expect(again(page).getByRole("button", RETRY)).toBeVisible();
  await expect(again(page)).not.toContainText(STARTING);
});

/** Pairs of pages that share a read, and a changed query on one page. */
const steps: Record<string, (f: ReturnType<typeof fixture>) => string[]> = {
  "a definition to its word": (f) => [pages.definition(f), "/word/cukta"],
  "a word to its definition": (f) => ["/word/cukta", pages.definition(f)],
  "a definition to the same definition": (f) => [
    pages.definition(f),
    `${pages.definition(f)}?again=1`,
  ],
  "one search to another": () => [
    "/search?q=vlacku&lang=en",
    "/search?q=cukta&lang=en",
  ],
  "one Trust page to another": () => ["/trust", "/trust?again=1"],
};
for (const [step, urls] of Object.entries(steps))
  test(`a page reads again after ${step} during the start`, async ({
    page,
  }) => {
    const reader = new Signatory();
    await signIn(page, reader);
    await deliver(
      page,
      reader.sign({
        kind: "trust.set",
        subject: fixture().identities.author,
        scope: { kind: "*", word: "*", language: "*" },
        value: "heed",
      }),
    );
    const [first, second] = urls(fixture());
    await page.goto(second);
    if (second.startsWith("/search")) await searchRowReady(page);
    const ordinary = await text(page);
    await page.goto("/about");
    const server = await start(page, LOADING);
    await openInApp(page, first);
    await expect(again(page)).toContainText(STARTING);
    await openInApp(page, second);
    await expect(again(page)).toHaveCount(1);
    await expect(again(page)).toContainText(STARTING);
    server.end();
    await expect(again(page)).toHaveCount(0, { timeout: 15_000 });
    await sameText(page, ordinary);
  });

for (const place of ["person", "Trust"] as const)
  test(`a public trust choice on the ${place} page does not wait for the start`, async ({
    page,
  }) => {
    const reader = new Signatory();
    const subject = fixture().identities.author;
    await signIn(page, reader);
    if (place === "Trust") {
      await page.evaluate(async (identity) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        await new LocalStore().updateOverlay((overlay: any) =>
          overlay.trust.push({
            issuer: "local",
            subject: identity,
            scope: { kind: "*", word: "*", language: "*" },
            value: "heed",
            weight: null,
          }),
        );
      }, subject);
      await start(page, EVALUATING);
      await openInApp(page, "/trust");
      await expect(again(page)).toContainText(STARTING);
      await page.getByRole("button", { name: /^Make public/ }).click();
    } else {
      await openInApp(page, `/identity/${encodeURIComponent(subject)}`);
      await page.getByRole("button", { name: "Trust their judgments" }).click();
      await page.getByRole("radio", { name: /^Publicly/ }).check();
      await start(page, EVALUATING);
      await page.locator("main .btn-primary", { hasText: "Trust" }).click();
    }
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible({ timeout: 4000 });
    const post = page.waitForRequest(
      (request) =>
        request.method() === "POST" && request.url().endsWith("/api/v1/events"),
    );
    await dialog.getByRole("button", { name: /^(Trust|Sign|Publish)/ }).click();
    expect((await post).postDataJSON().envelope.header.action).toMatchObject({
      kind: "trust.set",
      subject,
      value: "heed",
    });
  });

for (const [name, size] of [
  ["a phone", { width: 390, height: 700 }],
  ["a phone at 200 % text", { width: 195, height: 350 }],
  ["a phone with an open keyboard", { width: 390, height: 240 }],
] as const)
  test(`many failed parts give one notice that covers nothing on ${name}, and it speaks once`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    const url = "/search?q=e&lang=en";
    await page.goto(url);
    const hits = page.locator("main article.hit");
    await expect(hits.nth(3)).toBeVisible();
    await text(page);
    const wide = () =>
      page.evaluate(() => document.documentElement.scrollWidth);
    const before = await wide();
    await page.goto("/about");
    // The search answers, and then each row fails to read its word.
    const server = await start(page, /\/api\/v1\/(?:manifest|words\/)/);
    await page.evaluate(() => {
      const scope = window as any;
      scope.spoken = [];
      new MutationObserver((records) => {
        for (const { target } of records) {
          const node =
            target instanceof Element ? target : target.parentElement;
          if (node?.closest(".page-status [aria-live]") && node.textContent)
            scope.spoken.push(node.textContent);
        }
      }).observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    await openInApp(page, url);
    await expect(hits.nth(3)).toBeVisible();
    await expect(again(page)).toContainText(STARTING);
    const polls = server.polls();
    await expect.poll(server.polls).toBeGreaterThan(polls + 1);
    await expect(again(page)).toHaveCount(1);
    expect(await page.evaluate(() => (window as any).spoken.length)).toBe(1);
    const box = async (target: ReturnType<Page["locator"]>) =>
      (await target.boundingBox())!;
    // Keyboard focus never goes under the notice.
    for (const row of [hits.nth(1), hits.nth(3), hits.last()]) {
      await row.locator(".hw").focus();
      await expect(async () => {
        const focused = await box(row.locator(".hw"));
        const bar = await box(again(page));
        expect(
          focused.y + focused.height <= bar.y + 1 ||
            focused.y >= bar.y + bar.height,
        ).toBe(true);
      }).toPass({ timeout: 2000 });
    }
    // Firefox scrolls back to a focused link, also on a page without a notice.
    await expect(async () => {
      await page.evaluate(() => {
        (document.activeElement as HTMLElement).blur();
        scrollTo(0, document.body.scrollHeight);
      });
      const bar = await box(again(page));
      const last = await box(page.locator("main .missing-line"));
      expect(last.y + last.height).toBeLessThanOrEqual(bar.y + 1);
    }).toPass({ timeout: 5000 });
    expect(await wide()).toBe(before);
  });

for (const surface of ["word", "definition", "rafsi"] as const)
  test(`the ${surface} page reads again after a body did not load`, async ({
    page,
  }) => {
    const url = pages[surface](fixture());
    await page.goto(url);
    if (surface === "rafsi")
      await expect(
        page.getByText("Classic assignment.", { exact: true }),
      ).toBeVisible();
    const ordinary = await text(page);
    const server = await start(page, /\/api\/v1\/(?:manifest|bodies\/)/);
    await page.reload();
    await expect(again(page)).toContainText(STARTING);
    server.end();
    await expect(again(page)).toHaveCount(0, { timeout: 15_000 });
    await sameText(page, ordinary);
  });

test("a page reads itself again one time, and then the offer stays", async ({
  page,
}) => {
  await page.goto("/about");
  let words = 0;
  await start(page, /\/api\/v1\/words\//);
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/words/")) words++;
  });
  await openInApp(page, pages.word(fixture()));
  await expect(page.locator("#app > [role=status]")).toHaveText(AGAIN, {
    timeout: 15_000,
  });
  await offered(page);
  const read = words;
  await page.waitForTimeout(4000);
  expect(words).toBe(read);
  // The page keeps its offer after the reader starts a fresh read.
  const offer = again(page).getByRole("button", RETRY);
  await expect(offer).toBeVisible();
  await page.locator("main").getByRole("button", RETRY).first().click();
  await expect(again(page)).toContainText(FAILED);
  await expect(offer).toBeVisible();
});

test("a failed Refresh keeps the existing offer without starting a poll", async ({ page }) => {
  const server = await start(
    page,
    /\/api\/v1\/(?:manifest|identities\/[^?]*\/activity|recent)/,
  );
  await page.goto("/recent");
  await expect(again(page)).toContainText(STARTING);
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await refresh.click();
  const offer = again(page).getByRole("button", RETRY);
  await expect(offer).toBeVisible();
  await page.route("**/api/v1/manifest", (route) => route.continue());
  await offered(page);
  await page.unroute("**/api/v1/manifest");
  const restarted = await start(page, /\/api\/v1\/manifest/);
  await refresh.click();
  await expect(
    page.getByText("Could not load recent submissions. Try again."),
  ).toBeVisible();
  await page.waitForTimeout(1500);
  expect(restarted.polls()).toBe(0);
  await expect(again(page)).toContainText(FAILED);
  await expect(again(page)).not.toContainText(STARTING);
  await expect(offer).toBeVisible();
  server.end();
});

test("a read of the same page keeps the text in the search field", async ({
  page,
}) => {
  const server = await start(page, EVALUATING);
  await page.goto(pages.word(fixture()));
  await expect(again(page)).toContainText(STARTING);
  const search = page.getByRole("searchbox").first();
  await search.fill("vlacku");
  await search.blur();
  server.end();
  await expect(again(page)).toHaveCount(0, { timeout: 15_000 });
  await text(page);
  await expect(search).toHaveValue("vlacku");
});

test("a read that ends with its page leaves the read of the next page", async ({
  page,
}) => {
  await page.goto("/about");
  let words = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/words/")) words++;
  });
  await page.evaluate(async (id) => {
    const { getWord } = await import(String("/src/data/api.ts"));
    const left = new AbortController();
    const first = getWord(id, { signal: left.signal }).catch(() => {});
    left.abort();
    const second = getWord(id);
    await first;
    await new Promise((resolve) => setTimeout(resolve));
    await Promise.all([second, getWord(id)]);
  }, fixture().words.cukta);
  // The browser may drop the first request before it starts.
  expect(words).toBeGreaterThan(0);
  expect(words).toBeLessThanOrEqual(2);
});

test("a late search record cannot put a notice on About", async ({
  page,
  browserName,
}) => {
  const spelling = browserName === "firefox" ? "zvexu" : "zvaxu";
  const author = new Signatory();
  const definition = author.define(spelling, "A word for a late search read.");
  const word = definition.envelope.header.action.word as string;
  await page.goto("/about");
  await deliver(
    page,
    definition,
    author.claim(spelling, spelling.slice(0, 3)),
    author.claim(spelling, spelling.slice(0, 4)),
  );
  let events: string[] = [];
  await expect.poll(async () => {
    const response = await page.request.get(`/api/v1/words/${encodeURIComponent(word)}`);
    const record = await response.json();
    events = record.assignments?.map((item: { claims: string[] }) => item.claims[0]) ?? [];
    return events.length;
  }).toBe(2);
  // Exercise the fallback for search answers that do not include rafsi.
  await page.route("**/api/v1/search*", async (route) => {
    const response = await route.fetch();
    const answer = await response.json();
    for (const hit of answer.hits) if (hit.preview) delete hit.preview.rafsi;
    await route.fulfill({ response, json: answer });
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  await page.route(/\/events\//, async (route) => {
    const path = new URL(route.request().url()).pathname;
    const id = decodeURIComponent(path.split("/").at(-1)!);
    if (!events.includes(id)) return route.fallback();
    if (++reads === 1) {
      await held;
      return route.continue();
    }
    return refuse(route, 503, "starting", "The server is starting. Try again soon.");
  });
  await openInApp(page, `/search?q=${spelling}&lang=en`);
  await expect.poll(() => reads).toBe(1);
  await openInApp(page, "/about");
  await expect(page.locator("main h1")).toContainText("About");
  const server = await start(page, /\/api\/v1\/manifest/);
  release();
  await page.waitForTimeout(1500);
  await expect(again(page)).toHaveCount(0);
  expect(server.polls()).toBe(0);
});

test("a public trust preview keeps startup failure in the dialog", async ({ page }) => {
  await signIn(page, new Signatory());
  await openInApp(page, pages.identity(fixture()));
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  await page.getByRole("radio", { name: /^Publicly/ }).check();
  await text(page);
  await page.evaluate(async () => {
    const { clearRecordCache } = await import(String("/src/data/api.ts"));
    clearRecordCache();
  });
  const server = await start(page, /\/api\/v1\/bodies\//);
  await page.locator("main .btn-primary", { hasText: "Trust" }).click();
  await expect.poll(server.refused).toBeGreaterThan(0);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.locator(".page-status")).toHaveCount(0);
});

for (const path of [
  "/about",
  "/outbox",
  "/preferences",
  "/identity",
  "/identity/transfer",
  "/identity/compromise",
])
  test(`the ${path} page shows no notice for a startup answer`, async ({ page }) => {
    await page.goto(path);
    await expect(page.locator("main h1")).toBeVisible();
    const server = await start(page, /\/api\/v1\/manifest/);
    await page.evaluate(async () => {
      const { getManifest } = await import(String("/src/data/api.ts"));
      await getManifest().catch(() => {});
    });
    expect(server.refused()).toBeGreaterThan(0);
    await expect(page.locator(".page-status")).toHaveCount(0);
  });

for (const check of ["keeps focused edits visible", "asks before replacing edits"])
  test(`a late startup notice ${check}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const reader = new Signatory();
    await signIn(page, reader);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/api\/v1\/identities\/[^?]*\/activity/, async (route) => {
      await held;
      await refuse(route, 503, "starting", "The server is starting. Try again soon.");
    });
    await openInApp(page, `/identity/${encodeURIComponent(reader.id)}`);
    const choice = page.getByRole("textbox", { name: "Links", exact: true });
    await choice.focus();
    await choice.evaluate((field) => {
      scrollBy(0, field.getBoundingClientRect().bottom - innerHeight + 4);
    });
    release();
    await expect(again(page)).toContainText(FAILED);
    if (check === "keeps focused edits visible") {
      await expect(async () => {
        await expect(choice).toBeFocused();
        const field = (await choice.boundingBox())!;
        const notice = (await again(page).boundingBox())!;
        expect(field.y + field.height).toBeLessThanOrEqual(notice.y + 1);
      }).toPass({ timeout: 4000 });
    } else {
      await choice.fill("https://example.invalid/profile");
      await again(page).getByRole("button", RETRY).click();
      await page.getByRole("button", { name: "Keep editing" }).click();
      await expect(choice).toHaveValue("https://example.invalid/profile");
    }
  });

test("an opening personal ranking reports the startup failure", async ({ page }) => {
  await signIn(page, new Signatory(), { viewMode: "personal" });
  const server = await start(page, /\/api\/v1\/ranking-base/);
  await openInApp(page, pages.word(fixture()));
  await expect.poll(server.refused).toBeGreaterThan(0);
  await expect(again(page)).toContainText(STARTING);
});

test("a successful Refresh clears the opening notice", async ({ page }) => {
  const server = await start(page, /\/api\/v1\/(?:recent|manifest)/);
  await page.goto("/recent");
  await expect(again(page)).toContainText(STARTING);
  await page.route(/\/api\/v1\/recent(?:\?|$)/, (route) => route.continue());
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
  await expect(again(page)).toHaveCount(0);
  const polls = server.polls();
  await page.waitForTimeout(1500);
  expect(server.polls()).toBe(polls);
});

test("an author's opening status controls report a failed identity read", async ({ page }) => {
  const author = new Signatory();
  await signIn(page, author);
  const record = author.define("zvixu", "A word for testing author controls.");
  await deliver(page, record);
  const identity = encodeURIComponent(author.id);
  await page.route(`**/api/v1/identities/${identity}?snapshot=*`, (route) =>
    refuse(route, 503, "starting", "The server is starting. Try again soon."),
  );
  await openInApp(page, `/definition/${encodeURIComponent(record.envelope.id)}`);
  await expect(again(page)).toContainText(STARTING);
});

test("closing a startup notice stops its poll for this opening", async ({ page }) => {
  const server = await start(page, /\/api\/v1\/(?:recent|manifest)/);
  await page.goto("/recent");
  await expect(again(page)).toContainText(STARTING);
  await expect.poll(server.polls).toBeGreaterThan(0);
  await again(page).getByRole("button", { name: "Close notice" }).click();
  await expect(again(page)).toHaveCount(0);
  const polls = server.polls();
  await page.waitForTimeout(1500);
  expect(server.polls()).toBe(polls);
  await page.reload();
  await expect(again(page)).toContainText(STARTING);
});

test("a saved view mode and erased text do not require retry confirmation", async ({ page }) => {
  await signIn(page, new Signatory());
  await start(page, /\/api\/v1\/bodies\//);
  await openInApp(page, "/trust");
  await expect(again(page)).toContainText(STARTING);
  const mode = page.getByRole("radio", { name: /^Mine:/ });
  await mode.check();
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  const view = page.getByLabel("Signed view event ID");
  await view.fill(fixture().view);
  await view.fill("");
  await countDraws(page);
  await again(page).getByRole("button", RETRY).click();
  await expect.poll(() => draws(page)).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Keep editing" })).toHaveCount(0);
  await expect(mode).toBeChecked();
  await expect(again(page)).toContainText(STARTING);
});

test("an opening search judgment reports unavailable own history", async ({ page }) => {
  await signIn(page, new Signatory());
  const server = await start(page, /\/api\/v1\/identity-heads\//);
  await openInApp(page, pages.search(fixture()));
  await expect.poll(server.refused).toBeGreaterThan(0);
  await expect(page.getByText("Your judgment is unknown here").first()).toBeVisible();
  await expect(again(page)).toContainText(STARTING);
});

test("retry asks about changed trust choices and accepts restored values", async ({ page }) => {
  await signIn(page, new Signatory());
  await start(page, /\/api\/v1\/identities\/[^?]*\/activity/);
  await openInApp(page, pages.identity(fixture()));
  await expect(again(page)).toContainText(STARTING);
  for (const action of ["Trust their judgments", "Ignore their judgments"]) {
    await page.getByRole("button", { name: action }).click();
    await page.getByRole("button", { name: "limit by language, word, or rafsi" }).click();
    const word = page.getByLabel("Word ID", { exact: true });
    await word.fill("cukta");
    await again(page).getByRole("button", RETRY).click();
    await page.getByRole("button", { name: "Keep editing" }).click({ timeout: 4000 });
    await expect(word).toHaveValue("cukta");
    await word.fill("");
  }
  await countDraws(page);
  await again(page).getByRole("button", RETRY).click();
  await expect.poll(() => draws(page)).toBeGreaterThan(0);
});

test("automatic profile retry preserves header focus and scroll", async ({ page }) => {
  const reader = new Signatory();
  await signIn(page, reader);
  const server = await start(page, /\/api\/v1\/identities\/[^?]*\/activity/);
  await openInApp(page, `/identity/${encodeURIComponent(reader.id)}#edit`);
  await expect(again(page)).toContainText(STARTING);
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
  const header = page.getByRole("searchbox");
  await header.evaluate((field) => {
    scrollTo(0, 0);
    (field as HTMLInputElement).focus({ preventScroll: true });
  });
  await header.fill("a search in progress");
  expect(await page.evaluate(() => scrollY)).toBe(0);
  server.end();
  await expect(again(page)).toHaveCount(0);
  await text(page);
  await expect(header).toBeFocused();
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test("a fresh score retry keeps the header query", async ({ page }) => {
  await signIn(page, new Signatory(), { viewMode: "personal" });
  await start(page, /\/api\/v1\/ranking-base/);
  await openInApp(page, pages.word(fixture()));
  const header = page.getByRole("searchbox");
  await header.fill("next spelling");
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page).toHaveURL(/fresh=1/);
  await expect(header).toHaveValue("next spelling");
});

test("a refused word row retry leaves its button enabled", async ({ page }) => {
  const reader = new Signatory();
  await signIn(page, reader, { firstSignatureAcknowledged: false });
  await page.route(`**/api/v1/events/${encodeURIComponent(fixture().definitions.cukta1)}**`,
    (route) => refuse(route, 410, "snapshot_expired", "The snapshot expired."),
    { times: 1 });
  await openInApp(page, pages.word(fixture()));
  const retry = page.getByRole("button", RETRY);
  await expect(retry).toBeEnabled();
  await page.getByRole("button", { name: "Endorse", exact: true }).first().click();
  const sign = page.getByRole("button", { name: "Sign endorsement", exact: true });
  await expect(sign).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  await page.route(`**/api/v1/identity-heads/${encodeURIComponent(reader.id)}?*`, async (route) => {
    started = true;
    await held;
    await route.continue();
  });
  await sign.click();
  try {
    await expect.poll(() => started).toBe(true);
    await retry.click();
    await expect(retry).toBeEnabled({ timeout: 3000 });
  } finally {
    release();
  }
});

test("Recent keeps its notice when the retired check fails", async ({ page }) => {
  await page.route(/\/api\/v1\/recent(?:\?|$)/, (route) => {
    const retired = new URL(route.request().url()).searchParams.has("retired");
    return retired
      ? refuse(route, 503, "starting", "The server is starting. Try again soon.")
      : route.fulfill({ json: { items: [], next: null } });
  });
  await page.goto("/recent");
  await expect(again(page)).toContainText(STARTING);
  await again(page).getByRole("button", { name: "Close notice" }).focus();
  await offered(page);
  await page.route("**/api/v1/recent?retired=1", (route) =>
    route.fulfill({ json: { items: [], next: null } }));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(again(page)).toHaveCount(0);
});

test("an automatic read of Recent keeps the filters and skips the retired check", async ({ page }) => {
  const queries: string[] = [];
  await page.route(/\/api\/v1\/recent(?:\?|$)/, (route) => {
    queries.push(new URL(route.request().url()).search);
    return queries.length === 1
      ? refuse(route, 503, "starting", "The server is starting.")
      : route.fulfill({ json: { items: [], next: null } });
  });
  await page.goto("/recent?new=1&unreviewed=1");
  await expect(page.locator("#app > [role=status]")).toHaveText(AGAIN);
  await expect(page).toHaveURL(/\/recent\?new=1&unreviewed=1$/);
  await expect(page.getByRole("checkbox", { name: "Include retired results", exact: true })).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: "New words", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Not yet reviewed by others", exact: true })).toBeChecked();
  await expect(page.getByText("No submissions match this filter.")).toBeVisible();
  await expect(again(page)).toHaveCount(0);
  expect(queries).toEqual(["?new=1&unreviewed=1", "?new=1&unreviewed=1"]);
});

test("Show older submissions focuses the first new row after an automatic read", async ({ page }) => {
  let first = true;
  await page.route("**/api/v1/recent*", (route) => {
    if (first) {
      first = false;
      return refuse(route, 503, "starting", "The server is starting.");
    }
    const older = new URL(route.request().url()).searchParams.has("after");
    const item = (n: number) => ({
      event: `jve1:${String(n).padStart(64, "0")}`,
      kind: "definition",
      spelling: "cukta",
      language: "en",
      rafsi: null,
      issuer: fixture().identities.author,
      status: "active",
      admitted_at: 1_790_000_000_000,
      server: "browser-test",
    });
    return route.fulfill({
      json: {
        items: older ? [item(21), item(22)] : Array.from({ length: 20 }, (_, i) => item(i + 1)),
        next: older ? null : "21",
      },
    });
  });
  await page.goto("/recent");
  await expect(page.locator("#app > [role=status]")).toHaveText(AGAIN);
  const older = page.getByRole("button", { name: "Show older submissions" });
  await older.press("Enter");
  const rows = page.locator("main article.hit");
  await expect(rows).toHaveCount(22);
  await expect(rows.nth(20)).toBeFocused();
});

test("an automatic read of a source link keeps the header in view", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 735 });
  await page.goto("/about");
  await expect(page.getByRole("heading", { name: "About jbovlacku" })).toBeVisible();
  const id = fixture().definitions.imported;
  await page.locator("main").evaluate((main, id) => {
    const link = document.createElement("a");
    link.href = `/definition/${encodeURIComponent(id)}#source-${id}`;
    link.textContent = "Open the imported source";
    main.prepend(link);
  }, id);
  await page.route("**/api/v1/receipts/*", (route) =>
    refuse(route, 503, "starting", "The server is starting."), { times: 1 });
  let ready = false;
  await page.route("**/api/v1/manifest", (route) =>
    ready ? route.fallback() : refuse(route, 503, "starting", "The server is starting."));
  await page.getByRole("link", { name: "Open the imported source" }).click();
  await expect(again(page)).toContainText(STARTING);
  const source = page.locator('details[id^="source-"]');
  await expect(source).toHaveJSProperty("open", true);
  const header = page.getByRole("searchbox");
  await header.evaluate((field) => {
    scrollTo(0, 0);
    (field as HTMLInputElement).focus({ preventScroll: true });
  });
  await header.fill("checking source");
  const before = (await header.boundingBox())!.y;
  expect(before).toBeGreaterThanOrEqual(0);
  ready = true;
  await expect(page.locator("#app > [role=status]")).toHaveText(AGAIN);
  await expect(source).toHaveJSProperty("open", true);
  await text(page);
  await expect(header).toBeFocused();
  await expect(header).toHaveValue("checking source");
  expect((await header.boundingBox())!.y).toBe(before);
});
