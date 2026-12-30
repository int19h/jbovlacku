import { expect, test, type Page } from "@playwright/test";
import { corePath } from "./helpers.ts";

test.use({ actionTimeout: 10000 });
test.setTimeout(60000);

async function seedDraft(page: Page, patch: Record<string, unknown>) {
  await page.goto("/");
  await page.evaluate(async (init) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put("drafts", "current", newDraft(init as never));
  }, patch);
}

async function downloadEnglishPackage(page: Page) {
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The English search package is saved in this browser.",
  );
}

test("P1 [F]: pressing Enter in Add a part without a package adds sance as entered and keeps focus in the empty field", async ({
  page,
}) => {
  await seedDraft(page, { meaning: "sound thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  await addInput.fill("sance");
  await addInput.press("Enter");

  const components = page.getByRole("list", { name: "Components" });
  await expect(components.locator("li.part")).toHaveCount(1, { timeout: 3000 });
  await expect(components.locator("li.part")).toContainText("sance");
  await expect(addInput).toHaveValue("");
  await expect(addInput).toBeFocused();
});

test("P2 [F]: pressing Enter with the English package saved adds cukta with its package rafsi", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  await seedDraft(page, { meaning: "book thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  await addInput.fill("cukta");
  await addInput.press("Enter");

  const components = page.getByRole("list", { name: "Components" });
  await expect(components.locator("li.part")).toHaveCount(1);
  await expect(components.locator("li.part")).toContainText("cukta");
  await expect(
    components.getByLabel("Exact definition of cukta", { exact: true }),
  ).toBeVisible();
  await expect(addInput).toHaveValue("");
  await expect(addInput).toBeFocused();
  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  const claims = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const draft: any = await new LocalStore().get("drafts", "current");
    return draft.lujvo.components[0].claims.map((c: any) => c.rafsi);
  });
  expect(claims).toContain("cku");
});

test("P3 [F]: typing CUKTA or cu,kta with the English package offers cukta once with Add and no Add as entered button", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  await seedDraft(page, { meaning: "book thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  const results = page.getByRole("list", { name: "Matching words" });

  for (const typed of ["CUKTA", "cu,kta"]) {
    await addInput.fill(typed);
    await expect(
      results.getByRole("button", { name: "Add cukta", exact: true }),
    ).toBeVisible();
    await expect(
      results.getByRole("button", { name: /as entered/i }),
    ).toHaveCount(0, { timeout: 2000 });
    await expect(results.locator("li.similar-item")).toHaveCount(1);
  }
});

test("P4 [F]: pressing Enter on CUKTA or cu,kta adds cukta with its package rafsi", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  for (const typed of ["CUKTA", "cu,kta"]) {
    await seedDraft(page, { meaning: "book thing", kind: "lujvo", step: 3 });
    await page.goto("/new/lujvo");
    const addInput = page.getByLabel("Add a part", { exact: true });
    const results = page.getByRole("list", { name: "Matching words" });
    await addInput.fill(typed);
    await expect(
      results.getByRole("button", { name: "Add cukta", exact: true }),
    ).toBeVisible();
    await addInput.press("Enter");

    const components = page.getByRole("list", { name: "Components" });
    await expect(components.locator("li.part")).toHaveCount(1);
    await expect(components.locator("li.part")).toContainText("cukta");
    await expect(
      components.getByLabel("Exact definition of cukta", { exact: true }),
    ).toBeVisible();
    await expect(page.locator("main").getByRole("status").last()).toHaveText(
      "Saved in this browser",
    );
    const component = await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const draft: any = await new LocalStore().get("drafts", "current");
      return {
        spelling: draft.lujvo.components[0].spelling,
        rafsi: draft.lujvo.components[0].claims.map((c: any) => c.rafsi),
      };
    });
    expect(component.spelling).toBe("cukta");
    expect(component.rafsi).toContain("cku");
  }
});

test("P5 [F]: fixture package with case-distinct pair cukta and Cukta adds each word with its own identity and claims on Enter", async ({
  page,
}) => {
  await page.goto("/");
  const expectedIds = await page.evaluate(async (path) => {
    const core = await import(path);
    await core.initializeCore();
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    const mkRow = (ev: string, spelling: string, rafsi: string) => ({
      search_status: "active",
      event: "jve1:" + ev.repeat(64),
      word: { language: "jbo", spelling },
      language: "en",
      glosses: [{ language: "en", text: `book ${spelling}`, sense: null }],
      plain_text: `book ${spelling}`,
      classification: { kind: "gismu", selmaho: [] },
      body: null,
      issuer: "ed25519:" + "a".repeat(64),
      notes: false,
      rafsi: [rafsi],
      rafsi_complete: true,
      attribution: null,
    });
    await store.setPreferences({
      definitionLanguage: "en",
      searchMode: "local",
    });
    await store.put("packages", "en", {
      search_view: "jve1:" + "a".repeat(64),
      version: 3,
      snapshot: "sha256:" + "a".repeat(64),
      entries: [mkRow("1", "cukta", "cku"), mkRow("2", "Cukta", "cuk")],
    });
    await store.put(
      "drafts",
      "current",
      newDraft({ meaning: "case pair test", kind: "lujvo", step: 3 }),
    );
    const lowerWord = core.wordId({ language: "jbo", spelling: "cukta" });
    const upperWord = core.wordId({ language: "jbo", spelling: "Cukta" });
    return {
      lowerPair: core.rafsiPairId(lowerWord, "cku"),
      upperPair: core.rafsiPairId(upperWord, "cuk"),
    };
  }, corePath);

  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  const components = page.getByRole("list", { name: "Components" });

  await addInput.fill("Cukta");
  await addInput.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(1);

  await addInput.fill("cukta");
  await addInput.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(2);

  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );

  const savedComponents = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const draft: any = await new LocalStore().get("drafts", "current");
    return draft.lujvo.components.map((c: any) => ({
      spelling: c.spelling,
      claims: c.claims,
    }));
  });
  expect(savedComponents).toEqual([
    {
      spelling: "Cukta",
      claims: [{ rafsi: "cuk", pair: expectedIds.upperPair }],
    },
    {
      spelling: "cukta",
      claims: [{ rafsi: "cku", pair: expectedIds.lowerPair }],
    },
  ]);
});

