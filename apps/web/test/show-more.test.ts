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

function hold() {
  let release!: () => void;
  const answer = new Promise<void>((resolve) => { release = resolve; });
  return { answer, release };
}

test("opening search holds expansion until both groups settle", async ({ page }) => {
  const second = hold();
  const moreAnswer = hold();
  let reads = 0;
  await page.route("**/api/v1/search?*", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const words = params.get("group") === "lojban";
    const after = params.has("after");
    if (!words) await second.answer;
    if (after) {
      reads++;
      await moreAnswer.answer;
    }
    await route.fulfill({ json: {
      snapshot: SNAPSHOT, view: VIEW, next: words ? (after ? "final" : "more") : null,
      hits: words ? Array.from({ length: 20 }, (_, i) => ({
        ...remoteHit(i + (after ? 21 : 1)), match: "headword",
      })) : [],
    } });
  });
  await page.goto("/about");
  const search = page.getByRole("searchbox", { name: "Search words and meanings" });
  await search.fill("ba");
  await search.press("Enter");
  const words = group(page, "Lojban words");
  const more = words.getByRole("button", { name: "Show more", exact: true });
  try {
    await expect(more).toBeAttached();
    await expect(more).toBeDisabled({ timeout: 1500 });
    await more.evaluate((button: HTMLButtonElement) => button.click());
    expect(reads).toBe(0);
    second.release();
    await expect(more).toBeEnabled();
    await more.focus();
    await page.evaluate(() => window.scrollTo(0, 100));
    const y = await page.evaluate(() => window.scrollY);
    await page.keyboard.press("Enter");
    await expect.poll(() => reads).toBe(1);
    await expect(more).toBeDisabled();
    await more.evaluate((button: HTMLButtonElement) => button.click());
    moreAnswer.release();
    await expect(words.locator("article")).toHaveCount(40);
    await expect(words.locator(".hw").nth(20)).toBeFocused();
    await expect(words.locator(".read-error")).toHaveCount(0);
    expect(reads).toBe(1);
    expect(await page.evaluate(() => window.scrollY)).toBe(y);
  } finally {
    second.release();
    moreAnswer.release();
  }
});

for (const [name, key] of [
  ["Lojban words", "lojban"],
  ["Definitions", "definitions"],
  ["Recent activity", "activity"],
] as const) {
  test(`an interrupted page update can continue ${name}`, async ({ page }) => {
    const identity = fixture().identities.author;
    const activity = key === "activity";
    const manifest = await (await page.request.get("/api/v1/manifest")).json();
    const fail = (status: number, code: string, message: string) => ({
      status, json: { code, message },
    });
    let expired = false;
    let updating = false;
    const cursors: number[] = [];
    const activityId = (n: number) => `jve1:${n.toString(16).padStart(64, "0")}`;
    await page.route(activity ? "**/api/v1/identities/*/activity*" : "**/api/v1/search?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      const match = activity || params.get("group") === key;
      const after = params.get("after");
      const offset = after ? (activity ? parseInt(after.slice(-2), 16) : Number(after)) : 0;
      if (match && expired) {
        expired = false;
        updating = true;
        return route.fulfill(fail(410, "snapshot_expired", "The snapshot expired."));
      }
      if (match && after && updating) {
        cursors.push(offset);
        if (cursors.length === 1)
          return route.fulfill(fail(500, "internal", "The update was interrupted."));
      }
      const end = Math.min(65, offset + Number(params.get("limit") ?? 20));
      const ids = Array.from({ length: match ? end - offset : 0 }, (_, i) => offset + i + 1);
      const next = match && end < 65 ? (activity ? activityId(end) : String(end)) : null;
      return route.fulfill({ json: {
        snapshot: params.get("snapshot") ?? manifest.snapshot,
        view: params.get("view") ?? manifest.view,
        next,
        ...(activity ? { identity, items: ids.map((n) => ({
          id: activityId(n), action: { kind: "identity.profile" }, interpretation: "effective",
          body_status: "present", reasons: [],
        })) } : { hits: ids.map((n) => ({
          ...remoteHit(n), match: key === "lojban" ? "headword" : "token",
        })) }),
      } });
    });
    await page.goto(activity ? `/identity/${encodeURIComponent(identity)}` : "/search?q=ba&lang=en");
    const host = activity ? page.locator("main") : group(page, name);
    const rows = activity ? host.getByRole("list", { name }).locator("li") : host.locator("article");
    const footer = host.locator(activity ? ".pagination-end" : ".end-line");
    const more = footer.getByRole("button", { name: activity ? "More activity" : "Show more", exact: true });
    for (const count of [40, 60]) {
      await more.click();
      await expect(rows).toHaveCount(count);
    }
    expired = true;
    await more.click();
    await page.getByRole("button", { name: "Update this page", exact: true }).click();
    const message = host.getByText(/The update was interrupted/);
    await expect(message).toBeVisible();
    await expect(rows).toHaveCount(20);
    await expect(footer.getByText(/The update was interrupted/)).toBeVisible({ timeout: 1500 });
    const retry = footer.getByRole("button", { name: activity ? "Try again" : "Retry reading", exact: true });
    await expect(footer.getByRole("button")).toHaveCount(1);
    await retry.press("Enter");
    await expect(rows).toHaveCount(40);
    await expect(message).toHaveCount(0);
    await expect(activity ? rows.nth(20) : rows.nth(20).locator(".hw")).toBeFocused();
    await expect(more).toBeEnabled({ timeout: 1500 });
    for (const count of [60, 65]) {
      await more.click();
      await expect(rows).toHaveCount(count);
    }
    expect(cursors).toEqual([20, 20, 40, 60]);
  });
}

