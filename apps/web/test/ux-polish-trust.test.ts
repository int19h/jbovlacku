import { test, expect, type Page } from "@playwright/test";
import {
  acceptFirstSignature,
  createIdentity,
  fixture,
  openWord,
  settledPerson,
  transferFixture,
} from "./helpers.ts";

/** Chooses the personal view on the Trust page. */
async function choosePersonal(page: Page) {
  await page.goto("/trust");
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
}

/** Saves a private Trust or Ignore choice from the open person page. */
async function choosePrivately(page: Page, mode: "Trust" | "Ignore") {
  await page.getByRole("button", { name: `${mode} their judgments` }).click();
  const panel = page.getByRole("region", { name: new RegExp(`^${mode} `) });
  await panel.getByRole("radio", { name: /Just for me/ }).check();
  await panel.getByRole("button", { name: mode, exact: true }).click();
  await expect(page.getByRole("status")).toContainText(
    mode === "Trust" ? "Saved as a private rule" : "Saved as a private block",
  );
}

test("the trust page keeps the long explanation in a closed disclosure", async ({
  page,
}) => {
  await page.goto("/trust");
  await expect(
    page.getByText("Whose judgments order the definitions you see."),
  ).toBeVisible();
  const explanation = page.getByText(
    /The personal view asks this server for the public ranking inputs of each word that you open/,
  );
  await expect(explanation).toBeHidden();
  await page.getByText("How the two views work", { exact: true }).click();
  await expect(explanation).toBeVisible();
  // The Trust page still says how a private Ignore and a public clear interact.
  await expect(
    page.getByText(/A private Ignore stays until you remove it/),
  ).toBeVisible();
});

test("the trust panel names the person as the page heading does", async ({
  page,
}) => {
  const f = fixture();
  await page.goto(`/identity/${encodeURIComponent(f.identities.author)}`);
  const heading = (await page.locator("main h1").textContent())!.trim();
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  await expect(
    page.getByRole("region", { name: /^Trust / }).getByRole("heading"),
  ).toHaveText(`Trust ${heading}`);
});

test("the person page names each choice in plain words", async ({ page }) => {
  const f = fixture();
  await createIdentity(page);
  await page.goto(`/identity/${encodeURIComponent(f.identities.author)}`);
  const choices = choicesLine(page);
  await expect(choices).toHaveCount(0);
  await choosePrivately(page, "Trust");
  await choosePrivately(page, "Ignore");
  // The line is built when the page loads.
  await openPerson(page, f.identities.curator);
  await openPerson(page, f.identities.author);
  await expect(choices).toHaveText(
    "Your choices: Trusted privately for all judgments; Ignored privately for all judgments. Manage on the Trust page",
  );
  await expect(choices).not.toContainText("*");
});

test("the reviewer table names the reader as you", async ({ page }) => {
  const f = fixture();
  await createIdentity(page);
  await page.goto(`/identity/${encodeURIComponent(f.identities.author)}`);
  await choosePrivately(page, "Trust");
  await choosePersonal(page);
  await openWord(page, "cukta");
  const third = page.locator("article.definition", {
    hasText: "Third meaning",
  });
  await expect(
    third.getByRole("img", { name: /in your personal view$/ }),
  ).toBeVisible();
  await third.locator("details.judgment-details summary").click();
  const reviewers = third.getByRole("region", { name: "Reviewers" });
  // Other suites on the shared server can add reviewers, so the row is
  // found by the author's link in its first cell.
  const authorRow = reviewers.getByRole("row").filter({
    has: page.locator(
      `td:first-child a[href="/identity/${encodeURIComponent(f.identities.author)}"]`,
    ),
  });
  // Other suites can also trust the author publicly, so the reader can be
  // one of several named trusters.
  await expect(authorRow).toContainText(/trusted by [^·]*\byou\b/);
  await expect(authorRow.getByRole("link", { name: "you" })).toHaveAttribute(
    "href",
    /^\/identity\/ed25519/,
  );
});

