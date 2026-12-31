import { randomBytes } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  rafsiPairId,
  signHeader,
  wordId,
} from "../../../packages/core/src/index.ts";
import {
  definitionPath,
  deliver,
  openInApp,
  saved,
  settled,
  Signatory,
  signIn,
  startCore,
  wordAnswer,
  type Signed,
} from "./retire-rig.ts";
import {
  createIdentity,
  createSuccessor,
  tickHandoverApprovals,
} from "./helpers.ts";
import { typeRichText } from "./rich-helpers.ts";

/** The words of the specification, each used once for a record. */
const EXCLUDED =
  "This record falls outside the history kept after a key transfer or a compromise notice.";
const DEFINITION =
  "You can still read this definition and its reviews. It has no rank.";
const CLAIM =
  "You can still read this claim. It does not count toward the rafsi assignment.";
const CONVERSION =
  "The source definition has no rank, so this conversion has no rank.";
const MISSING = "The body of this record is unavailable.";
const PENDING =
  "The server needs more records to decide which history to keep.";
const IGNORED =
  "This notice took effect. It skipped the listed IDs because they do not belong to the history leading to this notice.";
const NOTHING_KEPT = "No record from this key keeps its authority.";
const SELF = "Choose a different key. A key cannot take over from itself.";
/** What the page of a key says about its state after a notice. */
const HAS_NOTICE = "This key has a compromise notice.";
const NONE_WRITTEN = "The server lists no definition written for this word in this view";
const LISTS_NONE = "The server lists no definition of this word in this view";

test.use({ actionTimeout: 30_000 });
test.beforeAll(startCore);

/** Both browsers share one server, so each has its own words. */
const spellingFor = (chromium: string, firefox: string) =>
  test.info().project.name === "chromium" ? chromium : firefox;
const jbo = (spelling: string) => ({ language: "jbo" as const, spelling });
const idOf = (event: Signed) => event.envelope.id;
const rafsiOf = (spelling: string) => spelling.slice(0, 3);

/** A definition with two places, so that a place conversion of it exists. */
function define(
  who: Signatory,
  spelling: string,
  text: string,
  parents: string[] = [],
) {
  const place = (index: number) => ({
    index,
    glosses: [],
    description: [[`Place ${index}.`]],
    type_hints: [],
    defaults: [],
    constraints: [],
    derivation: [],
  });
  return who.sign(
    {
      kind: "definition.publish",
      word: wordId(jbo(spelling)),
      language: "en",
      parents,
      origin: "native",
    },
    {
      word: jbo(spelling),
      language: "en",
      text: [[1, ` ${text} `, 2]],
      frame: {
        role: "predicate",
        arity: { mode: "fixed", count: 2 },
        places: [place(1), place(2)],
        tail: null,
        constraints: [],
      },
      operands: [],
      glosses: [],
      notes: [],
      etymology: { text: [], formation: null, compound: null },
      examples: [],
      classification: { kind: "gismu", selmaho: [] },
      labels: [],
      sources: [],
      license: {
        expression: "CC0-1.0",
        url: "https://creativecommons.org/publicdomain/zero/1.0/",
        attribution: "",
      },
      legacy: null,
    },
  );
}
const claimFor = (who: Signatory, spelling: string) => {
  const word = wordId(jbo(spelling));
  const rafsi = rafsiOf(spelling);
  return who.sign(
    {
      kind: "rafsi.publish",
      word,
      assignment: rafsiPairId(word, rafsi),
      origin: "native",
    },
    { word: jbo(spelling), rafsi, rationale: [], sources: [], legacy: null },
  );
};
const vote = (who: Signatory, target: string, value: string) =>
  who.sign({ kind: "judgment.set", target, value });
const notice = (who: Signatory, safe: Signed[] = []) =>
  who.sign({ kind: "identity.compromise", safe: safe.map(idOf).sort() });

const main = (page: Page) => page.locator("#main");
/** The page says `lines` in one note, and says each of them only once. */
async function says(scope: Locator, ...lines: string[]) {
  const note = scope.locator(".cutoff-note");
  await expect(note).toHaveCount(1);
  await expect(note.locator("p")).toHaveText(lines.join(" "));
}
const silent = (scope: Locator) =>
  expect(scope.locator(".cutoff-note")).toHaveCount(0);
const received = (page: Page) =>
  expect(main(page).getByText(/^This server: admission /)).toBeVisible();
const recordRow = (page: Page, id: string) =>
  page
    .locator(".excluded-record")
    .filter({ has: page.locator(`a[href="${definitionPath(id)}"]`) });
const activityRow = (page: Page, id: string) =>
  page
    .getByRole("list", { name: "Recent activity" })
    .locator("li.row")
    .filter({ has: page.locator(`a[href="${definitionPath(id)}"]`) });
const noOverflow = (page: Page) =>
  expect
    .poll(() =>
      page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      ),
    )
    .toBeLessThanOrEqual(0);

