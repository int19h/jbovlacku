import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  acceptFirstSignature,
  center,
  corePath,
  createIdentity,
  finger,
  fixture,
  hold,
  openWord,
  press,
} from "./helpers.ts";
import { appendRichText } from "./rich-helpers.ts";

test.use({ actionTimeout: 15000 });

const KEEP = "Keep both copies";
const NOTES = "I copied these notes before choosing a spelling.";
const saved = (page: Page) =>
  page.locator("main").getByRole("status").getByText("Saved in this browser");
const question = (page: Page) =>
  page.getByRole("heading", { name: "A draft is already saved", exact: true });
const meaningField = (page: Page) =>
  page.getByRole("textbox", { name: "Meaning", exact: true });
const wordField = (page: Page) =>
  page.getByRole("textbox", { name: "Lojban word", exact: true });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const continueButton = (page: Page) =>
  page.getByRole("button", { name: /^Continue my draft for / });
const startButton = (page: Page) =>
  page.getByRole("button", { name: /^Keep my draft and start / });
const returnLink = (page: Page) =>
  page.getByRole("link", { name: "Return to the saved draft", exact: true });

/** The stored current draft, the saved rows, their index, and the outbox size. */
async function storage(page: Page): Promise<{
  current: any;
  saved: any[];
  index: { key: string; label: string }[];
  signed: number;
}> {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    // One transaction, so a switch in progress is either complete or absent.
    const database = (await new LocalStore().database) as IDBDatabase;
    const tx = database.transaction(["drafts", "outbox"]);
    const drafts = tx.objectStore("drafts");
    const keys = drafts.getAllKeys();
    const rows = drafts.getAll();
    const signed = tx.objectStore("outbox").count();
    await new Promise((resolve) => (tx.oncomplete = resolve));
    const row = (key: string) => rows.result[keys.result.indexOf(key)];
    const index = row("saved-index")?.entries ?? [];
    const savedKeys = keys.result.filter((key) =>
      String(key).startsWith("saved:"),
    );
    if (savedKeys.length !== index.length)
      throw new Error("The index differs from the saved rows.");
    return {
      current: row("current"),
      saved: index.map((entry: { key: string }) => row(entry.key)),
      index,
      signed: signed.result,
    };
  });
}
/** Replaces the current draft row, as an earlier session left it. */
async function storeDraft(page: Page, patch: Record<string, unknown>) {
  await page.goto("/about");
  await page.evaluate(async (patch) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put("drafts", "current", newDraft(patch));
  }, patch);
}
/** Saves another meaning in the current draft, as a second tab does. */
async function editElsewhere(page: Page, meaning: string) {
  const other = await page.context().newPage();
  await other.goto("/about");
  await other.evaluate(async (meaning) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const draft = await store.get("drafts", "current");
    await store.saveDraft(
      "current",
      { ...draft, meaning, revision: crypto.randomUUID() },
      { revision: draft.revision },
    );
  }, meaning);
  await other.close();
}
/** Aborts each later write of the current draft, after the writes before it. */
async function failDraftWrites(page: Page) {
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = put.call(this, value, key);
      if (this.name === "drafts" && key === "current") this.transaction.abort();
      return request;
    };
    (window as any).__repair = () => {
      IDBObjectStore.prototype.put = put;
    };
  });
}
/** Fails each later read of the current draft. */
async function failDraftReads(page: Page) {
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const get = LocalStore.prototype.get;
    LocalStore.prototype.get = async function (...args: any[]) {
      if (args[0] === "drafts" && args[1] === "current")
        throw new Error("Injected read failure.");
      return get.apply(this, args);
    };
    (window as any).__repair = () => {
      LocalStore.prototype.get = get;
    };
  });
}
/** Leaves one saved draft for sance and no current draft. */
async function storeSavedRow(page: Page) {
  await page.goto("/about");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    const first = await store.switchDraft(
      null,
      newDraft({ spelling: "sance", meaning: "An unrelated saved sense." }),
    );
    const next = await store.switchDraft(first.revision, newDraft());
    await store.deleteDraft("current", { revision: next.revision });
  });
}
/** Starts and saves a definition of its own in another tab. */
async function startElsewhere(page: Page, href: string, meaning: string) {
  const other = await page.context().newPage();
  await other.goto(href);
  await startButton(other).click();
  await meaningField(other).fill(meaning);
  await expect(saved(other)).toBeVisible();
  return other;
}
/** Follows a link inside the app, so scripts injected into the page stay. */
async function follow(page: Page, href: string) {
  await page.evaluate((href) => {
    const anchor = document.createElement("a");
    anchor.href = href;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }, href);
}
const revise = (event: string) =>
  `/new/editor?revise=${encodeURIComponent(event)}`;
