import { expect, test, type Page } from "@playwright/test";
import { rankNearby } from "../../../packages/service/src/nearby.ts";
import type { SearchHit, SearchResponse } from "../src/model/types.ts";
import { createIdentity } from "./helpers.ts";

test.use({ actionTimeout: 10000 });
test.setTimeout(45000);

interface RecordedSearch {
  body: {
    q?: string;
    language?: string;
    limit?: number;
    literal?: string;
    snapshot?: string;
    view?: string;
  };
  response?: SearchResponse;
}

function watchSearches(
  page: Page,
  options: { captureResponses?: boolean } = {},
) {
  const requests: RecordedSearch["body"][] = [];
  const responses: { q: string; data: SearchResponse }[] = [];
  let nativeDialogs = 0;
  page.on("request", (req) => {
    if (
      req.method() === "POST" &&
      new URL(req.url()).pathname === "/api/v1/search"
    ) {
      requests.push(req.postDataJSON());
    }
  });
  if (options.captureResponses) {
    void page.route("**/api/v1/search", async (route) => {
      const req = route.request();
      const response = await route.fetch();
      if (req.method() === "POST" && response.status() === 200) {
        const body = req.postDataJSON() as { q?: string };
        const data = (await response.json()) as SearchResponse;
        responses.push({ q: String(body.q ?? ""), data });
      }
      await route.fulfill({ response });
    });
  }
  page.on("dialog", (dialog) => {
    nativeDialogs += 1;
    void dialog.accept();
  });
  return {
    requests,
    responses,
    nativeDialogs: () => nativeDialogs,
  };
}

async function downloadEnglishPackage(page: Page) {
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The English search package is saved in this browser.",
  );
}

test("N1 [F]: multi-word nearby server search sends five requests with pinned snapshot and view and zero native dialogs", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  const watched = watchSearches(page, { captureResponses: true });
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("a small blue bird that sings");
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible();
  await allow.click();

  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  if (watched.nativeDialogs() === 0) {
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await dialog.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      nearby.getByText("searched this server", { exact: true }),
    ).toBeVisible();
  } else {
    await expect
      .poll(() => watched.responses.length, { timeout: 5000 })
      .toBeGreaterThanOrEqual(1);
  }

  expect(watched.requests.map((r) => r.q)).toEqual([
    "small",
    "blue",
    "bird",
    "that",
    "sings",
  ]);
  expect(watched.nativeDialogs()).toBe(0);
  expect(watched.requests[0].snapshot).toBeUndefined();
  const firstAnswer = watched.responses.find((r) => r.q === "small")?.data;
  expect(firstAnswer).toBeDefined();
  for (const later of watched.requests.slice(1)) {
    expect(later.snapshot).toBe(firstAnswer!.snapshot);
    expect(later.view).toBe(firstAnswer!.view);
  }
});

test("N2 [F]: nearby consent dialog discloses all five words in order, the host, and the language before any request", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  const requests: unknown[] = [];
  let nativeDialogs = 0;
  page.on("request", (req) => {
    if (
      req.method() === "POST" &&
      new URL(req.url()).pathname === "/api/v1/search"
    )
      requests.push(req.postDataJSON());
  });
  page.on("dialog", (d) => {
    nativeDialogs += 1;
    void d.dismiss();
  });

  await page.goto("/new/meaning");
  const host = new URL(page.url()).host;
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("a small blue bird that sings");
  await nearby
    .getByRole("button", { name: "allow server search", exact: true })
    .click();

  expect(nativeDialogs).toBe(0);
  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  await expect(dialog).toBeVisible({ timeout: 3000 });
  await expect(dialog).toContainText(
    `This sends these words to ${host}: small, blue, bird, that, sings.`,
  );
  await expect(dialog).toContainText("Definition language: English.");
  await expect(dialog).toContainText(
    "One request is sent for each word. Nothing else from your draft is sent.",
  );
  expect(requests).toHaveLength(0);
});

