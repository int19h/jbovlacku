import { test, expect, type Page } from "@playwright/test";
import { corePath, fixture } from "./helpers.ts";
import { meaningService } from "./meaning-fixture.ts";

const SNAPSHOT = `sha256:${"a".repeat(64)}`;
const VIEW = `jve1:${"b".repeat(64)}`;

function remoteHit(index: number, withPreview = true) {
  const hex = index.toString(16).padStart(64, "0");
  return {
    word: { language: "jbo", spelling: `zbr${String(index).padStart(3, "0")}` },
    word_id: `jvw1:${hex}`,
    definitions: [`jve1:${hex}`],
    definition_count: 1,
    match: "token",
    ...(withPreview
      ? {
          preview: {
            event: `jve1:${hex}`,
            word_kind: "gismu",
            plain_text: `Synthetic definition ${index}.`,
            status: "active",
          },
        }
      : {}),
  };
}

test("comparison uses one relationship for other definitions, imported records, later batches, self, and non-definitions", async ({
  page,
}) => {
  const f = fixture();

  // 1. Other definition (cuktaRev vs cukta2): every label says Compared revision, never Parent.
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.definitions.cukta2)}`,
  );
  const cmp = page.locator("section[aria-labelledby='cmp-h']");
  await expect(cmp.getByRole("heading", { name: "Compare with another revision" })).toBeVisible();
  await expect(cmp.locator(".comparison-pair h4").first()).toHaveText("Compared revision");
  await expect(cmp.locator(".comparison-pair h4").nth(1)).toHaveText("This revision");
  await expect(cmp.getByText(/^Parent\b/)).toHaveCount(0);
  await cmp.getByText("Show exact values", { exact: true }).first().click();
  await expect(cmp.locator(".comparison-exact h4").first()).toHaveText("Compared revision");
  await expect(cmp.locator("p.meta").last()).toContainText(`Compared revision ${f.definitions.cukta2}`);

  // 2. Imported record (not parent): import evidence uses "in the compared revision".
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.definitions.imported)}`,
  );
  await expect(
    cmp.getByText("Import evidence is present in the compared revision and absent in this revision."),
  ).toBeVisible();
  await cmp.locator("[data-field='Import evidence']").getByText("Show exact values").click();
  await expect(
    cmp.locator("[data-field='Import evidence'] .comparison-exact h4").first(),
  ).toHaveText("Compared revision");

  // 3. Same ID: heading "Compare revisions", only self message, no second fetch or diff.
  let fetches = 0;
  const selfUrl = `/api/v1/events/${encodeURIComponent(f.definitions.cuktaRev)}`;
  await page.route(`**${selfUrl}*`, async (route) => {
    fetches += 1;
    await route.fallback();
  });
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.definitions.cuktaRev)}`,
  );
  await expect(cmp.getByRole("heading", { name: "Compare revisions", exact: true })).toBeVisible();
  await expect(cmp.getByText("You selected this revision itself.", { exact: true })).toBeVisible();
  await expect(cmp.locator(".comparison-fields")).toHaveCount(0);
  expect(fetches).toBe(1);
  await page.unroute(`**${selfUrl}*`);

  // 4. Judgment record: heading "Compare revisions", exact judgment message, no diff.
  const activity = await page.request.get(
    `/api/v1/identities/${encodeURIComponent(f.identities.curator)}/activity?limit=50`,
  );
  const judgmentId = (await activity.json()).items.find(
    (item: any) => item.action?.kind === "judgment.set",
  )?.id as string;
  expect(judgmentId).toMatch(/^jve1:/);
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(judgmentId)}`,
  );
  await expect(cmp.getByRole("heading", { name: "Compare revisions", exact: true })).toBeVisible();
  await expect(
    cmp.getByText("The selected record is a judgment (judgment.set). Only definitions can be compared."),
  ).toBeVisible();
  await expect(cmp.locator(".comparison-fields")).toHaveCount(0);

  // 5. Rafsi claim record: heading "Compare revisions", type message, no diff.
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.claim)}`,
  );
  await expect(cmp.getByRole("heading", { name: "Compare revisions", exact: true })).toBeVisible();
  await expect(
    cmp.getByText("The selected record has type rafsi.publish. Only definitions can be compared."),
  ).toBeVisible();
  await expect(cmp.locator(".comparison-fields")).toHaveCount(0);

  // 6. Second batch (>50 changed glosses) on another definition keeps "Compared revision".
  await page.goto("/");
  const synthetic = await page.evaluate(async (path) => {
    const core = await import(path);
    await core.initializeCore();
    const seed = new Uint8Array(32).fill(71);
    const word = { language: "jbo", spelling: "broda" };
    const mk = (nonce: string, glosses: { language: string; text: string; sense: null }[]) =>
      core.createEvent(
        seed,
        [],
        nonce,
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
          text: [["Synthetic comparison definition."]],
          glosses,
          classification: { kind: "gismu" },
          license: { expression: "CC0-1.0" },
        },
      );
    const a = mk("1".repeat(32), Array.from({ length: 55 }, (_, i) => ({ language: "en", text: `old${i}`, sense: null })));
    const b = mk("2".repeat(32), Array.from({ length: 55 }, (_, i) => ({ language: "en", text: `new${i}`, sense: null })));
    return { a, b };
  }, corePath);
  const byId = new Map<string, any>([
    [synthetic.a.envelope.id, synthetic.a],
    [synthetic.b.envelope.id, synthetic.b],
  ]);
  const byHash = new Map<string, any>([
    [synthetic.a.envelope.header.content.hash, synthetic.a.body],
    [synthetic.b.envelope.header.content.hash, synthetic.b.body],
  ]);
  await page.route("**/api/v1/events/*", async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    const rec = byId.get(id);
    if (!rec) return route.fallback();
    return route.fulfill({ json: rec.envelope });
  });
  await page.route("**/api/v1/bodies/*", async (route) => {
    const hash = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    const body = byHash.get(hash);
    if (!body) return route.fallback();
    return route.fulfill({ json: body });
  });
  await page.goto(
    `/definition/${encodeURIComponent(synthetic.b.envelope.id)}?compare=${encodeURIComponent(synthetic.a.envelope.id)}`,
  );
  await expect(cmp.getByRole("heading", { name: "Compare with another revision" })).toBeVisible();
  await cmp.getByRole("button", { name: /Show the next 50/ }).click();
  await expect(cmp.locator(".comparison-pair")).toHaveCount(55);
  await expect(cmp.locator(".comparison-pair").nth(54).locator("h4").first()).toHaveText("Compared revision");
  await expect(cmp.getByText(/^Parent\b/)).toHaveCount(0);

  // 7. Control: signed parent keeps Parent labels, and missing parent body keeps unavailable notice.
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.definitions.cukta1)}`,
  );
  await expect(cmp.getByRole("heading", { name: "Compare with the parent revision" })).toBeVisible();
  await expect(cmp.locator(".comparison-pair h4").first()).toHaveText("Parent");
  await expect(cmp.locator("p.meta").last()).toContainText(`Parent ${f.definitions.cukta1}`);

  const parentEnv = await (await page.request.get(`/api/v1/events/${encodeURIComponent(f.definitions.cukta1)}`)).json();
  const parentBodyUrl = `**/api/v1/bodies/${encodeURIComponent(parentEnv.header.content.hash)}*`;
  await page.route(parentBodyUrl, (route) =>
    route.fulfill({ status: 404, json: { code: "not_found", message: "Missing body" } }),
  );
  await page.goto(
    `/definition/${encodeURIComponent(f.definitions.cuktaRev)}?compare=${encodeURIComponent(f.definitions.cukta1)}`,
  );
  await expect(cmp.getByRole("heading", { name: "Compare with the parent revision" })).toBeVisible();
  await expect(
    cmp.getByText("One of the two bodies is unavailable, so the comparison cannot show changed fields."),
  ).toBeVisible();
  await page.unroute(parentBodyUrl);
});

