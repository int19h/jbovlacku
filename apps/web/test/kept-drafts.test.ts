import { test, expect, type Page } from "@playwright/test";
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
