import { secondClick } from "./second-click.ts";
import { randomUUID } from "node:crypto";
import { LENSISKU_NOTICE } from "../../../packages/core/src/lensisku-rights.ts";
import { setRichNodes, typeRichText, expectRichText } from "./rich-helpers.ts";
import { test, expect, type Page, type Route } from "@playwright/test";
import {
  acceptFirstSignature,
  establishOwnHistory,
  corePath,
  createIdentity,
  fixture,
  PASSPHRASE,
} from "./helpers.ts";

async function outboxActions(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    return items
      .sort((a: any, b: any) => a.signedAt - b.signedAt || a.order - b.order)
      .map((item: any) => ({
        group: item.group,
        order: item.order,
        state: item.peers.self.state,
        label: item.label,
        transport: JSON.parse(item.transport),
      }));
  });
}
const meaningBox = (page: Page) =>
  page.getByRole("textbox", { name: "Meaning" });

for (const opening of [
  "reopen",
  "reopen with a blank language",
  "resume",
] as const)
  test(`both gloss lists bind their languages on ${opening}`, async ({ page }) => {
    await page.goto("/new/editor");
    await page.getByLabel("Headword").fill("brogu");
    await page.getByLabel("Type", { exact: true }).selectOption("gismu");
    await page.getByRole("button", { name: "+ Add a place" }).click();
    await typeRichText(
      page.getByLabel("Description for place 1", { exact: true }),
      "a reader",
    );
    await typeRichText(
      page.getByRole("textbox", { name: "Definition text" }),
      "① reads.",
    );
    const definitionLanguage = page.getByLabel("Definition language");
    await definitionLanguage.fill("");
    for (const [label, implicit, explicit] of [
      ["Add a gloss", "read", "leer"],
      ["Add a gloss for place 1", "reader", "lector"],
    ]) {
      const input = page.getByLabel(label, { exact: true });
      for (const text of [implicit, `es: ${explicit} (literary)`]) {
        await input.fill(text);
        await input.press("Enter");
      }
    }
    const languageAtOpen =
      opening === "reopen with a blank language" ? "" : "en";
    await definitionLanguage.fill(languageAtOpen);
    await page.getByRole("button", { name: "Approve the numbering" }).click();
    const stored = () =>
      page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return new LocalStore().get("drafts", "current");
      });
    await expect
      .poll(async () => {
        const row = await stored();
        return [
          row.language,
          row.glosses[0]?.language,
          row.places[0]?.glosses[0]?.language,
          row.numberingApproved,
        ];
      })
      .toEqual([languageAtOpen, "", "", true]);
    const chips = page.locator(".gloss-chip bdi");
    const languages = ["en", "es", "en", "es"];
    if (opening === "resume") {
      await page.goto("/new/meaning?word=broda");
      await page
        .getByRole("button", { name: /^Keep my draft and start/ })
        .click();
      await page.getByRole("link", { name: "Return to the saved draft" }).click();
      await expect(page.getByLabel("Lojban word")).toHaveValue("brogu");
      const language = page.getByLabel("Language", { exact: true });
      await language.selectOption("other");
      await page.getByLabel("Other language tag").fill("fr");
      await expect.poll(async () => (await stored()).language).toBe("fr");
      await page.goto("/new/editor");
    } else {
      await page.reload();
      await expect(definitionLanguage).toHaveValue(languageAtOpen);
      for (const [index, tag] of languages.entries())
        await expect.soft(chips.nth(index)).toHaveAttribute("lang", tag);
      await definitionLanguage.fill("fr");
      await expect.poll(async () => (await stored()).language).toBe("fr");
    }
    await expect(definitionLanguage).toHaveValue("fr");
    const projections = await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { draftToBody } = await import(String("/src/model/draft.ts"));
      const { currentDraft } = await import(String("/src/model/assistance.ts"));
      const row = await new LocalStore().get("drafts", "current");
      const { body, problems } = draftToBody(row);
      return { body, problems, current: currentDraft(row) };
    });
    const wordGlosses = [
      { language: "en", text: "read", sense: null },
      { language: "es", text: "leer", sense: "literary" },
    ];
    const placeGlosses = [
      { language: "en", text: "reader", sense: null },
      { language: "es", text: "lector", sense: "literary" },
    ];
    expect(projections.problems).toEqual([]);
    for (const value of [projections.body, projections.current]) {
      expect.soft(value.glosses).toEqual(wordGlosses);
      expect.soft(value.frame.places[0].glosses).toEqual(placeGlosses);
    }
    await page.goto("/new/publish");
    const preview = page.getByRole("region", { name: "Preview" });
    await preview.getByText("Places in detail", { exact: true }).click();
    for (const { language, text } of [...wordGlosses, ...placeGlosses]) {
      const gloss = preview.locator("bdi")
        .filter({ hasText: new RegExp(`^${text}\\b`) })
        .first();
      await expect.soft(gloss).toHaveAttribute("lang", language);
    }
  });

test("a first-time contributor writes a short literal definition and publishes it with an endorsement", async ({
  page,
}) => {
  const meaning = `A disposable test meaning without places. ${randomUUID()}`;
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await expect(page).toHaveTitle("Add a word: Meaning · jbovlacku");
  await meaningBox(page).fill(meaning);
  await expect(page.getByText("Saved in this browser")).toBeVisible();
  await page.getByRole("button", { name: "New word" }).click();
  await page.getByRole("radio", { name: /^gismu/ }).check();
  await page.getByRole("button", { name: "Make a gismu" }).click();
  await expect(
    page.getByRole("heading", { name: "Make a gismu" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Enter without generation" }).click();
  await page.getByLabel("Spelling").fill("brodu");
  await page.getByRole("button", { name: "Use brodu" }).click();
  await expect(page.getByRole("heading", { name: "brodu" })).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "Definition text", exact: true }),
  ).not.toBeEmpty();
  await page.getByLabel("Read circled numbers as place references").uncheck();
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByRole("heading", { name: "Publish as" })).toBeVisible();
  await expect(
    page.getByText("By publishing, you release your own text under CC0 1.0."),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "CC0 1.0" })).toHaveAttribute(
    "href",
    "https://creativecommons.org/publicdomain/zero/1.0/",
  );
  await expect(
    page.getByText("Test your key backup. It is untested."),
  ).toBeVisible();
  await expect(
    page.getByText("Signed with your key, with your endorsement."),
  ).toBeVisible();
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  // Acceptance can precede the evaluated word view. Hold receipt refreshes
  // so the pending screen is observable even on a fast local service.
  let releaseReceipts!: () => void;
  const receiptsReady = new Promise<void>((resolve) => {
    releaseReceipts = resolve;
  });
  await page.route("**/api/v1/events", async (route) => {
    const response = await route.fetch();
    const receipt = await response.json();
    await route.fulfill({
      response,
      json: {
        ...receipt,
        snapshot: null,
        interpretation: "unavailable",
        reasons: ["index_lag", "evaluation_pending"],
      },
    });
  });
  await page.route("**/api/v1/receipts/*", async (route) => {
    await receiptsReady;
    await route.continue();
  });
  expect(await secondClick(page.locator("aside").getByRole("button", { name: "Publish" }))).toEqual([]);
  await page.locator("aside").getByRole("button", { name: "Publish" }).click();
  await acceptFirstSignature(page);
  try {
    await expect(
      page.getByText(
        "This server stored your records. Its word view is updating.",
      ),
    ).toBeVisible();
    await expect(
      page.getByText(
        "The server lists no definition written for this word in this view.",
      ),
    ).toHaveCount(0);
  } finally {
    releaseReceipts();
  }
  await expect(page).toHaveTitle("brodu · jbovlacku");
  await expect(page.locator("#app > [role=status]")).toContainText(
    "Published brodu with your endorsement.",
  );
  // Each execution publishes unique text, including across projects and repeats.
  const first = page.locator("article.definition", {
    hasText: meaning,
  });
  await expect(first).toHaveCount(1);
  await expect(first.getByRole("button", { name: "Endorse" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  const actions = await outboxActions(page);
  expect(
    actions.map((a: any) => [a.transport.envelope.header.action.kind, a.state]),
  ).toEqual([
    ["definition.publish", "accepted"],
    ["judgment.set", "accepted"],
  ]);
  expect(actions[0].group).toBe(actions[1].group);
  expect(actions[1].transport.envelope.header.action.target).toBe(
    actions[0].transport.envelope.id,
  );
  expect(actions[0].transport.body.license).toEqual({
    expression: "CC0-1.0",
    url: "https://creativecommons.org/publicdomain/zero/1.0/",
  });
  expect(actions[0].transport.body).not.toHaveProperty("legacy");
  expect(actions[0].transport.body).not.toHaveProperty("frame");
  expect(actions[0].transport.body).not.toHaveProperty("notes");
  expect(actions[0].transport.body.classification).toEqual({ kind: "gismu" });
  expect(actions[0].transport.envelope.header.action.origin).toBe("native");
  // The draft is gone after publication.
  await page.getByRole("link", { name: "Add a word" }).click();
  await expect(meaningBox(page)).toHaveValue("");
});

test("structured places keep declared order when prose mentions place 3 first, and a bad reference offers a literal escape", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await meaningBox(page).fill("___ is read by ___ in ___.");
  await expect(page.getByText("3 placeholders found.")).toBeVisible();
  await page.getByRole("button", { name: "New word" }).click();
  await page.getByRole("radio", { name: /^lujvo/ }).check();
  await page.getByRole("button", { name: "Build the lujvo" }).click();
  await expect(
    page.getByRole("heading", { name: "Build the lujvo" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Type the spelling yourself" }).click();
  await page.getByLabel("Spelling").fill("brodyckusni");
  await page.getByRole("button", { name: "Use brodyckusni" }).click();
  await expect(
    page.getByRole("textbox", { name: "Definition text", exact: true }),
  ).not.toBeEmpty();
  await expect(page.getByLabel("Number of places")).toHaveValue("fixed");
  // Reorder the prose so place 3 appears first. The declared order stays 1, 2, 3.
  const editor = page.getByRole("textbox", { name: "Definition text" });
  await typeRichText(editor, "③ holds ① read by ②.");
  await typeRichText(
    page.getByLabel("Description for place 1", { exact: true }),
    "the text",
  );
  await typeRichText(
    page.getByLabel("Description for place 2", { exact: true }),
    "the reader",
  );
  await typeRichText(
    page.getByLabel("Description for place 3", { exact: true }),
    "the medium",
  );
  await page.getByLabel("Kind of thing for place 2").selectOption("object");
  await page
    .getByRole("button", { name: "Add a derivation for place 3" })
    .click();
  await page
    .getByLabel("Source word of derivation 1 for place 3")
    .fill("cukta");
  await page.getByLabel("Source place of derivation 1 for place 3").fill("5");
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  await expect(page.getByText("Place numbering approved.")).toBeVisible();
  // A reference to an undeclared place blocks signing.
  await typeRichText(editor, "③ holds ① read by ② at ④.");
  await expect(
    page.getByRole("region", { name: "Rendered definition" }),
  ).toContainText("Place 4 is referenced in the definition but not declared.");
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.getByText(/\d+ problems? block signing\./)).toBeVisible();
  await expect(
    page.locator("aside").getByRole("button", { name: "Publish" }),
  ).toBeDisabled();
  await page.getByRole("link", { name: "Edit" }).first().click();
  await page
    .getByRole("button", { name: "Convert references to literal text" })
    .click();
  // Each reference becomes an escaped literal circled character. The visible text stays.
  await expectRichText(editor, "③ holds ① read by ② at ④.");
  await expect(
    page.getByRole("region", { name: "Rendered definition" }),
  ).not.toContainText("referenced but not declared");
  // Restore the structured text and publish.
  await typeRichText(editor, "③ holds ① read by ②.");
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  await page.getByRole("button", { name: "Review" }).click();
  const previewPlaces = page.locator(".preview-card .place-strip > span");
  await expect(previewPlaces).toHaveText([
    "1place 1: the text",
    "2place 2: the reader",
    "3place 3: the medium",
  ]);
  await expect(previewPlaces.first()).toMatchAriaSnapshot(
    '- text: "place 1: the text"',
  );
  await page.locator("aside").getByRole("button", { name: "Publish" }).click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("brodyckusni · jbovlacku");
  const actions = await outboxActions(page);
  const body = actions[0].transport.body;
  expect(body.text).toEqual([[3, " holds ", 1, " read by ", 2, "."]]);
  expect(body.frame.arity).toEqual({ mode: "fixed", count: 3 });
  expect(body.frame.places.map((p: any) => p.index)).toEqual([1, 2, 3]);
  expect(body.frame.places[1].type_hints).toEqual([
    {
      alternatives: [{ tags: ["referent"] }],
    },
  ]);
  expect(body.frame.places[2].derivation).toEqual([
    {
      word: { language: "jbo", spelling: "cukta" },
      place: 5,
    },
  ]);
  await expect(
    page
      .locator("article.definition")
      .first()
      .getByRole("link", { name: "place 3", exact: true }),
  ).toBeVisible();
});

test("the draft survives reload and browser back at every step and exports as a file", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await meaningBox(page).fill("A draft that must survive.");
  await page.getByLabel("Lojban word").fill("brodo");
  await expect(page.getByText("Saved in this browser")).toBeVisible();
  await page.reload();
  await expect(meaningBox(page)).toHaveValue("A draft that must survive.");
  await expect(page.getByLabel("Lojban word")).toHaveValue("brodo");
  await page.getByRole("button", { name: "New word" }).click();
  await page.getByRole("radio", { name: /^cmavo/ }).check();
  await page.getByRole("button", { name: "Enter the cmavo" }).click();
  await page.getByLabel("selma'o 1", { exact: true }).fill("UI");
  await typeRichText(
    page.getByLabel("Morphology notes", { exact: true }),
    "Attributed note.",
  );
  await page.goBack();
  await expect(page.getByRole("radio", { name: /^cmavo/ })).toBeChecked();
  await page.goForward();
  await expect(page.getByLabel("selma'o 1", { exact: true })).toHaveValue("UI");
  await page.reload();
  await expectRichText(
    page.getByLabel("Morphology notes", { exact: true }),
    "Attributed note.",
  );
  await expect(page.getByLabel("Spelling")).toHaveValue("brodo");
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export draft" }).click();
  const download = await downloadPromise;
  const text = await (await download.createReadStream())
    .toArray()
    .then((chunks) => Buffer.concat(chunks as Buffer[]).toString());
  const exported = JSON.parse(text);
  expect(exported.spelling).toBe("brodo");
  expect(exported.selmaho).toEqual(["UI"]);
  expect(exported.meaning).toBe("A draft that must survive.");
  // Selma'o is a classification claim and remains valid for another type.
  await page.goto("/new/type");
  await page.getByRole("radio", { name: /^gismu/ }).check();
  await expect(page.getByRole("radio", { name: /^gismu/ })).toBeChecked();
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().get("drafts", "current")).kind;
      }),
    )
    .toBe("gismu");
  await page.goto("/new/form");
  await expect(page.getByLabel("selma'o 1", { exact: true })).toHaveCount(0);
  await expectRichText(
    page.getByLabel("Morphology notes", { exact: true }),
    "Attributed note.",
  );
});