test("lujvo etymology hint covers all languages and Settings matches the guide", async ({
  page,
}) => {
  await page.goto("/");
  const built = await page.evaluate(async (path) => {
    const core = await import(path);
    await core.initializeCore();
    const seed = new Uint8Array(32).fill(73);
    const word = { language: "jbo", spelling: "vlacku" };
    const mk = (nonce: string, language: string, ety: string[][] ) =>
      core.createEvent(
        seed,
        [],
        nonce,
        {
          kind: "definition.publish",
          word: core.wordId(word),
          language,
          parents: [],
          origin: "native",
        },
        {
          word,
          language,
          text: [[language === "en" ? "Dictionary." : "Dictionnaire."]],
          classification: { kind: "lujvo" },
          etymology: { text: ety, formation: null, compound: null },
          license: { expression: "CC0-1.0" },
        },
      );
    return {
      wordId: core.wordId(word),
      en: mk("3".repeat(32), "en", []),
      fr: mk("4".repeat(32), "fr", [["De valsi et cukta."]]),
    };
  }, corePath);
  const byId = new Map<string, any>([
    [built.en.envelope.id, built.en],
    [built.fr.envelope.id, built.fr],
  ]);
  const byHash = new Map<string, any>([
    [built.en.envelope.header.content.hash, built.en.body],
    [built.fr.envelope.header.content.hash, built.fr.body],
  ]);
  await page.route(`**/api/v1/words/${encodeURIComponent(built.wordId)}*`, async (route) => {
    const real = await (
      await route.fetch({
        url: new URL(`/api/v1/words/${encodeURIComponent(fixture().words.cukta)}?spelling=cukta`, page.url()).href,
      })
    ).json();
    const ids = [built.en.envelope.id, built.fr.envelope.id].sort();
    await route.fulfill({
      json: {
        ...real,
        word: { language: "jbo", spelling: "vlacku" },
        definitions: ids,
        languages: { [built.en.envelope.id]: "en", [built.fr.envelope.id]: "fr" },
        rafsi: [],
        assignments: [],
        layers: [ids],
        statuses: ids.map((event) => ({ ...real.statuses[0], event, state: "active" })),
        unavailable_scores: ids,
        scores: [],
      },
    });
  });
  let failFrenchBody = false;
  await page.route("**/api/v1/events/*", async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    const rec = byId.get(id);
    return rec ? route.fulfill({ json: rec.envelope }) : route.fallback();
  });
  await page.route("**/api/v1/bodies/*", async (route) => {
    const hash = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    if (failFrenchBody && hash === built.fr.envelope.header.content.hash)
      return route.fulfill({ status: 404, json: { code: "not_found", message: "Missing" } });
    const body = byHash.get(hash);
    return body ? route.fulfill({ json: body }) : route.fallback();
  });
  const expectedLine =
    "No structured composition is recorded for this lujvo. At least one definition has etymology information. Check all languages.";
  // On the English tab, the French body is not fetched yet so no composition claim appears.
  await page.goto("/word/vlacku?lang=en");
  await expect(page.locator("article.definition")).toHaveCount(1);
  await expect(page.locator(".composition-line")).toBeHidden();
  // On All, both bodies load and the hint names etymology across all languages.
  await page.goto("/word/vlacku?lang=all");
  await expect(page.locator("article.definition")).toHaveCount(2);
  await expect(page.locator(".composition-line")).toHaveText(expectedLine);
  // Control: if a definition body fails to load, stay silent about unknown composition.
  failFrenchBody = true;
  await page.goto("/word/vlacku?lang=all");
  await expect(page.locator("article.definition")).toHaveCount(1);
  await expect(page.locator(".composition-line")).toBeHidden();
  failFrenchBody = false;

  await page.goto("/preferences");
  await expect(page.locator("main h2")).toHaveText([
    "Languages",
    "Assistance",
    "Search",
    "Delivery",
    "Storage",
    "Export",
    "Appearance",
    "Optional services",
  ]);
  await expect(
    page.getByRole("checkbox", { name: "Show my judgments first on word pages" }),
  ).toBeVisible();
});

test("overlong search queries ask nobody and show only the length error", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByText("Type a word or a meaning to search.")).toBeVisible();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      searchMode: "remote",
      remoteSearchDisclosed: true,
    });
  });
  await page.goto("/about");
  await expect(page.getByRole("heading", { name: "About jbovlacku" })).toBeVisible();
  const calls: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    calls.push(new URL(route.request().url()).pathname);
    return route.abort("failed");
  });
  for (const query of ["z".repeat(4097), "a".repeat(4096) + "*", "w".repeat(9000)]) {
    calls.length = 0;
    await page.goto(`/search?${new URLSearchParams({ q: query, lang: "en" })}`);
    await expect(
      page.getByText("The search query is too long. Queries accept at most 4096 characters."),
    ).toBeVisible();
    expect(calls).toEqual([]);
    await expect(page.getByRole("searchbox", { name: "Search words and meanings" })).toHaveValue(query);
    await expect(page.getByLabel("Definition language")).toBeVisible();
    await expect(page.getByText("Pattern results match headwords first")).toHaveCount(0);
    await expect(page.getByText("No matches in this group.")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Add it" })).toHaveCount(0);
  }
  // Control: 4,096 UTF-16 units is accepted and sends a search request.
  calls.length = 0;
  await page.goto(`/search?${new URLSearchParams({ q: "z".repeat(4096), lang: "en" })}`);
  await expect.poll(() => calls.filter((p) => p === "/api/v1/search").length).toBeGreaterThan(0);
  await expect(page.getByText("The search query is too long.")).toHaveCount(0);
});