test("an empty report explanation says why the preview did not open", async ({
  page,
}) => {
  const f = fixture();
  await createIdentity(page);
  await page.goto(`/identity/${encodeURIComponent(f.identities.author)}`);
  await page.getByRole("button", { name: "Report abuse" }).click();
  const dialog = page.getByRole("dialog", { name: "Report identity abuse" });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("button", { name: "Preview the public report" })
    .click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toHaveText(
    "Write an explanation before the preview. A report needs one.",
  );
  await expect(alert).toBeVisible();
  const explanation = dialog.getByRole("textbox", { name: "Explanation" });
  await expect(explanation).toBeFocused();
  await expect(explanation).toHaveAttribute("aria-invalid", "true");
  // The field's description includes the reason.
  await expect(explanation).toHaveAccessibleDescription(
    /Write an explanation before the preview\. A report needs one\./,
  );
  await explanation.pressSequentially("Many fake keys.");
  await expect(alert).toBeHidden();
  await expect(explanation).not.toHaveAccessibleDescription(
    /Write an explanation before the preview/,
  );
  await dialog
    .getByRole("button", { name: "Preview the public report" })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Preview the public report" }),
  ).toContainText("Many fake keys.");
});

/** The line with the reader's choices on a person page, built when it loads. */
const choicesLine = (page: Page) =>
  page.locator("main p", { hasText: "Manage on the Trust page" });
/** Opens a person page inside the app, so the key stays unlocked. */
const openPerson = (page: Page, subject: string) =>
  page.evaluate(
    async (subject) =>
      (await import(String("/src/app/router.ts"))).navigate(
        `/identity/${encodeURIComponent(subject)}`,
      ),
    subject,
  );

