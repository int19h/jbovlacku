/**
 * Personal view step 3 state, failure, pin, byte-limit, continuity, and timer
 * browser tests: B10, B11, B12, B13, B16, B17, B18, plus page-state coverage
 * for F1 through F19.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  acceptFirstSignature,
  corePath,
  createIdentity,
  fixture,
  transferFixture,
} from "./helpers.ts";
import type { Overlay } from "../src/data/store.ts";

const allScope = { kind: "*", word: "*", language: "*" } as const;
const settle = (page: Page) => page.waitForTimeout(300);

function trackRequests(target: Page | BrowserContext) {
  const entries: { method: string; path: string; body: string }[] = [];
  target.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith("/api/v1/")) {
      entries.push({
        method: req.method(),
        path: decodeURIComponent(url.pathname + url.search),
        body: req.postData() ?? "",
      });
    }
  });
  return {
    entries,
    paths: () => entries.map((e) => e.path),
    clear: () => {
      entries.length = 0;
    },
  };
}

async function setViewMode(page: Page, viewMode: "personal" | "site") {
  await page.goto("/trust");
  await expect(
    page.getByText("Settings and history", { exact: true }),
  ).toBeVisible({ timeout: 30000 });
  const label =
    viewMode === "personal" ? "Mine: site view + my choices" : "Site view only";
  await page.getByRole("radio", { name: label }).check();
  await expect(page.getByRole("radio", { name: label })).toBeChecked();
  await expect(
    page.getByRole("link", {
      name:
        viewMode === "personal" ? "Trust: personal view" : "Trust: site view",
    }),
  ).toBeVisible({ timeout: 30000 });
}

async function setOverlay(page: Page, patch: Partial<Overlay>) {
  await page.evaluate(async (patch) => {
    const { LocalStore, emptyOverlay } = await import(
      String("/src/data/store.ts")
    );
    await new LocalStore().setOverlay({ ...emptyOverlay(), ...patch });
  }, patch);
}

async function navigateInApp(page: Page, path: string) {
  await page.evaluate(
    async (target) =>
      (await import(String("/src/app/router.ts"))).navigate(target),
    path,
  );
}

async function admitSigned(
  page: Page,
  events: unknown[],
  lastId: string,
): Promise<void> {
  for (const event of events) {
    const res = await page.request.post("/api/v1/events", {
      data: event,
    });
    expect(res.ok()).toBeTruthy();
  }
  await expect
    .poll(
      async () => {
        const res = await page.request.get(
          `/api/v1/receipts/${encodeURIComponent(lastId)}`,
        );
        if (!res.ok()) return false;
        const r = await res.json();
        return (
          typeof r.snapshot === "string" &&
          !r.reasons.includes("index_lag") &&
          !r.reasons.includes("evaluation_pending")
        );
      },
      { timeout: 30000 },
    )
    .toBe(true);
}

test("B10: failure modes F1..F9 and F19 show exact reasons without site scores or automatic retries, and Try again and Use the site view work", async ({
  browser,
  page,
}) => {
  test.setTimeout(240_000);
  const fx = fixture();
  await page.goto("/about");
  const seededTry = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const author = new Uint8Array(32).fill(189);
    const proposer = new Uint8Array(32).fill(190);
    const judge = new Uint8Array(32).fill(191);
    const wId = core.wordId({ language: "jbo", spelling: "brodabtena" });
    const makeBody = (text: string) => ({
      word: { language: "jbo", spelling: "brodabtena" },
      language: "en",
      text: [[text]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: "btenisolated", sense: null }],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "other", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: "https://creativecommons.org/publicdomain/zero/1.0/",
        attribution: "",
      },
      legacy: null,
    });
    const def1 = core.createEvent(
      author,
      [],
      "b101".padEnd(32, "0"),
      {
        kind: "definition.publish",
        word: wId,
        language: "en",
        parents: [],
        origin: "native",
      },
      makeBody("Original B10 definition."),
    );
    const defRev = core.createEvent(
      proposer,
      [],
      "b102".padEnd(32, "0"),
      {
        kind: "definition.publish",
        word: wId,
        language: "en",
        parents: [def1.envelope.id],
        origin: "native",
      },
      makeBody("Proposed B10 revision."),
    );
    const bless1 = core.createEvent(
      judge,
      [],
      "b103".padEnd(32, "0"),
      { kind: "judgment.set", target: def1.envelope.id, value: "bless" },
      null,
    );
    return {
      events: [def1, defRev, bless1],
      lastId: bless1.envelope.id,
      wId,
      def1: def1.envelope.id,
      defRev: defRev.envelope.id,
      judgeId: core.identityFromSeed(judge),
    };
  }, corePath);
  await admitSigned(page, seededTry.events, seededTry.lastId);
  const pinnedSuffix =
    " This row uses the snapshot of its search. Search again to read the current one.";

  const mainCases: {
    name: string;
    setup: (p: Page) => Promise<void>;
    expectedReason: string;
    pinnedReason: string;
  }[] = [
    {
      name: "null-inputs-beside-site-scores",
      setup: async (p) => {
        await p.route("**/api/v1/words/**", async (route) => {
          const response = await route.fetch();
          const json = await response.json();
          json.ranking_inputs = null;
          await route.fulfill({ response, json });
        });
      },
      expectedReason: "This server sent no ranking inputs for this word.",
      pinnedReason:
        "This server sent no ranking inputs for this word." + pinnedSuffix,
    },
    {
      name: "null-inputs-without-site-scores",
      setup: async (p) => {
        await p.route("**/api/v1/words/**", async (route) => {
          const response = await route.fetch();
          const json = await response.json();
          json.ranking_inputs = null;
          json.calculation = null;
          json.scores = [];
          json.layers = [];
          json.unavailable_scores = json.definitions ?? [];
          await route.fulfill({ response, json });
        });
      },
      expectedReason: "This server sent no ranking inputs for this word.",
      pinnedReason:
        "This server sent no ranking inputs for this word." + pinnedSuffix,
    },
    {
      name: "base-503",
      setup: async (p) => {
        await p.route("**/api/v1/ranking-base?*", (route) =>
          route.fulfill({
            status: 503,
            json: { code: "resource_unavailable", message: "No live session." },
          }),
        );
      },
      expectedReason:
        "This server did not send the ranking base for this snapshot.",
      pinnedReason:
        "This server did not send the ranking base for this snapshot." +
        pinnedSuffix,
    },
    {
      name: "base-410",
      setup: async (p) => {
        await p.route("**/api/v1/ranking-base?*", (route) =>
          route.fulfill({
            status: 410,
            json: { code: "snapshot_expired", message: "Snapshot expired." },
          }),
        );
      },
      expectedReason:
        "This server did not send the ranking base for this snapshot.",
      pinnedReason:
        "This server did not send the ranking base for this snapshot." +
        pinnedSuffix,
    },
  ];

  for (const c of mainCases) {
    for (const surface of ["word", "definition", "search"] as const) {
      const ctx = await browser.newContext();
      try {
        const p = await ctx.newPage();
        await setViewMode(p, "personal");
        await c.setup(p);
        const tracked = trackRequests(p);
        const targetPath =
          surface === "word"
            ? "/word/cukta"
            : surface === "definition"
              ? `/definition/${encodeURIComponent(fx.definitions.cukta1)}`
              : "/search?q=book&lang=en";
        await navigateInApp(p, targetPath);

        const score =
          surface === "search"
            ? p
                .getByRole("region", { name: "Search results" })
                .locator("article")
                .filter({
                  has: p.getByRole("link", { name: "cukta", exact: true }),
                })
                .locator(".judgment .score")
            : surface === "word"
              ? p
                  .locator(
                    `article.definition[data-key="${fx.definitions.cukta1}"]`,
                  )
                  .locator(".judgment .score")
              : p.locator("article.definition .judgment .score").first();
        const reason = surface === "search" ? c.pinnedReason : c.expectedReason;
        await expect(score).toHaveAttribute(
          "aria-label",
          "Score unavailable in the personal view",
        );
        await expect(score).toHaveAttribute(
          "title",
          `Score unavailable in the personal view. ${reason}`,
        );
        await expect(p.getByRole("img", { name: /^Score 6/ })).toHaveCount(0);

        if (surface !== "search") {
          const note = p.getByText(/^Personal scores are unavailable:/);
          await expect(note).toContainText(reason);
          await expect(
            note.getByRole("button", { name: "Try again" }),
          ).toBeVisible();
          await expect(
            note.getByRole("button", { name: "Use the site view" }),
          ).toBeVisible();
        }
        await settle(p);
        const cuktaWordReads = tracked
          .paths()
          .filter((path) => path.startsWith(`/api/v1/words/${fx.words.cukta}`));
        expect(cuktaWordReads).toHaveLength(1);
      } finally {
        await ctx.close();
      }
    }
  }

  // "Try again" on word page and definition page sends one new word request and updates content, revisions, and scores; "Use the site view" shows site scores.
  for (const surface of ["word", "definition"] as const) {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      await setOverlay(p, {
        root_changes: [
          {
            identity: seededTry.judgeId,
            q: { numerator: 1, denominator: 1 },
          },
        ],
      });
      let failOnce = true;
      let forceNewBase = false;
      await p.route("**/api/v1/words/**", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        if (failOnce) {
          failOnce = false;
          json.ranking_inputs = null;
          // Omit defRev on the first failed-inputs answer so Try again proves content & revisions refresh from the new answer.
          json.definitions = json.definitions.filter(
            (d: string) => d !== seededTry.defRev,
          );
          json.statuses = json.statuses.filter(
            (s: { event: string }) => s.event !== seededTry.defRev,
          );
          json.scores = json.scores.filter(
            (s: { target: string }) => s.target !== seededTry.defRev,
          );
          json.unavailable_scores = json.unavailable_scores.filter(
            (d: string) => d !== seededTry.defRev,
          );
          json.layers = json.layers
            .map((layer: string[]) =>
              layer.filter((d: string) => d !== seededTry.defRev),
            )
            .filter((layer: string[]) => layer.length > 0);
        } else if (forceNewBase && json.ranking_inputs) {
          json.ranking_inputs.base = "sha256:" + "d".repeat(64);
        }
        await route.fulfill({ response, json });
      });

      await navigateInApp(
        p,
        surface === "word"
          ? "/word/brodabtena?lang=all"
          : `/definition/${encodeURIComponent(seededTry.def1)}`,
      );
      const note = p.getByText(/^Personal scores are unavailable:/);
      await expect(note).toContainText(
        "This server sent no ranking inputs for this word.",
      );
      if (surface === "definition") {
        await expect(p.getByText("Revision proposed by")).toHaveCount(0);
      } else {
        await expect(
          p.locator(`article.definition[data-key="${seededTry.defRev}"]`),
        ).toHaveCount(0);
      }

      const defScore =
        surface === "word"
          ? p
              .locator(`article.definition[data-key="${seededTry.def1}"]`)
              .locator(".judgment .score")
          : p.locator("article.definition .judgment .score").first();
      const tracked = trackRequests(p);
      await note.getByRole("button", { name: "Try again" }).click();
      await expect(defScore).toHaveAttribute(
        "aria-label",
        "Score 1: 1 for, 0 against, 1 reviewer, in your personal view",
        { timeout: 15000 },
      );
      await settle(p);
      expect(
        tracked
          .paths()
          .filter((path) => path.startsWith(`/api/v1/words/${seededTry.wId}`)),
      ).toHaveLength(1);
      if (surface === "definition") {
        await expect(p.getByText("Revision proposed by")).toBeVisible();
      } else {
        await expect(
          p.locator(`article.definition[data-key="${seededTry.defRev}"]`),
        ).toHaveCount(1);
      }

      // Now force a fresh uncached base ID + 503 on ranking-base and verify "Use the site view" switches to site scores.
      forceNewBase = true;
      await p.evaluate(
        async (w) => (await import(String("/src/data/api.ts"))).forgetWord(w),
        seededTry.wId,
      );
      await p.route("**/api/v1/ranking-base?*", (route) =>
        route.fulfill({ status: 503, body: "unavailable" }),
      );
      await navigateInApp(
        p,
        surface === "word"
          ? "/word/brodabtena?fresh=1"
          : `/definition/${encodeURIComponent(seededTry.def1)}`,
      );
      const note2 = p.getByText(/^Personal scores are unavailable:/);
      await expect(note2).toBeVisible();
      await note2.getByRole("button", { name: "Use the site view" }).click();
      await expect(
        p.getByRole("link", { name: "Trust: site view" }),
      ).toBeVisible();
      await expect(defScore).toHaveAttribute(
        "aria-label",
        "Score 0: 0 for, 0 against, 1 reviewer",
      );
    } finally {
      await ctx.close();
    }
  }

  // Definition page failed getWord -> F19, definition stays, Try again sends one new word request.
  {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      await setOverlay(p, {
        root_changes: [
          {
            identity: seededTry.judgeId,
            q: { numerator: 1, denominator: 1 },
          },
        ],
      });
      let failWord = true;
      await p.route("**/api/v1/words/**", async (route) => {
        if (failWord) {
          failWord = false;
          await route.fulfill({ status: 500, body: "word unavailable" });
          return;
        }
        await route.continue();
      });
      await navigateInApp(
        p,
        `/definition/${encodeURIComponent(seededTry.def1)}`,
      );
      await expect(p.locator("article.definition")).toBeVisible();
      const note = p.getByText(/^Personal scores are unavailable:/);
      await expect(note).toContainText(
        "The word did not load. Request failed (500).",
      );
      const tracked = trackRequests(p);
      await note.getByRole("button", { name: "Try again" }).click();
      await expect(
        p.locator("article.definition .judgment .score").first(),
      ).toHaveAttribute(
        "aria-label",
        "Score 1: 1 for, 0 against, 1 reviewer, in your personal view",
        { timeout: 15000 },
      );
      await settle(p);
      expect(
        tracked
          .paths()
          .filter((path) => path.startsWith(`/api/v1/words/${seededTry.wId}`)),
      ).toHaveLength(1);
    } finally {
      await ctx.close();
    }
  }

  // Remaining page-state failure codes F2, F4, F5, F6, F7, F8, F9 on the word page.
  {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await setViewMode(p, "personal");

      // F2: malformed ranking_inputs
      await p.route("**/api/v1/words/**", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.ranking_inputs = { base: "not-a-hash" };
        await route.fulfill({ response, json });
      });
      await navigateInApp(p, "/word/cukta?fresh=1");
      await expect(
        p.getByText(/^Personal scores are unavailable:/),
      ).toContainText(
        "This browser cannot read the ranking inputs that this server sent.",
      );
      await p.unroute("**/api/v1/words/**");

      // F4: ranking-base HTTP 500
      await p.route("**/api/v1/ranking-base?*", (route) =>
        route.fulfill({ status: 500, body: "boom" }),
      );
      await navigateInApp(p, "/word/cukta?fresh=1");
      await expect(
        p.getByText(/^Personal scores are unavailable:/),
      ).toContainText("The ranking base did not load. Request failed (500).");
      await p.unroute("**/api/v1/ranking-base?*");

      // F5: ranking-base HTTP 200 non-JSON
      await p.route("**/api/v1/ranking-base?*", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<html>not json</html>",
        }),
      );
      await navigateInApp(p, "/word/cukta?fresh=1");
      await expect(
        p.getByText(/^Personal scores are unavailable:/),
      ).toContainText(
        "This server sent a ranking base that does not match this word.",
      );
      await p.unroute("**/api/v1/ranking-base?*");

      // F6: core refuses version 1 and unknown future ranking_inputs.version
      for (const [badVersion, expectedReason] of [
        [1, "The local ranking failed: ranking input version is unsupported"],
        [3, "The local ranking failed: ranking input version is unsupported"],
        [999, "The local ranking failed:"],
      ] as const) {
        await p.route("**/api/v1/words/**", async (route) => {
          const response = await route.fetch();
          const json = await response.json();
          json.ranking_inputs = { ...json.ranking_inputs, version: badVersion };
          await route.fulfill({ response, json });
        });
        await navigateInApp(p, "/word/cukta?fresh=1");
        await expect(
          p.getByText(/^Personal scores are unavailable:/),
        ).toContainText(expectedReason);
        await p.unroute("**/api/v1/words/**");
      }

      // F9: calculation === null from core (e.g. suspended reader issuer)
      // Simulate via Ranker returning calculation: null to verify the F9 page state.
      await p.evaluate(async () => {
        const { Ranker } = await import(String("/src/data/ranker.ts"));
        const orig = Ranker.prototype.rank;
        (window as any).__origRank = orig;
        Ranker.prototype.rank = async function (_id: string, word: any) {
          return {
            snapshot: word.snapshot,
            view: word.view,
            overlay: "sha256:" + "0".repeat(64),
            calculation: null,
            scores: [],
            layers: [],
            unavailable_scores: [],
          };
        };
      });
      await navigateInApp(p, "/word/cukta?fresh=1");
      await expect(
        p.getByText(/^Personal scores are unavailable:/),
      ).toContainText(
        "Ranking is unavailable for this word. No score is assumed.",
      );
      await p.evaluate(async () => {
        const { Ranker } = await import(String("/src/data/ranker.ts"));
        Ranker.prototype.rank = (window as any).__origRank;
      });

      // F8: store.overlay() read failure
      await p.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const orig = LocalStore.prototype.overlay;
        (window as any).__origOverlay = orig;
        LocalStore.prototype.overlay = async () => {
          throw new Error("IndexedDB read blocked.");
        };
      });
      await navigateInApp(p, "/word/cukta?fresh=1");
      await expect(
        p.getByText(/^Personal scores are unavailable:/),
      ).toContainText(
        "This browser did not read your private choices: IndexedDB read blocked.",
      );
      await p.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        LocalStore.prototype.overlay = (window as any).__origOverlay;
      });
    } finally {
      await ctx.close();
    }
  }

  // F7: worker fails to start on the word page
  {
    const ctx = await browser.newContext();
    try {
      await ctx.route("**/src/workers/rank.ts*", (route) =>
        route.fulfill({ status: 404, body: "missing worker" }),
      );
      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      await navigateInApp(p, "/word/cukta");
      await expect(
        p.getByText(/^Personal scores are unavailable:/),
      ).toContainText("The local ranking did not run:");
    } finally {
      await ctx.close();
    }
  }
});