test("search collapses all-failed initial groups into one Retry search block and keeps partial or later errors separate", async ({
  page,
}) => {
  const meaning = await meaningService(page, 1);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      searchMode: "remote",
      remoteSearchDisclosed: true,
    });
  });

  type Mode = "same503" | "twoErrors" | "offline" | "ok" | "partial";
  let mode: Mode = "same503";
  let hold = false;
  let held = Promise.resolve();
  let release = () => {};
  let searchCalls = 0;
  const arm = () => {
    hold = true;
    held = new Promise<void>((r) => {
      release = r;
    });
  };
  await page.route("**/api/v1/words/**", (route) => route.abort());
  await page.route("**/api/v1/events/*", async (route) => route.fallback());
  await page.route("**/api/v1/search?*", async (route) => {
    const url = new URL(route.request().url());
    const grp = url.searchParams.get("group");
    const q = url.searchParams.get("q");
    searchCalls += 1;
    if (hold && q === "retryme") await held;
    if (mode === "same503") {
      return route.fulfill({
        status: 503,
        json: { code: "resource_unavailable", message: "Search index busy.", event: null, field: null },
      });
    }
    if (mode === "twoErrors") {
      return grp === "lojban"
        ? route.fulfill({
            status: 503,
            json: { code: "resource_unavailable", message: "Word index busy.", event: null, field: null },
          })
        : route.fulfill({
            status: 500,
            json: { code: "internal_error", message: "Definition store failed.", event: null, field: null },
          });
    }
    if (mode === "offline") return route.abort("failed");
    if (mode === "partial" && grp === "definitions") {
      return route.fulfill({
        status: 503,
        json: { code: "resource_unavailable", message: "Definitions temporarily down.", event: null, field: null },
      });
    }
    return route.fulfill({
      json: {
        snapshot: SNAPSHOT,
        view: VIEW,
        all_lojban: false,
        hits: grp === "definitions" ? [remoteHit(1)] : [],
        next: null,
      },
    });
  });

  // 1. Two identical 503s collapse to one block with one reason and one Retry search; retry does not restart consented AI.
  await page.goto("/search?q=retryme&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results.getByText("Results are unavailable.")).toHaveCount(1);
  await expect(results.getByText("Search index busy.")).toHaveCount(1);
  const retry = results.getByRole("button", { name: "Retry search", exact: true });
  await expect(retry).toHaveCount(1);
  // Consent to meaning search once, then retry lexical search and verify semantic calls stay 1.
  await page.getByRole("button", { name: "Allow meaning search" }).click();
  await expect(page.getByRole("region", { name: "Similar in meaning" }).locator("article")).toHaveCount(1);
  expect(meaning.calls).toHaveLength(1);
  arm();
  mode = "ok";
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(results).toContainText("Searching");
  release();
  hold = false;
  const defs = page.getByRole("region", { name: "Definitions", exact: true });
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(results.getByText("Results are unavailable.")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Similar in meaning" }).locator("article")).toHaveCount(1);
  expect(meaning.calls).toHaveLength(1);

  // 1b. If consented meaning search failed before Retry search, Retry search does not restart it by itself.
  mode = "same503";
  meaning.fail = true;
  await page.goto("/search?q=retryfailai&lang=en");
  await expect(results.getByRole("button", { name: "Retry search", exact: true })).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Similar in meaning" })).toContainText("Synthetic meaning failure.");
  const callsBefore = meaning.calls.length;
  mode = "ok";
  meaning.fail = false;
  await results.getByRole("button", { name: "Retry search", exact: true }).click();
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Try meaning search again" })).toBeVisible();
  expect(meaning.calls).toHaveLength(callsBefore);

  // 2. Two distinct errors keep both reasons once each under one Retry search.
  mode = "twoErrors";
  await page.goto("/search?q=twoerr&lang=en");
  await expect(results.getByText("Results are unavailable.")).toHaveCount(1);
  await expect(results.getByText("Word index busy.")).toHaveCount(1);
  await expect(results.getByText("Definition store failed.")).toHaveCount(1);
  await expect(results.getByRole("button", { name: "Retry search", exact: true })).toHaveCount(1);

  // 3. Single pattern failure uses the same block and Retry search.
  mode = "same503";
  await page.goto("/search?q=c*&lang=en");
  await expect(results.getByText("Results are unavailable.")).toHaveCount(1);
  await expect(results.getByRole("button", { name: "Retry search", exact: true })).toHaveCount(1);

  // 4. Offline failure keeps the Settings link once and recovers on Retry search.
  mode = "offline";
  await page.goto("/search?q=offq&lang=en");
  await expect(results.getByText("Results are unavailable.")).toHaveCount(1);
  await expect(results.getByRole("link", { name: "Settings", exact: true })).toHaveCount(1);
  const offRetry = results.getByRole("button", { name: "Retry search", exact: true });
  await expect(offRetry).toHaveCount(1);
  mode = "ok";
  await offRetry.click();
  await expect(defs.locator("article")).toHaveCount(1);

  // 5. A new query submitted during a held Retry search wins over the late retry.
  mode = "same503";
  await page.goto("/search?q=retryme&lang=en");
  await expect(results.getByRole("button", { name: "Retry search", exact: true })).toBeVisible();
  arm();
  mode = "ok";
  await results.getByRole("button", { name: "Retry search", exact: true }).click();
  const searchBox = page.getByRole("searchbox", { name: "Search words and meanings" });
  await searchBox.fill("freshquery");
  await searchBox.press("Enter");
  await expect(page).toHaveURL(/q=freshquery/);
  await expect(defs.locator("article")).toHaveCount(1);
  release();
  hold = false;
  await expect(page).toHaveURL(/q=freshquery/);
  await expect(defs.locator("article")).toHaveCount(1);

  // 6. Control: one working group (even empty) keeps that group and the failed group's own retry.
  mode = "partial";
  await page.goto("/search?q=partq&lang=en");
  await expect(results.getByText("No matches in this group.")).toHaveCount(1);
  await expect(results.getByText("Definitions temporarily down.")).toHaveCount(1);
  await expect(results.getByRole("button", { name: "Retry reading", exact: true })).toHaveCount(1);

  // 7. Control: later-page failure keeps page 1 hits and never collapses into initial failure.
  await page.unroute("**/api/v1/search?*");
  await page.route("**/api/v1/search?*", (route) => {
    const url = new URL(route.request().url());
    const grp = url.searchParams.get("group");
    if (url.searchParams.get("after"))
      return route.fulfill({
        status: 503,
        json: { code: "resource_unavailable", message: "Page two failed.", event: null, field: null },
      });
    return route.fulfill({
      json: {
        snapshot: SNAPSHOT,
        view: VIEW,
        all_lojban: false,
        hits: grp === "definitions" ? [remoteHit(1)] : [],
        next: grp === "definitions" ? "cur-page-2" : null,
      },
    });
  });
  await page.goto("/search?q=paging&lang=en");
  await expect(defs.locator("article")).toHaveCount(1);
  await defs.getByRole("button", { name: "Show more" }).click();
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(defs.getByText("Page two failed.")).toBeVisible();
  await expect(results.getByRole("button", { name: "Retry search", exact: true })).toHaveCount(0);
});

