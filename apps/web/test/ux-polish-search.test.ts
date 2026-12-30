import { test, expect } from "@playwright/test";

test("local rows keep signed preview text literal and hide the unavailable status", async ({
  page,
}) => {
  // Signed text is shown literally. TeX, wiki quotes, Lojban apostrophes,
  // dollar amounts, and underscores all stay exactly as stored.
  const literal =
    "$z_1$, more than ``{ko}'' and ''ba'e'' with $5 to $10 at file_2.txt needle";
  await page.goto("/");
  await page.evaluate(async (plain_text) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("packages", "en", {
      version: 3,
      search_view: "jve1:" + "a".repeat(64),
      snapshot: "sha256:" + "d".repeat(64),
      entries: [
        {
          issuer: "ed25519:" + "a".repeat(64),
          notes: false,
          rafsi: [],
          attribution: null,
          rafsi_complete: true,
          search_status: "active",
          event: "jve1:" + "1".repeat(64),
          word: { language: "jbo", spelling: "broda" },
          language: "en",
          glosses: [{ language: "en", text: "needle", sense: null }],
          plain_text,
          classification: { kind: "gismu", selmaho: [] },
          body: null,
        },
      ],
    });
  }, literal);
  await page.goto("/search?q=needle&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results.locator("article")).toHaveCount(1);
  await expect(results.locator("article p.text")).toHaveText(literal);
  await expect(results.getByText("status: unavailable")).toHaveCount(0);
  // The score stays an accessible unavailable value, never a fake zero.
  await expect(
    results.getByRole("img", { name: "Score unavailable" }),
  ).toHaveCount(1);
});

test("a slow remote search shows its groups and Searching status", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/search?**", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/search?q=cukta&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results.getByText("Searching…").first()).toBeVisible();
  await expect(
    results.getByRole("heading", { name: "Lojban words" }),
  ).toBeVisible();
  release();
  await expect(results.locator("article").first()).toBeVisible();
});

test("a reorder after a slow search keeps focus on the clicked group status", async ({
  page,
}) => {
  // The groups are on the page while the first request waits. A known word
  // then moves Lojban words to the top. The reorder must not take focus
  // away from a status that the reader clicked during the wait.
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const snapshot = "sha256:" + "a".repeat(64);
  const view = "jve1:" + "b".repeat(64);
  const event = "jve1:" + "c".repeat(64);
  await page.route("**/api/v1/search?**", async (route) => {
    await held;
    const url = new URL(route.request().url());
    const lojban = url.searchParams.get("group") === "lojban";
    await route.fulfill({
      json: {
        snapshot,
        view,
        all_lojban: true,
        next: null,
        hits: lojban
          ? [
              {
                word: { language: "jbo", spelling: "klama" },
                word_id: "jvw1:" + "d".repeat(64),
                definitions: [event],
                match: "headword",
                preview: {
                  event,
                  word_kind: "gismu",
                  plain_text: "goes",
                  status: "active",
                },
              },
            ]
          : [],
      },
    });
  });
  await page.route("**/api/v1/words/**", (route) =>
    route.fulfill({
      status: 404,
      json: { code: "missing", message: "missing", event: null, field: null },
    }),
  );
  await page.route("**/api/v1/events/**", (route) =>
    route.fulfill({
      status: 404,
      json: { code: "missing", message: "missing", event: null, field: null },
    }),
  );
  await page.goto("/search?q=klama&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  const headings = results.locator("section.result-group h2");
  await expect(headings.first()).toHaveText("Definitions");
  const status = results
    .locator("section.result-group")
    .filter({ has: page.getByRole("heading", { name: "Definitions" }) })
    .locator(".count");
  await status.click();
  await expect(status).toBeFocused();
  release();
  await expect(headings.first()).toHaveText("Lojban words");
  await expect(results).toHaveAttribute("aria-busy", "false");
  await expect(status).toBeFocused();
});

test("a slow Settings load shows Loading instead of only the heading", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/manifest", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/preferences");
  await expect(page.getByText("Loading…", { exact: true })).toBeVisible();
  release();
  await expect(
    page.getByLabel("Definition language", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
});

test("remote rows keep a server status of unavailable", async ({ page }) => {
  // The server can report an unavailable status for a publication.
  // "Include retired results" then lists it with that status.
  const snapshot = "sha256:" + "a".repeat(64);
  const view = "jve1:" + "b".repeat(64);
  const hit = (index: number, status: string) => {
    const event = "jve1:" + index.toString(16).padStart(64, "0");
    return {
      word: { language: "jbo", spelling: `fixture-${status}` },
      word_id: "jvw1:" + index.toString(16).padStart(64, "0"),
      definitions: [event],
      match: "token",
      preview: {
        event,
        word_kind: "gismu",
        plain_text: `Preview ${status}`,
        status,
      },
    };
  };
  await page.route("**/api/v1/search?**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("group") === "lojban")
      return route.fulfill({ json: { snapshot, view, hits: [], next: null } });
    return route.fulfill({
      json: {
        snapshot,
        view,
        hits: [hit(1, "unavailable"), hit(2, "deprecated"), hit(3, "active")],
        next: null,
      },
    });
  });
  await page.route("**/api/v1/words/**", (route) =>
    route.fulfill({
      status: 503,
      json: {
        code: "resource_unavailable",
        message: "unavailable",
        event: null,
        field: null,
      },
    }),
  );
  await page.route("**/api/v1/events/**", (route) =>
    route.fulfill({
      status: 404,
      json: { code: "missing", message: "missing", event: null, field: null },
    }),
  );
  await page.goto("/search?q=fixture&lang=en&retired=1");
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results.locator("article")).toHaveCount(3);
  await expect(
    results.locator("article").filter({ hasText: "fixture-unavailable" }),
  ).toContainText("status: unavailable");
  await expect(
    results.locator("article").filter({ hasText: "fixture-deprecated" }),
  ).toContainText("Retired result");
  await expect(results.getByText(/^status: /)).toHaveCount(1);
});