test("the full editor preserves every structured field and supports manual headword and type entry", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await expect(page).toHaveTitle("Full editor · jbovlacku");
  await page.getByLabel("Headword").fill("brodi");
  await page.getByLabel("Type", { exact: true }).selectOption("cmavo");
  await page.getByLabel("selma'o 1", { exact: true }).fill("BAI");
  await setRichNodes(page.getByRole("textbox", { name: "Definition text" }), [
    [
      1,
      " is the operand ",
      2,
      " of ",
      { word: { language: "jbo", spelling: "brodi" }, label: "brodi" },
      ".",
    ],
  ]);
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await page.getByLabel("Number of places").selectOption("context");
  await typeRichText(
    page.getByLabel("Description for place 1", { exact: true }),
    "the agent",
  );
  await page.getByLabel("Kind of thing for place 1").selectOption("custom");
  await page
    .getByLabel("Tags for alternative 1")
    .fill("agent\nhttps://example.invalid/tags/custom");
  await page.getByLabel("Abstractor for alternative 1").fill("ka");
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  await page.getByLabel("Add a gloss", { exact: true }).fill("gloss (sense)");
  await page.getByLabel("Add a gloss", { exact: true }).press("Enter");
  await page.getByRole("button", { name: "Add a default for place 1" }).click();
  await page.getByLabel("Default value 1 for place 1").fill("li pa");
  await typeRichText(
    page.getByLabel("Condition 1 for place 1", { exact: true }),
    "when unspecified",
  );
  await page
    .getByRole("button", { name: "Add a constraint between places" })
    .click();
  await typeRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "① differs from ②",
  );
  await typeRichText(
    page.getByRole("textbox", { name: "Notes" }),
    "A note mentioning ①.",
  );
  await page.getByRole("button", { name: "Add an example" }).click();
  await page.getByLabel("Example 1", { exact: true }).fill("mi brodi do");
  await typeRichText(
    page.getByLabel("Translation of example 1", { exact: true }),
    "I brodi you",
  );
  await typeRichText(
    page.getByRole("textbox", { name: "Etymology" }),
    "Made up for a test.",
  );
  await page.getByRole("button", { name: "Add a source" }).click();
  await page.getByLabel("Source 1 label").fill("Test source");
  await page.getByLabel("Source 1 link").fill("https://example.invalid/source");
  await page.getByRole("button", { name: "Add an operand" }).click();
  await page.getByLabel("Operand 1 ID").fill("bridi");
  await page.getByLabel("Operand 1 category").fill("bridi");
  await page.getByLabel("Operand 1 maximum").fill("");
  await page.getByLabel("Label 1", { exact: true }).fill("experimental");
  await page.getByRole("button", { name: "Add a label" }).click();
  await page.getByLabel("Label 2", { exact: true }).fill("test");
  await page.getByRole("button", { name: "Add a rafsi claim" }).click();
  await page.getByLabel("Rafsi 1", { exact: true }).fill("bod");
  await typeRichText(
    page.getByLabel("Rationale for rafsi 1", { exact: true }),
    "Test claim.",
  );
  await page.getByRole("button", { name: "Review" }).click();
  await expect(
    page.getByText(
      "4 signed records: the definition, your endorsement, 1 rafsi claim, and their pair endorsements.",
    ),
  ).toBeVisible();
  await page.locator("aside").getByRole("button", { name: "Publish" }).click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("brodi · jbovlacku");
  const actions = await outboxActions(page);
  expect(
    actions.map((a: any) => a.transport.envelope.header.action.kind),
  ).toEqual([
    "definition.publish",
    "judgment.set",
    "rafsi.publish",
    "judgment.set",
  ]);
  expect(actions[3].label.subject).toBe("bod for brodi");
  expect(new Set(actions.map((a: any) => a.group)).size).toBe(1);
  expect(actions.every((a: any) => a.state === "accepted")).toBe(true);
  const body = actions[0].transport.body;
  expect(body.classification).toEqual({ kind: "cmavo", selmaho: ["BAI"] });
  expect(body.frame.arity).toEqual({ mode: "context" });
  expect(body.frame.places[0].type_hints[0].alternatives[0]).toEqual({
    tags: ["agent", "https://example.invalid/tags/custom"],
    abstractor: "ka",
  });
  expect(body.frame.places[0].defaults[0]).toEqual({
    kind: "conventional",
    value: { format: "lojban", text: "li pa" },
    condition: [["when unspecified"]],
  });
  expect(body.frame.constraints).toEqual([[[1, " differs from ", 2]]]);
  expect(body.text[0]).toEqual([
    1,
    " is the operand ",
    2,
    " of ",
    { word: { language: "jbo", spelling: "brodi" }, label: "brodi" },
    ".",
  ]);
  expect(body.glosses).toEqual([
    { language: "en", text: "gloss", sense: "sense" },
  ]);
  expect(body.notes).toEqual([["A note mentioning ", 1, "."]]);
  expect(body.examples).toEqual([
    {
      language: "jbo",
      text: "mi brodi do",
      translation: [["I brodi you"]],
    },
  ]);
  expect(body.etymology.text).toEqual([["Made up for a test."]]);
  expect(body.sources).toEqual([
    {
      label: "Test source",
      url: "https://example.invalid/source",
    },
  ]);
  expect(body.operands).toEqual([
    {
      id: "bridi",
      category: "bridi",
      cardinality: { minimum: 1 },
    },
  ]);
  expect(body.labels).toEqual(["experimental", "test"]);
  const claim = actions[2].transport;
  expect(claim.body.rafsi).toBe("bod");
  expect(claim.body.rationale).toEqual([["Test claim."]]);
  expect(actions[3].transport.envelope.header.action.target).toBe(
    claim.envelope.header.action.assignment,
  );
  // The word page shows the claim and the pair judgment.
  await expect(
    page.getByRole("heading", { name: "Rafsi claims" }),
  ).toBeVisible();
  await expect(page.getByText("bod", { exact: true }).first()).toBeVisible();
  // Revise round-trips every field back into the editor.
  await page
    .locator("article.definition", { hasText: "is the operand" })
    .first()
    .getByRole("link", { name: "Revise" })
    .click();
  await expect(page).toHaveTitle("Full editor · jbovlacku");
  await expect(page.getByLabel("Headword")).toHaveValue("brodi");
  await expect(page.getByLabel("Type", { exact: true })).toHaveValue("cmavo");
  await expectRichText(
    page.getByRole("textbox", { name: "Definition text" }),
    "① is the operand ② of brodi.",
  );
  await expect(page.getByLabel("Default value 1 for place 1")).toHaveValue(
    "li pa",
  );
  await expect(page.getByLabel("Operand 1 ID")).toHaveValue("bridi");
  await expect(page.getByLabel("Source 1 label")).toHaveValue("Test source");
  await expect(page.getByText(/Revision of jve1:/)).toBeVisible();
});

test("revising an import with unknown rights cites its parent and inherits no judgments", async ({
  page,
}) => {
  const f = fixture();
  await createIdentity(page);
  await page.getByLabel("Search words and meanings").fill("library");
  await page.getByLabel("Search words and meanings").press("Enter");
  await page
    .getByRole("region", { name: "Search results" })
    .getByRole("link", { name: "ckusro", exact: true })
    .click();
  await page
    .locator("article.definition")
    .first()
    .getByRole("link", { name: "Revise" })
    .click();
  await expect(
    page.getByText(
      "The imported attribution stays with the parent. Your contribution is released under CC0 1.0.",
    ),
  ).toBeVisible();
  await page
    .getByText("Sources", { exact: true })
    .first()
    .scrollIntoViewIfNeeded();
  await expect(page.getByLabel("Source 1 record")).toHaveValue(
    f.definitions.imported,
  );
  await expect(page.getByLabel("Source 2 position")).toHaveCount(0);
  await expect(
    page.getByText("Required for a revision of imported text"),
  ).toHaveCount(1);
  await typeRichText(
    page.getByRole("textbox", { name: "Definition text" }),
    "① is a library of books ②, revised.",
  );
  await page.getByLabel("Number of places").selectOption("fixed");
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  await page.getByRole("button", { name: "Review" }).click();
  await expect(
    page.getByText(
      "The rights to the imported text are unknown. Your CC0 release covers only your own text.",
    ),
  ).toBeVisible();
  await page.locator("aside").getByRole("button", { name: "Publish" }).click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("ckusro · jbovlacku");
  const actions = await outboxActions(page);
  const publish = actions[0].transport;
  expect(publish.envelope.header.action.parents).toEqual([
    f.definitions.imported,
  ]);
  expect(publish.envelope.header.action.origin).toBe("native");
  expect(publish.body).not.toHaveProperty("legacy");
  expect(publish.body.license.expression).toBe("CC0-1.0");
  expect(publish.body.sources[0].event).toBe(f.definitions.imported);
  expect(publish.body.sources.some((source: { locator: string }) => source.locator === "footer.publicDomainNotice")).toBe(false);
  // The revision shows beside the import with its own endorsement only.
  const articles = page.locator("article.definition");
  await expect(articles).toHaveCount(2);
  const revised = articles.filter({ hasText: "revised." });
  await expect(
    revised.getByRole("button", { name: "Endorse" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    revised.getByRole("img", {
      name: /^Score 0: 0 for, 0 against, 1 reviewer/,
    }),
  ).toBeVisible();
  const original = articles.filter({ hasText: "x1 is a library" });
  await expect(original.getByText(/Revision proposed by/)).toBeVisible();
  await expect(original.getByText("arj", { exact: true })).toBeVisible();
});

function overlappingCitations() {
  const { cukta1, cukta2 } = fixture().definitions;
  return [
    { label: "Translation notes", url: "https://example.org/translations", event: cukta1, locator: LENSISKU_NOTICE.locator },
    { label: LENSISKU_NOTICE.label, url: "https://example.org/another-source", event: cukta2, locator: "section 8" },
  ];
}
const { event: _defaultEvent, ...signedNotice } = LENSISKU_NOTICE;
const verifiedRights = "The importer cites Lensisku’s public-domain notice. Your CC0 release covers only your own text.";

async function publishRightsFixture(page: Page, origin: "import" | "native", parents: string[] = [], spelling?: string) {
  return page.evaluate(async ({ original, corePath, origin, parents, spelling, overlappingCitations, signedNotice }) => {
    const { loadDefinition } = await import(String("/src/data/api.ts"));
    const { createEvent, initializeCore, wordId } = await import(corePath);
    await initializeCore();
    const { envelope, body } = await loadDefinition(original);
    const { legacy, ...text } = body!;
    const imported = origin === "import";
    const word = spelling ? { ...text.word, spelling } : text.word;
    const seedByte = (imported ? 137 : 139) + (spelling ? 10 : 0);
    const carrier = createEvent(new Uint8Array(32).fill(seedByte), [], "a".repeat(31) + "b",
      { ...envelope.header.action, word: wordId(word), origin, parents }, {
        ...text,
        word,
        license: imported
          ? { expression: "LicenseRef-Lensisku-Public-Domain", url: signedNotice.url }
          : { expression: "CC0-1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/" },
        ...(imported ? {
          legacy: { ...legacy, source: "https://lensisku.lojban.org", extraction: "lensisku-detail-fidelity-v1" },
        } : {}),
        sources: [
          ...overlappingCitations,
          ...(imported ? [signedNotice] : []),
          ...parents.map((event) => ({ label: "Original definition", event })),
        ],
      });
    const response = await fetch("/api/v1/events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(carrier),
    });
    if (!response.ok) throw new Error(await response.text());
    return { id: carrier.envelope.id, hash: carrier.envelope.header.content.hash };
  }, { original: fixture().definitions.imported, corePath, origin, parents, spelling, overlappingCitations: overlappingCitations(), signedNotice });
}

for (const origin of ["native", "import"] as const) {
  test(`a restored ${origin} revision preserves citations that overlap the Lensisku notice`, async ({ page }) => {
    await createIdentity(page);
    const parent = await publishRightsFixture(page, origin);
    const citations = overlappingCitations();
    await page.goto(`/new/editor?revise=${encodeURIComponent(parent.id)}`);
    const imported = origin === "import";
    const first = imported ? 2 : 1;
    await expect(page.getByLabel(`Source ${first} position`)).toHaveValue(citations[0].locator);
    await page.reload();
    await expect(page.getByLabel(`Source ${first + 1} label`)).toHaveValue(citations[1].label);
    if (imported) {
      // The preview supplies the authenticated notice even when the draft omits it.
      await page.getByRole("button", { name: "Remove source 4" }).click();
    }
    await page.getByRole("button", { name: "Review" }).click();
    await page.locator(".preview-card").getByText("Sources", { exact: true }).click();
    for (const citation of citations)
      await expect(page.locator(".preview-card").getByRole("link", { name: citation.url })).toBeVisible();
    if (imported) {
      await expect(page.getByText(verifiedRights, { exact: true })).toBeVisible();
      const bodyRoute = `**/api/v1/bodies/${encodeURIComponent(parent.hash)}*`;
      for (const result of [{ status: 404 }, { json: { text: [["A different body."]] } }]) {
        await page.route(bodyRoute, (route) => route.fulfill(result));
        await page.reload();
        await expect(page.getByText(/The signed parent could not be read/)).toBeVisible();
        await expect(page.getByRole("button", { name: "Publish", exact: true })).toHaveCount(0);
        await page.unroute(bodyRoute);
      }
      await page.reload();
      await expect(page.getByText(verifiedRights, { exact: true })).toBeVisible();
    }
    await page.locator("aside").getByRole("button", { name: "Publish" }).click();
    const unlock = page.getByRole("dialog", { name: "Unlock your key" });
    await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
    await unlock.getByRole("button", { name: "Unlock" }).click();
    await acceptFirstSignature(page);
    await expect(page).toHaveTitle("ckusro · jbovlacku");
    const [{ transport }] = await outboxActions(page);
    expect(transport.body.license.expression).toBe("CC0-1.0");
    expect(transport.body.sources).toEqual(imported ? [
      { label: "Imported publication revised by this definition", event: parent.id },
      ...citations,
      signedNotice,
    ] : citations);
    if (imported) {
      await page.goto(`/definition/${encodeURIComponent(transport.envelope.id)}`);
      await expect(page.getByText(verifiedRights, { exact: true })).toBeVisible();
      await expect(page.getByText("Imported publication signed by")).toBeVisible();
    }
  });
}

test("revision details show comparison and receipt while the imported parent waits", async ({ page }) => {
  await page.goto("/");
  const parent = (await publishRightsFixture(page, "import", [], "zirdu")).id;
  const child = await publishRightsFixture(page, "native", [parent], "zirdu");
  let missingParent: Route | undefined;
  await page.route(`**/api/v1/events/${encodeURIComponent(parent)}*`, (route) => {
    missingParent = route;
  });
  await page.goto(`/definition/${encodeURIComponent(child.id)}?compare=${encodeURIComponent(fixture().definitions.cukta1)}`);
  await expect.poll(() => Boolean(missingParent)).toBe(true);
  await expect(page.getByRole("heading", { name: "Compare with another revision" })).toBeVisible({ timeout: 4000 });
  await expect(page.getByText(/This server: admission accepted/)).toBeVisible({ timeout: 4000 });
  await expect(page.getByRole("status").filter({ hasText: "Checking the parent’s source rights." })).toBeVisible();
  await missingParent!.fulfill({ status: 404 });
  await expect(page.getByText("The signed parent could not be read. Its source rights are unavailable.")).toBeVisible();
});

test("incomplete sources after the Lensisku notice keep their editor row numbers on Publish", async ({ page }) => {
  await createIdentity(page);
  const parent = await publishRightsFixture(page, "import", [], "bavdu");
  await page.goto(`/new/editor?revise=${encodeURIComponent(parent.id)}`);
  await expect(page.getByLabel("Source 4 label", { exact: true })).toHaveValue(LENSISKU_NOTICE.label);
  await page.getByRole("button", { name: "Add a source", exact: true }).click();
  await page.getByLabel("Source 5 link", { exact: true }).fill("https://example.org/incomplete");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page).toHaveURL(/\/new\/publish$/);
  await expect(page.getByText("Complete source 5 or remove it.")).toBeVisible();
  await page.getByRole("link", { name: "Go to Source 5 label", exact: true }).click();
  await expect(page).toHaveURL(/\/new\/editor$/);
  await expect(page.getByLabel("Source 5 label", { exact: true })).toBeFocused();
  // Also when the parent citation row is edited so Publish prepends a fresh citation.
  await page.getByLabel("Source 1 record", { exact: true }).fill("");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page).toHaveURL(/\/new\/publish$/);
  await expect(page.getByText("Complete source 5 or remove it.")).toBeVisible();
  await page.getByRole("link", { name: "Go to Source 5 label", exact: true }).click();
  await expect(page).toHaveURL(/\/new\/editor$/);
  await expect(page.getByLabel("Source 5 label", { exact: true })).toBeFocused();
});

