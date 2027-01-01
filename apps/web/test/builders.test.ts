import { typeRichText } from "./rich-helpers.ts";
import { test, expect, type Page } from "@playwright/test";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fixture, expectKindSpelling } from "./helpers.ts";
import type { RafsiInventoryClaim } from "../../../packages/core/src/index.ts";

function claimCheckboxName(spelling: string): RegExp {
  const escaped = spelling.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^cku is also claimed by ${escaped}\\s*\\. I keep this form\\.$`,
  );
}

async function downloadPackage(page: Page) {
  await page.goto("/preferences");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toHaveText(
    "The English search package is saved in this browser.",
  );
}
async function startDraft(page: Page, kind: "lujvo" | "gismu") {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/new/meaning");
  await page
    .getByRole("textbox", { name: "Meaning" })
    .fill("___ is a bookmark in book ___.");
  await page.getByRole("button", { name: "New word" }).click();
  await page.getByRole("heading", { name: "What kind of word?" }).waitFor();
  await page.getByRole("radio", { name: new RegExp(kind) }).check();
  await page
    .getByRole("button", {
      name: kind === "lujvo" ? "Build the lujvo" : "Make a gismu",
    })
    .click();
}
async function currentDraft(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return new LocalStore().get("drafts", "current");
  });
}

test("the lujvo builder offers long forms beside listed rafsi, recovers parts, honors locks, and needs acknowledgment of competing claims", async ({
  page,
}) => {
  const f = fixture();
  await downloadPackage(page);
  const competingWords = await page.evaluate(async (ownWord) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { savedInventory, savedPackages } = await import(
      String("/src/model/builders.ts")
    );
    const { inventory } = savedInventory(await savedPackages(new LocalStore()));
    return inventory.claims
      .filter(
        (claim: RafsiInventoryClaim) =>
          claim.rafsi === "cku" && claim.word !== ownWord,
      )
      .map((claim: RafsiInventoryClaim) => claim.spelling)
      .sort();
  }, f.words.cukta);
  await startDraft(page, "lujvo");
  await page.getByRole("radio", { name: "CLL rules" }).check();
  await expect(
    page.getByRole("heading", { name: "Build the lujvo" }),
  ).toBeVisible();
  await page.getByLabel("Add a part").fill("cukta");
  await expect(
    page.getByRole("list", { name: "Matching words" }),
  ).toContainText("rafsi cku");
  await page.getByRole("button", { name: "Add cukta", exact: true }).click();
  await page.getByLabel("Add a part").fill("sinxa");
  await page.getByRole("button", { name: "Add sinxa as entered" }).click();
  const result = page.getByRole("region", { name: "Result" });
  await expect(result).toContainText("ckusinxa");
  await expect(result).toContainText("Construction score 7917");
  await expect(result).toContainText("Recovered parts: cku + sinxa");
  // The spelling is absent: the package and the server both say so.
  await expect(result).toContainText(
    /Not in the local package of snapshot [0-9a-f]{12}…/,
  );
  await expect(result).toContainText(
    /The server lists no definition written for ckusinxa in this view, snapshot [0-9a-f]{12}…/,
  );
  // A specific source definition is the author's choice among the package's definitions.
  const exact = page.getByLabel("Exact definition of cukta");
  await expect(exact).toHaveValue("");
  const options = await exact
    .locator("option")
    .evaluateAll((nodes) => nodes.map((n) => (n as HTMLOptionElement).value));
  expect(options.length).toBeGreaterThan(2);
  const chosenDefinition = options[2];
  await exact.selectOption(chosenDefinition);
  // Every gismu row offers the stem and the whole gismu beside the listed claim.
  const cuktaRow = page.getByRole("group", { name: "Rafsi for cukta" });
  await expect(
    cuktaRow.getByRole("radio", { name: /^cukt stem/ }),
  ).toBeVisible();
  await expect(
    cuktaRow.getByRole("radio", { name: /^cukta last/ }),
  ).toBeVisible();
  await expect(
    cuktaRow.getByRole("radio", { name: "cku", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("region", { name: "Other forms" })).toContainText(
    "cukt + y + sinxa",
  );
  // A lock keeps the stem and the join stays separate from the chosen form.
  await cuktaRow.getByRole("radio", { name: /^cukt stem/ }).check();
  await expect(result).toContainText("cuktysinxa");
  await expect(result).toContainText("Recovered parts: cukt + y + sinxa");
  // A lock in an impossible position is explained instead of silently dropped.
  await cuktaRow.getByRole("radio", { name: /^cukta last/ }).check();
  await expect(result).toContainText("cannot stand in position 1");
  await expect(
    page.getByRole("button", { name: /^Use /, exact: false }).last(),
  ).toBeDisabled();
  await cuktaRow.getByRole("radio", { name: "automatic" }).check();
  // A rafsi entered by hand that another word claims needs acknowledgment.
  await page.getByLabel("Other rafsi you know").nth(1).fill("cku");
  await page.getByLabel("Other rafsi you know").nth(1).press("Tab");
  await expect(result).toContainText("Competing claims");
  await expect(result).toContainText("cku is also claimed by cukta");
  const primary = page.locator("button.btn-primary");
  await expect(primary).toHaveText("Use ckucku");
  await expect(primary).toBeDisabled();
  for (const box of await result.getByRole("checkbox").all()) await box.check();
  await expect(primary).toBeEnabled();
  // Choose the listed alternative instead and continue.
  await page.getByRole("button", { name: "Use ckusinxa" }).click();
  await expect(primary).toHaveText("Use ckusinxa");
  // The hand-entered cku claim of sinxa is unused here. Earlier tests in the
  // same run can publish other words that claim cku, and each of those
  // package claims needs its own acknowledgment for this form.
  const boxes = await result.getByRole("checkbox").all();
  await expect(result.getByRole("checkbox")).toHaveCount(competingWords.length);
  for (const word of competingWords)
    await expect(
      result.getByRole("checkbox", {
        name: claimCheckboxName(word),
      }),
    ).toBeVisible();
  await expect(
    result.getByRole("checkbox", {
      name: claimCheckboxName("cukta"),
    }),
  ).toHaveCount(0);
  if (boxes.length) await expect(primary).toBeDisabled();
  for (const box of boxes) await box.check();
  await expect(primary).toBeEnabled();
  await primary.click();
  await expect(page).toHaveURL(/\/new\/places$/);
  const draft = await currentDraft(page);
  expect(draft.spelling).toBe("ckusinxa");
  expect(
    draft.compound.components.map((c: { rafsi: string }) => c.rafsi),
  ).toEqual(["cku", "sinxa"]);
  expect(draft.compound.score).toBe(7917);
  expect(draft.compound.morphology.version).toBe("2");
  expect(
    draft.compound.components.map(
      (c: { definition: string | null }) => c.definition,
    ),
  ).toEqual([chosenDefinition, null]);
  expect(draft.evidenceForm).toBe("ckusinxa");
  // The builder state survives a reload.
  await page.goto("/new/lujvo");
  await expect(page.getByRole("region", { name: "Result" })).toContainText(
    "ckusinxa",
  );
  // The evidence describes one exact form. Another spelling blocks publication until the form is built again.
  await page.goto("/new/editor");
  await page.getByLabel("Headword").fill("ckusinxe");
  await expect(page.locator("main").getByRole("status").last()).toHaveText(
    "Saved in this browser",
  );
  await page.goto("/new/publish");
  await expect(page.locator("main")).toContainText(
    'The compound evidence describes "ckusinxa", not "ckusinxe". Build the form again, or remove the evidence.',
  );
  await expect(
    page.locator("aside").getByRole("button", { name: "Publish", exact: true }),
  ).toBeDisabled();
});

test("the lujvo builder says when a spelling is taken in the local package and on the server", async ({
  page,
}) => {
  await downloadPackage(page);
  await startDraft(page, "lujvo");
  await page.getByLabel("Add a part").fill("cukta");
  await page.getByRole("button", { name: "Add cukta", exact: true }).click();
  await page.getByLabel("Add a part").fill("sorcu");
  await page.getByRole("button", { name: "Add sorcu as entered" }).click();
  await page.getByLabel("Other rafsi you know").nth(1).fill("sro");
  await page.getByLabel("Other rafsi you know").nth(1).press("Tab");
  const result = page.getByRole("region", { name: "Result" });
  await expect(result).toContainText("Recovered parts: cku + sro");
  await expect(result).toContainText(
    /Taken: ckusro is defined in the local package of snapshot [0-9a-f]{12}…/,
  );
  await expect(result).toContainText(
    /The server defines ckusro in snapshot [0-9a-f]{12}…/,
  );
});

test("the extended profile joins whole-word parts that CLL rules reject", async ({
  page,
}) => {
  await startDraft(page, "lujvo");
  await page.getByRole("radio", { name: "CLL rules" }).check();
  await page.getByLabel("Add a part").fill("fulta");
  await page.getByRole("button", { name: "Add fulta as entered" }).click();
  await page.getByLabel("Add a part").fill("ismu");
  await page.getByRole("button", { name: "Add ismu as entered" }).click();
  const result = page.getByRole("region", { name: "Result" });
  await expect(result).toContainText("No valid lujvo comes from these parts");
  await expect(
    page
      .getByText(/usable as a long form only under the extended profile/)
      .first(),
  ).toBeVisible();
  await page.getByRole("radio", { name: "Extended: whole-word parts" }).check();
  await expect(result).toContainText("fulty'ismu");
  await expect(result).toContainText("under the extended scorer");
  await expect(result).toContainText("Recovered parts: fult + y' + ismu");
  // Without a package, availability is unknown and says so. The server still answers.
  await expect(result).toContainText(
    "Availability is unknown because there is no usable local package.",
  );
  await expect(result).toContainText(
    /The server lists no definition written for fulty'ismu in this view(, snapshot [0-9a-f]{12}…)?\./,
  );
  // With the rafsi claim ful, the builder makes fuly'ismu. The pinned jbotci
  // lineage reads it back as ful, y', ismu (packages/morphology/evidence/word-parses.json).
  await page.getByLabel("Other rafsi you know").nth(0).fill("ful");
  await page.getByLabel("Other rafsi you know").nth(0).press("Tab");
  await expect(result).toContainText("fuly'ismu");
  await expect(result).toContainText("Recovered parts: ful + y' + ismu");
  // A whole-word core that no reference reads as one lujvo is rejected, not offered.
  await page.getByRole("button", { name: "Remove fulta" }).click();
  await page.getByLabel("Add a part").fill("leksiko");
  await page.getByRole("button", { name: "Add leksiko as entered" }).click();
  await page.getByRole("button", { name: "Move leksiko up" }).click();
  await expect(result).toContainText("No valid lujvo comes from these parts");
  await expect(result).toContainText(
    "leksiko'yismu: The selected profile does not read this form as one lujvo.",
  );
});

test("the gismu generator scores exactly, shares ranks, lists conflicts, and records the run", async ({
  page,
}) => {
  const f = fixture();
  await downloadPackage(page);
  await startDraft(page, "gismu");
  await expect(
    page.getByRole("heading", { name: "Make a gismu" }),
  ).toBeVisible();
  await expect(
    page.getByText(/updated six-language table of CLL chapter 4.14/),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "https://lojban.github.io/cll/4/14/" }),
  ).toBeVisible();
  await expect(
    page.getByText("Fill in every scoring input before the generator runs."),
  ).toBeVisible();
  const inputs: Record<string, string> = {
    "Mandarin Chinese": "moku",
    Hindi: "kukurmutta",
    English: "macrum",
    Spanish: "ongo",
    Russian: "grip",
    Arabic: "futr",
  };
  for (const [name, value] of Object.entries(inputs))
    await page.getByLabel(`Scoring letters for ${name}`).fill(value);
  await expect(
    page.getByText(/10944 candidate forms were scored completely/),
  ).toBeVisible();
  const candidates = page.getByRole("region", { name: "Candidates" });
  await expect(candidates).toContainText("mokru");
  // Equal exact scores share a rank, and the next lower score follows the tied group.
  const rows = await candidates.locator("tbody tr").evaluateAll((rows) =>
    rows.map((r) => ({
      rank: Number(r.children[0].textContent),
      score: (r.children[2] as HTMLElement).title,
    })),
  );
  const byScore = new Map<string, number[]>();
  for (const { rank, score } of rows)
    byScore.set(score, [...(byScore.get(score) ?? []), rank]);
  const tied = [...byScore.entries()].find(([, ranks]) => ranks.length > 1);
  expect(tied, "a tied pair of distinct forms").toBeDefined();
  expect(new Set(tied![1]).size).toBe(1);
  for (const ranks of byScore.values()) expect(new Set(ranks).size).toBe(1);
  const fraction = (value: string) => {
    const [n, d] = value.split("/").map(Number);
    return n / d;
  };
  const after = rows.find(
    (r) => fraction(r.score) < fraction(tied![0]) && r.rank > tied![1][0],
  );
  expect(after, "a lower score after the tied group").toBeDefined();
  expect(after!.rank).toBe(tied![1][0] + tied![1].length);
  // A typed form that repeats an existing gismu is scored under the run.
  // Before its row is chosen, its conflicts already block the primary action.
  await page.getByLabel("Type a form yourself").fill("cukta");
  await expect(candidates).toContainText("identical to cukta");
  const primary = page.locator("button.btn-primary");
  await expect(primary).toHaveText("Use cukta");
  await expect(primary).toBeDisabled();
  await expect(primary).toHaveAttribute(
    "title",
    "Acknowledge every known conflict first, or choose another form.",
  );
  await page.getByRole("button", { name: "Choose monku" }).click();
  await expect(primary).toHaveText("Use monku");
  await expect(primary).toBeEnabled();
  const selected = page.getByRole("region", { name: "Selected form" });
  await expect(selected).toContainText("exactly 4477/10000");
  await expect(selected).toContainText("rank 6 of 10944");
  await expect(selected).toContainText("4 of 4 letters recognized");
  await expect(selected).toContainText("Possible short rafsi: mo'u, mok, mon");
  // A manual form that repeats an existing gismu lists the identical conflict and needs acknowledgment.
  // Choosing the manual row keeps the same conflicts and the same acknowledgment rule.
  await page.getByRole("button", { name: "Choose cukta" }).click();
  await expect(selected).toContainText("identical to cukta");
  await expect(selected).toContainText("cku is claimed by cukta");
  await expect(primary).toHaveText("Use cukta");
  await expect(primary).toBeDisabled();
  await selected.getByRole("checkbox").check();
  await expect(primary).toBeEnabled();
  await expect(
    page.getByLabel("Why this form", { exact: true }),
  ).toHaveAttribute("contenteditable", "true");
  await typeRichText(
    page.getByLabel("Why this form", { exact: true }),
    "Only a test.",
  );
  await primary.click();
  await expect(page).toHaveURL(/\/new\/places$/);
  const draft = await currentDraft(page);
  expect(draft.spelling).toBe("cukta");
  expect(draft.formation.method).toBe("algorithmic");
  expect(draft.formation.weights_profile.name).toBe("CLL 1995");
  expect(draft.formation.algorithm.parameters.weighting).toBe(
    "normalize-positive-sum-v1",
  );
  expect(draft.formation.sources).toHaveLength(6);
  expect(draft.formation.sources[0].weight).toEqual({
    numerator: 347,
    denominator: 1000,
  });
  expect(draft.formation.sources[2].weight).toEqual({
    numerator: 4,
    denominator: 25,
  });
  expect(draft.formation.conflicts).toEqual([
    {
      word: f.words.cukta,
      rule: "identical",
      snapshot: expect.stringMatching(/^sha256:/),
    },
  ]);
  expect(typeof draft.formation.selected_rank).toBe("number");
  expect(draft.formation.candidates.length).toBeGreaterThan(0);
  expect(draft.formation.selection_reason).toEqual([["Only a test."]]);
});

test("a custom profile needs a positive weight and an unfinished row never gets an invented value", async ({
  page,
}) => {
  await startDraft(page, "gismu");
  await page.getByLabel("Weights").selectOption("custom");
  await page.getByRole("button", { name: "Add a language" }).click();
  await page.getByLabel("Language tag of row 7").fill("deu");
  await page.getByLabel("Weight numerator of row 7").fill("0");
  await page.getByLabel("Weight numerator of row 7").press("Tab");
  await expect(
    page.getByText("Fill in every scoring input before the generator runs."),
  ).toBeVisible();
  for (let row = 1; row <= 6; row++) {
    await page
      .getByRole("button", { name: /^Remove (the .+ )?source row \d+$/ })
      .first()
      .click();
  }
  // Without a completed run, a typed form has unknown conflicts and cannot be used from here.
  await page.getByLabel("Type a form yourself").fill("pilta");
  const manualNote = page.getByText(
    "The manual form is checked for conflicts under the run. Complete the source rows so the run can score it, or use Enter without generation.",
  );
  await expect(manualNote).toBeVisible();
  await expect(page.locator("button.btn-primary")).toHaveText("Use pilta");
  await expect(page.locator("button.btn-primary")).toBeDisabled();
  await page.getByLabel("Type a form yourself").fill("");
  await page.getByLabel("Scoring letters for deu").fill("pilts");
  await expect(
    page.getByText(/At least one language weight must be positive/),
  ).toBeVisible();
  await page.getByLabel("Weight numerator of row 1").fill("3");
  await page.getByLabel("Weight numerator of row 1").press("Tab");
  await expect(
    page.getByText(/candidate forms were scored completely/),
  ).toBeVisible();
  await page
    .getByRole("button", { name: /^Choose / })
    .first()
    .click();
  await expect(
    page.getByRole("region", { name: "Selected form" }),
  ).toContainText("0.800 of 1.000");
});

for (const measure of ["recognition work", "build recognition work"]) {
  test(`the wizard limits lock advice to shared build work for ${measure} from TypeScript`, async ({
    page,
  }) => {
    const originalPath = fileURLToPath(
      new URL("../../../packages/morphology/src/index.ts", import.meta.url),
    );
    const runtimePaths = new Set([
      `/@fs${originalPath}`,
      `/@fs${realpathSync(originalPath)}`,
      "/packages/morphology/src/index.ts",
    ]);
    let interceptions = 0;
    let replacements = 0;
    await page.route(
      (url) =>
        url.pathname.endsWith("/packages/morphology/src/index.ts") &&
        runtimePaths.has(url.pathname),
      async (route) => {
        const response = await route.fetch();
        const failure = JSON.stringify({
          kind: "resource-limit",
          measure,
          value: 50001,
          limit: 50000,
        });
        interceptions++;
        const original = await response.text();
        const marker = "function buildLujvo(request) {";
        expect(original).toContain(marker);
        const errorModule = new URL("./errors.ts", route.request().url())
          .pathname;
        const body =
          `import { BuilderError as ForcedBuilderError } from ${JSON.stringify(errorModule)};\n` +
          original.replace(
            marker,
            `${marker} throw new ForcedBuilderError(${failure});`,
          );
        expect(body).not.toBe(original);
        replacements++;
        await route.fulfill({ response, body });
      },
    );
    await startDraft(page, "lujvo");
    expect(interceptions).toBeGreaterThan(0);
    expect(replacements).toBe(interceptions);
    for (const spelling of ["bangu", "sinxa"]) {
      await page.getByLabel("Add a part").fill(spelling);
      await page
        .getByRole("button", { name: `Add ${spelling} as entered` })
        .click();
    }
    const result = page.getByRole("region", { name: "Result" });
    await expect(result).toContainText(
      `The builder stopped: ${measure} is 50001, above the limit of 50000.`,
    );
    if (measure === "build recognition work")
      await expect(result).toContainText("Lock a component form.");
    else await expect(result).not.toContainText("Lock a component form");
    await expect(result).not.toContainText("fewer results");
  });
}

for (const profile of ["cll", "extended"]) {
  test(`an exhausted whole-word lock stays visible under ${profile}`, async ({
    page,
  }) => {
    await startDraft(page, "lujvo");
    const spelling = "tca".repeat(40);
    await page.evaluate(
      async ({ spelling, profile }) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const store = new LocalStore();
        const draft: any = await store.get("drafts", "current");
        draft.lujvo = {
          profile,
          selected: null,
          acknowledged: [],
          components: [
            {
              id: "long",
              spelling,
              kind: "lujvo",
              definition: null,
              gloss: "",
              claims: [{ rafsi: "bau", pair: "pair-bau" }],
              locked: spelling,
            },
            {
              id: "short",
              spelling: "sinxa",
              kind: "gismu",
              definition: null,
              gloss: "",
              claims: [{ rafsi: "sni", pair: "pair-sni" }],
              locked: "sni",
            },
          ],
        };
        await store.put("drafts", "current", draft);
      },
      { spelling, profile },
    );
    await page.reload();
    const row = page.getByRole("group", { name: `Rafsi for ${spelling}` });
    const locked = row.getByRole("radio", { name: spelling, exact: true });
    await expect(locked).toBeChecked();
    await expect(locked.locator("..")).toHaveAttribute(
      "title",
      /Candidates use the listed rafsi until recognition finishes/,
    );
    await expect(page.locator("main")).toContainText(
      profile === "cll"
        ? "The whole-word lock is invalid under the CLL profile."
        : "The whole-word lock waits for complete recognition.",
    );
    await expect(page.getByRole("region", { name: "Result" })).toContainText(
      "bausni",
    );
    await expect(
      row.getByRole("radio", { name: "automatic", exact: true }),
    ).not.toBeChecked();
  });
}

test("single-word recognition gives no component-lock or result-count advice", async ({
  page,
}) => {
  await startDraft(page, "lujvo");
  await page.getByRole("radio", { name: "CLL rules", exact: true }).check();
  await page.getByLabel("Add a part").fill("tca".repeat(40));
  const matches = page.getByRole("list", { name: "Matching words" });
  await expect(matches).toContainText(
    "recognition work is 50001, above the limit of 50000.",
  );
  await expect(matches).not.toContainText("Lock a component form");
  await expect(matches).not.toContainText("fewer results");
});

test("source row actions name their language and follow a custom language edit", async ({
  page,
}) => {
  await startDraft(page, "gismu");
  await expect(
    page.getByRole("button", {
      name: "Remove the Mandarin Chinese source row 1",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByLabel("Weights", { exact: true }).selectOption("custom");
  await page.getByLabel("Language tag of row 1", { exact: true }).fill("deu");
  await page.getByLabel("Language tag of row 1", { exact: true }).press("Tab");
  await expect(
    page.getByRole("button", {
      name: "Add an alternative word for deu",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Edit source notes for deu",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Remove the deu source row 1", exact: true })
    .click();
  await expect(
    page.getByLabel("Native word for deu", { exact: true }),
  ).toHaveCount(0);
});

test("source Remove names stay unique for alternatives and empty language rows", async ({
  page,
}) => {
  await startDraft(page, "gismu");
  await page
    .getByRole("button", {
      name: "Add an alternative word for Mandarin Chinese",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("button", {
      name: "Remove the Mandarin Chinese source row 1",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Remove the Mandarin Chinese source row 2",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByLabel("Weights", { exact: true }).selectOption("custom");
  await page
    .getByRole("button", { name: "Add a language", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Add a language", exact: true })
    .click();
  const languages = page.getByRole("textbox", {
    name: /^Language tag of row /,
  });
  const count = await languages.count();
  await expect(
    page.getByRole("button", {
      name: `Remove source row ${count - 1}`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: `Remove source row ${count}`,
      exact: true,
    }),
  ).toBeVisible();
  await languages.last().fill("deu");
  await languages.last().press("Tab");
  await expect(
    page.getByRole("button", {
      name: `Remove the deu source row ${count}`,
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("button", {
      name: `Remove source row ${count - 1}`,
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("button", {
      name: `Remove the deu source row ${count - 1}`,
      exact: true,
    }),
  ).toBeVisible();
  const names = await page
    .locator("[data-source-remove]")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label")),
    );
  expect(names.every((name) => name && name.trim())).toBe(true);
  expect(new Set(names).size).toBe(names.length);
});

test("the component picker shows fu'ivla and stores fuhivla", async ({
  page,
}) => {
  await downloadPackage(page);
  await startDraft(page, "lujvo");
  await page.getByLabel("Add a part").fill("leksiko");
  const matches = page.getByRole("list", { name: "Matching words" });
  await expect(matches).toContainText("fu'ivla, not in the local package");
  await expectKindSpelling(page);
  await matches
    .getByRole("button", { name: "Add leksiko as entered", exact: true })
    .click();
  const components = page.getByRole("list", {
    name: "Components",
    exact: true,
  });
  await expect(components).toContainText("fu'ivla");
  await expectKindSpelling(page);
  await expect
    .poll(async () => (await currentDraft(page)).lujvo.components[0]?.kind)
    .toBe("fuhivla");
});
