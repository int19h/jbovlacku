import { randomBytes } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { corePath, fixture } from "./helpers.ts";
import { deliver, Signatory, startCore } from "./retire-rig.ts";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const group = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });

async function setSignedViewInTab(
  other: Page,
  watched: Page,
  view: string | null,
) {
  await other.goto("/trust");
  if (view) {
    await other
      .getByLabel("Signed view event ID", { exact: true })
      .fill(view);
    await other
      .getByRole("button", { name: "Use this view", exact: true })
      .click();
    await expect(other.locator("main")).toContainText(
      `Signed view in use: ${view}`,
    );
  } else {
    await other
      .getByRole("button", {
        name: "Back to the server's view",
        exact: true,
      })
      .click();
    await expect(other.locator("main")).toContainText(
      "Selected by this server",
    );
  }
  await expect
    .poll(() =>
      watched.evaluate(async () =>
        (await import(String("/src/data/api.ts"))).getPreferredView(),
      ),
    )
    .toBe(view);
}

async function setViewModeInTab(
  other: Page,
  watched: Page,
  mode: "personal" | "site",
) {
  await other.goto("/trust");
  const label =
    mode === "personal" ? "Mine: site view + my choices" : "Site view only";
  await other.getByLabel(label, { exact: true }).check();
  await expect(other.getByRole("link", { name: /^Trust:/ })).toHaveText(
    mode === "personal" ? "Trust: personal view" : "Trust: site view",
  );
  await expect(watched.getByRole("link", { name: /^Trust:/ })).toHaveText(
    mode === "personal" ? "Trust: personal view" : "Trust: site view",
  );
}

function uniquePrefix() {
  const letters = "bcdfgjklmnprstvxz";
  return (
    "aa" +
    Array.from(
      randomBytes(6),
      (byte) => letters[byte % letters.length],
    ).join("")
  );
}

async function seedExtraWords(page: Page, prefix: string, count: number) {
  await startCore();
  const writer = new Signatory();
  const events = Array.from({ length: count }, (_, index) =>
    writer.define(`${prefix}${"ba".repeat(index + 1)}bo`, "Synthetic record"),
  );
  await deliver(page, ...events);
}

async function meaningService(page: Page, count: number) {
  await page.goto("/");
  const records = await page.evaluate(
    async ({ corePath, count }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const seed = new Uint8Array(32).fill(71);
      return Array.from({ length: count }, (_, index) => {
        const word = { language: "jbo", spelling: `valsi${index}` };
        const record = core.createEvent(
          seed,
          [],
          (index + 1).toString(16).padStart(32, "0"),
          {
            kind: "definition.publish",
            word: core.wordId(word),
            language: "en",
            parents: [],
            origin: "native",
          },
          {
            word,
            language: "en",
            text: [[`Synthetic meaning definition ${index}.`]],
            classification: { kind: "other" },
            license: { expression: "CC0-1.0" },
          },
        );
        return { ...record, word: core.wordId(word) };
      });
    },
    { corePath, count },
  );
  const state = {
    provider: "Synthetic Embedding Provider",
    profile: "sha256:" + "d".repeat(64),
    calls: [] as { view: string; snapshot: string; query: string }[],
    failSemantic: false,
    failIndices: [] as number[],
    holdSemantic: null as null | (() => Promise<void>),
    onSemanticCall: null as null | ((view: string) => void),
  };
  await page.route("**/api/v1/capabilities", async (route) => {
    const response = await route.fetch();
    const caps = await response.json();
    caps.features.semantic_search = true;
    caps.features.assistance = false;
    caps.assistance_profiles = [];
    caps.embedding_profiles = [state.profile];
    await route.fulfill({ json: caps });
  });
  await page.route("**/api/v1/embedding-profiles**", async (route) => {
    await route.fulfill({
      json: {
        profiles: [
          {
            id: state.profile,
            label: state.provider,
            query_available: true,
            indexed: count,
            eligible: count,
            pending: 0,
            limitations: [],
          },
        ],
      },
    });
  });
  await page.route("**/api/v1/search/semantic", async (route) => {
    const body = route.request().postDataJSON();
    state.calls.push({
      view: body.view,
      snapshot: body.snapshot,
      query: body.query,
    });
    state.onSemanticCall?.(body.view);
    if (state.holdSemantic) await state.holdSemantic();
    if (state.failSemantic) {
      return route.fulfill({
        status: 503,
        json: {
          code: "semantic_unavailable",
          message: "Synthetic meaning failure.",
          event: null,
          field: null,
        },
      });
    }
    const shun = fixture().views.shun;
    // Return fewer hits under the shun view so the two answers are distinct.
    const selected = body.view === shun ? records.slice(0, 3) : records;
    return route.fulfill({
      json: {
        snapshot: body.snapshot,
        view: body.view,
        profile: body.profile,
        query_hash: "sha256:" + "e".repeat(64),
        hits: selected.map((record, index) => ({
          event: record.envelope.id,
          word: record.word,
          distance: 0.1 + index * 0.01,
          position: index + 1,
          definition_count: 1,
        })),
        coverage: {
          indexed: selected.length,
          eligible: selected.length,
          pending: 0,
          failed: 0,
        },
      },
    });
  });
  const byEvent = new Map(records.map((record, index) => [record.envelope.id, { record, index }]));
  const byBody = new Map(
    records.map((record) => [record.envelope.header.content.hash, record.body]),
  );
  await page.route("**/api/v1/events/**", (route) => {
    const id = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").pop() ?? "",
    );
    const match = byEvent.get(id);
    if (!match) return route.fallback();
    if (state.failIndices.includes(match.index)) {
      return route.fulfill({
        status: 503,
        json: {
          code: "unavailable",
          message: "Synthetic definition busy.",
          event: null,
          field: null,
        },
      });
    }
    return route.fulfill({ json: match.record.envelope });
  });
  await page.route("**/api/v1/bodies/**", (route) => {
    const hash = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").pop() ?? "",
    );
    const body = byBody.get(hash);
    if (!body) return route.fallback();
    return route.fulfill({ json: body });
  });
  return state;
}

