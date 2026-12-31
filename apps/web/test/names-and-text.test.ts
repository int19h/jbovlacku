import { test, expect, type Locator, type Page } from "@playwright/test";
import { deliver, Signatory, signIn, startCore } from "./retire-rig.ts";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  fingerprintText,
  hold,
  fixture,
  PASSPHRASE,
  settledWord,
} from "./helpers.ts";

test.describe("reader state and late names", () => {
  test.beforeAll(startCore);

  test("a public name cannot imitate the current state of the reader link", async ({ page }) => {
    const other = new Signatory();
    const self = new Signatory();
    const definition = new Signatory().define("bazgi", "A reviewer name fixture.");
    const spoken = "You, the current reader";
    await page.goto("/about");
    await deliver(
      page,
      definition,
      other.sign({ kind: "identity.profile" }, { name: spoken, bio: [], links: [] }),
      other.bless(definition.envelope.id),
      self.bless(definition.envelope.id),
    );
    await signIn(page, self);
    await navigateInApp(page, `/definition/${encodeURIComponent(definition.envelope.id)}`);
    await page.locator("details.judgment-details > summary").first().click();
    const reviewers = page.getByRole("region", { name: "Reviewers" });
    await expect(reviewers.getByRole("link", { name: spoken, exact: true })).toHaveCount(2);
    const named = reviewers.getByRole("link", { name: spoken, exact: true });
    const current = named.and(reviewers.locator('a[aria-current="true"]'));
    await expect(current).toMatchAriaSnapshot(`- link "${spoken}"`);
    await expect(current).toHaveAttribute(
      "href",
      `/identity/${encodeURIComponent(self.id)}`,
    );
    await expect(named.and(reviewers.locator(`a[href="/identity/${encodeURIComponent(other.id)}"]`)))
      .not.toHaveAttribute("aria-current");
  });

  for (const surface of ["definition", "word", "search"]) {
    test(`a late name lets a held press open the person once on ${surface}`, async ({ page }) => {
      const author = new Signatory();
      const token = "broda" + author.id.slice(8, 18);
      const definition = author.define("bazgu", `Late name fixture ${token}`);
      await page.goto("/about");
      await deliver(page, author.sign({ kind: "identity.profile" }, { name: "Li", bio: [], links: [] }), definition);
      const path = `/identity/${encodeURIComponent(author.id)}`;
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      let started = () => {};
      const requested = new Promise<void>((resolve) => { started = resolve; });
      await page.route("**/api/v1/identities/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith(encodeURIComponent(author.id)) && !url.search) {
          started();
          await held;
        }
        await route.continue();
      });
      await page.goto(surface === "definition"
        ? `/definition/${encodeURIComponent(definition.envelope.id)}`
        : surface === "word" ? "/word/bazgu?lang=en" : `/search?q=${token}&lang=en`);
      const signer = page.locator(`main article a.identity-link[href="${path}"]`).first();
      await expect(signer).toBeVisible();
      await requested;
      await signer.scrollIntoViewIfNeeded();
      const { x, y, width, height } = (await signer.boundingBox())!;
      await page.mouse.move(x + width * 0.8, y + height / 2);
      const historyBefore = await page.evaluate(() => history.length);
      await page.mouse.down();
      try {
        release();
        await page.evaluate(async (identity) => {
          const { identityProfile } = await import(String("/src/components/attribution.ts"));
          await identityProfile(identity);
          await new Promise(requestAnimationFrame);
        }, author.id);
        expect.soft(await signer.innerText()).toBe(`${author.id.slice(8, 12)}…${author.id.slice(-4)}`);
      } finally {
        release();
        await page.mouse.up();
      }
      await expect(page).toHaveURL((url) => url.pathname === path, { timeout: 2500 });
      expect(await page.evaluate(() => history.length)).toBe(historyBefore + 1);
    });
  }
});

/** Navigates inside the SPA without losing the unlocked key or profile cache. */
async function navigateInApp(page: Page, path: string) {
  await page.evaluate(
    async (to) => (await import(String("/src/app/router.ts"))).navigate(to),
    path,
  );
}

/** Switches the active view mode on the Trust page. */
async function setViewMode(page: Page, mode: "personal" | "site") {
  await navigateInApp(page, "/trust");
  const label =
    mode === "personal" ? "Mine: site view + my choices" : "Site view only";
  const radio = page.getByRole("radio", { name: label });
  await expect(radio).toBeVisible();
  await radio.check();
  await expect(radio).toBeChecked();
}

/** Saves a private trust choice from an open person page. */
async function trustPrivately(page: Page) {
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Trust / });
  await panel.getByRole("radio", { name: /Just for me/ }).check();
  await panel.getByRole("button", { name: "Trust", exact: true }).click();
  await expect(page.getByRole("status")).toContainText(
    "Saved as a private rule",
  );
}