for (const [name, key, action] of [
  ["Lojban words", "lojban", "Show more"],
  ["Definitions", "definitions", "Show all"],
] as const) {
  test(`${name} can retry a failed expansion in place`, async ({ page }) => {
    let calls = 0;
    let gate = hold();
    await page.route("**/api/v1/words/**", (route) => route.abort());
    await page.route("**/api/v1/search?*", async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const advancing = params.has("after");
      const matching = params.get("group") === key;
      if (advancing && ++calls <= 2) {
        await gate.answer;
        return route.fulfill({ status: 500, json: { code: "internal", message: "The next results are unavailable." } });
      }
      const start = advancing ? 21 : 1;
      return route.fulfill({ json: {
        snapshot: SNAPSHOT,
        view: VIEW,
        hits: matching ? Array.from({ length: advancing ? 5 : 20 }, (_, i) => ({
          ...remoteHit(start + i),
          match: key === "lojban" ? "headword" : "token",
        })) : [],
        next: matching && !advancing ? "next-page" : null,
      } });
    });
    await page.goto("/search?q=broda&lang=en");
    const results = group(page, name);
    const rows = results.locator("article");
    const footer = results.locator(".end-line");
    const retry = footer.getByRole("button", { name: "Retry reading", exact: true });
    try {
      await footer.getByRole("button", { name: action, exact: true }).press("Enter");
      for (let attempt = 1; attempt <= 2; attempt++) {
        await expect.poll(() => calls).toBe(attempt);
        await expect(footer.getByRole("button").first()).toBeDisabled();
        gate.release();
        await expect(results.getByText("The next results are unavailable.")).toBeVisible();
        await expect(footer.locator(".notice")).toHaveCount(1);
        await expect(results.locator(".notice")).toHaveCount(1);
        await expect(rows).toHaveCount(20);
        await expect(retry).toBeFocused();
        await expect(retry).toBeEnabled();
        gate = hold();
        await page.keyboard.press("Enter");
      }
      await expect(rows).toHaveCount(25);
      await expect(results.locator(".notice")).toHaveCount(0);
      await expect(rows.nth(20).locator(".hw")).toBeFocused();
    } finally {
      gate.release();
    }
  });
}