/** Removes the revision fields that every switch or save renews. */
const authored = (draft: any) => {
  const {
    revision,
    updatedAt,
    savedDrafts,
    revisionNotice,
    untouched,
    ...rest
  } = draft;
  void untouched;
  void revision;
  void updatedAt;
  void savedDrafts;
  void revisionNotice;
  return rest;
};

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
])
  for (const [name, start] of [
    [
      "Add a definition",
      "Keep my draft and start a definition for ‘cukta’ (en)",
    ],
    ["Add a translation", "Keep my draft and start a translation of ‘cukta’"],
    ["Revise", "Keep my draft and start a revision of the linked definition"],
  ] as const) {
    test(`${name} keeps a draft with only etymology at ${viewport.width} px`, async ({
      page,
      browserName,
    }) => {
      await page.setViewportSize(viewport);
      page.on("dialog", (dialog) => void dialog.accept());
      await page.goto("/new/meaning");
      await page.getByRole("link", { name: "Skip to the full editor" }).click();
      const etymology = page.getByRole("textbox", {
        name: "Etymology",
        exact: true,
      });
      await appendRichText(etymology, NOTES);
      await expect
        .poll(async () => (await storage(page)).current.etymologyText)
        .toEqual([[NOTES]]);
      const before = await storage(page);
      const open = async () => {
        await openWord(page, "cukta");
        await page.getByRole("link", { name, exact: true }).first().click();
        await expect(question(page)).toBeVisible();
      };
      await open();
      await expect(page.locator("main")).toContainText(
        "Both choices keep your saved draft in this browser.",
      );
      await expect(button(page, start)).toBeVisible();
      const original = page.getByRole("link", {
        name: "View the original definition",
        exact: true,
      });
      if (name === "Revise")
        await expect(original).toHaveAttribute("href", /^\/definition\//);
      else await expect(original).toHaveCount(0);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      // Back and Continue write nothing.
      await page.goBack();
      await expect(page).toHaveTitle("cukta · jbovlacku");
      expect(await storage(page)).toEqual(before);
      await open();
      await button(page, "Continue my draft for a new word (en)").click();
      await expect(page).toHaveURL(/\/new\/meaning$/);
      await expect(meaningField(page)).toHaveValue("");
      expect(await storage(page)).toEqual(before);
      // Start opens exactly the request and keeps the notes.
      await open();
      const target = new URL(page.url()).searchParams.get("revise");
      if (viewport.width === 390 && browserName === "chromium")
        await (
          await press(page, button(page, start), finger)
        )();
      else await button(page, start).click();
      const check = async () => {
        await expect(returnLink(page)).toBeVisible();
        await expect(page).toHaveURL(
          name === "Revise" ? /\/new\/editor$/ : /\/new\/meaning$/,
        );
        if (name === "Revise")
          await expect(page.getByLabel("Headword")).toHaveValue("cukta");
        else {
          await expect(wordField(page)).toHaveValue("cukta");
          await expect(meaningField(page)).toHaveValue("");
        }
        const state = await storage(page);
        expect(state.current).toMatchObject({
          spelling: "cukta",
          language: "en",
          parents: name === "Revise" ? [target] : [],
        });
        if (name === "Revise")
          expect(state.current.text.flat().length).toBeGreaterThan(0);
        expect(state.saved).toEqual([before.current]);
        expect(state.signed).toBe(0);
        return state.current;
      };
      await check();
      await page.reload();
      await check();
      // An edit makes the new draft the author's own, so Return keeps it too.
      if (name === "Revise") await page.getByLabel("Label 1", { exact: true }).fill("checked");
      else await meaningField(page).fill("A new sense.");
      await expect(saved(page)).toBeVisible();
      const started = (await storage(page)).current;
      // Return and return again recover both drafts.
      await returnLink(page).click();
      await expect(page).toHaveURL(/\/new\/meaning$/);
      await expect(wordField(page)).toHaveValue("");
      await page.reload();
      let state = await storage(page);
      expect(authored(state.current)).toEqual(authored(before.current));
      expect(state.saved.map(authored)).toEqual([authored(started)]);
      await returnLink(page).click();
      await expect(wordField(page)).toHaveValue("cukta");
      state = await storage(page);
      expect(authored(state.current)).toEqual(authored(started));
      expect(state.saved.map(authored)).toEqual([authored(before.current)]);
      expect(state.signed).toBe(0);
    });
  }

test("Add it in the search asks for its meaning", async ({ page }) => {
  await storeDraft(page, { spelling: "cukta" });
  const search = page.getByLabel("Search words and meanings");
  await search.fill("small blue bird");
  await search.press("Enter");
  await page.getByRole("link", { name: "Add it", exact: true }).click();
  await expect(page.locator("main")).toContainText(
    "Both choices keep your saved draft in this browser.",
  );
  await expect(continueButton(page)).toHaveText(
    "Continue my draft for ‘cukta’ (en)",
  );
  await button(
    page,
    "Keep my draft and start a definition for the meaning ‘small blue bird’ (en)",
  ).click();
  await expect(meaningField(page)).toHaveValue("small blue bird");
  await expect(wordField(page)).toHaveValue("");
  await page.reload();
  await expect(meaningField(page)).toHaveValue("small blue bird");
  // An edit that the author takes back keeps the same meaning.
  await meaningField(page).fill("small blue birds");
  await meaningField(page).fill("small blue bird");
  await expect(saved(page)).toBeVisible();
  const first = await storage(page);
  expect(first.saved.map((draft) => draft.spelling)).toEqual(["cukta"]);
  // The same meaning continues. Another meaning or a word asks.
  await page.goto("/new/meaning?meaning=small%20blue%20bird&lang=en");
  await expect(meaningField(page)).toHaveValue("small blue bird");
  expect(await storage(page)).toEqual(first);
  for (const query of [
    "meaning=small%20bird&lang=en",
    "meaning=small%20blue%20bird&lang=fr",
    "word=cukta",
  ]) {
    await page.goto(`/new/meaning?${query}`);
    await expect(continueButton(page)).toHaveText(
      "Continue my draft for a new word (en)",
    );
  }
  expect(await storage(page)).toEqual(first);
});

test("another language and another parent of the same word ask first", async ({
  page,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  await storeDraft(page, { spelling: "cukta", meaning: "An English sense." });
  await page.goto("/new/meaning?word=cukta&lang=fr");
  await expect(continueButton(page)).toHaveText(
    "Continue my draft for ‘cukta’ (en)",
  );
  await button(
    page,
    "Keep my draft and start a definition for ‘cukta’ (fr)",
  ).click();
  await expect
    .poll(async () => (await storage(page)).current.language)
    .toBe("fr");
  await meaningField(page).fill("A French sense.");
  await expect(saved(page)).toBeVisible();
  // A definition without a parent is not the requested revision.
  await page.goto(revise(cukta1));
  await startButton(page).click();
  await expect
    .poll(async () => (await storage(page)).current.parents)
    .toEqual([cukta1]);
  await page.getByLabel("Label 1", { exact: true }).fill("checked");
  await expect(saved(page)).toBeVisible();
  await page.goto(revise(cukta2));
  await startButton(page).click();
  await expect
    .poll(async () => (await storage(page)).current.parents)
    .toEqual([cukta2]);
  await page.getByLabel("Label 1", { exact: true }).fill("checked");
  await expect(saved(page)).toBeVisible();
  // A revision is not an ordinary new definition of its word.
  await page.goto("/new/meaning?word=cukta&lang=en");
  await expect(question(page)).toBeVisible();
  const state = await storage(page);
  expect(state.saved.map((draft) => [draft.language, draft.parents])).toEqual([
    ["en", []],
    ["fr", []],
    ["en", [cukta1]],
  ]);
});

test("text from a link stays text and fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await storeDraft(page, { notes: "Private notes." });
  const meaning = `<b id="injected">${"x".repeat(400)}</b>`;
  await page.goto(`/new/meaning?meaning=${encodeURIComponent(meaning)}`);
  await expect(page.locator("main")).toContainText(meaning);
  await expect(page.locator("#injected")).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

for (const path of [
  "/new/meaning?word=cukta&lang=en",
  revise("PARENT"),
] as const)
  test(`an edit in another tab stops the start of ${path}`, async ({
    page,
  }) => {
    const href = path.replace("PARENT", fixture().definitions.cukta1);
    await storeDraft(page, { spelling: "vlacku", meaning: "First." });
    await page.goto(href);
    await expect(question(page)).toBeVisible();
    await editElsewhere(page, "The newer meaning.");
    const before = await storage(page);
    await startButton(page).click();
    await expect(page.locator("main").getByRole("status")).toHaveText(
      "The draft changed in another tab. Check it before starting.",
    );
    await expect(startButton(page)).toHaveCount(0);
    expect(await storage(page)).toEqual(before);
    await expect(button(page, "Check the draft")).toBeFocused();
    await button(page, "Check the draft").click();
    await expect(meaningField(page)).toHaveValue("The newer meaning.");
    expect(await storage(page)).toEqual(before);
    // Back still has the request, now against the newer draft.
    await page.goBack();
    await startButton(page).click();
    await expect(returnLink(page)).toBeVisible();
    const after = await storage(page);
    expect(after.current.spelling).toBe("cukta");
    expect(after.saved).toEqual([before.current]);
  });

test("a draft that another tab discarded lets the request open", async ({
  page,
}) => {
  await storeDraft(page, { spelling: "vlacku" });
  await page.goto("/new/meaning?word=cukta&lang=en");
  await expect(question(page)).toBeVisible();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().delete("drafts", "current");
  });
  await startButton(page).click();
  await button(page, "Check the draft").click();
  await expect(wordField(page)).toHaveValue("cukta");
  expect((await storage(page)).saved).toEqual([]);
});

test("a draft from an earlier version keeps its choice and the requested revision", async ({
  page,
}) => {
  const parent = fixture().definitions.cukta1;
  await page.goto("/about");
  const legacy = { word: "brodu", language: "en", text: "An older sense." };
  await page.evaluate(async (legacy) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("drafts", "current", legacy);
  }, legacy);
  for (const path of ["/new/editor", revise(parent)]) {
    await page.goto(path);
    await expect(
      page.getByRole("heading", { name: "An older draft is saved" }),
    ).toBeVisible();
  }
  expect((await storage(page)).current).toEqual(legacy);
  await button(page, "Convert it into a new draft").click();
  await expect(continueButton(page)).toHaveText(
    "Continue my draft for ‘brodu’ (en)",
  );
  await startButton(page).click();
  await expect(page.getByLabel("Headword")).toHaveValue("cukta");
  const state = await storage(page);
  expect(state.current.parents).toEqual([parent]);
  expect(state.saved.map((draft) => draft.meaning)).toEqual([legacy.text]);
});

