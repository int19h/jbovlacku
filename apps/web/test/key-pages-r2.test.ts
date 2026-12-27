import { test, expect, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  corePath,
  createIdentity,
  createSuccessor,
  transferFixture,
} from "./helpers.ts";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const status = (page: Page) => page.locator("#app > [role=status]");

async function setTextScale(page: Page, zoom: 1 | 2) {
  await page.evaluate((zoom) => {
    document.documentElement.style.fontSize = zoom === 2 ? "32px" : "";
  }, zoom);
}

async function boxSizes(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("label.check input")].map((node) => {
      const rect = (node as HTMLElement).getBoundingClientRect();
      const label = node.closest("label");
      return {
        w: Math.round(rect.width * 10) / 10,
        h: Math.round(rect.height * 10) / 10,
        extras: label ? label.children.length - 1 : 0,
      };
    }),
  );
}

function expectBoxes(
  boxes: { w: number; h: number; extras: number }[],
  minimum: number,
) {
  expect(boxes.length).toBeGreaterThanOrEqual(minimum);
  for (const box of boxes) {
    expect(box.w).toBeGreaterThanOrEqual(19);
    expect(box.w).toBeLessThanOrEqual(21);
    expect(box.h).toBeGreaterThanOrEqual(19);
    expect(box.h).toBeLessThanOrEqual(21);
    expect(box.extras).toBeLessThanOrEqual(1);
  }
}

async function measure(page: Page, minimum: number) {
  const previous = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  const found: Record<string, { w: number; h: number; extras: number }[]> = {};
  for (const zoom of [1, 2] as const) {
    await setTextScale(page, zoom);
    found[String(zoom)] = await boxSizes(page);
    expectBoxes(found[String(zoom)], minimum);
  }
  await setTextScale(page, 1);
  if (previous) await page.setViewportSize(previous);
  return found;
}

const busyBody = JSON.stringify({
  code: "busy",
  message: "The history read failed.",
  event: null,
  field: null,
});

async function failHeads(page: Page) {
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: busyBody,
    }),
  );
}

test("approval boxes stay 20 px at 390 px", async ({ page }) => {
  test.setTimeout(180000);
  await createIdentity(page);
  await page.getByText("Offline signing", { exact: true }).click();
  await expect(
    page.getByRole("checkbox", {
      name: "Sign from history saved in this browser only",
    }),
  ).toBeVisible();
  await measure(page, 1);

  await page.getByRole("link", { name: /^Report ed25519 / }).click();
  await expect(
    page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }),
  ).toBeVisible();
  await measure(page, 2);

  await page.goto("/identity");
  await page.getByRole("link", { name: "Start", exact: true }).click();
  await createSuccessor(page);
  await expect(page.getByRole("checkbox")).toHaveCount(3);
  await measure(page, 3);
});

test("cards keep a gap and one handover", async ({ page }) => {
  test.setTimeout(180000);
  await createIdentity(page);
  await page.getByRole("link", { name: "Start", exact: true }).click();
  await createSuccessor(page);
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await expect(status(page)).toContainText("This browser switched from");
  await page.reload();
  const leads = page.locator("main").getByText(/^Old key /);
  await expect(leads).toHaveCount(1);
  const card = page.getByRole("region", { name: "Handover status" });
  await expect(card).toHaveClass(/\bstack\b/);
  expect(await card.evaluate((node) => getComputedStyle(node).gap)).toBe(
    "12px",
  );
  const gap = await card.evaluate((node) => {
    const next = node.nextElementSibling;
    if (!next) return -1;
    return (
      next.getBoundingClientRect().top - node.getBoundingClientRect().bottom
    );
  });
  expect(gap).toBeGreaterThanOrEqual(11);
  expect(gap).toBeLessThanOrEqual(13);
});