test("initial failure in one group and Show more failure in the other keep separate messages and retries and both recover", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      searchMode: "remote",
      remoteSearchDisclosed: true,
    });
  });
  let lojbanFails = true;
  let pageTwoFails = true;
  await page.route("**/api/v1/words/**", (route) => route.abort());
  await page.route("**/api/v1/search?*", (route) => {
    const url = new URL(route.request().url());
    const grp = url.searchParams.get("group");
    const after = url.searchParams.get("after");
    if (grp === "lojban") {
      if (lojbanFails)
        return route.fulfill({
          status: 503,
          json: { code: "resource_unavailable", message: "Lojban index busy.", event: null, field: null },
        });
      return route.fulfill({
        json: {
          snapshot: SNAPSHOT,
          view: VIEW,
          all_lojban: false,
          hits: [{ ...remoteHit(10), match: "headword" }],
          next: null,
        },
      });
    }
    if (after === "page2") {
      if (pageTwoFails)
        return route.fulfill({
          status: 503,
          json: { code: "resource_unavailable", message: "Definitions page two busy.", event: null, field: null },
        });
      return route.fulfill({
        json: { snapshot: SNAPSHOT, view: VIEW, all_lojban: false, hits: [remoteHit(2)], next: null },
      });
    }
    return route.fulfill({
      json: { snapshot: SNAPSHOT, view: VIEW, all_lojban: false, hits: [remoteHit(1)], next: "page2" },
    });
  });
  await page.goto("/search?q=meetboth&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  const words = page.getByRole("region", { name: "Lojban words", exact: true });
  const defs = page.getByRole("region", { name: "Definitions", exact: true });
  await expect(words.getByText("Lojban index busy.")).toHaveCount(1);
  await expect(words.getByRole("button", { name: "Retry reading", exact: true })).toHaveCount(1);
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(results.getByRole("button", { name: "Retry search", exact: true })).toHaveCount(0);

  const more = defs.getByRole("button", { name: "Show more", exact: true });
  await expect(more).toBeEnabled();
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(defs.locator(".end-line").getByText("Definitions page two busy.")).toHaveCount(1);
  await expect(defs.getByText("Definitions page two busy.")).toHaveCount(1);
  const defsRetry = defs.locator(".end-line").getByRole("button", { name: "Retry reading", exact: true });
  await expect(defsRetry).toHaveCount(1);
  await expect(defsRetry).toBeFocused();
  await expect(words.getByText("Lojban index busy.")).toHaveCount(1);
  await expect(words.getByRole("button", { name: "Retry reading", exact: true })).toHaveCount(1);

  pageTwoFails = false;
  await page.keyboard.press("Enter");
  await expect(defs.locator("article")).toHaveCount(2);
  await expect(defs.locator(".read-error")).toHaveCount(0);
  await expect(defs.locator("article .hw").nth(1)).toBeFocused();
  await expect(words.getByText("Lojban index busy.")).toHaveCount(1);

  lojbanFails = false;
  await words.getByRole("button", { name: "Retry reading", exact: true }).click();
  await expect(words.locator("article")).toHaveCount(1);
  await expect(defs.locator("article")).toHaveCount(2);
  await expect(results.locator(".read-error")).toHaveCount(0);
  await expect(results.getByRole("button", { name: "Retry reading", exact: true })).toHaveCount(0);
});