test("N3 [F]: multi-word nearby server search ranks combined hits identically to rankNearby", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  const watched = watchSearches(page, { captureResponses: true });
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("small blue library author dictionary");
  await nearby
    .getByRole("button", { name: "allow server search", exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  if (watched.nativeDialogs() === 0) {
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await dialog.getByRole("button", { name: "Search", exact: true }).click();
    await expect(
      nearby.getByText("searched this server", { exact: true }),
    ).toBeVisible();
  } else {
    await expect
      .poll(() => watched.responses.length, { timeout: 5000 })
      .toBeGreaterThanOrEqual(1);
  }

  const terms = ["small", "blue", "library", "author", "dictionary"];
  await expect.poll(() => watched.responses.length).toBe(terms.length);
  expect(watched.requests.map((r) => r.q)).toEqual(terms);
  const byTerm = new Map<string, SearchHit[]>();
  for (const entry of watched.responses) byTerm.set(entry.q, entry.data.hits);
  const expected = rankNearby(terms.map((t) => byTerm.get(t) ?? []))
    .slice(0, 6)
    .map((hit) => hit.word.spelling);
  expect(expected.length).toBeGreaterThanOrEqual(2);
  const rendered = await nearby.locator("ol.similar li a.hw").allTextContents();
  expect(rendered).toEqual(expected);
});

test("N4 [F]: edits that leave nearby words unchanged send zero requests and keep label and first row DOM nodes", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  const watched = watchSearches(page);
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const meaning = page.getByLabel("Meaning", { exact: true });
  await expect(nearby).toBeVisible();
  await meaning.fill("a small blue bird that sings");
  await nearby
    .getByRole("button", { name: "allow server search", exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  if (watched.nativeDialogs() === 0) {
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await dialog.getByRole("button", { name: "Search", exact: true }).click();
  }
  const label = nearby.getByText("searched this server", { exact: true });
  await expect(label).toBeVisible({ timeout: 3000 });
  const firstRow = nearby.locator("ol.similar li").first();
  await expect(firstRow).toBeVisible();
  expect(watched.requests).toHaveLength(5);

  const labelBefore = await label.elementHandle();
  const rowBefore = await firstRow.elementHandle();
  expect(labelBefore).not.toBeNull();
  expect(rowBefore).not.toBeNull();

  for (const next of [
    "a small blue bird that sings!",
    "a small blue bird that sings! ",
    "a small blue bird that sings!  a",
    "a small blue bird that sings!  a bird",
  ]) {
    await meaning.fill(next);
    await page.waitForTimeout(550);
    expect(watched.requests).toHaveLength(5);
    const sameLabel = await label.evaluate(
      (el, prev) => el === prev,
      labelBefore,
    );
    const sameRow = await firstRow.evaluate(
      (el, prev) => el === prev,
      rowBefore,
    );
    expect(sameLabel).toBe(true);
    expect(sameRow).toBe(true);
  }
});

test("N5: changing a word ends consent, clears the list, and restores allow server search", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  const watched = watchSearches(page);
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const meaning = page.getByLabel("Meaning", { exact: true });
  await expect(nearby).toBeVisible();
  await meaning.fill("a small blue bird that sings");
  await nearby
    .getByRole("button", { name: "allow server search", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  await expect(nearby.locator("ol.similar li")).toHaveCount(1);
  expect(watched.requests).toHaveLength(5);

  await meaning.fill("a small blue fish that sings");
  await expect(nearby.locator("ol.similar li")).toHaveCount(0);
  await page.waitForTimeout(550);
  await expect(
    nearby.getByRole("button", { name: "allow server search", exact: true }),
  ).toBeVisible();
  await expect(nearby.locator("ol.similar li")).toHaveCount(0);
  expect(watched.requests).toHaveLength(5);
});

test("N6 [F]: changing a word while the first request is in flight sends no remaining words and discards the answer", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  const seenQueries: string[] = [];
  let nativeDialogs = 0;
  page.on("dialog", (d) => {
    nativeDialogs += 1;
    void d.accept();
  });
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let firstArrived!: () => void;
  const arrived = new Promise<void>((resolve) => {
    firstArrived = resolve;
  });

  await page.route("**/api/v1/search", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = route.request().postDataJSON() as { q?: string };
    seenQueries.push(String(body.q ?? ""));
    if (seenQueries.length === 1) {
      const response = await route.fetch();
      firstArrived();
      await gate;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  });

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const meaning = page.getByLabel("Meaning", { exact: true });
  await expect(nearby).toBeVisible();
  await meaning.fill("a small blue bird that sings");
  await nearby
    .getByRole("button", { name: "allow server search", exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  if (nativeDialogs === 0) {
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await dialog.getByRole("button", { name: "Search", exact: true }).click();
  }
  await arrived;
  // Change a later word ("bird" -> "fish"); main keyed consent only on "small".
  await meaning.fill("a small blue fish that sings");
  releaseFirst();
  await page.waitForTimeout(600);

  expect(nativeDialogs).toBe(0);
  expect(seenQueries).toEqual(["small"]);
  await expect(nearby.locator("ol.similar li")).toHaveCount(0);
  await expect(
    nearby.getByRole("button", { name: "allow server search", exact: true }),
  ).toBeVisible({ timeout: 3000 });
});

test("N7 [F]: failing the third request shows no partial hits and offers retry server search without a new dialog", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  let postCount = 0;
  let failThird = true;
  let nativeDialogs = 0;
  page.on("dialog", (d) => {
    nativeDialogs += 1;
    void d.accept();
  });

  await page.route("**/api/v1/search", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    postCount += 1;
    if (failThird && postCount === 3) {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          code: "internal",
          message: "Synthetic third-word failure.",
          event: null,
          field: null,
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  // Put "that" (which matches "lo") in position 1 so partial hits would exist if not cleared.
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("that small blue bird sings");
  await nearby
    .getByRole("button", { name: "allow server search", exact: true })
    .click();

  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  if (nativeDialogs === 0) {
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await dialog.getByRole("button", { name: "Search", exact: true }).click();
  }

  const retry = nearby.getByRole("button", {
    name: "retry server search",
    exact: true,
  });
  await expect(retry).toBeVisible({ timeout: 3000 });
  await expect(nearby.locator("ol.similar li")).toHaveCount(0);
  await expect(nearby).toContainText("Synthetic third-word failure.");
  expect(nativeDialogs).toBe(0);

  failThird = false;
  const beforeRetryCount = postCount;
  await retry.click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  await expect(
    nearby.locator("ol.similar").getByRole("link", { name: "lo", exact: true }),
  ).toBeVisible();
  expect(nativeDialogs).toBe(0);
  expect(postCount - beforeRetryCount).toBe(5);
});

test("N8: Cancel and Escape close the nearby dialog with zero requests and return focus to allow server search", async ({
  page,
}) => {
  const watched = watchSearches(page);
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("a small blue bird that sings");
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible();

  await allow.click();
  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(
    await page.evaluate(() => ({
      openDialogs: document.querySelectorAll("dialog").length,
      text: document.activeElement?.textContent?.trim() ?? null,
    })),
  ).toEqual({ openDialogs: 0, text: "allow server search" });
  await expect(allow).toBeFocused();
  expect(watched.requests).toHaveLength(0);

  await allow.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  expect(
    await page.evaluate(() => ({
      openDialogs: document.querySelectorAll("dialog").length,
      text: document.activeElement?.textContent?.trim() ?? null,
    })),
  ).toEqual({ openDialogs: 0, text: "allow server search" });
  await expect(allow).toBeFocused();
  expect(watched.requests).toHaveLength(0);
  expect(watched.nativeDialogs()).toBe(0);
});

test("N9 [F]: pressing Search moves focus to #similar-h and never drops focus to body", async ({
  page,
}) => {
  let nativeDialogs = 0;
  page.on("dialog", (d) => {
    nativeDialogs += 1;
    void d.accept();
  });
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let seen = false;
  await page.route("**/api/v1/search", async (route) => {
    if (route.request().method() === "POST" && !seen) {
      seen = true;
      await gate;
    }
    await route.continue();
  });

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("a small blue bird that sings");
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible();
  await allow.click();

  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  if (nativeDialogs === 0) {
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await page.evaluate(() => {
      const steps: string[] = [];
      (globalThis as any).__n9FocusSteps = steps;
      document.addEventListener("focusin", (event) => {
        const el = event.target as HTMLElement | null;
        if (!el) return;
        if (el.closest("dialog") && el.textContent?.trim() === "Search") return;
        steps.push(
          el.id || `${el.tagName}:${el.textContent?.trim().slice(0, 30) ?? ""}`,
        );
      });
    });
    await dialog.getByRole("button", { name: "Search", exact: true }).click();
  }

  const activeRightAfter = await page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? null,
    id: document.activeElement?.id ?? null,
    steps: ((globalThis as any).__n9FocusSteps as string[] | undefined) ?? [],
  }));
  releaseFirst();
  if (nativeDialogs === 0) {
    await expect(
      nearby.getByText("searched this server", { exact: true }),
    ).toBeVisible();
  } else {
    await page.waitForTimeout(400);
  }
  const activeAfterRun = await page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? null,
    id: document.activeElement?.id ?? null,
  }));

  expect(activeRightAfter.tag).not.toBe("BODY");
  expect(activeRightAfter.id).toBe("similar-h");
  expect(activeAfterRun.tag).not.toBe("BODY");
  expect(activeAfterRun.id).toBe("similar-h");
  expect(nativeDialogs).toBe(0);
  expect(activeRightAfter.steps).toEqual(["similar-h"]);
});