test("P6: pressing Enter when multiple Add rows match and none is exact adds nothing and announces the choice message", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  await seedDraft(page, { meaning: "book thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  const results = page.getByRole("list", { name: "Matching words" });
  const components = page.getByRole("list", { name: "Components" });

  // 1. With an "as entered" row: "book" lists word rows plus "Add book as entered".
  await addInput.fill("book");
  await expect(
    results.getByRole("button", { name: /^Add / }).nth(1),
  ).toBeVisible();
  await expect(
    results.getByRole("button", { name: "Add book as entered", exact: true }),
  ).toBeVisible();
  await addInput.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(0);
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "Several words match. Choose one from the list.",
  );

  // 2. Without an "as entered" row: under CLL rules, "without" has non-Lojban "w" (normalized === null) and matches cukta and dunda.
  await page.getByRole("radio", { name: "CLL rules" }).check();
  await addInput.fill("without");
  await expect(
    results.getByRole("button", { name: /^Add / }).nth(1),
  ).toBeVisible();
  await expect(
    results.getByRole("button", { name: /as entered/i }),
  ).toHaveCount(0);
  await addInput.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(0);
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "Several words match. Choose one from the list.",
  );
});

test("P7 [F]: typing cukta and pressing Enter within 50 ms and again immediately adds exactly one component row", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  await seedDraft(page, { meaning: "book thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  await addInput.focus();
  await addInput.fill("cukta");
  // Within the 200 ms input timer, press Enter twice right away.
  await Promise.all([addInput.press("Enter"), addInput.press("Enter")]);
  await page.waitForTimeout(350);

  const components = page.getByRole("list", { name: "Components" });
  await expect(components.locator("li.part")).toHaveCount(1, { timeout: 3000 });
  await expect(components.locator("li.part")).toContainText("cukta");
});

test("P8: Enter keydown with isComposing true adds no component row", async ({
  page,
}) => {
  await seedDraft(page, { meaning: "sound thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  await addInput.fill("sance");
  await addInput.evaluate((el) => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    );
  });
  await page.waitForTimeout(300);
  await expect(
    page.getByRole("list", { name: "Components" }).locator("li.part"),
  ).toHaveCount(0);
});

test("P13 [F]: Tab to Add as entered and mouse click on Add both add the part and return focus to Add a part", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  await seedDraft(page, { meaning: "book gift", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  const results = page.getByRole("list", { name: "Matching words" });
  const components = page.getByRole("list", { name: "Components" });

  await addInput.focus();
  await addInput.fill("cuk");
  const addEntered = results.getByRole("button", {
    name: "Add cuk as entered",
    exact: true,
  });
  await expect(
    results.getByRole("button", { name: "Add cukta", exact: true }),
  ).toBeVisible();
  await expect(addEntered).toBeVisible();

  for (let i = 0; i < 8; i++) {
    if (await addEntered.evaluate((el) => document.activeElement === el)) break;
    await page.keyboard.press("Tab");
  }
  await expect(addEntered).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(addInput).toBeFocused();

  await expect(components.locator("li.part")).toHaveCount(1);
  await expect(components.locator("li.part").first()).toContainText("cuk");
  await expect(addInput).toBeFocused();

  // Also check mouse click on a listed "Add" button returns focus to the field.
  await addInput.fill("dunda");
  const addDunda = results.getByRole("button", {
    name: "Add dunda",
    exact: true,
  });
  await expect(addDunda).toBeVisible();
  await addDunda.click();
  await expect(addInput).toBeFocused();

  await expect(components.locator("li.part")).toHaveCount(2);
  await expect(addInput).toBeFocused();

  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  const firstClaims = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const draft: any = await new LocalStore().get("drafts", "current");
    return draft.lujvo.components[0].claims;
  });
  expect(firstClaims).toEqual([]);
});

