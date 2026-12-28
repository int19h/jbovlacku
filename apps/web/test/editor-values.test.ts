import { expect, test } from "@playwright/test";
import { typeRichText } from "./rich-helpers.ts";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  PASSPHRASE,
} from "./helpers.ts";


/** The parent of issue 243: every ambiguous row the editor used to drop. */
const ISSUE_243_BODY = {
  word: { language: "jbo", spelling: "broda" },
  language: "en",
  text: [["language"]],
  frame: {
    role: "predicate",
    arity: { mode: "fixed", count: 1 },
    places: [
      {
        index: 1,
        glosses: [{ language: "en", text: "", sense: "empty gloss" }],
        description: [["a place"]],
        type_hints: [],
        defaults: [],
        constraints: [],
        derivation: [],
      },
    ],
    tail: null,
    constraints: [],
  },
  operands: [
    {
      id: "a",
      category: "",
      description: [["an operand"]],
      cardinality: { minimum: 1, maximum: 1 },
    },
  ],
  glosses: [{ language: "en", text: "", sense: "empty definition gloss" }],
  notes: [],
  etymology: { text: [], formation: null, compound: null },
  examples: [
    {
      language: "jbo",
      text: "",
      translation: [],
      notes: [["a note without an example"]],
    },
  ],
  classification: { kind: "gismu", selmaho: ["  X ", ""] },
  labels: [" "],
  sources: [
    {
      label: "",
      url: "https://example.org/book",
      event: null,
      locator: "p. 2",
    },
  ],
  license: {
    expression: "CC0-1.0",
    url: "https://creativecommons.org/publicdomain/zero/1.0/",
    attribution: "",
  },
  legacy: null,
};

async function seedParent(page: import("@playwright/test").Page, body: unknown) {
  return page.evaluate(
    async ({ corePath, body }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { postEvent } = await import(String("/src/data/api.ts"));
      const event = core.createEvent(
        crypto.getRandomValues(new Uint8Array(32)),
        [],
        "9".repeat(32),
        {
          kind: "definition.publish",
          word: core.wordId((body as any).word),
          language: (body as any).language,
          parents: [],
          origin: "native",
        },
        body,
      );
      const receipt = await postEvent(
        JSON.stringify({ envelope: event.envelope, body: event.body }),
      );
      return {
        id: event.envelope.id as string,
        body: event.body,
        admission: receipt.admission as string,
      };
    },
    { corePath, body },
  );
}

async function signedDefinition(page: import("@playwright/test").Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    const item = items.find(
      (row: any) =>
        JSON.parse(row.transport).envelope.header.action.kind ===
        "definition.publish",
    );
    return JSON.parse(item.transport);
  });
}

test("a revision of the issue 243 parent keeps every field through reload and signing", async ({
  page,
}) => {
  await createIdentity(page);
  const parent = await seedParent(page, ISSUE_243_BODY);
  expect(parent.admission).toBe("accepted");
  await page.goto(`/new/editor?revise=${encodeURIComponent(parent.id)}`);
  await expect(page.locator("main")).toContainText(
    "This draft copies every field of the parent definition.",
  );
  // The ambiguous inherited rows are marked, not dropped.
  await expect(page.locator("main")).toContainText("From the original");
  // Change only the definition text.
  await typeRichText(
    page.getByRole("textbox", { name: "Definition text", exact: true }),
    "a language",
  );
  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  // Reload locks the key and reopens the saved draft with its private flags.
  await page.reload();
  await expect(page.getByLabel("Headword")).toHaveValue("broda");
  await expect(page.locator("main")).toContainText("From the original");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.locator("aside")).toContainText("Publish as");
  await expect(page.getByText(/problems? block signing/)).toHaveCount(0);
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  const unlock = page.getByRole("dialog", { name: "Unlock your key" });
  await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await acceptFirstSignature(page);
  await expect(page.locator("#app > [role=status]")).toContainText(/Published/);
  const published = await signedDefinition(page);
  expect(published.envelope.header.action.parents).toEqual([parent.id]);
  // Every interpreted field stays exactly the parent's, except the edited text.
  expect(published.body).toEqual({
    ...(parent.body as object),
    text: [["a language"]],
  });
});
