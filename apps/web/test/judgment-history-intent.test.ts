import { generateKeyPairSync } from "node:crypto";
import { expect, test, type Page, type Route } from "@playwright/test";
import {
  acceptFirstSignature,
  createIdentity,
  fixture,
  openWord,
  PASSPHRASE,
} from "./helpers.ts";
import type { Envelope } from "../src/model/types.ts";

const changed = /Your judgment changed. Nothing was signed/;
const status = (page: Page) => page.locator("#app > [role=status]");
const block = (page: Page, id: string) =>
  page.locator(`article.definition[data-key="${id}"]`);
const endorse = (entry: ReturnType<typeof block>) =>
  entry.getByRole("button", { name: "Endorse", exact: true }).first();
const details = (entry: ReturnType<typeof block>) =>
  entry.locator("details.judgment-details > summary");
const busy = (route: Route) =>
  route.fulfill({ status: 503, json: { message: "Temporary failure." } });
const heads = "**/api/v1/identity-heads/**";
function trustSubject() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const point = publicKey.export({ format: "jwk" }).x!;
  return `ed25519:${Buffer.from(point, "base64url").toString("hex")}`;
}

function posts(page: Page) {
  const events: Envelope[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/v1/events"))
      events.push(request.postDataJSON().envelope);
  });
  return events;
}

async function localActions(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().list("outbox")).length;
  });
}

async function openInApp(page: Page, href: string) {
  await page.evaluate((url) => {
    const link = document.createElement("a");
    link.href = url;
    document.body.append(link);
    link.click();
    link.remove();
  }, href);
}

async function unlock(page: Page) {
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
}

async function endorseCukta(page: Page, target: string) {
  await openWord(page, "cukta");
  const button = endorse(block(page, target));
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await button.click();
  await acceptFirstSignature(page);
  await expect(status(page)).toHaveText("Your endorsement is published.");
}

test("importing a backup leaves the endorsement that the unpressed arrow never promised to clear", async ({
  page,
  browser,
}) => {
  const target = fixture().definitions.cukta1;
  const backup = await createIdentity(page);
  await endorseCukta(page, target);
  const other = await browser.newContext();
  try {
    const restored = await other.newPage();
    const signed = posts(restored);
    await restored.goto("/word/cukta");
    await endorse(block(restored, target)).click();
    await expect(restored.locator("main .notice").first()).toContainText(
      "Endorsing cukta will continue",
    );
    const form = restored.getByRole("form", {
      name: "Import an encrypted backup",
    });
    await form.getByLabel("Backup file").setInputFiles({
      name: "backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    await form.getByLabel("Backup passphrase").fill(PASSPHRASE);
    await form.getByRole("button", { name: "Open backup locally" }).click();
    await acceptFirstSignature(restored);
    await expect(status(restored)).toHaveText(changed);
    expect(signed).toHaveLength(0);
    expect(await localActions(restored)).toBe(0);
    await openWord(restored, "cukta");
    await expect(endorse(block(restored, target))).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  } finally {
    await other.close();
  }
});

for (const path of ["word", "definition"] as const)
  test(`unlock after a failed first read keeps the promise on the ${path} page`, async ({
    page,
  }) => {
    const target = fixture().definitions.cukta2;
    await createIdentity(page);
    await endorseCukta(page, target);
    const count = await localActions(page);
    let refuseHistory = true;
    await page.route(heads, (route) =>
      refuseHistory ? busy(route) : route.continue(),
    );
    await page.goto(
      path === "word"
        ? "/word/cukta"
        : `/definition/${encodeURIComponent(target)}`,
    );
    const entry =
      path === "word"
        ? block(page, target)
        : page.locator("article.definition").first();
    await expect(entry.locator(".own-judgment")).toHaveText(
      "Your judgment is unknown here",
    );
    const signed = posts(page);
    await endorse(entry).click();
    await expect(
      page.getByRole("dialog", { name: "Unlock your key" }),
    ).toContainText("Endorsing cukta needs your signature.");
    refuseHistory = false;
    await unlock(page);
    await expect(status(page)).toHaveText(changed);
    await expect(endorse(entry)).toHaveAttribute("aria-pressed", "true");
    expect(signed).toHaveLength(0);
    expect(await localActions(page)).toBe(count);
  });

for (const reader of ["search", "rafsi", "rafsi-pair"] as const)
  test(`a second tab cannot invert the ${reader} arrow promise`, async ({
    page,
    context,
  }) => {
    await createIdentity(page);
    const path =
      reader === "search"
        ? "/search?q=vlacku"
        : reader === "rafsi"
          ? "/rafsi/cku"
          : `/rafsi-pair/${encodeURIComponent(fixture().pair)}`;
    const entry = (tab: Page) =>
      tab
        .locator(reader === "search" ? "article.hit" : "section.definition")
        .first();
    await openInApp(page, path);
    const old = endorse(entry(page));
    await expect(old).toHaveAttribute("aria-pressed", "false");
    const other = await context.newPage();
    try {
      await other.goto("/identity");
      await unlock(other);
      await openInApp(other, path);
      const current = endorse(entry(other));
      await expect(current).toHaveAttribute("aria-pressed", "false");
      await current.click();
      await acceptFirstSignature(other);
      await expect(status(other)).toHaveText("Your endorsement is published.");
      const signed = posts(page);
      const count = await localActions(page);
      await expect(old).toHaveAttribute("aria-pressed", "false");
      await old.click();
      await expect(status(page)).toHaveText(changed);
      await expect(old).toHaveAttribute("aria-pressed", "true");
      expect(signed).toHaveLength(0);
      expect(await localActions(page)).toBe(count);

      // A stale pressed arrow must also keep its promise to clear.
      await current.click();
      await expect(status(other)).toHaveText("Your judgment is cleared.");
      const afterClear = await localActions(page);
      await old.click();
      await expect(status(page)).toHaveText(changed);
      await expect(old).toHaveAttribute("aria-pressed", "false");
      expect(signed).toHaveLength(0);
      expect(await localActions(page)).toBe(afterClear);
    } finally {
      await other.close();
    }
  });

test("a failed refresh keeps a published judgment in the arrows and Score details", async ({
  page,
}) => {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, target);
  const arrow = endorse(entry);
  await expect(arrow).toHaveAttribute("aria-pressed", "false");
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() === "POST")
      await page.route(heads, busy, { times: 1 });
    await route.continue();
  });
  const failure = page.waitForResponse(
    (response) =>
      response.url().includes("/identity-heads/") && response.status() === 503,
  );
  await arrow.click();
  await acceptFirstSignature(page);
  await expect(status(page)).toHaveText("Your endorsement is published.");
  await (await failure).finished();
  await details(entry).click();
  await expect(
    entry.getByRole("button", { name: "Clear my judgment" }),
  ).toBeEnabled();
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
});