test("remote search keeps its starting view on Show more, reruns on Back, and updates with the present choice", async ({
  page,
  context,
}) => {
  const f = fixture();
  const shun = f.views.shun;
  const second = await context.newPage();
  try {
    await page.goto("/about");
    const prefix = uniquePrefix();
    await seedExtraWords(page, prefix, 22);
    const query = encodeURIComponent(`/^(${prefix}|ckusro)/`);
    const url = `/search?q=${query}&lang=en`;
    const calls: { view: string | null; after: boolean; q: string | null }[] =
      [];
    page.on("request", (req) => {
      const parsed = new URL(req.url());
      if (parsed.pathname === "/api/v1/search") {
        calls.push({
          view: parsed.searchParams.get("view"),
          after: parsed.searchParams.has("after"),
          q: parsed.searchParams.get("q"),
        });
      }
    });

    await page.goto(url);
    const words = group(page, "Lojban words");
    await expect(words.locator("article")).toHaveCount(20);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    // Switch to the shun view in another tab before expanding the open search.
    await setSignedViewInTab(second, page, shun);
    await words.getByRole("button", { name: "Show more", exact: true }).click();
    await expect(words.locator("article")).toHaveCount(23);
    const expandedWords = await words.locator(".hw").allTextContents();
    expect(new Set(expandedWords).size).toBe(23);
    expect(expandedWords).toContain("ckusro");
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    // Open a word and go Back: Back must rerun with the shun view, not restore old hits.
    await words.locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    const beforeBack = calls.length;
    await page.goBack();
    await expect(words.locator("article")).toHaveCount(20);
    expect(calls.length).toBeGreaterThan(beforeBack);
    expect(calls.at(-1)?.view).toBe(shun);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: shun, view: shun });

    // Switch back to the server's view in another tab before expanding the shun search.
    await setSignedViewInTab(second, page, null);
    await words.getByRole("button", { name: "Show more", exact: true }).click();
    await expect(words.locator("article")).toHaveCount(22);
    const shunWords = await words.locator(".hw").allTextContents();
    expect(new Set(shunWords).size).toBe(22);
    expect(shunWords).not.toContain("ckusro");
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: shun, view: shun });

    // Open a word and go Back: Back must rerun with the server's view.
    await words.locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    const beforeBackToServer = calls.length;
    await page.goBack();
    await expect(words.locator("article")).toHaveCount(20);
    expect(calls.length).toBeGreaterThan(beforeBackToServer);
    expect(calls.at(-1)?.view).toBeNull();
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    // Submitting new search text uses the present choice.
    await setSignedViewInTab(second, page, shun);
    const searchInput = page.getByLabel("Search words and meanings", {
      exact: true,
    });
    await searchInput.fill("cukta");
    await searchInput.press("Enter");
    await expect(words.locator(".hw")).toHaveText(["cukta"]);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: shun, view: shun });

    // "Update this page" after a snapshot expiry starts a new search with the present choice.
    await setSignedViewInTab(second, page, null);
    await page.goto(url);
    await expect(words.locator("article")).toHaveCount(20);
    await page.route(/\/api\/v1\/search\?.*[?&]after=/, (route) =>
      route.fulfill({
        status: 410,
        json: {
          code: "snapshot_expired",
          message: "The snapshot has expired.",
          event: null,
          field: null,
        },
      }),
    );
    await words.getByRole("button", { name: "Show more", exact: true }).click();
    const updateButton = page.getByRole("button", {
      name: "Update this page",
      exact: true,
    });
    await expect(updateButton).toBeVisible();
    await setSignedViewInTab(second, page, shun);
    await page.unroute(/\/api\/v1\/search\?.*[?&]after=/);
    const beforeUpdate = calls.length;
    await updateButton.click();
    await expect
      .poll(() => calls.slice(beforeUpdate).some((c) => c.view === shun))
      .toBe(true);
    await expect(words.locator("article")).toHaveCount(20);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: shun, view: shun });
  } finally {
    await second.close();
  }
});