/** Intercepts profile responses for specific identities with synthetic names. */
async function mockProfileNames(page: Page, names: Map<string, string>) {
  await page.route("**/api/v1/identities/*", async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/^\/api\/v1\/identities\/([^/]+)$/);
    if (!match) return route.fallback();
    const id = decodeURIComponent(match[1]);
    if (!names.has(id)) return route.fallback();
    const response = await route.fetch();
    const json = await response.json();
    json.profile = {
      state: "known",
      claims: [
        {
          event: `jve1:${"a".repeat(64)}`,
          issuer: id,
          body_hash: null,
          body: { name: names.get(id), bio: [], links: [] },
          body_status: "present",
        },
      ],
      claims_count: 1,
      claims_complete: true,
    };
    await route.fulfill({ response, json });
  });
}

/** Asserts that a link carries the genuine reader badge and attributes. */
async function expectReaderBadge(
  anchor: Locator,
  identity: string,
  visibleText: "You" | "you",
) {
  await expect(anchor).toBeVisible();
  await expect(anchor).toHaveText(visibleText);
  await expect(anchor).toHaveAttribute("aria-label", "You, the current reader");
  await expect(anchor).toHaveAttribute("aria-current", "true");
  await expect(anchor).toHaveAttribute(
    "href",
    `/identity/${encodeURIComponent(identity)}`,
  );
  await expect(anchor).toHaveAttribute("title", fingerprintText(identity));
  const style = await anchor.evaluate((node) => {
    const bdi = node.querySelector("bdi");
    const linkStyle = getComputedStyle(node);
    const badgeStyle = bdi ? getComputedStyle(bdi) : linkStyle;
    return {
      hasBdi: Boolean(bdi),
      fontWeight: Number(badgeStyle.fontWeight),
      borderWidth: parseFloat(badgeStyle.borderTopWidth),
      borderStyle: badgeStyle.borderTopStyle,
      borderColor: badgeStyle.borderTopColor,
      color: badgeStyle.color,
      hasReaderClass: node.classList.contains("reader-you"),
    };
  });
  expect(style.hasBdi).toBe(true);
  expect(style.hasReaderClass).toBe(true);
  expect(style.fontWeight).toBeGreaterThanOrEqual(700);
  expect(style.borderWidth).toBeGreaterThan(0);
  expect(style.borderStyle).toBe("solid");
  expect(style.borderColor).toBe(style.color);
}

/** Asserts that a link is NOT badged as the current reader. */
async function expectNotReaderBadge(anchor: Locator) {
  await expect(anchor).toBeVisible();
  const info = await anchor.evaluate((node) => {
    const bdi = node.querySelector("bdi");
    const badgeStyle = bdi ? getComputedStyle(bdi) : getComputedStyle(node);
    return {
      ariaLabel: node.getAttribute("aria-label"),
      hasReaderClass: node.classList.contains("reader-you"),
      borderWidth: parseFloat(badgeStyle.borderTopWidth),
    };
  });
  expect(info.hasReaderClass).toBe(false);
  expect(info.ariaLabel).not.toBe("You, the current reader");
  expect(info.borderWidth).toBe(0);
}

