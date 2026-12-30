import { expect, test } from "@playwright/test";
import { fullBody, leaves } from "./full-body.ts";
import { setRichNodes, typeRichText } from "./rich-helpers.ts";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  PASSPHRASE,
} from "./helpers.ts";

async function outbox(page: import("@playwright/test").Page): Promise<any[]> {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().list("outbox")).map((row: any) =>
      JSON.parse(row.transport),
    );
  });
}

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

test("a duplicate prepared rafsi pair blocks at its field; distinct pairs sign six records", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await page.getByLabel("Headword").fill("bangu");
  await page.getByLabel("Type", { exact: true }).selectOption("gismu");
  await typeRichText(
    page.getByRole("textbox", { name: "Definition text", exact: true }),
    "A language.",
  );
  await page.getByRole("button", { name: "Add a rafsi claim" }).click();
  await page.getByLabel("Rafsi 1", { exact: true }).fill("ban");
  await setRichNodes(page.getByLabel("Rationale for rafsi 1", { exact: true }), [
    ["First reason ", { url: "https://example.org/one", label: "one" }],
  ]);
  await page.getByRole("button", { name: "Add a rafsi claim" }).click();
  // Edge spaces prepare to the same rafsi, so the second pair is a duplicate.
  await page.getByLabel("Rafsi 2", { exact: true }).fill(" ban ");
  await setRichNodes(page.getByLabel("Rationale for rafsi 2", { exact: true }), [
    ["Second reason ", { url: "https://example.org/two", label: "two" }],
  ]);
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.locator("main")).toContainText(
    "You already used ban in claim 1. Change or remove this claim.",
  );
  const publish = page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toBeDisabled();
  expect(await outbox(page)).toHaveLength(0);
  // Both reasons stay editable. Correct the second rafsi to a distinct pair.
  await page.goto("/new/editor");
  await page.getByLabel("Rafsi 2", { exact: true }).fill("bau");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(publish).toBeEnabled();
  await publish.click();
  // The return to the editor reloaded the page, so the key needs unlocking.
  const unlock = page.getByRole("dialog", { name: "Unlock your key" });
  await expect(unlock).toBeVisible();
  await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("bangu · jbovlacku");
  const records = await outbox(page);
  expect(records).toHaveLength(6);
  const kinds = records.map((r) => r.envelope.header.action.kind);
  expect(kinds.filter((k) => k === "definition.publish")).toHaveLength(1);
  expect(kinds.filter((k) => k === "rafsi.publish")).toHaveLength(2);
  expect(kinds.filter((k) => k === "judgment.set")).toHaveLength(3);
  const claims = records.filter(
    (r) => r.envelope.header.action.kind === "rafsi.publish",
  );
  expect(claims.map((c) => c.body.rafsi).sort()).toEqual(["ban", "bau"]);
  const byRafsi = Object.fromEntries(claims.map((c) => [c.body.rafsi, c]));
  expect(byRafsi.ban.body.rationale).toEqual([
    ["First reason ", { url: "https://example.org/one", label: "one" }],
  ]);
  expect(byRafsi.bau.body.rationale).toEqual([
    ["Second reason ", { url: "https://example.org/two", label: "two" }],
  ]);
  // Each claim's pair endorsement targets that claim's assignment.
  const judgments = records.filter(
    (r) => r.envelope.header.action.kind === "judgment.set",
  );
  for (const claim of claims)
    expect(
      judgments.some(
        (j) => j.envelope.header.action.target === claim.envelope.header.action.assignment,
      ),
    ).toBe(true);
});