test("B11: publishing a record between a search and opening a row on the Node evaluation runtime shows F1 with F1b", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/about");
  const seeded = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    // A new key and a new search word for each run. On a server that has the
    // records of an earlier run, the same records make no newer snapshot.
    const author = crypto.getRandomValues(new Uint8Array(32));
    const token =
      "uniquepin" +
      Array.from(author.slice(0, 8), (n) =>
        String.fromCharCode(97 + (n % 26)),
      ).join("");
    const vowels = ["a", "e", "i", "o", "u"];
    const events: any[] = [];
    for (let i = 0; i < 21; i++) {
      const v1 = vowels[Math.floor(i / 5) % 5];
      const v2 = vowels[i % 5];
      const v3 = i >= 20 ? "e" : "a";
      const spelling = `brod${v1}p${v2}n${v3}`;
      const wId = core.wordId({ language: "jbo", spelling });
      events.push(
        core.createEvent(
          author,
          events.length ? [events.at(-1)!.envelope.id] : [],
          (i + 1).toString(16).padStart(32, "d"),
          {
            kind: "definition.publish",
            word: wId,
            language: "en",
            parents: [],
            origin: "native",
          },
          {
            word: { language: "jbo", spelling },
            language: "en",
            text: [[`Pinned search token ${token} item ${i}.`]],
            frame: null,
            operands: [],
            glosses: [{ language: "en", text: `pinitem${i}`, sense: null }],
            notes: [],
            etymology: { text: [], formation: null, compound: null },
            examples: [],
            classification: { kind: "other", selmaho: [] },
            labels: [],
            sources: [],
            license: {
              expression: "CC0-1.0",
              url: "https://creativecommons.org/publicdomain/zero/1.0/",
              attribution: "",
            },
            legacy: null,
          },
        ),
      );
    }
    const bumpWordId = core.wordId({ language: "jbo", spelling: "brodabumpa" });
    const bump = core.createEvent(
      author,
      [events.at(-1)!.envelope.id],
      "99".repeat(16),
      {
        kind: "definition.publish",
        word: bumpWordId,
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word: { language: "jbo", spelling: "brodabumpa" },
        language: "en",
        text: [["Advances the server snapshot."]],
        frame: null,
        operands: [],
        glosses: [],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "other", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
    return {
      token,
      initialEvents: events,
      initialLast: events.at(-1)!.envelope.id,
      bump,
    };
  }, corePath);

  await admitSigned(page, seeded.initialEvents, seeded.initialLast);
  await setViewMode(page, "personal");
  await navigateInApp(page, `/search?q=${seeded.token}&lang=en`);
  const defGroup = page.getByRole("region", { name: "Definitions" });
  await expect(defGroup.locator("article")).toHaveCount(20);
  await expect(
    defGroup.getByRole("button", { name: "Show more" }),
  ).toBeVisible();

  // Publish one more record so the Node evaluation runtime evaluates a newer snapshot and ends the old session.
  await admitSigned(page, [seeded.bump], seeded.bump.envelope.id);

  // Open row 21 from the pinned search via "Show more".
  await defGroup.getByRole("button", { name: "Show more" }).click();
  await expect(defGroup.locator("article")).toHaveCount(21);
  const row21Score = defGroup
    .locator("article")
    .nth(20)
    .locator(".judgment .score");
  await expect(row21Score).toHaveAttribute(
    "aria-label",
    "Score unavailable in the personal view",
  );
  await expect(row21Score).toHaveAttribute(
    "title",
    "Score unavailable in the personal view. This server sent no ranking inputs for this word. This row uses the snapshot of its search. Search again to read the current one.",
  );
});