test("C1: a word whose records are all cut off still shows them, and each page of a record says why", async ({
  page,
}) => {
  const spelling = spellingFor("zongu", "zengu");
  const [author, reviewer, claimant] = [
    new Signatory(),
    new Signatory(),
    new Signatory(),
  ];
  const definition = define(author, spelling, "is a test of");
  const claim = claimFor(claimant, spelling);
  await deliver(
    page,
    definition,
    claim,
    vote(reviewer, idOf(definition), "bless"),
  );
  await page.goto(`/word/${spelling}`);
  await expect(page.locator("article.definition")).toHaveCount(1);
  await silent(main(page));
  const cutoff = notice(author);
  await deliver(page, cutoff, notice(claimant));
  const answer = await wordAnswer(page, spelling);
  expect(answer.definitions).toEqual([]);
  expect(answer.rafsi).toEqual([]);
  expect(answer.outside_retained_history).toEqual({
    definitions: [idOf(definition)],
    rafsi: [idOf(claim)],
  });

  for (const width of [1100, 390, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/word/${spelling}`);
    await expect(
      page.getByRole("heading", { name: "Records that do not count" }),
    ).toBeVisible();
    await expect(page.locator(".excluded-record")).toHaveCount(2);
    await says(recordRow(page, idOf(definition)), EXCLUDED, DEFINITION);
    await says(recordRow(page, idOf(claim)), EXCLUDED, CLAIM);
    await expect(recordRow(page, idOf(definition))).toContainText(
      "is a test of",
    );
    await expect(main(page)).not.toContainText(LISTS_NONE);
    await expect(main(page)).not.toContainText("Ranking is unavailable");
    await expect(main(page)).not.toContainText("outside_retained_history");
    await noOverflow(page);
  }
  // A link that names only the word ID takes the spelling from the record.
  await page.goto(`/word/${encodeURIComponent(wordId(jbo(spelling)))}`);
  await expect(
    page.getByRole("heading", { level: 1, name: spelling, exact: true }),
  ).toBeVisible();
  await page.goto(`/word/${spelling}?conversion=se`);
  await says(recordRow(page, idOf(definition)), EXCLUDED, CONVERSION);
  await says(recordRow(page, idOf(claim)), EXCLUDED, CLAIM);

  await recordRow(page, idOf(definition)).getByRole("link").click();
  await received(page);
  await says(main(page), EXCLUDED, DEFINITION);
  await says(page.locator("article.definition"), EXCLUDED, DEFINITION);
  await expect(main(page)).toContainText("is a test of");
  await expect(main(page)).not.toContainText("not among the definitions");
  await expect(main(page)).not.toContainText("outside_retained_history");
  await noOverflow(page);
  await page.getByText("Reason codes", { exact: true }).click();
  await expect(main(page)).toContainText("outside_retained_history");
  await page.goto(definitionPath(idOf(claim)));
  await received(page);
  await says(main(page), EXCLUDED, CLAIM);

  await page.goto(`/identity/${encodeURIComponent(author.id)}`);
  await says(activityRow(page, idOf(definition)), EXCLUDED, DEFINITION);
  await expect(
    activityRow(page, idOf(cutoff)).locator(".cutoff-note"),
  ).toHaveCount(0);
  await noOverflow(page);
  await page.goto(`/identity/${encodeURIComponent(reviewer.id)}`);
  await expect(
    page.getByRole("list", { name: "Recent activity" }).locator("li.row"),
  ).toHaveCount(1);
  await silent(main(page));
});

test("C1: a word with another definition and claim keeps them, and lists the cut-off records apart", async ({
  page,
}) => {
  const spelling = spellingFor("vundo", "vindo");
  const rafsi = rafsiOf(spelling);
  const [author, other] = [new Signatory(), new Signatory()];
  const definition = define(author, spelling, "is the old text of");
  const claim = claimFor(author, spelling);
  const kept = define(other, spelling, "is the new text of", [
    idOf(definition),
  ]);
  const keptClaim = claimFor(other, spelling);
  await deliver(page, definition, claim, kept, keptClaim, notice(author));
  await page.goto(`/word/${spelling}`);
  await expect(page.locator("article.definition")).toHaveCount(1);
  await expect(page.locator("article.definition")).toContainText("new text");
  await silent(page.locator("article.definition"));
  await expect(main(page)).toContainText("1 claim");
  await expect(main(page)).not.toContainText("2 claims");
  await says(recordRow(page, idOf(definition)), EXCLUDED, DEFINITION);
  await says(recordRow(page, idOf(claim)), EXCLUDED, CLAIM);
  // The section stands after the definitions that count.
  expect(
    await page.evaluate(
      () =>
        document
          .querySelector("article.definition")!
          .compareDocumentPosition(
            document.querySelector(".excluded-records")!,
          ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBeTruthy();
  // The history of the new text links its source and says that it is cut off.
  await page
    .locator("article.definition summary")
    .filter({ hasText: "History" })
    .click();
  await expect(
    page.locator("article.definition").getByText(EXCLUDED, { exact: true }),
  ).toBeVisible();

  await page.goto(definitionPath(idOf(kept)));
  await received(page);
  await silent(main(page));
  await page.goto(
    `/rafsi-pair/${encodeURIComponent(rafsiPairId(wordId(jbo(spelling)), rafsi))}`,
  );
  await expect(main(page)).toContainText("1 claim");
  await says(recordRow(page, idOf(claim)), EXCLUDED, CLAIM);
});

test("C1: a transfer cuts off another branch and keeps its own history", async ({
  page,
}) => {
  const spelling = spellingFor("fonku", "fenku");
  const [author, successor] = [new Signatory(), new Signatory()];
  const kept = define(author, spelling, "is kept by");
  author.heads = [];
  const branch = define(author, spelling, "is on a branch of");
  author.heads = [idOf(kept)];
  await deliver(page, kept, branch, ...author.handOver(successor));
  await page.goto(`/word/${spelling}`);
  await expect(page.locator("article.definition")).toContainText("is kept by");
  await expect(page.locator(".excluded-record")).toHaveCount(1);
  await says(recordRow(page, idOf(branch)), EXCLUDED, DEFINITION);
  await page.goto(definitionPath(idOf(kept)));
  await received(page);
  await silent(main(page));
  await page.goto(definitionPath(idOf(branch)));
  await received(page);
  await says(main(page), EXCLUDED, DEFINITION);
});

test("C1: a missing body is named as missing, and nothing promises that a person can read it", async ({
  page,
}) => {
  const spelling = spellingFor("xungo", "xongo");
  const author = new Signatory();
  const definition = define(author, spelling, "is not stored for");
  await deliver(page, { ...definition, body: null }, notice(author));
  await page.goto(`/word/${spelling}`);
  await says(recordRow(page, idOf(definition)), EXCLUDED, MISSING);
  await page.goto(definitionPath(idOf(definition)));
  await received(page);
  await says(main(page), EXCLUDED, MISSING);
  await page.goto(`/identity/${encodeURIComponent(author.id)}`);
  await says(activityRow(page, idOf(definition)), EXCLUDED, MISSING);
});

test("a failed read never looks like a cutoff, and a cutoff survives a failed read without a promise", async ({
  page,
}) => {
  const spelling = spellingFor("rondu", "rendu");
  const [author, other] = [new Signatory(), new Signatory()];
  const definition = define(author, spelling, "cannot be loaded for");
  const kept = define(other, spelling, "counts for");
  await deliver(page, definition, kept, notice(author));
  const recordOf = (event: Signed) =>
    new RegExp(`/api/v1/events/${idOf(event).replace(":", "(?::|%3A)")}`);

  await page.route(recordOf(definition), (route) =>
    route.fulfill({ status: 500, json: { code: "internal", error: "No." } }),
  );
  await page.goto(`/word/${spelling}`);
  await expect(page.locator("article.definition")).toContainText("counts for");
  const row = recordRow(page, idOf(definition));
  await expect(row).toContainText("Could not load this record.");
  await says(row, EXCLUDED);
  await page.unroute(recordOf(definition));

  await page.route(recordOf(kept), (route) =>
    route.fulfill({ status: 500, json: { code: "internal", error: "No." } }),
  );
  await page.goto(`/word/${spelling}`);
  await expect(main(page)).toContainText("Could not load this definition.");
  await expect(page.locator(".excluded-record")).toHaveCount(1);
  await says(row, EXCLUDED, DEFINITION);
  await page.unroute(recordOf(kept));

  // Neither answer about the cutoff arrives, so the page claims none.
  await page.route(/\/api\/v1\/(?:words|receipts)\//, (route) =>
    route.fulfill({ status: 500, json: { code: "internal", error: "No." } }),
  );
  await page.goto(definitionPath(idOf(definition)));
  await expect(main(page)).toContainText("cannot be loaded for");
  await expect(page.locator("article.definition")).toBeVisible();
  await silent(main(page));
  await page.unroute(/\/api\/v1\/(?:words|receipts)\//);

  // A receipt for another snapshot does not explain the word answer.
  await page.route(/\/api\/v1\/words\//, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({
      response,
      json: {
        ...json,
        outside_retained_history: { definitions: [], rafsi: [] },
      },
    });
  });
  await page.route("**/api/v1/receipts/**", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: {
        ...(await response.json()),
        snapshot: "sha256:" + "0".repeat(64),
      },
    });
  });
  await page.goto(definitionPath(idOf(definition)));
  await received(page);
  await silent(main(page));
});

test("C4: a notice lists the IDs that it skipped, and says when nothing keeps its authority", async ({
  page,
}) => {
  const spelling = spellingFor("lonki", "lenki");
  const [author, some, none] = [
    new Signatory(),
    new Signatory(),
    new Signatory(),
  ];
  const definition = define(author, spelling, "is voted on by");
  const kept = vote(some, idOf(definition), "bless");
  const clear = vote(some, idOf(definition), "clear");
  const partly = notice(some, [kept, definition]);
  const lost = vote(none, idOf(definition), "bless");
  const empty = notice(none, [definition]);
  await deliver(page, definition, kept, clear, partly, lost, empty);

  for (const [who, event, lines] of [
    [some, partly, [IGNORED]],
    [none, empty, [IGNORED, NOTHING_KEPT]],
  ] as [Signatory, Signed, string[]][]) {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(definitionPath(idOf(event)));
    await received(page);
    await says(main(page), ...lines);
    const skipped = main(page).getByRole("list", { name: "Skipped IDs" });
    await expect(skipped.getByRole("listitem")).toHaveText([idOf(definition)]);
    await noOverflow(page);
    await page.goto(`/identity/${encodeURIComponent(who.id)}`);
    const row = page
      .getByRole("list", { name: "Recent activity" })
      .locator("li.row")
      .filter({ has: page.getByRole("list", { name: "Skipped IDs" }) });
    await says(row, ...lines);
    await noOverflow(page);
  }
  for (const [event, lines] of [
    [clear, [EXCLUDED]],
    [lost, [EXCLUDED]],
  ] as [Signed, string[]][]) {
    await page.goto(definitionPath(idOf(event)));
    await received(page);
    await says(main(page), ...lines);
  }
  await page.goto(definitionPath(idOf(kept)));
  await received(page);
  await silent(main(page));
});

for (const keeps of ["the view", "nothing"] as const)
  test(`C7: records wait while the notice misses a record, and a notice that keeps ${keeps} then decides`, async ({
    page,
  }) => {
    const spelling =
      keeps === "nothing"
        ? spellingFor("pongi", "pengi")
        : spellingFor("sondi", "sendi");
    const author = new Signatory();
    const definition = define(author, spelling, "waits for");
    const view = author.sign(
      { kind: "view.publish", parents: [] },
      {
        name: `View of ${spelling}`,
        description: [],
        roots: [{ identity: author.id, q: { numerator: 1, denominator: 1 } }],
        rafsi_threshold: { numerator: 1, denominator: 1 },
        H: { numerator: 3, denominator: 1 },
        alpha: { numerator: 1, denominator: 2 },
        excluded: [],
        calculation: "simple-routes-shun-v1",
        work: 1000,
        import_sets: [],
        account_witnesses: [],
        account_authority: false,
        notes: [],
      },
    );
    const middle = vote(author, idOf(definition), "bless");
    const cutoff = notice(author, keeps === "nothing" ? [] : [view]);
    await deliver(page, definition, view, cutoff);
    const answer = await wordAnswer(page, spelling);
    expect(answer.outside_retained_history).toEqual({
      definitions: [],
      rafsi: [],
    });
    expect(answer.cutoff_pending).toEqual({
      definitions: [idOf(definition)],
      rafsi: [],
    });
    // The word does not look empty, and no text says that the record is lost.
    for (const query of ["", "?conversion=se"]) {
      await page.setViewportSize({ width: 360, height: 800 });
      await page.goto(`/word/${spelling}${query}`);
      await expect(
        page.getByRole("heading", { name: "Records that wait for a decision" }),
      ).toBeVisible();
      await expect(recordRow(page, idOf(definition))).toContainText(
        "waits for",
      );
      await says(recordRow(page, idOf(definition)), PENDING);
      await expect(main(page)).not.toContainText(LISTS_NONE);
      await expect(main(page)).not.toContainText("do not count");
      await expect(page.locator(".rafsi-line")).toContainText("none listed");
      await noOverflow(page);
    }
    for (const event of [definition, view, cutoff]) {
      await page.goto(definitionPath(idOf(event)));
      await received(page);
      await says(main(page), PENDING);
      await expect(main(page)).not.toContainText("not among the definitions");
    }
    await page.goto(`/identity/${encodeURIComponent(author.id)}`);
    const rows = page
      .getByRole("list", { name: "Recent activity" })
      .locator("li.row");
    await expect(rows).toHaveCount(3);
    await expect(rows.getByText(PENDING, { exact: true })).toHaveCount(3);

    // Another key adds a definition that counts and one that is cut off.
    const [other, lost] = [new Signatory(), new Signatory()];
    const counted = define(other, spelling, "counts beside");
    const outside = define(lost, spelling, "is cut off beside");
    await deliver(page, counted, outside, notice(lost));
    await page.goto(`/word/${spelling}`);
    await expect(page.locator("article.definition")).toHaveCount(1);
    await expect(page.locator("article.definition")).toContainText(
      "counts beside",
    );
    await says(recordRow(page, idOf(definition)), PENDING);
    await says(recordRow(page, idOf(outside)), EXCLUDED, DEFINITION);
    await expect(
      page.locator(".definition-list ~ .excluded-records"),
    ).toHaveCount(2);

    await deliver(page, middle);
    for (const [event, lines] of [
      [definition, keeps === "nothing" ? [EXCLUDED, DEFINITION] : []],
      [view, keeps === "nothing" ? [EXCLUDED] : []],
      [middle, [EXCLUDED]],
      [cutoff, []],
    ] as [Signed, string[]][]) {
      await page.goto(definitionPath(idOf(event)));
      await received(page);
      if (lines.length) await says(main(page), ...lines);
      else await silent(main(page));
    }
  });

for (const state of ["cut off", "waiting"] as const)
  test(`a person can take back a judgment of a ${state} definition without a body, and cannot give one`, async ({
    page,
  }) => {
    const spelling =
      state === "cut off"
        ? spellingFor("bunre", "binre")
        : spellingFor("cunmo", "cinmu");
    const [author, reader] = [new Signatory(), new Signatory()];
    const definition = define(author, spelling, "is not stored for");
    const id = idOf(definition);
    // The server never gets this record, so a later notice cannot be decided.
    if (state === "waiting") vote(author, id, "bless");
    await deliver(
      page,
      { ...definition, body: null },
      reader.bless(id),
      notice(author),
    );
    const answer = await wordAnswer(page, spelling);
    expect(
      answer[
        state === "waiting" ? "cutoff_pending" : "outside_retained_history"
      ].definitions,
    ).toEqual([id]);
    await signIn(page, reader);
    await openInApp(page, `/word/${spelling}`);
    await expect(recordRow(page, id)).toBeVisible();
    await expect(recordRow(page, id).getByRole("button")).toHaveCount(0);
    await openInApp(page, definitionPath(id));
    await received(page);
    await says(
      page.locator("article.definition"),
      ...(state === "waiting" ? [PENDING] : [EXCLUDED, MISSING]),
    );
    await page.locator("details.judgment-details > summary").click();
    const clear = page.getByRole("button", { name: "Clear my judgment" });
    await expect(clear).toBeVisible();
    await expect(page.getByRole("button", { name: "Endorse" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Oppose" })).toHaveCount(0);
    await clear.click();
    await expect(page.locator("#app > [role=status]")).toContainText(
      "Your judgment is cleared.",
    );
    expect(
      (await saved(page)).map((event) => event.envelope.header.action),
    ).toEqual([{ kind: "judgment.set", target: id, value: "clear" }]);
  });

test("a transfer to its own key says to choose another key", async ({
  page,
}) => {
  const author = new Signatory();
  // The signing code of this project refuses this draft, so sign the header.
  const transfer = {
    envelope: signHeader(author.seed, {
      version: 1,
      issuer: author.id,
      previous: [],
      nonce: randomBytes(16).toString("hex"),
      action: { kind: "identity.transfer", successor: author.id },
      content: null,
    }),
    body: null,
  } as Signed;
  await deliver(page, transfer);
  await page.goto(definitionPath(idOf(transfer)));
  await received(page);
  await says(main(page), SELF);
});

test("a word without cut-off records sends the same requests as before and has no new text", async ({
  page,
}) => {
  const spelling = spellingFor("tunge", "tonge");
  const author = new Signatory();
  const definition = define(author, spelling, "is ordinary for");
  const claim = claimFor(author, spelling);
  await deliver(page, definition, claim);
  const sent: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (/^\/api\/v1\/(?:words|events|receipts)\//.test(url.pathname))
      sent.push(decodeURIComponent(url.pathname.slice("/api/v1/".length)));
  });
  await page.goto(`/word/${spelling}`);
  await expect(page.locator("article.definition")).toHaveCount(1);
  await expect(main(page)).toContainText("Claimed by");
  await silent(main(page));
  await expect(
    page.getByRole("heading", { name: "Records that do not count" }),
  ).toHaveCount(0);
  expect([...sent].sort()).toEqual(
    [
      `words/${wordId(jbo(spelling))}`,
      `events/${idOf(definition)}`,
      `events/${idOf(claim)}`,
    ].sort(),
  );
});

test("the notice form says what stops counting, and the report form offers another reason", async ({
  page,
}) => {
  const author = new Signatory();
  await signIn(page, author);
  await openInApp(page, "/identity/compromise");
  await expect(main(page)).toContainText(
    "All other records of this key stay visible but lose their authority, also records on another branch that are not later.",
  );
  await expect(main(page)).toContainText(
    "Definitions and rafsi claims that the notice does not keep lose their rank.",
  );
  const other = new Signatory();
  await deliver(page, other.bless("jve1:" + "1".repeat(64)));
  await openInApp(page, `/identity/${encodeURIComponent(other.id)}`);
  await page.getByRole("button", { name: "Report abuse" }).click();
  await page.getByLabel("Category").selectOption({ label: "Other" });
});

/** What the typed word check of the editor says after a person asks the server. */
async function checkTyped(page: Page, spelling: string) {
  await page.goto("/new/meaning");
  await page.getByLabel("Lojban word", { exact: true }).fill(spelling);
  const panel = page.getByRole("region", { name: "Typed word", exact: true });
  await panel
    .getByRole("button", { name: "Check this word on the server" })
    .click();
  await page
    .getByRole("dialog", { name: "Check this word on this server?" })
    .getByRole("button", { name: "Check", exact: true })
    .click();
  await expect(panel).toContainText(NONE_WRITTEN);
  return panel;
}

test("a page speaks about a definition or a claim only when such a record exists", async ({
  page,
}) => {
  const [text, claimed, both] = [
    spellingFor("bangi", "bengi"),
    spellingFor("dolgu", "delgu"),
    spellingFor("gumri", "gimro"),
  ];
  const [author, claimant, other] = [
    new Signatory(),
    new Signatory(),
    new Signatory(),
  ];
  const definition = define(author, text, "is alone for");
  const claim = claimFor(claimant, claimed);
  const counted = define(other, both, "counts without a claim for");
  const lostClaim = claimFor(claimant, both);
  await deliver(page, definition, claim, counted, lostClaim);
  await deliver(page, notice(author), notice(claimant));

  // Only a definition is cut off, so nothing says that a claim exists.
  await page.goto(`/word/${text}`);
  await says(recordRow(page, idOf(definition)), EXCLUDED, DEFINITION);
  await expect(page.locator(".rafsi-line")).toContainText("rafsi: none listed");
  await expect(await checkTyped(page, text)).toContainText(
    "This word has records that do not count.",
  );

  // Only a claim is cut off, so no list names a definition.
  await page.goto(`/word/${claimed}`);
  await says(recordRow(page, idOf(claim)), EXCLUDED, CLAIM);
  await expect(main(page)).toContainText(LISTS_NONE);
  const panel = await checkTyped(page, claimed);
  await expect(panel).toContainText("This word has records that do not count.");

  // The definition counts and the claim does not.
  await page.goto(`/word/${both}`);
  await says(recordRow(page, idOf(lostClaim)), EXCLUDED, CLAIM);
  await expect(page.locator(".rafsi-line")).toContainText("none counts now");
  await expect(main(page)).not.toContainText(LISTS_NONE);
});

test("a late header does not change what a page says a cut-off record is", async ({
  page,
}) => {
  const spelling = spellingFor("lumgi", "limgo");
  const [author, claimant] = [new Signatory(), new Signatory()];
  const definition = define(author, spelling, "arrives late for");
  // Each text is longer than the row. One of them would end inside a pair of
  // UTF-16 units if the page did not cut between characters.
  const long = ["a", "ab"].map((start) =>
    define(author, spelling, start + "𝄞".repeat(200)),
  );
  const claim = claimFor(claimant, spelling);
  await deliver(
    page,
    definition,
    ...long,
    claim,
    notice(author),
    notice(claimant),
  );
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/v1\/events\/jve1/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/word/${spelling}`);
  await expect(recordRow(page, idOf(definition)).getByRole("link")).toHaveText(
    "Definition",
  );
  await expect(recordRow(page, idOf(claim)).getByRole("link")).toHaveText(
    "Rafsi claim",
  );
  await expect(page.locator(".rafsi-line")).toContainText("none counts now");
  release();
  for (const event of long) {
    await expect(recordRow(page, idOf(event))).toContainText("𝄞…");
    await expect(recordRow(page, idOf(event))).not.toContainText(
      /\p{Surrogate}/u,
    );
  }
  await says(recordRow(page, idOf(definition)), EXCLUDED, DEFINITION);
  await says(recordRow(page, idOf(claim)), EXCLUDED, CLAIM);
});

test("a record page takes a cutoff only from the answer that it shows", async ({
  page,
}) => {
  const spelling = spellingFor("nungo", "nongu");
  const author = new Signatory();
  const definition = define(author, spelling, "has one voice for");
  const claim = claimFor(author, spelling);
  await deliver(page, definition, claim, notice(author));
  const codes = async () => {
    await page.getByText("Reason codes", { exact: true }).click();
    await expect(main(page)).toContainText("outside_retained_history");
  };

  // The word answer failed. The receipt alone does not speak for it.
  await page.route(/\/api\/v1\/words\//, (route) =>
    route.fulfill({ status: 500, json: { code: "internal", error: "No." } }),
  );
  await page.goto(definitionPath(idOf(definition)));
  await received(page);
  await silent(main(page));
  await codes();
  await page.unroute(/\/api\/v1\/words\//);

  // The word answer does not list the record, as for an unselected import.
  await page.route(/\/api\/v1\/words\//, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const empty = { definitions: [], rafsi: [] };
    await route.fulfill({
      response,
      json: { ...json, outside_retained_history: empty },
    });
  });
  await page.goto(definitionPath(idOf(definition)));
  await received(page);
  await expect(main(page)).toContainText("not among the definitions");
  await silent(main(page));
  await codes();
  await page.unroute(/\/api\/v1\/words\//);

  // The body of the claim did not load, so nothing says that it can be read.
  await page.route(/\/api\/v1\/(?:bodies|events)\//, async (route) => {
    if (route.request().url().includes("/bodies/"))
      return route.fulfill({
        status: 500,
        json: { code: "internal", error: "No." },
      });
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({
      response,
      json: json.envelope ? { ...json, body: null } : json,
    });
  });
  await page.goto(definitionPath(idOf(claim)));
  await received(page);
  await expect(main(page)).not.toContainText("claimed for");
  await says(main(page), EXCLUDED);
  await page.unroute(/\/api\/v1\/(?:bodies|events)\//);

  // The receipt is for the view of the server, and the reader chose another.
  await page.route("**/api/v1/receipts/**", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), view: "jve1:" + "0".repeat(64) },
    });
  });
  await page.goto("/about");
  await expect(main(page).locator("h1")).toHaveText("About jbovlacku");
  await page.evaluate(async () => {
    const { setPreferredView } = await import(String("/src/data/api.ts"));
    setPreferredView("jve1:" + "1".repeat(64));
  });
  await openInApp(page, definitionPath(idOf(claim)));
  await received(page);
  await silent(main(page));
  await codes();
});