test("a standalone rafsi claim shows competing words, signs the claim with its pair blessing, and the rafsi page lists both", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByLabel("Search words and meanings").fill("dictionary");
  await page.getByLabel("Search words and meanings").press("Enter");
  await page
    .getByRole("region", { name: "Search results" })
    .getByRole("link", { name: "vlacku", exact: true })
    .click();
  await page.getByRole("link", { name: "claim one" }).click();
  await expect(page).toHaveTitle("Claim a rafsi for vlacku · jbovlacku");
  await page.getByLabel("Rafsi spelling").fill("cku");
  await typeRichText(
    page.getByLabel("Rationale", { exact: true }),
    "A deliberate conflict for the test.",
  );
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  await expect(
    page.getByText(/Conflict: cku is already claimed for/),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Sign and publish the claim" })
    .click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("vlacku · jbovlacku");
  await expect(page.locator("#app > [role=status]")).toContainText(
    "Published the claim cku for vlacku with your endorsement.",
  );
  const actions = await outboxActions(page);
  expect(
    actions.map((a: any) => a.transport.envelope.header.action.kind),
  ).toEqual(["rafsi.publish", "judgment.set"]);
  expect(actions[1].transport.envelope.header.action.target).toBe(
    actions[0].transport.envelope.header.action.assignment,
  );
  expect(actions[1].label.subject).toBe("cku for vlacku");
  await expect(
    page.getByRole("link", { name: "cku", exact: true }).first(),
  ).toBeVisible();
  await page.getByRole("link", { name: "cku", exact: true }).first().click();
  await expect(page).toHaveTitle("Rafsi cku · jbovlacku");
  await expect(page.getByText("2 words claim cku.")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "cku for cukta" }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "cku for vlacku" }),
  ).toBeVisible();
  await page.goto("/outbox");
  await page.getByText(/^Retained records \(/).click();
  await expect(page.locator("[data-outbox-record]").filter({ hasText: "cku for vlacku endorsement" })).toBeVisible();
});

test("the wizard fits a 360 pixel screen and keeps every control reachable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto("/new/meaning");
  await meaningBox(page).fill("___ is narrow.");
  await expect(page.getByText("Saved in this browser")).toBeVisible();
  await page.getByRole("button", { name: "New word" }).click();
  await expect(
    page.getByRole("heading", { name: "What kind of word?" }),
  ).toBeVisible();
  for (const path of [
    "/new/type",
    "/new/form",
    "/new/places",
    "/new/editor",
    "/new/publish",
  ]) {
    await page.goto(path);
    await expect(page.locator("main h1").first()).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      path,
    ).toBe(true);
  }
  await page.goto("/new/places");
  await expect(
    page.getByRole("textbox", { name: "Definition text", exact: true }),
  ).not.toBeEmpty();
  await typeRichText(
    page.getByLabel("Description for place 1", { exact: true }),
    "narrow",
  );
  await page.getByRole("button", { name: "Review" }).focus();
  expect(
    await page.evaluate(() => {
      const active = document.activeElement!;
      const rect = active.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= innerHeight;
    }),
  ).toBe(true);
  void PASSPHRASE;
});

/** Saves a reviewed draft with one rafsi claim and opens the publish step through the app router. */
async function openPublishWithClaim(
  page: Page,
  spelling: string,
  rafsi: string,
) {
  await page.evaluate(
    async ({ spelling, rafsi }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { newDraft } = await import(String("/src/model/draft.ts"));
      await new LocalStore().put(
        "drafts",
        "current",
        newDraft({
          spelling,
          kind: "gismu",
          meaning: "A disposable test meaning.",
          text: "A disposable test meaning with <script>window.bad=true</script>.",
          structured: false,
          frameMode: "none",
          step: 5,
          rafsiClaims: [{ rafsi, rationale: [["Disposable claim."]] }],
        }),
      );
    },
    { spelling, rafsi },
  );
  // A full page load locks the key. Signing then opens the unlock dialog.
  await page.goto("/new/publish");
}
/** Navigates inside the app, keeping the in-memory key and session choices. */
async function spaGoto(page: Page, path: string) {
  await page.evaluate((target) => {
    const anchor = document.createElement("a");
    anchor.href = target;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  }, path);
}
async function outboxRecords(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().list("outbox")).map((item: any) => ({
      id: item.id,
      group: item.group,
      kind: JSON.parse(item.transport).envelope.header.action.kind,
      transport: item.transport,
      state: item.peers.self.state,
    }));
  });
}

test("a requested rafsi claim is signed even when every lookup fails, and a known collision needs acknowledgment", async ({
  page,
}) => {
  await createIdentity(page);
  // Signing from the history saved in this browser needs an own event there.
  await establishOwnHistory(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  // Every API request fails. The reviewed draft still decides the group.
  await page.route("**/api/v1/**", (route) => route.abort("connectionreset"));
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "brodu",
        kind: "gismu",
        meaning: "A disposable test meaning.",
        text: "A disposable test meaning with <script>window.bad=true</script>.",
        structured: false,
        frameMode: "none",
        step: 5,
        rafsiClaims: [{ rafsi: "rod", rationale: [["Disposable claim."]] }],
      }),
    );
  });
  await spaGoto(page, "/new/publish");
  const conflicts = page.getByRole("region", { name: "Known conflicts" });
  await expect(conflicts).toContainText("Rafsi claims: rod.");
  await expect(conflicts).toContainText("conflict coverage is unknown");
  await expect(conflicts).toContainText(
    "Existing-definition coverage is unknown",
  );
  await expect(page.locator("aside")).toContainText("4 signed records");
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  const saved = page.getByRole("region", { name: "Saved publication" });
  await expect(saved).toContainText("Saved. Outcome unconfirmed.");
  const records = await outboxRecords(page);
  expect(records.map((r: any) => r.kind).sort()).toEqual(
    [
      "definition.publish",
      "judgment.set",
      "judgment.set",
      "rafsi.publish",
    ].sort(),
  );
  expect(new Set(records.map((r: any) => r.group)).size).toBe(1);
  const claim = records.find((r: any) => r.kind === "rafsi.publish");
  expect(JSON.parse(claim.transport).body.rafsi).toBe("rod");
  await page.unroute("**/api/v1/**");
  // A claim that the local package already lists for another word: the full editor's claim collides with cukta's cku.
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The English search package is saved in this browser.",
  );
  await openPublishWithClaim(page, "brodi", "cku");
  await expect(conflicts).toContainText("cku is also claimed by");
  await expect(
    conflicts.getByRole("link", { name: "cukta", exact: true }),
  ).toBeVisible();
  await expect(conflicts).toContainText(
    /Competing claims come from the local package of snapshot/,
  );
  const publish = page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toBeDisabled();
  await page.getByRole("checkbox", { name: /I keep the claim cku/ }).check();
  // Earlier tests can add a root that now conflicts with this manual spelling.
  for (const root of await page
    .getByRole("checkbox", {
      name: /I publish brodi although the local package shows/,
    })
    .all())
    await root.check();
  await expect(publish).toBeEnabled();
});

test("after the group is saved, a lost delivery response offers delivery of the same records and never a second publication", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublishWithClaim(page, "brode", "rod");
  // The listener counts every POST, including after the route handler is removed.
  let posts = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname.endsWith("/api/v1/events")
    )
      posts++;
  });
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    // The server stores the record, but the browser gets a receipt it cannot match.
    const response = await route.fetch();
    const receipt = await response.json();
    try {
      await route.fulfill({
        status: 200,
        json: { ...receipt, envelope_hash: "sha256:" + "0".repeat(64) },
      });
    } catch {
      // A request that the page no longer awaits cannot be answered. It stays unknown either way.
    }
  });
  const aside = page.locator("aside");
  await aside.getByRole("button", { name: "Publish", exact: true }).click();
  const unlock = page.getByRole("dialog", { name: "Unlock your key" });
  await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await acceptFirstSignature(page);
  const saved = page.getByRole("region", { name: "Saved publication" });
  await expect(saved).toContainText("Saved. Outcome unconfirmed.");
  await expect(saved).toContainText(
    "Publishing again would create a second definition",
  );
  // The page is bound to the saved group. No Publish control remains.
  await expect(
    aside.getByRole("button", { name: "Publish", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Publish", exact: true }),
  ).toHaveCount(0);
  // Every record was uploaded exactly once. A receipt lookup for a dependency
  // can already have confirmed some records; the last one stays unknown.
  await expect
    .poll(async () =>
      (await outboxRecords(page)).every((r: any) => r.state !== "queued"),
    )
    .toBe(true);
  const first = await outboxRecords(page);
  expect(first).toHaveLength(4);
  expect(first.some((r: any) => r.state === "unknown")).toBe(true);
  expect(posts).toBe(4);
  const postsBefore = posts;
  // A second action on the page delivers the saved bytes. The receipt lookup finds the stored record without a new POST.
  await page.unroute("**/api/v1/events");
  await saved.getByRole("button", { name: "Try now" }).click();
  await expect(saved).toContainText("Published.");
  expect(posts).toBe(postsBefore);
  const after = await outboxRecords(page);
  expect(after.map((r: any) => [r.id, r.group, r.transport])).toEqual(
    first.map((r: any) => [r.id, r.group, r.transport]),
  );
  expect(after.every((r: any) => r.state === "accepted")).toBe(true);
  // Reload and browser back show the saved group, never the draft as a new publication.
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Saved publication" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Publish", exact: true }),
  ).toHaveCount(0);
  await page.goto("/word/brode");
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Saved publication" }),
  ).toBeVisible();
  expect((await outboxRecords(page)).length).toBe(4);
  // A new draft starts from Add a word with nothing of the old one.
  await page.getByRole("link", { name: "Add a word" }).click();
  await expect(page.getByRole("textbox", { name: "Meaning" })).toHaveValue("");
  // The published text with hostile markup renders literally after recovery.
  await page.goto(
    `/definition/${encodeURIComponent(first.find((r: any) => r.kind === "definition.publish").id)}`,
  );
  await expect(
    page.getByText(
      "A disposable test meaning with <script>window.bad=true</script>.",
      { exact: true },
    ),
  ).toBeVisible();
  expect(await page.evaluate(() => Boolean((window as any).bad))).toBe(false);
});

test("a failed local group write keeps the real draft, reports the failure, and sends nothing", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublishWithClaim(page, "brodo", "rod");
  let posts = 0;
  await page.route("**/api/v1/events", (route) => {
    if (route.request().method() === "POST") posts++;
    return route.continue();
  });
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    LocalStore.prototype.queueGroup = async () => {
      throw new Error("Storage failed");
    };
  });
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  const unlock = page.getByRole("dialog", { name: "Unlock your key" });
  await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await acceptFirstSignature(page);
  await expect(page.locator("#app > [role=status]")).toContainText(
    "Storage failed",
  );
  await expect(
    page.getByRole("region", { name: "Saved publication" }),
  ).toHaveCount(0);
  await expect(
    page.locator("aside").getByRole("button", { name: "Publish", exact: true }),
  ).toBeEnabled();
  expect(posts).toBe(0);
  expect(await outboxRecords(page)).toHaveLength(0);
  const draft = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return new LocalStore().get("drafts", "current");
  });
  expect(draft.spelling).toBe("brodo");
  expect(draft.rafsiClaims).toEqual([
    { rafsi: "rod", rationale: [["Disposable claim."]] },
  ]);
});

