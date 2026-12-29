import { test, expect, type Locator, type Page } from "@playwright/test";
import { acceptFirstSignature, createIdentity } from "./helpers.ts";

const indicator = (page: Page) => page.locator(".action-bar [role=status]");
const meaning = (page: Page) =>
  page.getByRole("textbox", { name: "Meaning", exact: true });
/** What storage holds now for the current draft. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().get("drafts", "current")) ?? null;
  });

/** Opens the app, saves one complete draft and shows it at the given step. */
async function openDraft(page: Page, path: string, changes: object = {}) {
  await page.evaluate(async (changes) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    await store.put(
      "drafts",
      "current",
      newDraft({
        spelling: "cukte",
        kind: "gismu",
        meaning: "First meaning.",
        text: "First meaning.",
        structured: false,
        frameMode: "none",
        step: 5,
        ...changes,
      }),
    );
  }, changes);
  // A link keeps the unlocked key, which a load of the page drops.
  await page.evaluate((href) => {
    const anchor = document.createElement("a");
    anchor.href = href;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }, path);
  if (path === "/new/meaning")
    await expect(meaning(page)).toHaveValue("First meaning.");
}

const held = (page: Page) => page.waitForFunction(() => (window as any).allow);
const allow = (page: Page) => page.evaluate(() => (window as any).allow());

/** Presses Publish and holds the first signature, after the last check. */
async function holdPublication(page: Page) {
  await page.evaluate(() => {
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    crypto.subtle.sign = async (...args: Parameters<typeof sign>) => {
      await new Promise<void>((resolve) => {
        (window as any).allow = resolve;
      });
      crypto.subtle.sign = sign;
      return sign(...args);
    };
  });
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await acceptFirstSignature(page);
  await held(page);
}

for (const outcome of ["signed here", "published by another tab"])
  test(`a page opened during a publication keeps its text when the draft is ${outcome}`, async ({
    page,
  }) => {
    await createIdentity(page);
    await openDraft(page, "/new/publish");
    await holdPublication(page);
    await page.getByRole("link", { name: "Add a word" }).click();
    await expect(meaning(page)).toHaveValue("First meaning.");
    if (outcome !== "signed here")
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const store = new LocalStore();
        const { revision } = await store.get("drafts", "current");
        await store.put("drafts", `published:${revision}`, {
          revision,
          draftKey: "current",
          group: "other",
          ids: ["jve1:" + "1".repeat(64)],
          identity: "ed25519:" + "1".repeat(64),
          signedAt: Date.now(),
        });
        await store.deleteDraft("current", { revision });
      });
    // The page is off until the held publication ends. Then the author types.
    await allow(page);
    await expect.poll(() => stored(page)).toBeNull();
    await expect(page.locator("main")).not.toHaveAttribute("inert");
    await meaning(page).press("End");
    await meaning(page).pressSequentially(" More.");
    await expect(indicator(page)).toContainText("Not saved:");
    // The page does not go away with the text, and says how to keep it.
    await page.getByRole("link", { name: "About" }).first().click();
    await expect(indicator(page)).toContainText("Your unsaved edits stay");
    await expect(page).toHaveURL(/\/new\/meaning/);
    await indicator(page)
      .getByRole("button", { name: "keep this copy" })
      .click();
    await expect(indicator(page)).toHaveText("Saved in this browser");
    await page.reload();
    await expect(meaning(page)).toHaveValue("First meaning. More.");
  });

/** Holds one method of the store of this page until `allow` is called. */
const holdStore = (page: Page, method: string) =>
  page.evaluate(async (method) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype[method];
    LocalStore.prototype[method] = async function (...args: unknown[]) {
      LocalStore.prototype[method] = original;
      const result = await original.apply(this, args);
      await new Promise<void>((resolve) => {
        (window as any).allow = resolve;
      });
      return result;
    };
  }, method);
const discard = (page: Page) =>
  page.getByRole("button", { name: "Discard draft" }).click();

test("a page that the author opens during Discard keeps its text", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/about");
  await openDraft(page, "/new/meaning");
  await holdStore(page, "deleteDraft");
  await discard(page);
  await held(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await allow(page);
  await expect(meaning(page)).toHaveValue("");
  await meaning(page).fill("Second meaning.");
  await expect(indicator(page)).toHaveText("Saved in this browser");
  await page.waitForTimeout(300);
  await page.reload();
  await expect(meaning(page)).toHaveValue("Second meaning.");
});

test("Discard during a save of this page discards the draft", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/about");
  await openDraft(page, "/new/meaning");
  await holdStore(page, "saveDraft");
  await meaning(page).fill("Second meaning.");
  await held(page);
  await discard(page);
  await page.waitForTimeout(200);
  await allow(page);
  await expect(page).toHaveURL(/:\d+\/$/);
  expect(await stored(page)).toBeNull();
});