test("search hits cover all four combinations of text and rank in site and personal views", async ({
  page,
}) => {
  const f = fixture();
  const realWordRes = await page.request.get(
    `/api/v1/words/${encodeURIComponent(f.words.cukta)}?spelling=cukta&inputs=1`,
  );
  const realWord = await realWordRes.json();
  const cuktaEnv = await (
    await page.request.get(`/api/v1/events/${encodeURIComponent(f.definitions.cukta1)}`)
  ).json();
  const W_NORANK_TEXT = `jvw1:${"1".repeat(64)}`;
  const W_RANK_NOTEXT = `jvw1:${"2".repeat(64)}`;
  const W_NORANK_NOTEXT = `jvw1:${"3".repeat(64)}`;
  const DEF_NORANK_1 = `jve1:${"4".repeat(64)}`;
  const DEF_NORANK_2 = `jve1:${"5".repeat(64)}`;
  const NO_RANK_MSG = "This definition has no rank in this view and snapshot.";
  const emptyWord = {
    ...realWord,
    definitions: [],
    rafsi: [],
    assignments: [],
    layers: [],
    statuses: [],
    scores: [],
    unavailable_scores: [],
  };
  const fourHits = [
    {
      word: { language: "jbo", spelling: "cukta" },
      word_id: f.words.cukta,
      definitions: [f.definitions.cukta1],
      definition_count: 1,
      match: "token",
      preview: {
        event: f.definitions.cukta1,
        word_kind: "gismu",
        plain_text: "Ranked with text.",
        status: "active",
      },
    },
    {
      word: { language: "jbo", spelling: "klama" },
      word_id: W_NORANK_TEXT,
      definitions: [DEF_NORANK_1],
      definition_count: 1,
      match: "token",
      preview: {
        event: DEF_NORANK_1,
        word_kind: "gismu",
        plain_text: "Unranked with text.",
        status: "active",
      },
    },
    {
      word: { language: "jbo", spelling: "blanu" },
      word_id: W_RANK_NOTEXT,
      definitions: [f.definitions.cukta1],
      definition_count: 1,
      match: "token",
    },
    {
      word: { language: "jbo", spelling: "pluka" },
      word_id: W_NORANK_NOTEXT,
      definitions: [DEF_NORANK_2],
      definition_count: 1,
      match: "token",
    },
  ];
  let servedHits = fourHits;
  let rankingBaseCalls = 0;
  let releaseBase = () => {};
  let baseGate: Promise<void> | null = null;
  await page.route("**/api/v1/search?*", (route) => {
    const grp = new URL(route.request().url()).searchParams.get("group");
    return route.fulfill({
      json: {
        snapshot: realWord.snapshot,
        view: realWord.view,
        all_lojban: false,
        hits: grp === "definitions" ? servedHits : [],
        next: null,
      },
    });
  });
  await page.route("**/api/v1/words/*", (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    if (id === f.words.cukta || id === W_RANK_NOTEXT)
      return route.fulfill({ json: realWord });
    if (id === W_NORANK_TEXT || id === W_NORANK_NOTEXT)
      return route.fulfill({ json: emptyWord });
    return route.fallback();
  });
  await page.route(`**/api/v1/bodies/${encodeURIComponent(cuktaEnv.header.content.hash)}*`, (route) =>
    route.fulfill({ status: 404, json: { code: "missing", message: "Missing body" } }),
  );
  await page.route("**/api/v1/events/*", (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    if (id === DEF_NORANK_1 || id === DEF_NORANK_2)
      return route.fulfill({ status: 404, json: { code: "not_found", message: "Missing" } });
    return route.fallback();
  });
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    rankingBaseCalls += 1;
    if (baseGate) await baseGate;
    return route.continue();
  });

  // 1. Site view: all four combinations.
  await page.goto("/");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      viewMode: "site",
      searchMode: "remote",
      remoteSearchDisclosed: true,
    });
  });
  await page.goto("/search?q=combos&lang=en");
  const defs = page.getByRole("region", { name: "Definitions", exact: true });
  const rows = defs.locator("article.hit");
  await expect(rows).toHaveCount(4);
  // Row 0: text + rank -> arrows and numeric score.
  await expect(rows.nth(0).getByRole("button", { name: "Endorse" })).toBeVisible();
  await expect(rows.nth(0).locator(".score:not(.unavailable)")).toBeVisible();
  // Row 1: text + noRank -> arrows and noRank reason in score title/aria-label.
  await expect(rows.nth(1).getByRole("button", { name: "Endorse" })).toBeVisible();
  await expect(rows.nth(1).locator(".score")).toHaveAttribute("title", NO_RANK_MSG);
  await expect(rows.nth(1).locator(".score")).toHaveAttribute("aria-label", NO_RANK_MSG);
  // Row 2: noText + rank -> no arrows, Score details shows numeric score.
  await expect(rows.nth(2)).toContainText("Preview unavailable.");
  await expect(rows.nth(2).getByRole("button", { name: "Endorse" })).toHaveCount(0);
  await expect(rows.nth(2).getByRole("button", { name: "Oppose" })).toHaveCount(0);
  const siteRankDetails = rows.nth(2).locator("details.judgment-details");
  await expect(siteRankDetails).toBeVisible();
  await siteRankDetails.locator("summary").click();
  await expect(siteRankDetails).toContainText("Direct reviewers");
  // Row 3: noText + noRank -> no arrows, Score details shows noRank reason.
  await expect(rows.nth(3)).toContainText("Preview unavailable.");
  await expect(rows.nth(3).getByRole("button", { name: "Endorse" })).toHaveCount(0);
  const siteNoRankDetails = rows.nth(3).locator("details.judgment-details");
  await siteNoRankDetails.locator("summary").click();
  await expect(siteNoRankDetails).toContainText(NO_RANK_MSG);

  // 2. Personal view: unranked hits alone start no ranking calculation.
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      viewMode: "personal",
      searchMode: "remote",
      remoteSearchDisclosed: true,
    });
  });
  servedHits = [fourHits[1], fourHits[3]];
  rankingBaseCalls = 0;
  await page.goto("/search?q=norankonly&lang=en");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator(".score")).toHaveAttribute("title", NO_RANK_MSG);
  await expect(rows.nth(1).locator("details.judgment-details")).toBeVisible();
  await rows.nth(1).locator("details.judgment-details summary").click();
  await expect(rows.nth(1).locator("details.judgment-details")).toContainText(NO_RANK_MSG);
  expect(rankingBaseCalls).toBe(0);

  // 3. Personal view: all four combinations, including in-place repaint of open Score details.
  servedHits = fourHits;
  baseGate = new Promise<void>((resolve) => {
    releaseBase = resolve;
  });
  await page.goto("/search?q=personalcombos&lang=en");
  await expect(rows).toHaveCount(4);
  // Open Row 2 (noText + rank) disclosure while personal scores are still loading.
  const persRankDetails = rows.nth(2).locator("details.judgment-details");
  await expect(persRankDetails).toBeVisible();
  await persRankDetails.locator("summary").click();
  await expect(persRankDetails).toHaveAttribute("open", "");
  await expect(persRankDetails).toContainText("Personal scores are not ready yet.");
  // Unranked rows already show noRank without waiting for ranking-base.
  await expect(rows.nth(1).locator(".score")).toHaveAttribute("title", NO_RANK_MSG);
  const persNoRankDetails = rows.nth(3).locator("details.judgment-details");
  await persNoRankDetails.locator("summary").click();
  await expect(persNoRankDetails).toContainText(NO_RANK_MSG);
  // Release ranking-base: Row 0 settles, and Row 2's already-open disclosure updates in place.
  releaseBase();
  baseGate = null;
  await expect(rows.nth(0).getByRole("button", { name: "Endorse" })).toBeVisible();
  await expect(rows.nth(0).locator(".score:not(.unavailable)")).toBeVisible();
  await expect(rows.nth(2).getByRole("button", { name: "Endorse" })).toHaveCount(0);
  await expect(persRankDetails).toHaveAttribute("open", "");
  await expect(persRankDetails).toContainText("Direct reviewers");
});