test("a fully disconnected author signs a complete definition into storage and later delivers the exact saved records", async ({
  page,
}) => {
  await createIdentity(page);
  // Signing from the history saved in this browser needs an own event there.
  await establishOwnHistory(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  await page.evaluate(
    async ({ spelling, rafsi }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { newDraft } = await import(String("/src/model/draft.ts"));
      await new LocalStore().put(
        "drafts",
        "current",
        newDraft({
          spelling,
          kind: "gismu",
          meaning: "A disposable test meaning.",
          text: "A disposable test meaning with <script>window.bad=true</script>.",
          structured: false,
          frameMode: "none",
          step: 5,
          rafsiClaims: [{ rafsi, rationale: [["Disposable claim."]] }],
        }),
      );
    },
    { spelling: "brovi", rafsi: "rod" },
  );
  const previousSnapshot = await page.evaluate(
    async () => (await (await fetch("/api/v1/manifest")).json()).snapshot,
  );
  await page.route("**/api/v1/**", (route) => route.abort("connectionreset"));
  await spaGoto(page, "/new/publish");
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  const saved = page.getByRole("region", { name: "Saved publication" });
  await expect(saved).toContainText("Saved. Outcome unconfirmed.");
  // Keep the whole first attempt disconnected before restoring manual delivery.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const items = await new LocalStore().list("outbox");
        return (
          items.length === 4 &&
          items.every((item: any) =>
            Object.values(item.peers).every(
              (peer: any) => peer.attempts > 0 && peer.state === "unknown",
            ),
          )
        );
      }),
    )
    .toBe(true);
  const before = await outboxRecords(page);
  expect(before).toHaveLength(4);
  expect(before.map((r: any) => r.state)).not.toContain("accepted");
  await page.unroute("**/api/v1/**");
  // Model durable acceptance before the word view catches up.
  let materialized = false;
  for (const path of ["**/api/v1/events", "**/api/v1/receipts/*"])
    await page.route(path, async (route) => {
      const response = await route.fetch();
      if (!response.ok || materialized) {
        await route.fulfill({ response });
        return;
      }
      const receipt = await response.json();
      await route.fulfill({
        response,
        json: {
          ...receipt,
          snapshot: null,
          interpretation: "unavailable",
          reasons: ["index_lag", "evaluation_pending"],
        },
      });
    });
  await page.route("**/api/v1/words/**", async (route) => {
    if (materialized) {
      await route.continue();
      return;
    }
    const url = new URL(route.request().url());
    url.searchParams.set("snapshot", previousSnapshot);
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  // The saved panel delivers every unfinished record with its exact bytes.
  await saved.getByRole("button", { name: "Try now" }).click();
  await expect(saved).toContainText("Published.");
  await expect
    .poll(async () =>
      (await outboxRecords(page)).every((r: any) => r.state === "accepted"),
    )
    .toBe(true);
  const after = await outboxRecords(page);
  expect(after.map((r: any) => [r.id, r.transport])).toEqual(
    before.map((r: any) => [r.id, r.transport]),
  );
  // Keep the accepted receipts in this app session and request a fresh view.
  await spaGoto(page, "/word/brovi?fresh=1");
  await expect(
    page.getByText(
      "This server stored your records. Its word view is updating.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText(
      "The server lists no definition written for this word in this view.",
    ),
  ).toHaveCount(0);
  materialized = true;
  await expect(
    page
      .getByText(
        "A disposable test meaning with <script>window.bad=true</script>.",
        { exact: true },
      )
      .first(),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "rod", exact: true }),
  ).toBeVisible();
});

/** Writes a reviewed draft with one claim and returns its revision. */
async function writeReviewedDraft(page: Page, spelling: string) {
  return page.evaluate(async (spelling) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const draft = newDraft({
      spelling,
      kind: "gismu",
      meaning: "A disposable test meaning.",
      text: "A disposable test meaning.",
      structured: false,
      frameMode: "none",
      step: 5,
      rafsiClaims: [{ rafsi: "rod", rationale: [["Disposable claim."]] }],
    });
    await new LocalStore().put("drafts", "current", draft);
    return draft.revision as string;
  }, spelling);
}
async function draftState(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const draft = await store.get("drafts", "current");
    const last = await store.get("drafts", "published:last");
    return {
      revision: draft?.revision ?? null,
      spelling: draft?.spelling ?? null,
      last: last
        ? { revision: last.revision, group: last.group, ids: last.ids }
        : null,
    };
  });
}

test("a failure right after the group commits still recovers the same group after reload, and a failure before it keeps the draft", async ({
  page,
}) => {
  await createIdentity(page);
  // Signing from the history saved in this browser needs an own event there.
  await establishOwnHistory(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  await page.route("**/api/v1/**", (route) => route.abort("connectionreset"));
  // Before the commit: a failing group transaction keeps the draft and writes nothing.
  const revision = await writeReviewedDraft(page, "broza");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.queueGroup;
    (window as any).__restoreQueue = () => {
      LocalStore.prototype.queueGroup = original;
    };
    LocalStore.prototype.queueGroup = async () => {
      throw new Error("Injected commit failure");
    };
  });
  await spaGoto(page, "/new/publish");
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await expect(page.locator("#app > [role=status]")).toContainText(
    "Injected commit failure",
  );
  expect(await outboxRecords(page)).toHaveLength(0);
  expect((await draftState(page)).revision).toBe(revision);
  await expect(
    page.getByRole("region", { name: "Saved publication" }),
  ).toHaveCount(0);
  await expect(
    page.locator("aside").getByRole("button", { name: "Publish", exact: true }),
  ).toBeEnabled();
  // After the commit: a failing delivery refresh and a failing draft cleanup cannot undo the commit.
  await page.evaluate(async () => {
    (window as any).__restoreQueue();
    const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
    DeliveryEngine.prototype.invalidate = async () => {
      throw new Error("Injected refresh failure");
    };
    const originalDeliverGroup = DeliveryEngine.prototype.deliverGroup;
    DeliveryEngine.prototype.deliverGroup = async function (
      ...args: unknown[]
    ) {
      DeliveryEngine.prototype.deliverGroup = originalDeliverGroup;
      await originalDeliverGroup.apply(this, args);
      throw new Error("Injected later step failure");
    };
    const originalDelete = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (
      ...args: [IDBValidKey | IDBKeyRange]
    ) {
      if (
        this.name === "drafts" &&
        this.transaction.objectStoreNames.length === 1
      )
        throw new Error("Injected draft cleanup failure");
      return originalDelete.apply(this, args);
    };
  });
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  const saved = page.getByRole("region", { name: "Saved publication" });
  await expect(saved).toContainText("Saved. Outcome unconfirmed.");
  await expect(
    saved.getByRole("button", { name: "Try now", exact: true }),
  ).toBeVisible();
  const laterFailure = page.getByText(
    "A step after saving failed: Injected later step failure. The saved records keep their delivery path above.",
    { exact: true },
  );
  await expect(laterFailure).toBeVisible();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const items = await store.list("outbox");
    await store.mergeOutbox(items[0].id, (item: any) => ({
      ...item,
      peers: {
        ...item.peers,
        self: {
          ...item.peers.self,
          state: "unknown",
          failure: "server",
          error: "A later delivery update.",
        },
      },
    }));
    window.dispatchEvent(new Event("offline"));
  });
  await expect(saved).toContainText("A later delivery update.");
  await expect(laterFailure).toBeVisible();
  const first = await outboxRecords(page);
  expect(first).toHaveLength(4);
  const state = await draftState(page);
  expect(state.revision).toBeNull();
  expect(state.last?.revision).toBe(revision);
  expect(new Set(first.map((r: any) => r.group)).size).toBe(1);
  expect(state.last?.group).toBe(first[0].group);
  // Reload lands on the saved group. No Publish control exists for that revision.
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Saved publication" }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Saved publication" }),
  ).toContainText("Saved. Outcome unconfirmed.");
  await expect(
    page.getByRole("button", { name: "Publish", exact: true }),
  ).toHaveCount(0);
  const after = await outboxRecords(page);
  expect(after.map((r: any) => [r.id, r.group, r.transport])).toEqual(
    first.map((r: any) => [r.id, r.group, r.transport]),
  );
  // A new draft is a separate publication.
  await page.getByRole("link", { name: "Add a word" }).click();
  await expect(page.getByRole("textbox", { name: "Meaning" })).toHaveValue("");
});

test("two tabs that publish the same reviewed revision keep one group, and a newer draft from another tab survives signing", async ({
  page,
  context,
}) => {
  await createIdentity(page);
  // Signing from the history saved in this browser needs an own event there.
  await establishOwnHistory(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  const revision = await writeReviewedDraft(page, "brode");
  await page.route("**/api/v1/**", (route) => route.abort("connectionreset"));
  await spaGoto(page, "/new/publish");
  // The second tab opens the same reviewed revision.
  const other = await context.newPage();
  await other.goto("/identity");
  await other.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await other.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(other.getByText("Unlocked", { exact: true })).toBeVisible();
  await other.getByText("Offline signing", { exact: true }).click();
  await other
    .getByLabel("Sign from history saved in this browser only")
    .check();
  await other.route("**/api/v1/**", (route) => route.abort("connectionreset"));
  await spaGoto(other, "/new/publish");
  await expect(other.locator("aside")).toContainText("Publish as");
  // The first tab commits.
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Saved publication" }),
  ).toContainText("Saved. Outcome unconfirmed.");
  // Let the first tab finish its sends, so that no record holds only its
  // send mark when the second tab reads the outbox.
  await expect
    .poll(async () =>
      (await outboxRecords(page)).map((record: any) => record.state),
    )
    .toEqual(["unknown", "unknown", "unknown", "unknown"]);
  const first = await outboxRecords(page);
  expect(first).toHaveLength(4);
  // The second tab's commit finds the revision already published and shows that group.
  await other
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  // Preference changes reach open tabs. A pending tab can also finish its own dialog.
  const consent = other.getByRole("dialog", {
    name: "Before your first public signature",
  });
  const savedGroup = other.getByRole("region", { name: "Saved publication" });
  await expect(consent.or(savedGroup)).toBeVisible();
  if (await consent.isVisible()) await acceptFirstSignature(other);
  await expect(other.locator("#app > [role=status]")).toContainText(
    "already published",
  );
  await expect(
    other.getByRole("region", { name: "Saved publication" }),
  ).toContainText("Saved. Outcome unconfirmed.");
  await expect(
    other
      .locator("aside")
      .getByRole("button", { name: "Publish", exact: true }),
  ).toHaveCount(0);
  const after = await outboxRecords(other);
  expect(after.map((r: any) => [r.id, r.group]).sort()).toEqual(
    first.map((r: any) => [r.id, r.group]).sort(),
  );
  expect((await draftState(other)).last?.revision).toBe(revision);
  await other.close();
  // A newer draft saved by another tab during signing survives, and nothing is committed for the old revision.
  const second = await writeReviewedDraft(page, "brodi");
  await spaGoto(page, "/new/publish");
  await expect(page.locator("aside")).toContainText("Publish as");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.queueGroup;
    LocalStore.prototype.queueGroup = async function (...args: unknown[]) {
      // Another tab saves a newer revision while this tab is still signing.
      const { newDraft } = await import(String("/src/model/draft.ts"));
      const newer = newDraft({
        spelling: "brodo",
        kind: "gismu",
        meaning: "Newer.",
        text: "Newer text.",
        structured: false,
        frameMode: "none",
        step: 5,
      });
      await new LocalStore().put("drafts", "current", newer);
      (window as any).__newerRevision = newer.revision;
      return (original as any).apply(this, args);
    };
  });
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await expect(page.locator("#app > [role=status]")).toContainText(
    "The draft changed in another tab while signing",
  );
  await expect(
    page.getByRole("link", { name: "Review the newer draft" }),
  ).toBeVisible();
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    const link = page.getByRole("link", {
      name: "Review the newer draft",
      exact: true,
    });
    const bounds = (await link.boundingBox())!;
    const evidence = process.env.JVC_LAYOUT_EVIDENCE_DIR;
    if (evidence)
      await page.screenshot({
        path: `${evidence}/${process.env.JVC_LAYOUT_PHASE ?? "layout"}-publish-newer-draft-${width}.png`,
        fullPage: true,
      });
    expect
      .soft(bounds.width, `Newer draft action width at ${width}`)
      .toBeGreaterThanOrEqual(44);
    expect
      .soft(bounds.height, `Newer draft action height at ${width}`)
      .toBeGreaterThanOrEqual(44);
  }
  const records = await outboxRecords(page);
  expect(records).toHaveLength(4);
  const state = await draftState(page);
  expect(state.spelling).toBe("brodo");
  const newerRevision = await page.evaluate(
    () => (window as any).__newerRevision,
  );
  expect(state.revision).toBe(newerRevision);
  expect(state.revision).not.toBe(second);
  expect(state.last?.revision).toBe(revision);
  // The link's navigation flushes nothing from the stale page. The newer draft loads intact.
  await page.getByRole("link", { name: "Review the newer draft" }).click();
  await expect(page.locator("aside")).toContainText("Publish as");
  await expect(page.locator("main")).toContainText("brodo");
  await expect(page.locator("main")).not.toContainText("brodi");
  const reviewed = await draftState(page);
  expect(reviewed.spelling).toBe("brodo");
  expect(reviewed.revision).toBe(newerRevision);
});

test("a second tab that navigates after the first tab publishes does not bring the published draft back", async ({
  page,
  context,
}) => {
  await createIdentity(page);
  // Signing from the history saved in this browser needs an own event there.
  await establishOwnHistory(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  const revision = await writeReviewedDraft(page, "brode");
  await page.route("**/api/v1/**", (route) => route.abort("connectionreset"));
  await spaGoto(page, "/new/publish");
  await expect(page.locator("aside")).toContainText("Publish as");
  // The second tab shows the same reviewed draft and then goes stale.
  const other = await context.newPage();
  await other.route("**/api/v1/**", (route) => route.abort("connectionreset"));
  await other.goto("/new/publish");
  await expect(other.locator("aside")).toContainText("Publish as");
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "Saved publication" }),
  ).toContainText("Saved. Outcome unconfirmed.");
  const committed = await draftState(page);
  expect(committed.revision).toBeNull();
  expect(committed.last?.revision).toBe(revision);
  const records = await outboxRecords(page);
  expect(records).toHaveLength(4);
  // Navigation in the stale tab saves nothing. Add a word starts an empty draft.
  await other.getByRole("link", { name: "Add a word", exact: true }).click();
  await expect(
    other.getByRole("textbox", { name: "Meaning", exact: true }),
  ).toHaveValue("");
  const after = await draftState(other);
  expect(after.spelling).toBe("");
  expect(after.revision).not.toBe(revision);
  expect(after.last?.revision).toBe(revision);
  expect(await outboxRecords(other)).toHaveLength(4);
  // Browser back to the stale publish page saves nothing either.
  await other.goBack();
  await expect(other.locator("aside")).toContainText("Publish as");
  await expect(
    other
      .locator("aside")
      .getByRole("button", { name: "Publish", exact: true }),
  ).toBeDisabled();
  expect((await draftState(other)).spelling).toBe("");
  expect(await outboxRecords(other)).toHaveLength(4);
  await other.close();
});