test("P14: early Enter on a single inexact listed word shows the list first, and a second Enter adds it", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  await seedDraft(page, { meaning: "written thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  const results = page.getByRole("list", { name: "Matching words" });
  const components = page.getByRole("list", { name: "Components" });

  await page.getByRole("radio", { name: "CLL rules" }).check();
  await addInput.focus();
  // Under CLL rules, "written" has non-Lojban "w" (no "as entered" row) and matches only cukta ("is a written volume about").
  await addInput.fill("written");
  await addInput.press("Enter");

  await expect(
    results.getByRole("button", { name: "Add cukta", exact: true }),
  ).toBeVisible();
  await expect(
    results.getByRole("button", { name: /as entered/i }),
  ).toHaveCount(0);
  await expect(components.locator("li.part")).toHaveCount(0);

  // Second Enter now sees the rendered list and adds cukta.
  await addInput.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(1);
  await expect(components.locator("li.part")).toContainText("cukta");
  await expect(addInput).toBeFocused();
});

const PACKAGE_NOTICE_TEXT =
  "The saved search packages changed in another tab. This step still uses the packages from when it opened.";

test("P9 [F]: saving the English package twice in Tab 2 keeps Tab 1 field node, focus, URL, and draft revision, announces one notice once, and updates on Use the current packages", async ({
  context,
  page: tab1,
}) => {
  await seedDraft(tab1, {
    meaning: "sound book",
    kind: "lujvo",
    step: 3,
    lujvo: {
      profile: "cll",
      components: [
        {
          id: "c1",
          spelling: "sance",
          kind: "gismu",
          definition: null,
          gloss: "",
          claims: [],
          locked: null,
        },
      ],
      selected: null,
      acknowledged: [],
      typed: null,
      joins: [],
    },
  });
  await tab1.goto("/new/lujvo");
  const components = tab1.getByRole("list", { name: "Components" });
  await expect(
    components.locator("li.part", { hasText: "sance" }),
  ).toHaveCount(1);
  await expect(
    tab1.locator("main").getByRole("status").last(),
  ).toHaveText("Saved in this browser");

  const addInput = tab1.getByLabel("Add a part", { exact: true });
  await addInput.focus();
  await addInput.fill("cuk");
  await expect(
    tab1.getByRole("button", { name: "Add cuk as entered" }),
  ).toBeVisible();
  await expect(addInput).toBeFocused();

  const inputHandleBefore = await addInput.elementHandle();
  const urlBefore = tab1.url();
  const revisionBefore = await tab1.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const d: any = await new LocalStore().get("drafts", "current");
    return String(d.revision);
  });

  await tab1.evaluate(() => {
    const seen: string[] = [];
    (globalThis as any).__p9StatusAnnouncements = seen;
    const statusEl = document.querySelector("#app > [role=status]")!;
    let prev = (statusEl.textContent ?? "").trim();
    const obs = new MutationObserver(() => {
      const next = (statusEl.textContent ?? "").trim();
      if (next !== prev) {
        prev = next;
        if (next) seen.push(next);
      }
    });
    obs.observe(statusEl, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });

  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  await tab2.getByRole("button", { name: "Refresh English", exact: true }).click();
  await expect(tab2.locator("#app > [role=status]")).toHaveText(
    "The English package is refreshed.",
  );
  await tab2.close();
  const notices = tab1.locator("main p.notice", {
    hasText: PACKAGE_NOTICE_TEXT,
  });
  const useButtons = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(notices).toHaveCount(1, { timeout: 3000 });
  await expect(useButtons).toHaveCount(1);
  await tab1.waitForTimeout(450);

  await expect(addInput).toHaveValue("cuk", { timeout: 1500 });
  await expect(addInput).toBeFocused();
  expect(
    await addInput.evaluate((el, prev) => el === prev, inputHandleBefore),
  ).toBe(true);
  expect(tab1.url()).toBe(urlBefore);
  const revisionAfterSignal = await tab1.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const d: any = await new LocalStore().get("drafts", "current");
    return String(d.revision);
  });
  expect(revisionAfterSignal).toBe(revisionBefore);

  const announcements = await tab1.evaluate(
    () => (globalThis as any).__p9StatusAnnouncements as string[],
  );
  expect(announcements.filter((text) => text === PACKAGE_NOTICE_TEXT)).toEqual([
    PACKAGE_NOTICE_TEXT,
  ]);

  await useButtons.click();
  await expect(
    tab1.getByRole("heading", { name: "Build the lujvo", level: 1 }),
  ).toBeFocused();
  await expect(notices).toHaveCount(0);
  await expect(useButtons).toHaveCount(0);
  await expect(
    tab1.locator("main", {
      hasText: "No usable local package is available for word search here",
    }),
  ).toHaveCount(0);

  const reopenedInput = tab1.getByLabel("Add a part", { exact: true });
  await reopenedInput.fill("cukta");
  await expect(
    tab1
      .getByRole("list", { name: "Matching words" })
      .getByRole("button", { name: "Add cukta", exact: true }),
  ).toBeVisible();
  await expect(components.locator("li.part")).toHaveCount(1);
  await expect(
    components.locator("li.part", { hasText: "sance" }),
  ).toHaveCount(1);
});

test("P10 [F]: saving the English package in Tab 2 leaves gismu closeness on /new/type and root inventory on /new/gismu unchanged with one notice until Use the current packages", async ({
  context,
  page: tab1,
}) => {
  // Part A: /new/type with a typed gismu draft ("cukte")
  await seedDraft(tab1, {
    meaning: "almost book",
    spelling: "cukte",
    typedSpelling: "cukte",
    kind: "gismu",
    step: 2,
  });
  await tab1.goto("/new/type");
  const closeness = tab1.getByRole("region", { name: "Gismu closeness" });
  await expect(closeness).toContainText(
    "Gismu closeness is unknown because there is no usable local package.",
  );

  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  const snapshot = await tab2.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const pkg: any = await new LocalStore().get("packages", "en");
    return String(pkg.snapshot);
  });

  const typeNotices = tab1.locator("main p.notice", {
    hasText: PACKAGE_NOTICE_TEXT,
  });
  const typeUseBtn = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(typeNotices).toHaveCount(1, { timeout: 3000 });
  await expect(typeUseBtn).toHaveCount(1);
  await expect(closeness).toContainText(
    "Gismu closeness is unknown because there is no usable local package.",
  );

  await typeUseBtn.click();
  await expect(typeNotices).toHaveCount(0);
  await expect(closeness).toContainText(
    `Gismu closeness in local snapshot ${snapshot}.`,
  );
  await expect(closeness).toContainText("Last vowel differs from cukta");

  // Part B: /new/gismu after removing the package, opening /new/gismu, then downloading in Tab 2
  await tab2.goto("/preferences");
  await tab2.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(
    tab2.getByText("The English package is removed from this browser."),
  ).toBeVisible();

  await seedDraft(tab1, {
    meaning: "almost book",
    kind: "gismu",
    step: 3,
    gismu: {
      preset: null,
      rows: [
        {
          id: "r1",
          language: "en",
          name: "English",
          weight: { numerator: "1", denominator: "1" },
          word: "book",
          input: "cukte",
          sense: "",
          note: "",
        },
      ],
      candidates: "source-letters",
      window: 32,
      manual: "cukte",
      selected: "cukte",
      acknowledged: [],
      reason: "",
    },
  });
  await tab1.goto("/new/gismu");
  const selected = tab1.getByRole("region", { name: "Selected form" });
  await expect(selected).toContainText("No usable local package is available.");

  await downloadEnglishPackage(tab2);
  await tab2.close();

  const gismuNotices = tab1.locator("main p.notice", {
    hasText: PACKAGE_NOTICE_TEXT,
  });
  const gismuUseBtn = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(gismuNotices).toHaveCount(1, { timeout: 3000 });
  await expect(gismuUseBtn).toHaveCount(1);
  await expect(selected).toContainText("No usable local package is available.");

  await gismuUseBtn.click();
  await expect(gismuNotices).toHaveCount(0);
  await expect(selected).toContainText(
    `Root inventory: local package of snapshot ${snapshot.slice(7, 19)}….`,
  );
});