test("wizard first step marks retired definitions and does not count them as active", async ({
  page,
}) => {
  const f = fixture();
  await page.goto("/");
  await page.evaluate(
    async ({ view }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.put("packages", "en", {
        version: 3,
        snapshot: "sha256:" + "a".repeat(64),
        search_view: view,
        entries: [
          {
            event: "jve1:" + "a".repeat(64),
            word: { language: "jbo", spelling: "blanu" },
            language: "en",
            glosses: [],
            plain_text: "A retired meaning.",
            classification: { kind: "gismu", selmaho: [] },
            body: null,
            issuer: "ed25519:" + "1".repeat(64),
            notes: false,
            rafsi: [],
            rafsi_complete: true,
            attribution: null,
            search_status: "retired",
          },
          {
            event: "jve1:" + "b".repeat(64),
            word: { language: "jbo", spelling: "klama" },
            language: "en",
            glosses: [],
            plain_text: "An active meaning.",
            classification: { kind: "gismu", selmaho: [] },
            body: null,
            issuer: "ed25519:" + "1".repeat(64),
            notes: false,
            rafsi: [],
            rafsi_complete: true,
            attribution: null,
            search_status: "active",
          },
          {
            event: "jve1:" + "c".repeat(64),
            word: { language: "jbo", spelling: "klama" },
            language: "en",
            glosses: [],
            plain_text: "An older retired meaning.",
            classification: { kind: "gismu", selmaho: [] },
            body: null,
            issuer: "ed25519:" + "1".repeat(64),
            notes: false,
            rafsi: [],
            rafsi_complete: true,
            attribution: null,
            search_status: "retired",
          },
        ],
      });
    },
    { view: f.view },
  );

  // 1. Only retired definition in local package.
  await page.goto("/new/meaning?word=blanu");
  const typed = page.locator('div[aria-label="Typed word"]');
  await expect(typed).toContainText("Already exists: blanu (1 retired result).");
  await expect(typed).not.toContainText("All definitions written for this word are retired");
  await expect(typed.locator("li").first()).toContainText("Retired");

  // 2. Mix of 1 active and 1 retired in local package.
  await page.goto("/new/meaning?word=klama");
  await expect(typed).toContainText("Already exists: klama (1 active, 1 retired result).");
  await expect(typed.locator("li").filter({ hasText: "An active meaning." })).not.toContainText("Retired");
  await expect(typed.locator("li").filter({ hasText: "An older retired meaning." })).toContainText("Retired");

  let conflict = false;
  // 3. Server check with only retired definitions marks them and does not count them as active.
  await page.route(`**/api/v1/words/${encodeURIComponent(f.words.cukta)}*`, async (route) => {
    const real = await (await route.fetch()).json();
    await route.fulfill({
      json: {
        ...real,
        definitions: conflict ? [f.definitions.cukta1, f.definitions.cukta2] : [f.definitions.cukta1],
        statuses: [{ ...real.statuses[0], event: f.definitions.cukta1, state: "deprecated" },
          ...(conflict ? [{ ...real.statuses[1], event: f.definitions.cukta2, state: "conflicted" }] : [])],
      },
    });
  });
  await page.goto("/new/meaning?word=cukta");
  await typed.getByRole("button", { name: "Check this word on the server" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Check", exact: true }).click();
  await expect(typed).toContainText("All definitions written for this word are retired: cukta (1 retired).");
  await expect(typed.locator("li").first()).toContainText("Retired");
  conflict = true;
  await page.goto("/new/meaning?word=cukta");
  await typed.getByRole("button", { name: "Check this word on the server" }).click();
  await page.locator("dialog[open]").getByRole("button", { name: "Check", exact: true }).click();
  await expect(typed).toContainText("Already exists: cukta (1 retired).");
});

test("only Retry reading inside Similar in meaning starts a meaning search", async ({
  page,
}) => {
  const realManifest = await (await page.request.get("/api/v1/manifest")).json();
  const meaning = await meaningService(page, 1);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      searchMode: "remote",
      remoteSearchDisclosed: true,
    });
  });

  await page.goto("/search?q=seed&lang=en");
  const meaningRegion = page.getByRole("region", { name: "Similar in meaning" });
  await meaningRegion.getByRole("button", { name: "Allow meaning search" }).click();
  await expect(meaningRegion.locator("article")).toHaveCount(1);

  await page.route("**/api/v1/words/**", (route) => route.abort());
  let failMode: "none" | "partial" | "starting" | "all" = "partial";
  let lexicalCalls = 0;
  await page.route("**/api/v1/search?*", (route) => {
    lexicalCalls++;
    const grp = new URL(route.request().url()).searchParams.get("group");
    if (failMode === "all" || (failMode !== "none" && grp === "definitions"))
      return route.fulfill({
        status: 503,
        headers: failMode === "starting" ? { "retry-after": "60" } : {},
        json: {
          code: failMode === "starting" ? "starting" : "resource_unavailable",
          message: failMode === "starting" ? "The server is starting." : "Definitions temporarily down.",
          event: null,
          field: null,
        },
      });
    return route.fulfill({
      json: {
        snapshot: realManifest.snapshot,
        view: fixture().view,
        all_lojban: true,
        hits: grp === "lojban" ? [{ ...remoteHit(1), match: "headword" }] : [remoteHit(2)],
        next: null,
      },
    });
  });

  const defs = page.getByRole("region", { name: "Definitions", exact: true });
  const words = page.getByRole("region", { name: "Lojban words", exact: true });

  // 1. Partial failure + failed meaning search: group "Retry reading" sends 0 meaning requests.
  failMode = "partial";
  meaning.fail = true;
  await page.goto("/search?q=partfail&lang=en");
  await expect(words.locator("article")).toHaveCount(1);
  await expect(defs.getByRole("button", { name: "Retry reading", exact: true })).toBeVisible();
  await expect(meaningRegion).toContainText("Synthetic meaning failure.");
  let before = meaning.calls.length;
  failMode = "none";
  meaning.fail = false;
  await defs.getByRole("button", { name: "Retry reading", exact: true }).click();
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(meaningRegion.getByRole("button", { name: "Retry reading" })).toBeVisible();
  expect(meaning.calls.length - before).toBe(0);

  const reads = lexicalCalls;
  await meaningRegion.getByRole("button", { name: "Retry reading" }).click();
  await expect(meaningRegion.locator("article")).toHaveCount(1);
  expect(lexicalCalls).toBe(reads);

  // 2. Partial failure + held (in-flight) meaning search: group "Retry reading" sends 0 meaning requests.
  failMode = "partial";
  let sawRunning = () => {};
  const runningStarted = new Promise<void>((r) => { sawRunning = r; });
  let releaseRunning = () => {};
  meaning.onSemanticCall = () => sawRunning();
  meaning.holdSemantic = () => new Promise<void>((r) => { releaseRunning = r; });
  await page.goto("/search?q=partrunning&lang=en");
  await expect(words.locator("article")).toHaveCount(1);
  await expect(defs.getByRole("button", { name: "Retry reading", exact: true })).toBeVisible();
  await runningStarted;
  before = meaning.calls.length;
  meaning.onSemanticCall = null;
  meaning.holdSemantic = null;
  failMode = "none";
  await defs.getByRole("button", { name: "Retry reading", exact: true }).click();
  releaseRunning();
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(meaningRegion.locator("article")).toHaveCount(1);
  expect(meaning.calls.length - before).toBe(0);

  // 3. Partial failure + saved meaning search: group "Retry reading" keeps existing meaning results.
  failMode = "partial";
  await page.goto("/search?q=partsaved&lang=en");
  await expect(defs.getByRole("button", { name: "Retry reading", exact: true })).toBeVisible();
  await expect(meaningRegion.locator("article")).toHaveCount(1);
  before = meaning.calls.length;
  failMode = "none";
  await defs.getByRole("button", { name: "Retry reading", exact: true }).click();
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(meaningRegion.locator("article")).toHaveCount(1);
  expect(meaning.calls.length - before).toBe(0);

  // 4. Bottom Page status notice + failed meaning search: "Retry reading" sends 0 meaning requests.
  failMode = "starting";
  meaning.fail = true;
  await page.goto("/search?q=startnotice&lang=en");
  const pageStatus = page.getByRole("region", { name: "Page status" });
  await expect(pageStatus.getByRole("button", { name: "Retry reading", exact: true })).toBeVisible();
  await expect(meaningRegion).toContainText("Synthetic meaning failure.");
  before = meaning.calls.length;
  failMode = "none";
  meaning.fail = false;
  await pageStatus.getByRole("button", { name: "Retry reading", exact: true }).click();
  await expect(defs.locator("article")).toHaveCount(1);
  await expect(meaningRegion.getByRole("button", { name: "Try meaning search again" })).toBeVisible();
  expect(meaning.calls.length - before).toBe(0);

  // 5. After Retry search left dictionaryMeaning === null, "Retry reading" inside Similar in meaning runs in one press.
  failMode = "all";
  meaning.fail = true;
  await page.goto("/search?q=meaningretry&lang=en");
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results.getByRole("button", { name: "Retry search", exact: true })).toBeVisible();
  await expect(meaningRegion).toContainText("Synthetic meaning failure.");
  failMode = "none";
  await results.getByRole("button", { name: "Retry search", exact: true }).click();
  await expect(defs.locator("article")).toHaveCount(1);
  await meaningRegion.getByRole("button", { name: "Try meaning search again" }).click();
  await expect(meaningRegion).toContainText("Synthetic meaning failure.");
  const meaningRetry = meaningRegion.getByRole("button", { name: "Retry reading", exact: true });
  await expect(meaningRetry).toBeVisible();
  meaning.fail = false;
  before = meaning.calls.length;
  await meaningRetry.click();
  await expect(meaningRegion.locator("article")).toHaveCount(1);
  expect(meaning.calls.length - before).toBe(1);
});