test("the page of a key shows one snapshot from its name to its last record", async ({
  page,
}) => {
  const spelling = spellingFor("purdo", "pirdo");
  const author = new Signatory();
  const definition = define(author, spelling, "is stolen from");
  await deliver(page, definition);
  await page.goto("/about");
  const person = `/identity/${encodeURIComponent(author.id)}`;
  await openInApp(page, person);
  await expect(activityRow(page, idOf(definition))).toBeVisible();
  await silent(main(page));
  // Another browser signs the notice. This one still has the older profile.
  const cutoff = notice(author);
  await deliver(page, cutoff);
  await openInApp(page, "/about");
  await openInApp(page, person);
  await expect(activityRow(page, idOf(definition))).toBeVisible();
  const told = main(page).getByText(HAS_NOTICE);
  await expect(
    activityRow(page, idOf(definition)).locator(".cutoff-note"),
  ).toHaveCount(await told.count());
  await page.goto(person);
  await says(activityRow(page, idOf(definition)), EXCLUDED, DEFINITION);
  await expect(main(page)).toContainText(HAS_NOTICE);
});

/** Holds the first activity read. The server then no longer has the snapshot. */
async function lateActivity(page: Page) {
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let first = true;
  await page.route("**/api/v1/identities/*/activity*", async (route) => {
    if (!first) return route.continue();
    first = false;
    await held;
    await route.fulfill({
      status: 410,
      json: {
        code: "snapshot_expired",
        message: "Snapshot is not published or retained.",
      },
    });
  });
  return release;
}
/** Updates the page of a key and expects the focus on its name. */
async function updateKey(page: Page, changed = false) {
  await page.getByRole("button", { name: "Update this page" }).press("Enter");
  if (changed)
    await page.getByRole("button", { name: "Leave without saving" }).click();
  await expect(main(page).getByRole("heading", { level: 1 })).toBeFocused();
  await expect(main(page)).not.toContainText("Activity is unavailable");
}