test("a failed meaning result can be retried when its batch finishes", async ({ page }) => {
  const state = await meaningService(page, 22);
  const held = hold();
  const last = state.records[21].envelope.id;
  await page.route(`**/api/v1/events/${encodeURIComponent(last)}**`, async (route) => {
    await held.answer;
    await route.fallback();
  });
  await page.goto("/search?q=book&lang=en");
  const meaning = group(page, "Similar in meaning");
  await meaning.getByRole("button", { name: "Allow meaning search" }).click();
  await expect(meaning.locator("article")).toHaveCount(20);
  state.failIndices = [20];
  const retry = meaning.getByRole("button", { name: "Retry reading", exact: true });
  try {
    await meaning.getByRole("button", { name: "Show more", exact: true }).press("Enter");
    await expect(retry).toBeDisabled();
    await expect(meaning.locator("article")).toHaveCount(20);
  } finally {
    held.release();
  }
  await expect(meaning.locator("article")).toHaveCount(21);
  await expect(retry).toBeFocused();
  await expect(retry).toBeEnabled();
  await page.keyboard.press("Enter");
  await expect(retry).toBeEnabled();
  await expect(retry).toBeFocused();
  await expect(meaning.getByText(/Meaning result unavailable/)).toHaveCount(1);
  state.failIndices = [];
  await page.keyboard.press("Enter");
  await expect(meaning.locator("article")).toHaveCount(22);
  await expect(meaning.getByText(/Meaning result unavailable/)).toHaveCount(0);
  await expect(meaning.locator("article .hw").nth(20)).toBeFocused();
});

test("person activity keeps the rows and retries the same cursor", async ({ page }) => {
  const identity = fixture().identities.author;
  const items = Array.from({ length: 21 }, (_, i) => ({
    id: `jve1:${(i + 1).toString(16).padStart(64, "0")}`,
    action: { kind: "identity.profile" },
    interpretation: "effective",
    body_status: "present",
    reasons: [],
  }));
  const cursor = items[19].id;
  const cursors: string[] = [];
  const held = hold();
  await page.route("**/api/v1/identities/*/activity*", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const after = params.get("after");
    if (after) cursors.push(after);
    if (cursors.length === 1) {
      await held.answer;
      return route.fulfill({ status: 500, json: { code: "internal", message: "The next activity is unavailable." } });
    }
    return route.fulfill({ json: {
      snapshot: params.get("snapshot") ?? SNAPSHOT,
      view: params.get("view") ?? VIEW,
      identity,
      items: after ? items.slice(20) : items.slice(0, 20),
      next: after ? null : cursor,
    } });
  });
  await page.goto(`/identity/${encodeURIComponent(identity)}`);
  const rows = page.getByRole("list", { name: "Recent activity" }).locator("li");
  const footer = page.locator(".pagination-end");
  const more = footer.getByRole("button", { name: "More activity" });
  try {
    await more.press("Enter");
    await expect(more).toBeDisabled();
  } finally {
    held.release();
  }
  await expect(footer.locator(".notice")).toHaveCount(1);
  await expect(rows).toHaveCount(20);
  const retry = footer.getByRole("button", { name: "Try again" });
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(21);
  await expect(footer.locator(".notice")).toHaveCount(0);
  await expect(rows.nth(20)).toBeFocused();
  expect(cursors).toEqual([cursor, cursor]);
});

test("rafsi Show all resumes at the pair that failed", async ({ page }) => {
  await page.goto("/about");
  await expect(page.getByRole("heading", { name: "Source and notices" })).toBeVisible();
  await page.evaluate(async ({ snapshot, view }) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("packages", "en", {
      snapshot, search_view: view, version: 3,
      entries: Array.from({ length: 23 }, (_, i) => ({
        event: `jve1:${(i + 1).toString(16).padStart(64, "0")}`,
        word: { language: "jbo", spelling: `bra${"bcdfg"[Math.floor(i / 5)]}${"aeiou"[i % 5]}` },
        language: "en",
        glosses: [],
        plain_text: `Rafsi fixture ${i}`,
        classification: { kind: "gismu", selmaho: [] },
        body: null,
        issuer: `ed25519:${"a".repeat(64)}`,
        notes: false,
        rafsi: ["bra"],
        rafsi_complete: true,
        attribution: null,
        search_status: "active",
      })),
    });
  }, { snapshot: SNAPSHOT, view: VIEW });
  for (const path of ["manifest", "packages", "package-parts"])
    await page.route(`**/api/v1/${path}*`, (route) => route.abort());
  const requests: string[] = [];
  const held = hold();
  await page.route("**/api/v1/words/**", async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.pathname);
    if (requests.length === 22) {
      await held.answer;
      return route.fulfill({ status: 500, json: { code: "internal", message: "The word is unavailable." } });
    }
    return route.fulfill({ json: {
      snapshot: url.searchParams.get("snapshot") ?? SNAPSHOT,
      view: url.searchParams.get("view") ?? VIEW,
      status_version: 3,
      word: null,
      definitions: [], rafsi: [], assignments: [], scores: [], statuses: [],
      layers: [], unavailable_scores: [], calculation: null,
      outside_retained_history: { definitions: [], rafsi: [] },
      cutoff_pending: { definitions: [], rafsi: [] },
    } });
  });
  await page.goto("/rafsi/bra");
  const cards = page.locator("main section.definition");
  const footer = page.locator(".pagination-end");
  const more = footer.getByRole("button", { name: "Show all" });
  await expect(more).toBeEnabled();
  try {
    await more.press("Enter");
    await expect.poll(() => requests.length).toBe(22);
    await expect(more).toBeDisabled();
    await expect(cards).toHaveCount(21);
  } finally {
    held.release();
  }
  await expect(footer.getByText(/The word is unavailable/)).toBeVisible();
  await expect(footer.locator(".notice")).toHaveCount(1);
  await expect(cards).toHaveCount(21);
  const retry = footer.getByRole("button", { name: "Try again" });
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(cards).toHaveCount(23);
  await expect(footer.locator(".notice")).toHaveCount(0);
  await expect(cards.nth(21).getByRole("link").first()).toBeFocused();
  expect(requests[22]).toBe(requests[21]);
});

