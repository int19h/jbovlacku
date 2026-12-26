import { test, expect, type Page } from "@playwright/test";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  finger,
  fixture,
  openWord,
  press,
} from "./helpers.ts";
import { appendRichText } from "./rich-helpers.ts";

test.use({ actionTimeout: 15000 });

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
const continueLink = (page: Page) =>
  page.getByRole("link", { name: "Continue the saved draft", exact: true });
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
  const { revision, updatedAt, savedDrafts, revisionNotice, ...rest } = draft;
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
  for (const [name, asked, start] of [
    [
      "Add a definition",
      "a definition for ‘cukta’ (en)",
      "Start this definition",
    ],
    ["Add a translation", "a translation of ‘cukta’", "Start this translation"],
    ["Revise", "a revision of this definition", "Start this revision"],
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
        `This browser has a draft for a new word. You can return to it after you start ${asked}.`,
      );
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
      await continueLink(page).click();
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
      const started = await check();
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

test("the form shows the word of the link after a draft without edits", async ({
  page,
}) => {
  await page.goto("/");
  await openWord(page, "vlacku");
  await page
    .getByRole("link", { name: "Add a definition", exact: true })
    .click();
  await expect(wordField(page)).toHaveValue("vlacku");
  await page.goBack();
  await openWord(page, "cukta");
  await page
    .getByRole("link", { name: "Add a definition", exact: true })
    .click();
  await expect(page.locator("main")).toContainText(
    "This browser has a draft for ‘vlacku’ (en). You can return to it after you start a definition for ‘cukta’ (en).",
  );
  await button(page, "Start this definition").click();
  await expect(wordField(page)).toHaveValue("cukta");
  const state = await storage(page);
  expect(state.saved.map((draft) => draft.spelling)).toEqual(["vlacku"]);
  // Back leaves the wizard. It does not ask the answered question again.
  await page.goBack();
  await expect(page).toHaveTitle("cukta · jbovlacku");
});

test("Add it in the search asks for its meaning", async ({ page }) => {
  await storeDraft(page, { spelling: "cukta" });
  const search = page.getByLabel("Search words and meanings");
  await search.fill("small blue bird");
  await search.press("Enter");
  await page.getByRole("link", { name: "Add it", exact: true }).click();
  await expect(page.locator("main")).toContainText(
    "This browser has a draft for ‘cukta’ (en). You can return to it after you start a definition for ‘small blue bird’ (en).",
  );
  await button(page, "Start this definition").click();
  await expect(meaningField(page)).toHaveValue("small blue bird");
  await expect(wordField(page)).toHaveValue("");
  await page.reload();
  await expect(meaningField(page)).toHaveValue("small blue bird");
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
    await expect(page.locator("main")).toContainText(
      "This browser has a draft for a new word.",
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
  await expect(page.locator("main")).toContainText(
    "This browser has a draft for ‘cukta’ (en). You can return to it after you start a definition for ‘cukta’ (fr).",
  );
  await button(page, "Start this definition").click();
  await expect
    .poll(async () => (await storage(page)).current.language)
    .toBe("fr");
  await expect(meaningField(page)).toHaveValue("");
  // A definition without a parent is not the requested revision.
  await page.goto(revise(cukta1));
  await button(page, "Start this revision").click();
  await expect
    .poll(async () => (await storage(page)).current.parents)
    .toEqual([cukta1]);
  await page.goto(revise(cukta2));
  await expect(page.locator("main")).toContainText(
    "This browser has a draft for ‘cukta’ (en). You can return to it after you start a revision of this definition.",
  );
  await button(page, "Start this revision").click();
  await expect
    .poll(async () => (await storage(page)).current.parents)
    .toEqual([cukta2]);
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
    await page.getByRole("button", { name: /^Start this/ }).click();
    await expect(page.locator("main").getByRole("status")).toHaveText(
      "The draft changed in another tab. Check it before starting.",
    );
    await expect(page.getByRole("button", { name: /^Start this/ })).toHaveCount(
      0,
    );
    expect(await storage(page)).toEqual(before);
    await expect(button(page, "Check the draft")).toBeFocused();
    await button(page, "Check the draft").click();
    await expect(meaningField(page)).toHaveValue("The newer meaning.");
    expect(await storage(page)).toEqual(before);
    // Back still has the request, now against the newer draft.
    await page.goBack();
    await page.getByRole("button", { name: /^Start this/ }).click();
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
  await button(page, "Start this definition").click();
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
  await page.goto(revise(parent));
  await expect(
    page.getByRole("heading", { name: "An older draft is saved" }),
  ).toBeVisible();
  expect((await storage(page)).current).toEqual(legacy);
  await button(page, "Convert it into a new draft").click();
  await expect(page.locator("main")).toContainText(
    "This browser has a draft for ‘brodu’ (en). You can return to it after you start a revision of this definition.",
  );
  await button(page, "Start this revision").click();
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
  // The last write of the transaction aborts it, after the other two writes.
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
  await button(page, "Start this definition").click();
  const status = page.locator("main").getByRole("status");
  await expect(status).toHaveText(
    "The new draft could not be opened. Local storage did not switch drafts.",
  );
  await expect(continueLink(page)).toBeVisible();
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
    "The new draft could not be opened. Injected read failure.",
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
    if (draft) await button(page, "Start this revision").click();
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
  await expect(page.locator("main")).toContainText(
    "This browser has a draft for ‘cukta’ (en). You can return to it after you start a translation of ‘cukta’.",
  );
  expect(await storage(page)).toEqual(before);
});

test("the same parent continues its revision with the edits", async ({
  page,
}) => {
  const parent = fixture().definitions.cukta1;
  await page.goto(revise(parent));
  await page.getByLabel("Labels").fill("checked");
  await expect(saved(page)).toBeVisible();
  const before = await storage(page);
  expect(before.current.parents).toEqual([parent]);
  await page.goto(revise(parent));
  await expect(page.getByLabel("Labels")).toHaveValue("checked");
  expect(await storage(page)).toEqual(before);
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