// A name with a right-to-left override, a name that closes an isolate early
// and then reverses the text after it, a name of only an override, and a
// name of only a zero-width space. The unlock sentence names the person by
// the short identity, and the heading keeps the literal name.
for (const name of ["\u202eecila", "Dana\u2069\u202e", "\u202e", "\u200b"])
  test(`the unlock request names the person by the short identity for the profile name ${JSON.stringify(name)}`, async ({
    page,
  }) => {
    const f = fixture();
    await page.route(
      `**/api/v1/identities/${encodeURIComponent(f.identities.author)}*`,
      async (route) => {
        if (new URL(route.request().url()).pathname.endsWith("/activity"))
          return route.continue();
        const response = await route.fetch();
        const json = await response.json();
        json.profile = {
          state: "known",
          claims: [
            {
              event: `jve1:${"a".repeat(64)}`,
              issuer: f.identities.author,
              body_hash: null,
              body: { name, bio: [], links: [] },
              body_status: "present",
            },
          ],
          claims_count: 1,
          claims_complete: true,
        };
        await route.fulfill({ response, json });
      },
    );
    await page.goto(`/identity/${encodeURIComponent(f.identities.author)}`);
    await expect(page.locator("main h1")).toHaveText(name);
    await page.getByRole("button", { name: "Trust their judgments" }).click();
    // The panel title holds the literal name, which may be invisible.
    const panel = page.getByRole("region", { name: /^Trust\b/ });
    await panel.getByRole("radio", { name: /Publicly/ }).check();
    await panel.getByRole("button", { name: "Trust", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Trust", exact: true })
      .click();
    await expect(page).toHaveURL(/\/identity$/);
    await expect(
      page.getByText(/will continue after you create or import a key/),
    ).toHaveText(
      `Trusting ${f.identities.author.slice(8, 12)}…${f.identities.author.slice(-4)} publicly will continue after you create or import a key.`,
    );
  });

/** Saves a private Trust rule for all judgments under another issuer key. */
async function saveForeignRule(page: Page, issuer: string, subject: string) {
  await page.evaluate(
    async ({ issuer, subject }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      const overlay = await store.overlay();
      overlay.trust.push({
        issuer,
        subject,
        value: "heed",
        scope: { kind: "*", word: "*", language: "*" },
        weight: null,
      });
      await store.setOverlay(overlay);
    },
    { issuer, subject },
  );
}

test("an open explanation stays open when a Remove renders the Trust page again", async ({
  page,
}) => {
  const f = fixture();
  await page.setViewportSize({ width: 360, height: 640 });
  await createIdentity(page);
  await saveForeignRule(page, f.identities.rootB, f.identities.curator);
  await saveForeignRule(page, f.identities.rootB, f.identities.delegate);
  await page.goto("/trust");
  const remove = page.getByRole("button", { name: "Remove", exact: true });
  await expect(remove).toHaveCount(2);
  await page.getByText("How the two views work", { exact: true }).click();
  const explanation = page.getByText(
    /The personal view asks this server for the public ranking inputs of each word that you open/,
  );
  await expect(explanation).toBeVisible();
  // The first rule stays. Its place must not change when the page renders
  // again after the second rule is removed.
  const kept = page.locator("main .row").first();
  const top = () =>
    kept.evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  const before = await top();
  await remove.last().click();
  await expect(remove).toHaveCount(1);
  await expect(explanation).toBeVisible();
  await expect(page.locator("main details.disclosure").first()).toHaveAttribute(
    "open",
    "",
  );
  // Within half a pixel: Firefox rounds layout positions differently.
  expect(await top()).toBeCloseTo(before, 0);
});

// The reader opens or closes the explanation while a Remove is saving. The
// save finishes after the open state changed and before the toggle event.
for (const startOpen of [false, true])
  test(`a Remove that finishes right after the reader ${startOpen ? "closes" : "opens"} the explanation keeps that choice`, async ({
    page,
  }) => {
    const f = fixture();
    await page.setViewportSize({ width: 360, height: 640 });
    await createIdentity(page);
    await saveForeignRule(page, f.identities.rootB, f.identities.curator);
    await saveForeignRule(page, f.identities.rootB, f.identities.delegate);
    await page.goto("/trust");
    const remove = page.getByRole("button", { name: "Remove", exact: true });
    const summary = page.locator("summary", {
      hasText: "How the two views work",
    });
    const details = page.locator("details").filter({ has: summary });
    await expect(remove).toHaveCount(2);
    if (startOpen) {
      await summary.click();
      await expect(details.locator(".body p")).toHaveCount(4);
    }
    // The saved Remove waits until the open state of the current
    // explanation changes, then finishes before its toggle event.
    await page.evaluate(async (startOpen) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const update = LocalStore.prototype.updateOverlay;
      const old = [...document.querySelectorAll("main details")].find((node) =>
        node
          .querySelector("summary")
          ?.textContent?.includes("How the two views work"),
      ) as HTMLDetailsElement;
      const race = window as unknown as { saved?: boolean };
      const changed = new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (old.open === startOpen) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(old, { attributes: true, attributeFilter: ["open"] });
      });
      LocalStore.prototype.updateOverlay = async function (...args: unknown[]) {
        const result = await update.apply(this, args as never);
        race.saved = true;
        await changed;
        return result;
      };
    }, startOpen);
    await remove.last().click();
    await page.waitForFunction(
      () => (window as unknown as { saved?: boolean }).saved === true,
    );
    await summary.click();
    await expect(remove).toHaveCount(1);
    // Only the lists are drawn again, so the explanation keeps its state.
    const open = () =>
      details.evaluate((node) => (node as HTMLDetailsElement).open);
    expect(await open()).toBe(!startOpen);
    if (!startOpen) await expect(details.locator(".body p")).toHaveCount(4);
  });

test("an empty code span does not count as a report explanation", async ({
  page,
}) => {
  const f = fixture();
  await createIdentity(page);
  await page.goto(`/identity/${encodeURIComponent(f.identities.author)}`);
  await page.getByRole("button", { name: "Report abuse" }).click();
  const dialog = page.getByRole("dialog", { name: "Report identity abuse" });
  await dialog
    .getByRole("button", { name: "Preview the public report" })
    .click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toBeVisible();
  const field = dialog.getByRole("textbox", { name: "Explanation" });
  await field.click();
  await dialog
    .getByRole("button", { name: "Insert code", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: "Insert code" })
    .getByRole("button", { name: "Insert", exact: true })
    .click();
  await expect
    .poll(() => field.evaluate((n) => JSON.stringify((n as any).value)))
    .toContain('{"code":""}');
  await expect(alert).toBeVisible();
  await dialog
    .getByRole("button", { name: "Preview the public report" })
    .click();
  await expect(alert).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Sign and publish the report" }),
  ).toHaveCount(0);
});