for (const wait of ["saveDraft", "deleteDraft"])
  test(`a confirmed Discard takes no more text while it waits for ${wait}`, async ({
    page,
  }) => {
    page.on("dialog", (dialog) => void dialog.accept());
    await page.goto("/about");
    await openDraft(page, "/new/meaning");
    // The held step ends with an error, so the page goes on with its text.
    await page.evaluate(async (wait) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { deleteDraft, saveDraft } = LocalStore.prototype;
      const hold = () =>
        new Promise<void>((resolve) => ((window as any).allow = resolve));
      if (wait === "saveDraft")
        LocalStore.prototype.saveDraft = async function (...args: unknown[]) {
          LocalStore.prototype.saveDraft = saveDraft;
          const result = await saveDraft.apply(this, args);
          await hold();
          return result;
        };
      LocalStore.prototype.deleteDraft = async () => {
        LocalStore.prototype.deleteDraft = deleteDraft;
        if (wait === "deleteDraft") await hold();
        throw new Error("The disk is full.");
      };
    }, wait);
    await meaning(page).fill("Second meaning.");
    if (wait === "saveDraft") await held(page);
    else await expect(indicator(page)).toHaveText("Saved in this browser");
    await discard(page);
    if (wait === "deleteDraft") await held(page);
    await expect(meaning(page)).not.toBeFocused();
    await meaning(page).evaluate((node) => (node as HTMLElement).focus());
    await expect(meaning(page)).not.toBeFocused();
    await allow(page);
    await expect(page.locator("#app > [role=status]")).toContainText(
      "The draft could not be discarded.",
    );
    await expect(meaning(page)).toHaveValue("Second meaning.");
    await meaning(page).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" More.");
    await expect(indicator(page)).toHaveText("Saved in this browser");
    expect((await stored(page)).meaning).toBe("Second meaning. More.");
  });

test("Discard keeps unsaved text when another tab changed the draft", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/about");
  await openDraft(page, "/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const draft = await store.get("drafts", "current");
    await store.put("drafts", "current", {
      ...draft,
      meaning: "Other tab.",
      revision: crypto.randomUUID(),
    });
  });
  await meaning(page).evaluate((input) => {
    (input as HTMLTextAreaElement).value = "Second meaning.";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Discard draft")!
      .click();
  });
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The draft changed in another tab. Nothing was discarded. Your unsaved edits stay on this page.",
  );
  await expect(meaning(page)).toHaveValue("Second meaning.");
  await indicator(page)
    .getByRole("button", { name: "Keep both copies" })
    .click();
  await expect(indicator(page)).toHaveText("Saved in this browser");
  expect((await stored(page)).meaning).toBe("Second meaning.");
  await expect(
    page.getByRole("link", { name: "Return to the saved draft" }),
  ).toBeVisible();
});

/** Edits one draft with a saver of its own, at exact moments of a save. */
for (const [name, path] of [
  ["place description", ["places", 0, "description"]],
  ["note of a rafsi claim", ["rafsiClaims", 0, "rationale"]],
] as const)
  for (const way of ["a save", "a choice to keep both copies"])
    for (const undo of [true, false])
      test(`an edit of a ${name} during ${way} ${undo ? "and its undo are" : "is"} saved`, async ({
        page,
      }) => {
        await page.goto("/about");
        const result = await page.evaluate(
          async ({ path, way, undo }) => {
            const { LocalStore } = await import(String("/src/data/store.ts"));
            const { newDraft, newPlace } = await import(
              String("/src/model/draft.ts")
            );
            const common = await import(String("/src/pages/wizard/common.ts"));
            const store = new LocalStore();
            const draft = newDraft({
              spelling: "bajra",
              kind: "gismu",
              text: "runs",
              places: [newPlace(1)],
              rafsiClaims: [{ rafsi: "baj", rationale: [] }],
            });
            await store.put("drafts", "current", draft);
            const saver = new common.DraftSaver({ store }, draft);
            const change = (text: string) => {
              (draft as any)[path[0]][path[1]][path[2]] = [[text]];
              saver.touch();
            };
            if (way !== "a save") {
              await store.put("drafts", "current", {
                ...structuredClone(draft),
                revision: crypto.randomUUID(),
              });
              change("walker");
              await saver.flush();
            }
            change("runner");
            const put = IDBObjectStore.prototype.put;
            let puts = 0;
            IDBObjectStore.prototype.put = function (...args: [any, any?]) {
              const request = put.apply(this, args);
              // The edit is taken back after the write, before its commit.
              if (args[1] === "current" && !puts++ && undo) change("runner");
              return request;
            };
            const saving =
              way === "a save" ? saver.flush() : saver.keepThisCopy();
            // The save reads the revision now.
            change("person running");
            const saved = await saving;
            IDBObjectStore.prototype.put = put;
            const row = (await store.get("drafts", "current")) as any;
            return {
              saved,
              unsaved: saver.hasUnsaved,
              status: saver.indicator.textContent,
              stored: row[path[0]][path[1]][path[2]],
            };
          },
          { path, way, undo },
        );
        expect(result).toEqual({
          saved: true,
          unsaved: false,
          status: "Saved in this browser",
          stored: [[undo ? "runner" : "person running"]],
        });
      });

