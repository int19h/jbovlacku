import { test, expect, type Page } from "@playwright/test";
import {
  acceptFirstSignature,
  createIdentity,
  fingerprintText,
  fixture,
  openWord,
  PASSPHRASE,
  settledWord,
} from "./helpers.ts";

const firstScore = (page: Page) =>
  page.locator("article.definition").first().getByRole("img");
const scores = (page: Page) =>
  page
    .locator("article.definition .score")
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("aria-label")));
async function choosePersonal(page: Page) {
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
}
async function ignorePrivately(page: Page, identity: string) {
  await page.goto(`/identity/${encodeURIComponent(identity)}`);
  await page.getByRole("button", { name: "Ignore their judgments" }).click();
  await page.getByRole("radio", { name: /Just for me/ }).check();
  await page
    .getByRole("region", { name: /Ignore/ })
    .getByRole("button", { name: "Ignore", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText(
    "Saved as a private block",
  );
}

test("the personal view calculates scores locally from public ranking inputs and a private Ignore changes them", async ({
  page,
}) => {
  const f = fixture();
  const original = page.locator("article.definition").filter({
    has: page.locator(
      `a[href="/definition/${encodeURIComponent(f.definitions.cukta1)}"]`,
    ),
  });
  const originalScore = original.locator(".score");
  await page.goto("/word/cukta");
  await expect(originalScore).toHaveAttribute("aria-label", /^Score 6/);
  const site = await scores(page);
  expect(site[0]).toMatch(/^Score 6/);
  await choosePersonal(page);
  await openWord(page, "cukta");
  await expect(originalScore).toHaveAttribute(
    "aria-label",
    /^Score 6.*in your personal view$/,
  );
  // Without private choices the personal scores equal the site scores.
  expect(
    (await scores(page)).map((s) => s?.replace(/, in your personal view$/, "")),
  ).toEqual(site);
  const reviewers = (await originalScore.getAttribute("aria-label"))!.match(
    /(\d+) reviewers?/,
  )![1];
  await ignorePrivately(page, f.identities.curator);
  await openWord(page, "cukta");
  await expect(originalScore).toHaveAttribute(
    "aria-label",
    new RegExp(
      `^Score 0: 0 for, 0 against, ${reviewers} reviewers?, in your personal view$`,
    ),
  );
  // The same publication lists its reviewer with the private block from the local ranking.
  const details = original.locator("details.judgment-details");
  await details.locator("summary").click();
  await expect(details).toContainText("blocked by your private choice");
  await expect(details).toContainText(
    "This browser calculated it from this server's public ranking inputs and your private choices.",
  );
  // The search row uses the same local calculation.
  await page.getByLabel("Search words and meanings").fill("book");
  await page.getByLabel("Search words and meanings").press("Enter");
  const row = page
    .getByRole("region", { name: "Search results" })
    .locator("article")
    .first();
  await expect(
    row.getByRole("img", { name: /^Score 0.*in your personal view$/ }),
  ).toBeVisible();
  // The site view is unchanged and the private block survives the switch.
  await page.getByRole("link", { name: "Trust: personal view" }).click();
  await page.getByRole("radio", { name: "Site view only" }).check();
  await expect(
    page.getByText(/also blocks trust that passes through them/),
  ).toBeVisible();
  await openWord(page, "cukta");
  await expect(originalScore).toHaveAttribute("aria-label", /^Score 6/);
  await expect(originalScore).not.toHaveAttribute("aria-label", /personal/);
});

test("the personal view adds the signing identity as a root so its own endorsement counts after a refresh", async ({
  page,
}) => {
  const identity = (await createIdentity(page)).identity;
  await choosePersonal(page);
  await openWord(page, "cukta");
  const third = page.locator("article.definition", {
    hasText: "Third meaning",
  });
  await expect(third.getByRole("img")).toHaveAttribute(
    "aria-label",
    /^Score minus 3: 0 for, 3 against, \d+ reviewers, in your personal view$/,
  );
  const reviewersBefore = Number(
    (await third.getByRole("img").getAttribute("aria-label"))!.match(
      /(\d+) reviewers/,
    )![1],
  );
  // Later repeats keep earlier endorsements, but each new key adds exactly one reviewer.
  expect(reviewersBefore).toBeGreaterThanOrEqual(2);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const original = LocalStore.prototype.list;
    const state = { waiting: false, release: () => {} };
    const held = new Promise<void>((resolve) => {
      state.release = resolve;
    });
    (window as any).ownRefreshGate = state;
    LocalStore.prototype.list = async function (name: string) {
      // The first history read after the browser saves the new record.
      if (
        name === "ownhistory" &&
        (await original.call(this, "outbox")).length
      ) {
        state.waiting = true;
        await held;
      }
      return original.call(this, name);
    };
  });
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
  let receiptReads = 0;
  await page.route("**/api/v1/receipts/*", async (route) => {
    receiptReads++;
    await receiptsReady;
    await route.continue();
  });
  let freshWords = 0;
  await page.route("**/api/v1/words/**", async (route) => {
    freshWords++;
    await route.continue();
  });
  try {
    await third.getByRole("button", { name: "Endorse" }).click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(page.getByRole("status")).toHaveText(
      "Your endorsement is published.",
    );
    // The word page's cache-warming refresh waits on receipts before it reads the word again.
    await expect.poll(() => receiptReads).toBeGreaterThan(0);
    expect(freshWords).toBe(0);
    await expect
      .poll(() => page.evaluate(() => (window as any).ownRefreshGate.waiting))
      .toBe(true);
    const reloaded = page.waitForResponse((response) =>
      response.url().includes("/api/v1/identity-heads/"),
    );
    await page.evaluate(() => (window as any).ownRefreshGate.release());
    await reloaded;
    await expect(
      third.getByRole("button", { name: "Endorse" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(freshWords).toBe(0);
  } finally {
    releaseReceipts();
    await page.evaluate(() => (window as any).ownRefreshGate.release());
  }
  await expect.poll(() => freshWords).toBeGreaterThan(0);
  await page.evaluate(async () => {
    const { navigate } = await import(String("/src/app/router.ts"));
    navigate("/word/cukta?fresh=1", { replace: true });
  });
  await expect(
    page
      .locator("article.definition", { hasText: "Third meaning" })
      .getByRole("img"),
  ).toHaveAttribute(
    "aria-label",
    new RegExp(`, ${reviewersBefore + 1} reviewers, in your personal view$`),
  );
  const details = page
    .locator("article.definition", { hasText: "Third meaning" })
    .locator("details.judgment-details");
  await details.locator("summary").click();
  const ownReviewer = details.getByRole("row").filter({
    has: page.locator(`a[href="/identity/${encodeURIComponent(identity)}"]`),
  });
  await expect(ownReviewer).toContainText("root of the view (q=1)");
});

test("the breakdown follows both root routes to one reviewer, and a privately blocked reviewer is labeled blocked", async ({
  page,
}) => {
  const f = fixture();
  const short = (identity: string) =>
    identity.slice(8, 12) + "…" + identity.slice(-4);
  await page.goto("/word/cukta");
  // A later text can become the first article while the details open.
  await settledWord(page);
  const key = await page
    .locator("article.definition")
    .first()
    .getAttribute("data-key");
  const first = page.locator(`article.definition[data-key="${key}"]`);
  await first.getByText(/^\d+ reviewers?$/).click();
  const curatorRow = first.locator("tbody tr", {
    has: page.getByRole("link", { name: short(f.identities.curator) }),
  });
  // Both roots heed the curator. The route cell names both and says that several routes contribute.
  await expect(
    curatorRow.getByRole("link", { name: short(f.identities.rootA) }),
  ).toBeVisible();
  await expect(
    curatorRow.getByRole("link", { name: short(f.identities.rootB) }),
  ).toBeVisible();
  // Other tests can also publish trust in this curator on the shared server.
  const route = curatorRow.getByRole("cell").nth(1);
  const count = await route.getByRole("link").count();
  await expect(route).toContainText(`trusted by ${count} identities, including`);
  await expect(curatorRow).toContainText("several routes contribute");
  await expect(curatorRow).toContainText("endorses");
  // Each root link leads to that root's identity page.
  const rootLink = (identity: string) =>
    curatorRow.getByRole("link", { name: short(identity) });
  await expect(rootLink(f.identities.rootA)).toHaveAttribute(
    "href",
    `/identity/${encodeURIComponent(f.identities.rootA)}`,
  );
  await expect(rootLink(f.identities.rootB)).toHaveAttribute(
    "href",
    `/identity/${encodeURIComponent(f.identities.rootB)}`,
  );
  await rootLink(f.identities.rootB).click();
  await expect(page).toHaveURL(
    new RegExp(`/identity/${f.identities.rootB.replace(":", "%3A")}$`),
  );
  await expect(
    page.getByText(fingerprintText(f.identities.rootB), { exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(page).toHaveTitle("cukta · jbovlacku");
  // A private Ignore in the personal view labels the same reviewer as blocked by that choice.
  await choosePersonal(page);
  await ignorePrivately(page, f.identities.curator);
  // The private block names the curator for every scope.
  expect(
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return (await new LocalStore().overlay()).blocked;
    }),
  ).toEqual([
    {
      identity: f.identities.curator,
      scope: { kind: "*", word: "*", language: "*" },
    },
  ]);
  await openWord(page, "cukta");
  // The order changes with the choice. The curator's definition is found by its link.
  const curated = page.locator("article.definition", {
    has: page.locator(
      `a[href="/definition/${encodeURIComponent(f.definitions.cukta1)}"]`,
    ),
  });
  await expect(curated.getByRole("img")).toHaveAttribute(
    "aria-label",
    /^Score 0.*in your personal view$/,
  );
  const details = curated.locator("details.judgment-details");
  await details.locator("summary").click();
  const blockedRow = details.locator("tbody tr", {
    has: page.getByRole("link", { name: short(f.identities.curator) }),
  });
  await expect(blockedRow).toContainText("blocked by your private choice");
  await expect(blockedRow).toContainText("+0");
  await expect(blockedRow).not.toContainText("trusted by");
  await expect(details).not.toContainText("No judgments yet.");
  // The delegate's route ran through the blocked curator. It is gone in this view.
  const delegated = page.locator("article.definition", {
    has: page.locator(
      `a[href="/definition/${encodeURIComponent(f.definitions.cukta2)}"]`,
    ),
  });
  const delegatedDetails = delegated.locator("details.judgment-details");
  await delegatedDetails.locator("summary").click();
  await expect(
    delegatedDetails.locator("tbody tr", {
      has: page.getByRole("link", { name: short(f.identities.delegate) }),
    }),
  ).toContainText("no route in this view");
});

test("a restored key with no local history in offline signing shows unknown evidence instead of a known absence", async ({
  page,
  browser,
}) => {
  const backup = await createIdentity(page);
  // One judgment from the original browser, so the server holds history for this key.
  await openWord(page, "vlacku");
  await page
    .locator("article.definition")
    .first()
    .getByRole("button", { name: "Endorse" })
    .click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toHaveText(
    "Your endorsement is published.",
  );
  const context = await browser.newContext();
  const restored = await context.newPage();
  await restored.goto("/identity");
  await restored.getByLabel("Backup file").setInputFiles({
    name: "backup.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await restored.getByLabel("Backup passphrase").fill(PASSPHRASE);
  await restored.getByRole("button", { name: "Open backup locally" }).click();
  await expect(restored.getByText("Unlocked", { exact: true })).toBeVisible();
  await restored.getByText("Offline signing", { exact: true }).click();
  await restored
    .getByLabel("Sign from history saved in this browser only")
    .check();
  await openWord(restored, "vlacku");
  const restoredKey = await restored
    .locator("article.definition")
    .first()
    .getAttribute("data-key");
  const control = restored.locator(
    `article.definition[data-key="${restoredKey}"]`,
  );
  // The local history is empty. Offline, that proves nothing about the server's history.
  await expect(control.getByRole("button", { name: "Endorse" })).toBeVisible();
  await expect(
    control.getByRole("button", { name: "Endorse" }),
  ).not.toHaveAttribute("aria-pressed", /.*/);
  await expect(
    control.getByRole("button", { name: "Oppose" }),
  ).not.toHaveAttribute("aria-pressed", /.*/);
  await expect(
    control.getByText("Your judgment is unknown here"),
  ).toBeVisible();
  // With a connection the authenticated history shows the endorsement.
  await restored.goto("/identity");
  await restored.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await restored.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(restored.getByText("Unlocked", { exact: true })).toBeVisible();
  await openWord(restored, "vlacku");
  await expect(
    restored
      .locator("article.definition")
      .first()
      .getByRole("button", { name: "Endorse" }),
  ).toHaveAttribute("aria-pressed", "true");
  await context.close();
});
