import { deliver, Signatory, startCore } from "./retire-rig.ts";
import { wordId } from "../../../packages/core/src/index.ts";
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
  const rendered = await nearby.locator("ol.similar li").evaluateAll(rows =>
    rows.map(row => row.querySelector("a")!.textContent!.replace(/^Use /, "")),
  );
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
  // Other test files on the same server can add a match for one of the words.
  await expect(nearby.locator("ol.similar li").first()).toBeVisible();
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
  expect(beforeRetryCount).toBeGreaterThanOrEqual(3);
  expect(beforeRetryCount).toBeLessThanOrEqual(5);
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
  await expect(page.locator("dialog")).toHaveCount(0);
  await expect(allow).toBeFocused();
  expect(watched.requests).toHaveLength(0);

  await allow.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog")).toHaveCount(0);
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
      const look = () => {
        if (
          document.activeElement === document.body &&
          steps[steps.length - 1] !== "BODY"
        ) {
          steps.push("BODY");
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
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

  const similarHeading = page.locator("#similar-h");
  await expect(page.locator("dialog")).toHaveCount(0);
  await expect(similarHeading).toBeFocused();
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
    steps: ((globalThis as any).__n9FocusSteps as string[] | undefined) ?? [],
  }));

  expect(activeAfterRun.tag).not.toBe("BODY");
  expect(activeAfterRun.id).toBe("similar-h");
  expect(nativeDialogs).toBe(0);
  expect(activeAfterRun.steps).toEqual(["similar-h"]);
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
  await expect(page.locator("#similar-h")).toBeFocused();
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
  await expect(page.locator("dialog")).toHaveCount(0);
  await expect(checkBtn).toBeFocused();

  await checkBtn.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog")).toHaveCount(0);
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
  await expect(page.locator("dialog")).toHaveCount(0);
  await expect(panel).toBeFocused();
  const focusSteps = await page.evaluate(
    () => ((globalThis as any).__t2FocusSteps as string[] | undefined) ?? [],
  );
  expect(focusSteps).toEqual(["Typed word"]);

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
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(panel).toBeFocused();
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

  // 2. search.ts:700 (remote search TransportError)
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

test("N17a: holding Enter through repeats on allow server search keeps the dialog open with zero requests, and the next Enter confirms at once", async ({
  page,
}) => {
  const watched = watchSearches(page);
  await page.goto("/new/meaning");

  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page.getByLabel("Meaning", { exact: true }).fill("quiet book");
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible();
  await allow.focus();
  await expect(allow).toBeFocused();

  const searchDialog = page.getByRole("dialog", {
    name: "Search this server?",
  });
  await page.keyboard.down("Enter");
  await expect(searchDialog).toBeVisible();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.waitForTimeout(100);
  expect(watched.requests).toHaveLength(0);
  await expect(searchDialog).toBeVisible();
  await page.keyboard.up("Enter");
  await expect(searchDialog).toBeVisible();
  await expect(
    searchDialog.getByRole("button", { name: "Search", exact: true }),
  ).toBeFocused();
  expect(watched.requests).toHaveLength(0);

  // Author can still read and cancel with zero requests.
  await page.keyboard.press("Escape");
  await expect(searchDialog).toHaveCount(0);
  await expect(allow).toBeFocused();
  expect(watched.requests).toHaveLength(0);

  // Hold Enter through repeat again, release, then immediately press Enter once to confirm.
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(searchDialog).toBeVisible();
  expect(watched.requests).toHaveLength(0);
  await page.keyboard.press("Enter");
  await expect(searchDialog).toHaveCount(0);
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  expect(watched.requests).toHaveLength(2);
});