test("B12: facts that can get old obey every freshness and isolation rule in section 3.5", async ({
  browser,
  page,
}) => {
  test.setTimeout(180_000);
  const fx = fixture();
  await page.goto("/about");
  const seeded = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const author = new Uint8Array(32).fill(192);
    const judge = new Uint8Array(32).fill(193);
    const wId = core.wordId({ language: "jbo", spelling: "brodabdunda" });
    const def1 = core.createEvent(
      author,
      [],
      "b121".padEnd(32, "0"),
      {
        kind: "definition.publish",
        word: wId,
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word: { language: "jbo", spelling: "brodabdunda" },
        language: "en",
        text: [["Isolated B12 freshness definition."]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: "btwelveisolated", sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "other", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
    const bless1 = core.createEvent(
      judge,
      [],
      "b122".padEnd(32, "0"),
      { kind: "judgment.set", target: def1.envelope.id, value: "bless" },
      null,
    );
    return {
      events: [def1, bless1],
      lastId: bless1.envelope.id,
      def1: def1.envelope.id,
      judgeId: core.identityFromSeed(judge),
    };
  }, corePath);
  await admitSigned(page, seeded.events, seeded.lastId);

  // 1. A ranking that ends after its page went away changes nothing on the next page.
  {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      let releaseCuktaBase!: () => void;
      const cuktaBaseHeld = new Promise<void>((r) => (releaseCuktaBase = r));
      let holdFirst = true;
      await p.route("**/api/v1/ranking-base?*", async (route) => {
        if (holdFirst) {
          holdFirst = false;
          const response = await route.fetch();
          await cuktaBaseHeld;
          await route.fulfill({ response }).catch(() => {});
          return;
        }
        await route.continue();
      });
      await navigateInApp(p, "/word/cukta");
      await expect(p.locator("article.definition").first()).toBeVisible();
      // Navigate away to /about before cukta's ranking finishes.
      await navigateInApp(p, "/about");
      await expect(
        p.getByText("This is a local prototype. It is not a public service."),
      ).toBeVisible();
      await settle(p);
      const aboutHtmlBefore = await p.locator("main").innerHTML();
      releaseCuktaBase();
      await settle(p);
      expect(await p.locator("main").innerHTML()).toBe(aboutHtmlBefore);
    } finally {
      await ctx.close();
    }
  }

  // 2. A change of a private choice between two renders of one word changes the scores with 0 requests.
  {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await createIdentity(p);
      await setViewMode(p, "personal");

      // First render of brodabdunda warms the 15-second wordCache, definition records, author profiles, and ranking base.
      await navigateInApp(p, "/word/brodabdunda");
      const firstScore = p
        .locator(`article.definition[data-key="${seeded.def1}"]`)
        .locator(".judgment .score");
      await expect(firstScore).toHaveAttribute(
        "aria-label",
        "Score 0: 0 for, 0 against, 1 reviewer, in your personal view",
        { timeout: 15000 },
      );
      await settle(p);

      // Navigate away and let /about finish its own /capabilities read before tracking.
      await navigateInApp(p, "/about");
      await expect(
        p.getByText("This is a local prototype. It is not a public service."),
      ).toBeVisible();
      await settle(p);

      // Change a private choice and re-render brodabdunda within 15 seconds: scores change with 0 requests.
      await setOverlay(p, {
        root_changes: [
          {
            identity: seeded.judgeId,
            q: { numerator: 1, denominator: 1 },
          },
        ],
      });
      const trackedChoice = trackRequests(p);
      await navigateInApp(p, "/word/brodabdunda");
      await expect(
        p
          .locator(`article.definition[data-key="${seeded.def1}"]`)
          .locator(".judgment .score"),
      ).toHaveAttribute(
        "aria-label",
        "Score 1: 1 for, 0 against, 1 reviewer, in your personal view",
        { timeout: 15000 },
      );
      await settle(p);
      expect(trackedChoice.paths()).toEqual([]);
    } finally {
      await ctx.close();
    }
  }

  // 3. A change of the key between two renders of one word changes the scores with 0 requests.
  {
    let key1Backup: any;
    const prepCtx = await browser.newContext();
    try {
      const prepPage = await prepCtx.newPage();
      key1Backup = await createIdentity(prepPage);
    } finally {
      await prepCtx.close();
    }

    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      await setViewMode(p, "personal");
      await setOverlay(p, {
        trust: [
          {
            issuer: key1Backup.identity,
            subject: seeded.judgeId,
            scope: allScope,
            value: "heed",
            weight: null,
          },
        ],
      });

      // Render 1 with no key: key1's rule does not apply, so def1 is Score 0 with 1 reviewer.
      await navigateInApp(p, "/word/brodabdunda");
      await expect(
        p
          .locator(`article.definition[data-key="${seeded.def1}"]`)
          .locator(".judgment .score"),
      ).toHaveAttribute(
        "aria-label",
        "Score 0: 0 for, 0 against, 1 reviewer, in your personal view",
        { timeout: 15000 },
      );
      await settle(p);

      // Import key1 on /identity and enable offline signing so OwnState reads local storage only.
      await navigateInApp(p, "/identity");
      await p.getByLabel("Backup file").setInputFiles({
        name: "backup.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(key1Backup)),
      });
      await p.getByLabel("Backup passphrase").fill(PASSPHRASE);
      await p.getByRole("button", { name: "Open backup locally" }).click();
      await expect(p.getByText("Unlocked", { exact: true })).toBeVisible();
      await p.getByText("Offline signing", { exact: true }).click();
      await p
        .getByLabel("Sign from history saved in this browser only")
        .check();
      await settle(p);

      // Render 2 of /word/brodabdunda within 15s: key1's rule now applies, so def1 changes to Score 3 with 0 requests!
      const tracked = trackRequests(p);
      await navigateInApp(p, "/word/brodabdunda");
      await expect(
        p
          .locator(`article.definition[data-key="${seeded.def1}"]`)
          .locator(".judgment .score"),
      ).toHaveAttribute(
        "aria-label",
        "Score 3: 3 for, 0 against, 1 reviewer, in your personal view",
        { timeout: 15000 },
      );
      await settle(p);
      expect(tracked.paths()).toEqual([]);
    } finally {
      await ctx.close();
    }
  }

  // 4. Open word page keeps its word response until re-rendered; base ID change triggers a new /ranking-base read;
  //    own judgments come from own history (never ranking_inputs.judgments); 15s cache separates site and personal reads.
  {
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      const reader = await createIdentity(p);
      // Warm site-view getWord cache for cukta, then switch to personal view within 15s: personal view still requests inputs=1!
      await p.goto("/word/cukta");
      await expect(
        p
          .locator(`article.definition[data-key="${fx.definitions.cukta1}"]`)
          .locator(".judgment .score"),
      ).toHaveAttribute("aria-label", /^Score 6:/);
      await setViewMode(p, "personal");
      const tracked = trackRequests(p);
      // Inject a fake judgment by `reader.identity` into ranking_inputs.judgments ONLY (not in own history):
      // Endorse button aria-pressed must stay "false" because own judgments come only from own history!
      let customBaseCalls = 0;
      const altBaseId = "sha256:" + "e".repeat(64);
      let useAltBase = false;
      await p.route("**/api/v1/words/**", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        if (json.ranking_inputs) {
          json.ranking_inputs.judgments = {
            ...json.ranking_inputs.judgments,
            [fx.definitions.cukta1]: {
              ...(json.ranking_inputs.judgments[fx.definitions.cukta1] ?? {}),
              [reader.identity]: "bless",
            },
          };
          if (useAltBase) json.ranking_inputs.base = altBaseId;
        }
        await route.fulfill({ response, json });
      });
      await p.route("**/api/v1/ranking-base?*", async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        if (useAltBase) {
          customBaseCalls++;
          json.id = altBaseId;
        }
        await route.fulfill({ response, json });
      });

      await navigateInApp(p, "/word/cukta");
      await expect(
        p
          .locator(`article.definition[data-key="${fx.definitions.cukta1}"]`)
          .locator(".judgment .score"),
      ).toHaveAttribute("aria-label", /in your personal view$/, {
        timeout: 15000,
      });
      expect(tracked.paths().some((path) => path.includes("inputs=1"))).toBe(
        true,
      );
      await expect(
        p
          .locator(`article.definition[data-key="${fx.definitions.cukta1}"]`)
          .getByRole("button", { name: "Endorse" }),
      ).toHaveAttribute("aria-pressed", "false");

      // Next fresh read names a different base ID -> ranker fetches /ranking-base again even for the same snapshot/view!
      useAltBase = true;
      await navigateInApp(p, "/word/cukta?fresh=1");
      await expect(
        p
          .locator(`article.definition[data-key="${fx.definitions.cukta1}"]`)
          .locator(".judgment .score"),
      ).toHaveAttribute("aria-label", /in your personal view$/, {
        timeout: 15000,
      });
      expect(customBaseCalls).toBe(1);
    } finally {
      await ctx.close();
    }
  }
});