test("a failed switch writes nothing and can be tried again", async ({
  page,
}) => {
  await storeDraft(page, { spelling: "vlacku", notes: "Private notes." });
  const before = await storage(page);
  await follow(page, "/new/meaning?word=cukta&lang=en");
  await expect(question(page)).toBeVisible();
  await failDraftWrites(page);
  await startButton(page).click();
  const status = page.locator("main").getByRole("status");
  await expect(status).toHaveText(
    "The new draft could not be opened. Local storage did not switch drafts.",
  );
  await expect(continueButton(page)).toBeVisible();
  expect(await storage(page)).toEqual(before);
  await button(page, "Try again").click();
  await expect(button(page, "Try again")).toBeEnabled();
  await expect(button(page, "Try again")).toBeFocused();
  expect(await storage(page)).toEqual(before);
  await page.evaluate(() => (window as any).__repair());
  await button(page, "Try again").click();
  await expect(wordField(page)).toHaveValue("cukta");
  expect((await storage(page)).saved).toEqual([before.current]);
});

test("a failed read of the current draft never counts as no draft", async ({
  page,
}) => {
  await storeDraft(page, { spelling: "vlacku", notes: "Private notes." });
  const before = await storage(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const get = LocalStore.prototype.get;
    LocalStore.prototype.get = async function (...args: any[]) {
      if (args[0] === "drafts" && args[1] === "current") {
        LocalStore.prototype.get = get;
        throw new Error("Injected read failure.");
      }
      return get.apply(this, args);
    };
  });
  await follow(page, "/new/meaning?word=cukta&lang=en");
  await expect(page.locator("main")).toContainText(
    "The saved draft could not be opened. Injected read failure.",
  );
  expect(await storage(page)).toEqual(before);
  await button(page, "Try again").click();
  await expect(question(page)).toBeVisible();
  expect(await storage(page)).toEqual(before);
});

for (const draft of [true, false])
  test(`an unavailable parent ${draft ? "keeps the saved draft" : "starts no draft"}`, async ({
    page,
  }) => {
    const parent = fixture().definitions.cukta1;
    await page.goto("/about");
    if (draft)
      await storeDraft(page, { spelling: "vlacku", notes: "Private notes." });
    const before = await storage(page);
    const url = `**/api/v1/events/${encodeURIComponent(parent)}*`;
    await page.route(url, (route) => route.abort("failed"));
    await page.goto(revise(parent));
    if (draft) await startButton(page).click();
    await expect(page.locator("main")).toContainText(
      "The new draft could not be opened.",
    );
    expect(await storage(page)).toEqual(before);
    await page.unroute(url);
    await button(page, "Try again").click();
    await expect(page.getByLabel("Headword")).toHaveValue("cukta");
    await expect(page).toHaveURL(/\/new\/editor$/);
    const after = await storage(page);
    expect(after.current.parents).toEqual([parent]);
    expect(after.saved).toEqual(draft ? [before.current] : []);
  });

test("a request without another draft opens at once and Add a word continues it", async ({
  page,
}) => {
  await page.goto("/new/meaning?word=cukta");
  await expect(wordField(page)).toHaveValue("cukta");
  await meaningField(page).fill("A disposable sense.");
  await expect(saved(page)).toBeVisible();
  const before = await storage(page);
  expect(before.current).toMatchObject({ spelling: "cukta", language: "en" });
  for (const path of ["/new/meaning?word=cukta&lang=en", "/new/meaning"]) {
    await page.goto(path);
    await expect(meaningField(page)).toHaveValue("A disposable sense.");
    expect(await storage(page)).toEqual(before);
  }
  await page.getByRole("link", { name: "Add a word", exact: true }).click();
  await expect(meaningField(page)).toHaveValue("A disposable sense.");
  expect(await storage(page)).toEqual(before);
  // A translation is a separate definition of the same word.
  await page.goto("/new/meaning?word=cukta&translate=1");
  await expect(
    button(page, "Keep my draft and start a translation of ‘cukta’"),
  ).toBeVisible();
  expect(await storage(page)).toEqual(before);
});

test("a link finds a draft by its word with the spelling rules of the core", async ({
  page,
}) => {
  // The browser neither trims U+0085 nor, with older tables, composes the last pair.
  const typed = " \u0085ba\u0301\u{105d2}\u0307 ";
  const word = "b\u00e1\u{105c9}";
  const visit = (spelling: string) =>
    page.goto(`/new/meaning?word=${encodeURIComponent(spelling)}&lang=en`);
  for (const [stored, asked] of [
    [typed, word],
    [word, typed],
    ["  cukta ", "cukta"],
    ["cukta", "  cukta "],
  ]) {
    await storeDraft(page, { spelling: stored, meaning: "A saved work" });
    const before = await storage(page);
    await visit(asked);
    await expect(meaningField(page)).toHaveValue("A saved work");
    await expect(page).toHaveURL(/\/new\/meaning$/);
    expect(await storage(page)).toEqual(before);
  }
  // The core keeps U+FEFF, which the browser would trim. This is another word.
  await visit("\ufeffcukta");
  await expect(
    button(page, "Continue my draft for ‘cukta’ (en)"),
  ).toBeVisible();
  // The choice names and stores the prepared spelling.
  await visit(typed);
  await button(
    page,
    `Keep my draft and start a definition for ‘${word}’ (en)`,
  ).click();
  await expect(wordField(page)).toHaveValue(word);
  expect((await storage(page)).current.spelling).toBe(word);
  await meaningField(page).fill("Another work");
  await expect(saved(page)).toBeVisible();
  await visit("cukta");
  await expect(
    button(page, `Continue my draft for ‘${word}’ (en)`),
  ).toBeVisible();
});

test("the same parent continues its revision with the edits", async ({
  page,
}) => {
  const parent = fixture().definitions.cukta1;
  await page.goto(revise(parent));
  await page.getByLabel("Label 1", { exact: true }).fill("checked");
  await expect(saved(page)).toBeVisible();
  const before = await storage(page);
  expect(before.current.parents).toEqual([parent]);
  await page.goto(revise(parent));
  await expect(page.getByLabel("Label 1", { exact: true })).toHaveValue("checked");
  expect(await storage(page)).toEqual(before);
});