test("a claim without a reason signs, and the preview says no reason given", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Add a word" }).click();
  await page.getByRole("link", { name: "Skip to the full editor" }).click();
  await page.getByLabel("Headword").fill("bangu");
  await page.getByLabel("Type", { exact: true }).selectOption("gismu");
  await typeRichText(
    page.getByRole("textbox", { name: "Definition text", exact: true }),
    "A language.",
  );
  await page.getByRole("button", { name: "Add a rafsi claim" }).click();
  await page.getByLabel("Rafsi 1", { exact: true }).fill("ban");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.locator(".preview-card")).toContainText("No reason given");
  await expect(page.locator(".preview-card")).toContainText(
    "You also endorse this pair.",
  );
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("bangu · jbovlacku");
  const records = await outbox(page);
  expect(records).toHaveLength(4);
  const claim = records.find(
    (r) => r.envelope.header.action.kind === "rafsi.publish",
  );
  expect(claim.body.rationale).toEqual([]);
});

test("the preview shows every signed detail before signing", async ({ page }) => {
  await createIdentity(page);
  // Seed a draft whose every detail carries a unique marker.
  await page.evaluate(async (corePath) => {
    const core = await import(corePath);
    await core.initializeCore();
    const { newDraft, newPlace } = await import(String("/src/model/draft.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const place = newPlace(1);
    place.description = [["the agent UNIQUE-DESC"]];
    place.glosses = [{ language: "en", text: "language", sense: "UNIQUE-SENSE" }];
    place.kind = "custom";
    place.hint = {
      alternatives: [{ tags: ["referent"], abstractor: null, relation_arity: null }],
      note: [["hint note UNIQUE-HINT"]],
    };
    place.defaults = [
      {
        kind: "suggested",
        format: "lojban",
        language: "",
        text: "li pa UNIQUE-DEF",
        condition: [["when UNIQUE-COND"]],
        explanation: [["because UNIQUE-EXPL"]],
      },
    ];
    place.constraints = [[["place constraint UNIQUE-PC"]]];
    place.derivations = [
      {
        word: "bangu",
        definition: "jve1:" + "a".repeat(64),
        place: 1,
        explanation: [["derivation UNIQUE-DERIV"]],
      },
    ];
    const draft = newDraft({
      spelling: "bangu",
      kind: "gismu",
      structured: true,
      frameMode: "fixed",
      places: [place],
      numberingApproved: true,
      text: [["A language UNIQUE-TEXT"]],
      frameConstraints: [[["frame constraint UNIQUE-FC"]]],
      glosses: [{ language: "en", text: "tongue", sense: "UNIQUE-DG" }],
      notes: [["notes UNIQUE-NOTES"]],
      examples: [
        { language: "jbo", text: "mi bangu UNIQUE-EX", translation: [["I speak UNIQUE-TR"]], notes: [] },
      ],
      operands: [
        { id: "a", category: "sumti UNIQUE-CAT", description: [["operand UNIQUE-OP"]], minimum: 1, maximum: 1 },
      ],
      labels: ["UNIQUE-LABEL"],
      sources: [
        { label: "Source UNIQUE-SL", url: "https://example.org/src", event: "jve1:" + "b".repeat(64), locator: "p. UNIQUE-LOC" },
      ],
      formation: {
        method: "non-algorithmic",
        algorithm: null,
        sources: [{ language: "en", word: "language", input: null, weight: null, notes: [], word_ipa: null }],
        weights_profile: { name: "Profile UNIQUE-WP", source: null },
        generated: null,
        selected_score: null,
        selected_rank: null,
        selection_reason: [["Why UNIQUE-WHY"]],
        candidates: [{ form: "bangu", score: { numerator: "1", denominator: "2" }, rank: 1 }],
        conflicts: [],
      },
      rafsiClaims: [{ rafsi: "ban", rationale: [["claim reason UNIQUE-RAFSI"]] }],
    });
    await new LocalStore().put("drafts", "current", draft);
  }, corePath);
  await page.goto("/new/publish");
  const card = page.locator(".preview-card");
  await expect(card).toBeVisible();
  // Open every disclosure inside the preview before signing.
  for (const summary of await card.locator("details > summary").all())
    await summary.click();
  for (const marker of [
    "UNIQUE-TEXT",
    "UNIQUE-DESC",
    "UNIQUE-SENSE",
    "UNIQUE-HINT",
    "UNIQUE-DEF",
    "UNIQUE-COND",
    "UNIQUE-EXPL",
    "UNIQUE-PC",
    "UNIQUE-DERIV",
    "UNIQUE-FC",
    "UNIQUE-DG",
    "UNIQUE-NOTES",
    "UNIQUE-EX",
    "UNIQUE-TR",
    "UNIQUE-CAT",
    "UNIQUE-OP",
    "UNIQUE-LABEL",
    "UNIQUE-SL",
    "https://example.org/src",
    "jve1:" + "b".repeat(64),
    "UNIQUE-LOC",
    "UNIQUE-WP",
    "UNIQUE-WHY",
    "UNIQUE-RAFSI",
  ])
    await expect(card, `preview shows ${marker}`).toContainText(marker);
  // The derivation's exact definition ID shows as a link.
  await expect(
    card.getByRole("link", { name: "jve1:" + "a".repeat(64), exact: true }),
  ).toHaveCount(1);
  await page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true })
    .click();
  // Seeding then navigating reloaded the page, so the key needs unlocking.
  const unlock = page.getByRole("dialog", { name: "Unlock your key" });
  await expect(unlock).toBeVisible();
  await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
  await unlock.getByRole("button", { name: "Unlock" }).click();
  await acceptFirstSignature(page);
  await expect(page).toHaveTitle("bangu · jbovlacku");
  const records = await outbox(page);
  const definition = records.find(
    (r) => r.envelope.header.action.kind === "definition.publish",
  );
  const body = definition.body;
  expect(body.frame.constraints).toEqual([[["frame constraint UNIQUE-FC"]]]);
  expect(body.frame.places[0].constraints).toEqual([[["place constraint UNIQUE-PC"]]]);
  expect(body.frame.places[0].defaults[0].condition).toEqual([["when UNIQUE-COND"]]);
  expect(body.frame.places[0].defaults[0].explanation).toEqual([["because UNIQUE-EXPL"]]);
  expect(body.frame.places[0].derivation[0].definition).toBe("jve1:" + "a".repeat(64));
  expect(body.sources[0].locator).toBe("p. UNIQUE-LOC");
  expect(body.etymology.formation.selection_reason).toEqual([["Why UNIQUE-WHY"]]);
  expect(body.etymology.formation.weights_profile.name).toBe("Profile UNIQUE-WP");
  expect(body.etymology.formation.candidates[0].form).toBe("bangu");
});