test("N17b: holding Enter through repeats on Check this word on the server keeps the dialog open with zero requests, and the next Enter confirms at once", async ({
  page,
}) => {
  const wordUrls: string[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/v1/words/"))
      wordUrls.push(req.url());
  });

  await page.goto("/new/meaning");
  await page.getByLabel("Lojban word", { exact: true }).fill("cukta");
  const typedPanel = page.getByRole("region", {
    name: "Typed word",
    exact: true,
  });
  const checkBtn = typedPanel.getByRole("button", {
    name: "Check this word on the server",
    exact: true,
  });
  await expect(checkBtn).toBeVisible();
  await checkBtn.focus();
  await expect(checkBtn).toBeFocused();

  const wordDialog = page.getByRole("dialog", {
    name: "Check this word on this server?",
  });
  await page.keyboard.down("Enter");
  await expect(wordDialog).toBeVisible();
  await page.keyboard.down("Enter");
  await page.waitForTimeout(100);
  expect(wordUrls).toHaveLength(0);
  await expect(wordDialog).toBeVisible();
  await page.keyboard.up("Enter");
  await expect(wordDialog).toBeVisible();
  await expect(
    wordDialog.getByRole("button", { name: "Check", exact: true }),
  ).toBeFocused();
  expect(wordUrls).toHaveLength(0);

  await page.keyboard.press("Escape");
  await expect(wordDialog).toHaveCount(0);
  await expect(checkBtn).toBeFocused();
  expect(wordUrls).toHaveLength(0);

  // Hold Enter through repeat again, release, then immediately press Enter once to confirm.
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(wordDialog).toBeVisible();
  expect(wordUrls).toHaveLength(0);
  await page.keyboard.press("Enter");
  await expect(wordDialog).toHaveCount(0);
  await expect(typedPanel).toContainText("Already exists:");
  expect(wordUrls).toHaveLength(1);
});

test("N18: element.click() on Cancel and on Search decides the dialog immediately", async ({
  page,
}) => {
  const watched = watchSearches(page);
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page.getByLabel("Meaning", { exact: true }).fill("quiet book");
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible();
  const searchDialog = page.getByRole("dialog", {
    name: "Search this server?",
  });

  await allow.click();
  await expect(searchDialog).toBeVisible();
  await searchDialog
    .getByRole("button", { name: "Cancel", exact: true })
    .evaluate((el: HTMLElement) => el.click());
  await expect(searchDialog).toHaveCount(0);
  await expect(allow).toBeFocused();
  expect(watched.requests).toHaveLength(0);

  await allow.click();
  await expect(searchDialog).toBeVisible();
  await searchDialog
    .getByRole("button", { name: "Search", exact: true })
    .evaluate((el: HTMLElement) => el.click());
  await expect(searchDialog).toHaveCount(0);
  await expect(nearby.locator("#similar-h")).toBeFocused();
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  expect(watched.requests).toHaveLength(2);
});