test("an offline refresh keeps a pending judgment and its Clear action", async ({
  page,
  context,
}) => {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await endorseCukta(page, target);
  const entry = block(page, target);
  const arrow = endorse(entry);
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await arrow.click();
  await expect(status(page)).toHaveText("Your judgment is cleared.");
  await context.setOffline(true);
  try {
    await arrow.click();
    await expect(status(page)).toContainText(
      "Your judgment is signed and saved here.",
    );
    await expect(entry).toContainText("Your endorsement is not delivered yet");
    await expect(arrow).toHaveAttribute("aria-pressed", "true");
    await details(entry).click();
    const clear = entry.getByRole("button", { name: "Clear my judgment" });
    await expect(clear).toBeEnabled();
    await clear.click();
    await expect(entry).toContainText("Your clear is not delivered yet");
    await expect(clear).toHaveCount(0);
  } finally {
    await context.setOffline(false);
  }
});

async function handover(page: Page, signed: Envelope[]) {
  await page.getByRole("link", { name: /key unlocked/i }).click();
  await page.getByRole("link", { name: "Start" }).click();
  const form = page.getByRole("form", { name: "New key" });
  await form.getByLabel("New passphrase for the new key").fill(PASSPHRASE);
  await form.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await form.getByRole("button", { name: "Create the new key" }).click();
  const download = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Download the new key's backup" })
    .click();
  const backup = page.getByRole("form", { name: "Backup test" });
  await backup
    .getByLabel("Backup file")
    .setInputFiles((await (await download).path())!);
  await backup.getByLabel("Its passphrase").fill(PASSPHRASE);
  await backup.getByRole("button", { name: "Test the backup" }).click();
  await expect(backup).toContainText(
    "The backup opens and recovers the new key.",
  );
  await expect(page.getByText(/One known head/)).toBeVisible();
  for (const checkbox of await page.getByRole("checkbox").all())
    await checkbox.check();
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await expect(status(page)).toContainText("Old key retired.");
  await expect
    .poll(() =>
      signed.some((event) => event.header.action.kind === "identity.accept"),
    )
    .toBe(true);
  const accepted = signed.find(
    (event) => event.header.action.kind === "identity.accept",
  )!;
  await expect
    .poll(
      async () => {
        const receipt = await page.request.get(
          `/api/v1/receipts/${encodeURIComponent(accepted.id)}`,
        );
        if (!receipt.ok()) return false;
        const body = await receipt.json();
        return body.interpretation === "effective" && body.snapshot !== null;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  return accepted;
}

async function publicTrust(page: Page, subject: string, first = true) {
  await openInApp(page, `/identity/${encodeURIComponent(subject)}`);
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Trust\b/ });
  await panel.getByRole("radio", { name: /Publicly/ }).check();
  await panel.getByRole("button", { name: "Trust", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Trust", exact: true })
    .click();
  if (first) await acceptFirstSignature(page);
  await expect(status(page)).toContainText("Signed. Others can build on it.");
}

test("an accepted handover carries the old key's judgment but signs only new-key parents", async ({
  page,
}) => {
  const target = fixture().definitions.cukta1;
  const signed = posts(page);
  await createIdentity(page);
  await endorseCukta(page, target);
  const accept = await handover(page, signed);
  await openWord(page, "cukta");
  const entry = block(page, target);
  const arrow = endorse(entry);
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await details(entry).click();
  await expect(
    entry.getByRole("button", { name: "Clear my judgment" }),
  ).toBeEnabled();
  await arrow.click();
  await expect(status(page)).toHaveText("Your judgment is cleared.");
  const clear = signed.at(-1)!;
  expect(clear.header.action).toMatchObject({ target, value: "clear" });
  expect(clear.header.previous).toEqual([accept.id]);
  expect(clear.header.issuer).toBe(accept.header.issuer);
  await page.reload();
  await expect(arrow).toHaveAttribute("aria-pressed", "false");
});

test("an accepted handover carries public trust and Undo clears its inherited head", async ({
  page,
}) => {
  const signed = posts(page);
  const subject = trustSubject();
  await createIdentity(page);
  await publicTrust(page, subject);
  const accept = await handover(page, signed);
  await page.getByRole("link", { name: /^Trust:/ }).click();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(status(page)).toContainText("Signed a clear.");
  const clear = signed.at(-1)!;
  expect(clear.header.action).toMatchObject({
    kind: "trust.set",
    subject,
    value: "clear",
  });
  expect(clear.header.previous).toEqual([accept.id]);
  await expect(undo).toHaveCount(0);
});

test("offline Undo keeps the other known public trust row visible", async ({
  page,
  context,
}) => {
  await createIdentity(page);
  await publicTrust(page, trustSubject());
  await publicTrust(page, trustSubject(), false);
  await page.getByRole("link", { name: /^Trust:/ }).click();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toHaveCount(2);
  await context.setOffline(true);
  try {
    await undo.first().click();
    await expect(status(page)).toContainText(
      /saved here|saved in this browser/i,
    );
    await expect(undo).toHaveCount(1);
  } finally {
    await context.setOffline(false);
  }
});

test("a local commit in another tab blocks a stale signing transaction", async ({
  page,
  context,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  await createIdentity(page);
  await endorseCukta(page, cukta1);
  const arrow = endorse(block(page, cukta2));
  await expect(arrow).toHaveAttribute("aria-pressed", "false");
  const other = await context.newPage();
  try {
    await other.goto("/identity");
    await unlock(other);
    await openWord(other, "cukta");
    const otherArrow = endorse(block(other, cukta2));
    await expect(otherArrow).toHaveAttribute("aria-pressed", "false");
    await page.evaluate(() => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const control = { started: false, release };
      Object.assign(window, { holdJudgmentSignature: control });
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      crypto.subtle.sign = async (...args) => {
        control.started = true;
        await gate;
        return sign(...args);
      };
    });
    const captured = posts(page);
    await arrow.click();
    await page.waitForFunction(
      () =>
        (window as unknown as { holdJudgmentSignature: { started: boolean } })
          .holdJudgmentSignature.started,
    );
    await otherArrow.click();
    await expect(status(other)).toHaveText("Your endorsement is published.");
    const count = await localActions(page);
    await page.evaluate(() =>
      (
        window as unknown as { holdJudgmentSignature: { release(): void } }
      ).holdJudgmentSignature.release(),
    );
    await expect(status(page)).toHaveText(
      "Your signing history changed in this browser. Nothing was saved or sent.",
    );
    await expect(arrow).toHaveAttribute("aria-pressed", "true");
    expect(captured).toHaveLength(0);
    expect(await localActions(page)).toBe(count);
  } finally {
    await other.close();
  }
});

test("Undo refuses a stale public trust row when its subject changed keys", async ({
  page,
  context,
  browser,
}) => {
  const subjectContext = await browser.newContext();
  try {
    const subjectPage = await subjectContext.newPage();
    const original = (await createIdentity(subjectPage)) as {
      identity: string;
    };
    const subjectPosts = posts(subjectPage);
    await endorseCukta(subjectPage, fixture().definitions.cukta1);
    await createIdentity(page);
    await publicTrust(page, original.identity);
    await page.getByRole("link", { name: /^Trust:/ }).click();
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await expect(undo).toHaveCount(1);

    const accepted = await handover(subjectPage, subjectPosts);
    const other = await context.newPage();
    try {
      await other.goto("/identity");
      await unlock(other);
      await publicTrust(other, accepted.header.issuer, false);
      const before = await localActions(page);
      const actions = posts(page);
      await undo.click();
      await expect(status(page)).toHaveText(
        /Your public trust changed or is unknown here/,
      );
      expect(actions).toHaveLength(0);
      expect(await localActions(page)).toBe(before);
      await expect(undo).toHaveCount(1);
    } finally {
      await other.close();
    }
  } finally {
    await subjectContext.close();
  }
});