test("score details omit absence after handover and trust-only, and badge only the actual reader across word, definition, rafsi, and pair pages", async ({
  page,
}) => {
  const f = fixture();
  // Give a stranger (delegate) the public profile name "you".
  await mockProfileNames(page, new Map([[f.identities.delegate, "you"]]));

  // Endorse cukta1 and the rafsi pair with the old key, then complete handover to a successor key.
  const old = await createIdentity(page);
  const handover = await page.evaluate(
    async ({ corePath, oldBackup, passphrase, defId, pairId }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { createKey, unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const oldKey = await unlockKey(oldBackup, passphrase);
      const successor = await createKey(passphrase);
      const e1 = await signWith(oldKey, oldBackup.identity, [], {
        kind: "judgment.set",
        target: defId,
        value: "bless",
      });
      const e2 = await signWith(oldKey, oldBackup.identity, [e1.envelope.id], {
        kind: "judgment.set",
        target: pairId,
        value: "bless",
      });
      const transfer = await signWith(
        oldKey,
        oldBackup.identity,
        [e2.envelope.id],
        { kind: "identity.transfer", successor: successor.backup.identity },
      );
      const accept = await signWith(
        successor.key,
        successor.backup.identity,
        [],
        { kind: "identity.accept", transfer: transfer.envelope.id },
      );
      for (const item of [e1, e2, transfer, accept]) {
        const res = await fetch("/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(item),
        });
        if (!res.ok) throw new Error(await res.text());
      }
      // Wait for materialization of the final acceptance record.
      for (let i = 0; i < 60; i++) {
        const r = await (
          await fetch(
            `/api/v1/receipts/${encodeURIComponent(accept.envelope.id)}`,
          )
        ).json();
        if (
          typeof r.snapshot === "string" &&
          !r.reasons.includes("evaluation_pending") &&
          !r.reasons.includes("index_lag")
        )
          return { old: oldBackup, successor: successor.backup };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("Handover records did not materialize.");
    },
    {
      corePath,
      oldBackup: old,
      passphrase: PASSPHRASE,
      defId: f.definitions.cukta1,
      pairId: f.pair,
    },
  );

  // Switch active key to successor and unlock it.
  await page.evaluate(async (successor) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("keys", "selected", successor);
  }, handover.successor);
  await page.goto("/identity");
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();

  // 1. Site view on word, definition, rafsi, and pair pages:
  // Never claim "You: not in this view yet." and never guess continuity or badge a stranger named "you".
  await setViewMode(page, "site");

  // Word page (cukta)
  await navigateInApp(page, "/word/cukta?fresh=1");
  await settledWord(page);
  const block1 = page.locator(`article.definition[data-key="${f.definitions.cukta1}"]`);
  await block1.locator("details.judgment-details > summary").click();
  const table1 = block1.getByRole("region", { name: "Reviewers" });
  await expect(table1).toBeVisible();
  await expect(block1.getByText("You: not in this view yet.")).toHaveCount(0);
  // Site view must not guess continuity for the old key.
  await expectNotReaderBadge(
    table1.locator(
      `td:first-child a[href="/identity/${encodeURIComponent(handover.old.identity)}"]`,
    ),
  );

  // Stranger named "you" on cukta2 (delegate endorses cukta2).
  const block2 = page.locator(`article.definition[data-key="${f.definitions.cukta2}"]`);
  await block2.locator("details.judgment-details > summary").click();
  const table2 = block2.getByRole("region", { name: "Reviewers" });
  await expect(table2).toBeVisible();
  const strangerLink = table2.locator(
    `td:first-child a[href="/identity/${encodeURIComponent(f.identities.delegate)}"]`,
  );
  await expect(strangerLink).toHaveText("you");
  await expectNotReaderBadge(strangerLink);
  await expect(block2.getByText("You: not in this view yet.")).toHaveCount(0);

  // Definition page (cukta1)
  await navigateInApp(page, `/definition/${encodeURIComponent(f.definitions.cukta1)}`);
  const defDetails = page.locator("details.judgment-details").first();
  await expect(defDetails).toBeVisible();
  await defDetails.locator("summary").click();
  await expect(defDetails.getByRole("region", { name: "Reviewers" })).toBeVisible();
  await expect(defDetails.getByText("You: not in this view yet.")).toHaveCount(0);

  // Rafsi page (cku)
  await navigateInApp(page, "/rafsi/cku");
  const rafsiDetails = page.locator("details.judgment-details").first();
  await expect(rafsiDetails).toBeVisible();
  await rafsiDetails.locator("summary").click();
  await expect(rafsiDetails.getByRole("region", { name: "Reviewers" })).toBeVisible();
  await expect(rafsiDetails.getByText("You: not in this view yet.")).toHaveCount(0);

  // Pair page (/rafsi/cku/cukta)
  await navigateInApp(page, "/rafsi/cku/cukta");
  const pairDetails = page.locator("details.judgment-details").first();
  await expect(pairDetails).toBeVisible();
  await pairDetails.locator("summary").click();
  await expect(pairDetails.getByRole("region", { name: "Reviewers" })).toBeVisible();
  await expect(pairDetails.getByText("You: not in this view yet.")).toHaveCount(0);

  // 2. Personal view: trust author privately without reviewing cukta3, and trust delegate with saved name "you".
  await navigateInApp(page, `/identity/${encodeURIComponent(f.identities.author)}`);
  await expect(page.getByRole("button", { name: "Trust their judgments" })).toBeVisible();
  await trustPrivately(page);

  await navigateInApp(page, `/identity/${encodeURIComponent(f.identities.delegate)}`);
  await expect(page.locator("main h1")).toHaveText("you");
  await trustPrivately(page);

  await setViewMode(page, "personal");
  await navigateInApp(page, "/word/cukta");
  await settledWord(page);
  await expect(page.locator("main .judgment .score").first()).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
    { timeout: 15000 },
  );

  // On cukta3: author endorsed, trusted by you privately; reader did not review cukta3.
  const block3 = page.locator(`article.definition[data-key="${f.definitions.cukta3}"]`);
  await block3.locator("details.judgment-details > summary").click();
  const table3 = block3.getByRole("region", { name: "Reviewers" });
  await expect(table3).toBeVisible();
  await expect(block3.getByText("You: not in this view yet.")).toHaveCount(0);
  const authorRow = table3.locator("tbody tr").filter({
    has: page.locator(
      `td:first-child a[href="/identity/${encodeURIComponent(f.identities.author)}"]`,
    ),
  });
  const youTruster = authorRow.locator(
    `td:nth-child(2) a[href="/identity/${encodeURIComponent(handover.old.identity)}"]`,
  );
  await expectReaderBadge(youTruster, handover.old.identity, "you");

  // On cukta1: personal continuity recognizes handover.old as the reader in Reviewer column too.
  const personalBlock1 = page.locator(`article.definition[data-key="${f.definitions.cukta1}"]`);
  await personalBlock1.locator("details.judgment-details > summary").click();
  const personalTable1 = personalBlock1.getByRole("region", { name: "Reviewers" });
  await expect(personalTable1).toBeVisible();
  const selfReviewer = personalTable1.locator(
    `td:first-child a[href="/identity/${encodeURIComponent(handover.old.identity)}"]`,
  );
  await expectReaderBadge(selfReviewer, handover.old.identity, "You");

  // On cukta2: delegate is trusted by you and also has private saved name "you" —
  // verify stranger's public name "you" is never badged, while genuine "you" in trusted-by is badged.
  const personalBlock2 = page.locator(`article.definition[data-key="${f.definitions.cukta2}"]`);
  await personalBlock2.locator("details.judgment-details > summary").click();
  const personalTable2 = personalBlock2.getByRole("region", { name: "Reviewers" });
  await expect(personalTable2).toBeVisible();
  const delegateRow = personalTable2.locator("tbody tr").filter({
    has: page.locator(
      `td:first-child a[href="/identity/${encodeURIComponent(f.identities.delegate)}"]`,
    ),
  });
  await expectNotReaderBadge(delegateRow.locator("td:first-child a"));
  await expectReaderBadge(
    delegateRow.locator(
      `td:nth-child(2) a[href="/identity/${encodeURIComponent(handover.old.identity)}"]`,
    ),
    handover.old.identity,
    "you",
  );

  // Also check a private saved name "you" in the "trusted by" list never gets the reader badge
  // and keeps the visible fingerprint in parentheses.
  await navigateInApp(page, "/trust");
  const privateDelegateLink = page
    .locator(".row", { hasText: "private" })
    .locator(`a[href="/identity/${encodeURIComponent(f.identities.delegate)}"]`)
    .first();
  await expect(privateDelegateLink).toContainText(/^you \(/);
  await expectNotReaderBadge(privateDelegateLink);
});