const saved = (page: import("@playwright/test").Page) =>
  expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
async function putDraft(page: import("@playwright/test").Page, patch: object) {
  await page.evaluate(async (patch) => {
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({ spelling: "broda", kind: "gismu", ...patch } as any),
    );
  }, patch);
}
const reviewCard = async (page: import("@playwright/test").Page) => {
  const card = page.locator(".preview-card");
  await expect(card).toBeVisible();
  for (const summary of await card.locator("details > summary").all())
    await summary.click();
  return card;
};

test("a revision keeps odd values in every field through the pages of the editor", async ({
  page,
}) => {
  await createIdentity(page);
  const body = fullBody(true);
  const parent = await seedParent(page, body);
  expect(parent.admission).toBe("accepted");
  await page.goto(`/new/editor?revise=${encodeURIComponent(parent.id)}`);
  await expect(page.locator("main")).toContainText("the license, from");
  await page
    .locator("details")
    .filter({ has: page.locator(":scope > summary", { hasText: "Etymology" }) })
    .locator(":scope > summary")
    .click();
  await expect(page.locator("main")).toContainText(
    "Compound evidence: lojbo (spaces) + valsi (spaces) · score 0. Read-only.",
  );
  await typeRichText(
    page.getByRole("textbox", { name: "Definition text", exact: true }),
    "a word",
  );
  await saved(page);
  await page.reload();
  await expect(page.getByLabel("Headword")).toHaveValue("jbovla");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const card = await reviewCard(page);
  await expect(card).toContainText("lujvo (empty),   X , A, B, (spaces) · en", {
    useInnerText: false,
  });
  for (const text of [
    "→ (spaces) (ipa)",
    "/algorithm (spaces).",
    "/morphology (spaces).",
    "/scoring (spaces).",
    "Weighting (spaces); matching (spaces); transliteration (spaces); candidates (spaces); aggregation (spaces).",
  ])
    await expect(card).toContainText(text);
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
  const interpreted = await page.evaluate(
    async ({ corePath, body }) =>
      (await import(corePath)).interpretDefinition(body),
    { corePath, body: published.body },
  );
  expect(published.envelope.header.action.parents).toEqual([parent.id]);
  expect(interpreted).toEqual({
    ...body,
    text: [["a word"]],
    license: {
      expression: "CC0-1.0",
      url: "https://creativecommons.org/publicdomain/zero/1.0/",
      attribution: "",
    },
  });
  await page.goto("/word/jbovla?lang=en");
  await expect(page.locator("main .composition-line")).toContainText(
    "(spaces) + (spaces)",
  );
});