for (const [name, href, laterEdit] of [
  ["another word", "/new/meaning?word=cukta&lang=en", false],
  ["the same word", "/new/meaning?word=vlacku&translate=1", false],
  ["a newer edit", "/new/meaning?word=cukta&lang=en", true],
] as const)
  test(`a conflict between two tabs keeps both drafts: ${name}`, async ({
    page,
  }) => {
    await page.goto("/new/meaning?word=vlacku&lang=en");
    await meaningField(page).fill("A saved work");
    await expect(saved(page)).toBeVisible();
    const other = await startElsewhere(page, href, "B unique work");
    if (!laterEdit) await other.close();
    await meaningField(page).fill("A changed after B");
    const status = page.locator("main").getByRole("status").last();
    await expect(status).toContainText(
      "Not saved: The draft changed in another tab.",
    );
    let theirs = "B unique work";
    if (laterEdit) {
      theirs = "B later work";
      await meaningField(other).fill(theirs);
      await expect(saved(other)).toBeVisible();
      await other.close();
      const before = await storage(page);
      // The new message has the same words, and it brings a new button.
      const pressed = (await button(page, KEEP).elementHandle())!;
      await pressed.click();
      await page.waitForFunction((node) => !node.isConnected, pressed);
      await expect(status).toContainText(
        "Not saved: The draft changed in another tab.",
      );
      expect(await storage(page)).toEqual(before);
    }
    // A failed write also changes nothing and keeps the choice.
    const before = await storage(page);
    await failDraftWrites(page);
    await button(page, KEEP).click();
    await expect(status).toContainText("Local storage did not switch drafts.");
    expect(await storage(page)).toEqual(before);
    await page.evaluate(() => (window as any).__repair());
    await button(page, KEEP).click();
    await expect(status).toHaveText("Saved in this browser");
    await meaningField(page).fill("A changed again");
    await expect(saved(page)).toBeVisible();
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(meaningField(page)).toHaveValue("A changed again");
      await expect(
        page.getByRole("link", { name: /^(Open|Return to the) saved draft/ }),
      ).toHaveCount(2);
      const state = await storage(page);
      expect(state.current.meaning).toBe("A changed again");
      expect(state.saved.map((draft) => draft.meaning)).toEqual([
        "A saved work",
        theirs,
      ]);
    }
    await returnLink(page).click();
    await expect(meaningField(page)).toHaveValue(theirs);
  });

for (const removed of [false, true])
  test(`Continue names a draft that another tab ${removed ? "removed" : "replaced"}`, async ({
    page,
  }) => {
    await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
    await page.goto("/new/meaning?word=sance&lang=en");
    await expect(question(page)).toBeVisible();
    if (removed)
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        await new LocalStore().delete("drafts", "current");
      });
    else
      await (
        await startElsewhere(
          page,
          "/new/meaning?word=cukta&lang=en",
          "B unique work",
        )
      ).close();
    const before = await storage(page);
    await continueButton(page).click();
    await expect(page.locator("main").getByRole("status")).toHaveText(
      "The draft changed in another tab. Check it before continuing.",
    );
    expect(await storage(page)).toEqual(before);
    await button(page, "Check the draft").click();
    // Without a current draft, the request itself opens.
    await expect(wordField(page)).toHaveValue(removed ? "sance" : "cukta");
    await expect(meaningField(page)).toHaveValue(
      removed ? "" : "B unique work",
    );
    if (!removed) expect(await storage(page)).toEqual(before);
  });

test("Return names a saved draft that another tab already opened", async ({
  page,
}) => {
  await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
  await page.goto("/new/meaning?word=cukta&lang=en");
  await startButton(page).click();
  await meaningField(page).fill("Work on cukta");
  await expect(saved(page)).toBeVisible();
  const other = await page.context().newPage();
  await other.goto("/new/meaning");
  await returnLink(other).click();
  await expect(meaningField(other)).toHaveValue("A saved work");
  await other.close();
  await (
    await startElsewhere(page, "/new/meaning?word=sance", "B unique work")
  ).close();
  const before = await storage(page);
  await returnLink(page).click();
  await expect(page.locator("main")).toContainText(
    "That saved draft is no longer available at this link.",
  );
  await expect(page).toHaveURL(/\?resume=/);
  await expect(page.getByRole("textbox", { name: "Meaning" })).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: /^(Open|Return to the) saved draft/ }),
  ).toHaveCount(2);
  expect(await storage(page)).toEqual(before);
  await page
    .getByRole("link", { name: "Open the current draft", exact: true })
    .click();
  await expect(meaningField(page)).toHaveValue("B unique work");
  expect(await storage(page)).toEqual(before);
});

test("two quick presses on Return open the saved draft once", async ({
  page,
}) => {
  await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
  await page.goto("/new/meaning?word=cukta&lang=en");
  await startButton(page).click();
  await meaningField(page).fill("Work on cukta");
  await expect(saved(page)).toBeVisible();
  await returnLink(page).dblclick();
  await expect(meaningField(page)).toHaveValue("A saved work");
  await expect(page).toHaveURL(/\/new\/meaning$/);
  expect((await storage(page)).saved.map((draft) => draft.meaning)).toEqual([
    "Work on cukta",
  ]);
});