test("retired search hits match word-page score wording in both views, in Similar in meaning, and in saved packages", async ({
  page,
}) => {
  const f = fixture();
  const realWord = await (
    await page.request.get(`/api/v1/words/${encodeURIComponent(f.words.cukta)}?spelling=cukta&inputs=1`)
  ).json();
  const cuktaEnv = await (
    await page.request.get(`/api/v1/events/${encodeURIComponent(f.definitions.cukta1)}`)
  ).json();
  const meaning = await meaningService(page, 1);
  const meaningRec = meaning.records[0];

  const RETIRED_TITLE = "Retired. Its judgments do not count toward its score.";
  const RETIRED_ARIA = "Retired definition. Its judgments do not count toward its score.";
  const RETIRED_NOTE =
    "This definition is retired. Its judgments stay on record but do not count toward its score.";
  const RET_W1 = `jvw1:${"8".repeat(64)}`;
  const RET_W2 = `jvw1:${"9".repeat(64)}`;
  const zero = { numerator: "0", denominator: "1" };
  const retiredWordFor = (event: string) => ({
    ...realWord,
    definitions: [event],
    layers: [],
    statuses: [{ ...realWord.statuses[0], event, state: "deprecated" }],
    scores: [
      {
        target: event,
        support: [zero, zero],
        opposition: [zero, zero],
        net: [zero, zero],
        direct_reviewers: 0,
        status: "deprecated",
      },
    ],
    unavailable_scores: [],
    ranking_inputs: realWord.ranking_inputs
      ? {
          ...realWord.ranking_inputs,
          publications: [
            {
              ...realWord.ranking_inputs.publications.find((p: any) => p.id === f.definitions.cukta1),
              id: event,
              status: "deprecated",
            },
          ],
          judgments: {},
        }
      : undefined,
  });

  await page.route("**/api/v1/search?*", (route) => {
    const grp = new URL(route.request().url()).searchParams.get("group");
    return route.fulfill({
      json: {
        snapshot: realWord.snapshot,
        view: realWord.view,
        all_lojban: false,
        hits:
          grp === "definitions"
            ? [
                {
                  word: { language: "jbo", spelling: "cukta" },
                  word_id: RET_W1,
                  definitions: [f.definitions.cukta1],
                  definition_count: 1,
                  match: "token",
                  preview: {
                    event: f.definitions.cukta1,
                    word_kind: "gismu",
                    plain_text: "Retired with text.",
                    status: "retired",
                  },
                },
                {
                  word: { language: "jbo", spelling: "klama" },
                  word_id: RET_W2,
                  definitions: [f.definitions.cukta1],
                  definition_count: 1,
                  match: "token",
                },
              ]
            : [],
        next: null,
      },
    });
  });
  await page.route("**/api/v1/words/*", (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() ?? "");
    if (id === RET_W1 || id === RET_W2)
      return route.fulfill({ json: retiredWordFor(f.definitions.cukta1) });
    if (id === meaningRec.word)
      return route.fulfill({ json: retiredWordFor(meaningRec.envelope.id) });
    return route.fallback();
  });
  await page.route(`**/api/v1/bodies/${encodeURIComponent(cuktaEnv.header.content.hash)}*`, (route) =>
    route.fulfill({ status: 404, json: { code: "missing", message: "Missing body" } }),
  );

  for (const viewMode of ["site", "personal"] as const) {
    await page.evaluate(async (mode) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({
        viewMode: mode,
        searchMode: "remote",
        remoteSearchDisclosed: true,
      });
    }, viewMode);

    await page.goto(`/search?q=ret${viewMode}&lang=en&retired=1`);
    const defs = page.getByRole("region", { name: "Definitions", exact: true });
    const rows = defs.locator("article.hit");
    await expect(rows).toHaveCount(2);

    // Server retired hit with text.
    await expect(rows.nth(0).locator(".score:not(.unavailable)")).toHaveAttribute("title", RETIRED_TITLE);
    await expect(rows.nth(0).locator(".score:not(.unavailable)")).toHaveAttribute("aria-label", RETIRED_ARIA);

    // Server retired hit without text.
    await expect(rows.nth(1).getByRole("button", { name: "Endorse" })).toHaveCount(0);
    const details = rows.nth(1).locator("details.judgment-details");
    await expect(details).toBeVisible();
    await details.locator("summary").click();
    await expect(details).toContainText("Direct reviewers");
    await expect(details).toContainText(RETIRED_NOTE);
    await expect(details).not.toContainText("No judgments yet.");

    // Similar in meaning retired hit.
    const meaningRegion = page.getByRole("region", { name: "Similar in meaning" });
    if (viewMode === "site")
      await meaningRegion.getByRole("button", { name: "Allow meaning search" }).click();
    const meaningHit = meaningRegion.locator("article.hit").first();
    await expect(meaningHit.locator(".score:not(.unavailable)")).toHaveAttribute("title", RETIRED_TITLE);
    await expect(meaningHit.locator(".score:not(.unavailable)")).toHaveAttribute("aria-label", RETIRED_ARIA);
  }

  // Saved package: matching view knows retired status; another view does not claim retired.
  await page.evaluate(
    async ({ view }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.setPreferences({
        viewMode: "site",
        searchMode: "local",
        useAiAssistance: false,
      });
      await store.put("packages", "en", {
        version: 3,
        snapshot: "sha256:" + "a".repeat(64),
        search_view: view,
        entries: [
          {
            event: "jve1:" + "a".repeat(64),
            word: { language: "jbo", spelling: "blanu" },
            language: "en",
            glosses: [],
            plain_text: "Saved package retired hit.",
            classification: { kind: "gismu", selmaho: [] },
            body: null,
            issuer: "ed25519:" + "1".repeat(64),
            notes: false,
            rafsi: [],
            rafsi_complete: true,
            attribution: null,
            search_status: "retired",
          },
        ],
      });
    },
    { view: f.view },
  );
  await page.goto("/search?q=blanu&lang=en&retired=1");
  const localRow = page.getByRole("region", { name: "Lojban words", exact: true }).locator("article.hit").first();
  await expect(localRow).toContainText("Retired result");
  await expect(localRow.locator(".score.unavailable")).toHaveAttribute(
    "title",
    "Score unavailable. No numeric score is assumed.",
  );
});

