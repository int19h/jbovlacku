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
  Signatory,
  signIn,
  startCore,
  wordAnswer,
  type Signed,
} from "./retire-rig.ts";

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
const EMPTY = "No definitions are available for this word";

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
  expect(answer.outside_retained_history).toEqual(
    [idOf(definition), idOf(claim)].sort(),
  );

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
    await expect(main(page)).not.toContainText(EMPTY);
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
      json: { ...json, outside_retained_history: [] },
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
    expect(answer.outside_retained_history).toEqual([]);
    expect(answer.cutoff_pending).toEqual([idOf(definition)]);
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
      await expect(main(page)).not.toContainText(EMPTY);
      await expect(main(page)).not.toContainText("do not count");
      await expect(main(page)).toContainText("none counts now");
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