async function watchLiveAnnouncements(page: Page) {
  await page.evaluate(() => {
    const log: string[] = [];
    (globalThis as any).__liveLog = log;
    const seen = new WeakMap<Element, string>();
    const selector = '[aria-live], [role="status"], [role="alert"]';
    for (const el of document.querySelectorAll(selector)) {
      seen.set(el, (el.textContent ?? "").trim());
    }
    const scan = () => {
      for (const el of document.querySelectorAll(selector)) {
        const next = (el.textContent ?? "").trim();
        const prev = seen.get(el) ?? "";
        if (next !== prev) {
          seen.set(el, next);
          if (next) log.push(next);
        }
      }
    };
    const observer = new MutationObserver(scan);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  return {
    read: () => page.evaluate(() => [...((globalThis as any).__liveLog ?? [])]),
    clear: () =>
      page.evaluate(() => {
        const selector = '[aria-live], [role="status"], [role="alert"]';
        for (const el of document.querySelectorAll(selector)) {
          void el.textContent;
        }
        ((globalThis as any).__liveLog as string[]).length = 0;
      }),
  };
}

test("N19: nearby server search announces hits, zero hits, failed run, and retry outcomes once without moving focus, and stays silent on redraw, replaced run, and page change", async ({
  page,
}) => {
  let mode: "real" | "empty" | "fail" | "hold" = "real";
  let releaseHeld: (() => void) | null = null;
  let failCallIndex = 0;

  await page.route("**/api/v1/search", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    if (mode === "fail") {
      failCallIndex += 1;
      if (failCallIndex === 1) return route.continue();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          code: "internal",
          message: "Synthetic nearby failure.",
          event: null,
          field: null,
        }),
      });
    }
    if (mode === "empty") {
      const response = await route.fetch();
      const json = await response.json();
      return route.fulfill({
        response,
        body: JSON.stringify({ ...json, hits: [], next_cursor: null }),
      });
    }
    if (mode === "hold") {
      await new Promise<void>((resolve) => {
        releaseHeld = resolve;
      });
      return route.continue();
    }
    return route.continue();
  });

  await page.goto("/");
  await page.getByRole("link", { name: "Add a word" }).click();
  await expect(page).toHaveURL(/\/new\/meaning$/);
  const host = new URL(page.url()).host;
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const meaning = page.getByLabel("Meaning", { exact: true });
  const savedIndicator = page.locator("main").getByRole("status").last();
  await expect(nearby).toBeVisible();
  const live = await watchLiveAnnouncements(page);

  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });

  // 1. Run with hits
  mode = "real";
  await meaning.fill("written book");
  await expect(allow).toBeVisible();
  await expect(savedIndicator).toHaveText("Saved in this browser");
  await live.clear();
  await allow.click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  await expect(
    nearby
      .locator("ol.similar")
      .getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();
  await expect(nearby.locator("#similar-h")).toBeFocused();
  const shownWords = await nearby
    .locator("ol.similar li a.hw")
    .allInnerTexts();
  const hitAnnouncements = await live.read();

  // 2. Run with no hits
  mode = "empty";
  await meaning.fill("olive lakes");
  await expect(allow).toBeVisible();
  await expect(savedIndicator).toHaveText("Saved in this browser");
  await live.clear();
  await allow.click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  await expect(nearby.locator("#similar-h")).toBeFocused();
  const emptyAnnouncements = await live.read();

  // 3. Run that fails
  mode = "fail";
  failCallIndex = 0;
  await meaning.fill("olive forest");
  await expect(allow).toBeVisible();
  await expect(savedIndicator).toHaveText("Saved in this browser");
  await live.clear();
  await allow.click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  const retry = nearby.getByRole("button", {
    name: "retry server search",
    exact: true,
  });
  await expect(retry).toBeVisible();
  await expect(nearby.locator("#similar-h")).toBeFocused();
  const failAnnouncements = await live.read();

  // 4. Retry of the failed run
  mode = "empty";
  await live.clear();
  await retry.click();
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  await expect(nearby.locator("#similar-h")).toBeFocused();
  const retryAnnouncements = await live.read();

  // Verify all four runs together so the red run on 4517a2f5 records all four as [].
  expect({
    hitsRun: hitAnnouncements.length,
    emptyRun: emptyAnnouncements.length,
    failRun: failAnnouncements.length,
    retryRun: retryAnnouncements.length,
  }).toEqual({ hitsRun: 1, emptyRun: 1, failRun: 1, retryRun: 1 });
  expect(hitAnnouncements[0]).toContain(
    `${shownWords.length === 1 ? "1 close definition" : `${shownWords.length} close definitions`} found`,
  );
  expect(hitAnnouncements[0]).toContain(`Results from ${host}`);
  for (const w of shownWords) {
    expect(hitAnnouncements[0]).toContain(w);
  }
  expect(emptyAnnouncements).toEqual([
    `No close definitions found on ${host}. A new word is fine.`,
  ]);
  expect(failAnnouncements[0]).toContain("Synthetic nearby failure.");
  expect(failAnnouncements[0].toLowerCase()).toContain("retry server search");
  expect(retryAnnouncements).toEqual([
    `No close definitions found on ${host}. A new word is fine.`,
  ]);

  // 5. Redraw (same-key punctuation edit) announces nothing again.
  await live.clear();
  await page.evaluate(() => {
    const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
    box.value = "olive forest!";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(550);
  expect(
    (await live.read()).filter(
      (msg) => msg !== "Saving…" && msg !== "Saved in this browser",
    ),
  ).toEqual([]);

  // 6. Replaced run (abandoned by new-word edit while in flight) announces nothing.
  mode = "hold";
  await meaning.fill("blue bird");
  await expect(allow).toBeVisible();
  await expect(savedIndicator).toHaveText("Saved in this browser");
  await live.clear();
  await allow.click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  await expect.poll(() => releaseHeld !== null).toBe(true);
  await meaning.fill("green tree");
  await expect(allow).toBeVisible();
  await expect(savedIndicator).toHaveText("Saved in this browser");
  await live.clear();
  const releaseReplaced = releaseHeld as (() => void) | null;
  releaseHeld = null;
  releaseReplaced?.();
  await page.waitForTimeout(300);
  expect(await live.read()).toEqual([]);

  // 7. Page change while a run is in flight announces nothing from the left run.
  await live.clear();
  await allow.click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  await expect.poll(() => releaseHeld !== null).toBe(true);
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/\/$/);
  await expect(
    page.getByRole("heading", { name: "Search", level: 1 }),
  ).toBeFocused();
  const releaseAborted = releaseHeld as (() => void) | null;
  releaseHeld = null;
  releaseAborted?.();
  await page.waitForTimeout(300);
  expect(
    (await live.read()).filter(
      (msg) => msg !== "Type a word or a meaning to search.",
    ),
  ).toEqual([]);
});