test("P11 [F]: removing the package in Tab 2 while Tab 1 has /new/lujvo open keeps components, list, and candidates with one notice until Use the current packages", async ({
  context,
  page: tab1,
}) => {
  await downloadEnglishPackage(tab1);
  await seedDraft(tab1, {
    meaning: "sound book",
    kind: "lujvo",
    step: 3,
    lujvo: {
      profile: "cll",
      components: [
        {
          id: "c1",
          spelling: "cukta",
          kind: "gismu",
          definition: null,
          gloss: "book",
          claims: [{ rafsi: "cku", pair: "pair-cku" }],
          locked: "cku",
        },
        {
          id: "c2",
          spelling: "sance",
          kind: "gismu",
          definition: null,
          gloss: "sound",
          claims: [{ rafsi: "sna", pair: "pair-sna" }],
          locked: "sna",
        },
      ],
      selected: null,
      acknowledged: [],
      typed: null,
      joins: [],
    },
  });
  await tab1.goto("/new/lujvo");
  const components = tab1.getByRole("list", { name: "Components" });
  const matching = tab1.getByRole("list", { name: "Matching words" });
  const result = tab1.getByRole("region", { name: "Result", exact: true });
  await expect(components.locator("li.part")).toHaveCount(2);
  await expect(result.locator(".builder-form")).toHaveText("ckusna");
  await tab1.getByLabel("Add a part", { exact: true }).fill("book");
  await expect(
    matching.getByRole("button", { name: "Add cukta", exact: true }),
  ).toBeVisible();
  const resultBefore = await result.textContent();

  const tab2 = await context.newPage();
  await tab2.goto("/preferences");
  await tab2.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(
    tab2.getByText("The English package is removed from this browser."),
  ).toBeVisible();
  await tab2.close();

  const notices = tab1.locator("main p.notice", {
    hasText: PACKAGE_NOTICE_TEXT,
  });
  const useBtn = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(notices).toHaveCount(1, { timeout: 3000 });
  await expect(useBtn).toHaveCount(1);
  await expect(components.locator("li.part")).toHaveCount(2);
  await expect(
    matching.getByRole("button", { name: "Add cukta", exact: true }),
  ).toBeVisible();
  expect(await result.textContent()).toBe(resultBefore);

  await useBtn.click();
  await expect(notices).toHaveCount(0);
  await expect(tab1.locator("main")).toContainText(
    "No usable local package is available for word search here.",
  );
  await expect(result).toContainText("No usable local package is available.");
  await expect(components.locator("li.part")).toHaveCount(2);
  await expect(components).toContainText("cukta");
  await expect(components).toContainText("sance");
});

test("P12 [F]: 313-word, 20,032-claim package builds lujvo candidates without stopping", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const consonants = [..."bcdfgjklmnprstvxz"];
    const vowels = [..."aeiou"];
    const pool: string[] = [];
    for (const c1 of consonants)
      for (const v1 of vowels)
        for (const c2 of consonants) {
          if (c1 === c2) continue;
          pool.push(`${c1}${v1}${c2}`);
          if (pool.length >= 400) break;
        }
    const gismuForms: string[] = ["cukta", "zbasu"];
    for (const c1 of consonants)
      for (const v1 of vowels)
        for (const c2 of consonants)
          for (const c3 of consonants) {
            if (gismuForms.length >= 313) break;
            if (c2 === c3 || !"mnlr".includes(c2)) continue;
            const form = `${c1}${v1}${c2}${c3}a`;
            if (form !== "cukta" && form !== "zbasu") gismuForms.push(form);
          }

    const entries = gismuForms.slice(0, 313).map((spelling, idx) => {
      const rafsi =
        idx === 0
          ? ["cku", ...pool.filter((r) => r !== "cku").slice(0, 63)]
          : idx === 1
            ? ["zba", ...pool.filter((r) => r !== "zba").slice(0, 63)]
            : pool.slice(0, 64);
      return {
        search_status: "active",
        event: "jve1:" + (idx + 1).toString(16).padStart(64, "0"),
        word: { language: "jbo", spelling },
        language: "en",
        glosses: [{ language: "en", text: `gloss-${idx}`, sense: null }],
        plain_text: `gloss-${idx}`,
        classification: { kind: "gismu", selmaho: [] },
        body: null,
        issuer: "ed25519:" + "a".repeat(64),
        notes: false,
        rafsi,
        rafsi_complete: true,
        attribution: null,
      };
    });
    const store = new LocalStore();
    await store.setPreferences({
      definitionLanguage: "en",
      searchMode: "local",
    });
    await store.put("packages", "en", {
      search_view: "jve1:" + "a".repeat(64),
      version: 3,
      snapshot: "sha256:" + "c".repeat(64),
      entries,
    });
    await store.put(
      "drafts",
      "current",
      newDraft({ meaning: "large claim inventory", kind: "lujvo", step: 3 }),
    );
  });

  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  await addInput.fill("cukta");
  await page.getByRole("button", { name: "Add cukta", exact: true }).click();
  await addInput.fill("zbasu");
  await page.getByRole("button", { name: "Add zbasu", exact: true }).click();

  const result = page.getByRole("region", { name: "Result", exact: true });
  await expect(result).not.toContainText("The builder stopped:");
  await expect(result.locator(".builder-form")).toBeVisible({ timeout: 3000 });
});

