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
      version: 2,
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
  expect(
    await addInput.evaluate((el) => document.activeElement === el),
  ).toBe(true);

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
  expect(
    await addInput.evaluate((el) => document.activeElement === el),
  ).toBe(true);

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

test("P9 [F]: saving the English package in Tab 2 reopens Tab 1 lujvo builder with the new package while keeping draft components", async ({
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
  await expect(
    tab1
      .getByRole("list", { name: "Components" })
      .locator("li.part", { hasText: "sance" }),
  ).toHaveCount(1);
  await tab1.getByLabel("Add a part", { exact: true }).fill("cukta");
  await expect(
    tab1.getByRole("button", { name: "Add cukta as entered" }),
  ).toBeVisible();

  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  await tab2.close();

  await expect(
    tab1.locator("main", {
      hasText: "No usable local package is available for word search here",
    }),
  ).toHaveCount(0);
  await expect(
    tab1.getByRole("heading", { name: "Build the lujvo", level: 1 }),
  ).toBeFocused();
  await tab1.getByLabel("Add a part", { exact: true }).fill("cukta");
  await expect(
    tab1
      .getByRole("list", { name: "Matching words" })
      .getByRole("button", { name: "Add cukta", exact: true }),
  ).toBeVisible();
  await expect(
    tab1
      .getByRole("list", { name: "Components" })
      .locator("li.part", { hasText: "sance" }),
  ).toHaveCount(1);
  await expect(tab1.getByLabel("Add a part", { exact: true })).toBeFocused();
});

test("P10 [F]: saving the English package in Tab 2 updates gismu closeness on /new/type and root inventory on /new/gismu", async ({
  context,
  page: tab1,
}) => {
  // Part A: /new/type with a typed gismu draft ("cukte")
  await seedDraft(tab1, {
    meaning: "almost book",
    spelling: "cukte",
    typedSpelling: true,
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

  await expect(closeness).toContainText(
    `Gismu closeness in local snapshot ${snapshot}.`,
    { timeout: 4000 },
  );
  await expect(closeness).toContainText("Last vowel differs from cukta");

  // Part B: /new/gismu after first removing the package, opening /new/gismu, then downloading in Tab 2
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

  await expect(selected).toContainText(
    `Root inventory: local package of snapshot ${snapshot.slice(7, 19)}….`,
    { timeout: 4000 },
  );
});

test("P11: removing the package in Tab 2 while Tab 1 has /new/lujvo open shows the missing-package note and keeps both components", async ({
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
          claims: [],
          locked: null,
        },
        {
          id: "c2",
          spelling: "sance",
          kind: "gismu",
          definition: null,
          gloss: "sound",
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
  await expect(components.locator("li.part")).toHaveCount(2);

  const tab2 = await context.newPage();
  await tab2.goto("/preferences");
  await tab2.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(
    tab2.getByText("The English package is removed from this browser."),
  ).toBeVisible();
  await tab2.close();

  await expect(tab1.locator("main")).toContainText(
    "No usable local package is available.",
  );
  await expect(components.locator("li.part")).toHaveCount(2);
  await expect(components).toContainText("cukta");
  await expect(components).toContainText("sance");
  await tab1.getByLabel("Add a part", { exact: true }).fill("zbasu");
  await expect(tab1.locator("main")).toContainText(
    "No usable local package is available for word search here.",
  );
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
      version: 2,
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

test("P15: /new/gismu?evidence=1 keeps live evidence mode and drops a consumed resume parameter when packages change in another tab", async ({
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
      typedSpelling: true,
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
  // loadDraft consumed resume and removed it from the live URL, leaving ?evidence=1.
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

  await expect(selected).toContainText(
    "Root inventory: local package of snapshot",
  );
  // After reopen, live mode ?evidence=1 stays and consumed resume is never re-injected from stale route.params.
  await expect(tab1).toHaveURL(/\/new\/gismu\?evidence=1$/);
  const reopenUrls = await tab1.evaluate(
    () => (globalThis as any).__reopenReplaceUrls as string[],
  );
  expect(reopenUrls.every((u) => !u.includes("resume="))).toBe(true);
  expect(reopenUrls.some((u) => u.endsWith("/new/gismu?evidence=1"))).toBe(
    true,
  );

  // Verify evidenceOnly mode is active: acknowledging the conflict and clicking Use cukte
  // asks zero replacement dialogs and preserves typed spelling "CUKTE" with typedSpelling true.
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
  expect(stored).toEqual({ spelling: "CUKTE", typedSpelling: true });
});

test("P16: a conflicted ?resume=saved:<uuid> step keeps the current draft with its last edit and retains the saved draft after a package change", async ({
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

  // Simulate a concurrent tab updating "current" right after loadDraft reads it and before switchDraft runs.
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
  const components = tab1.getByRole("list", { name: "Components" });
  await expect(components.locator("li.part")).toHaveCount(1);
  await expect(components.locator("li.part").first()).toContainText("sance");
  // Conflicted resume stays in location.search while the saved row stays untouched.
  expect(tab1.url()).toContain("resume=");

  // Author makes an edit to the active draft before another tab changes packages.
  const addInput = tab1.getByLabel("Add a part", { exact: true });
  await addInput.fill("broda");
  await addInput.press("Enter");
  await expect(components.locator("li.part")).toHaveCount(2);

  const tab2 = await context.newPage();
  await downloadEnglishPackage(tab2);
  await tab2.close();

  // Wait for reopen with the new package (missing-package note disappears / word search works).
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