test("a delayed automatic save never replaces newer content from another tab, and a failed save keeps the unsaved edits and the saved revision", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  const box = page.getByRole("textbox", { name: "Meaning", exact: true });
  await box.fill("First text.");
  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  const storedMeaning = () =>
    page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const draft = await new LocalStore().get("drafts", "current");
      return { meaning: draft?.meaning ?? null, revision: draft?.revision };
    });
  const first = await storedMeaning();
  expect(first.meaning).toBe("First text.");
  // Another tab saves newer content.
  const newer = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const draft = await store.get("drafts", "current");
    draft.meaning = "Text from another tab.";
    draft.revision = crypto.randomUUID();
    await store.put("drafts", "current", draft);
    return draft.revision as string;
  });
  // The delayed save from this page conflicts and writes nothing.
  await box.fill("First text, edited here.");
  const status = page.locator("main").getByRole("status").last();
  await expect(status).toContainText(
    "Not saved: The draft changed in another tab.",
  );
  expect(await storedMeaning()).toEqual({
    meaning: "Text from another tab.",
    revision: newer,
  });
  // The unsaved edits stay available for export.
  const exported = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export draft" }).click();
  const file = await (await exported).path();
  const content = JSON.parse(
    await (await import("node:fs/promises")).readFile(file!, "utf8"),
  );
  expect(content.meaning).toBe("First text, edited here.");
  // An explicit choice makes this copy current and keeps the other version.
  await page.getByRole("button", { name: "Keep both copies" }).click();
  await expect(status).toHaveText("Saved in this browser");
  expect(
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      const [entry, ...others] = await store.savedDrafts();
      return [(await store.get("drafts", entry.key)).meaning, others.length];
    }),
  ).toEqual(["Text from another tab.", 0]);
  const kept = await storedMeaning();
  expect(kept.meaning).toBe("First text, edited here.");
  expect(kept.revision).not.toBe(newer);
  // A storage failure leaves the saved revision and the stored content unchanged.
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.saveDraft;
    (window as any).__restorePut = () => {
      LocalStore.prototype.saveDraft = original;
    };
    LocalStore.prototype.saveDraft = async () => {
      throw new Error("Injected save failure");
    };
  });
  await box.fill("First text, edited here, and again.");
  await expect(status).toContainText(
    "Not saved: Injected save failure. Export the draft.",
  );
  expect(await storedMeaning()).toEqual(kept);
  const exportedAgain = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export draft" }).click();
  const again = JSON.parse(
    await (
      await import("node:fs/promises")
    ).readFile((await (await exportedAgain).path())!, "utf8"),
  );
  expect(again.meaning).toBe("First text, edited here, and again.");
  expect(again.revision).toBe(kept.revision);
  // The next save after the failure uses the last saved revision and succeeds.
  await page.evaluate(() => (window as any).__restorePut());
  await box.fill("First text, edited here, and again, saved.");
  await expect(status).toHaveText("Saved in this browser");
  const final = await storedMeaning();
  expect(final.meaning).toBe("First text, edited here, and again, saved.");
  expect(final.revision).not.toBe(kept.revision);
  // Navigation with nothing changed writes nothing.
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).not.toHaveText(
    "Add a word: Meaning",
  );
  expect(await storedMeaning()).toEqual(final);
});

/** The stored draft's meaning and revision. */
async function storedDraft(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const draft = await new LocalStore().get("drafts", "current");
    return draft
      ? { meaning: draft.meaning as string, revision: draft.revision as string }
      : null;
  });
}
async function failDraftSaves(page: Page, message: string) {
  await page.evaluate(async (message) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.saveDraft;
    (window as any).__restoreSave = () => {
      LocalStore.prototype.saveDraft = original;
    };
    LocalStore.prototype.saveDraft = async () => {
      throw new Error(message);
    };
  }, message);
}

test("a failed save keeps the editor on internal links and browser Back, and leaves only through an explicit choice", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(page).toHaveURL(/\/about$/);
  await page.getByRole("link", { name: "Add a word" }).click();
  const box = page.getByRole("textbox", { name: "Meaning", exact: true });
  await box.fill("Saved original.");
  const status = page.locator("main").getByRole("status").last();
  await expect(status).toHaveText("Saved in this browser");
  const saved = await storedDraft(page);
  await failDraftSaves(page, "Injected save failure");
  await box.fill("Unsaved valuable edit.");
  await expect(status).toContainText("Not saved: Injected save failure.");
  // An internal link keeps the editor and its unsaved text.
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(status).toContainText(
    "Your unsaved edits stay on this page. Export this copy, retry, or leave without saving.",
  );
  await expect(page).toHaveURL(/\/new\/meaning$/);
  await expect(box).toHaveValue("Unsaved valuable edit.");
  expect(await storedDraft(page)).toEqual(saved);
  // Browser Back also keeps the editor, and the address stays on the editor.
  await page.goBack();
  await expect(box).toHaveValue("Unsaved valuable edit.");
  await expect(page).toHaveURL(/\/new\/meaning$/);
  await expect(status).toContainText("leave without saving");
  // The export holds the unsaved text without storage.
  const exported = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export draft" }).click();
  const content = JSON.parse(
    await (
      await import("node:fs/promises")
    ).readFile((await (await exported).path())!, "utf8"),
  );
  expect(content.meaning).toBe("Unsaved valuable edit.");
  // Retry after storage returns saves the edit, and the next link works.
  await page.evaluate(() => (window as any).__restoreSave());
  await page.getByRole("button", { name: "retry", exact: true }).click();
  await expect(status).toHaveText("Saved in this browser");
  expect((await storedDraft(page))?.meaning).toBe("Unsaved valuable edit.");
  // A new failure, then the explicit choice to leave. Storage keeps the last saved text.
  const kept = await storedDraft(page);
  await failDraftSaves(page, "Injected save failure");
  await box.fill("Edit that the user gives up.");
  await expect(status).toContainText("Not saved: Injected save failure.");
  await page.getByRole("link", { name: "About", exact: true }).click();
  await page.getByRole("button", { name: "leave without saving" }).click();
  await expect(page).toHaveURL(/\/about$/);
  expect(await storedDraft(page)).toEqual(kept);
  await page.evaluate(() => (window as any).__restoreSave());
  await page.goBack();
  await expect(box).toHaveValue("Unsaved valuable edit.");
});

test("a conflicting save keeps the editor on navigation and keeps its feedback while editing continues", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  const box = page.getByRole("textbox", { name: "Meaning", exact: true });
  await box.fill("Original.");
  const status = page.locator("main").getByRole("status").last();
  await expect(status).toHaveText("Saved in this browser");
  const newer = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const draft = await store.get("drafts", "current");
    draft.meaning = "Another tab.";
    draft.revision = crypto.randomUUID();
    await store.put("drafts", "current", draft);
    return draft.revision as string;
  });
  await box.fill("My edit.");
  await expect(status).toContainText(
    "Not saved: The draft changed in another tab.",
  );
  // Further edits keep the conflict message and its control.
  await box.fill("My next edit.");
  await expect(status).not.toContainText("Saving…");
  await expect(status).toContainText(
    "Not saved: The draft changed in another tab.",
  );
  await expect(
    page.getByRole("button", { name: "Keep both copies", exact: true }),
  ).toHaveCount(1);
  expect(await storedDraft(page)).toEqual({
    meaning: "Another tab.",
    revision: newer,
  });
  // A link keeps the editor, and the newer stored draft stays intact.
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(status).toContainText("Your unsaved edits stay on this page.");
  await expect(box).toHaveValue("My next edit.");
  await expect(page).toHaveURL(/\/new\/meaning$/);
  expect(await storedDraft(page)).toEqual({
    meaning: "Another tab.",
    revision: newer,
  });
  // Browser Back keeps it too.
  await page.goBack();
  await expect(box).toHaveValue("My next edit.");
  await expect(page).toHaveURL(/\/new\/meaning$/);
  // Keeping both copies saves this one, and the link then works.
  await page
    .getByRole("button", { name: "Keep both copies", exact: true })
    .click();
  await expect(status).toHaveText("Saved in this browser");
  expect((await storedDraft(page))?.meaning).toBe("My next edit.");
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(page).toHaveURL(/\/about$/);
});

test("discard in a stale tab keeps newer work that another tab saved, and discards only after a new choice", async ({
  page,
  context,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  const box = page.getByRole("textbox", { name: "Meaning", exact: true });
  await box.fill("Old draft text.");
  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  const other = await context.newPage();
  await other.goto("/new/meaning");
  await other
    .getByRole("textbox", { name: "Meaning", exact: true })
    .fill("Newer work in another tab.");
  await expect(other.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  const newer = await storedDraft(other);
  expect(newer?.meaning).toBe("Newer work in another tab.");
  await other.close();
  // Discard from the stale tab deletes nothing and shows the newer draft.
  page.on("dialog", (dialog) => void dialog.accept());
  await page
    .getByRole("button", { name: "Discard draft", exact: true })
    .click();
  await expect(page.locator("#app > [role=status]")).toContainText(
    "The draft changed in another tab. Nothing was discarded.",
  );
  await expect(box).toHaveValue("Newer work in another tab.");
  await expect(page).toHaveURL(/\/new\/meaning$/);
  expect(await storedDraft(page)).toEqual(newer);
  // A new choice from the current draft discards it.
  await page
    .getByRole("button", { name: "Discard draft", exact: true })
    .click();
  await expect(page).toHaveURL(/\/$/);
  expect(await storedDraft(page)).toBeNull();
});

test("a failed save makes the browser ask before the page unloads, and dismissing keeps the edit", async ({
  page,
}) => {
  await createIdentity(page);
  // A direct load has no earlier in-app entry, so Back leaves the page itself.
  await page.goto("/new/meaning");
  const box = page.getByRole("textbox", { name: "Meaning", exact: true });
  await box.fill("Saved original.");
  const status = page.locator("main").getByRole("status").last();
  await expect(status).toHaveText("Saved in this browser");
  await failDraftSaves(page, "Injected save failure");
  await box.fill("Unsaved valuable edit.");
  await expect(status).toContainText("Not saved: Injected save failure.");
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  // history.back() returns at once. page.goBack() would wait for a navigation that the prompt cancels.
  await page.evaluate(() => history.back());
  await expect.poll(() => dialogs).toEqual(["beforeunload"]);
  await expect(page).toHaveURL(/\/new\/meaning$/);
  await expect(box).toHaveValue("Unsaved valuable edit.");
  expect((await storedDraft(page))?.meaning).toBe("Saved original.");
});

test("a fresh edit before the automatic save asks before a reload, and a fully saved draft does not", async ({
  page,
}) => {
  await createIdentity(page);
  await page.goto("/new/meaning");
  const box = page.getByRole("textbox", { name: "Meaning", exact: true });
  const status = page.locator("main").getByRole("status").last();
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.type());
    void dialog.dismiss();
  });
  await box.fill("Saved text.");
  await expect(status).toHaveText("Saved in this browser");
  // A reload of a fully saved draft asks nothing.
  await page.reload();
  await expect(box).toHaveValue("Saved text.");
  expect(dialogs).toEqual([]);
  // An edit before the timer runs is unsaved. The browser asks, and the edit stays.
  await box.fill("Fresh edit before the automatic save.");
  await page.evaluate(() => location.reload());
  await expect.poll(() => dialogs).toEqual(["beforeunload"]);
  await expect(box).toHaveValue("Fresh edit before the automatic save.");
  await expect(status).toHaveText("Saved in this browser");
  expect((await storedDraft(page))?.meaning).toBe(
    "Fresh edit before the automatic save.",
  );
  // Once saved, a reload asks nothing again and shows the saved edit.
  await page.reload();
  await expect(box).toHaveValue("Fresh edit before the automatic save.");
  expect(dialogs).toEqual(["beforeunload"]);
});

test("edits made while a navigation waits for a slow save reach storage before the page changes", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  const box = page.getByRole("textbox", { name: "Meaning", exact: true });
  const status = page.locator("main").getByRole("status").last();
  await box.fill("Original.");
  await expect(status).toHaveText("Saved in this browser");
  // The next save waits until the test releases it.
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.saveDraft;
    let first = true;
    LocalStore.prototype.saveDraft = async function (...args: unknown[]) {
      if (first) {
        first = false;
        await new Promise((resolve) => {
          (window as any).__releaseSave = resolve;
        });
      }
      return (original as any).apply(this, args);
    };
  });
  await box.fill("First edit.");
  await page.waitForFunction(
    () => typeof (window as any).__releaseSave === "function",
  );
  await page.getByRole("link", { name: "About", exact: true }).click();
  // The navigation waits. A later edit arrives during the write.
  await box.fill("Later edit while the navigation is saving.");
  await expect(status).toHaveText("Saving…");
  await expect(page).toHaveURL(/\/new\/meaning$/);
  await page.evaluate(() => (window as any).__releaseSave());
  await expect(page).toHaveURL(/\/about$/);
  expect((await storedDraft(page))?.meaning).toBe(
    "Later edit while the navigation is saving.",
  );
  await page.goBack();
  await expect(box).toHaveValue("Later edit while the navigation is saving.");
});

test("the editor keeps a newer draft intact when opening another draft", async ({ page }) => {
  await page.goto("/about");
  const { row, resume } = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    const first = await store.switchDraft(null, newDraft({ meaning: "My saved draft" }));
    const current = await store.switchDraft(first.revision, newDraft({ meaning: "The newer draft" }));
    const [{ key: resume }] = await store.savedDrafts();
    const row = { ...current, untouched: current.revision, version: 3 };
    await store.put("drafts", "current", row);
    return { row, resume };
  });
  for (const path of ["/new/meaning", "/new/places", "/new/editor", "/new/publish"]) {
    await page.goto(path);
    await expect(page.getByRole("status").filter({ hasText: "cannot read this draft" })).toContainText(
      "It stays in this browser.",
    );
    const stored = await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return new LocalStore().get("drafts", "current");
    });
    expect(stored).toEqual(row);
  }
  await page.getByRole("link", { name: "Return to the saved draft" }).click();
  await expect(page.getByRole("textbox", { name: "Meaning", exact: true })).toHaveValue("My saved draft");
  const saved = await page.evaluate(async (resume) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const [{ key }] = await store.savedDrafts();
    return { parked: await store.get("drafts", key), consumed: await store.get("drafts", resume) };
  }, resume);
  expect(saved.parked).toStrictEqual(row);
  expect(saved.consumed).toBeUndefined();
});

test("unreadable saved drafts stay in storage while another draft can open", async ({ page }) => {
  await page.goto("/about");
  const { rows, valid, newer, damaged } = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    const first = await store.switchDraft(null, newDraft({ meaning: "A readable draft." }));
    const second = await store.switchDraft(first.revision, newDraft({ meaning: "From the next app." }));
    const third = await store.switchDraft(second.revision, newDraft({ meaning: "Damaged draft." }));
    await store.switchDraft(third.revision, newDraft({ meaning: "The current draft." }));
    const [valid, newer, damaged] = await store.savedDrafts();
    await store.put("drafts", newer.key, { ...second, version: 3 });
    const { revision, ...unreadable } = third;
    await store.put("drafts", damaged.key, unreadable);
    const rows = await Promise.all([newer, damaged].map(({ key }: { key: string }) =>
      store.get("drafts", key)));
    return { rows, valid, newer, damaged };
  });
  for (const [entry, notice] of [
    [newer, "This version of the app cannot read this draft."],
    [damaged, "This draft is damaged."],
  ]) {
    await page.goto(`/new/meaning?resume=${encodeURIComponent(entry.key)}`);
    await expect(page.getByText(`${notice} It stays in this browser.`, { exact: true })).toBeVisible();
  }
  await page.locator(`a[href="/new/meaning?resume=${encodeURIComponent(valid.key)}"]`).click();
  await expect(page.getByRole("textbox", { name: "Meaning", exact: true })).toHaveValue("A readable draft.");
  const remaining = await page.evaluate(async (keys) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    return Promise.all(keys.map((key) => store.get("drafts", key)));
  }, [newer.key, damaged.key]);
  expect(remaining).toEqual(rows);
});