test("P15 [F]: /new/gismu?evidence=1 keeps live evidence mode and drops a consumed resume parameter when Use the current packages is pressed", async ({
  context,
  page: tab1,
}) => {
  let dialogs = 0;
  tab1.on("dialog", (d) => {
    dialogs += 1;
    void d.accept();
  });
  await tab1.goto("/");
  const savedKey = await tab1.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    const evidenceDraft = newDraft({
      meaning: "almost book",
      spelling: "CUKTE",
      typedSpelling: "CUKTE",
      kind: "gismu",
      step: 3,
      gismu: {
        preset: null,
        rows: [
          {
            id: "r1",
            language: "en",
            name: "English",
            weight: { numerator: "1", denominator: "1" },
            word: "book",
            input: "cukte",
            sense: "",
            note: "",
          },
        ],
        candidates: "source-letters",
        window: 32,
        manual: "cukte",
        selected: "cukte",
        acknowledged: [],
        reason: "",
      },
    });
    const first = await store.switchDraft(null, evidenceDraft);
    const second = await store.switchDraft(
      first.revision,
      newDraft({ meaning: "other draft", step: 1 }),
    );
    return second.savedDrafts![0].key;
  });

  await tab1.goto(
    `/new/gismu?evidence=1&resume=${encodeURIComponent(savedKey)}`,
  );
  const selected = tab1.getByRole("region", { name: "Selected form" });
  await expect(selected).toContainText("No usable local package is available.");
  await expect(tab1).toHaveURL(/\/new\/gismu\?evidence=1$/);
  await tab1.evaluate(() => {
    const urls: string[] = [];
    (globalThis as any).__reopenReplaceUrls = urls;
    const origReplace = history.replaceState;
    history.replaceState = function (
      data: any,
      unused: string,
      url?: string | URL | null,
    ) {
      if (url != null) urls.push(String(url));
      return origReplace.call(this, data, unused, url);
    };
  });

  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  await tab2.close();

  const useBtn = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(useBtn).toBeVisible({ timeout: 3000 });
  await expect(selected).toContainText("No usable local package is available.");

  await useBtn.click();
  await expect(selected).toContainText(
    "Root inventory: local package of snapshot",
  );
  await expect(tab1).toHaveURL(/\/new\/gismu\?evidence=1$/);
  const reopenUrls = await tab1.evaluate(
    () => (globalThis as any).__reopenReplaceUrls as string[],
  );
  expect(reopenUrls.every((u) => !u.includes("resume="))).toBe(true);
  expect(reopenUrls.some((u) => u.endsWith("/new/gismu?evidence=1"))).toBe(
    true,
  );

  for (const box of await selected.getByRole("checkbox").all()) {
    await box.check();
  }
  await tab1.getByRole("button", { name: "Use cukte", exact: true }).click();
  await expect(tab1).toHaveURL(/\/new\/places$/);
  expect(dialogs).toBe(0);

  const stored = await tab1.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const draft: any = await new LocalStore().get("drafts", "current");
    return { spelling: draft.spelling, typedSpelling: draft.typedSpelling };
  });
  expect(stored).toEqual({ spelling: "CUKTE", typedSpelling: "CUKTE" });
});

test("P16 [F]: a conflicted ?resume=saved:<uuid> step keeps the current draft with its last edit and retains the saved draft after Use the current packages", async ({
  context,
  page: tab1,
}) => {
  await tab1.goto("/");
  const savedKey = await tab1.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    const parked = newDraft({
      meaning: "parked draft",
      spelling: "parked",
      kind: "lujvo",
      step: 3,
      lujvo: {
        profile: "cll",
        components: [
          {
            id: "p1",
            spelling: "dunda",
            kind: "gismu",
            definition: null,
            gloss: "",
            claims: [],
            locked: null,
          },
        ],
        selected: null,
        acknowledged: [],
        typed: null,
        joins: [],
      },
    });
    const first = await store.switchDraft(null, parked);
    const active = newDraft({
      meaning: "active draft",
      kind: "lujvo",
      step: 3,
      lujvo: {
        profile: "cll",
        components: [
          {
            id: "a1",
            spelling: "sance",
            kind: "gismu",
            definition: null,
            gloss: "",
            claims: [],
            locked: null,
          },
        ],
        selected: null,
        acknowledged: [],
        typed: null,
        joins: [],
      },
    });
    const second = await store.switchDraft(first.revision, active);
    return second.savedDrafts![0].key;
  });

  await tab1.addInitScript(() => {
    const origGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key: any) {
      const req = origGet.call(this, key);
      if (
        !(globalThis as any).__bumpedCurrentOnce &&
        this.name === "drafts" &&
        key === "current" &&
        this.transaction?.mode === "readonly" &&
        location.search.includes("resume=")
      ) {
        (globalThis as any).__bumpedCurrentOnce = true;
        req.addEventListener("success", () => {
          if (!req.result) return;
          const db = req.transaction!.db;
          const tx = db.transaction("drafts", "readwrite");
          tx.objectStore("drafts").put(
            { ...req.result, revision: crypto.randomUUID() },
            "current",
          );
        });
      }
      return req;
    };
  });

  await tab1.goto(`/new/lujvo?resume=${encodeURIComponent(savedKey)}`);
  await expect(tab1.locator("main")).toContainText(
    "The current draft changed before the saved draft opened.",
  );
  expect(tab1.url()).toContain("resume=");
  await tab1
    .getByRole("link", { name: "Open the current draft", exact: true })
    .click();
  const components = tab1.getByRole("list", { name: "Components" });
  await expect(components.locator("li.part")).toHaveCount(1);
  await expect(components.locator("li.part").first()).toContainText("sance");
  await expect(tab1).toHaveURL(/\/new\/lujvo$/);

  const addInput = tab1.getByLabel("Add a part", { exact: true });
  await addInput.fill("broda");
  await addInput.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(2);

  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  await tab2.close();

  const useBtn = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(useBtn).toBeVisible({ timeout: 3000 });

  await useBtn.click();
  await expect(tab1).toHaveURL(/\/new\/lujvo$/);
  await expect(components.locator("li.part")).toHaveCount(2);
  await expect(components.locator("li.part").nth(0)).toContainText("sance");
  await expect(components.locator("li.part").nth(1)).toContainText("broda");

  const after = await tab1.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const current: any = await store.get("drafts", "current");
    const saved = await store.savedDrafts();
    return {
      meaning: current.meaning,
      parts: current.lujvo.components.map((c: any) => c.spelling),
      savedKeys: saved.map((s: any) => s.key),
    };
  });
  expect(after).toEqual({
    meaning: "active draft",
    parts: ["sance", "broda"],
    savedKeys: [savedKey],
  });
});