/** Presses the middle of a control twice, as a quick mouse or finger does. */
async function pressTwice(page: Page, control: Locator, how: string) {
  if (how === "mouse") return control.dblclick();
  await control.scrollIntoViewIfNeeded();
  const { x, y } = await center(control);
  await Promise.all([page.touchscreen.tap(x, y), page.touchscreen.tap(x, y)]);
}
test.describe("a double press on a control that opens a draft", () => {
  test.use({ hasTouch: true });
  const link = (page: Page, name: string) =>
    page.getByRole("link", { name, exact: true });
  /** Prepares a page and returns the control and the draft that one press opens. */
  const controls: Record<
    string,
    (page: Page) => Promise<[Locator, meaning: string, saved: string[]]>
  > = {
    Return: async (page) => {
      await storeSavedRow(page);
      await page.goto("/new/meaning?word=cukta&lang=en");
      await meaningField(page).fill("Work on cukta");
      await expect(saved(page)).toBeVisible();
      return [returnLink(page), "An unrelated saved sense.", ["Work on cukta"]];
    },
    Continue: async (page) => {
      await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
      await page.goto("/new/meaning?word=cukta&lang=en");
      return [continueButton(page), "A saved work", []];
    },
    Start: async (page) => {
      await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
      await page.goto("/new/meaning?meaning=small%20bird&lang=en");
      return [startButton(page), "small bird", ["A saved work"]];
    },
    "Start a new definition": async (page) => {
      await storeSavedRow(page);
      await page.goto("/new/meaning");
      return [
        button(page, "Start a new definition"),
        "",
        ["An unrelated saved sense."],
      ];
    },
    "Try again": async (page) => {
      await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
      await follow(page, "/new/meaning?meaning=small%20bird&lang=en");
      await expect(question(page)).toBeVisible();
      await failDraftWrites(page);
      await startButton(page).click();
      await expect(button(page, "Try again")).toBeEnabled();
      await page.evaluate(() => (window as any).__repair());
      return [button(page, "Try again"), "small bird", ["A saved work"]];
    },
    "Check the draft": async (page) => {
      await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
      await page.goto("/new/meaning?word=cukta&lang=en");
      await expect(question(page)).toBeVisible();
      await editElsewhere(page, "The newer meaning.");
      await continueButton(page).click();
      return [button(page, "Check the draft"), "The newer meaning.", []];
    },
    "Open the current draft": async (page) => {
      await storeSavedRow(page);
      await page.goto("/new/meaning?word=cukta&lang=en");
      await meaningField(page).fill("Work on cukta");
      await expect(saved(page)).toBeVisible();
      await page.goto(`/new/meaning?resume=saved:${"0".repeat(36)}`);
      return [
        link(page, "Open the current draft"),
        "Work on cukta",
        ["An unrelated saved sense."],
      ];
    },
    "Keep both copies": async (page) => {
      await page.goto("/new/meaning?word=vlacku&lang=en");
      await meaningField(page).fill("A saved work");
      await expect(saved(page)).toBeVisible();
      await editElsewhere(page, "B unique work");
      await meaningField(page).fill("A changed after B");
      return [button(page, KEEP), "A changed after B", ["B unique work"]];
    },
    "Convert it into a new draft": async (page) => {
      await page.goto("/about");
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        await new LocalStore().put("drafts", "current", {
          word: "brodu",
          language: "en",
          text: "An older sense.",
        });
      });
      await page.goto("/new/meaning");
      return [
        button(page, "Convert it into a new draft"),
        "An older sense.",
        [],
      ];
    },
  };
  for (const [name, prepare] of Object.entries(controls))
    for (const how of ["mouse", "finger"])
      test(`${name} with a ${how} does the same as one press`, async ({
        page,
      }) => {
        let downloads = 0;
        page.on("download", () => downloads++);
        const [control, meaning, others] = await prepare(page);
        await expect(control).toBeVisible();
        await pressTwice(page, control, how);
        await expect(control).toHaveCount(name === "Return" ? 1 : 0);
        await expect(meaningField(page)).toHaveValue(meaning);
        // A second press that acted would show its result by now.
        await page.waitForTimeout(700);
        await expect(page).toHaveURL(/\/new\/meaning$/);
        await expect(meaningField(page)).toHaveValue(meaning);
        const state = await storage(page);
        expect(state.current.meaning).toBe(meaning);
        expect(state.saved.map((draft) => draft.meaning)).toEqual(others);
        expect(downloads).toBe(0);
      });

  test("the second press of a slower double-click on Return does not go back", async ({
    page,
  }) => {
    const [control, meaning, others] = await controls.Return(page);
    const { x, y } = await center(control);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    // The new link for the other draft is now under the pointer.
    await expect(meaningField(page)).toHaveValue(meaning);
    expect(await center(returnLink(page))).toEqual({ x, y });
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(700);
    await expect(meaningField(page)).toHaveValue(meaning);
    const state = await storage(page);
    expect(state.saved.map((draft) => draft.meaning)).toEqual(others);
  });

  test("a second press that follows a link from another page starts nothing", async ({
    page,
  }) => {
    await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
    await page.goto("/new/meaning?word=cukta&lang=en");
    const { x, y } = await center(startButton(page));
    const before = await storage(page);
    await page.goto("/about");
    // A link of an ordinary page at the place where Start appears next.
    await page.evaluate(
      ({ x, y }) => {
        const anchor = document.createElement("a");
        anchor.href = "/new/meaning?word=cukta&lang=en";
        anchor.textContent = "Add a definition";
        anchor.style.cssText = `position:fixed;z-index:9;left:${x - 5}px;top:${y - 5}px`;
        anchor.addEventListener("click", () =>
          setTimeout(() => anchor.remove()),
        );
        document.body.append(anchor);
      },
      { x, y },
    );
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.up();
    await expect(startButton(page)).toBeVisible();
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(700);
    await expect(question(page)).toBeVisible();
    expect(await storage(page)).toEqual(before);
    // A separate press works.
    await startButton(page).click();
    await expect(wordField(page)).toHaveValue("cukta");
  });

  for (const how of ["mouse", "finger", "keyboard"])
    test(`a second press on Return with the ${how}, made on purpose, returns again`, async ({
      page,
    }) => {
      const [control, meaning] = await controls.Return(page);
      for (const expected of [meaning, "Work on cukta"]) {
        if (how === "keyboard") await control.press("Enter");
        else if (how === "mouse") await control.click();
        else await control.tap();
        await expect(meaningField(page)).toHaveValue(expected);
        // Only a finger needs a moment, because a browser may not count taps.
        if (how === "finger") await page.waitForTimeout(600);
      }
    });
});

for (const [name, stored, href, fail, message] of [
  ["Return", "both", "resume", failDraftWrites, "saved"],
  ["a wizard step", "both", "/new/type", failDraftReads, "saved"],
  ["Add a word with a draft", "both", "/new/meaning", failDraftReads, "saved"],
  ["Add a word", "none", "/new/meaning", failDraftWrites, "new"],
  ["the full editor", "none", "/new/editor", failDraftWrites, "new"],
  ["the saved list", "saved", "/new/meaning", failDraftWrites, "new"],
  ["Continue", "both", "/new/meaning?word=brode", failDraftReads, "saved"],
] as const)
  test(`a failure to open a draft from ${name} never looks like no draft`, async ({
    page,
  }) => {
    if (stored === "none") await page.goto("/about");
    else await storeSavedRow(page);
    if (stored === "both") {
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { newDraft } = await import(String("/src/model/draft.ts"));
        await new LocalStore().put(
          "drafts",
          "current",
          newDraft({ spelling: "vlacku", meaning: "A saved work" }),
        );
      });
    }
    const before = await storage(page);
    const target =
      href === "resume"
        ? `/new/meaning?resume=${encodeURIComponent(before.index[0].key)}`
        : href;
    if (name !== "Continue") await fail(page);
    await follow(page, target);
    if (name === "the saved list")
      await button(page, "Start a new definition").click();
    if (name === "Continue") {
      await expect(question(page)).toBeVisible();
      await fail(page);
      await continueButton(page).click();
    }
    await expect(page.locator("main")).toContainText(
      `The ${message} draft could not be opened. `,
    );
    expect(page.url().endsWith(target)).toBe(true);
    expect(await storage(page)).toEqual(before);
    await expect(
      page.getByRole("link", { name: "Open the current draft", exact: true }),
    ).toHaveCount(name === "Return" ? 1 : 0);
    await page.evaluate(() => (window as any).__repair());
    await button(page, "Try again").click();
    if (name === "a wizard step")
      await expect(
        page.getByRole("heading", { name: "What kind of word?", exact: true }),
      ).toBeVisible();
    else if (name === "the full editor")
      await expect(page.getByLabel("Headword")).toHaveValue("");
    else
      await expect(meaningField(page)).toHaveValue(
        name === "Return"
          ? "An unrelated saved sense."
          : stored === "both"
            ? "A saved work"
            : "",
      );
    const after = await storage(page);
    if (name === "Return")
      expect(after.saved.map((draft) => draft.meaning)).toEqual([
        "A saved work",
      ]);
    else expect(after.saved).toEqual(before.saved);
    if (stored === "both" && name !== "Return")
      expect(after.current.meaning).toBe("A saved work");
  });