test("N10: navigating back while the nearby dialog is open removes the dialog, sends zero requests, and keeps focus off body", async ({
  page,
}) => {
  const watched = watchSearches(page);
  await page.goto("/");
  await page.getByRole("link", { name: "Add a word" }).click();
  await expect(page).toHaveURL(/\/new\/meaning$/);

  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("a small blue bird that sings");
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible();
  await allow.click();
  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  await expect(dialog).toBeVisible();

  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Search", level: 1 }),
  ).toBeFocused();
  expect(watched.requests).toHaveLength(0);
  const activeTag = await page.evaluate(
    () => document.activeElement?.tagName ?? null,
  );
  expect(activeTag).not.toBe("BODY");
});

test("N11 [F]: Settings link in nearby note keeps DOM identity and focus across same-word and new-word edits", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("a small blue bird that sings");
  const settingsLink = nearby.getByRole("link", {
    name: "Settings",
    exact: true,
  });
  await expect(settingsLink).toBeVisible({ timeout: 3000 });
  await expect(settingsLink).toHaveAttribute("href", "/preferences");

  await settingsLink.focus();
  await expect(settingsLink).toBeFocused();
  const handleBefore = await settingsLink.elementHandle();

  await page.evaluate(() => {
    const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
    box.value = "a small blue bird that sings!";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(600);
  await expect(settingsLink).toBeFocused();
  expect(
    await settingsLink.evaluate((el, prev) => el === prev, handleBefore),
  ).toBe(true);

  await page.evaluate(() => {
    const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
    box.value = "a large green tree";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(600);
  await expect(settingsLink).toBeFocused();
  expect(
    await settingsLink.evaluate((el, prev) => el === prev, handleBefore),
  ).toBe(true);
});

test("N12 [F]: started pointer press on Settings link in nearby note navigates to /preferences after background meaning edits", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("a small blue bird that sings");
  const settingsLink = nearby.getByRole("link", {
    name: "Settings",
    exact: true,
  });
  await expect(settingsLink).toBeVisible({ timeout: 3000 });

  const box = await settingsLink.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();

  await page.evaluate(() => {
    const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
    input.value = "a large green tree";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(600);
  await page.mouse.up();

  await expect(page).toHaveURL(/\/preferences$/);
});

test("N13: saved local package shows no server control and sends zero search requests", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  await downloadEnglishPackage(page);
  const watched = watchSearches(page);

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const serverButtons = nearby.getByRole("button", {
    name: /server search/i,
  });
  await expect(serverButtons).toHaveCount(0);

  await page.getByLabel("Meaning", { exact: true }).fill("written work");
  await expect(serverButtons).toHaveCount(0);
  await expect(
    nearby
      .locator("ol.similar")
      .getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();
  await expect(nearby).toContainText("by words, from the downloaded package");
  await expect(serverButtons).toHaveCount(0);
  expect(watched.requests).toHaveLength(0);
});

test("N14 [F]: MutationObserver records no server control, keeps downloaded-package label after first answer, and shows no empty-result flash while checking", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  await downloadEnglishPackage(page);
  const watched = watchSearches(page);

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const meaning = page.getByLabel("Meaning", { exact: true });
  await expect(nearby).toBeVisible();

  await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>(
      'section[aria-labelledby="similar-h"]',
    )!;
    const states: {
      hasAllowButton: boolean;
      hasDownloadText: boolean;
      modeText: string;
      noteText: string;
      afterFirstAnswer: boolean;
      checkRunning: boolean;
    }[] = [];
    let firstAnswered = false;
    let checkRunning = false;
    (globalThis as any).__n14States = states;
    (globalThis as any).__setN14CheckRunning = (v: boolean) => {
      checkRunning = v;
    };
    const record = () => {
      const text = panel.textContent ?? "";
      const buttons = [...panel.querySelectorAll("button")].map(
        (b) => b.textContent?.trim() ?? "",
      );
      const modeText =
        panel
          .querySelector("#similar-h")
          ?.parentElement?.querySelector("span.meta")?.textContent ?? "";
      const noteText = panel.querySelector("ol.similar + p")?.textContent ?? "";
      const hitsCount = panel.querySelectorAll("ol.similar li").length;
      if (modeText.includes("from the downloaded package") && hitsCount > 0) {
        firstAnswered = true;
        checkRunning = false;
      }
      states.push({
        hasAllowButton: buttons.includes("allow server search"),
        hasDownloadText: text.includes("Download a search package"),
        modeText,
        noteText,
        afterFirstAnswer: firstAnswered,
        checkRunning,
      });
    };
    record();
    const observer = new MutationObserver(record);
    observer.observe(panel, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  });

  await meaning.focus();
  for (const ch of "book") {
    await page.evaluate(() => (globalThis as any).__setN14CheckRunning(true));
    await page.keyboard.type(ch);
    await page.waitForTimeout(150);
  }
  await expect(
    nearby
      .locator("ol.similar")
      .getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();

  for (const ch of " paper") {
    await page.evaluate(() => (globalThis as any).__setN14CheckRunning(true));
    await page.keyboard.type(ch);
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(600);
  await expect(
    nearby
      .locator("ol.similar")
      .getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();

  const states = await page.evaluate(
    () =>
      (globalThis as any).__n14States as {
        hasAllowButton: boolean;
        hasDownloadText: boolean;
        modeText: string;
        noteText: string;
        afterFirstAnswer: boolean;
        checkRunning: boolean;
      }[],
  );
  expect(states.length).toBeGreaterThan(0);
  expect(states.some((s) => s.hasAllowButton)).toBe(false);
  expect(states.some((s) => s.hasDownloadText)).toBe(false);
  const afterFirst = states.filter((s) => s.afterFirstAnswer);
  expect(afterFirst.length).toBeGreaterThan(0);
  for (const s of afterFirst) {
    expect(s.modeText).toContain("from the downloaded package");
  }
  for (const s of states.filter((s) => s.checkRunning)) {
    expect(s.noteText).not.toContain("No close definitions found");
  }
  expect(watched.requests).toHaveLength(0);
});

test("N15: held local check offers server search after 5 seconds and keeps the server run when local answers arrive", async ({
  page,
}) => {
  test.setTimeout(60000);
  await downloadEnglishPackage(page);
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    (globalThis as any).heldNearby = held;
    (globalThis as any).holdNearbyActive = true;
    const NativeWorker = globalThis.Worker;
    globalThis.Worker = class extends NativeWorker {
      postMessage(message: any, ...options: unknown[]) {
        const send = () =>
          Reflect.apply(super.postMessage, this, [message, ...options]);
        if ((globalThis as any).holdNearbyActive && message.options?.nearby)
          held.push(send);
        else send();
      }
    };
  });
  const watched = watchSearches(page);

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const meaning = page.getByLabel("Meaning", { exact: true });
  await expect(nearby).toBeVisible();
  await meaning.fill("book");
  await page.waitForFunction(() => (globalThis as any).heldNearby.length > 0);

  // Within the first 4 seconds of the local check: no allow button.
  await page.waitForTimeout(3300);
  await expect(
    nearby.getByRole("button", { name: "allow server search", exact: true }),
  ).toHaveCount(0);

  // After 5 seconds: allow button and the slow note appear.
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible({ timeout: 3500 });
  await expect(nearby).toContainText(
    "The local search is slow. You can wait, or allow a search on this server.",
  );

  await allow.click();
  const dialog = page.getByRole("dialog", { name: "Search this server?" });
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  expect(watched.requests).toHaveLength(1);
  expect(watched.requests[0].q).toBe("book");
  const firstRow = nearby.locator("ol.similar li").first();
  await expect(firstRow).toBeVisible();

  const labelBefore = await nearby
    .getByText("searched this server", { exact: true })
    .elementHandle();
  const rowBefore = await firstRow.elementHandle();

  // Release held worker messages: server run stays, zero new requests, same DOM nodes.
  await page.evaluate(() => {
    (globalThis as any).holdNearbyActive = false;
    const held = (globalThis as any).heldNearby as (() => void)[];
    held.splice(0).forEach((release) => release());
  });
  await page.waitForTimeout(400);
  expect(watched.requests).toHaveLength(1);
  expect(
    await nearby
      .getByText("searched this server", { exact: true })
      .evaluate((el, prev) => el === prev, labelBefore),
  ).toBe(true);
  expect(await firstRow.evaluate((el, prev) => el === prev, rowBefore)).toBe(
    true,
  );

  // Change the word: local answer takes over with no server control.
  await meaning.fill("written volume");
  await expect(nearby).toContainText("by words, from the downloaded package");
  await expect(
    nearby
      .locator("ol.similar")
      .getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();
  await expect(
    nearby.getByRole("button", { name: /server search/i }),
  ).toHaveCount(0);
  expect(watched.requests).toHaveLength(1);
});

test("N16: releasing a slow local check without consent removes the button, shows local hits, and moves focus to #similar-h", async ({
  page,
}) => {
  test.setTimeout(60000);
  await downloadEnglishPackage(page);
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    (globalThis as any).heldNearby = held;
    (globalThis as any).holdNearbyActive = true;
    const NativeWorker = globalThis.Worker;
    globalThis.Worker = class extends NativeWorker {
      postMessage(message: any, ...options: unknown[]) {
        const send = () =>
          Reflect.apply(super.postMessage, this, [message, ...options]);
        if ((globalThis as any).holdNearbyActive && message.options?.nearby)
          held.push(send);
        else send();
      }
    };
  });
  const watched = watchSearches(page);

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page.getByLabel("Meaning", { exact: true }).fill("book");
  await page.waitForFunction(() => (globalThis as any).heldNearby.length > 0);

  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible({ timeout: 7000 });
  await expect(nearby).toContainText(
    "The local search is slow. You can wait, or allow a search on this server.",
  );

  await allow.focus();
  await expect(allow).toBeFocused();

  await page.evaluate(() => {
    (globalThis as any).holdNearbyActive = false;
    const held = (globalThis as any).heldNearby as (() => void)[];
    held.splice(0).forEach((release) => release());
  });

  await expect(allow).toHaveCount(0);
  await expect(nearby).not.toContainText("The local search is slow.");
  await expect(
    nearby
      .locator("ol.similar")
      .getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();
  expect(watched.requests).toHaveLength(0);
  expect(await page.evaluate(() => document.activeElement?.id ?? null)).toBe(
    "similar-h",
  );
});

test("T1 [F]: typed-word server check uses in-app dialog with accurate disclosure and sends no language parameter", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  const wordUrls: string[] = [];
  let nativeDialogs = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/v1/words/"))
      wordUrls.push(req.url());
  });
  page.on("dialog", (d) => {
    nativeDialogs += 1;
    void d.accept();
  });

  await page.goto("/new/meaning");
  const host = new URL(page.url()).host;
  await page.getByLabel("Lojban word", { exact: true }).fill("cukta");
  const panel = page.getByRole("region", { name: "Typed word", exact: true });
  const checkBtn = panel.getByRole("button", {
    name: "Check this word on the server",
    exact: true,
  });
  await expect(checkBtn).toBeVisible();
  await checkBtn.click();

  expect(nativeDialogs).toBe(0);
  const dialog = page.getByRole("dialog", {
    name: "Check this word on this server?",
  });
  await expect(dialog).toBeVisible({ timeout: 3000 });
  await expect(dialog).toContainText(`This asks ${host} for the word "cukta".`);
  await expect(dialog).toContainText(
    "The request sends this word. It does not send your meaning text or the definition language.",
  );
  await expect(dialog).toContainText(
    "The page then loads up to 100 definitions of the word from the server and shows those in English.",
  );
  expect(wordUrls).toHaveLength(0);

  await dialog.getByRole("button", { name: "Check", exact: true }).click();
  await expect(panel).toContainText("Already exists:");
  expect(wordUrls).toHaveLength(1);
  expect(new URL(wordUrls[0]).searchParams.has("language")).toBe(false);
  expect(new URL(wordUrls[0]).search).toBe("");
});