test("local download search keeps one order on Show more and reruns on Back after a view change", async ({
  page,
  context,
}) => {
  const f = fixture();
  const shun = f.views.shun;
  const second = await context.newPage();
  try {
    await page.goto("/");
    await page.evaluate(
      async ({ view, issuer }) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const store = new LocalStore();
        await store.setPreferences({ searchMode: "local" });
        const entries = Array.from({ length: 27 }, (_, index) => ({
          event: "jve1:" + (index + 1).toString(16).padStart(64, "0"),
          word: { language: "jbo", spelling: "se".repeat(index + 1) + "bo" },
          language: "en",
          glosses: [],
          plain_text: "Synthetic local record",
          classification: { kind: "cmavo", selmaho: [] },
          body: null,
          issuer,
          notes: false,
          rafsi: [],
          rafsi_complete: true,
          attribution: null,
          search_status: {
            view,
            status: index === 0 ? "retired" : "active",
          },
        }));
        await store.put("packages", "en", {
          snapshot: "sha256:" + "a".repeat(64),
          version: 2,
          entries,
        });
      },
      { view: f.view, issuer: f.identities.author },
    );

    await page.goto("/search?q=se*&lang=en");
    const words = group(page, "Lojban words");
    await expect(words.locator("article")).toHaveCount(20);
    await expect(
      page.getByText(
        "This package cannot tell you which definitions are retired in this view.",
        { exact: false },
      ),
    ).toHaveCount(0);

    // Switch to the shun view in another tab before expanding the local search.
    await setSignedViewInTab(second, page, shun);
    await words.getByRole("button", { name: "Show more", exact: true }).click();
    await expect(words.locator("article")).toHaveCount(26);
    const expanded = await words.locator(".hw").allTextContents();
    expect(new Set(expanded).size).toBe(26);
    expect(expanded).not.toContain("sebo");
    expect(
      await page.evaluate(() => history.state?.dictionarySearch?.choice),
    ).toBeNull();

    // Open a word and go Back: Back must start a fresh local search under the shun view.
    await words.locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    await page.goBack();
    await expect(words.locator("article")).toHaveCount(20);
    await expect(
      page.getByText(
        "This package cannot tell you which definitions are retired in this view.",
        { exact: false },
      ),
    ).toBeVisible();
    expect(
      await page.evaluate(() => history.state?.dictionarySearch?.choice),
    ).toBe(shun);
    await words.getByRole("button", { name: "Show more", exact: true }).click();
    await expect(words.locator("article")).toHaveCount(27);
    const afterBack = await words.locator(".hw").allTextContents();
    expect(new Set(afterBack).size).toBe(27);
    expect(afterBack).toContain("sebo");
  } finally {
    await second.close();
  }
});