test("the full editor keeps referents on removal, saves type notes and derivations, retains classification, and offers a paste choice", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await page.getByLabel("Headword").fill("brofa");
  await page.getByLabel("Type", { exact: true }).selectOption("cmavo");
  await page.getByLabel("selma'o 1", { exact: true }).fill("UI");
  const editor = page.getByRole("textbox", { name: "Definition text" });
  const stored = () =>
    page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return new LocalStore().get("drafts", "current");
    });
  const status = page.locator("main").getByRole("status").last();
  // A type change retains the independent selma'o claim.
  await page.getByLabel("Type", { exact: true }).selectOption("gismu");
  await expect(page.getByLabel("Type", { exact: true })).toHaveValue("gismu");
  await expect.poll(async () => (await stored()).selmaho).toEqual(["UI"]);
  // Three places, references to all of them, then removal of the second.
  for (let i = 0; i < 3; i++)
    await page.getByRole("button", { name: "+ Add a place" }).click();
  await typeRichText(
    page.getByLabel("Description for place 2", { exact: true }),
    "the second one",
  );
  await typeRichText(
    page.getByLabel("Description for place 3", { exact: true }),
    "after ②",
  );
  await typeRichText(editor, "① gives ② to ③.");
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  await expect(status).toHaveText("Saved in this browser");
  let removal = "";
  page.once("dialog", (dialog) => {
    removal = dialog.message();
    void dialog.accept();
  });
  await page.getByRole("button", { name: "Remove place 2" }).click();
  await expect
    .poll(() => removal)
    .toContain(
      "Place 2 is referenced in the definition, the description of place 3",
    );
  // The reference to the removed place is literal. The reference to the old place 3 now names place 2.
  await expectRichText(editor, "① gives ② to ②.");
  await expectRichText(
    page.getByLabel("Description for place 2", { exact: true }),
    "after ②",
  );
  await expect.poll(async () => (await stored()).places.length).toBe(2);
  const rendered = page.getByRole("region", { name: "Rendered definition" });
  await expect(rendered).not.toContainText("referenced but not declared");
  await expect(rendered.getByRole("img", { name: "place 2" })).toHaveCount(1);
  // A custom kind of thing keeps its typed note.
  await page.getByLabel("Kind of thing for place 1").selectOption("custom");
  await typeRichText(
    page.getByLabel("Type note", { exact: true }),
    "a typed note",
  );
  await expect
    .poll(async () => (await stored()).places[0].hint?.note)
    .toEqual([["a typed note"]]);
  // A derivation needs an explicit source place.
  await page
    .getByRole("button", { name: "Add a derivation for place 1" })
    .click();
  await page
    .getByLabel("Source word of derivation 1 for place 1")
    .fill("sinxa");
  await expect(rendered).toContainText("needs the source place number");
  await page.getByLabel("Source place of derivation 1 for place 1").fill("2");
  await expect(rendered).not.toContainText("needs the source place number");
  await expect
    .poll(async () => (await stored()).places[0].derivations)
    .toMatchObject([
      { word: "sinxa", definition: null, place: 2, explanation: [] },
    ]);
  const derivation = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { draftToBody } = await import(String("/src/model/draft.ts"));
    const draft = await new LocalStore().get("drafts", "current");
    return draftToBody(draft).body.frame.places[0].derivation;
  });
  expect(derivation).toEqual([
    {
      word: { language: "jbo", spelling: "sinxa" },
      definition: null,
      place: 2,
      explanation: [],
    },
  ]);
  // Pasted circled numbers stay literal unless the author chooses references.
  const paste = (value: string) =>
    page
      .getByRole("textbox", { name: "Definition text" })
      .evaluate((node, value) => {
        const data = new DataTransfer();
        data.setData("text/plain", value);
        const selection = window.getSelection()!;
        const range = document.createRange();
        range.selectNodeContents(node);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
        node.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: data,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, value);
  await editor.press("Control+End");
  await paste(" See ① here.");
  await page
    .getByRole("dialog", { name: "Paste circled numbers" })
    .getByRole("button", { name: "Keep literal text" })
    .click();
  await expectRichText(editor, "① gives ② to ②. See ① here.");
  await editor.press("Control+End");
  await paste(" And ②.");
  await page
    .getByRole("dialog", { name: "Paste circled numbers" })
    .getByRole("button", { name: "Convert circled numbers" })
    .click();
  await expectRichText(editor, "① gives ② to ②. See ① here. And ②.");
  await expect(rendered.getByRole("img", { name: "place 1" })).toHaveCount(1);
  await expect(rendered.getByRole("img", { name: "place 2" })).toHaveCount(2);
});

test("Revise of an independently signed rich parent with compound evidence publishes every unchanged field exactly", async ({
  page,
}) => {
  await createIdentity(page);
  // This test supplies its own conflict before it downloads the package.
  const competing = await page.evaluate(async (corePath) => {
    const core = await import(corePath);
    const { postEvent } = await import(String("/src/data/api.ts"));
    const word = { language: "jbo", spelling: "vlacku" };
    const wordId = core.wordId(word);
    const claim = core.createEvent(
      crypto.getRandomValues(new Uint8Array(32)),
      [],
      "e".repeat(32),
      {
        kind: "rafsi.publish",
        word: wordId,
        assignment: core.rafsiPairId(wordId, "cku"),
        origin: "native",
      },
      {
        word,
        rafsi: "cku",
        rationale: [["A competing claim for this test."]],
        sources: [],
        legacy: null,
      },
    );
    await postEvent(JSON.stringify(claim));
    return { id: claim.envelope.id as string, word: wordId as string };
  }, corePath);
  await expect
    .poll(async () => {
      const response = await page.request.get(
        `/api/v1/words/${encodeURIComponent(competing.word)}`,
      );
      return (await response.json()).rafsi;
    })
    .toContain(competing.id);
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The English search package is saved in this browser.",
  );
  // An independent key signs a rich lujvo body and uploads it to the test server.
  const parent = await page.evaluate(async (corePath) => {
    const core = await import(corePath);
    const { postEvent } = await import(String("/src/data/api.ts"));
    const { compoundMetadata } = await import(String("/src/model/builders.ts"));
    const built = core.buildLujvo({
      profile: "cll",
      components: [
        {
          id: "a",
          spelling: "cukta",
          kind: "gismu",
          claims: [{ rafsi: "cku", pair: "jvr1:" + "c".repeat(64) }],
        },
        {
          id: "b",
          spelling: "valsi",
          kind: "gismu",
          claims: [{ rafsi: "vla", pair: "jvr1:" + "d".repeat(64) }],
        },
      ],
    });
    const candidate = built.candidates[0];
    const compound = compoundMetadata(
      built,
      candidate,
      [
        {
          id: "a",
          spelling: "cukta",
          kind: "gismu",
          definition: null,
          gloss: "",
          claims: [],
          locked: null,
        },
        {
          id: "b",
          spelling: "valsi",
          kind: "gismu",
          definition: null,
          gloss: "",
          claims: [],
          locked: null,
        },
      ],
      "built for the test",
    );
    const body = {
      word: { language: "jbo", spelling: candidate.spelling },
      language: "en",
      text: [
        [
          "Rich ",
          { url: "https://example.org/r", label: "" },
          " text with `code`, ",
          { code: "ko'a" },
          " and literal ① at ",
          1,
          "  ",
        ],
        ["second paragraph with a blank\n\nline inside"],
      ],
      frame: {
        role: "constructed-predicate",
        arity: { mode: "fixed", count: 1 },
        places: [
          {
            index: 1,
            glosses: [{ language: "fr", text: "livre  ", sense: "a" }],
            description: [
              [
                "the word ",
                { word: { language: "jbo", spelling: "cukta" }, label: "" },
              ],
            ],
            type_hints: [
              {
                alternatives: [
                  {
                    tags: ["referent"],
                    abstractor: null,
                    relation_arity: null,
                  },
                ],
                note: [["note ", 1]],
              },
            ],
            defaults: [
              {
                kind: "suggested",
                value: { format: "lojban", text: "zo'e" },
                condition: [["when ", 1]],
                explanation: [[{ code: "" }]],
              },
            ],
            constraints: [],
            derivation: [
              {
                word: { language: "jbo", spelling: "cukta" },
                definition: null,
                place: 1,
                explanation: [["from cukta "]],
              },
            ],
          },
        ],
        tail: null,
        constraints: [],
      },
      operands: [],
      glosses: [{ language: "en", text: "word of a book", sense: null }],
      notes: [["notes  "]],
      etymology: {
        text: [["from cukta and valsi"]],
        formation: null,
        compound,
      },
      examples: [
        {
          language: "jbo",
          text: "mi " + candidate.spelling,
          translation: [["I ", { code: "x" }]],
          notes: [],
        },
      ],
      classification: { kind: "lujvo", selmaho: [] },
      labels: ["parent"],
      sources: [
        {
          label: " src ",
          url: "https://example.org/s",
          event: null,
          locator: null,
        },
      ],
      license: {
        expression: "CC0-1.0",
        url: "https://creativecommons.org/publicdomain/zero/1.0/",
        attribution: "",
      },
      legacy: null,
    };
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const event = core.createEvent(
      seed,
      [],
      "7".repeat(32),
      {
        kind: "definition.publish",
        word: core.wordId(body.word),
        language: "en",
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
      spelling: candidate.spelling as string,
    };
  }, corePath);
  expect(parent.admission).toBe("accepted");
  // Revise through the real route, keep the draft through a reload, and change one harmless field.
  await page.goto(`/new/editor?revise=${encodeURIComponent(parent.id)}`);
  await expect(page.locator("main")).toContainText(
    "This draft copies every field of the parent definition.",
  );
  await page.reload();
  await expect(page.getByLabel("Headword")).toHaveValue(parent.spelling);
  await page.getByRole("button", { name: "Add a label" }).click();
  await page.getByLabel("Label 2", { exact: true }).fill("revised");
  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  await page.getByRole("button", { name: "Review" }).click();
  await expect(page.locator("aside")).toContainText("Publish as");
  await expect(page.getByText(/problems? block signing/)).toHaveCount(0);
  // The revised compound keeps its evidence and needs a current conflict review.
  await page
    .getByRole("checkbox", {
      name: /although other words claim its component rafsi/,
    })
    .check();
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  // The reload locked the key, so signing asks for the passphrase first.
  const unlock = page.getByRole("dialog", { name: "Unlock your key" });
  await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await acceptFirstSignature(page);
  await expect(page.locator("#app > [role=status]")).toContainText(/Published/);
  const records = await outboxRecords(page);
  const published = records
    .map((r: any) => JSON.parse(r.transport))
    .find((t: any) => t.envelope.header.action.kind === "definition.publish");
  expect(published.envelope.header.action.parents).toEqual([parent.id]);
  const { labels: parentLabels, ...parentRest } = parent.body as any;
  const { labels: revisedLabels, ...revisedRest } = published.body;
  expect(revisedLabels).toEqual(["parent", "revised"]);
  expect(parentLabels).toEqual(["parent"]);
  expect(revisedRest).toEqual(parentRest);
});

test("moving a place keeps every referent, and a language change keeps each place gloss's language", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await page.getByLabel("Headword").fill("brogu");
  await page.getByLabel("Type", { exact: true }).selectOption("gismu");
  const editor = page.getByRole("textbox", { name: "Definition text" });
  for (let i = 0; i < 3; i++)
    await page.getByRole("button", { name: "+ Add a place" }).click();
  await typeRichText(
    page.getByLabel("Description for place 1", { exact: true }),
    "first",
  );
  await typeRichText(
    page.getByLabel("Description for place 2", { exact: true }),
    "second, after ①",
  );
  await typeRichText(
    page.getByLabel("Description for place 3", { exact: true }),
    "third",
  );
  await typeRichText(editor, "① gives ② to ③.");
  await page
    .getByLabel("Add a gloss for place 1")
    .fill("fr: premier (ordinal)");
  await page.getByLabel("Add a gloss for place 1").press("Enter");
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  const stored = () =>
    page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return new LocalStore().get("drafts", "current");
    });
  // Move the second place up: it becomes place 1, and every reference follows.
  await page.getByRole("button", { name: "Move place 2 up" }).click();
  await expectRichText(editor, "② gives ① to ③.");
  await expectRichText(
    page.getByLabel("Description for place 1", { exact: true }),
    "second, after ②",
  );
  await expectRichText(
    page.getByLabel("Description for place 2", { exact: true }),
    "first",
  );
  await page.getByRole("button", { name: "Move place 3 up" }).click();
  await expectRichText(editor, "③ gives ① to ②.");
  // The automatic save runs after the edits settle.
  await expect
    .poll(async () => (await stored()).places.map((p: any) => p.description))
    .toEqual([[["second, after ", 3]], [["third"]], [["first"]]]);
  const draft = await stored();
  expect(draft.places[1].glosses).toEqual([]);
  expect(draft.places[2].glosses).toEqual([
    { language: "fr", text: "premier", sense: "ordinal" },
  ]);
  // Move down: the first place (second) goes under third, and references follow.
  await page.getByRole("button", { name: "Move place 1 down" }).click();
  await expectRichText(editor, "③ gives ② to ①.");
  await expect
    .poll(async () => (await stored()).places.map((p: any) => p.description))
    .toEqual([[["third"]], [["second, after ", 3]], [["first"]]]);
  // Glosses without a prefix keep the language in use when they were added.
  await page.getByLabel("Add a gloss for place 3").fill("first");
  await page.getByLabel("Add a gloss for place 3").press("Enter");
  await page.getByLabel("Add a gloss", { exact: true }).fill("give");
  await page.getByLabel("Add a gloss", { exact: true }).press("Enter");
  await page.getByLabel("Definition language").fill("de");
  await expect.poll(async () => (await stored()).language).toBe("de");
  expect((await stored()).places[2].glosses[0]).toEqual({
    language: "fr",
    text: "premier",
    sense: "ordinal",
  });
  expect((await stored()).places[2].glosses[1].language).toBe("en");
  expect((await stored()).glosses[0].language).toBe("en");
  await expect(
    page.locator(".gloss-chip").filter({ hasText: "give" }),
  ).toContainText("en");
});

