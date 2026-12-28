import { expect, test, type Page } from "@playwright/test";
import { acceptFirstSignature, createIdentity, PASSPHRASE } from "./helpers.ts";
import { openInApp } from "./retire-rig.ts";

const status = (page: Page) => page.locator("#app > [role=status]");

async function outboxBodies(page: Page): Promise<unknown[]> {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    return items.map((item: { transport?: unknown }) =>
      JSON.parse(String(item.transport)).body,
    );
  });
}

/** Pauses matching requests so a test can finish them in a chosen order. */
async function park(page: Page, pattern: string) {
  const release: Array<(() => void) | undefined> = [];
  await page.route(pattern, async (route) => {
    await new Promise<void>((done) => {
      release.push(done);
    });
    await route.continue().catch(() => {});
  });
  return {
    release,
    async until(count: number) {
      await expect.poll(() => release.length).toBeGreaterThanOrEqual(count);
    },
    finish(index: number) {
      const done = release[index];
      release[index] = undefined;
      done?.();
    },
    finishAll() {
      for (const [index, done] of release.entries()) {
        release[index] = undefined;
        done?.();
      }
    },
  };
}

async function previewProfile(page: Page, name: string, links: string) {
  await page.getByRole("link", { name: "Edit public profile" }).click();
  const editor = page.getByRole("region", { name: "Edit public profile" });
  await editor.getByLabel("Name", { exact: true }).fill(name);
  await editor.getByLabel("Links", { exact: true }).fill(links);
  await editor
    .getByRole("button", { name: "Preview the signed claim" })
    .click();
  await expect(page.getByRole("region", { name: "Profile preview" })).toContainText(
    name,
  );
  return editor;
}

test("an edit after a profile preview ends that approval, and a new preview signs only the correction", async ({
  page,
}) => {
  await createIdentity(page);
  const editor = await previewProfile(
    page,
    "Initial name",
    "https://example.org/remove",
  );
  const name = editor.getByLabel("Name", { exact: true });
  const links = editor.getByLabel("Links", { exact: true });
  await name.fill("My correction");
  await links.fill("");
  await name.fill("Initial name");
  await expect(editor).toContainText("Changed. Preview again.");
  await expect(
    page.getByRole("button", { name: "Sign and publish the profile" }),
  ).toHaveCount(0);
  await expect(name).toHaveValue("Initial name");
  await expect(links).toHaveValue("");
  await name.fill("My correction");
  await editor
    .getByRole("button", { name: "Preview the signed claim" })
    .click();
  const preview = page.getByRole("region", { name: "Profile preview" });
  await expect(preview).toContainText("My correction");
  await expect(
    preview.getByRole("link", { name: "https://example.org/remove" }),
  ).toHaveCount(0);
  await expect(preview.getByRole("link", { name: "CC0 1.0" })).toBeVisible();
  await preview
    .getByRole("button", { name: "Sign and publish the profile" })
    .click();
  await acceptFirstSignature(page);
  await expect(status(page)).toHaveText("The profile is signed and published.");
  expect(await outboxBodies(page)).toEqual([
    {
      name: "My correction",
      bio: [],
      links: [],
    },
  ]);
});

test("an edit during the history check signs nothing", async ({ page }) => {
  await createIdentity(page);
  const editor = await previewProfile(
    page,
    "Held Name",
    "https://example.org/held",
  );
  const held = await park(page, "**/api/v1/identity-heads/**");
  try {
    await page
      .getByRole("button", { name: "Sign and publish the profile" })
      .click();
    await acceptFirstSignature(page);
    await held.until(1);
    await editor.getByLabel("Name", { exact: true }).fill("During History");
    held.finish(0);
    await expect(status(page)).toHaveText("Review the changes before signing.");
    expect(await outboxBodies(page)).toEqual([]);
    await expect(editor.getByLabel("Name", { exact: true })).toHaveValue(
      "During History",
    );
  } finally {
    held.finishAll();
  }
});