test("a late activity answer keeps what a person typed in the profile editor", async ({
  page,
}) => {
  await createIdentity(page);
  const release = await lateActivity(page);
  await page.getByRole("link", { name: "Edit public profile" }).click();
  const editor = page.getByRole("region", { name: "Edit public profile" });
  const name = editor.getByLabel("Name", { exact: true });
  const bio = editor.getByRole("textbox", { name: "Biography" });
  const links = editor.getByLabel("Links", { exact: true });
  await name.fill("la .alis.");
  await typeRichText(bio, "mi tavla bau la lojban");
  await links.fill("https://example.org/alice");
  await editor
    .getByRole("button", { name: "Preview the signed claim" })
    .click();
  const preview = page.getByRole("region", { name: "Profile preview" });
  await expect(preview).toContainText("la .alis.");
  release();
  await expect(main(page)).toContainText("Activity is unavailable");
  await expect(name).toHaveValue("la .alis.");
  await expect(bio).toContainText("mi tavla bau la lojban");
  await expect(links).toHaveValue("https://example.org/alice");
  await expect(preview).toContainText("la .alis.");
  await updateKey(page, true);
  await expect(name).toHaveValue("");
});

test("a late activity answer keeps an open trust panel, and the refresh then shows the records", async ({
  page,
}) => {
  const author = new Signatory();
  const definition = define(author, spellingFor("tundo", "tindo"), "is by");
  await deliver(page, definition);
  await createIdentity(page);
  const release = await lateActivity(page);
  await openInApp(page, `/identity/${encodeURIComponent(author.id)}`);
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const panel = main(page).getByRole("region", { name: /^Trust / });
  await expect(panel).toBeVisible();
  release();
  await expect(main(page)).toContainText("Activity is unavailable");
  await expect(panel).toBeVisible();
  await updateKey(page);
  await expect(activityRow(page, idOf(definition))).toBeVisible();
});