test("root conflicts of a gismu are checked again against the current package before publication", async ({
  page,
}) => {
  await createIdentity(page);
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The English search package is saved in this browser.",
  );
  // A reviewed gismu draft whose manual evidence names no conflict, for a form the package now holds.
  await page.evaluate(async (corePath) => {
    const core = await import(corePath);
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const { manualFormation } = await import(String("/src/model/builders.ts"));
    const preset = core.builderPresets().find((p: any) => p.id === "cll-1995");
    const rows = preset.languages.map((l: any) => ({
      language: l.language,
      name: l.name,
      word: l.language,
      input: "cukta",
      weight: {
        numerator: String(l.numerator),
        denominator: String(preset.denominator),
      },
    }));
    const draft = newDraft({
      spelling: "cukta",
      kind: "gismu",
      meaning: "A disposable root.",
      text: "A disposable root.",
      structured: false,
      frameMode: "none",
      step: 5,
      formation: manualFormation(rows, "Chosen before the package changed."),
      evidenceForm: "cukta",
      gismu: {
        preset: preset.id,
        rows,
        candidates: "source-letters",
        selected: null,
        manual: "cukta",
        acknowledged: [],
        reason: "",
        window: 12,
      },
    });
    await new LocalStore().put("drafts", "current", draft);
  }, corePath);
  await page.goto("/new/publish");
  const conflicts = page.getByRole("region", { name: "Known conflicts" });
  // The draft records a manual choice and no run, so nothing is new since a run.
  await expect(conflicts).toContainText("Root conflicts in the local package");
  await expect(conflicts).toContainText("identical conflict with cukta");
  await expect(conflicts).not.toContainText("recorded run");
  const publish = page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toBeDisabled();
  await page
    .getByLabel(
      /although the local package shows a known root conflict with cukta/,
    )
    .check();
  await expect(publish).toBeEnabled();
});

test("an explicit place number edit refreshes the visible text, and the next edit keeps the remapped reference", async ({
  page,
}) => {
  await createIdentity(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "broka",
        kind: "gismu",
        text: "① is something.",
        frameMode: "context",
        places: [newPlace(1)],
        numberingApproved: true,
      }),
    );
  });
  await page.goto("/new/places");
  const editor = page.getByRole("textbox", { name: "Definition text" });
  await expectRichText(editor, "① is something.");
  const number = page.getByRole("textbox", {
    name: "Place number 1",
    exact: true,
  });
  await number.fill("2");
  await number.press("Tab");
  await expect(
    page.getByRole("textbox", { name: "Place number 2", exact: true }),
  ).toBeVisible();
  await expectRichText(editor, "② is something.");
  const stored = () =>
    page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return new LocalStore().get("drafts", "current");
    });
  await expect
    .poll(async () => (await stored()).text)
    .toEqual([[2, " is something."]]);
  // A later edit builds on the refreshed text, never on the stale one.
  await typeRichText(editor, "② is something more.");
  await expect
    .poll(async () => (await stored()).text)
    .toEqual([[2, " is something more."]]);
});

test("switching off the reference reading asks first, turns references into literal characters, and switching back reads them again", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await page.getByLabel("Headword").fill("broke");
  await page.getByLabel("Type", { exact: true }).selectOption("gismu");
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await setRichNodes(
    page.getByLabel("Description for place 1", { exact: true }),
    [
      [
        "the thing, see ",
        { word: { language: "jbo", spelling: "cukta" }, label: "cukta" },
      ],
    ],
  );
  const editor = page.getByRole("textbox", { name: "Definition text" });
  await setRichNodes(editor, [[1, " is a thing with ", { code: "code" }, "."]]);
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  const rendered = page.getByRole("region", { name: "Rendered definition" });
  await expect(rendered.getByRole("img", { name: "place 1" })).toHaveCount(1);
  const stored = () =>
    page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return new LocalStore().get("drafts", "current");
    });
  // Cancel keeps the mode. Accept turns each reference into the circled character as text.
  let message = "";
  page.once("dialog", (dialog) => {
    message = dialog.message();
    void dialog.dismiss();
  });
  // A plain click: a cancelled switch puts the box back at once.
  await page.getByLabel("Read circled numbers as place references").click();
  await expect.poll(() => message).toContain("the definition");
  await expect(
    page.getByLabel("Read circled numbers as place references"),
  ).toBeChecked();
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByLabel("Read circled numbers as place references").uncheck();
  await expect(rendered.getByRole("img", { name: "place 1" })).toHaveCount(0);
  await expect(rendered).toContainText("① is a thing with");
  await expect
    .poll(async () => (await stored()).text)
    .toEqual([["① is a thing with ", { code: "code" }, "."]]);
  // The link in the description stays a link.
  expect((await stored()).places[0].description).toEqual([
    [
      "the thing, see ",
      { word: { language: "jbo", spelling: "cukta" }, label: "cukta" },
    ],
  ]);
  await page.getByLabel("Read circled numbers as place references").check();
  await expect(rendered.getByRole("img", { name: "place 1" })).toHaveCount(1);
  await expect
    .poll(async () => (await stored()).text)
    .toEqual([[1, " is a thing with ", { code: "code" }, "."]]);
});

test("a core-only rule shows its exact reason on the publish page and keeps Publish disabled before any unlock", async ({
  page,
}) => {
  await createIdentity(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "broko",
        kind: "gismu",
        text: "fine",
        structured: false,
        step: 5,
        evidenceForm: "broko",
        formation: {
          method: "non-algorithmic",
          algorithm: null,
          sources: [
            {
              language: "en",
              word: "big",
              input: null,
              weight: { numerator: 2, denominator: 4 },
              notes: [],
            },
          ],
          weights_profile: null,
          generated: null,
          selected_score: null,
          selected_rank: null,
          selection_reason: "",
          candidates: [],
          conflicts: [],
        },
      }),
    );
  });
  await page.goto("/new/publish");
  await expect(page.locator("main")).toContainText(
    "The format rules reject the body: schema: rational must use lowest terms.",
  );
  await expect(
    page.locator("aside").getByRole("button", { name: "Publish", exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a place number that another place holds is refused before anything changes, and a free number moves the references", async ({
  page,
}) => {
  await createIdentity(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "broku",
        kind: "gismu",
        text: "① gives ② away.",
        frameMode: "context",
        places: [
          { ...newPlace(1), description: "the giver" },
          { ...newPlace(2), description: "the gift" },
        ],
        numberingApproved: true,
      }),
    );
  });
  await page.goto("/new/places");
  const editor = page.getByRole("textbox", { name: "Definition text" });
  const stored = () =>
    page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const d = await new LocalStore().get("drafts", "current");
      return {
        text: d.text,
        places: d.places.map((p: any) => [p.index, p.description]),
      };
    });
  const before = await stored();
  // Place 1 cannot take number 2 while place 2 holds it.
  const first = page.getByRole("textbox", {
    name: "Place number 1",
    exact: true,
  });
  await first.fill("2");
  await first.press("Tab");
  await expect(page.locator("#app > [role=status]")).toContainText(
    "Place 2 is already declared (the gift). Give that place another number first.",
  );
  await expect(first).toHaveValue("2");
  await expectRichText(editor, "① gives ② away.");
  await expectRichText(
    page.getByLabel("Description for place 1", { exact: true }),
    "the giver",
  );
  await expectRichText(
    page.getByLabel("Description for place 2", { exact: true }),
    "the gift",
  );
  await page.waitForTimeout(600);
  expect(await stored()).toEqual(before);
  // A free number moves place 1 and its references, and the other place stays.
  await first.fill("3");
  await first.press("Tab");
  await expectRichText(editor, "③ gives ② away.");
  await expectRichText(
    page.getByLabel("Description for place 2", { exact: true }),
    "the gift",
  );
  await expectRichText(
    page.getByLabel("Description for place 3", { exact: true }),
    "the giver",
  );
  await expect
    .poll(async () => (await stored()).text)
    .toEqual([[3, " gives ", 2, " away."]]);
  expect((await stored()).places).toEqual([
    [2, [["the gift"]]],
    [3, [["the giver"]]],
  ]);
});

test("a type note follows the selected mode and keeps an unchanged rich note through a mode change", async ({
  page,
}) => {
  await createIdentity(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "brono",
        kind: "gismu",
        text: "① is noted.",
        frameMode: "fixed",
        places: [
          {
            ...newPlace(1),
            kind: "custom",
            hint: {
              alternatives: [
                { tags: ["referent"], abstractor: null, relation_arity: null },
              ],
              note: [[{ code: "keep\n\nthis" }, " and ", 1]],
            },
          },
        ],
        numberingApproved: true,
      }),
    );
  });
  await page.goto("/new/places");
  const stored = () =>
    page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return (await new LocalStore().get("drafts", "current")).places[0].hint
        .note;
    });
  const note = page.getByLabel("Type note", { exact: true });
  await expectRichText(note, "keep\n\nthis and ①");
  // Literal mode: the reference in the note becomes a circled character, and the code node stays.
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByLabel("Read circled numbers as place references").uncheck();
  await expect.poll(stored).toEqual([[{ code: "keep\n\nthis" }, " and ①"]]);
  await expectRichText(
    page.getByLabel("Type note", { exact: true }),
    "keep\n\nthis and ①",
  );
  // Back to structured mode: the circled character is a reference again, and the code node is still exact.
  await page.getByLabel("Read circled numbers as place references").check();
  await expect.poll(stored).toEqual([[{ code: "keep\n\nthis" }, " and ", 1]]);
  // An edit in literal mode parses as literal text.
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByLabel("Read circled numbers as place references").uncheck();
  await typeRichText(
    page.getByLabel("Type note", { exact: true }),
    "plain ① note",
  );
  await expect.poll(stored).toEqual([["plain ① note"]]);
  await page.getByLabel("Read circled numbers as place references").check();
  await expect.poll(stored).toEqual([["plain ", 1, " note"]]);
});

test("the full editor edits complete defaults, tail hints, examples, and live inspection", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await page.getByLabel("Headword").fill("broda");
  await page.getByLabel("Type", { exact: true }).selectOption("gismu");
  await page.getByText("Developer details", { exact: true }).click();
  const inspector = page.locator("details", {
    has: page.locator("summary", { hasText: /^Developer details$/ }),
  });
  const json = async () =>
    JSON.parse(await inspector.locator("pre").innerText());
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await typeRichText(
    page.getByRole("textbox", { name: "Definition text" }),
    "① acts",
  );
  await expect.poll(async () => (await json()).text).toEqual([[1, " acts"]]);
  await expect.poll(async () => (await json()).frame.places.length).toBe(1);
  await page.getByLabel("Add a gloss", { exact: true }).fill("actor");
  await page.getByLabel("Add a gloss", { exact: true }).press("Enter");
  await expect
    .poll(async () => (await json()).glosses)
    .toEqual([{ language: "en", text: "actor", sense: null }]);
  await expect(
    page.getByText(/Word ID and event ID are derived/),
  ).toContainText("exactly 1");
  await page.getByRole("button", { name: "Add a default for place 1" }).click();
  await page.getByLabel("Default format 1 for place 1").selectOption("prose");
  await page.getByLabel("Default language 1 for place 1").fill("fr");
  await page.getByLabel("Default value 1 for place 1").fill("une personne");
  await typeRichText(
    page.getByLabel("Explanation of default 1 for place 1", { exact: true }),
    "usually ①\n\nthe speaker",
  );
  await page.getByRole("button", { name: "Add an example" }).click();
  await page.getByLabel("Language of example 1").fill("en");
  await page.getByLabel("Example 1", { exact: true }).fill("a sample");
  await page.getByLabel("Number of places").selectOption("variadic");
  await page.getByLabel("Minimum number of places").fill("0");
  await expect(
    page.getByLabel("Number of places").locator("option:checked"),
  ).toHaveText("0 or more");
  await page
    .getByLabel("Kind of thing for the repeated places")
    .selectOption("custom");
  await page
    .getByLabel("Tags for alternative 1")
    .fill("https://example.invalid/type");
  await typeRichText(
    page.getByLabel("Type note", { exact: true }),
    "tail for ①",
  );
  await expect
    .poll(
      async () => (await json()).frame.tail.type_hints[0].alternatives[0].tags,
    )
    .toEqual(["https://example.invalid/type"]);
  await expect.poll(async () => (await json()).examples[0].language).toBe("en");
  await inspector.locator("summary").click();
  await page.getByLabel("Default language 1 for place 1").fill("de");
  await inspector.locator("summary").click();
  await expect
    .poll(async () => (await json()).frame.places[0].defaults[0].value.language)
    .toBe("de");
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  await page.getByRole("button", { name: "Review" }).click();
  await page.getByText("Places in detail", { exact: true }).click();
  // Rich rendering links the condition's place reference to its place row.
  await expect(page.locator("main")).toContainText("usually place 1");
  await expect(page.locator("main")).toContainText("the speaker");
});

test("editing constraints keeps each multi-paragraph value and reference rewrites", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "broda",
        kind: "gismu",
        text: "① sees ②",
        frameMode: "fixed",
        places: [
          {
            ...newPlace(1),
            constraints: [[["keep ", 1], ["the book stays"]]],
            defaults: [
              {
                kind: "suggested",
                format: "lojban",
                language: "",
                text: "zo'e",
                condition: [[2]],
                explanation: [["see ", 2]],
              },
            ],
          },
          newPlace(2),
        ],
        frameConstraints: [
          [
            ["first ", 1],
            ["then ", 2],
          ],
        ],
        numberingApproved: true,
      }),
    );
  });
  await page.goto("/new/editor");
  await expectRichText(
    page.getByLabel("Constraint 1 for place 1", { exact: true }),
    "keep ①\n\nthe book stays",
  );
  await typeRichText(
    page.getByLabel("Constraint 1 for place 1", { exact: true }),
    "keep ①\n\nthe book stays here",
  );
  await typeRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "first ①\n\nthen ② again",
  );
  await page.getByRole("button", { name: "Move place 2 up" }).click();
  await expectRichText(
    page.getByLabel("Constraint 1 for place 2", { exact: true }),
    "keep ②\n\nthe book stays here",
  );
  await expectRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "first ②\n\nthen ① again",
  );
  await expectRichText(
    page.getByLabel("Condition 1 for place 2", { exact: true }),
    "①",
  );
  await expectRichText(
    page.getByLabel("Explanation of default 1 for place 2", { exact: true }),
    "see ①",
  );
  await typeRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "first ②\n\nthen ① edited",
  );
  await page.getByText("Developer details", { exact: true }).click();
  const json = JSON.parse(await page.locator("pre.json").innerText());
  expect(json.frame.constraints).toEqual([
    [
      ["first ", 2],
      ["then ", 1, " edited"],
    ],
  ]);
  expect(json.frame.places[1].constraints).toEqual([
    [["keep ", 2], ["the book stays here"]],
  ]);
});