test("cancelling the first-signature notice and then editing ends the approval", async ({
  page,
}) => {
  await createIdentity(page);
  const editor = await previewProfile(
    page,
    "Before notice",
    "https://example.org/notice",
  );
  await page
    .getByRole("button", { name: "Sign and publish the profile" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await dialog.getByRole("button", { name: "Not now" }).click();
  await expect(dialog).toHaveCount(0);
  await editor.getByLabel("Name", { exact: true }).fill("After notice");
  await expect(editor).toContainText("Changed. Preview again.");
  await expect(
    page.getByRole("button", { name: "Sign and publish the profile" }),
  ).toHaveCount(0);
  expect(await outboxBodies(page)).toEqual([]);
});

test("cancelling unlock and then editing ends the approval", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  const editor = await previewProfile(
    page,
    "Before unlock",
    "https://example.org/unlock",
  );
  await page
    .getByRole("button", { name: "Sign and publish the profile" })
    .click();
  const dialog = page.getByRole("dialog", { name: "Unlock your key" });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await editor.getByLabel("Name", { exact: true }).fill("After unlock");
  await expect(editor).toContainText("Changed. Preview again.");
  await expect(
    page.getByRole("button", { name: "Sign and publish the profile" }),
  ).toHaveCount(0);
  await page.goto("/identity");
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  expect(await outboxBodies(page)).toEqual([]);
});

test("changing the rafsi during lookup does not preview or sign the old spelling", async ({
  page,
}) => {
  await createIdentity(page);
  await page.goto("/claim/gerna");
  const held = await park(page, "**/api/v1/packages/**");
  try {
    await page.getByLabel("Rafsi spelling").fill("baj");
    await page.getByRole("button", { name: "Check claims and preview" }).click();
    await held.until(1);
    await page.getByLabel("Rafsi spelling").fill("bra");
    held.finish(0);
    await expect
      .poll(async () => page.locator("main").innerText())
      .not.toContain("Checking retained claims");
    await expect(page.locator("main")).toContainText("Changed. Preview again.");
    await expect(page.locator("main")).not.toContainText("Claim baj");
    await expect(
      page.getByRole("button", { name: "Sign and publish the claim" }),
    ).toHaveCount(0);
    await expect(page.getByLabel("Rafsi spelling")).toHaveValue("bra");
    expect(await outboxBodies(page)).toEqual([]);
  } finally {
    held.finishAll();
  }
});

test("a later rafsi lookup finishes before the earlier one and the old result does not return", async ({
  page,
}) => {
  await createIdentity(page);
  await page.goto("/claim/gerna");
  const held = await park(page, "**/api/v1/packages/**");
  try {
    await page.getByLabel("Rafsi spelling").fill("baj");
    const check = page.getByRole("button", {
      name: "Check claims and preview",
    });
    await check.click();
    await held.until(1);
    await page.getByLabel("Rafsi spelling").fill("bra");
    await expect(check).toBeEnabled();
    await check.click();
    await held.until(2);
    held.finish(1);
    await expect(page.locator("main")).toContainText("Claim bra for");
    await expect(
      page.getByRole("button", { name: "Sign and publish the claim" }),
    ).toBeVisible();
    held.finish(0);
    await expect(page.locator("main")).toContainText("Claim bra for");
    await expect(page.locator("main")).not.toContainText("Claim baj");
    await expect(page.getByLabel("Rafsi spelling")).toHaveValue("bra");
  } finally {
    held.finishAll();
  }
});

test("a pending claim names the pair and the endorsement, and creating a key signs that copy", async ({
  page,
}) => {
  await page.goto("/claim/gerna");
  await page.getByLabel("Rafsi spelling").fill("gen");
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  await page.getByRole("button", { name: "Sign and publish the claim" }).click();
  await expect(
    page.getByText(
      "Claiming gen for gerna and endorsing that pair will continue after you create or import a key.",
    ),
  ).toBeVisible();
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  await acceptFirstSignature(page);
  await expect(status(page)).toContainText(
    "Published the claim gen for gerna with your endorsement.",
  );
  const bodies = await outboxBodies(page);
  expect(JSON.stringify(bodies)).toContain('"rafsi":"gen"');
  expect(JSON.stringify(bodies)).not.toContain("bra");
  expect(JSON.stringify(bodies)).not.toContain("baj");
});

test("a reload drops a pending claim and creating a key signs nothing", async ({
  page,
}) => {
  await page.goto("/claim/gerna");
  await page.getByLabel("Rafsi spelling").fill("ger");
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  await page.getByRole("button", { name: "Sign and publish the claim" }).click();
  await expect(page.getByText(/Claiming ger for gerna/)).toBeVisible();
  await page.reload();
  await expect(page.getByText(/Claiming ger for gerna/)).toHaveCount(0);
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await expect(status(page)).not.toContainText("Published the claim");
  expect(await outboxBodies(page)).toEqual([]);
});

async function previewClaim(page: Page, spelling: string, rafsi: string) {
  await openInApp(page, `/claim/${spelling}`);
  await page.getByLabel("Rafsi spelling").fill(rafsi);
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  await expect(
    page.getByRole("button", { name: "Sign and publish the claim" }),
  ).toBeVisible();
}

test("Cancel during the history check signs nothing of the claim", async ({
  page,
}) => {
  await createIdentity(page);
  await previewClaim(page, "cukta", "cuk");
  const held = await park(page, "**/api/v1/identity-heads/**");
  try {
    await page
      .getByRole("button", { name: "Sign and publish the claim" })
      .click();
    await acceptFirstSignature(page);
    await held.until(1);
    await page.getByRole("link", { name: "Cancel" }).click();
    held.finish(0);
    await expect(status(page)).toHaveText("Review the changes before signing.");
    await previewClaim(page, "cukta", "cku");
    expect(JSON.stringify(await outboxBodies(page))).not.toContain('"rafsi":"cuk"');
  } finally {
    held.finishAll();
  }
});

test("leaving the page during the history check signs nothing of the profile", async ({
  page,
}) => {
  await createIdentity(page);
  await previewProfile(page, "Abandoned Name", "https://example.org/abandoned");
  const held = await park(page, "**/api/v1/identity-heads/**");
  try {
    await page
      .getByRole("button", { name: "Sign and publish the profile" })
      .click();
    await acceptFirstSignature(page);
    await held.until(1);
    await openInApp(page, "/about");
    held.finish(0);
    await expect
      .poll(async () => JSON.stringify(await outboxBodies(page)))
      .not.toContain("Abandoned Name");
    expect(JSON.stringify(await outboxBodies(page))).not.toContain("Abandoned Name");
  } finally {
    held.finishAll();
  }
});

for (const kind of ["profile", "claim"] as const)
  test(`a key change in another tab does not end or repeat the signing of a ${kind}`, async ({
    page,
  }) => {
    // The claim is published, so it has a word that no other test reads.
    await createIdentity(page);
    if (kind === "profile") await previewProfile(page, "Kept Name", "");
    else await previewClaim(page, "kumfa", "kum");
    const held = await park(page, "**/api/v1/identity-heads/**");
    // The other tab tells every tab to drop its saved answers.
    const forget = () =>
      page.evaluate(() =>
        new BroadcastChannel("jbovlacku-key-changes").postMessage(null),
      );
    try {
      await forget();
      await page
        .getByRole("button", { name: `Sign and publish the ${kind}` })
        .click();
      await acceptFirstSignature(page);
      await held.until(1);
      await forget();
      held.finishAll();
      await page.unroute("**/api/v1/identity-heads/**");
      await expect(status(page)).toContainText(
        kind === "profile"
          ? "The profile is signed and published."
          : "Published the claim kum for kumfa with your endorsement.",
      );
      await forget();
      expect(await outboxBodies(page)).toHaveLength(kind === "profile" ? 1 : 2);
    } finally {
      held.finishAll();
    }
  });

test("leaving during the unlock prompt signs nothing", async ({ page }) => {
  await createIdentity(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  await previewClaim(page, "cukta", "cuk");
  await page.getByRole("button", { name: "Sign and publish the claim" }).click();
  const dialog = page.getByRole("dialog", { name: "Unlock your key" });
  await expect(dialog).toBeVisible();
  await openInApp(page, "/about");
  // Completing the unlock after leaving the page signs nothing.
  await dialog.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(JSON.stringify(await outboxBodies(page))).not.toContain('"rafsi":"cuk"');
});

test("declining the first-signature notice signs nothing of the claim", async ({
  page,
}) => {
  await createIdentity(page);
  await previewClaim(page, "cukta", "cuk");
  await page.getByRole("button", { name: "Sign and publish the claim" }).click();
  const notice = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await notice.getByRole("button", { name: "Not now", exact: true }).click();
  await expect(notice).toHaveCount(0);
  expect(JSON.stringify(await outboxBodies(page))).not.toContain('"rafsi":"cuk"');
});

test("leaving the key page abandons the waiting claim", async ({ page }) => {
  await page.goto("/about");
  await previewClaim(page, "gerna", "gen");
  await page.getByRole("button", { name: "Sign and publish the claim" }).click();
  await expect(page.getByText(/Claiming gen for gerna/)).toBeVisible();
  // Leaving the key page without creating a key abandons the wait.
  await openInApp(page, "/about");
  await openInApp(page, "/identity");
  await expect(page.getByText(/Claiming gen for gerna/)).toHaveCount(0);
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  expect(JSON.stringify(await outboxBodies(page))).not.toContain('"rafsi":"gen"');
});

test("leaving the key page during a resumed claim's history check signs nothing", async ({
  page,
}) => {
  await page.goto("/claim/gerna");
  await page.getByLabel("Rafsi spelling").fill("gen");
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  await expect(
    page.getByRole("button", { name: "Sign and publish the claim" }),
  ).toBeVisible();
  const held = await park(page, "**/api/v1/identity-heads/**");
  try {
    await page
      .getByRole("button", { name: "Sign and publish the claim" })
      .click();
    await expect(page.getByText(/Claiming gen for gerna/)).toBeVisible();
    await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
    await page.getByRole("button", { name: "Create a key" }).click();
    await acceptFirstSignature(page);
    await held.until(1);
    // The claim resumes on the key page; leaving it ends the attempt.
    await openInApp(page, "/about");
    held.finish(0);
    await expect(status(page)).toHaveText("Review the changes before signing.");
    expect(JSON.stringify(await outboxBodies(page))).not.toContain('"rafsi":"gen"');
  } finally {
    held.finishAll();
  }
});