test("a private rule from another key is not listed as the reader's choice", async ({
  page,
}) => {
  const f = fixture();
  await createIdentity(page);
  await saveForeignRule(page, f.identities.rootB, f.identities.delegate);
  await page.goto(`/identity/${encodeURIComponent(f.identities.delegate)}`);
  const line = choicesLine(page);
  await expect(line).toHaveText(
    "Private rules saved under another key: Trusted privately for all judgments. They apply only when you have a key and the ranking inputs connect it to that key. Manage on the Trust page",
  );
  await choosePrivately(page, "Ignore");
  await openPerson(page, f.identities.curator);
  await openPerson(page, f.identities.delegate);
  await expect(line).toHaveText(
    "Your choices: Ignored privately for all judgments. Private rules saved under another key: Trusted privately for all judgments. They apply only when you have a key and the ranking inputs connect it to that key. Manage on the Trust page",
  );
});

/**
 * Selects a successor key and saves a private Trust rule for the delegate
 * under its predecessor. The snapshot holds the signed handover.
 */
async function handoverRule(page: Page) {
  const data = await transferFixture(page, true);
  const subject = fixture().identities.delegate;
  await page.evaluate(
    async ({ data, subject }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.put("keys", "selected", data.successor);
      const overlay = await store.overlay();
      overlay.trust.push({
        issuer: data.old.identity,
        subject,
        scope: { kind: "*", word: "*", language: "*" },
        value: "heed",
        weight: null,
      });
      await store.setOverlay(overlay);
    },
    { data, subject },
  );
  return subject;
}

test("the person page counts a rule as the reader's own when the ranking inputs confirm its handover", async ({
  page,
}) => {
  const subject = await handoverRule(page);
  await choosePersonal(page);
  await openWord(page, "cukta");
  await expect(
    page
      .locator("article.definition")
      .first()
      .getByRole("img", { name: /in your personal view$/ }),
  ).toBeVisible();
  await openPerson(page, subject);
  await expect(choicesLine(page)).toHaveText(
    "Your choices: Trusted privately for all judgments. Manage on the Trust page",
  );
});

test("an anonymous reader keeps a private block and personal scores after reload", async ({
  page,
}) => {
  const fx = fixture();
  await page.goto("/about");
  await page.evaluate(async (curator) => {
    const { LocalStore, emptyOverlay } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    await store.setPreferences({ viewMode: "personal" });
    await store.setOverlay({
      ...emptyOverlay(),
      blocked: [{
        identity: curator,
        scope: { kind: "*", word: "*", language: "*" },
        saved_name: { name: "Curator", at: "2026-12-24T00:00:00.000Z" },
      }],
    });
  }, fx.identities.curator);
  await page.goto("/word/cukta");
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  const curated = page.locator("article.definition").filter({
    has: page.locator(`a[href="/definition/${encodeURIComponent(fx.definitions.cukta1)}"]`),
  });
  await expect(curated.locator(".score")).toHaveAttribute(
    "aria-label",
    /^Score 0: 0 for, 0 against, \d+ reviewers?, in your personal view$/,
  );
});

test("public trust Undo cannot sign twice while its first clear is pending", async ({
  page,
}) => {
  const subject = fixture().identities.author;
  await createIdentity(page);
  await openPerson(page, subject);
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Trust\b/ });
  await panel.getByRole("radio", { name: /Publicly/ }).check();
  await panel.getByRole("button", { name: "Trust", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Trust", exact: true })
    .click();
  await acceptFirstSignature(page);
  await expect(page.getByRole("status")).toContainText(
    "Signed. Others can build on it.",
  );
  await settledPerson(page);
  await page.getByRole("link", { name: /^Trust:/ }).click();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const cleared = new Set<string>();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() === "POST") {
      const { id, header } = route.request().postDataJSON().envelope;
      if (
        header.action.kind === "trust.set" &&
        header.action.subject === subject &&
        header.action.value === "clear"
      ) {
        cleared.add(id);
        await held;
      }
    }
    await route.continue();
  });
  try {
    // The page itself refuses the second press, before the signer.
    const refused = await undo.evaluate((node: HTMLButtonElement) => {
      node.click();
      const disabled = node.getAttribute("aria-disabled") === "true";
      node.dispatchEvent(new MouseEvent("click"));
      return disabled;
    });
    expect(refused).toBe(true);
    await expect.poll(() => cleared.size).toBe(1);
    // The saved clear already removed the row.
    await expect(undo).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator("#app > [role=status]")).toContainText(
    "Signed a clear.",
  );
  await expect(undo).toHaveCount(0);
  expect(cleared.size).toBe(1);
});