test("More candidates disables the pending step and focuses its first new row", async ({ page }) => {
  await page.goto("/about");
  await expect(page.getByRole("heading", { name: "Source and notices" })).toBeVisible();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put("drafts", "current", newDraft({
      meaning: "book language", kind: "gismu", step: 3,
      gismu: {
        preset: null,
        rows: [{ id: "english", language: "en", name: "English", weight: { numerator: "1", denominator: "1" },
          word: "booklanguage", input: "cuktabangu", sense: "", note: "" }],
        candidates: "source-letters", window: 12, manual: "", selected: null, acknowledged: [], reason: "",
      },
    }));
  });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.goto("/new/gismu");
  const rows = group(page, "Candidates").locator("tbody tr");
  const more = page.getByRole("button", { name: "More candidates", exact: true });
  await expect(rows).toHaveCount(12);
  await more.scrollIntoViewIfNeeded();
  await more.focus();
  await page.evaluate(() => window.scrollTo(0, 50));
  const y = await page.evaluate(() => window.scrollY);
  await page.keyboard.press("Enter");
  const disabled = await more.isDisabled();
  await page.clock.runFor(250);
  await expect(rows).toHaveCount(24);
  expect.soft(disabled).toBe(true);
  await expect.soft(rows.nth(12).getByRole("button")).toBeFocused({ timeout: 1000 });
  expect(await page.evaluate(() => window.scrollY)).toBe(y);

  await rows.first().getByRole("button").click();
  const reason = page.getByRole("textbox", { name: "Why this form" });
  await more.focus();
  await page.keyboard.press("Enter");
  await reason.focus();
  await page.clock.runFor(250);
  await expect(rows).toHaveCount(36);
  await expect(reason).toBeFocused({ timeout: 1000 });
});

test("showing more comparison changes keeps focus on another control", async ({ page }) => {
  await page.goto("/about");
  await expect(page.getByRole("heading", { name: "Source and notices" })).toBeVisible();
  await page.evaluate(async () => {
    const { changedValues } = await import(String("/src/components/comparison.ts"));
    const labels = (prefix: string) => Array.from({ length: 120 }, (_, i) => prefix + i);
    document.querySelector("main")!.append(changedValues(labels("old"), labels("new"), "labels"));
  });
  const rows = page.locator(".comparison-pair");
  const search = page.getByRole("searchbox", { name: "Search words and meanings" });
  await search.focus();
  await page.getByRole("button", { name: "70 more changes. Show the next 50" }).evaluate((button: HTMLButtonElement) => button.click());
  await expect(rows).toHaveCount(100);
  await expect(search).toBeFocused();
  const more = page.getByRole("button", { name: "20 more changes. Show the next 50" });
  await more.focus();
  await page.evaluate(() => window.scrollTo(0, 50));
  const y = await page.evaluate(() => window.scrollY);
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(120);
  await expect(rows.nth(100)).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(y);
});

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