async function seedEvidenceGismuOnType(page: Page) {
  await seedDraft(page, {
    meaning: "almost book",
    spelling: "cukte",
    typedSpelling: "cukte",
    kind: "gismu",
    step: 2,
    gismu: {
      preset: null,
      rows: [
        {
          id: "r1",
          language: "en",
          name: "English",
          weight: { numerator: "1", denominator: "1" },
          word: "book",
          input: "cukta",
          sense: "",
          note: "",
        },
      ],
      candidates: "source-letters",
      window: 32,
      manual: "",
      selected: null,
      acknowledged: [],
      reason: "",
    },
  });
}

async function readGismuChoice(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const current: any = await new LocalStore().get("drafts", "current");
    return {
      spelling: current.spelling,
      manual: current.gismu?.manual ?? null,
      selected: current.gismu?.selected ?? null,
    };
  });
}

test("P17 [F]: chosen manual form in Gismu evidence mode survives a cross-tab package change and Use the current packages", async ({
  context,
  page: tab1,
}) => {
  await seedEvidenceGismuOnType(tab1);
  await tab1.goto("/new/type");
  await tab1
    .getByRole("link", { name: "Add source-language evidence", exact: true })
    .click();
  await expect(
    tab1.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();

  const manualField = tab1.getByLabel("Type a form yourself", { exact: true });
  const selectedRegion = tab1.getByRole("region", { name: "Selected form" });
  await manualField.fill("broda");
  await tab1.getByRole("button", { name: "Choose broda", exact: true }).click();
  await expect(selectedRegion.locator("#sel-h")).toHaveText("broda");
  await expect(
    tab1.locator("main").getByRole("status").last(),
  ).toHaveText("Saved in this browser");

  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  await tab2.close();
  await tab1.waitForTimeout(450);

  expect(await readGismuChoice(tab1)).toEqual({
    spelling: "cukte",
    manual: "broda",
    selected: "broda",
  });
  await expect(manualField).toHaveValue("broda");
  await expect(selectedRegion.locator("#sel-h")).toHaveText("broda");

  const useBtn = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(useBtn).toBeVisible({ timeout: 3000 });
  await useBtn.click();
  await expect(useBtn).toHaveCount(0);
  await expect(selectedRegion).toContainText(
    "Root inventory: local package of snapshot",
  );

  expect(await readGismuChoice(tab1)).toEqual({
    spelling: "cukte",
    manual: "broda",
    selected: "broda",
  });
  await expect(
    tab1.getByLabel("Type a form yourself", { exact: true }),
  ).toHaveValue("broda");
  await expect(selectedRegion.locator("#sel-h")).toHaveText("broda");
});

test("P18 [F]: chosen manual form in Gismu evidence mode survives page reload with evidence=1 and no start parameter", async ({
  page,
}) => {
  await seedEvidenceGismuOnType(page);
  await page.goto("/new/type");
  await page
    .getByRole("link", { name: "Add source-language evidence", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();

  await page.getByLabel("Type a form yourself", { exact: true }).fill("broda");
  await page.getByRole("button", { name: "Choose broda", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Selected form" }).locator("#sel-h"),
  ).toHaveText("broda");
  await expect(
    page.locator("main").getByRole("status").last(),
  ).toHaveText("Saved in this browser");

  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();

  await expect(page).toHaveURL(/\/new\/gismu\?evidence=1$/);
  expect(await readGismuChoice(page)).toEqual({
    spelling: "cukte",
    manual: "broda",
    selected: "broda",
  });
  await expect(
    page.getByLabel("Type a form yourself", { exact: true }),
  ).toHaveValue("broda");
  await expect(
    page.getByRole("region", { name: "Selected form" }).locator("#sel-h"),
  ).toHaveText("broda");
});

test("P19: re-entering Gismu evidence mode through Type resets manual form and selection to the headword and removes start from the URL", async ({
  page,
}) => {
  await seedEvidenceGismuOnType(page);
  await page.goto("/new/type");
  await page
    .getByRole("link", { name: "Add source-language evidence", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();

  await page.getByLabel("Type a form yourself", { exact: true }).fill("broda");
  await page.getByRole("button", { name: "Choose broda", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Selected form" }).locator("#sel-h"),
  ).toHaveText("broda");
  await expect(
    page.locator("main").getByRole("status").last(),
  ).toHaveText("Saved in this browser");

  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();

  await page.getByRole("link", { name: "Back", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "What kind of word?", level: 1 }),
  ).toBeVisible();
  await page
    .getByRole("link", { name: "Add source-language evidence", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();

  await expect(page).toHaveURL(/\/new\/gismu\?evidence=1$/);
  await expect(
    page.getByLabel("Type a form yourself", { exact: true }),
  ).toHaveValue("cukte");
  await expect(
    page.getByRole("region", { name: "Selected form" }).locator("#sel-h"),
  ).toHaveText("cukte");
});

test("P20 [F]: uncommitted values in all four change-only fields survive a package change while focused and commit on programmatic click of Use the current packages", async ({
  context,
  page: tab1,
}) => {
  const tab2 = await context.newPage();
  await tab2.goto("/");
  let pkgSeq = 0;
  const triggerPackageChange = async () => {
    pkgSeq += 1;
    const fillChar = String(pkgSeq % 10);
    await tab2.evaluate(async (ch) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().put("packages", "en", {
        search_view: "jve1:" + "a".repeat(64),
        version: 3,
        snapshot: "sha256:" + ch.repeat(64),
        entries: [],
      });
    }, fillChar);
  };

  // 1. Lujvo ordinary part: "Other rafsi you know"
  await seedDraft(tab1, {
    meaning: "sound maker",
    kind: "lujvo",
    step: 3,
    lujvo: {
      profile: "cll",
      components: [
        {
          id: "c1",
          spelling: "sance",
          kind: "gismu",
          definition: null,
          gloss: "",
          claims: [],
          locked: null,
        },
      ],
      selected: null,
      acknowledged: [],
      typed: null,
      joins: [],
    },
  });
  await tab1.goto("/new/lujvo");
  const otherRafsi = tab1.getByLabel(/^Other rafsi you know/);
  await otherRafsi.focus();
  await tab1.keyboard.type("san, sa'e");
  await triggerPackageChange();
  const btn1 = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(btn1).toBeVisible({ timeout: 3000 });
  await tab1.waitForTimeout(450);
  await expect(otherRafsi).toHaveValue("san, sa'e", { timeout: 1500 });
  await expect(otherRafsi).toBeFocused();
  await btn1.evaluate((el: HTMLElement) => el.click());
  await expect(btn1).toHaveCount(0);
  await expect(
    tab1.getByLabel(/^Other rafsi you know/),
  ).toHaveValue("san, sa'e");
  expect(
    await tab1.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const d: any = await new LocalStore().get("drafts", "current");
      return d.lujvo.components[0].claims.map((c: any) => c.rafsi);
    }),
  ).toEqual(["san", "sa'e"]);

  // 2. Lujvo fixed typed part: "Other source word for part 1"
  await seedDraft(tab1, {
    meaning: "book sound",
    spelling: "ckusna",
    typedSpelling: "ckusna",
    kind: "lujvo",
    step: 3,
  });
  await tab1.goto("/new/lujvo");
  const otherSource = tab1.getByLabel("Other source word for part 1", {
    exact: true,
  });
  await otherSource.focus();
  await tab1.keyboard.type("cukta");
  await triggerPackageChange();
  const btn2 = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(btn2).toBeVisible({ timeout: 3000 });
  await tab1.waitForTimeout(450);
  await expect(otherSource).toHaveValue("cukta", { timeout: 1500 });
  await expect(otherSource).toBeFocused();
  await btn2.evaluate((el: HTMLElement) => el.click());
  await expect(btn2).toHaveCount(0);
  await expect(
    tab1.getByLabel("Other source word for part 1", { exact: true }),
  ).toHaveValue("cukta");
  expect(
    await tab1.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const d: any = await new LocalStore().get("drafts", "current");
      return d.lujvo.components[0].spelling;
    }),
  ).toBe("cukta");

  // 3. Gismu custom language tag: "Language tag of row 1"
  await seedDraft(tab1, {
    meaning: "book root",
    kind: "gismu",
    step: 3,
    gismu: {
      preset: null,
      rows: [
        {
          id: "r1",
          language: "",
          name: "",
          weight: { numerator: "1", denominator: "1" },
          word: "livre",
          input: "livr",
          sense: "",
          note: "",
        },
      ],
      candidates: "source-letters",
      window: 32,
      manual: "",
      selected: null,
      acknowledged: [],
      reason: "",
    },
  });
  await tab1.goto("/new/gismu");
  const langTag = tab1.getByLabel("Language tag of row 1", { exact: true });
  await langTag.focus();
  await tab1.keyboard.type("fr");
  await triggerPackageChange();
  const btn3 = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(btn3).toBeVisible({ timeout: 3000 });
  await tab1.waitForTimeout(450);
  await expect(langTag).toHaveValue("fr", { timeout: 1500 });
  await expect(langTag).toBeFocused();
  await btn3.evaluate((el: HTMLElement) => el.click());
  await expect(btn3).toHaveCount(0);
  await expect(
    tab1.getByLabel("Language tag of row 1", { exact: true }),
  ).toHaveValue("fr");
  expect(
    await tab1.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const d: any = await new LocalStore().get("drafts", "current");
      return d.gismu.rows[0].language;
    }),
  ).toBe("fr");

  // 4. Gismu weight field: "Weight numerator of row 1"
  await seedDraft(tab1, {
    meaning: "book root",
    kind: "gismu",
    step: 3,
    gismu: {
      preset: null,
      rows: [
        {
          id: "r1",
          language: "fr",
          name: "fr",
          weight: null,
          word: "livre",
          input: "livr",
          sense: "",
          note: "",
        },
      ],
      candidates: "source-letters",
      window: 32,
      manual: "",
      selected: null,
      acknowledged: [],
      reason: "",
    },
  });
  await tab1.goto("/new/gismu");
  const weightNum = tab1.getByLabel("Weight numerator of row 1", {
    exact: true,
  });
  await weightNum.focus();
  await tab1.keyboard.type("27");
  await triggerPackageChange();
  const btn4 = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(btn4).toBeVisible({ timeout: 3000 });
  await tab1.waitForTimeout(450);
  await expect(weightNum).toHaveValue("27", { timeout: 1500 });
  await expect(weightNum).toBeFocused();
  await btn4.evaluate((el: HTMLElement) => el.click());
  await expect(btn4).toHaveCount(0);
  await expect(
    tab1.getByLabel("Weight numerator of row 1", { exact: true }),
  ).toHaveValue("27");
  expect(
    await tab1.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const d: any = await new LocalStore().get("drafts", "current");
      return d.gismu.rows[0].weight;
    }),
  ).toEqual({ numerator: "27", denominator: "1" });

  await tab2.close();
});