for (const [first, next] of [
  ["Trust", "Ignore"],
  ["Ignore", "Trust"],
  ["Trust", "Trust"],
] as const) {
  test(`person panel keeps ${next} after the earlier ${first} save`, async ({
    page,
  }) => {
    await createIdentity(page);
    await page.goto(
      `/identity/${encodeURIComponent(fixture().identities.author)}`,
    );
    await settledPerson(page);
    const opener = (mode: string) =>
      page.getByRole("button", { name: `${mode} their judgments` });
    const panel = (mode: string) =>
      page.getByRole("region", { name: new RegExp(`^${mode} `) });
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const original = LocalStore.prototype.updateOverlay;
      LocalStore.prototype.updateOverlay = async function (
        ...args: Parameters<typeof original>
      ) {
        await new Promise<void>((resolve) =>
          Object.assign(window, { finishPanelSave: resolve }),
        );
        return original.apply(this, args);
      };
    });
    await opener(first).click();
    await panel(first)
      .getByRole("button", { name: first, exact: true })
      .click();
    await page.waitForFunction(() => "finishPanelSave" in window);
    if (first === next)
      await panel(first).getByRole("button", { name: "Cancel" }).click();
    await opener(next).click();
    await panel(next)
      .getByRole("button", { name: /limit by language/ })
      .click();
    const word = panel(next).getByLabel("Word ID");
    await word.fill("cukta");
    await page.evaluate(() =>
      (window as unknown as { finishPanelSave: () => void }).finishPanelSave(),
    );
    await expect(page.locator(".status")).toContainText(/Saved as a private/);
    await expect(word).toHaveValue("cukta");
    await expect(word).toBeFocused();
    await expect(opener(next)).toHaveAttribute("aria-expanded", "true");
    await expect(opener(next === "Trust" ? "Ignore" : "Trust")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });
}

test("person panel keeps a failed save beside its choices and preserves outside focus", async ({
  page,
}) => {
  await createIdentity(page);
  await page.goto(
    `/identity/${encodeURIComponent(fixture().identities.author)}`,
  );
  await settledPerson(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    LocalStore.prototype.updateOverlay = async function () {
      await new Promise<void>((resolve) =>
        Object.assign(window, { finishPanelSave: resolve }),
      );
      throw new Error("The private choice could not be saved.");
    };
  });
  const opener = page.getByRole("button", { name: "Trust their judgments" });
  await opener.click();
  const panel = page.getByRole("region", { name: /^Trust / });
  await panel.getByRole("button", { name: "Trust", exact: true }).click();
  await page.waitForFunction(() => "finishPanelSave" in window);
  const outside = page.getByRole("button", { name: "Ignore their judgments" });
  await outside.focus();
  await page.evaluate(() =>
    (window as unknown as { finishPanelSave: () => void }).finishPanelSave(),
  );
  await expect(panel.getByRole("alert")).toHaveText(
    "The private choice could not be saved.",
  );
  await expect(outside).toBeFocused();
  await expect(opener).toHaveAttribute("aria-expanded", "true");
});

test("person panel closes its own save and restores its own opener", async ({ page }) => {
  await createIdentity(page);
  await page.goto(`/identity/${encodeURIComponent(fixture().identities.author)}`);
  await settledPerson(page);
  const ignore = page.getByRole("button", { name: "Ignore their judgments" });
  await ignore.click();
  const panel = page.getByRole("region", { name: /^Ignore / });
  await panel.getByRole("button", { name: "Ignore", exact: true }).press("Enter");
  await expect(panel).toHaveCount(0);
  await expect(ignore).toBeFocused();
  await expect(ignore).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Trust their judgments" })).toHaveAttribute("aria-expanded", "false");
});