test("meaning search keeps its starting choice across Show more, row retry, late answers, and Try again", async ({
  page,
  context,
}) => {
  const f = fixture();
  const shun = f.views.shun;
  const second = await context.newPage();
  try {
    const state = await meaningService(page, 25);

    // 1. Row retry and Show more keep the initial choice; Back reruns under the new choice.
    state.failIndices = [1];
    await page.goto("/search?q=book&lang=en");
    const meaning = group(page, "Similar in meaning");
    await meaning
      .getByRole("button", { name: "Allow meaning search" })
      .click();
    await expect(meaning.locator("article")).toHaveCount(19);
    const retryRow = meaning.getByRole("button", {
      name: "Retry reading",
      exact: true,
    });
    await expect(retryRow).toHaveCount(1);

    await setSignedViewInTab(second, page, shun);
    state.failIndices = [];
    await retryRow.click();
    await expect(meaning.locator("article")).toHaveCount(20);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionaryMeaning?.choice,
        view: history.state?.dictionaryMeaning?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    await meaning
      .getByRole("button", { name: "Show more", exact: true })
      .click();
    await expect(meaning.locator("article")).toHaveCount(25);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionaryMeaning?.choice,
        view: history.state?.dictionaryMeaning?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    const callsBeforeBack1 = state.calls.length;
    await group(page, "Definitions").locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    await page.goBack();
    await expect(meaning.locator("article")).toHaveCount(3);
    expect(state.calls.length).toBe(callsBeforeBack1 + 1);
    expect(state.calls.at(-1)?.view).toBe(shun);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionaryMeaning?.choice,
        view: history.state?.dictionaryMeaning?.view,
      })),
    ).toEqual({ choice: shun, view: shun });

    // 2. A late meaning answer belongs to the choice that started it.
    await setSignedViewInTab(second, page, null);
    let releaseLate!: () => void;
    let sawLateCall!: () => void;
    const lateStarted = new Promise<void>((resolve) => {
      sawLateCall = resolve;
    });
    state.onSemanticCall = () => sawLateCall();
    state.holdSemantic = () =>
      new Promise<void>((resolve) => {
        releaseLate = resolve;
      });
    await page.goto("/search?q=book&lang=en");
    await lateStarted;
    state.onSemanticCall = null;
    state.holdSemantic = null;
    await setSignedViewInTab(second, page, shun);
    releaseLate();
    await expect(meaning.locator("article")).toHaveCount(20);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionaryMeaning?.choice,
        view: history.state?.dictionaryMeaning?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    const callsBeforeBack2 = state.calls.length;
    await group(page, "Definitions").locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    await page.goBack();
    await expect(meaning.locator("article")).toHaveCount(3);
    expect(state.calls.length).toBe(callsBeforeBack2 + 1);
    expect(state.calls.at(-1)?.view).toBe(shun);

    // 3. "Try meaning search again" uses the search that started it, and Back reruns with the new choice.
    await setSignedViewInTab(second, page, null);
    state.failSemantic = true;
    await page.goto("/search?q=book&lang=en");
    const tryAgain = meaning.getByRole("button", {
      name: "Try meaning search again",
      exact: true,
    });
    await expect(tryAgain).toBeVisible();
    await setSignedViewInTab(second, page, shun);
    state.failSemantic = false;
    const callsBeforeRetry = state.calls.length;
    await tryAgain.click();
    await expect(meaning.locator("article")).toHaveCount(20);
    expect(state.calls.length).toBe(callsBeforeRetry + 1);
    expect(state.calls.at(-1)?.view).toBe(f.view);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionaryMeaning?.choice,
        view: history.state?.dictionaryMeaning?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    const callsBeforeBack3 = state.calls.length;
    await group(page, "Definitions").locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    await page.goBack();
    await expect(meaning.locator("article")).toHaveCount(3);
    expect(state.calls.length).toBe(callsBeforeBack3 + 1);
    expect(state.calls.at(-1)?.view).toBe(shun);
  } finally {
    await second.close();
  }
});