test("N20: slow local check announces the server-search offer once without moving focus, and a late local answer after server search announces nothing", async ({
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

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const meaning = page.getByLabel("Meaning", { exact: true });
  const savedIndicator = page.locator("main").getByRole("status").last();
  await expect(nearby).toBeVisible();
  const live = await watchLiveAnnouncements(page);

  await meaning.focus();
  await meaning.fill("book");
  await page.waitForFunction(() => (globalThis as any).heldNearby.length > 0);
  await expect(savedIndicator).toHaveText("Saved in this browser");
  await live.clear();

  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(allow).toBeVisible({ timeout: 7000 });
  await expect(meaning).toBeFocused();
  expect(await live.read()).toEqual([
    "The local search is slow. You can wait, or allow a search on this server.",
  ]);

  // Same-key edit while slow offer is already shown does not repeat the slow announcement.
  await live.clear();
  await page.evaluate(() => {
    const box = document.querySelector<HTMLTextAreaElement>("textarea")!;
    box.value = "book!";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(550);
  expect(
    (await live.read()).filter(
      (msg) => msg !== "Saving…" && msg !== "Saved in this browser",
    ),
  ).toEqual([]);

  // Complete a server search, then release late local worker answers: zero announcements from late local answers.
  await live.clear();
  await allow.click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  await expect(
    nearby
      .locator("ol.similar")
      .getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();
  expect(await live.read()).toHaveLength(1);

  await live.clear();
  await page.evaluate(() => {
    (globalThis as any).holdNearbyActive = false;
    const held = (globalThis as any).heldNearby as (() => void)[];
    held.splice(0).forEach((release) => release());
  });
  await page.waitForTimeout(500);
  expect(await live.read()).toEqual([]);
});

test("N21: slow package read that ends with no package or a rejected package clears the waiting status unless a server run owns the panel", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    (globalThis as any).heldPackageReads = held;
    (globalThis as any).holdPackageReads = false;
    const origGet = IDBObjectStore.prototype.get;
    const onsuccessDesc = Object.getOwnPropertyDescriptor(
      IDBRequest.prototype,
      "onsuccess",
    )!;
    IDBObjectStore.prototype.get = function (key: any) {
      const req = origGet.call(this, key);
      if (this.name === "packages" && (globalThis as any).holdPackageReads) {
        let handler: ((ev: Event) => unknown) | null = null;
        Object.defineProperty(req, "onsuccess", {
          configurable: true,
          get: () => handler,
          set: (fn) => {
            handler = fn;
          },
        });
        onsuccessDesc.set!.call(req, (ev: Event) => {
          if ((globalThis as any).holdPackageReads) {
            held.push(() => {
              handler?.call(req, ev);
            });
          } else {
            handler?.call(req, ev);
          }
        });
      }
      return req;
    };
  });

  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  const nearbyNote = nearby.locator("ol.similar + p");
  const nearbyStatus = nearby.locator('[role="status"]');
  const meaning = page.getByLabel("Meaning", { exact: true });
  const allow = nearby.getByRole("button", {
    name: "allow server search",
    exact: true,
  });
  await expect(nearby).toBeVisible();

  const slowText =
    "The local search is slow. You can wait, or allow a search on this server.";
  const releaseReads = () =>
    page.evaluate(() => {
      (globalThis as any).holdPackageReads = false;
      const held = (globalThis as any).heldPackageReads as (() => void)[];
      held.splice(0).forEach((release) => release());
    });

  // 1. Slow package read that ends with no package
  await meaning.fill("book");
  await expect(nearby).toContainText("no local package");
  await page.evaluate(() => {
    (globalThis as any).holdPackageReads = true;
  });
  await page.getByLabel("Language", { exact: true }).selectOption("other");
  await page.getByLabel("Other language tag", { exact: true }).fill("fr");
  await expect(allow).toHaveCount(0);
  await page.waitForFunction(
    () => (globalThis as any).heldPackageReads.length > 0,
  );
  await expect(allow).toBeVisible({ timeout: 7000 });
  await expect(nearbyStatus).toHaveText(slowText);
  await releaseReads();
  await expect(nearby).toContainText("no local package");
  await expect(nearbyNote).not.toContainText("The local search is slow.");
  const afterMissing = await nearbyStatus.textContent();

  // 2. Slow package read that ends with a rejected saved package
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const openReq = indexedDB.open("jbovlacku");
        openReq.onerror = () => reject(openReq.error);
        openReq.onsuccess = () => {
          const db = openReq.result;
          const tx = db.transaction(["packages"], "readwrite");
          tx.objectStore("packages").put({ broken: true }, "de");
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
  await page.evaluate(() => {
    (globalThis as any).holdPackageReads = true;
  });
  await page.getByLabel("Other language tag", { exact: true }).fill("de");
  await expect(allow).toHaveCount(0);
  await page.waitForFunction(
    () => (globalThis as any).heldPackageReads.length > 0,
  );
  await expect(nearbyStatus).toHaveText(slowText, { timeout: 7000 });
  await releaseReads();
  await expect(nearby).toContainText("saved package is invalid");
  await expect(nearbyNote).not.toContainText("The local search is slow.");
  const afterRejected = await nearbyStatus.textContent();

  // 3. Slow package read that finishes after a server search preserves the server announcement
  await page.evaluate(() => {
    (globalThis as any).holdPackageReads = true;
  });
  await page.getByLabel("Language", { exact: true }).selectOption("en");
  await page.waitForFunction(
    () => (globalThis as any).heldPackageReads.length > 0,
  );
  await expect(allow).toBeVisible({ timeout: 7000 });
  await allow.click();
  await page
    .getByRole("dialog", { name: "Search this server?" })
    .getByRole("button", { name: "Search", exact: true })
    .click();
  await expect(
    nearby.getByText("searched this server", { exact: true }),
  ).toBeVisible();
  const serverAnnouncement = await nearbyStatus.textContent();
  expect(serverAnnouncement).toContain("Results from");
  await releaseReads();
  await page.waitForTimeout(200);
  expect(await nearbyStatus.textContent()).toBe(serverAnnouncement);

  expect({ afterMissing, afterRejected }).toEqual({
    afterMissing: "",
    afterRejected: "",
  });
});

test("a typed conversion uses one private check and edits the original place", async ({ page }) => {
  await page.goto("/new/meaning");
  const requests: string[] = [];
  page.on("request", r => {
    if (r.url().includes("/api/v1/words/")) requests.push(r.url());
  });
  await page.getByLabel("Lojban word", { exact: true }).fill("selcku");
  const panel = page.getByRole("region", { name: "Typed word" });
  await panel.getByText("Check this word on the server").click();
  expect(requests).toEqual([]);
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await expect(panel.getByText("Use se cukta", { exact: true }).first()).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).not.toContain("selcku");
  const offer = panel.locator(".actions").filter({ hasText: "Use se cukta" }).first();
  await offer.getByText("Edit base places").click();
  await page.getByRole("button", { name: /Keep my draft and start a revision/ }).click();
  const source = page.locator("#conversion-source");
  await expect(source).toContainText("uses place 2");
  await expect(page.getByLabel("Description for place 2", { exact: true }).first()).toBeFocused();

  const headword = page.getByLabel("Headword", { exact: true });
  await headword.fill("klama");
  await expect(page.locator("main").getByRole("status").last()).toHaveText("Saved in this browser");
  await page.reload();
  await expect(headword).toHaveValue("klama");
  await expect(source).toHaveText("The conversion you chose uses place 2 of the original definition.");
  await expect(page.getByRole("region", { name: "Rendered definition" }))
    .toContainText("Earlier judgments stay with the conversion you came from.");
});

test("nearby conversion offers the base revision after consent", async ({ page }) => {
  await page.goto("/new/meaning");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await page.getByLabel("Meaning", { exact: true }).fill("selcku");
  await nearby.getByText("allow server search", { exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Search", exact: true }).click();
  const row = nearby.locator("li").filter({ hasText: "Use se cukta" });
  await expect(row.getByRole("button", { name: /Endorse|Oppose/ })).toHaveCount(0);
  await expect(row.getByText("Edit base places")).toHaveAttribute("href", /focus_place=2/);
  await expect(row).not.toContainText("Revise this one");
  await expect(row).not.toContainText("Add a definition");
  await row.getByText("Use se cukta").click();
  await expect(page.locator("h1")).toHaveText("se cukta");
});

test("a saved package checks a typed phrase without sending it", async ({ page }) => {
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText("The English search package is saved in this browser.");
  await page.goto("/new/meaning");
  const sent: string[] = [];
  page.on("request", r => { if (/\/api\/v1\/(words|search)/.test(r.url())) sent.push(r.url()); });
  const field = page.getByLabel("Lojban word", { exact: true });
  await field.fill("se cukta");
  await expect(page.getByText("Use se cukta", { exact: true })).toBeVisible();
  await expect(field).toHaveValue("se cukta");
  await field.fill("selcku");
  await expect(page.getByText(/Only the server can check/)).toBeVisible();
  await expect(page.getByText("Use se cukta", { exact: true })).toHaveCount(0);
  await page.getByLabel("Meaning", { exact: true }).fill("selcukta");
  const nearby = page.getByRole("region", { name: "Close in meaning" });
  await expect(nearby.getByText("Use se cukta")).toBeVisible();
  await expect(nearby.getByText("Edit base places")).toHaveAttribute("href", /revise=jve1%3A.*focus_place=2/);
  expect(sent).toEqual([]);
});

test("an old conversion check never replaces the new typed word", async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>(done => release = done);
  await page.route("**/api/v1/words/**", async route => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await page.goto("/new/meaning");
  const field = page.getByLabel("Lojban word", { exact: true });
  await field.fill("se cukta");
  await page.getByText("Check this word on the server").click();
  const started = page.waitForRequest("**/api/v1/words/**");
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await started;
  await field.fill("du");
  const finished = page.waitForResponse("**/api/v1/words/**");
  release();
  await finished;
  await expect(field).toHaveValue("du");
  await expect(page.getByText("Use se cukta", { exact: true })).toHaveCount(0);
});

test("a failed check or an excluded base leaves separate writing available", async ({ page }) => {
  await page.goto("/new/meaning");
  const panel = page.getByRole("region", { name: "Typed word" });
  let state = "offline";
  await page.route("**/api/v1/words/**", async route => {
    if (state === "offline") return route.abort();
    const word = await (await route.fetch()).json();
    for (const status of word.virtual_statuses) status.eligibility = state;
    await route.fulfill({ json: { ...word, scores: [], layers: [] } });
  });
  for (state of ["offline", "inactive", "unavailable"]) {
    await page.getByLabel("Lojban word", { exact: true }).fill(state === "inactive" ? "selcukta" : "se cukta");
    await panel.getByText("Check this word on the server").click();
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(panel).toContainText(state === "offline" ? "could not be checked" :
      state === "inactive" ? "retired base" : "no active conversion");
    await expect(panel.getByText("Edit base places")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New word", exact: true })).toBeEnabled();
  }
});

test("a base in another language leaves the typed spelling for a separate meaning", async ({ page }) => {
  await page.goto("/new/meaning");
  await page.getByLabel("Language", { exact: true }).selectOption("other");
  await page.getByLabel("Other language tag", { exact: true }).fill("fr");
  await page.getByLabel("Lojban word", { exact: true }).fill("selcukta");
  const panel = page.getByRole("region", { name: "Typed word" });
  await panel.getByText("Check this word on the server").click();
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await expect(panel).toContainText("This definition is in English.");
  await panel.getByRole("button", { name: "Write a different meaning for selcukta" }).click();
  await expect(page).toHaveURL(/\/new\/type$/);
});

function threePlaces(spelling: string, language: string, gloss: string) {
  const word = { language: "jbo" as const, spelling };
  return new Signatory().sign({
    kind: "definition.publish", word: wordId(word), language, parents: [], origin: "native",
  }, {
    word, language, text: [[1, " relates to ", 2, " via ", 3, "."]],
    frame: { role: "predicate", arity: { mode: "fixed", count: 3 }, places: [
      { index: 1 }, { index: 2 }, { index: 3, glosses: [{ language, text: gloss }] },
    ] },
    classification: { kind: spelling.includes(" zei ") ? "lujvo" : "other" },
    license: { expression: "CC0-1.0" },
  });
}

test("conversion fallback reaches the French revision from French search", async ({ page, browserName }) => {
  await startCore();
  const base = browserName === "chromium" ? "se klama" : "se pilno";
  const french = threePlaces(base, "fr", "cachette");
  await deliver(page, threePlaces(base, "en", "hiding place"), french);
  await page.goto("/search?lang=fr&q=cachette");
  await page.locator("article.hit").filter({ hasText: "Made from a definition of " + base }).locator(".hw").click();
  await page.getByRole("link", { name: "Check the definitions of " + base }).click();
  const link = page.locator("#place-conversions a").filter({ hasText: "te " + base });
  await expect(link).toBeVisible();
  expect(new URL(await link.evaluate(a => (a as HTMLAnchorElement).href)).searchParams.get("base")).toBe(french.envelope.id);
});

test("conversion offers choose one revision per base ID in the draft language", async ({ page, browserName }) => {
  await startCore();
  const base = browserName === "chromium" ? "djan zei ctuca" : "djan zei klama";
  const accented = base.replace("djan", "dján");
  const english = threePlaces(base, "en", "seller");
  await deliver(page, english, threePlaces(accented, "fr", "vendeur"));
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText("The English search package is saved in this browser.");
  await page.goto("/new/meaning");
  const panel = page.getByRole("region", { name: "Typed word" });
  await page.getByLabel("Lojban word", { exact: true }).fill("te " + accented);
  const check = async () => {
    await expect(panel.getByText("Use te " + base, { exact: true }).first()).toBeVisible();
    await expect.soft(panel.getByText("Edit base places")).toHaveAttribute("href",
      "/new/editor?revise=" + encodeURIComponent(english.envelope.id) + "&focus_place=3");
  };
  await check();
  await panel.getByText("Check this word on the server").click();
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await expect(panel).toContainText("The server lists no definition");
  await check();
});