test("focus stays on the approval, the dialog, and a failed read", async ({
  page,
}) => {
  test.setTimeout(180000);
  await createIdentity(page);
  await page.getByRole("link", { name: /^Report ed25519 / }).click();
  const stolen = page.getByRole("checkbox", {
    name: /I'm reporting .+ as stolen/,
  });
  await stolen.focus();
  await stolen.press("Space");
  await expect(stolen).toBeFocused();
  expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe(
    "BODY",
  );

  await page
    .getByRole("checkbox", { name: /disabling all authority/ })
    .check();
  await failHeads(page);
  const sign = page.getByRole("button", { name: "Sign the notice" });
  await sign.click();
  await expect(status(page)).toContainText("Could not check the history.");
  await expect(sign).toBeFocused();
  await page.unroute("**/api/v1/identity-heads/**");

  // A full load starts locked. The Lock button is only on an unlocked page.
  await page.goto("/identity");
  await page.getByRole("link", { name: /^Report ed25519 / }).click();
  await page
    .getByRole("checkbox", { name: /I'm reporting .+ as stolen/ })
    .check();
  await page
    .getByRole("checkbox", { name: /disabling all authority/ })
    .check();
  await page.getByRole("button", { name: "Sign the notice" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Sign the notice" }),
  ).toBeFocused();
});

test("show record names the word and the rafsi it just read", async ({
  page,
}) => {
  test.setTimeout(180000);
  const identity = await createIdentity(page);
  const posted = await page.evaluate(
    async ({ corePath, passphrase }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { newDraft, draftToBody } = await import(
        String("/src/model/draft.ts")
      );
      const { rafsiClaim } = await import(String("/src/model/record-check.ts"));
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      const backup = await store.get("keys", "selected");
      const key = await unlockKey(backup, passphrase, true);
      const built = draftToBody(
        newDraft({
          spelling: "brodu",
          kind: "gismu",
          meaning: "A disposable meaning.",
          text: "A disposable meaning.",
          structured: false,
          step: 5,
        }),
      );
      const blocking = built.problems.filter(
        (problem: { blocking: boolean }) => problem.blocking,
      );
      if (!built.body || !built.wordId || blocking.length)
        throw new Error(
          blocking
            .map((problem: { message: string }) => problem.message)
            .join(" "),
        );
      const sign = async (
        action: Record<string, unknown>,
        body: unknown,
        previous: string[],
      ) => {
        const nonce = [...crypto.getRandomValues(new Uint8Array(16))]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
        const prepared = core.prepareSigning(
          backup.identity,
          previous,
          nonce,
          action,
          body,
        );
        const signature = new Uint8Array(
          await crypto.subtle.sign("Ed25519", key, prepared.signing_bytes),
        );
        return core.finishSigning(prepared, signature);
      };
      const definition = await sign(
        {
          kind: "definition.publish",
          word: built.wordId,
          language: built.body.language,
          parents: [],
          origin: "native",
        },
        built.body,
        [],
      );
      const claim = rafsiClaim(built.wordId, "brodu", "bro", []);
      const rafsi = await sign(claim.action, claim.body, [
        definition.envelope.id,
      ]);
      const send = async (transport: unknown) => {
        const response = await fetch("/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(transport),
        });
        if (!response.ok) throw new Error(await response.text());
      };
      await send(definition);
      await send(rafsi);
      for (const item of await store.list("outbox"))
        await store.delete("outbox", item.id);
      return {
        definition: definition.envelope.id as string,
        rafsi: rafsi.envelope.id as string,
      };
    },
    { corePath, passphrase: PASSPHRASE },
  );
  for (const id of [posted.definition, posted.rafsi]) {
    await expect
      .poll(() =>
        page.evaluate(async (id) => {
          const response = await fetch(
            `/api/v1/receipts/${encodeURIComponent(id)}`,
          );
          if (!response.ok) return false;
          const receipt = await response.json();
          return (
            receipt.snapshot !== null &&
            !receipt.reasons.some((reason: string) =>
              ["index_lag", "evaluation_pending"].includes(reason),
            )
          );
        }, id),
      )
      .toBe(true);
  }
  await page.goto(
    `/identity/compromise?key=${encodeURIComponent(identity.identity)}`,
  );
  const list = page.getByRole("list", { name: "Own records in causal order" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  const definition = list.getByRole("listitem").filter({ hasText: "definition" });
  const rafsi = list.getByRole("listitem").filter({ hasText: "rafsi" });
  await expect(definition).not.toContainText("brodu");
  await expect(rafsi).not.toContainText("brodu");
  await expect(rafsi).not.toContainText("bro");
  const showDefinition = definition.getByRole("button", { name: "Show record" });
  await showDefinition.click();
  await expect(definition).toContainText("brodu");
  await expect(showDefinition).toHaveAttribute("aria-expanded", "true");
  const showRafsi = rafsi.getByRole("button", { name: "Show record" });
  await showRafsi.click();
  await expect(rafsi).toContainText("brodu");
  await expect(rafsi).toContainText("rafsi claim bro");
  await expect(rafsi).toContainText("Text unavailable.");
  await page.setViewportSize({ width: 390, height: 844 });
  await measure(page, 2);
});

test("a failed first read offers try again on the notice page", async ({
  page,
}) => {
  test.setTimeout(120000);
  const identity = await createIdentity(page);
  await failHeads(page);
  await page.goto(
    `/identity/compromise?key=${encodeURIComponent(identity.identity)}`,
  );
  await expect(page.getByText("Could not check the history.")).toBeVisible();
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  const url = page.url();
  await page.unroute("**/api/v1/identity-heads/**");
  await retry.click();
  await expect(page).toHaveURL(url);
  await expect(
    page.getByText("This key has no known records."),
  ).toBeVisible();
  await expect(retry).toHaveCount(0);
});

test("a failed first read offers try again and keeps the new key", async ({
  page,
}) => {
  test.setTimeout(180000);
  await createIdentity(page);
  await failHeads(page);
  await page.getByRole("link", { name: "Start", exact: true }).click();
  await expect(page.getByText("Could not check the history.")).toBeVisible();
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  await createSuccessor(page);
  await expect(
    page.getByRole("region", { name: "New key", exact: true }),
  ).toBeVisible();
  await page.unroute("**/api/v1/identity-heads/**");
  await retry.click();
  await expect(page.getByText(/known head/)).toBeVisible();
  await expect(
    page.getByRole("region", { name: "New key", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Create the new key first.")).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toHaveCount(3);
});

test("a failed recovery check keeps the passphrase", async ({ page }) => {
  test.setTimeout(180000);
  const data = await transferFixture(page);
  await page.goto("/identity/transfer");
  const form = page.getByRole("form", { name: "Recover a lost acceptance" });
  await expect(form).toBeVisible();
  await form.getByLabel("Successor backup file").setInputFiles({
    name: "successor.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(data.successor)),
  });
  const pass = form.getByLabel("Successor backup passphrase");
  await pass.fill(PASSPHRASE);
  for (const box of await form.getByRole("checkbox").all()) await box.check();
  await failHeads(page);
  await form
    .getByRole("button", { name: "Sign one recovery acceptance" })
    .click();
  await expect(status(page)).toContainText("Could not check the history.");
  await expect(pass).toHaveValue(PASSPHRASE);
  await page.unroute("**/api/v1/identity-heads/**");
  await measure(page, 2);
});