test("personal view keeps its starting choice on Show more and uses the new choice on Back", async ({
  page,
  context,
}) => {
  const f = fixture();
  const shun = f.views.shun;
  const second = await context.newPage();
  try {
    await page.goto("/about");
    const prefix = uniquePrefix();
    await seedExtraWords(page, prefix, 22);
    await setViewModeInTab(second, page, "personal");

    const wordCalls: { view: string | null; inputs: boolean }[] = [];
    const searchCalls: { view: string | null; after: boolean }[] = [];
    page.on("request", (req) => {
      const parsed = new URL(req.url());
      if (parsed.pathname === "/api/v1/search") {
        searchCalls.push({
          view: parsed.searchParams.get("view"),
          after: parsed.searchParams.has("after"),
        });
      } else if (parsed.pathname.startsWith("/api/v1/words/")) {
        wordCalls.push({
          view: parsed.searchParams.get("view"),
          inputs: parsed.searchParams.get("inputs") === "1",
        });
      }
    });

    const query = encodeURIComponent(`/^(${prefix}|ckusro)/`);
    await page.goto(`/search?q=${query}&lang=en`);
    const words = group(page, "Lojban words");
    await expect(words.locator("article")).toHaveCount(20);
    await expect.poll(() => wordCalls.length).toBeGreaterThanOrEqual(20);
    expect(wordCalls.every((c) => c.view === f.view && c.inputs)).toBe(true);

    // Switch to the shun view in another tab while keeping the personal view.
    await setSignedViewInTab(second, page, shun);
    const wordsBeforeExpand = wordCalls.length;
    await words.getByRole("button", { name: "Show more", exact: true }).click();
    await expect(words.locator("article")).toHaveCount(23);
    await expect
      .poll(() => wordCalls.length)
      .toBeGreaterThanOrEqual(wordsBeforeExpand + 3);
    expect(
      wordCalls
        .slice(wordsBeforeExpand)
        .every((c) => c.view === f.view && c.inputs),
    ).toBe(true);
    expect(
      await page.evaluate(() => ({
        choice: history.state?.dictionarySearch?.choice,
        view: history.state?.dictionarySearch?.view,
      })),
    ).toEqual({ choice: null, view: f.view });

    // Open a word and go Back: Back must rerun with the shun view and personal inputs.
    await words.locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    const searchesBeforeBack = searchCalls.length;
    const wordsBeforeBack = wordCalls.length;
    await page.goBack();
    await expect(words.locator("article")).toHaveCount(20);
    expect(searchCalls.length).toBeGreaterThan(searchesBeforeBack);
    expect(searchCalls.at(-1)?.view).toBe(shun);
    await expect
      .poll(() =>
        wordCalls
          .slice(wordsBeforeBack)
          .filter((c) => c.view === shun && c.inputs).length,
      )
      .toBeGreaterThanOrEqual(20);

    // Switching from personal to site view in another tab keeps personal on Show more,
    // and uses site view after Back.
    await setViewModeInTab(second, page, "site");
    const wordsBeforeModeExpand = wordCalls.length;
    await words.getByRole("button", { name: "Show more", exact: true }).click();
    await expect(words.locator("article")).toHaveCount(22);
    await expect
      .poll(() => wordCalls.length)
      .toBeGreaterThanOrEqual(wordsBeforeModeExpand + 2);
    expect(
      wordCalls
        .slice(wordsBeforeModeExpand)
        .every((c) => c.view === shun && c.inputs),
    ).toBe(true);

    await words.locator(".hw").first().click();
    await page.waitForURL("**/word/**");
    const wordsBeforeSiteBack = wordCalls.length;
    await page.goBack();
    await expect(words.locator("article")).toHaveCount(22);
    await expect
      .poll(() =>
        wordCalls
          .slice(wordsBeforeSiteBack)
          .filter((c) => c.view === shun && !c.inputs).length,
      )
      .toBeGreaterThanOrEqual(22);
    expect(
      wordCalls
        .slice(wordsBeforeSiteBack)
        .every((c) => c.view === shun && !c.inputs),
    ).toBe(true);
  } finally {
    await second.close();
  }
});