test("a failed Settings storage read ends the Loading note", async ({
  page,
}) => {
  // Make every getAllKeys request on the packages store fail, as an
  // IndexedDB read error would.
  await page.addInitScript(() => {
    const original = IDBObjectStore.prototype.getAllKeys;
    IDBObjectStore.prototype.getAllKeys = function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["getAllKeys"]>
    ) {
      if (this.name !== "packages") return original.apply(this, args);
      const request = {
        error: new Error("Storage read failed in this test."),
        onsuccess: null as null | (() => void),
        onerror: null as null | (() => void),
      };
      setTimeout(() => request.onerror?.(), 0);
      return request as unknown as IDBRequest<IDBValidKey[]>;
    };
  });
  await page.goto("/preferences");
  await expect(
    page.getByText("Storage read failed in this test.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Loading…", { exact: true })).toHaveCount(0);
});

test("pagination labels use the same case", async ({ page }) => {
  const snapshot = "sha256:" + "a".repeat(64);
  const view = "jve1:" + "b".repeat(64);
  const hit = (index: number) => {
    const event = "jve1:" + index.toString(16).padStart(64, "0");
    return {
      word: { language: "jbo", spelling: `fixture-${index}` },
      word_id: "jvw1:" + index.toString(16).padStart(64, "0"),
      definitions: [event],
      match: "token",
      preview: {
        event,
        word_kind: "gismu",
        plain_text: `Preview ${index}`,
        status: "active",
      },
    };
  };
  await page.route("**/api/v1/search?**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("group") === "lojban")
      return route.fulfill({ json: { snapshot, view, hits: [], next: null } });
    const after = url.searchParams.get("after");
    return route.fulfill({
      json: {
        snapshot,
        view,
        hits: Array.from({ length: after ? 3 : 20 }, (_, index) =>
          hit(index + (after ? 21 : 1)),
        ),
        next: after ? null : "next-page",
      },
    });
  });
  await page.route("**/api/v1/words/**", (route) =>
    route.fulfill({
      status: 503,
      json: {
        code: "resource_unavailable",
        message: "unavailable",
        event: null,
        field: null,
      },
    }),
  );
  await page.route("**/api/v1/events/**", (route) =>
    route.fulfill({
      status: 404,
      json: { code: "missing", message: "missing", event: null, field: null },
    }),
  );
  await page.goto("/search?q=fixture&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results.locator("article")).toHaveCount(20);
  await expect(
    page.getByRole("button", { name: "Show more", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Show all", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "show all", exact: true }),
  ).toHaveCount(0);
});

test("language options use readable names, not raw tags", async ({ page }) => {
  const tags = [
    "art-ca",
    "en",
    "jbo",
    "tlh",
    "tpi",
    "tok",
    "en-simple",
    "fr-facile",
    "art-loglan",
    "art-picture",
    "art-guaspi",
    "test",
  ];
  await page.route("**/api/v1/manifest", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.packages = tags.map((language) => ({ ...json.packages[0], language }));
    await route.fulfill({ response, json });
  });
  await page.goto("/search?lang=en");
  const languages = page.getByRole("combobox", {
    name: "Definition language",
    exact: true,
  });
  await expect(languages.locator("option")).toHaveText([
    /^art[ -]/i,
    "Guaspi",
    "Loglan",
    "Picture language",
    "English",
    "Simple English",
    "Easy French",
    "Lojban",
    "Klingon",
    "Toki Pona",
    "Tok Pisin",
  ]);
  await page.goto("/preferences");
  await expect(
    page.getByLabel("Definition language", { exact: true }).locator("option"),
  ).toHaveText([
    /^art[ -]/i,
    "Guaspi",
    "Loglan",
    "Picture language",
    "English",
    "Simple English",
    "Easy French",
    "Lojban",
    "Klingon",
    "Toki Pona",
    "Tok Pisin",
  ]);
});

test("the rafsi page labels its pagination Show all", async ({ page }) => {
  const entries = Array.from({ length: 25 }, (_, index) => ({
    search_status: "active",
    event: "jve1:" + (index + 1).toString(16).padStart(64, "0"),
    word: { language: "jbo", spelling: "broda" },
    language: "en",
    glosses: [{ language: "en", text: "book", sense: null }],
    plain_text: `Definition ${index} is a book.`,
    classification: { kind: "gismu", selmaho: [] },
    body: null,
    issuer: "ed25519:" + "a".repeat(64),
    notes: false,
    rafsi: [`raf${index}`],
    rafsi_complete: true,
    attribution: null,
  }));
  await page.goto("/");
  await page.evaluate(async (entries) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("packages", "en", {
      search_view: "jve1:" + "a".repeat(64),
      snapshot: "sha256:" + "b".repeat(64),
      version: 3,
      entries,
    });
  }, entries);
  await Promise.all([
    page.route("**/api/v1/manifest*", (route) => route.abort()),
    page.route("**/api/v1/packages*", (route) => route.abort()),
    page.route("**/api/v1/package-parts*", (route) => route.abort()),
  ]);
  await page.goto(`/rafsi/${encodeURIComponent("raf*")}`);
  await expect(
    page.getByRole("button", { name: "Show all", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "show all", exact: true }),
  ).toHaveCount(0);
});