test("P21 [F]: removing the English package in Tab B while Tab A has /new/lujvo or /new/gismu open keeps Tab B's cmavo type and revision", async ({
  context,
  page: tabA,
}) => {
  const tabB = await context.newPage();

  for (const [kind, routePath, heading] of [
    ["lujvo", "/new/lujvo", "Build the lujvo"],
    ["gismu", "/new/gismu", "Make a gismu"],
  ] as const) {
    await downloadEnglishPackage(tabB);
    await seedDraft(tabA, {
      meaning: "cross-tab kind test",
      kind,
      step: 3,
    });
    await tabA.goto(routePath);
    await expect(
      tabA.getByRole("heading", { name: heading, level: 1 }),
    ).toBeVisible();
    await expect(
      tabA.locator("main").getByRole("status").last(),
    ).toHaveText("Saved in this browser");

    await tabB.goto("/new/type");
    await tabB.getByRole("radio", { name: /^cmavo/ }).check();
    await expect(
      tabB.locator("main").getByRole("status").last(),
    ).toHaveText("Saved in this browser");
    const writtenByB = await tabB.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const d: any = await new LocalStore().get("drafts", "current");
      return { kind: d.kind, revision: String(d.revision) };
    });
    expect(writtenByB.kind).toBe("cmavo");

    await tabB.goto("/preferences");
    await tabB.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(
      tabB.getByText("The English package is removed from this browser."),
    ).toBeVisible();
    await tabA.waitForTimeout(500);

    const afterRemove = await tabA.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const d: any = await new LocalStore().get("drafts", "current");
      return { kind: d.kind, revision: String(d.revision) };
    });
    expect(afterRemove).toEqual({
      kind: "cmavo",
      revision: writtenByB.revision,
    });
    await expect(
      tabA.locator("main p.notice", { hasText: PACKAGE_NOTICE_TEXT }),
    ).toHaveCount(1, { timeout: 3000 });
  }

  await tabB.close();
});