test("B13: in the personal view the definition page shows the personal score and never shows the site score", async ({
  page,
}) => {
  const fx = fixture();
  await setViewMode(page, "personal");

  // Part 1: Shared fixture definition cukta2 (site score +3, personal score 0 when delegate is privately blocked),
  // verified against an independent createPersonalRanker calculation from the live server state so earlier test
  // files that added zero-weight judgments on cukta2 are accounted for while proving delegate is blocked.
  await setOverlay(page, {
    blocked: [{ identity: fx.identities.delegate, scope: allScope }],
  });
  const expectedCukta2 = await page.evaluate(
    async ({ coreUrl, fx }) => {
      const core = await import(coreUrl);
      await core.initializeCore();
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { getWord } = await import(String("/src/data/api.ts"));
      const { effectiveOverlay } = await import(String("/src/data/overlay.ts"));
      const { scoreHeadline } = await import(String("/src/lib/format.ts"));

      const word = await getWord(fx.words.cukta, { fresh: true, inputs: true });
      const siteScore = word.scores.find(
        (s: any) => s.target === fx.definitions.cukta2,
      );
      const baseAns = await (
        await fetch(
          `/api/v1/ranking-base?snapshot=${encodeURIComponent(word.snapshot)}&view=${encodeURIComponent(word.view)}`,
        )
      ).json();
      const saved = await new LocalStore().overlay();
      const roots = baseAns.base.policy
        ? baseAns.base.policy.roots.map((r: { identity: string }) => r.identity)
        : [];
      const eff = effectiveOverlay(
        saved,
        word.view,
        { identity: null, actors: baseAns.base.key_actor },
        roots,
      );
      const directRanker = core.createPersonalRanker(baseAns.base);
      let direct: any;
      try {
        direct = directRanker.rank(
          fx.words.cukta,
          word.ranking_inputs as any,
          eff,
          64,
        );
      } finally {
        directRanker.free();
      }
      const personalScore = direct.scores.find(
        (s: any) => s.target === fx.definitions.cukta2,
      );
      const delegateEntry = personalScore.reviewers.find(
        (r: any) => r.identity === fx.identities.delegate,
      );
      return {
        siteNet: siteScore?.net?.[0]?.numerator ?? null,
        personalNet: personalScore?.net?.[0]?.numerator ?? null,
        personalSupport: personalScore?.support?.[0]?.numerator ?? null,
        delegateBlocked: Boolean(delegateEntry?.blocked),
        expectedAriaLabel: `${scoreHeadline(personalScore).label}, in your personal view`,
      };
    },
    { coreUrl: corePath, fx },
  );
  expect(expectedCukta2.siteNet).toBe("3");
  expect(expectedCukta2.personalNet).toBe("0");
  expect(expectedCukta2.personalSupport).toBe("0");
  expect(expectedCukta2.delegateBlocked).toBe(true);

  const readScore = (node: ReturnType<Page["locator"]>) =>
    node.evaluate((el) => ({
      text: (el.textContent ?? "").trim(),
      label: el.getAttribute("aria-label") ?? "",
    }));
  const seenCukta2States: { text: string; label: string }[] = [];
  await navigateInApp(
    page,
    `/definition/${encodeURIComponent(fx.definitions.cukta2)}`,
  );
  const score = page.locator("main .judgment .score").first();
  await expect(score).toBeVisible();
  seenCukta2States.push(await readScore(score));

  await expect(score).toHaveAttribute(
    "aria-label",
    expectedCukta2.expectedAriaLabel,
    { timeout: 6000 },
  );
  seenCukta2States.push(await readScore(score));
  const allowedCukta2States = [
    { text: "—", label: "Score unavailable in the personal view" },
    { text: "0", label: expectedCukta2.expectedAriaLabel },
  ];
  for (const state of seenCukta2States) {
    expect(allowedCukta2States).toContainEqual(state);
  }
  await page.locator("details.judgment-details > summary").click();
  await expect(page.getByRole("region", { name: "Reviewers" })).toContainText(
    "blocked by your private choice",
  );

  // Part 2: Isolated definition created by B13 (site score 0, personal score +1 with 1 reviewer).
  const seededOwn = await page.evaluate(async (coreUrl) => {
    const core = await import(coreUrl);
    await core.initializeCore();
    const author = new Uint8Array(32).fill(187);
    const judge = new Uint8Array(32).fill(188);
    const wId = core.wordId({ language: "jbo", spelling: "brodabtrena" });
    const def = core.createEvent(
      author,
      [],
      "b131".padEnd(32, "0"),
      {
        kind: "definition.publish",
        word: wId,
        language: "en",
        parents: [],
        origin: "native",
      },
      {
        word: { language: "jbo", spelling: "brodabtrena" },
        language: "en",
        text: [["Isolated B13 definition."]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: "bthirteenisolated", sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "other", selmaho: [] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
    const bless = core.createEvent(
      judge,
      [],
      "b132".padEnd(32, "0"),
      { kind: "judgment.set", target: def.envelope.id, value: "bless" },
      null,
    );
    return {
      events: [def, bless],
      lastId: bless.envelope.id,
      defId: def.envelope.id,
      judgeId: core.identityFromSeed(judge),
    };
  }, corePath);
  await admitSigned(page, seededOwn.events, seededOwn.lastId);
  await setOverlay(page, {
    root_changes: [
      {
        identity: seededOwn.judgeId,
        q: { numerator: 1, denominator: 1 },
      },
    ],
  });

  const seenOwnStates: { text: string; label: string }[] = [];
  await navigateInApp(
    page,
    `/definition/${encodeURIComponent(seededOwn.defId)}`,
  );
  const ownScore = page.locator("main .judgment .score").first();
  await expect(ownScore).toBeVisible();
  seenOwnStates.push(await readScore(ownScore));
  const expectedOwnLabel =
    "Score 1: 1 for, 0 against, 1 reviewer, in your personal view";
  await expect(ownScore).toHaveAttribute("aria-label", expectedOwnLabel, {
    timeout: 6000,
  });
  seenOwnStates.push(await readScore(ownScore));
  const allowedOwnStates = [
    { text: "—", label: "Score unavailable in the personal view" },
    { text: "1", label: expectedOwnLabel },
  ];
  for (const state of seenOwnStates) {
    expect(allowedOwnStates).toContainEqual(state);
  }
});

test("B16: a word response just below 16 MiB without inputs and above 16 MiB with inputs loads in the personal view, shows F3 on 503 base across pages, and Use the site view works", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const fx = fixture();
  await setViewMode(page, "personal");

  // Fetch the real word response once in Node via page.request, then serve a >16 MiB padded response in personal view.
  const realRes = await page.request.get(
    `/api/v1/words/${encodeURIComponent(fx.words.cukta)}?spelling=cukta&inputs=1`,
  );
  expect(realRes.ok()).toBe(true);
  const realWord = await realRes.json();
  // Without ranking_inputs, keep body ~15.8 MiB (< 16 MiB) using long strings inside scores/statuses/reviewers?
  // Put a 15.5 MiB reviewer-free valid field or pad ranking_inputs by 3.5 MiB and pad word response safely:
  // Wait: validateWord checks exact keys on WordResponse! Let's pad inside `scores` (e.g. valid Rational decimal digits or reviewers) OR pad whitespace in JSON bytes!
  // JSON whitespace is valid UTF-8 HTTP body bytes counted by objectBytesWithDeadline, and validateWord parses the exact valid WordResponse!
  const baseJsonWithoutInputs = JSON.stringify({
    ...realWord,
    ranking_inputs: undefined,
  });
  const padBeforeInputs = " ".repeat(
    16 * 1024 * 1024 - 64 * 1024 - baseJsonWithoutInputs.length,
  );
  // Add 1.5 MiB inside ranking_inputs so total bytes with inputs is ~17.4 MiB (> 16 MiB, < 20 MiB + 4 KiB)!
  const paddedInputs = {
    ...realWord.ranking_inputs,
    extra_padding: "x".repeat(1536 * 1024),
  };
  const bodyWithInputs =
    JSON.stringify({ ...realWord, ranking_inputs: paddedInputs }) +
    padBeforeInputs;
  const bodyWithoutInputs = baseJsonWithoutInputs + padBeforeInputs;
  expect(Buffer.byteLength(bodyWithoutInputs)).toBeLessThan(16 * 1024 * 1024);
  expect(Buffer.byteLength(bodyWithInputs)).toBeGreaterThan(16 * 1024 * 1024);
  expect(Buffer.byteLength(bodyWithInputs)).toBeLessThan(
    (16 + 4) * 1024 * 1024 + 4 * 1024,
  );

  await page.route(
    `**/api/v1/words/${encodeURIComponent(fx.words.cukta)}*`,
    async (route) => {
      const url = new URL(route.request().url());
      const hasInputs = url.searchParams.get("inputs") === "1";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: hasInputs ? bodyWithInputs : bodyWithoutInputs,
      });
    },
  );
  await page.route("**/api/v1/ranking-base?*", (route) =>
    route.fulfill({
      status: 503,
      json: { code: "resource_unavailable", message: "Base over limit." },
    }),
  );

  // 1. Search row shows F3 + F1b
  await navigateInApp(page, "/search?q=book&lang=en");
  const searchScore = page
    .getByRole("region", { name: "Search results" })
    .locator("article")
    .filter({ has: page.getByRole("link", { name: "cukta", exact: true }) })
    .locator(".judgment .score");
  await expect(searchScore).toHaveAttribute(
    "title",
    "Score unavailable in the personal view. This server did not send the ranking base for this snapshot. This row uses the snapshot of its search. Search again to read the current one.",
    { timeout: 30000 },
  );

  // 2. Definition page loads (>16 MiB word response!) and shows F3
  await navigateInApp(
    page,
    `/definition/${encodeURIComponent(fx.definitions.cukta1)}`,
  );
  await expect(
    page.getByText(/^Personal scores are unavailable:/),
  ).toContainText(
    "This server did not send the ranking base for this snapshot.",
    { timeout: 15000 },
  );

  // 3. Word page loads (>16 MiB word response!), shows F3, and "Use the site view" works (<16 MiB without inputs!)
  await navigateInApp(page, "/word/cukta?fresh=1");
  const note = page.getByText(/^Personal scores are unavailable:/);
  await expect(note).toContainText(
    "This server did not send the ranking base for this snapshot.",
    { timeout: 15000 },
  );
  await note.getByRole("button", { name: "Use the site view" }).click();
  await expect(
    page.getByRole("link", { name: "Trust: site view" }),
  ).toBeVisible();
  await expect(
    page
      .locator(`article.definition[data-key="${fx.definitions.cukta1}"]`)
      .locator(".judgment .score"),
  ).toHaveAttribute("aria-label", /^Score 6:/, { timeout: 15000 });
});