test("T2: typed-word dialog restores focus on Cancel and Escape and focuses typedStatus after Check", async ({
  page,
}) => {
  let releaseWord!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseWord = resolve;
  });
  let held = false;
  await page.route("**/api/v1/words/**", async (route) => {
    if (!held) {
      held = true;
      await gate;
    }
    await route.continue();
  });

  await page.goto("/new/meaning");
  await page.getByLabel("Lojban word", { exact: true }).fill("cukta");
  const panel = page.getByRole("region", { name: "Typed word", exact: true });
  const checkBtn = panel.getByRole("button", {
    name: "Check this word on the server",
    exact: true,
  });
  await expect(checkBtn).toBeVisible();

  await checkBtn.click();
  const dialog = page.getByRole("dialog", {
    name: "Check this word on this server?",
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(
    await page.evaluate(() => ({
      openDialogs: document.querySelectorAll("dialog").length,
      text: document.activeElement?.textContent?.trim() ?? null,
    })),
  ).toEqual({ openDialogs: 0, text: "Check this word on the server" });
  await expect(checkBtn).toBeFocused();

  await checkBtn.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  expect(
    await page.evaluate(() => ({
      openDialogs: document.querySelectorAll("dialog").length,
      text: document.activeElement?.textContent?.trim() ?? null,
    })),
  ).toEqual({ openDialogs: 0, text: "Check this word on the server" });
  await expect(checkBtn).toBeFocused();

  await checkBtn.click();
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    const steps: string[] = [];
    (globalThis as any).__t2FocusSteps = steps;
    document.addEventListener("focusin", (event) => {
      const el = event.target as HTMLElement | null;
      if (!el) return;
      if (el.closest("dialog") && el.textContent?.trim() === "Check") return;
      steps.push(
        el.getAttribute("aria-label") ||
          `${el.tagName}:${el.textContent?.trim().slice(0, 30) ?? ""}`,
      );
    });
  });
  await dialog.getByRole("button", { name: "Check", exact: true }).click();
  const activeRightAfter = await page.evaluate(() => ({
    openDialogs: document.querySelectorAll("dialog").length,
    tag: document.activeElement?.tagName ?? null,
    label: document.activeElement?.getAttribute("aria-label") ?? null,
    steps: ((globalThis as any).__t2FocusSteps as string[] | undefined) ?? [],
  }));
  expect(activeRightAfter.openDialogs).toBe(0);
  expect(activeRightAfter.tag).not.toBe("BODY");
  expect(activeRightAfter.label).toBe("Typed word");
  expect(activeRightAfter.steps).toEqual(["Typed word"]);
  await expect(panel).toBeFocused();

  releaseWord();
  await expect(panel).toContainText("Already exists:");
  await expect(panel).toBeFocused();
});