test("an edit during a save that fails stays unsaved", async ({ page }) => {
  await page.goto("/about");
  const result = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    const common = await import(String("/src/pages/wizard/common.ts"));
    const store = new LocalStore();
    const draft = newDraft({ places: [newPlace(1)] });
    await store.put("drafts", "current", draft);
    const saver = new common.DraftSaver({ store }, draft);
    const change = (text: string) => {
      draft.places[0].description = [[text]];
      saver.touch();
    };
    const save = store.saveDraft.bind(store);
    store.saveDraft = async () => {
      throw new Error("Probe failure");
    };
    change("runner");
    const saving = saver.flush();
    change("");
    const first = await saving;
    const unsaved = saver.hasUnsaved;
    store.saveDraft = save;
    const second = await saver.flush();
    const row = (await store.get("drafts", "current")) as any;
    return [first, unsaved, second, row.places[0].description];
  });
  expect(result).toEqual([false, true, true, [[""]]]);
});

const example = { language: "jbo", text: "", translation: [], notes: [] };
const place = {
  index: 1,
  description: [["the runner"]],
  glosses: [],
  kind: "unspecified",
  hint: null,
  derivations: [],
  defaults: [],
  constraints: [],
};

test("a line break of the original stays through an edit of its row", async ({
  page,
}) => {
  await page.goto("/about");
  const value = "New\nYork";
  const [source, operand, fallback] = [
    { label: value, url: null, event: null, locator: value },
    { id: "x", category: value, description: [], minimum: 1, maximum: 1 },
    {
      kind: "conventional",
      format: "lojban",
      language: "",
      text: value,
      condition: [],
      explanation: [],
    },
  ];
  await openDraft(page, "/new/editor", {
    kind: "cmavo",
    frameMode: "fixed",
    places: [{ ...place, defaults: [fallback] }],
    labels: [value],
    selmaho: [value],
    examples: [{ ...example, text: value }],
    sources: [source],
    operands: [operand],
  });
  for (const label of [
    "Label 1",
    "selma'o 1",
    "Example 1",
    "Source 1 label",
    "Source 1 position",
    "Operand 1 category",
    "Default value 1 for place 1",
  ]) {
    await page.getByLabel(label, { exact: true }).press("Control+End");
    await page.keyboard.type("!");
  }
  await expect(indicator(page)).toHaveText("Saved in this browser");
  const body = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { draftToBody } = await import(String("/src/model/draft.ts"));
    const { body } = draftToBody(
      await new LocalStore().get("drafts", "current"),
    );
    return [
      body.labels[0],
      body.classification.selmaho[0],
      body.examples[0].text,
      body.sources[0].label,
      body.sources[0].locator,
      body.operands[0].category,
      body.frame.places[0].defaults[0].value.text,
    ];
  });
  expect(body).toEqual(body.map(() => "New\nYork!"));
});

test("Review and the editor lead to an unfinished row", async ({ page }) => {
  await page.goto("/about");
  await openDraft(page, "/new/publish", {
    examples: [{ ...example }, { ...example, language: "en" }],
  });
  const message = "Complete example 2 or remove it.";
  await expect(page.locator("main")).toContainText(message);
  await page.getByRole("link", { name: "Go to Example 2" }).click();
  const row = page.getByLabel("Example 2", { exact: true });
  await expect(row).toBeFocused();
  await expect(page).toHaveURL(/\/new\/editor$/);
  await row.evaluate((node) => {
    node.closest("details")!.open = false;
    node.blur();
  });
  await page.getByRole("button", { name: "Go to Example 2" }).click();
  await expect(row).toBeFocused();
  await expect(row).toBeVisible();
  // The steps have no closed section open. The same control still leads there.
  await page.getByRole("link", { name: "Places" }).click();
  await expect(page).toHaveURL(/\/new\/places$/);
  await page.getByRole("button", { name: "Go to Example 2" }).click();
  await expect(row).toBeFocused();
});