for (const failed of ["lojban", "definitions"])
  test(`retrying ${failed} keeps the other group's rows, cursor and meaning results`, async ({ page }) => {
    const meaning = await meaningService(page, 1);
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({ searchMode: "remote", remoteSearchDisclosed: true });
    });
    let attempts = 0;
    const cursors: (string | null)[] = [];
    await page.route("**/api/v1/words/**", route => route.abort());
    await page.route("**/api/v1/search?*", route => {
      const params = new URL(route.request().url()).searchParams;
      const group = params.get("group");
      const after = params.get("after");
      if (group !== failed) cursors.push(after);
      else if (++attempts < 3)
        return route.fulfill({ status: 503, json: { code: "resource_unavailable", message: `Busy ${attempts}.`, event: null, field: null } });
      const index = group === failed ? 4 : Number(after ?? 1);
      return route.fulfill({ json: {
        snapshot: SNAPSHOT, view: VIEW, all_lojban: true,
        hits: [{ ...remoteHit(index), match: group === "lojban" ? "headword" : "token" }],
        next: index < 3 ? String(index + 1) : null,
      } });
    });
    await page.goto("/search?q=milk&lang=en");
    const words = page.getByRole("region", { name: "Lojban words", exact: true });
    const defs = page.getByRole("region", { name: "Definitions", exact: true });
    const [bad, good] = failed === "lojban" ? [words, defs] : [defs, words];
    const similar = page.getByRole("region", { name: "Similar in meaning" });
    await similar.getByRole("button", { name: "Allow meaning search" }).click();
    await expect(similar.locator("article")).toHaveCount(1);
    const more = good.getByRole("button", { name: "Show more" });
    await more.click();
    await expect(good.locator("article")).toHaveCount(2);
    const retry = bad.getByRole("button", { name: "Retry reading" });
    await retry.click();
    await expect(bad).toContainText("Busy 2.");
    await expect(good.locator("article")).toHaveCount(2);
    await retry.click();
    await expect(bad.locator("article")).toHaveCount(1);
    await more.click();
    await expect(good.locator("article")).toHaveCount(3);
    expect(cursors).toEqual([null, "2", "3"]);
    await expect(similar.locator("article")).toHaveCount(1);
    expect(meaning.calls).toHaveLength(1);
  });

test("a refused view offers no retry for all-failed, single-group, Show more, or meaning search", async ({
  page,
}) => {
  const meaning = await meaningService(page, 1);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({
      searchMode: "remote",
      remoteSearchDisclosed: true,
    });
  });
  const refused = () => ({
    status: 422,
    json: {
      code: "view_not_offered",
      message: `This server does not offer view ${VIEW}.`,
      event: VIEW,
      field: "view",
    },
  });
  let mode: "all" | "one" | "more" = "all";
  let refuseMeaning = false;
  await page.route("**/api/v1/words/**", (route) => route.abort());
  await page.route("**/api/v1/search/semantic", (route) =>
    refuseMeaning ? route.fulfill(refused()) : route.fallback(),
  );
  await page.route("**/api/v1/search?*", (route) => {
    const url = new URL(route.request().url());
    const grp = url.searchParams.get("group");
    const after = url.searchParams.get("after");
    if (mode === "all")
      return grp === "lojban"
        ? route.fulfill({
            status: 503,
            json: { code: "resource_unavailable", message: "Lojban busy.", event: null, field: null },
          })
        : route.fulfill(refused());
    if (mode === "one" && grp === "definitions") return route.fulfill(refused());
    if (mode === "more" && after) return route.fulfill(refused());
    return route.fulfill({
      json: {
        snapshot: SNAPSHOT,
        view: VIEW,
        all_lojban: false,
        hits: grp === "lojban" ? [{ ...remoteHit(1), match: "headword" }] : mode === "more" ? Array.from({ length: 20 }, (_, i) => remoteHit(i + 2)) : [remoteHit(2)],
        next: grp === "definitions" || mode === "one" ? "page-2" : null,
      },
    });
  });

  const viewNotice = page.getByRole("region", { name: "View unavailable" });
  const retries = page.getByRole("button", {
    name: /^(Retry search|Retry reading|Try meaning search again)$/,
  });

  // 1. All groups fail with a refused view -> no Retry search beside View unavailable.
  await page.goto("/search?q=refall&lang=en");
  await expect(viewNotice).toContainText(VIEW);
  await expect(page.getByRole("heading", { name: "Results are unavailable." })).toBeVisible();
  await expect(retries).toHaveCount(0);

  // 2. One group loads, the other and meaning search are refused -> no Retry reading, Try again, or Show more.
  mode = "one";
  refuseMeaning = true;
  await page.goto("/search?q=refone&lang=en");
  const words = page.getByRole("region", { name: "Lojban words", exact: true });
  const defs = page.getByRole("region", { name: "Definitions", exact: true });
  const similar = page.getByRole("region", { name: "Similar in meaning" });
  await expect(viewNotice).toContainText(VIEW);
  await expect(words.locator("article")).toHaveCount(1);
  await expect(defs.locator(".count")).toHaveText("Results are unavailable.");
  await similar.getByRole("button", { name: "Allow meaning search" }).click();
  await expect(similar).toContainText("Meaning search failed.");
  await expect(retries).toHaveCount(0);
  await expect(defs.getByRole("button", { name: "Show more" })).toHaveCount(0);

  // 3. Show more fails with a refused view -> keeps loaded hits, no Retry reading, no Show more, no false exhaustion.
  mode = "more";
  refuseMeaning = false;
  await page.goto("/search?q=refmore&lang=en");
  await expect(defs.locator("article")).toHaveCount(20);
  await defs.getByRole("button", { name: "Show more", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(viewNotice).toContainText(VIEW);
  await expect(defs.locator("article")).toHaveCount(20);
  await expect(defs.locator(".count")).toHaveText("· 20+");
  await expect(defs.locator(".count")).toHaveAttribute("aria-label", "20 or more definition results.");
  await expect(defs.locator(".count")).toBeFocused();
  await expect(page.locator("main .count-line .count")).toContainText("20 or more definition results.");
  await expect(viewNotice).toHaveCount(1);
  await expect(retries).toHaveCount(0);
  await expect(defs.getByRole("button", { name: "Show more" })).toHaveCount(0);
  await expect(defs.getByText("No more results.")).toHaveCount(0);
});