test("P22 [F]: holding Enter through repeats in Add a part starts no extra lookup and adds no inexact row, and a fresh Enter adds it once", async ({
  page,
}) => {
  await downloadEnglishPackage(page);
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    (globalThis as any).heldPartLookups = held;
    (globalThis as any).holdPartLookup = false;
    (globalThis as any).partLookupCount = 0;
    const NativeWorker = globalThis.Worker;
    globalThis.Worker = class extends NativeWorker {
      postMessage(message: any, ...options: unknown[]) {
        const send = () =>
          Reflect.apply(super.postMessage, this, [message, ...options]);
        if (Array.isArray(message?.terms) || Array.isArray(message?.queries)) {
          (globalThis as any).partLookupCount += 1;
        }
        if ((globalThis as any).holdPartLookup) held.push(send);
        else send();
      }
    };
  });
  await seedDraft(page, { meaning: "written thing", kind: "lujvo", step: 3 });
  await page.goto("/new/lujvo");
  const addInput = page.getByLabel("Add a part", { exact: true });
  const results = page.getByRole("list", { name: "Matching words" });
  const components = page.getByRole("list", { name: "Components" });

  await page.getByRole("radio", { name: "CLL rules" }).check();
  await page.evaluate(() => {
    (globalThis as any).partLookupCount = 0;
    (globalThis as any).holdPartLookup = true;
  });
  await addInput.focus();
  await addInput.fill("written");

  // First Enter starts the lookup before the 200 ms debounce fires.
  await page.keyboard.down("Enter");
  await page.waitForFunction(
    () => (globalThis as any).heldPartLookups.length > 0,
  );
  // One repeat while the lookup is still in flight must start no second lookup.
  await page.keyboard.down("Enter");
  await page.evaluate(() => {
    (globalThis as any).holdPartLookup = false;
    const held = (globalThis as any).heldPartLookups as (() => void)[];
    held.splice(0).forEach((release) => release());
  });

  await expect(
    results.getByRole("button", { name: "Add cukta", exact: true }),
  ).toBeVisible();
  // Three more repeats after the list is visible, still without releasing Enter.
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");

  const afterHeld = {
    components: await components.locator("li.part").count(),
    lookups: await page.evaluate(
      () => (globalThis as any).partLookupCount as number,
    ),
  };
  expect(afterHeld).toEqual({ components: 0, lookups: 1 });

  // One new Enter press after release adds cukta once.
  await page.keyboard.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(1);
  await expect(components.locator("li.part")).toContainText("cukta");
});

test("P23 [F]: cleared manual form and chosen generated candidate in Gismu evidence mode survive Use the current packages and page reload", async ({
  context,
  page: tab1,
}) => {
  await seedEvidenceGismuOnType(tab1);
  await tab1.goto("/new/type");
  await tab1
    .getByRole("link", { name: "Add source-language evidence", exact: true })
    .click();
  await expect(
    tab1.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();

  const clearAndChooseGenerated = async () => {
    await tab1.getByLabel("Type a form yourself", { exact: true }).fill("");
    await tab1
      .getByRole("button", { name: "Choose cukta", exact: true })
      .click();
    await expect(
      tab1.getByRole("region", { name: "Selected form" }).locator("#sel-h"),
    ).toHaveText("cukta");
    await expect(tab1.locator("main").getByRole("status").last()).toHaveText(
      "Saved in this browser",
    );
  };

  await clearAndChooseGenerated();

  // 1. Package change in Tab 2, then Use the current packages
  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  await tab2.close();

  const useBtn = tab1.getByRole("button", {
    name: "Use the current packages",
    exact: true,
  });
  await expect(useBtn).toBeVisible({ timeout: 3000 });
  await useBtn.click();
  await expect(useBtn).toHaveCount(0);
  const selectedRegion = tab1.getByRole("region", { name: "Selected form" });
  await expect(selectedRegion).toContainText(
    "Root inventory: local package of snapshot",
  );
  await tab1.waitForTimeout(400);

  const afterButton = {
    draft: await readGismuChoice(tab1),
    pageManual: await tab1
      .getByLabel("Type a form yourself", { exact: true })
      .inputValue(),
    pageSelected: await selectedRegion.locator("#sel-h").textContent(),
  };

  // Re-establish cleared manual form + chosen cukta only if the button path overwrote it,
  // so the reload check is tested from the same saved state on 7285473e too.
  if (
    afterButton.pageManual !== "" ||
    afterButton.pageSelected !== "cukta"
  ) {
    await clearAndChooseGenerated();
  }

  // 2. Plain page reload
  await tab1.reload();
  await expect(
    tab1.getByRole("heading", { name: "Make a gismu", level: 1 }),
  ).toBeVisible();
  await expect(selectedRegion.locator("#sel-h")).toBeVisible();
  await tab1.waitForTimeout(400);

  const afterReload = {
    draft: await readGismuChoice(tab1),
    pageManual: await tab1
      .getByLabel("Type a form yourself", { exact: true })
      .inputValue(),
    pageSelected: await selectedRegion.locator("#sel-h").textContent(),
  };

  const expectedState = {
    draft: { spelling: "cukte", manual: "", selected: "cukta" },
    pageManual: "",
    pageSelected: "cukta",
  };
  expect({ afterButton, afterReload }).toEqual({
    afterButton: expectedState,
    afterReload: expectedState,
  });
});