test("the preview of a revision shows every text that the record will hold", async ({
  page,
}) => {
  await createIdentity(page);
  const body = fullBody(false);
  const parent = await seedParent(page, body);
  await page.goto(`/new/editor?revise=${encodeURIComponent(parent.id)}`);
  await expect(page.getByLabel("Headword")).toHaveValue("jbovla");
  await page.getByRole("button", { name: "Review", exact: true }).click();
  const card = await reviewCard(page);
  // A word link with its own label names its word in the address of the link.
  const words = await card
    .locator('a[href^="/word/"]')
    .evaluateAll((links) => links.map((a) => a.getAttribute("href")));
  const shown = [await card.textContent(), ...words].join(" ");
  // The license is new. The names of the formats of a default and the language
  // of the definition itself are not separate facts for a reader.
  const missing = leaves(body, ["license", "legacy", "format", "mode"])
    .filter(([path]) => !/^\/word\/language|\/word\/language$/.test(path))
    .filter(
      ([, value]) => typeof value === "string" && !shown.includes(value.trim()),
    );
  expect(missing).toEqual([]);
  await expect(card).toContainText(`Revises ${parent.id}. License: CC0-1.0`);
  const addresses = card.locator(".signed-addresses");
  for (const name of ["algorithm", "morphology", "scoring"])
    await expect(addresses).toContainText(
      `https://Example.org:443/%7e/${name}`,
    );
});

test("the preview shows the role and arity of a frame without other details, and the claim as it is signed", async ({
  page,
}) => {
  await createIdentity(page);
  await putDraft(page, {
    spelling: "\u00e1lis",
    kind: "cmevla",
    text: [["a name"]],
    frameMode: "fixed",
    fixedZeroApproved: true,
    frameRole: "constructed-predicate",
    rafsiClaims: [{ rafsi: "lis", rationale: [] }],
  });
  await page.goto("/new/publish");
  const card = await reviewCard(page);
  await expect(card).toContainText("Frame: constructed-predicate, exactly 0.");
  await expect(card.getByRole("region", { name: "Rafsi claims" })).toContainText(
    "lis of alis",
  );
});