/** Waits until the server shows the records of this browser in its view. */
const shown = async (page: Page) => {
  for (const event of await saved(page)) await settled(page, idOf(event));
};
test("after a person signs a theft notice, no page of this browser shows the older state", async ({
  page,
  context,
}) => {
  const spelling = spellingFor("salgu", "silgu");
  const author = new Signatory();
  const definition = define(author, spelling, "is mine for");
  await deliver(page, definition);
  await signIn(page, author);
  const person = `/identity/${encodeURIComponent(author.id)}`;
  const look = async (target: Page) => {
    await openInApp(target, person);
    await expect(activityRow(target, idOf(definition))).toBeVisible();
    await silent(main(target));
    await openInApp(target, `/word/${spelling}`);
    await expect(target.locator(`article.definition[data-key="${idOf(definition)}"]`)).toHaveCount(1);
  };
  // Both tabs read the word and the key just before the signature.
  const second = await context.newPage();
  await second.goto("/about");
  await look(second);
  await look(page);
  await openInApp(
    page,
    `/identity/compromise?key=${encodeURIComponent(author.id)}`,
  );
  await main(page)
    .getByRole("checkbox", { name: /disabling all authority/ })
    .check();
  await main(page)
    .getByRole("checkbox", { name: /I'm reporting .+ as stolen/ })
    .check();
  await main(page).getByRole("button", { name: "Sign the notice" }).click();
  await expect(
    page.getByRole("region", { name: "Notice status" }),
  ).toContainText("Notice delivered");
  await shown(page);
  for (const target of [page, second]) {
    await openInApp(target, "/about");
    await openInApp(target, `/word/${spelling}`);
    await says(recordRow(target, idOf(definition)), EXCLUDED, DEFINITION);
    await openInApp(target, person);
    await expect(main(target)).toContainText(HAS_NOTICE);
    await says(activityRow(target, idOf(definition)), EXCLUDED, DEFINITION);
  }
});

test("after a person moves to a new key, no page of this browser shows the older state", async ({
  page,
  context,
}) => {
  const author = new Signatory();
  await deliver(page, define(author, spellingFor("tolbu", "talbu"), "moves"));
  await signIn(page, author);
  const person = `/identity/${encodeURIComponent(author.id)}`;
  const second = await context.newPage();
  await second.goto("/about");
  // Both tabs read the key before the signature.
  for (const target of [second, page]) {
    await openInApp(target, person);
    await expect(main(target)).toContainText(
      "This server shows no profile for this key",
    );
    await expect(main(target)).not.toContainText("Known successor");
  }
  // The sign-in gave this tab a fixed key. The new key is another one.
  await page.evaluate(() => {
    delete (crypto.subtle as { generateKey?: unknown }).generateKey;
  });
  await openInApp(page, "/identity/transfer");
  await createSuccessor(page);
  await tickHandoverApprovals(page);
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await expect(
    page.getByRole("region", { name: "Handover status" }),
  ).toContainText("Both events delivered.");
  await shown(page);
  for (const target of [page, second]) {
    await openInApp(target, "/about");
    await openInApp(target, person);
    await expect(main(target)).toContainText("Known successor");
  }
});

/** What the last step of the editor says about other definitions of a word. */
async function previewOf(page: Page, spelling: string) {
  await page.goto("/about");
  await page.evaluate(async (spelling) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({
        spelling,
        kind: "gismu",
        meaning: "A disposable test meaning.",
        text: "A disposable test meaning.",
        structured: false,
        frameMode: "none",
        step: 5,
      }),
    );
  }, spelling);
  await page.goto("/new/publish");
  return page.getByRole("region", { name: "Known conflicts" });
}
const DOES_NOT_COUNT = "This word has records that do not count.";
const WAITS = "This word has records that wait for a decision.";
for (const [state, notices] of [
  ["is cut off", [DOES_NOT_COUNT]],
  ["waits for a decision", [WAITS]],
  ["follows a missing record of its own key", []],
] as const)
  test(`where a definition ${state}, no page says that the word has none`, async ({
    page,
  }) => {
    const spelling =
      state === "is cut off"
        ? spellingFor("mungo", "mongu")
        : state === "waits for a decision"
          ? spellingFor("ganlu", "genlu")
          : spellingFor("kinzu", "konzu");
    const [author, other] = [new Signatory(), new Signatory()];
    const target = "jve1:" + "2".repeat(64);
    // The server never gets this record.
    if (!notices.length) vote(author, target, "bless");
    const definition = define(author, spelling, "is not listed for");
    await deliver(page, definition);
    if (state === "is cut off") await deliver(page, notice(author));
    if (state === "waits for a decision") {
      vote(author, target, "bless");
      await deliver(page, notice(author));
    }
    await deliver(page, other.bless(idOf(definition)));

    for (const open of [previewOf, checkTyped]) {
      const panel = await open(page, spelling);
      await expect(panel).toContainText(NONE_WRITTEN);
      await expect(panel).not.toContainText("No existing definition");
      for (const text of [DOES_NOT_COUNT, WAITS])
        if (notices.some((said) => said === text))
          await expect(panel).toContainText(text);
        else await expect(panel).not.toContainText(text);
    }
    await page.goto(`/word/${spelling}`);
    if (notices.length)
      await expect(recordRow(page, idOf(definition))).toBeVisible();
    else await expect(main(page)).toContainText(LISTS_NONE);
    await expect(main(page)).not.toContainText("none yet");
    await expect(main(page)).not.toContainText("No definitions are available");
  });