test("B17: Trust and Person pages show F15 and F16 with zero ranking-base requests when no base is in memory, and show F13 and own-rule labels when a base is in memory", async ({
  page,
}) => {
  const fx = fixture();
  const handover = await transferFixture(page, true);

  // Select successor key and save a private Trust rule under handover.old.identity.
  await page.evaluate(
    async ({ handover, subject }) => {
      const { LocalStore, emptyOverlay } = await import(
        String("/src/data/store.ts")
      );
      const store = new LocalStore();
      await store.put("keys", "selected", handover.successor);
      await store.setPreferences({ viewMode: "personal" });
      await store.setOverlay({
        ...emptyOverlay(),
        trust: [
          {
            issuer: handover.old.identity,
            subject,
            scope: { kind: "*", word: "*", language: "*" },
            value: "heed",
            weight: null,
          },
        ],
      });
    },
    { handover, subject: fx.identities.delegate },
  );

  // Fresh reload: no base in memory!
  const tracked = trackRequests(page);
  await page.goto("/trust");
  await expect(
    page.getByText("Settings and history", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("main")).toContainText(
    "This browser holds no ranking inputs now. This rule applies only when the inputs connect its issuer to your key. Open a word in the personal view to see it.",
  );

  await navigateInApp(
    page,
    `/identity/${encodeURIComponent(fx.identities.delegate)}`,
  );
  await expect(
    page.locator("main p", { hasText: "Manage on the Trust page" }),
  ).toContainText(
    "Private rules saved under another key: Trusted privately for all judgments. They apply only when you have a key and the ranking inputs connect it to that key.",
  );
  await settle(page);
  expect(
    tracked.paths().filter((path) => path.startsWith("/api/v1/ranking-base")),
  ).toEqual([]);

  // Now open a word in personal view so app.ranker loads the base and continuity!
  await navigateInApp(page, "/word/cukta");
  await expect(
    page.locator("article.definition .judgment .score").first(),
  ).toHaveAttribute("aria-label", /in your personal view$/, {
    timeout: 15000,
  });

  // Trust page now shows F13 and lists the rule under "People I trust" as the reader's own!
  await navigateInApp(page, "/trust");
  await expect(
    page.getByText("Settings and history", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("main")).toContainText(
    /Private rule labels use the ranking inputs of snapshot sha256:[0-9a-f]{64} and view jve1:[0-9a-f]{64}\./,
  );
  await expect(
    page.getByRole("heading", { name: "Private rules that need attention" }),
  ).toHaveCount(0);

  // Person page now lists the rule under "Your choices"!
  await navigateInApp(
    page,
    `/identity/${encodeURIComponent(fx.identities.delegate)}`,
  );
  await expect(
    page.locator("main p", { hasText: "Manage on the Trust page" }),
  ).toHaveText(
    "Your choices: Trusted privately for all judgments. Manage on the Trust page",
  );
});

test("B18: holding the base for 3 seconds shows no note at 500 ms, shows the not-ready note with Use the site view at 1.5 s, removes it on scores, and switches to site scores when clicked on word and definition pages", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const fx = fixture();

  for (const surface of ["word", "definition"] as const) {
    const targetPath =
      surface === "word"
        ? "/word/cukta"
        : `/definition/${encodeURIComponent(fx.definitions.cukta1)}`;

    // Run 1: no note at 500 ms, not-ready note at 1.5 s, gone after scores arrive.
    const ctx1 = await browser.newContext();
    try {
      const p = await ctx1.newPage();
      await setViewMode(p, "personal");
      let markBaseRequested!: () => void;
      const baseRequested = new Promise<void>((r) => (markBaseRequested = r));
      let releaseAfterCheck!: () => void;
      const checkedAt1500 = new Promise<void>((r) => (releaseAfterCheck = r));
      await p.route("**/api/v1/ranking-base?*", async (route) => {
        markBaseRequested();
        const response = await route.fetch();
        await Promise.all([
          new Promise((r) => setTimeout(r, 3000)),
          checkedAt1500,
        ]);
        await route.fulfill({ response }).catch(() => {});
      });

      await p.evaluate(() => {
        (window as any).__b18Check = new Promise<{
          at500ms: boolean;
        }>((resolve) => {
          const main = document.querySelector("main")!;
          const obs = new MutationObserver(() => {
            if (!main.querySelector("article.definition")) return;
            obs.disconnect();
            setTimeout(() => {
              const shown = (main.textContent ?? "").includes(
                "Personal scores are not ready yet.",
              );
              resolve({ at500ms: shown });
            }, 500);
          });
          obs.observe(main, { childList: true, subtree: true });
        });
      });

      await navigateInApp(p, targetPath);
      await baseRequested;
      await expect(p.locator("article.definition").first()).toBeVisible();

      const { at500ms } = await p.evaluate(
        () => (window as any).__b18Check as Promise<{ at500ms: boolean }>,
      );
      expect(at500ms).toBe(false);

      await p.waitForTimeout(1050);
      const note = p.getByText(/^Personal scores are not ready yet\./);
      await expect(note).toBeVisible();
      if (surface === "word") {
        await expect(note).toContainText("Shown in a fixed order unrelated to quality.");
      } else {
        await expect(note).not.toContainText("a fixed order unrelated to quality");
      }
      await expect(
        note.getByRole("button", { name: "Use the site view" }),
      ).toBeVisible();
      await expect(note.getByRole("button", { name: "Try again" })).toHaveCount(
        0,
      );
      releaseAfterCheck();

      const score1 =
        surface === "word"
          ? p
              .locator(`article.definition[data-key="${fx.definitions.cukta1}"]`)
              .locator(".judgment .score")
          : p.locator("article.definition .judgment .score").first();
      await expect(score1).toHaveAttribute(
        "aria-label",
        /^Score 6.*in your personal view$/,
        { timeout: 15000 },
      );
      await expect(note).toHaveCount(0);
    } finally {
      await ctx1.close();
    }

    // Run 2: pressing "Use the site view" in the 1.5 s not-ready note switches to site scores.
    const ctx2 = await browser.newContext();
    try {
      const p = await ctx2.newPage();
      await setViewMode(p, "personal");
      let releaseBase!: () => void;
      const gate = new Promise<void>((r) => (releaseBase = r));
      await p.route("**/api/v1/ranking-base?*", async (route) => {
        const response = await route.fetch();
        await gate;
        await route.fulfill({ response }).catch(() => {});
      });

      await navigateInApp(p, targetPath);
      const useSite = p.getByRole("button", { name: "Use the site view" });
      await expect(useSite).toBeVisible({ timeout: 5000 });
      await useSite.click();
      await expect(
        p.getByRole("link", { name: "Trust: site view" }),
      ).toBeVisible();
      const score2 =
        surface === "word"
          ? p
              .locator(`article.definition[data-key="${fx.definitions.cukta1}"]`)
              .locator(".judgment .score")
          : p.locator("article.definition .judgment .score").first();
      await expect(score2).toHaveAttribute("aria-label", /^Score 6:/);
      await expect(score2).not.toHaveAttribute("aria-label", /personal/);
      releaseBase();
    } finally {
      await ctx2.close();
    }
  }
});

test("B20: switching the view mode in another tab during a slow word reply keeps the score number, aria-label, and Score details consistent in both directions across definition, remote search, rafsi, rafsi-pair, and word pages", async ({
  browser,
  page,
}) => {
  test.setTimeout(240_000);
  const fx = fixture();
  const blockAllRootsOverlay: Partial<Overlay> = {
    blocked: [
      { identity: fx.identities.rootA, scope: allScope },
      { identity: fx.identities.rootB, scope: allScope },
      { identity: fx.identities.curator, scope: allScope },
      { identity: fx.identities.delegate, scope: allScope },
    ],
  };

  await page.goto("/about");
  await setOverlay(page, blockAllRootsOverlay);
  const expected = await page.evaluate(
    async ({ coreUrl, fx }) => {
      const core = await import(coreUrl);
      await core.initializeCore();
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { getWord } = await import(String("/src/data/api.ts"));
      const { effectiveOverlay } = await import(
        String("/src/data/overlay.ts")
      );
      const { scoreHeadline } = await import(String("/src/lib/format.ts"));

      const word = await getWord(fx.words.cukta, { fresh: true, inputs: true });
      const baseAns = await (
        await fetch(
          `/api/v1/ranking-base?snapshot=${encodeURIComponent(word.snapshot)}&view=${encodeURIComponent(word.view)}`,
        )
      ).json();
      const saved = await new LocalStore().overlay();
      const roots = baseAns.base.policy
        ? baseAns.base.policy.roots.map(
            (r: { identity: string }) => r.identity,
          )
        : [];
      const eff = effectiveOverlay(
        saved,
        word.view,
        { identity: null, actors: baseAns.base.key_actor },
        roots,
      );
      const directRanker = core.createPersonalRanker(baseAns.base);
      let direct: any;
      try {
        direct = directRanker.rank(
          fx.words.cukta,
          word.ranking_inputs as any,
          eff,
          64,
        );
      } finally {
        directRanker.free();
      }
      const summarize = (scores: any[], target: string, personal: boolean) => {
        const s = scores.find((entry: any) => entry.target === target);
        const h = scoreHeadline(s);
        return {
          text: h.text,
          label: personal ? `${h.label}, in your personal view` : h.label,
        };
      };
      return {
        def: {
          site: summarize(word.scores, fx.definitions.cukta1, false),
          personal: summarize(direct.scores, fx.definitions.cukta1, true),
        },
        pair: {
          site: summarize(word.scores, fx.pair, false),
          personal: summarize(direct.scores, fx.pair, true),
        },
      };
    },
    { coreUrl: corePath, fx },
  );
  expect(expected.def.personal.text).toBe("0");
  expect(expected.def.site.text).not.toBe("0");
  expect(expected.pair.personal.text).toBe("0");
  expect(expected.pair.site.text).not.toBe("0");

  // Run search before rafsi/rafsi-pair so remote search runs with no downloaded package in IndexedDB,
  // then warm the search package once in tabB before the four rafsi and rafsi-pair checks.
  const surfaces = [
    "definition",
    "search",
    "word",
    "rafsi",
    "rafsi-pair",
  ] as const;
  const directions = [
    ["personal", "site"],
    ["site", "personal"],
  ] as const;

  const ctx = await browser.newContext();
  try {
    const tabA = await ctx.newPage();
    await tabA.goto("/about");
    await setOverlay(tabA, blockAllRootsOverlay);

    const tabB = await ctx.newPage();
    await tabB.goto("/trust");
    await expect(
      tabB.getByText("Settings and history", { exact: true }),
    ).toBeVisible();

    let packageWarmed = false;
    for (const surface of surfaces) {
      if ((surface === "rafsi" || surface === "rafsi-pair") && !packageWarmed) {
        packageWarmed = true;
        await tabB.goto("/rafsi/cku");
        await expect(tabB.locator("section.definition").first()).toBeVisible({
          timeout: 20000,
        });
        await tabB.goto("/trust");
        await expect(
          tabB.getByText("Settings and history", { exact: true }),
        ).toBeVisible();
      }

      for (const [startMode, switchedMode] of directions) {
        const startRadioLabel =
          startMode === "personal"
            ? "Mine: site view + my choices"
            : "Site view only";
        await tabB.getByRole("radio", { name: startRadioLabel }).check();
        await expect(
          tabA.getByRole("link", {
            name:
              startMode === "personal"
                ? "Trust: personal view"
                : "Trust: site view",
          }),
        ).toBeVisible();

        await navigateInApp(tabA, "/about");
        await tabA.evaluate(async (wId) => {
          const { forgetWord } = await import(String("/src/data/api.ts"));
          forgetWord(wId);
        }, fx.words.cukta);

        let markWordInFlight!: () => void;
        const wordInFlight = new Promise<void>((r) => (markWordInFlight = r));
        let releaseWord!: () => void;
        const wordGate = new Promise<void>((r) => (releaseWord = r));
        let intercepted = false;
        await tabA.route("**/api/v1/words/**", async (route) => {
          const decodedPath = decodeURIComponent(
            new URL(route.request().url()).pathname,
          );
          if (
            !intercepted &&
            decodedPath === `/api/v1/words/${fx.words.cukta}`
          ) {
            intercepted = true;
            markWordInFlight();
            const response = await route.fetch();
            await wordGate;
            await route.fulfill({ response }).catch(() => {});
            return;
          }
          await route.continue();
        });

        try {
          const targetPath =
            surface === "definition"
              ? `/definition/${encodeURIComponent(fx.definitions.cukta1)}`
              : surface === "search"
                ? "/search?q=book&lang=en"
                : surface === "rafsi"
                  ? "/rafsi/cku"
                  : surface === "rafsi-pair"
                    ? `/rafsi-pair/${encodeURIComponent(fx.pair)}`
                    : "/word/cukta";

          await navigateInApp(tabA, targetPath);
          await wordInFlight;

          const switchedRadioLabel =
            switchedMode === "personal"
              ? "Mine: site view + my choices"
              : "Site view only";
          await tabB.getByRole("radio", { name: switchedRadioLabel }).check();
          await expect(
            tabA.getByRole("link", {
              name:
                switchedMode === "personal"
                  ? "Trust: personal view"
                  : "Trust: site view",
            }),
          ).toBeVisible();

          releaseWord();

          const container =
            surface === "search"
              ? tabA
                  .getByRole("region", { name: "Search results" })
                  .locator("article")
                  .filter({
                    has: tabA.getByRole("link", { name: "cukta", exact: true }),
                  })
              : surface === "word"
                ? tabA.locator(
                    `article.definition[data-key="${fx.definitions.cukta1}"]`,
                  )
                : surface === "definition"
                  ? tabA.locator("article.definition").first()
                  : tabA.locator("section.definition").first();

          const scoreNode = container.locator(".judgment .score");
          const want =
            surface === "rafsi" || surface === "rafsi-pair"
              ? expected.pair[startMode]
              : expected.def[startMode];

          await expect(scoreNode).not.toHaveAttribute(
            "title",
            /Personal scores are not ready yet\./,
            { timeout: 15000 },
          );
          await expect(scoreNode).toHaveAttribute("aria-label", want.label, {
            timeout: 15000,
          });
          await expect(scoreNode).toHaveText(want.text);

          if (surface !== "search") {
            const details = container.locator("details.judgment-details");
            await details.locator("summary").click();
            if (startMode === "personal") {
              await expect(details).toContainText(
                "The score adds the weight of each reviewer in your personal view. This browser calculated it from this server's public ranking inputs and your private choices.",
              );
              await expect(details).not.toContainText(
                "The score adds the weight of each reviewer in the site view.",
              );
            } else {
              await expect(details).toContainText(
                "The score adds the weight of each reviewer in the site view.",
              );
              await expect(details).not.toContainText("in your personal view");
            }
          }
        } finally {
          await tabA.unroute("**/api/v1/words/**");
        }
      }
    }
  } finally {
    await ctx.close();
  }
});

async function holdFirstRanking(page: Page) {
  await page.clock.install();
  await page.addInitScript(() => {
    const counts = { sent: 0, stopped: 0 };
    Object.assign(window, { rankCounts: counts });
    window.Worker = class extends Worker {
      held = false;
      override postMessage(data: any, options?: any) {
        if (data?.type === "rank" && ++counts.sent === 1) {
          this.held = true;
          Object.assign(window, { releaseRank: () => super.postMessage(data, options) });
          return;
        }
        super.postMessage(data, options);
      }
      override terminate() {
        if (this.held) counts.stopped++;
        super.terminate();
      }
    };
  });
  await setViewMode(page, "personal");
  return () => page.evaluate(() => (window as any).rankCounts);
}

for (const surface of ["word", "definition", "rafsi", "search"]) {
  test(`personal limit on ${surface} offers Retry and leaves other scores available`, async ({ page }) => {
    const counts = await holdFirstRanking(page);
    const fx = fixture();
    if (surface === "search") {
      const word = await (await page.request.get(
        `/api/v1/words/${encodeURIComponent(fx.words.cukta)}?spelling=cukta&inputs=1`,
      )).json();
      await page.route("**/api/v1/search?**", (route) => {
        const lojban = new URL(route.request().url()).searchParams.get("group") === "lojban";
        const event = fx.definitions.cukta1;
        const hits = Array.from({ length: 20 }, (_, i) => ({
          word: { language: "jbo", spelling: "cukta" + i },
          word_id: "jvw1:" + i.toString(16).padStart(64, "0"),
          definitions: [event],
          match: "token",
          preview: { event, word_kind: "gismu", plain_text: "book", status: "active" },
        }));
        return route.fulfill({
          json: { snapshot: word.snapshot, view: word.view, hits: lojban ? [] : hits, next: null },
        });
      });
      await page.route("**/api/v1/words/**", (route) => route.fulfill({ json: word }));
    }
    const path = surface === "definition" ? `/definition/${encodeURIComponent(fx.definitions.cukta1)}`
      : surface === "search" ? "/search?q=book&lang=en"
      : surface === "rafsi" ? "/rafsi/cku" : "/word/cukta?lang=en";
    await navigateInApp(page, path);
    await expect.poll(counts).toEqual({ sent: 1, stopped: 0 });
    await page.clock.fastForward(60_001);
    const reason = page.getByText(/Ranking was not calculated\. .*too long/).first();
    await expect(reason).toBeVisible();
    const scores = page.locator('.score[aria-label*="in your personal view"]');
    if (surface === "search") await expect(scores).toHaveCount(19);
    if (surface === "word") {
      await navigateInApp(page, "/trust");
      await navigateInApp(page, path);
      await expect(reason).toBeVisible();
      expect(await counts()).toEqual({ sent: 1, stopped: 1 });
    }
    const details = page.locator(".judgment-details").first();
    if (surface === "rafsi") await details.locator("summary").click();
    await page.getByRole("button", { name: "Retry", exact: true }).first().click();
    await expect(reason).toHaveCount(0);
    if (surface === "search") await expect(scores).toHaveCount(20);
    else await expect(scores.first()).toBeVisible();
    if (surface === "rafsi") await expect(details.locator("summary")).toContainText("reviewer");
    if (surface === "word") {
      await navigateInApp(page, "/word/vlacku?lang=en");
      await expect(page.locator(`[data-key="${fx.definitions.vlacku}"]`).locator(scores)).toBeVisible();
    }
  });
}

test("personal limit leaves signing and search usable and stops abandoned work", async ({ page }) => {
  const counts = await holdFirstRanking(page);
  await createIdentity(page);
  await navigateInApp(page, "/word/cukta?lang=en");
  await expect.poll(counts).toEqual({ sent: 1, stopped: 0 });
  await page.route("**/api/v1/events", (route) => route.abort());
  const post = page.waitForRequest(
    (r) => r.method() === "POST" && r.url().endsWith("/api/v1/events"),
  );
  await page.locator("article.definition").first().getByRole("button", { name: "Endorse" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  expect((await post).postData()).toContain("signature");
  await navigateInApp(page, "/search?q=book&lang=en");
  await expect(page.locator('article .score[aria-label*="in your personal view"]').first()).toBeVisible();
  await expect.poll(async () => (await counts()).stopped).toBe(1);
});

for (const change of ["identity", "choices"]) {
  test(`personal limit drops the worker reply after a change of ${change}`, async ({ page }) => {
    const counts = await holdFirstRanking(page);
    const fx = fixture();
    await page.evaluate(async (id) => {
      const { Ranker } = await import(String("/src/data/ranker.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { getWord } = await import(String("/src/data/api.ts"));
      const word = await getWord(id, { inputs: true });
      const session = { identity: null };
      const ranker = new Ranker(new LocalStore(), session);
      const read = () => ranker.rank(id, word);
      Object.assign(window, { session, read, first: read() });
    }, fx.words.cukta);
    await expect.poll(counts).toEqual({ sent: 1, stopped: 0 });
    if (change === "choices")
      await setOverlay(page, {
        blocked: [{ identity: fx.identities.delegate, scope: allScope }],
      });
    else
      await page.evaluate((id) => {
        (window as any).session.identity = id;
      }, fx.identities.delegate);
    const [first, current] = await page.evaluate(async () => {
      const w = window as any;
      w.releaseRank();
      return [await w.first, await w.read()];
    });
    expect(first).toEqual(current);
    expect(await counts()).toEqual({ sent: 2, stopped: 0 });
  });
}
for (const surface of ["definition", "rafsi", "word"]) {
  test(`excluded ${surface} needs no personal calculation`, async ({ page }) => {
    const counts = await holdFirstRanking(page);
    const event = fixture().definitions.cukta1;
    await page.route("**/api/v1/words/**", async (route) => {
      const response = await route.fetch();
      const word = await response.json();
      Object.assign(word, { scores: [], layers: [], unavailable_scores: [] });
      if (surface !== "rafsi") Object.assign(word, { definitions: [], statuses: [] });
      if (surface !== "definition") {
        for (const pair of word.assignments) pair.status = "inactive";
      }
      await route.fulfill({ response, json: word });
    });
    await navigateInApp(page, surface === "definition" ? "/definition/" + encodeURIComponent(event)
      : surface === "rafsi" ? "/rafsi/cku" : "/word/cukta");
    const details = page.locator(".judgment-details").first();
    await details.locator("summary").click({ timeout: 5000 });
    const why = surface === "definition" ? "This definition has no rank in this view and snapshot." : "This pair is inactive";
    await expect(details).toContainText(why);
    await expect(page.locator(".judgment .score").first()).toHaveAttribute("title", new RegExp(why));
    await page.clock.fastForward(60_001);
    expect((await counts()).sent).toBe(0);
    await expect(page.getByText(/Ranking was not calculated|Personal scores are not ready/)).toHaveCount(0);
  });
}