test("trust focus reaches the heading when a private row is removed", async ({ page }) => {
  const f = fixture();
  await createIdentity(page);
  await saveForeignRule(page, f.identities.rootB, f.identities.curator);
  await page.goto("/trust");
  const remove = page.getByRole("button", { name: "Remove", exact: true });
  await remove.press("Enter");
  await expect(remove).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Trust", exact: true })).toBeFocused();
});

test("canceling unlock returns focus to the Trust page Undo", async ({
  page,
}) => {
  await createIdentity(page);
  await openPerson(page, fixture().identities.author);
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Trust\b/ });
  await panel.getByRole("radio", { name: /Publicly/ }).check();
  await panel.getByRole("button", { name: "Trust", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Trust", exact: true })
    .click();
  await acceptFirstSignature(page);
  await expect(page.locator(".status")).toContainText(
    "Signed. Others can build on it.",
  );
  // A fresh page locks the key. Use a short window to keep the heading off screen.
  await page.setViewportSize({ width: 390, height: 420 });
  await page.goto("/trust");
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await undo.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Unlock your key" });
  await dialog.getByRole("button", { name: "Cancel" }).press("Enter");
  await expect(dialog).toBeHidden();
  await expect(undo).toBeFocused();
  await expect(undo).toBeInViewport();
  await expect(undo).toBeEnabled();
});

test("person panel holds its choices until a save fails", async ({ page }) => {
  await page.goto(
    `/identity/${encodeURIComponent(fixture().identities.author)}`,
  );
  await settledPerson(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    LocalStore.prototype.updateOverlay = async function () {
      await new Promise<void>((resolve) =>
        Object.assign(window, { finishPanelSave: resolve }),
      );
      throw new Error("The private choice could not be saved.");
    };
  });
  await page.getByRole("button", { name: "Ignore their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Ignore / });
  await panel.getByRole("button", { name: /limit by language/ }).click();
  const word = panel.getByLabel("Word ID");
  await word.fill("cukta");
  await panel.getByRole("button", { name: "Ignore", exact: true }).press("Enter");
  await page.waitForFunction(() => "finishPanelSave" in window);
  await word.press("a");
  await expect.soft(word).toHaveValue("cukta", { timeout: 1000 });
  for (const choice of [
    word,
    panel.getByLabel("Definition language"),
    panel.getByLabel("Kind", { exact: true }),
    panel.getByRole("radio", { name: /Publicly/ }),
    panel.getByRole("radio", { name: /Just for me/ }),
  ]) {
    await expect.soft(choice).toBeDisabled({ timeout: 1000 });
  }
  await expect(panel.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Trust their judgments" })).toBeEnabled();
  await page.evaluate(() =>
    (window as unknown as { finishPanelSave: () => void }).finishPanelSave(),
  );
  await expect(panel.getByRole("alert")).toHaveText(
    "The private choice could not be saved.",
  );
  await word.fill("klama");
  await expect(word).toHaveValue("klama");
  await panel.getByRole("radio", { name: /Publicly/ }).check();
});

test("person panel scope button keeps focus while opening and closing", async ({
  page,
}) => {
  await page.goto(
    `/identity/${encodeURIComponent(fixture().identities.author)}`,
  );
  await settledPerson(page);
  await page.getByRole("button", { name: "Ignore their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Ignore / });
  const show = panel.getByRole("button", { name: /limit by language/ });
  const hide = panel.getByRole("button", { name: "hide scope fields" });
  await show.press("Enter");
  await expect(panel.getByLabel("Word ID")).toBeVisible();
  await expect.soft(hide).toBeFocused({ timeout: 1000 });
  await hide.press("Enter");
  await expect(panel.getByLabel("Word ID")).toBeHidden();
  await expect(show).toBeFocused({ timeout: 1000 });
});