test("a typed gloss counts without Enter, and Review takes the first press", async ({
  page,
}) => {
  await page.goto("/about");
  await openDraft(page, "/new/places", { frameMode: "fixed", places: [place] });
  const gloss = page.getByLabel("Add a gloss", { exact: true });
  await gloss.click();
  await page.keyboard.type("dropped");
  await page.keyboard.press("Escape");
  await expect(gloss).toHaveValue("");
  await page.keyboard.type("emptied");
  await gloss.fill("");
  await page.keyboard.type("first (in a race)");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("fr: second");
  await page.getByLabel("Add a gloss for place 1").click();
  await page.keyboard.type("runner");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page).toHaveURL(/\/new\/publish$/);
  await expect(page.locator(".preview-card")).toContainText("first");
  await expect(page.locator(".preview-card")).toContainText("second");
  await expect(page.locator(".preview-card")).toContainText("runner");
  const draft = await stored(page);
  expect([draft.glosses, draft.places[0].glosses]).toEqual([
    [
      { language: "en", text: "first", sense: "in a race" },
      { language: "fr", text: "second", sense: null },
    ],
    [{ language: "en", text: "runner", sense: null }],
  ]);
});

test("text in “Add a part” stays, and Review names it", async ({ page }) => {
  await page.goto("/about");
  await openDraft(page, "/new/lujvo", { kind: "lujvo", spelling: "" });
  const part = page.getByLabel("Add a part", { exact: true });
  await part.fill("klama");
  await expect(indicator(page)).toHaveText("Saved in this browser");
  await page.reload();
  await expect(part).toHaveValue("klama");
  await page.getByRole("link", { name: "Publish" }).click();
  await expect(page.locator("main")).toContainText(
    "Warning: “klama” in “Add a part” is not a part of this word.",
  );
  await page.getByRole("link", { name: "Go to Add a part" }).click();
  await part.click();
  await part.press("Enter");
  await expect(part).toHaveValue("");
  await expect
    .poll(async () => {
      const { lujvo } = await stored(page);
      return [lujvo.components.length, lujvo.unaddedPart];
    })
    .toEqual([1, undefined]);
});

