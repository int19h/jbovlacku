import { randomBytes } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { clickPageStatus, offerFixtureView, corePath, fixture } from "./helpers.ts";
import { meaningService } from "./meaning-fixture.ts";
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
    const shunHits: { word: { spelling: string }; definitions: string[] }[] = [];
    await page.route("**/api/v1/search?*", async (route) => {
      const response = await route.fetch();
      const params = new URL(route.request().url()).searchParams;
      if (params.get("view") === shun && params.get("group") === "lojban") {
        const data = await response.json();
        shunHits.push(...data.hits);
      }
      await route.fulfill({ response });
    });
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
    await expect.poll(() => shunHits.filter((hit) => hit.word.spelling.startsWith(prefix)).length).toBe(22);
    const expectedWords = [...new Set(shunHits.map((hit) => hit.word.spelling))];
    await expect(words.locator("article")).toHaveCount(expectedWords.length);
    const shunWords = await words.locator(".hw").allTextContents();
    expect(new Set(shunWords)).toEqual(new Set(expectedWords));
    expect(new Set(shunWords.filter((word) => word.startsWith(prefix)))).toEqual(
      new Set(expandedWords.filter((word) => word.startsWith(prefix))),
    );
    for (const hit of shunHits.filter((hit) => hit.word.spelling === "ckusro"))
      expect(hit.definitions).not.toContain(f.definitions.imported);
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

    // "Update this page" after a snapshot expiry starts a new search with the present choice.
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
    await clickPageStatus(page, "Update this page");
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
          search_status: index === 0 ? "retired" : "active",
        }));
        await store.put("packages", "en", {
          search_view: view,
          snapshot: "sha256:" + "a".repeat(64),
          version: 3,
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

test("meaning search keeps its starting choice across Show more, row retry, and late answers", async ({
  page,
  context,
}) => {
  const f = fixture();
  const shun = f.views.shun;
  const second = await context.newPage();
  try {
    const state = await meaningService(page, 25);
    state.selectRecords = (records, body) =>
      body.view === shun ? records.slice(0, 3) : records;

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
  } finally {
    await second.close();
  }
});

test("rafsi, rafsi-pair, and definition pages keep their starting view choice across waits and Show all", async ({
  page,
  context,
}) => {
  const f = fixture();
  const shun = f.views.shun;
  const second = await context.newPage();
  try {
    await page.goto("/about");
    const manifest = await (await page.request.get("/api/v1/manifest")).json();
    const vowels = ["a", "e", "i", "o", "u"];
    const consonants = ["b", "c", "d", "f", "g"];
    const entries = Array.from({ length: 21 }, (_, idx) => {
      const c = consonants[Math.floor(idx / 5) % consonants.length];
      const v = vowels[idx % 5];
      return {
        event: "jve1:" + (500 + idx).toString(16).padStart(64, "0"),
        word: {
          language: "jbo",
          spelling: idx < 20 ? `brod${c}${v}${"a".repeat(idx % 3)}` : "cukta",
        },
        language: "en",
        glosses: [],
        plain_text: `Rafsi test entry ${idx}`,
        classification: { kind: "gismu", selmaho: [] },
        body: null,
        issuer: f.identities.author,
        notes: false,
        rafsi: [idx < 20 ? `c${c}${v}` : "cku"],
        rafsi_complete: true,
        attribution: null,
        search_status: "active",
      };
    });
    await page.evaluate(
      async ({ snapshot, entries }) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        await new LocalStore().put("packages", "en", {
          search_view: "jve1:" + "a".repeat(64),
          snapshot,
          version: 3,
          entries,
        });
      },
      { snapshot: manifest.snapshot, entries },
    );

    let holdPackages: (() => Promise<void>) | null = null;
    await page.route("**/api/v1/packages/**", async (route) => {
      if (holdPackages) await holdPackages();
      return route.fulfill({ status: 503, body: "offline pkg" });
    });

    const wordViews: (string | null)[] = [];
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (u.pathname.startsWith("/api/v1/words/"))
        wordViews.push(u.searchParams.get("view"));
    });

    // 1. /rafsi/c* keeps its starting view on Show all after a cross-tab view change.
    await page.goto("/rafsi/c*");
    await expect(page.locator("main section.definition")).toHaveCount(20);
    const first20 = wordViews.length;
    expect(wordViews.every((v) => v === null)).toBe(true);

    await setSignedViewInTab(second, page, shun);
    await page.getByRole("button", { name: "Show all", exact: true }).click();
    await expect(page.locator("main section.definition")).toHaveCount(21);
    expect(wordViews.slice(first20)).toEqual([null]);

    // A new visit takes the present view.
    const beforeRevisit = wordViews.length;
    await page.goto("/rafsi/c*");
    await expect(page.locator("main section.definition")).toHaveCount(20);
    expect(wordViews.slice(beforeRevisit).every((v) => v === shun)).toBe(true);

    // 2. /rafsi-pair/<id> captures view choice before waiting on resolvePair.
    await setSignedViewInTab(second, page, null);
    let releasePkg!: () => void;
    let sawPkg!: () => void;
    const pkgRequested = new Promise<void>((r) => {
      sawPkg = r;
    });
    holdPackages = () => {
      sawPkg();
      return new Promise<void>((r) => {
        releasePkg = r;
      });
    };
    const beforePair = wordViews.length;
    const pairNav = page.goto(`/rafsi-pair/${encodeURIComponent(f.pair)}`);
    await pkgRequested;
    holdPackages = null;
    await setSignedViewInTab(second, page, shun);
    releasePkg();
    await pairNav;
    await expect(page.locator("main section.definition")).toHaveCount(1);
    expect(wordViews.slice(beforePair)).toEqual([null]);

    // 3. /definition/<id> captures view choice before waiting on loadRecord.
    await setSignedViewInTab(second, page, null);
    let releaseEvent!: () => void;
    let sawEvent!: () => void;
    const eventRequested = new Promise<void>((r) => {
      sawEvent = r;
    });
    const eventGate = new Promise<void>((r) => {
      releaseEvent = r;
    });
    let heldOnce = false;
    await page.route(
      `**/api/v1/events/${encodeURIComponent(f.definitions.cukta1)}*`,
      async (route) => {
        if (!heldOnce) {
          heldOnce = true;
          sawEvent();
          await eventGate;
        }
        return route.fallback();
      },
    );
    const beforeDef = wordViews.length;
    const defNav = page.goto(
      `/definition/${encodeURIComponent(f.definitions.cukta1)}`,
    );
    await eventRequested;
    await setSignedViewInTab(second, page, shun);
    releaseEvent();
    await defNav;
    await expect(page.locator("main h1")).toHaveText("cukta");
    await expect.poll(() => wordViews.length).toBeGreaterThan(beforeDef);
    expect(wordViews.slice(beforeDef)).toEqual([null]);
  } finally {
    await second.close();
  }
});