/** What the lujvo builder says about a word that it builds from two parts. */
async function lujvoResult(page: Page) {
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/new/meaning");
  await page.getByRole("textbox", { name: "Meaning" }).fill("A test meaning.");
  await page.getByRole("button", { name: "New word" }).click();
  await page.getByRole("radio", { name: /lujvo/ }).check();
  await page.getByRole("button", { name: "Build the lujvo" }).click();
  for (const part of ["cukta", "sinxa"]) {
    await page.getByLabel("Add a part").fill(part);
    await page
      .getByRole("button", { name: `Add ${part} as entered`, exact: true })
      .click();
  }
  return page.getByRole("region", { name: "Result" });
}
test("the lujvo builder says only what the server lists", async ({ page }) => {
  await expect(await lujvoResult(page)).toContainText(
    /The server lists no definition written for [a-z']+ in this view, snapshot [0-9a-f]{12}…\./,
  );
});
test("the lujvo builder says that availability is unknown when the server does not know the chosen view", async ({
  page,
}) => {
  await page.goto("/about");
  await page.evaluate(
    async (view) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({ view });
    },
    "jve1:" + "3".repeat(64),
  );
  const answer = page.waitForResponse(/\/api\/v1\/words\//);
  const result = await lujvoResult(page);
  expect((await answer).status()).toBe(422);
  expect((await (await answer).json()).code).toBe("view_not_offered");
  await expect(result).toContainText("Server availability is unknown:");
  await expect(result).not.toContainText("lists no definition");
});