for (const name of ["a word", "plain Add a word", "Revise"] as const)
  test(`a draft from ${name} that nobody changed gives way without a question`, async ({
    page,
  }) => {
    await storeSavedRow(page);
    const unrelated = await storage(page);
    if (name === "Revise") {
      await page.goto(revise(fixture().definitions.cukta2));
      await expect(page.locator("main")).toContainText(
        "This draft copies every field of the parent definition.",
      );
    } else {
      await page.goto(
        name === "a word" ? "/new/meaning?word=vlacku&lang=en" : "/new/meaning",
      );
      if (name === "plain Add a word")
        await button(page, "Start a new definition").click();
      await expect(meaningField(page)).toHaveValue("");
      // The steps save their own detection. That is not an edit by the author.
      await button(page, "New word").click();
      await expect(
        page.getByRole("heading", { name: "What kind of word?", exact: true }),
      ).toBeVisible();
      for (const path of ["/new/form", "/new/gismu"]) {
        await page.goto(path);
        await expect(saved(page)).toBeVisible();
      }
      await page.goto("/new/editor");
      await expect(page.getByLabel("Headword")).toBeVisible();
    }
    await expect
      .poll(async () => "revisionNotice" in (await storage(page)).current)
      .toBe(false);
    await openWord(page, "cukta");
    const open = () =>
      page.getByRole("link", { name: "Add a definition", exact: true }).click();
    await open();
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(wordField(page)).toHaveValue("cukta");
      await expect(page).toHaveURL(/\/new\/meaning$/);
      const state = await storage(page);
      expect(state.current.spelling).toBe("cukta");
      expect(state.saved).toEqual(unrelated.saved);
    }
    // The untouched draft leaves no row when the author returns either.
    await returnLink(page).click();
    await expect(wordField(page)).toHaveValue("sance");
    expect((await storage(page)).saved).toEqual([]);
  });