test("holds on main: failed personal input uses the replacement text, site null calculation stays unavailable, and partial or zero-weight lists hold", async ({
  page,
}) => {
  const f = fixture();
  await createIdentity(page);
  await setViewMode(page, "personal");

  let failInputs = true;
  let nullSiteCalc = false;
  await page.route("**/api/v1/words/*", async (route) => {
    const url = new URL(route.request().url());
    if (failInputs && url.searchParams.get("inputs") === "1") {
      const response = await route.fetch();
      const json = await response.json();
      json.ranking_failure = "resource_unavailable";
      json.ranking_inputs = null;
      json.calculation = null;
      json.scores = [];
      json.layers = [];
      json.unavailable_scores = [];
      return route.fulfill({ response, json });
    }
    if (nullSiteCalc && url.searchParams.get("inputs") !== "1") {
      const response = await route.fetch();
      const json = await response.json();
      json.calculation = null;
      json.scores = [];
      return route.fulfill({ response, json });
    }
    return route.fallback();
  });

  await navigateInApp(page, "/word/cukta");
  await settledWord(page);
  const firstDetails = page.locator("article.definition details.judgment-details").first();
  await firstDetails.locator("summary").click();
  await expect(firstDetails).toContainText(
    "You can switch to the site view on the Trust page.",
  );
  await expect(firstDetails).not.toContainText("site view scores are available");

  // Switching to site view when site lacks calculation shows unavailable cleanly.
  failInputs = false;
  nullSiteCalc = true;
  await setViewMode(page, "site");
  await navigateInApp(page, "/word/cukta?fresh=1");
  await settledWord(page);
  await expect(
    page.locator("article.definition .judgment .score").first(),
  ).toHaveAttribute("aria-label", "Score unavailable");

  // Restore normal responses and verify partial reviewer notice and genuine zero-weight reviewer.
  nullSiteCalc = false;
  await page.route("**/api/v1/words/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("reviewers") === "1") {
      const response = await route.fetch();
      const json = await response.json();
      for (const score of json.scores ?? []) {
        if (score.target === f.definitions.cukta1 && Array.isArray(score.reviewers)) {
          score.direct_reviewers = 65;
          score.reviewers_complete = false;
        }
      }
      return route.fulfill({ response, json });
    }
    return route.fallback();
  });

  await navigateInApp(page, "/word/cukta?fresh=1");
  await settledWord(page);
  const b1 = page.locator(`article.definition[data-key="${f.definitions.cukta1}"]`);
  await b1.locator("details.judgment-details > summary").click();
  await expect(b1).toContainText("Only the first");
  await expect(b1).toContainText("of 65 reviewers are listed.");
  await expect(b1.getByText("You: not in this view yet.")).toHaveCount(0);

  // Genuine zero-weight reviewer (author on cukta3 in site view).
  const b3 = page.locator(`article.definition[data-key="${f.definitions.cukta3}"]`);
  await b3.locator("details.judgment-details > summary").click();
  const t3 = b3.getByRole("region", { name: "Reviewers" });
  await expect(t3).toBeVisible();
  const zeroRow = t3.locator("tbody tr").filter({
    has: page.locator(
      `td:first-child a[href="/identity/${encodeURIComponent(f.identities.author)}"]`,
    ),
  });
  await expect(zeroRow).toContainText("+0");
});