test("T3 [F]: failed typed-word check offers Check the server again and retries without another dialog", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  let nativeDialogs = 0;
  page.on("dialog", (d) => {
    nativeDialogs += 1;
    void d.accept();
  });
  let attempts = 0;
  await page.route("**/api/v1/words/**", async (route) => {
    attempts += 1;
    if (attempts === 1) {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          code: "internal",
          message: "Synthetic word lookup failure.",
          event: null,
          field: null,
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto("/new/meaning");
  await page.getByLabel("Lojban word", { exact: true }).fill("cukta");
  const panel = page.getByRole("region", { name: "Typed word", exact: true });
  await panel
    .getByRole("button", { name: "Check this word on the server", exact: true })
    .click();

  const dialog = page.getByRole("dialog", {
    name: "Check this word on this server?",
  });
  if (nativeDialogs === 0) {
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await dialog.getByRole("button", { name: "Check", exact: true }).click();
  }

  await expect(panel).toContainText(
    "The word could not be checked on this server:",
  );
  const retry = panel.getByRole("button", {
    name: "Check the server again",
    exact: true,
  });
  await expect(retry).toBeVisible({ timeout: 3000 });
  expect(nativeDialogs).toBe(0);

  await retry.click();
  expect(
    await page.evaluate(() => ({
      openDialogs: document.querySelectorAll("dialog[open]").length,
      tag: document.activeElement?.tagName ?? null,
      label: document.activeElement?.getAttribute("aria-label") ?? null,
    })),
  ).toEqual({ openDialogs: 0, tag: "DIV", label: "Typed word" });
  await expect(panel).toContainText("Already exists:");
  expect(attempts).toBe(2);
  expect(nativeDialogs).toBe(0);
});

test("L1 [F]: lujvo builder shows the missing-package note with a Settings link before anything is typed", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  await page.goto("/");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({ meaning: "a test compound", kind: "lujvo", step: 3 }),
    );
  });
  await page.goto("/new/lujvo");
  const main = page.locator("main");
  const note = main.locator("p.meta", {
    hasText:
      "No usable local package is available for word search here. Download one in Settings, or add a form as entered.",
  });
  await expect(note).toBeVisible({ timeout: 3000 });
  const link = note.getByRole("link", { name: "Settings", exact: true });
  await expect(link).toHaveAttribute("href", "/preferences");
});