test("an edit that the author takes back still protects the draft", async ({
  page,
}) => {
  await page.goto("/new/meaning?word=vlacku&lang=en");
  await expect(wordField(page)).toHaveValue("vlacku");
  const { revision } = (await storage(page)).current;
  await meaningField(page).evaluate((field: HTMLTextAreaElement) => {
    for (const value of ["x", ""]) {
      field.value = value;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await expect
    .poll(async () => (await storage(page)).current.revision)
    .not.toBe(revision);
  await page.reload();
  await expect(wordField(page)).toHaveValue("vlacku");
  const before = await storage(page);
  await page.goto("/new/meaning?word=cukta&lang=en");
  await continueButton(page).click();
  await expect(wordField(page)).toHaveValue("vlacku");
  expect(await storage(page)).toEqual(before);
  await page.goto("/new/meaning?word=cukta&lang=en");
  await startButton(page).click();
  await expect(wordField(page)).toHaveValue("cukta");
  expect((await storage(page)).saved).toEqual([before.current]);
});

for (const writer of [
  "another tab",
  "a button",
  "a button before an automatic step",
  "a button during an automatic save",
] as const)
  for (const request of ["a link", "Return"] as const)
    test(`a text that ${writer} saved without reporting an edit survives ${request}`, async ({
      page,
    }) => {
      if (request === "Return") await storeSavedRow(page);
      await page.goto("/new/meaning?word=vlacku&lang=en");
      await expect(wordField(page)).toHaveValue("vlacku");
      await page.goto("/about");
      const { current } = await storage(page);
      expect(current.untouched).toBeTruthy();
      // Each writer keeps every private field of the draft, also the mark.
      if (writer === "another tab") await editElsewhere(page, "Unique work");
      else
        await page.evaluate(async (writer) => {
          const { LocalStore } = await import(String("/src/data/store.ts"));
          const { DraftSaver } = await import(
            String("/src/pages/wizard/common.ts")
          );
          const store = new LocalStore();
          const draft = await store.get("drafts", "current");
          const saver = new DraftSaver({ store }, draft);
          const step = () => (draft.step = 3);
          let saving;
          if (writer === "a button during an automatic save") {
            saver.autosave(step);
            saving = saver.flush();
          }
          draft.meaning = "Unique work";
          if (writer === "a button before an automatic step")
            saver.autosave(step);
          await saving;
          await saver.flush();
          saver.detach();
        }, writer);
      const before = await storage(page);
      expect(before.current.meaning).toBe("Unique work");
      if (request === "a link") {
        await page.goto("/new/meaning?word=cukta&lang=en");
        await expect(question(page)).toBeVisible();
        expect(await storage(page)).toEqual(before);
        await startButton(page).click();
        await expect(wordField(page)).toHaveValue("cukta");
      } else {
        await page.goto("/new/meaning");
        await returnLink(page).click();
        await expect(wordField(page)).toHaveValue("sance");
      }
      expect((await storage(page)).saved.map((draft) => draft.meaning)).toEqual(
        ["Unique work"],
      );
    });

test("Publish does not call an unread draft a saved publication", async ({
  page,
}) => {
  await storeDraft(page, { spelling: "vlacku", meaning: "A saved work" });
  const before = await storage(page);
  await failDraftReads(page);
  await follow(page, "/new/publish");
  const main = page.locator("main");
  await expect(main.getByRole("heading")).toHaveText(["Publish"]);
  await expect(main.locator("p")).toHaveText([
    "The browser could not read your saved work for this page, and nothing was changed.",
  ]);
  await expect(main.getByRole("button")).toHaveText(["Retry reading"]);
  await page.evaluate(() => (window as any).__repair());
  await button(page, "Retry reading").click();
  await expect(button(page, "Export draft")).toBeVisible();
  await expect(main).not.toContainText("could not read");
  expect(await storage(page)).toEqual(before);
});

test("an edit in another tab protects an untouched draft while the parent loads", async ({
  page,
}) => {
  const parent = fixture().definitions.cukta1;
  await page.goto("/new/meaning?word=vlacku&lang=en");
  await expect(wordField(page)).toHaveValue("vlacku");
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked!: () => void;
  const requested = new Promise<void>((resolve) => (asked = resolve));
  await page.route(
    `**/api/v1/events/${encodeURIComponent(parent)}*`,
    async (route) => {
      asked();
      await held;
      await route.continue();
    },
  );
  await follow(page, revise(parent));
  await requested;
  await editElsewhere(page, "B unique work");
  const before = await storage(page);
  release();
  await expect(page.locator("main").getByRole("status")).toHaveText(
    "The draft changed in another tab. Check it before starting.",
  );
  expect(await storage(page)).toEqual(before);
  await button(page, "Check the draft").click();
  await expect(meaningField(page)).toHaveValue("B unique work");
});

test("the note about a missing package stays true beside a server result", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await wordField(page).fill("cukta");
  const panel = page.getByRole("region", { name: "Typed word", exact: true });
  const note = panel.getByText(
    "No usable local package is available for this language.",
    { exact: true },
  );
  await expect(note).toBeVisible();
  await button(page, "Check this word on the server").click();
  await page
    .getByRole("dialog", { name: "Check this word on this server?" })
    .getByRole("button", { name: "Check", exact: true })
    .click();
  await expect(panel).toContainText("Already exists: cukta.");
  await expect(note).toBeVisible();
  await expect(panel).not.toContainText("could not be checked");
});

const snapshot = "sha256:" + "a".repeat(64);
interface PublishCase {
  spelling?: string;
  kind?: string;
  compound?: "rafsi" | "zei";
  method?: "algorithmic" | "non-algorithmic" | "unknown";
  /** The form that the recorded run generated. */
  generated?: string;
  candidates?: boolean;
  /** A version 1 package carries no rafsi claims. */
  version?: 1 | 2;
  incomplete?: boolean;
  competitor?: boolean;
  /** A rafsi claim of the draft itself. */
  claim?: string;
}
/** Opens Publish for one draft beside a small synthetic English package. */
async function openPublish(page: Page, options: PublishCase) {
  await page.evaluate(
    async ({ options, snapshot, corePath }) => {
      const core = await import(corePath);
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { newDraft } = await import(String("/src/model/draft.ts"));
      const builders = await import(String("/src/model/builders.ts"));
      const store = new LocalStore();
      const id = (spelling: string) =>
        core.wordId({ language: "jbo", spelling });
      let spelling = options.spelling ?? "cukte";
      let compound = null;
      if (options.compound) {
        const components = [
          ["cukta", "cku"],
          ["valsi", "vla"],
        ].map(([word, rafsi]) => ({
          id: word,
          spelling: word,
          kind: "gismu",
          definition: null,
          gloss: "",
          claims: [{ rafsi, pair: core.rafsiPairId(id(word), rafsi) }],
          locked: null,
        }));
        const result = core.buildLujvo({ profile: "cll", components });
        spelling = result.candidates[0].spelling;
        compound = builders.compoundMetadata(
          result,
          result.candidates[0],
          components,
          "",
        );
        if (options.compound === "zei")
          compound.scoring = {
            id: "https://github.com/int19h/jbovlacku/blob/main/docs/morphology.md#zei-lujvo-linking",
            version: "1",
          };
      }
      const formation = options.method
        ? builders.manualFormation([], "Chosen by hand.")
        : null;
      if (formation) {
        formation.method = options.method;
        if (options.method === "algorithmic") {
          formation.algorithm = {
            id: "https://example.test/algorithm",
            version: "1",
            implementation: null,
            parameters: {
              weighting: "a",
              matching: "b",
              transliteration: "c",
              candidates: "d",
              aggregation: "e",
            },
          };
          formation.generated = options.generated ?? spelling;
          if (options.candidates !== false)
            formation.candidates = [
              { form: formation.generated, score: null, rank: 1 },
            ];
        }
      }
      await store.put(
        "drafts",
        "current",
        newDraft({
          spelling,
          kind: options.kind ?? (options.compound ? "lujvo" : "gismu"),
          meaning: "A disposable meaning.",
          text: "A disposable meaning.",
          structured: false,
          frameMode: "none",
          step: 5,
          compound,
          formation,
          rafsiClaims: options.claim
            ? [{ rafsi: options.claim, rationale: "Disposable claim." }]
            : [],
          evidenceForm: compound || formation ? spelling : null,
        }),
      );
      const entry = (word: string, rafsi: string, i: number) => ({
        event: "jve1:" + String(i).repeat(64),
        word: { language: "jbo", spelling: word },
        language: "en",
        glosses: [],
        plain_text: "Synthetic entry.",
        classification: { kind: "gismu", selmaho: [] },
        body: null,
        ...(options.version === 1
          ? {}
          : {
              issuer: "ed25519:" + "1".repeat(64),
              attribution: null,
              notes: false,
              rafsi: [rafsi],
              rafsi_complete: !options.incomplete,
            }),
      });
      await store.put("packages", "en", {
        version: options.version ?? 2,
        snapshot,
        entries: [
          entry("cukta", "cku", 1),
          entry("valsi", "vla", 2),
          ...(options.competitor ? [entry("cakfu", "cku", 3)] : []),
        ],
      });
    },
    { options, snapshot, corePath },
  );
  await follow(page, "/new/publish");
  await expect(
    page.getByRole("region", { name: "Known conflicts" }),
  ).toBeVisible();
}
const conflicts = (page: Page) =>
  page.getByRole("region", { name: "Known conflicts" });
const publish = (page: Page) =>
  page.locator("aside").getByRole("button", { name: "Publish", exact: true });
const NONE_KNOWN = "No competing claim is known in that coverage.";

test("Publish claims rafsi coverage only from a package with claims", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublish(page, { compound: "rafsi", version: 1 });
  await expect(conflicts(page)).toContainText(
    "Component rafsi: The local package carries no rafsi claims, so rafsi conflict coverage is unknown.",
  );
  await expect(conflicts(page)).not.toContainText(NONE_KNOWN);
  await openPublish(page, { compound: "rafsi" });
  await expect(conflicts(page)).toContainText(
    `They cover retained claims in that package only. ${NONE_KNOWN}`,
  );
  await openPublish(page, { compound: "rafsi", incomplete: true });
  await expect(conflicts(page)).toContainText("coverage is incomplete for");
  await openPublish(page, { compound: "rafsi", competitor: true });
  await expect(conflicts(page)).toContainText("cku is also claimed by cakfu.");
  await expect(conflicts(page)).not.toContainText(NONE_KNOWN);
  await openPublish(page, { compound: "zei" });
  await expect(conflicts(page)).toContainText(
    "Zei links whole component words. No rafsi assignment applies.",
  );
  await expect(conflicts(page)).not.toContainText("coverage");
});

for (const [name, options] of [
  ["a spelling without evidence", {}],
  ["a manual choice", { method: "non-algorithmic" }],
  ["an unknown method", { method: "unknown" }],
  [
    "a run for an earlier spelling",
    { method: "algorithmic", generated: "cukti" },
  ],
  ["a run without candidates", { method: "algorithmic", candidates: false }],
] as [string, PublishCase][])
  test(`${name} shows known root conflicts without a recorded run`, async ({
    page,
  }) => {
    await createIdentity(page);
    await openPublish(page, options);
    await expect(conflicts(page)).toContainText(
      "Root conflicts in the local package of snapshot aaaaaaaaaaaa…. 1 known conflict.",
    );
    await expect(
      conflicts(page).getByText("final-vowel conflict with cukta."),
    ).toHaveText("final-vowel conflict with cukta.");
    await expect(conflicts(page)).not.toContainText("recorded");
    await expect(publish(page)).toBeDisabled();
    await page
      .getByLabel(
        "I publish cukte although the local package shows a known root conflict with cukta.",
        { exact: true },
      )
      .check();
    await expect(publish(page)).toBeEnabled();
  });

test("a recorded run for this form still names what is new", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublish(page, { method: "algorithmic" });
  await expect(conflicts(page)).toContainText(
    "Root conflicts were checked again against the local package of snapshot aaaaaaaaaaaa…. 1 known conflict. 1 new since the recorded run.",
  );
  await expect(conflicts(page)).toContainText(
    "New since the recorded run: final-vowel conflict with cukta.",
  );
  await page
    .getByLabel(
      "I publish cukte although the local package shows a new root conflict with cukta.",
      { exact: true },
    )
    .check();
  await expect(publish(page)).toBeEnabled();
});

/** Counts signatures and sends, and holds the history read of the signer. */
async function pressPublishAndHold(page: Page) {
  const sends: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/v1/events"))
      sends.push(request.url());
  });
  await page.evaluate(() => {
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    (window as any).signatures = 0;
    crypto.subtle.sign = (...args: Parameters<typeof sign>) => {
      (window as any).signatures += 1;
      return sign(...args);
    };
  });
  const history = await hold(page, "**/api/v1/identity-heads/**");
  await publish(page).click();
  await acceptFirstSignature(page);
  await history.seen;
  return {
    release: history.release,
    async expectNothing() {
      expect(await page.evaluate(() => (window as any).signatures)).toBe(0);
      expect(sends).toEqual([]);
      expect(
        await page.evaluate(async () => {
          const { LocalStore } = await import(String("/src/data/store.ts"));
          const store = new LocalStore();
          return [
            (await store.list("outbox")).length,
            Boolean(await store.get("drafts", "current")),
          ];
        }),
      ).toEqual([0, true]);
    },
  };
}