test("warm and late public names appear on Trust and rafsi Claimed by, and redraw during a press keeps the same link", async ({
  page,
}) => {
  const f = fixture();
  const curatorName = "Curator One";
  await mockProfileNames(page, new Map([[f.identities.curator, curatorName]]));
  await createIdentity(page);

  // 1. Warm cache: visit curator's person page, trust publicly, open Trust in-app, revisit /rafsi/cku.
  await navigateInApp(page, `/identity/${encodeURIComponent(f.identities.curator)}`);
  await expect(page.locator("main h1")).toHaveText(curatorName);

  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Trust / });
  await panel.getByRole("radio", { name: /Publicly/ }).check();
  await panel.getByRole("button", { name: "Trust", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Trust", exact: true }).click();
  await acceptFirstSignature(page);
  await expect(page.getByRole("status")).toContainText("Signed");

  // Open Trust inside the app (within the 60s cache window): cached name must appear immediately.
  await navigateInApp(page, "/trust");
  const trustCuratorLink = page
    .locator(".row", { hasText: "public" })
    .locator(`a.identity-link[href="/identity/${encodeURIComponent(f.identities.curator)}"]`);
  await expect(trustCuratorLink).toHaveText(curatorName);
  await expect(trustCuratorLink).toHaveAttribute(
    "title",
    fingerprintText(f.identities.curator),
  );
  expect(
    await trustCuratorLink.evaluate((node) => node.firstElementChild?.tagName),
  ).toBe("BDI");

  // Also revisit /rafsi/cku while curator's name is warm in cache: Claimed by must show cached name.
  await navigateInApp(page, "/rafsi/cku");
  const claimedByLink = page
    .locator(".claim-source")
    .locator(`a.identity-link[href="/identity/${encodeURIComponent(f.identities.curator)}"]`);
  await expect(claimedByLink).toHaveText(curatorName);

  // 2. Late name + redraw during focus and during a press on Trust page:
  // Add a second public trust (author) and a private rule (loner, unrelated to curator, with no profile fetch).
  await navigateInApp(page, `/identity/${encodeURIComponent(f.identities.author)}`);
  await expect(page.getByRole("button", { name: "Trust their judgments" })).toBeVisible();
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const authorPanel = page.getByRole("region", { name: /^Trust / });
  await authorPanel.getByRole("radio", { name: /Publicly/ }).check();
  await authorPanel.getByRole("button", { name: "Trust", exact: true }).click();
  const authorSigned = page.waitForResponse(
    (res) => res.url().includes("/api/v1/events") && res.request().method() === "POST",
  );
  await page.getByRole("dialog").getByRole("button", { name: "Trust", exact: true }).click();
  await authorSigned;
  await expect(
    page.locator("main p", { hasText: "Manage on the Trust page" }),
  ).toContainText("Trusted publicly");

  await page.evaluate(
    async ({ loner }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      const overlay = await store.overlay();
      overlay.trust.push({
        issuer: "ed25519:" + "9".repeat(64),
        subject: loner,
        scope: { kind: "*", word: "*", language: "*" },
        value: "heed",
        weight: null,
        saved_name: { name: "Saved Loner", at: "2026-12-01T00:00:00.000Z" },
      });
      await store.setOverlay(overlay);
    },
    { loner: f.identities.loner },
  );

  let releaseProfile = () => {};
  const profileHeld = new Promise<void>((resolve) => {
    releaseProfile = resolve;
  });
  let profileRequested = () => {};
  const sawProfileRequest = new Promise<void>((resolve) => {
    profileRequested = resolve;
  });
  let holdProfile = true;
  const privateLookups: string[] = [];

  await page.route("**/api/v1/identities/*", async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/^\/api\/v1\/identities\/([^/]+)$/);
    if (!match) return route.fallback();
    const id = decodeURIComponent(match[1]);
    if (id === f.identities.loner) privateLookups.push(id);
    if (id === f.identities.curator && holdProfile) {
      profileRequested();
      await profileHeld;
    }
    return route.fallback();
  });

  // Fresh reload clears the in-memory profileCache; unlock the key so Undo signs without prompting.
  await page.goto("/identity");
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await navigateInApp(page, "/trust");
  await sawProfileRequest;

  const publicLink = page
    .locator(".row", { hasText: "public" })
    .locator(`a.identity-link[href="/identity/${encodeURIComponent(f.identities.curator)}"]`);
  await expect(publicLink).toBeVisible();
  const keptHandle = (await publicLink.elementHandle())!;

  // Focus the public link while its name is still in flight, then trigger a Trust redraw
  // by removing the private rule before releasing the profile response.
  const removePrivate = page
    .locator(".row", { hasText: "private" })
    .getByRole("button", { name: "Remove", exact: true });
  await expect(removePrivate).toBeVisible();
  await removePrivate.click();
  await expect(page.locator(".row", { hasText: "private" })).toHaveCount(0);

  // Focus the public link and release the held profile: the late name must paint onto the kept link.
  await publicLink.focus();
  await expect(publicLink).toBeFocused();
  holdProfile = false;
  releaseProfile();
  await expect(publicLink).toHaveText(curatorName);
  expect(await keptHandle.evaluate((node) => node.isConnected)).toBe(true);
  expect(
    await publicLink.evaluate((node, old) => node === old, keptHandle),
  ).toBe(true);
  await expect(publicLink).toBeFocused();

  // Now hold the post-sign Trust refresh read during an active mouse press on the public link:
  // Undo makes a pre-sign /heads read (#1) and then a post-sign Trust refresh /heads read (#2).
  let releaseHeads = () => {};
  const headsHeld = new Promise<void>((resolve) => {
    releaseHeads = resolve;
  });
  let headsSeen = () => {};
  const sawHeads = new Promise<void>((resolve) => {
    headsSeen = resolve;
  });
  let headsCount = 0;
  await page.route("**/api/v1/identity-heads/**", async (route) => {
    headsCount += 1;
    if (headsCount === 2) {
      headsSeen();
      await headsHeld;
    }
    return route.fallback();
  });

  const authorRow = page.locator(".row", {
    has: page.locator(
      `a.identity-link[href="/identity/${encodeURIComponent(f.identities.author)}"]`,
    ),
  });
  await expect(authorRow).toBeVisible();
  await authorRow.getByRole("button", { name: "Undo", exact: true }).click();
  await sawHeads;

  const box = (await publicLink.boundingBox())!;
  const beforeHistory = await page.evaluate(() => history.length);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  releaseHeads();
  await page.mouse.up();
  await expect(page).toHaveURL(
    `/identity/${encodeURIComponent(f.identities.curator)}`,
  );
  expect(await page.evaluate(() => history.length)).toBe(beforeHistory + 1);
  // Private saved name must never trigger a profile request.
  expect(privateLookups).toEqual([]);
});