test("L2 [F]: lujvo missing-package Settings link stays the same focused single DOM node during part lookup", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  await page.goto("/");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({ meaning: "a test compound", kind: "lujvo", step: 3 }),
    );
  });
  await page.goto("/new/lujvo");
  const main = page.locator("main");
  const link = main
    .locator("p.meta")
    .getByRole("link", { name: "Settings", exact: true });
  await expect(link).toBeVisible({ timeout: 3000 });
  await link.focus();
  await expect(link).toBeFocused();
  const before = await link.elementHandle();

  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>(
      'input[placeholder*="fu\'ivla"]',
    )!;
    input.value = "sance";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(400);
  await expect(
    page.getByRole("button", { name: "Add sance as entered" }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", { name: "Settings", exact: true }),
  ).toHaveCount(1);
  await expect(link).toBeFocused();
  expect(await link.evaluate((el, prev) => el === prev, before)).toBe(true);
});

test("S1 [F]: search.ts package notes and identity.ts backup note render links to Settings and Not delivered", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Chromium-only in spec 3.7");
  // 1. search.ts:374 (local search mode, no query, no saved package)
  await page.goto("/");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      definitionLanguage: "en",
      searchMode: "local",
    });
  });
  await page.goto("/search?lang=en");
  const emptyLocalNote = page.locator("main p", {
    hasText:
      "No downloaded search package for English. Searches use this server until one is downloaded in Settings.",
  });
  await expect(emptyLocalNote).toBeVisible();
  await expect(
    emptyLocalNote.getByRole("link", { name: "Settings", exact: true }),
  ).toHaveAttribute("href", "/preferences", { timeout: 3000 });

  // 2. search.ts:346 (saved package without known-word ordering view evidence)
  await downloadEnglishPackage(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const pkg: any = await store.get("packages", "en");
    delete pkg.search_view;
    for (const entry of pkg.entries) delete entry.search_status;
    await store.put("packages", "en", pkg);
  });
  await page.goto("/search?q=se&lang=en");
  const orderingNote = page.locator("main p.notice", {
    hasText:
      "Known-word ordering is unavailable for this package. Download a new package in Settings. Definitions comes first.",
  });
  await expect(orderingNote).toBeVisible();
  await expect(
    orderingNote.getByRole("link", { name: "Settings", exact: true }),
  ).toHaveAttribute("href", "/preferences", { timeout: 3000 });

  // 3. search.ts:700 (remote search TransportError)
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    await store.delete("packages", "en");
    await store.setPreferences({ searchMode: "remote" });
  });
  await page.route("**/api/v1/search*", (route) => route.abort());
  await page.goto("/search?q=book&lang=en");
  const offlineNote = page
    .locator("main .read-error p.notice", {
      hasText:
        "Download a search package in Settings to search without a connection.",
    })
    .first();
  await expect(offlineNote).toBeVisible();
  await expect(
    offlineNote.getByRole("link", { name: "Settings", exact: true }),
  ).toHaveAttribute("href", "/preferences", { timeout: 3000 });
  await page.unroute("**/api/v1/search*");

  // 4. identity.ts:514 (unlocked key view backup export note)
  await createIdentity(page);
  const identityNote = page.locator("main p.meta", {
    hasText:
      "A key backup contains no drafts or undelivered records. Export those from Settings and Not delivered.",
  });
  await expect(identityNote).toBeVisible();
  await expect(
    identityNote.getByRole("link", { name: "Settings", exact: true }),
  ).toHaveAttribute("href", "/preferences", { timeout: 3000 });
  await expect(
    identityNote.getByRole("link", { name: "Not delivered", exact: true }),
  ).toHaveAttribute("href", "/outbox", { timeout: 3000 });
});