test("a moved or removed place of an open frame keeps its references, and a context frame offers no moves", async ({
  page,
}) => {
  await createIdentity(page);
  const place = (index: number, name: string) => ({
    index,
    description: [[name]],
    glosses: [],
    kind: "unspecified",
    hint: null,
    derivations: [],
    defaults: [],
    constraints: [],
  });
  const draft = {
    text: [[2, " after ", 1, " and ", 3]],
    numberingApproved: true,
    frameMode: "variadic",
    tail: { description: [["the rest"]], kind: "unspecified", hint: null },
    places: [place(1, "first"), place(2, "second"), place(3, "third")],
  };
  const signedBody = () =>
    page.evaluate(async () => {
      const { draftToBody } = await import(String("/src/model/draft.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { body, problems } = draftToBody(
        await new LocalStore().get("drafts", "current"),
      );
      return {
        text: body.text,
        places: body.frame.places.map((p: any) => [
          p.index,
          p.description[0][0],
        ]),
        problems: problems
          .filter((p: any) => p.blocking && p.field !== "numbering")
          .map((p: any) => p.message),
      };
    });
  await putDraft(page, draft);
  await page.goto("/new/editor");
  await page.getByRole("button", { name: "Move place 2 up" }).click();
  await expect.poll(signedBody).toEqual({
    text: [[1, " after ", 2, " and ", 3]],
    places: [
      [1, "second"],
      [2, "first"],
      [3, "third"],
    ],
    problems: [],
  });
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Remove place 1" }).click();
  await expect.poll(signedBody).toEqual({
    text: [["\u2460 after ", 1, " and ", 2]],
    places: [
      [1, "first"],
      [2, "third"],
    ],
    problems: [],
  });
  // A context frame keeps its own numbers. Another frame numbers them again.
  await putDraft(page, {
    ...draft,
    text: [[5, " after ", 2]],
    frameMode: "context",
    tail: null,
    places: [place(2, "second"), place(5, "fifth")],
  });
  await page.goto("/new/places");
  await expect(page.getByLabel("Place number 5", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Move place/ })).toHaveCount(0);
  await page.getByLabel("Number of places").selectOption("fixed");
  await expect.poll(signedBody).toEqual({
    text: [[2, " after ", 1]],
    places: [
      [1, "second"],
      [2, "fifth"],
    ],
    problems: [],
  });
});

test("a typed and cleared label or selma'o signs nothing, and an empty one of the parent stays until an edit", async ({
  page,
}) => {
  await createIdentity(page);
  const lists = () =>
    page.evaluate(async () => {
      const { draftToBody } = await import(String("/src/model/draft.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { body } = draftToBody(
        await new LocalStore().get("drafts", "current"),
      );
      return [body.classification.selmaho, body.labels];
    });
  await putDraft(page, { text: [["a word"]] });
  await page.goto("/new/editor");
  const selmaho = page.getByLabel("selma'o 1", { exact: true });
  const label = page.getByLabel("Label 1", { exact: true });
  await selmaho.fill("BY");
  await label.fill("test ");
  await expect.poll(lists).toEqual([["BY"], ["test"]]);
  await selmaho.fill("");
  await label.fill("");
  await expect.poll(lists).toEqual([[], []]);
  await expect(page.locator("main")).not.toContainText("From the original");

  const parent = await seedParent(page, {
    ...ISSUE_243_BODY,
    classification: { kind: "gismu", selmaho: ["", "A, B", " "] },
    labels: ["", "kept"],
  });
  await page.goto(`/new/editor?revise=${encodeURIComponent(parent.id)}`);
  await page.getByRole("button", { name: /^Keep my draft and/ }).click();
  await expect(page.getByLabel("selma'o 2", { exact: true })).toHaveValue(
    "A, B",
  );
  await saved(page);
  await page.reload();
  const row = (name: string) =>
    page.getByLabel(name, { exact: true }).locator("xpath=../..");
  await expect(row("selma'o 1")).toContainText("From the original");
  await expect(row("selma'o 2")).not.toContainText("From the original");
  await expect(row("Label 1")).toContainText("From the original");
  expect(await lists()).toEqual([
    ["", "A, B", " "],
    ["", "kept"],
  ]);
  await selmaho.fill("C");
  await expect(row("selma'o 1")).not.toContainText("From the original");
  await selmaho.fill("");
  await page.getByRole("button", { name: "Remove Label 1" }).click();
  await expect(label).toHaveValue("kept");
  await expect.poll(lists).toEqual([["A, B", " "], ["kept"]]);
});