test("a kept person link shows changed and removed names after held replies", async ({
  page,
}) => {
  const identity = fixture().identities.curator;
  await page.goto("/trust");
  await mockProfileNames(page, new Map([[identity, "First name"]]));
  await page.evaluate(async (identity) => {
    const { identityLink, identityProfile } = await import(String("/src/components/attribution.ts"));
    const { redraw } = await import(String("/src/lib/redraw.ts"));
    await identityProfile(identity, { fresh: true });
    const list = document.createElement("aside");
    list.id = "people";
    document.body.append(list);
    redraw(list, [identityLink(identity)]);
  }, identity);
  const person = page.locator("#people a");
  await expect(person).toHaveText("First name");
  await person.focus();
  const original = (await person.elementHandle())!;
  for (const [before, name] of [["First name", "Changed name"], ["Changed name", ""]]) {
    let sawRequest = () => {};
    const requested = new Promise<void>((resolve) => { sawRequest = resolve; });
    let release = () => {};
    const answer = new Promise<void>((resolve) => { release = resolve; });
    const pattern = "**/api/v1/identities/*";
    const hold: Parameters<Page["route"]>[1] = async (route) => {
      if (!route.request().url().includes(encodeURIComponent(identity)))
        return route.fallback();
      sawRequest();
      await answer;
      return route.fallback();
    };
    await mockProfileNames(page, new Map([[identity, name]]));
    await page.route(pattern, hold);
    try {
      await page.evaluate(async (identity) => {
        const { identityLink, forgetProfile } = await import(String("/src/components/attribution.ts"));
        const { redraw } = await import(String("/src/lib/redraw.ts"));
        forgetProfile(identity);
        redraw(document.querySelector("#people")!, [identityLink(identity)]);
      }, identity);
      await requested;
      expect.soft(await person.textContent()).toBe(before);
      const response = page.waitForResponse((response) =>
        response.url().includes(encodeURIComponent(identity)),
      );
      release();
      await response;
      await expect.soft(person).toHaveText(
        name || `${identity.slice(8, 12)}…${identity.slice(-4)}`,
        { timeout: 2000 },
      );
      expect(await person.evaluate((node, old) => node === old, original)).toBe(true);
      await expect(person).toBeFocused();
    } finally {
      release();
      await page.unroute(pattern, hold);
    }
  }
});