test("person page keeps one view for its trust-view role and activity", async ({
  page,
  context,
}) => {
  const f = fixture();
  const shun = f.views.shun;
  const target = f.identities.author;
  const second = await context.newPage();
  try {
    await page.goto("/about");
    const shunEnv = await (
      await page.request.get(`/api/v1/events/${encodeURIComponent(shun)}`)
    ).json();
    const shunBody = await (
      await page.request.get(
        `/api/v1/bodies/${encodeURIComponent(shunEnv.header.content.hash)}`,
      )
    ).json();
    const rootViewId = await page.evaluate(
      async ({ corePath, baseBody, target }) => {
        const core = await import(corePath);
        await core.initializeCore();
        const seed = new Uint8Array(32).fill(49);
        const created = core.createEvent(
          seed,
          [],
          "000000000000000000000000000003e7",
          { kind: "view.publish", parents: [] },
          {
            ...baseBody,
            name: "Author Root View",
            roots: [{ identity: target, q: { numerator: 2, denominator: 3 } }],
            excluded: [],
          },
        );
        const r = await fetch("/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(created),
        });
        if (!r.ok) throw new Error(await r.text());
        return created.envelope.id as string;
      },
      { corePath, baseBody: shunBody, target },
    );

    const activityViews: (string | null)[] = [];
    page.on("request", (req) => {
      const u = new URL(req.url());
      if (u.pathname.endsWith("/activity"))
        activityViews.push(u.searchParams.get("view"));
    });

    await offerFixtureView(rootViewId);

    // Hold the initial identity request while another tab switches to rootViewId.
    let releaseId!: () => void;
    let sawId!: () => void;
    const idRequested = new Promise<void>((r) => {
      sawId = r;
    });
    const idGate = new Promise<void>((r) => {
      releaseId = r;
    });
    let heldOnce = false;
    await page.route(
      `**/api/v1/identities/${encodeURIComponent(target)}`,
      async (route) => {
        if (!heldOnce && !new URL(route.request().url()).searchParams.has("view")) {
          heldOnce = true;
          sawId();
          await idGate;
        }
        return route.fallback();
      },
    );

    const nav = page.goto(`/identity/${encodeURIComponent(target)}`);
    await idRequested;
    await setSignedViewInTab(second, page, rootViewId);
    releaseId();
    await nav;
    await expect(
      page.getByRole("list", { name: "Recent activity" }),
    ).toBeVisible();
    expect(activityViews).toEqual([f.view]);
    await expect(page.locator("main")).not.toContainText(
      "Root of the view used on this page with allocation 2/3.",
    );

    // Navigating away and pressing Back loads the person page under the new view.
    await page.getByRole("link", { name: "About", exact: true }).click();
    await expect(page.locator("main h1")).toHaveText("About jbovlacku");
    const beforeBack = activityViews.length;
    await page.goBack();
    await expect(
      page.getByRole("list", { name: "Recent activity" }),
    ).toBeVisible();
    await expect(page.locator("main")).toContainText(
      "Root of the view used on this page with allocation 2/3.",
    );
    expect(activityViews.slice(beforeBack)).toEqual([rootViewId]);
  } finally {
    await second.close();
  }
});

test("a converted hit opens its group on the server and in a saved search", async ({
  page,
}) => {
  for (const local of [false, true]) {
    if (local) {
      await page.goto("/preferences");
      await page.getByRole("button", { name: "Download", exact: true }).click();
      await expect(page.locator("#app > [role=status]")).toHaveText(
        "The English search package is saved in this browser.",
      );
    }
    const requests: string[] = [];
    if (local)
      page.on("request", (r) => {
        if (/\/api\/v1\/(search|words|events|bodies)/.test(r.url())) requests.push(r.url());
      });
    await page.goto("/search?q=se%20cukta&lang=en");
    const row = page
      .locator("article.hit")
      .filter({ hasText: "Made from a definition of cukta" });
    const head = row.getByRole("link", { name: "se cukta", exact: true });
    await expect(head).toHaveAttribute("href", "/conversion/cukta/se?lang=en");
    await expect(row.getByRole("button", { name: /Endorse|Oppose/ })).toHaveCount(0);
    expect(requests).toEqual([]);
    await head.click();
    await expect(page.locator("article.definition").first()).toBeVisible();
  }
});