const source = (id: string, language: string, word: string) => ({
  id,
  language,
  name: language,
  word,
  input: "",
  aiNoteGroup: [],
  weight: { numerator: "1", denominator: "2" },
});
const generator = (preset: string | null, rows: object[]) => ({
  preset,
  rows,
  candidates: "source-letters",
  selected: null,
  manual: "",
  acknowledged: [],
  reason: "",
  window: 12,
});
/** Goes back in the history, which takes no focus from the field. */
const leave = async (page: Page) => {
  await page.goBack();
  await expect(page).not.toHaveURL(/\/new\//);
};

test("a field that acts when the author leaves it also acts when the page goes away", async ({
  page,
}) => {
  await page.goto("/about");
  await openDraft(page, "/new/gismu", {
    gismu: generator(null, [source("a", "eng", "run")]),
  });
  await page.getByLabel("Language tag of row 1").fill("swe");
  await leave(page);
  expect((await stored(page)).gismu.rows[0].language).toBe("swe");
  await openDraft(page, "/new/gismu", {
    gismu: generator(null, [source("a", "eng", "run")]),
  });
  await page.getByLabel("Weight numerator of row 1").fill("7");
  await leave(page);
  expect((await stored(page)).gismu.rows[0].weight.numerator).toBe("7");

  await openDraft(page, "/new/lujvo", {
    kind: "lujvo",
    lujvo: {
      profile: "cll",
      components: ["klama", "bajra"].map((spelling, id) => ({
        id: `part-${id}`,
        spelling,
        kind: "gismu",
        definition: null,
        gloss: "",
        claims: [],
        locked: null,
      })),
      selected: null,
      acknowledged: [],
    },
  });
  await page.getByLabel("Other rafsi you know").first().fill("kla");
  await leave(page);
  expect((await stored(page)).lujvo.components[0].claims[0].rafsi).toBe("kla");

  const places = [place, { ...place, index: 2, description: [["a track"]] }];
  await openDraft(page, "/new/places", { frameMode: "context", places });
  await page.getByLabel("Place number 1", { exact: true }).focus();
  // Half of the number does nothing while the author types.
  await page.keyboard.press("End");
  await page.keyboard.type("2");
  await page.waitForTimeout(500);
  expect((await stored(page)).places.map((p: any) => p.index)).toEqual([1, 2]);
  await expect(
    page.getByLabel("Place number 1", { exact: true }),
  ).toBeFocused();
  await leave(page);
  expect((await stored(page)).places.map((p: any) => p.index)).toEqual([2, 12]);
});

test("a hidden page saves such a field, and a reload asks first", async ({
  page,
}) => {
  await page.goto("/about");
  const code = page.getByLabel("Language tag of row 1");
  await openDraft(page, "/new/gismu", {
    gismu: generator(null, [source("a", "eng", "run")]),
  });
  await code.fill("swe");
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
  await expect
    .poll(async () => (await stored(page)).gismu.rows[0].language)
    .toBe("swe");
  await code.fill("fra");
  expect(
    await page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(true);
});

const hide = (page: Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
/** Asks whether to leave, as a reload does. The author stays. */
const askToLeave = (page: Page) =>
  page.evaluate(() =>
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  );
const parts = (...spellings: string[]) => ({
  profile: "cll",
  components: spellings.map((spelling, id) => ({
    id: `part-${id}`,
    spelling,
    kind: "gismu",
    definition: null,
    gloss: "",
    claims: [],
    locked: null,
  })),
  selected: null,
  acknowledged: [],
});

for (const [name, act] of [
  ["a hidden page", hide],
  ["a question whether to leave", askToLeave],
] as const)
  test(`${name} stores a half typed text and changes nothing on the page`, async ({
    page,
  }) => {
    await page.goto("/about");
    const second = { ...place, index: 2, description: [["a track"]] };
    await openDraft(page, "/new/places", {
      text: [[1, " runs on ", 2]],
      structured: true,
      frameMode: "context",
      places: [place, second],
    });
    const number = page.getByLabel("Place number 1", { exact: true });
    await number.focus();
    await page.keyboard.press("End");
    await page.keyboard.type("2");
    await act(page);
    await page.waitForTimeout(600);
    await expect(number).toBeFocused();
    await expect(number).toHaveValue("12");
    const draft = await stored(page);
    expect(draft.places.map((p: any) => p.index)).toEqual([1, 2]);
    expect(draft.text).toEqual([[1, " runs on ", 2]]);
    // The typed text is stored, so the next visit has the number.
    await page.goto("/new/places");
    await expect(page.getByLabel("Place number 12")).toBeVisible();

    await page.goto("/about");
    await openDraft(page, "/new/lujvo", {
      kind: "lujvo",
      lujvo: parts("klama", "bajra"),
    });
    const known = page.getByLabel("Other rafsi you know").first();
    await known.click();
    await page.keyboard.type("kla, ");
    await act(page);
    await page.waitForTimeout(600);
    await expect(known).toBeFocused();
    await expect(known).toHaveValue("kla, ");
    expect((await stored(page)).lujvo.components[0].claims).toEqual([]);
  });

/** Types a wrong text and expects it at the field, after a reload and in Review. */
async function refusesText(page: Page, field: Locator, wrong: string) {
  const path = new URL(page.url()).pathname;
  await field.fill(wrong);
  await field.press("Tab");
  await expect(field).toHaveValue(wrong);
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAccessibleDescription(
    /enter a whole number from \d/,
  );
  await expect(indicator(page)).toHaveText("Saved in this browser");
  await page.goto("/new/publish");
  await expect(
    page.locator("aside").getByRole("button", { name: "Publish", exact: true }),
  ).toBeDisabled();
  const way = page
    .getByRole("listitem")
    .filter({ hasText: "enter a whole number from" })
    .getByRole("link");
  await expect(way).toHaveCount(1);
  await way.click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue(wrong);
  await expect(page).toHaveURL(/\/new\/(editor|gismu)$/);
  await page.goto(path);
}
const hinted = {
  ...place,
  kind: "custom",
  hint: {
    alternatives: [
      {
        tags: ["relation"],
        abstractor: null,
        relation_arity: { mode: "fixed", count: 1 },
      },
    ],
    note: [],
  },
  derivations: [{ word: "bajra", definition: null, place: 1, explanation: [] }],
};
for (const [label, path, changes, wrong, right, value] of [
  [
    "Operand 1 minimum",
    "/new/editor",
    {
      operands: [
        { id: "a", category: "", description: [], minimum: 1, maximum: 1 },
      ],
    },
    ["", "-1", "1.5"],
    "0",
    (d: any) => d.operands[0].minimum,
  ],
  [
    "Operand 1 maximum",
    "/new/editor",
    {
      operands: [
        { id: "a", category: "", description: [], minimum: 1, maximum: 1 },
      ],
    },
    ["none", "70000"],
    "3",
    (d: any) => d.operands[0].maximum,
  ],
  [
    "Count for alternative 1 for place 1",
    "/new/editor",
    { frameMode: "fixed", places: [hinted] },
    ["", "2.9"],
    "2",
    (d: any) => d.places[0].hint.alternatives[0].relation_arity.count,
  ],
  [
    "Source place of derivation 1 for place 1",
    "/new/editor",
    { frameMode: "fixed", places: [hinted] },
    ["123456", "1.5"],
    "2",
    (d: any) => d.places[0].derivations[0].place,
  ],
  [
    "Place number 1",
    "/new/editor",
    { frameMode: "context", places: [place] },
    ["", "0", "1.5"],
    "3",
    (d: any) => d.places[0].index,
  ],
  [
    "Minimum number of places",
    "/new/editor",
    {
      frameMode: "variadic",
      variadicMinimum: 1,
      places: [place],
      tail: { description: [["more"]], kind: "unspecified", hint: null },
    },
    ["", "300"],
    "0",
    (d: any) => d.variadicMinimum,
  ],
  [
    "Weight numerator of row 1",
    "/new/gismu",
    () => ({ gismu: generator(null, [source("a", "eng", "run")]) }),
    ["0.5", "x"],
    "7",
    (d: any) => Number(d.gismu.rows[0].weight.numerator),
  ],
  [
    "Weight denominator of row 1",
    "/new/gismu",
    () => ({ gismu: generator(null, [source("a", "eng", "run")]) }),
    ["0"],
    "5",
    (d: any) => Number(d.gismu.rows[0].weight.denominator),
  ],
] as const)
  test(`“${label}” keeps a wrong text and blocks Publish until it is a number`, async ({
    page,
  }) => {
    await page.goto("/about");
    await openDraft(
      page,
      path,
      typeof changes === "function" ? changes() : changes,
    );
    // An open section shows its fields.
    const field = page.getByLabel(label, { exact: true });
    await page.evaluate(() => {
      for (const node of document.querySelectorAll("details")) node.open = true;
    });
    for (const text of wrong) {
      await refusesText(page, field, text);
      await page.evaluate(() => {
        for (const node of document.querySelectorAll("details"))
          node.open = true;
      });
    }
    await field.fill(right);
    await field.press("Tab");
    await expect(indicator(page)).toHaveText("Saved in this browser");
    await expect
      .poll(async () => value(await stored(page)))
      .toBe(Number(right));
    await expect(
      page.getByText("enter a whole number from").filter({ visible: true }),
    ).toHaveCount(0);
  });

for (const [name, changes, read] of [
  [
    "place 1",
    { frameMode: "fixed", places: [hinted] },
    (d: any) => d.places[0].hint,
  ],
  [
    "the repeated places",
    {
      frameMode: "variadic",
      variadicMinimum: 1,
      places: [place],
      tail: { description: [["more"]], kind: "custom", hint: hinted.hint },
    },
    (d: any) => d.tail.hint,
  ],
] as const)
  test(`the count of a type hint for ${name} is off where it has no effect`, async ({
    page,
  }) => {
    await page.goto("/about");
    await openDraft(page, "/new/places", changes);
    const mode = page.getByLabel("Relation arity for alternative 1");
    const count = page.getByLabel(/^Count for alternative 1/);
    for (const off of ["none", "context"]) {
      await count.fill("");
      await expect(count).toHaveAttribute("aria-invalid", "true");
      await mode.selectOption(off);
      await expect(count).toBeDisabled();
      await expect(count).toHaveAttribute("aria-invalid", "false");
      await expect(indicator(page)).toHaveText("Saved in this browser");
      await page.reload();
      await expect(count).toBeDisabled();
      for (const [on, key] of [
        ["fixed", "count"],
        ["variadic", "minimum"],
      ] as const) {
        await mode.selectOption(on);
        await expect(count).toBeEnabled();
        await count.fill("7");
        await expect
          .poll(
            async () => read(await stored(page)).alternatives[0].relation_arity,
          )
          .toEqual({ mode: on, [key]: 7 });
      }
    }
  });

test("a waiting place number is applied when the other place is removed", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/about");
  await openDraft(page, "/new/places", {
    text: [[1, " runs."]],
    structured: true,
    frameMode: "context",
    places: [place, { ...place, index: 2, description: [["a track"]] }],
  });
  const first = page.getByLabel("Place number 1", { exact: true });
  await first.fill("2");
  await first.press("Tab");
  await page.getByRole("button", { name: "Remove place 2" }).click();
  await expect
    .poll(async () => {
      const { places, text } = await stored(page);
      return [places.map((p: any) => p.index), text];
    })
    .toEqual([[2], [[2, " runs."]]]);
});

test("a taken place number stays typed until that number is free", async ({
  page,
}) => {
  await page.goto("/about");
  await openDraft(page, "/new/places", {
    text: [[1, " runs on ", 2]],
    structured: true,
    frameMode: "context",
    places: [place, { ...place, index: 2, description: [["a track"]] }],
  });
  const first = page.getByLabel("Place number 1", { exact: true });
  await first.fill("2");
  await first.press("Tab");
  const message =
    "Place 2 is already declared (a track). Give that place another number first.";
  await expect(first).toHaveValue("2");
  await expect(first).toHaveAccessibleDescription(message);
  await expect(
    page.getByRole("button", { name: "Go to Place number 1" }),
  ).toBeVisible();
  const other = page.getByLabel("Place number 2", { exact: true });
  await other.fill("3");
  await other.press("Tab");
  await expect
    .poll(async () => {
      const { places, text } = await stored(page);
      return [places.map((p: any) => p.index), text];
    })
    .toEqual([[2, 3], [[2, " runs on ", 3]]]);
  await expect(
    page.getByRole("button", { name: /^Go to Place number/ }),
  ).toHaveCount(0);
});

test("the way to “Add a part” lands on it, also when the parts are fixed", async ({
  page,
}) => {
  await page.goto("/about");
  const part = page.getByLabel("Add a part", { exact: true });
  const way = page.getByRole("link", { name: "Go to Add a part" });
  for (const spelling of ["", "bajykla"]) {
    await openDraft(page, "/new/publish", {
      kind: "lujvo",
      spelling,
      typedSpelling: spelling || null,
      lujvo: { ...parts(), unaddedPart: "klama" },
    });
    await way.click();
    await expect(part).toBeFocused();
    await expect(part).toHaveValue("klama");
    await part.fill("");
    await expect(indicator(page)).toHaveText("Saved in this browser");
    await page.getByRole("link", { name: "Publish" }).click();
    await expect(page).toHaveURL(/\/new\/publish$/);
    await expect(way).toHaveCount(0);
  }
});

test("a source word counts on the way to Review, and Review names one that waits", async ({
  page,
}) => {
  await page.goto("/about");
  await openDraft(page, "/new/lujvo", {
    kind: "lujvo",
    spelling: "ckusna",
    typedSpelling: "ckusna",
  });
  const field = page.getByLabel("Other source word for part 2");
  await field.fill("sance");
  await page.evaluate(() => {
    // A script takes no focus from the field.
    document
      .querySelector<HTMLAnchorElement>('a[href="/new/publish"]')!
      .click();
  });
  await expect(page).toHaveURL(/\/new\/publish$/);
  const { components } = (await stored(page)).lujvo;
  expect([components[1].spelling, components[1].typed]).toEqual([
    "sance",
    undefined,
  ]);
  await expect(page.locator("main")).not.toContainText("is not in use yet");
  // The page went away while the author typed.
  await page.goto("/new/lujvo");
  await field.fill("snanu");
  await askToLeave(page);
  await expect(indicator(page)).toHaveText("Saved in this browser");
  await page.goto("/new/publish");
  await expect(page.locator("main")).toContainText(
    "Warning: “snanu” in “Other source word for part 2” is not in use yet.",
  );
  await page
    .getByRole("link", { name: "Go to Other source word for part 2" })
    .click();
  await expect(field).toBeFocused();
  await expect
    .poll(async () => (await stored(page)).lujvo.components[1].spelling)
    .toBe("snanu");
});

test("the open problems follow each edit and each Remove", async ({ page }) => {
  await page.goto("/about");
  await openDraft(page, "/new/editor", {
    examples: [
      { ...example, language: "en" },
      { ...example, language: "en" },
    ],
    operands: [
      { id: "", category: "x", description: [], minimum: 1, maximum: 1 },
    ],
  });
  const go = (row: string) =>
    page.getByRole("button", { name: `Go to ${row}`, exact: true });
  await go("Example 1").click();
  await page.getByLabel("Example 1", { exact: true }).fill("mi bajra");
  await expect(go("Example 1")).toHaveCount(0);
  await go("Example 2").click();
  await page.getByRole("button", { name: "Remove example 2" }).click();
  await expect(go("Example 2")).toHaveCount(0);
  await go("Operand 1 ID").click();
  await page.getByLabel("Operand 1 ID", { exact: true }).fill("a");
  await expect(go("Operand 1 ID")).toHaveCount(0);
});

test("a calculation takes no focus from a source row", async ({ page }) => {
  await page.goto("/about");
  await openDraft(page, "/new/gismu", {
    gismu: generator(null, [{ ...source("a", "eng", "run"), input: "ran" }]),
  });
  const candidates = page.getByRole("region", { name: "Candidates" });
  await expect(candidates.getByRole("row").nth(1)).toBeVisible();
  for (const label of [
    "Language tag of row 1",
    "Weight numerator of row 1",
    /^Scoring letters for/,
  ]) {
    const field = page.getByLabel(label);
    await field.focus();
    await page.keyboard.press("End");
    await page.keyboard.type(label === "Weight numerator of row 1" ? "2" : "a");
    await page.waitForTimeout(500);
    await expect(field).toBeFocused();
  }
});

test("a line break in a source word of the original stays", async ({
  page,
}) => {
  await page.goto("/about");
  await openDraft(page, "/new/gismu", {
    gismu: generator(null, [source("a", "eng", "run\nfast")]),
  });
  const word = page.getByLabel(/^Native word for/);
  await expect(word).toHaveValue("run\nfast");
  await word.press("Control+End");
  await page.keyboard.type("er");
  await expect.poll(async () => (await rows(page))[0].word).toBe("run\nfaster");
});

const weights = (page: Page) => page.getByLabel("Weights", { exact: true });
const rows = async (page: Page) => (await stored(page)).gismu.rows;

test("a change of the weights keeps every word", async ({ page }) => {
  await page.goto("/about");
  await openDraft(page, "/new/gismu");
  await page
    .getByRole("button", { name: /^Add an alternative word for/ })
    .first()
    .click();
  const words = page.getByLabel(/^Native word for/);
  await words.nth(0).fill("My first source");
  await words.nth(1).fill("My second source");
  await page
    .getByLabel(/^Scoring letters for/)
    .nth(1)
    .fill("bajra");
  await expect(indicator(page)).toHaveText("Saved in this browser");
  const before = await rows(page);
  const preset = await weights(page).inputValue();
  await weights(page).selectOption("custom");
  await weights(page).selectOption(preset);
  await expect(indicator(page)).toHaveText("Saved in this browser");
  await page.reload();
  await expect(words.nth(1)).toHaveValue("My second source");
  expect(await rows(page)).toEqual(before);
  expect(before[1].weight).toEqual(before[0].weight);
});

test("weights that leave out a language with work are refused", async ({
  page,
}) => {
  await page.goto("/about");
  await openDraft(page, "/new/gismu", {
    gismu: generator(null, [
      source("a", "eng", "run"),
      source("b", "swe", "springa"),
      { ...source("c", "", ""), weight: { numerator: "1", denominator: "1" } },
    ]),
  });
  await expect(weights(page)).toHaveValue("custom");
  const before = await rows(page);
  await weights(page).selectOption("cll-1987");
  const refusal = page.locator("main .notice", {
    hasText:
      "These weights leave out swe. Keep your weights or remove those rows first.",
  });
  await expect(refusal).toBeVisible();
  await expect(weights(page)).toHaveValue("custom");
  expect(await rows(page)).toEqual(before);
  await page
    .getByRole("button", { name: "Remove the swe source row 2" })
    .click();
  await weights(page).selectOption("cll-1987");
  await expect(refusal).toBeHidden();
  await expect(indicator(page)).toHaveText("Saved in this browser");
  const after = await rows(page);
  expect(after.find((row: any) => row.id === "a").word).toBe("run");
  expect(after.some((row: any) => row.id === "c")).toBe(false);
});

test("a row with only a denominator counts as started", async ({ page }) => {
  await page.goto("/about");
  await openDraft(page, "/new/gismu", {
    gismu: generator(null, [
      source("a", "eng", "run"),
      { ...source("b", "", ""), weight: null },
    ]),
  });
  await page.getByLabel("Weight denominator of row 2").fill("5");
  await weights(page).selectOption("cll-1987");
  await expect(
    page.getByText("These weights leave out row 2.").first(),
  ).toBeVisible();
  await expect(page.getByLabel("Weight denominator of row 2")).toHaveValue("5");
});

test("text that the page still takes after “Full editor” is in the editor", async ({
  page,
}) => {
  await page.goto("/about");
  await openDraft(page, "/new/places");
  const text = page.getByRole("textbox", { name: "Definition text" });
  await text.click();
  await page.keyboard.press("Control+End");
  // A slow save leaves time to type after the press.
  await holdStore(page, "saveDraft");
  await page.keyboard.type(" One");
  await held(page);
  await page.evaluate(() => {
    [...document.querySelectorAll("a")]
      .find((link) => link.textContent === "Full editor")!
      .click();
  });
  await page.keyboard.type(" two");
  await expect(text).toHaveText(/One two$/);
  await expect(page).toHaveURL(/\/new\/places$/);
  await allow(page);
  await expect(page).toHaveURL(/\/new\/editor$/);
  await expect(text).toHaveText("First meaning. One two");
});