test("a kept private link on Trust gains and loses the spoken reader badge", async ({
  page,
}) => {
  const first = await createIdentity(page);
  const second = await page.evaluate(async (passphrase) => {
    const { createKey } = await import(String("/src/data/keys.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const first = await store.get("keys", "selected");
    const { backup } = await createKey(passphrase);
    const overlay = await store.overlay();
    for (const [subject, name] of [[first.identity, "First name"], [backup.identity, "Second name"]]) {
      overlay.trust.push({
        issuer: first.identity,
        subject,
        scope: { kind: "*", word: "*", language: "*" },
        value: "heed",
        weight: null,
        saved_name: { name, at: "2026-12-01T00:00:00Z" },
      });
    }
    await store.setOverlay(overlay);
    return backup;
  }, PASSPHRASE);
  await navigateInApp(page, "/trust");
  const savedLink = (identity: string) => page.locator(
    `.row a.saved-name[href="/identity/${encodeURIComponent(identity)}"]`,
  );
  const firstLink = savedLink(first.identity);
  const secondLink = savedLink(second.identity);
  await expectReaderBadge(firstLink, first.identity, "you");
  await expect(secondLink).toHaveAccessibleName(/^Second name \(/);
  const firstNode = (await firstLink.elementHandle())!;
  const secondNode = (await secondLink.elementHandle())!;

  await page.evaluate(async (backup) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("keys", "selected", backup);
  }, second);
  // A signing action reads the key saved in the other tab before it signs.
  const pending = await hold(page, "**/api/v1/identity-heads/**");
  await page.getByRole("button", { name: "Make public", exact: true }).first().click();
  await page.getByRole("dialog").getByRole("button", { name: "Trust", exact: true }).click();
  try {
    await pending.seen;
    await expect(page.getByRole("button", { name: "Make public", exact: true })).toHaveCount(0);
    expect(await firstNode.evaluate((node) => node.isConnected)).toBe(true);
    expect(await secondNode.evaluate((node) => node.isConnected)).toBe(true);
  } finally {
    pending.release();
  }
  await expect(firstLink).toHaveText(/^First name \(/);
  await expect(secondLink).toHaveText("you");
  await expect.soft(firstLink).toHaveAccessibleName(/^First name \(/, { timeout: 500 });
  await expect.soft(firstLink).not.toHaveClass(/\breader-you\b/, { timeout: 500 });
  await expect.soft(firstLink).not.toHaveAttribute("aria-current");
  await expect.soft(secondLink).toHaveAccessibleName("You, the current reader", { timeout: 500 });
  await expect.soft(secondLink).toHaveClass(/\breader-you\b/, { timeout: 500 });
  await expect.soft(secondLink).toHaveAttribute("aria-current", "true");
  expect(await firstLink.evaluate((node, old) => node === old, firstNode)).toBe(true);
  expect(await secondLink.evaluate((node, old) => node === old, secondNode)).toBe(true);
});

test("the manual form step requires a visible headword", async ({ page }) => {
  await page.goto("/new/meaning");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    await new LocalStore().put(
      "drafts",
      "current",
      newDraft({ kind: "other", text: "A visible meaning." }),
    );
  });
  await page.goto("/new/form");
  const spelling = page.getByLabel("Spelling", { exact: true });
  const use = page.getByRole("button", { name: /^Use / });
  await spelling.fill("\u3164");
  await expect(use).toBeDisabled();
  await spelling.fill("brodax");
  await expect(use).toBeEnabled();
  await use.click();
  await expect(page).toHaveURL(/\/new\/places$/);
});

test("holds on main: profile error falls back to fingerprint and link stays usable", async ({
  page,
}) => {
  const f = fixture();
  await page.route(
    `**/api/v1/identities/${encodeURIComponent(f.identities.curator)}*`,
    (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/activity")) return route.fallback();
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "failed", message: "boom" } }),
      });
    },
  );
  await page.goto("/rafsi/cku");
  const claimed = page
    .locator(".claim-source")
    .locator(`a.identity-link[href="/identity/${encodeURIComponent(f.identities.curator)}"]`);
  await expect(claimed).toBeVisible();
  await expect(claimed).toHaveText(
    `${f.identities.curator.slice(8, 12)}…${f.identities.curator.slice(-4)}`,
  );
  await expect(claimed).toHaveAttribute(
    "title",
    fingerprintText(f.identities.curator),
  );
});