for (const [name, options, label] of [
  ["root conflict", {}, /^I publish cukte although/],
  [
    "component conflict",
    { compound: "rafsi", competitor: true },
    /although other words claim its component rafsi/,
  ],
  [
    "rafsi claim",
    { claim: "cku" },
    /although other words claim the same rafsi/,
  ],
] as [string, PublishCase, RegExp][])
  for (const again of [false, true])
    test(`a ${name} approval ${again ? "taken back and given again" : "taken back"} after Publish signs and sends nothing`, async ({
      page,
    }) => {
      await createIdentity(page);
      await openPublish(page, options);
      for (const box of await page.locator("aside").getByRole("checkbox").all())
        await box.check();
      const attempt = await pressPublishAndHold(page);
      const approval = page.getByRole("checkbox", { name: label });
      await approval.uncheck();
      if (again) await approval.check();
      attempt.release();
      await expect(page.locator("aside")).toContainText(
        "The preview changed. Review it again before publishing.",
      );
      await attempt.expectNothing();
      // The page stays usable for a new decision.
      await approval.check();
      await publish(page).click();
      await expect(page).toHaveURL(/\/word\//);
    });

test("leaving Publish by Edit after the press signs and sends nothing", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublish(page, {});
  await page.getByLabel(/^I publish cukte although/).check();
  const attempt = await pressPublishAndHold(page);
  await page.getByRole("link", { name: "Edit", exact: true }).click();
  await expect(page).toHaveURL(/\/new\/places/);
  attempt.release();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "You left the page. Nothing was signed.",
  );
  await attempt.expectNothing();
});

test("Publish is off from its last check to the save, and leaving after that keeps the delivery", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublish(page, {});
  await page.getByLabel(/^I publish cukte although/).check();
  await page.evaluate(() => {
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    crypto.subtle.sign = async (...args: Parameters<typeof sign>) => {
      await new Promise<void>((resolve) => {
        (window as any).allowSignature = resolve;
      });
      crypto.subtle.sign = sign;
      return sign(...args);
    };
  });
  const send = await hold(page, "**/api/v1/events");
  await publish(page).click();
  await acceptFirstSignature(page);
  await page.waitForFunction(() => (window as any).allowSignature);
  // A person can reach no control of the page, by pointer or by keyboard.
  expect(
    await page.evaluate(
      () =>
        [
          ...document.querySelectorAll("main a, main button, main input"),
        ].filter((control) => !control.closest("[inert]")).length,
    ),
  ).toBe(0);
  await page.evaluate(() => (window as any).allowSignature());
  await send.seen;
  await expect(page.locator("main")).not.toHaveAttribute("inert");
  await follow(page, "/about");
  send.release();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().list("outbox")).map((item: any) =>
          Object.values(item.peers).map((peer: any) => peer.state),
        );
      }),
    )
    .toEqual([["accepted"], ["accepted"]]);
});

test("the signed group of a manual choice keeps its exact evidence", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublish(page, { method: "non-algorithmic" });
  await page.getByLabel(/^I publish cukte although/).check();
  await page.route("**/api/v1/events", (route) => route.abort("failed"));
  await publish(page).click();
  await acceptFirstSignature(page);
  await expect(
    page.getByRole("region", { name: "Saved publication" }),
  ).toBeVisible();
  const group = await page.evaluate(async (corePath) => {
    const core = await import(corePath);
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    return {
      cukta: core.wordId({ language: "jbo", spelling: "cukta" }),
      items: items
        .sort((a: any, b: any) => a.order - b.order)
        .map((item: any) => {
          const { envelope, body } = JSON.parse(item.transport);
          return { action: envelope.header.action, body };
        }),
    };
  }, corePath);
  expect(group.items.map((item: any) => item.action.kind)).toEqual([
    "definition.publish",
    "judgment.set",
  ]);
  const [{ action, body }] = group.items;
  expect(action).toMatchObject({
    kind: "definition.publish",
    language: "en",
    parents: [],
    origin: "native",
  });
  expect(body).toEqual({
    word: { language: "jbo", spelling: "cukte" },
    language: "en",
    text: [["A disposable meaning."]],
    classification: { kind: "gismu" },
    etymology: {
      formation: {
        method: "non-algorithmic",
        selection_reason: [["Chosen by hand."]],
        conflicts: [{ word: group.cukta, rule: "final-vowel", snapshot }],
      },
    },
    license: {
      expression: "CC0-1.0",
      url: "https://creativecommons.org/publicdomain/zero/1.0/",
    },
  });
});

test("the backup reminder links to the key page and Stop names no missing row", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublish(page, { spelling: "brodu" });
  const reminder = page.locator("aside p.notice", {
    hasText: "Test your key backup",
  });
  await expect(reminder).toHaveText(
    "Test your key backup. It is untested. You can publish now and test it later. Losing this key without a backup makes this identity unusable.",
  );
  await expect(
    reminder.getByRole("link", { name: "Test your key backup", exact: true }),
  ).toHaveAttribute("href", "/identity");
  // One waiting record, first with a waiting dependent, then with a delivered one.
  for (const dependent of ["waiting", "delivered"]) {
    const id = `jve1:${dependent === "waiting" ? "4" : "5"}`.padEnd(69, "0");
    await page.goto("/outbox");
    await page.evaluate(
      async ({ id, dependent }) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { freshPeer } = await import(String("/src/data/delivery.ts"));
        const store = new LocalStore();
        const item = (
          order: number,
          own: string,
          previous: string[],
          peer: object,
        ) => ({
          id: own,
          identity: "test",
          group: id,
          order,
          stopped: false,
          signedAt: Date.now(),
          transport: JSON.stringify({
            envelope: {
              id: own,
              header: {
                issuer: "test",
                previous,
                action: { kind: "judgment.set", target: id, value: "bless" },
              },
            },
            body: null,
          }),
          label: { subject: "cuntrix", action: "endorsement", href: "/" },
          recipients: {},
          peers: { self: { ...freshPeer(), ...peer } },
        });
        const waiting = {
          state: "unknown",
          failure: "offline",
          attempts: 1,
          lastAttempt: Date.now(),
          nextAttempt: Date.now() + 90000,
          error: "No connection to the server.",
        };
        const next = `${id.slice(0, -1)}1`;
        await store.queueGroup([
          item(0, id, [], waiting),
          item(
            1,
            next,
            [id],
            dependent === "waiting"
              ? waiting
              : { state: "accepted", attempts: 1, lastAttempt: Date.now() },
          ),
        ]);
      },
      { id, dependent },
    );
    await page.reload();
    await page
      .locator(`[data-outbox-record="${id}"]`)
      .getByRole("button", { name: "Stop retrying" })
      .click();
    await expect(page.locator("#app > [role=status]")).toHaveText(
      "Stopped. The signed record and its receipts stay in this browser. Stop affects only this record. Records that depend on it keep their own state. This does not retract a public record or cancel a request already in flight.",
    );
  }
});