test("nonlocal editor fields keep typed place notation literal and convert saved invalid nodes", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "broda",
        kind: "gismu",
        text: [[1, " gives ", 2]],
        numberingApproved: true,
        etymologyText: [["from ", 1]],
        frameMode: "fixed",
        places: [newPlace(1), newPlace(2)],
      }),
    );
  });
  await page.goto("/new/editor");
  await page
    .getByRole("button", { name: "Convert references to literal text" })
    .click();
  await page.getByText("Developer details", { exact: true }).click();
  await expect(page.getByText(/The etymology cannot refer/)).toHaveCount(0);
  const converted = JSON.parse(await page.locator("pre.json").innerText());
  expect(converted.text).toEqual([[1, " gives ", 2]]);
  expect(converted.etymology.text).toEqual([["from ①"]]);
  await expectRichText(
    page.getByRole("textbox", { name: "Definition text" }),
    "① gives ②",
  );
  await setRichNodes(
    page.getByRole("textbox", { name: "Etymology", exact: true }),
    [["from ① and ", { code: "code" }]],
  );
  await page.getByRole("button", { name: "Add an example" }).click();
  await page.getByLabel("Example 1", { exact: true }).fill("literal ①");
  await typeRichText(
    page.getByLabel("Translation of example 1", { exact: true }),
    "translation ①",
  );
  await typeRichText(
    page.getByLabel("Notes for example 1", { exact: true }),
    "note ①",
  );
  await page
    .getByRole("button", { name: "Add a derivation for place 1" })
    .click();
  await page
    .getByLabel("Source word of derivation 1 for place 1")
    .fill("sinxa");
  await typeRichText(
    page.getByLabel("Explanation of derivation 1 for place 1", { exact: true }),
    "source ①",
  );
  let json = JSON.parse(await page.locator("pre.json").innerText());
  expect(json.frame.places[0].derivation).toEqual([]);
  await page.getByLabel("Source place of derivation 1 for place 1").fill("2");
  json = JSON.parse(await page.locator("pre.json").innerText());
  expect(json.etymology.text).toEqual([["from ① and ", { code: "code" }]]);
  expect(json.examples[0].translation).toEqual([["translation ①"]]);
  expect(json.examples[0].notes).toEqual([["note ①"]]);
  expect(json.frame.places[0].derivation[0].explanation).toEqual([
    ["source ①"],
  ]);
});

test("selmaho stays independent of word type and removed formation evidence", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "by",
        kind: "letteral",
        text: "a letter",
        selmaho: ["BY"],
        compound: { components: [], method: "manual", score: null, notes: [] },
        evidenceForm: "by",
      }),
    );
  });
  await page.goto("/new/form");
  await expect(page.getByLabel("selma'o 1", { exact: true })).toHaveValue("BY");
  await page.goto("/new/editor");
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByLabel("Type", { exact: true }).selectOption("compound");
  await expect(page.getByLabel("selma'o 1", { exact: true })).toHaveValue("BY");
  await page.getByText("Developer details", { exact: true }).click();
  await expect
    .poll(
      async () =>
        JSON.parse(await page.locator("pre.json").innerText()).etymology
          .compound,
    )
    .toBe(null);
  await page.goto("/new/form");
  await expect(page.getByLabel("selma'o 1", { exact: true })).toHaveValue("BY");
});

for (const structured of [true, false]) {
  test(`using the meaning keeps literal syntax and reads explicit places in ${structured ? "structured" : "literal"} mode`, async ({
    page,
  }) => {
    const meaning =
      "___ is C:\\temp `x` [[cukta]] {place 5} {operand x} ② of ___";
    await page.goto("/new/meaning");
    await page.getByRole("textbox", { name: "Meaning" }).fill(meaning);
    await expect(page.getByText("Saved in this browser")).toBeVisible();
    await page.getByRole("link", { name: "Skip to the full editor" }).click();
    await page.getByLabel("Headword").fill("broda");
    await page.getByLabel("Type", { exact: true }).selectOption("gismu");
    if (!structured) {
      page.once("dialog", (dialog) => void dialog.accept());
      await page
        .getByLabel("Read circled numbers as place references")
        .uncheck();
    }
    await expect(
      page.getByRole("textbox", { name: "Definition text", exact: true }),
    ).not.toBeEmpty();
    await page.getByText("Developer details", { exact: true }).click();
    const json = JSON.parse(await page.locator("pre.json").innerText());
    const middle = " is C:\\temp `x` [[cukta]] ";
    expect(json.text).toEqual(
      structured
        ? [[1, middle, 5, " {operand x} ", 2, " of ", 3]]
        : [[`①${middle}⑤ {operand x} ② of ③`]],
    );
    expect(json.frame.places.map((p: any) => p.index)).toEqual([1, 2, 3, 4, 5]);
    await page.locator('.steps a[href="/new/meaning"]').click();
    await expect(page.getByRole("textbox", { name: "Meaning" })).toHaveValue(
      meaning,
    );
  });
}

test("removing an added last place keeps the structure unspecified until an explicit zero choice", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({ spelling: "broda", kind: "gismu", text: "plain" }),
    );
  });
  await page.goto("/new/editor");
  await page
    .getByRole("button", { name: "+ Add a place", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Remove place 1", exact: true })
    .click();
  await expect(page.getByLabel("Number of places")).toHaveValue("none");
  await page.getByText("Developer details", { exact: true }).click();
  expect(
    JSON.parse(await page.locator("pre.json").innerText()).frame,
  ).toBeNull();
  await page.getByLabel("Number of places").selectOption("fixed");
  expect(
    JSON.parse(await page.locator("pre.json").innerText()).frame.arity,
  ).toEqual({ mode: "fixed", count: 0 });
});

test("closed defaults and constraints reopen with current references before the next edit", async ({
  page,
}) => {
  await page.goto("/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    const places = [1, 2, 3, 4].map((index) => newPlace(index));
    places[1].constraints = [[[2, " stays near ", 3]]];
    places[1].defaults = [
      {
        kind: "suggested",
        format: "prose",
        language: "en",
        text: "one",
        condition: [[3]],
        explanation: [["see ", 2]],
      },
    ];
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling: "broda",
        kind: "gismu",
        text: "plain",
        frameMode: "fixed",
        places,
        frameConstraints: [[[2, " is inside ", 3]]],
      }),
    );
  });
  await page.goto("/new/editor");
  const details = page.locator("details").filter({
    has: page.locator("summary", { hasText: /^Defaults and constraints$/ }),
  });
  await expectRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "② is inside ③",
  );
  await details.locator("summary").click();
  await expect(details).not.toHaveAttribute("open");
  await page
    .getByRole("button", { name: "Remove place 1", exact: true })
    .click();
  await details.locator("summary").click();
  await expectRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "① is inside ②",
  );
  await expectRichText(
    page.getByLabel("Constraint 1 for place 1", { exact: true }),
    "① stays near ②",
  );
  await expectRichText(
    page.getByLabel("Condition 1 for place 1", { exact: true }),
    "②",
  );
  await expectRichText(
    page.getByLabel("Explanation of default 1 for place 1", { exact: true }),
    "see ①",
  );
  await typeRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "① is inside ② fully",
  );
  await page.getByText("Developer details", { exact: true }).click();
  expect(
    JSON.parse(await page.locator("pre.json").innerText()).frame.constraints,
  ).toEqual([[[1, " is inside ", 2, " fully"]]]);
});

test("a held first publication shows neutral progress until the send fails", async ({
  page,
}) => {
  await createIdentity(page);
  await openPublishWithClaim(page, "brodi", "bro");
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/events", async (route) => {
    await held;
    await route.abort("failed");
  });
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await acceptFirstSignature(page);
  const saved = page.getByRole("region", { name: "Saved publication" });
  try {
    await expect(saved).toContainText("Saved. Sending.");
    await expect(saved).toHaveClass("saved-publication-progress");
    await expect(saved).not.toContainText("Not delivered");
    await expect(saved.getByRole("button", { name: "Try now" })).toHaveCount(0);
    await expect(
      page.getByRole("link", { name: /not delivered/ }),
    ).toBeHidden();
  } finally {
    release();
  }
  await expect(saved).toContainText("Saved. Outcome unconfirmed.");
  await expect(saved.getByRole("button", { name: "Try now" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "4 not delivered" }),
  ).toBeVisible();
});

for (const outcome of ["failure", "acceptance"] as const) {
  test(`a reloaded first publication updates neutral progress after ${outcome} and releases its watcher`, async ({
    page,
  }) => {
    await createIdentity(page);
    await openPublishWithClaim(page, "brodi", "bro");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    await page.route("**/api/v1/events", async (route) => {
      requests++;
      await held;
      // Reload cancels the first request while this handler waits.
      if (outcome === "acceptance") await route.continue().catch(() => {});
      else
        await route
          .fulfill({
            status: 503,
            json: {
              code: "test_failure",
              message: "Delivery failed in this test.",
              event: null,
              field: null,
            },
          })
          .catch(() => {});
    });
    await page
      .locator("aside")
      .getByRole("button", { name: "Publish", exact: true })
      .click();
    await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByRole("button", { name: "Unlock", exact: true }).click();
    await acceptFirstSignature(page);
    const saved = page.getByRole("region", {
      name: "Saved publication",
      exact: true,
    });
    try {
      await expect(saved).toContainText("Saved. Sending.");
      await page.reload();
      await expect(
        page.getByRole("heading", { name: "Saved publication", exact: true }),
      ).toBeVisible();
      await expect(saved).toContainText("Saved. Sending.");
      await expect(
        saved.getByRole("button", { name: "Try now", exact: true }),
      ).toHaveCount(0);
      await expect.poll(() => requests).toBeGreaterThan(1);
    } finally {
      release();
    }
    if (outcome === "failure") {
      await expect(saved).toContainText("Saved. Outcome unconfirmed.");
      await expect(
        saved.getByRole("button", { name: "Try now", exact: true }),
      ).toBeVisible();
      await expect(
        saved.getByRole("link", { name: "See Not delivered", exact: true }),
      ).toBeVisible();
    } else {
      await expect(saved).toContainText("All 4 signed records were accepted.");
      await expect(saved).not.toContainText("Sending");
    }
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.locator("main h1")).toBeVisible();
    await page.evaluate(async () => {
      const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
      const original = DeliveryEngine.prototype.subscribe;
      (window as any).savedWatchers = 0;
      DeliveryEngine.prototype.subscribe = function (listener: any) {
        (window as any).savedWatchers++;
        const unsubscribe = original.call(this, listener);
        return () => {
          (window as any).savedWatchers--;
          unsubscribe();
        };
      };
    });
    await spaGoto(page, "/new/publish");
    await expect(saved).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => (window as any).savedWatchers))
      .toBe(1);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => (window as any).savedWatchers))
      .toBe(0);
    if (outcome === "failure") {
      await spaGoto(page, "/new/publish");
      await expect(saved).toBeVisible();
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const store = new LocalStore();
        const items = (await store.list("outbox")).sort(
          (a: any, b: any) => b.order - a.order,
        );
        for (const item of items) {
          await store.mergeOutbox(item.id, (current: any) => ({
            ...current,
            stopped: true,
          }));
          await store.discardOutbox(item.id);
        }
        window.dispatchEvent(new Event("online"));
      });
      await expect(
        page.getByText(
          "These saved records are no longer available in this browser.",
          { exact: true },
        ),
      ).toBeVisible();
    }
  });
}

test("a saved pair endorsement has a readable label in delivery views", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await expect(page).toHaveTitle("Full editor · jbovlacku");
  await page.getByLabel("Headword").fill("brodi");
  await page.getByLabel("Type", { exact: true }).selectOption("cmavo");
  await page.getByLabel("selma'o 1", { exact: true }).fill("BAI");
  await setRichNodes(page.getByRole("textbox", { name: "Definition text" }), [
    [
      1,
      " is the operand ",
      2,
      " of ",
      { word: { language: "jbo", spelling: "brodi" }, label: "brodi" },
      ".",
    ],
  ]);
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await page.getByRole("button", { name: "+ Add a place" }).click();
  await page.getByLabel("Number of places").selectOption("context");
  await typeRichText(
    page.getByLabel("Description for place 1", { exact: true }),
    "the agent",
  );
  await page.getByLabel("Kind of thing for place 1").selectOption("custom");
  await page
    .getByLabel("Tags for alternative 1")
    .fill("agent\nhttps://example.invalid/tags/custom");
  await page.getByLabel("Abstractor for alternative 1").fill("ka");
  await page.getByRole("button", { name: "Approve the numbering" }).click();
  await page.getByLabel("Add a gloss", { exact: true }).fill("gloss (sense)");
  await page.getByLabel("Add a gloss", { exact: true }).press("Enter");
  await page.getByRole("button", { name: "Add a default for place 1" }).click();
  await page.getByLabel("Default value 1 for place 1").fill("li pa");
  await typeRichText(
    page.getByLabel("Condition 1 for place 1", { exact: true }),
    "when unspecified",
  );
  await page
    .getByRole("button", { name: "Add a constraint between places" })
    .click();
  await typeRichText(
    page.getByLabel("Constraint 1 between places", { exact: true }),
    "① differs from ②",
  );
  await typeRichText(
    page.getByRole("textbox", { name: "Notes" }),
    "A note mentioning ①.",
  );
  await page.getByRole("button", { name: "Add an example" }).click();
  await page.getByLabel("Example 1", { exact: true }).fill("mi brodi do");
  await typeRichText(
    page.getByLabel("Translation of example 1", { exact: true }),
    "I brodi you",
  );
  await typeRichText(
    page.getByRole("textbox", { name: "Etymology" }),
    "Made up for a test.",
  );
  await page.getByRole("button", { name: "Add a source" }).click();
  await page.getByLabel("Source 1 label").fill("Test source");
  await page.getByLabel("Source 1 link").fill("https://example.invalid/source");
  await page.getByRole("button", { name: "Add an operand" }).click();
  await page.getByLabel("Operand 1 ID").fill("bridi");
  await page.getByLabel("Operand 1 category").fill("bridi");
  await page.getByLabel("Operand 1 maximum").fill("");
  await page.getByLabel("Label 1", { exact: true }).fill("experimental");
  await page.getByRole("button", { name: "Add a label" }).click();
  await page.getByLabel("Label 2", { exact: true }).fill("test");
  await page.getByRole("button", { name: "Add a rafsi claim" }).click();
  await page.getByLabel("Rafsi 1", { exact: true }).fill("bod");
  await typeRichText(
    page.getByLabel("Rationale for rafsi 1", { exact: true }),
    "Test claim.",
  );
  await page.getByRole("button", { name: "Review" }).click();
  await expect(
    page.getByText(
      "4 signed records: the definition, your endorsement, 1 rafsi claim, and their pair endorsements.",
    ),
  ).toBeVisible();
  await page.route("**/api/v1/events", route => route.request().method() === "POST" ? route.fulfill({ status: 503, json: { code: "busy", message: "Busy.", event: null, field: null } }) : route.continue());
  await page.locator("aside").getByRole("button", { name: "Publish" }).click();
  await acceptFirstSignature(page);
  const saved = page.getByRole("region", { name: "Saved publication" });
  await expect(saved).toContainText("endorsement bod for brodi");
  await page.goto("/outbox");
  await expect(page.getByRole("list", { name: "Unfinished records" })).toContainText("bod for brodi endorsement");
});