test("invisible text is refused in reports, profile names, and required wizard fields, while visible marks and empty optional names stay allowed", async ({
  page,
}) => {
  const f = fixture();
  const me = await createIdentity(page);

  // 1. Report explanation: U+200B, U+2800, U+3164, mixed blanks, and invisible code.
  await navigateInApp(page, `/identity/${encodeURIComponent(f.identities.author)}`);
  await expect(page.getByRole("button", { name: "Report abuse" })).toBeVisible();
  await page.getByRole("button", { name: "Report abuse" }).click();
  const dialog = page.getByRole("dialog", { name: "Report identity abuse" });
  await expect(dialog).toBeVisible();
  const explanation = dialog.getByRole("textbox", { name: "Explanation" });
  const previewReport = dialog.getByRole("button", {
    name: "Preview the public report",
  });

  for (const blank of ["\u200b", "\u2800", "\u3164", " \u200b\u2800\u3164"]) {
    await explanation.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(blank);
    await previewReport.click();
    const alert = dialog.getByRole("alert").first();
    await expect(alert).toHaveText(
      "Write an explanation before the preview. A report needs one.",
    );
    await expect(alert).toBeVisible();
    await expect(explanation).toBeFocused();
    await expect(explanation).toHaveAttribute("aria-invalid", "true");
    await expect(
      dialog.getByRole("button", { name: "Sign and publish the report" }),
    ).toHaveCount(0);
  }

  // Invisible code node in report explanation: use the Insert code toolbar action.
  await explanation.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await dialog.getByRole("button", { name: "Insert code", exact: true }).click();
  const codeDialog = page.getByRole("dialog", { name: "Insert code" });
  await codeDialog.getByLabel("Code", { exact: true }).fill("\u200b");
  await codeDialog.getByRole("button", { name: "Insert" }).click();
  await previewReport.click();
  await expect(dialog.getByRole("alert").first()).toHaveText(
    "Write an explanation before the preview. A report needs one.",
  );
  await expect(
    dialog.getByRole("button", { name: "Sign and publish the report" }),
  ).toHaveCount(0);

  // Visible correction (combining mark U+20DD and normal word with joining mark) clears the error
  // and keeps exact text in the preview.
  await explanation.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText("\u20dd \u0915\u200d\u0937");
  await expect(dialog.getByRole("alert").first()).toBeHidden();
  await previewReport.click();
  const previewDialog = page.getByRole("dialog", {
    name: "Preview the public report",
  });
  await expect(previewDialog).toContainText("\u20dd \u0915\u200d\u0937");
  await previewDialog.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Discard report" }).click();

  // 2. Profile name: nonempty invisible names refused, empty optional name allowed, visible correction accepted.
  await navigateInApp(page, `/identity/${encodeURIComponent(me.identity)}`);
  const nameInput = page.getByLabel("Name", { exact: true });
  await expect(nameInput).toBeVisible();
  const previewProfile = page.getByRole("button", {
    name: "Preview the signed claim",
  });

  for (const blank of ["\u200b", "\u2800", "\u3164", " \u200b\u3164 "]) {
    await nameInput.fill(blank);
    await previewProfile.click();
    await expect(
      page.getByText("Enter a visible name or leave the name empty."),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Profile preview" }),
    ).toHaveCount(0);
  }

  // Empty optional name stays allowed.
  await nameInput.fill("");
  await previewProfile.click();
  await expect(
    page.getByText("Enter a visible name or leave the name empty."),
  ).toHaveCount(0);
  await expect(
    page.getByRole("region", { name: "Profile preview" }),
  ).toBeVisible();

  // Visible name with combining/joining marks stays exact in preview.
  await nameInput.fill("\u20dd \u0915\u200d\u0937");
  await previewProfile.click();
  const profilePreview = page.getByRole("region", { name: "Profile preview" });
  await expect(profilePreview).toBeVisible();
  await expect(profilePreview).toContainText("\u20dd \u0915\u200d\u0937");

  // 3. Required wizard definition text: invisible characters refused with "Write the definition."
  await page.goto("/new/editor");
  const headword = page.getByLabel("Headword", { exact: true });
  await expect(headword).toBeVisible();
  await headword.fill("brodax");
  await page.getByLabel("Type", { exact: true }).selectOption("other");
  const defEditor = page.getByRole("textbox", { name: "Definition text" });
  await defEditor.click();
  await page.keyboard.insertText("\u3164");
  await expect(page.getByText("Saved in this browser")).toBeVisible();
  await page.getByRole("link", { name: /Publish/ }).click();
  await expect(page.getByText("Write the definition.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Publish/ }),
  ).toBeDisabled();

  // Visible correction clears the error.
  await page.getByRole("link", { name: /Places|Editor/ }).first().click();
  const defEditorAgain = page.getByRole("textbox", { name: "Definition text" });
  await expect(defEditorAgain).toBeVisible();
  await defEditorAgain.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText("A visible meaning.");
  await expect(page.getByText("Saved in this browser")).toBeVisible();
  await page.getByRole("link", { name: /Publish/ }).click();
  await expect(page.getByText("Write the definition.")).toHaveCount(0);
});
