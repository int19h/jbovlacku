import { generateKeyPairSync } from "node:crypto";
import { expect, test, type Page, type Route } from "@playwright/test";
import {
  acceptFirstSignature,
  center,
  corePath,
  createIdentity,
  finger,
  fixture,
  hideTab,
  hold,
  openTrust,
  openWord,
  PASSPHRASE,
  press,
  presses,
  touch,
} from "./helpers.ts";
import type { Envelope } from "../src/model/types.ts";
import { Signatory, deliver, signIn, startCore } from "./retire-rig.ts";

test.beforeAll(startCore);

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
const receipts = "**/api/v1/receipts/*";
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

/** The records that this browser signed, in signing order. */
async function savedRecords(page: Page): Promise<Envelope[]> {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    items.sort(
      (a: any, b: any) => a.signedAt - b.signedAt || a.order - b.order,
    );
    return items.map((item: any) => JSON.parse(item.transport).envelope);
  });
}
const localActions = async (page: Page) => (await savedRecords(page)).length;
const lastAction = async (page: Page) =>
  (await savedRecords(page)).at(-1)!.header.action;
const savedHere = /signed and saved here|Signed and saved here/;
const unknown = "Your judgment is unknown here";
const personPath = (key: string) => `/identity/${encodeURIComponent(key)}`;
/** The row that links to a key on the Trust page. */
const trustRow = (page: Page, key: string) =>
  page
    .locator("main .row")
    .filter({ has: page.locator(`a[href="${personPath(key)}"]`) });
/** The rows, or the text of the empty list, under a heading of the Trust page. */
const trustSection = (page: Page, heading: string) =>
  page.locator(
    `xpath=//main//h2[.="${heading}"]/following-sibling::*[preceding-sibling::h2[1][.="${heading}"]][contains(@class, "row") or contains(@class, "small")]`,
  );
const undo = (scope: Page | ReturnType<typeof trustRow>) =>
  scope.getByRole("button", { name: "Undo", exact: true });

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
/** Opens the key in another tab. A press before the end of that asks again. */
async function unlockTab(page: Page) {
  await page.goto("/identity");
  await unlock(page);
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
}

async function endorseCukta(page: Page, target: string, first = true) {
  await openWord(page, "cukta");
  const button = endorse(block(page, target));
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await button.click();
  if (first) await acceptFirstSignature(page, "Sign endorsement");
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
      "Endorsing cukta · English will continue",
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
    await acceptFirstSignature(restored, "Sign endorsement");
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
  test(`a reload with failing history reads keeps a pending endorsement on the ${path} page`, async ({
    page,
  }) => {
    const { cukta1, cukta2 } = fixture().definitions;
    await createIdentity(page);
    await openWord(page, "cukta");
    await expect(endorse(block(page, cukta1))).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    const sent = posts(page);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/v1/events", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await held;
      await route.abort().catch(() => {});
    });
    const open = (id: string) =>
      path === "word" ? "/word/cukta" : `/definition/${encodeURIComponent(id)}`;
    const entry = (id: string) =>
      path === "word"
        ? block(page, id)
        : page.locator("article.definition").first();
    try {
      await endorse(block(page, cukta1)).click();
      await acceptFirstSignature(page, "Sign endorsement");
      // The page leaves during the upload, and no server says what came of it.
      await expect.poll(() => sent.length).toBe(1);
      expect(await localActions(page)).toBe(1);
      await page.route(heads, busy);
      await page.route(receipts, busy);
      await page.goto(open(cukta1));
      await expect(endorse(entry(cukta1))).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(ownLabel(entry(cukta1))).toHaveText(
        labelText("endorsement", "not confirmed"),
      );
      if (path === "definition") await openInApp(page, open(cukta2));
      const other = entry(cukta2);
      await expect(other.locator(".own-judgment")).toHaveText(unknown);
      await expect(endorse(other)).not.toHaveAttribute("aria-pressed");
      // The server answers again. The next page in the app asks it.
      await page.unroute(heads, busy);
      await page.unroute(receipts, busy);
      await openInApp(page, "/about");
      await expect(page).toHaveTitle(/About/);
      await openInApp(page, open(cukta2));
      for (const name of ["Endorse", "Oppose"])
        await expect(
          other.getByRole("button", { name, exact: true }).first(),
        ).toHaveAttribute("aria-pressed", "false");
      await expect(other.locator(".own-judgment")).toHaveText("");
    } finally {
      release();
    }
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
    // Keep the old choice on screen until the press checks it.
    await hideTab(page);
    const other = await context.newPage();
    try {
      await unlockTab(other);
      await openInApp(other, path);
      const current = endorse(entry(other));
      await expect(current).toHaveAttribute("aria-pressed", "false");
      await current.click();
      await acceptFirstSignature(other, "Sign endorsement");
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

test("a pair judgment names its pair in the first-signature notice", async ({
  page,
}) => {
  await createIdentity(page);
  await openInApp(page, "/rafsi/cku");
  const entry = page.locator("section.definition").first();
  const oppose = entry.getByRole("button", { name: "Oppose", exact: true });
  await expect(oppose).toHaveAttribute("aria-pressed", "false");
  const sent = posts(page);
  await oppose.click();
  const notice = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(notice).toBeVisible();
  await expect(
    notice.getByText("Opposing cku for cukta", { exact: true }),
  ).toBeVisible();
  await notice
    .locator("details.disclosure > summary")
    .filter({ hasText: "Details" })
    .click();
  await expect(notice).toContainText(fixture().pair);
  await notice
    .getByRole("button", { name: "Sign opposition", exact: true })
    .click();
  await expect(status(page)).toHaveText("Your opposition is published.");
  expect(sent.map((envelope) => envelope.header.action)).toEqual([
    { kind: "judgment.set", target: fixture().pair, value: "curse" },
  ]);
});

test("refusing the pair notice signs nothing", async ({ page }) => {
  await createIdentity(page);
  await openInApp(page, "/rafsi/cku");
  const entry = page.locator("section.definition").first();
  const sent = posts(page);
  await entry.getByRole("button", { name: "Oppose", exact: true }).click();
  const notice = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await notice.getByRole("button", { name: "Not now", exact: true }).click();
  await expect(notice).toHaveCount(0);
  expect(sent).toHaveLength(0);
  expect(await localActions(page)).toBe(0);
});

test("the unlock prompt names the pair judgment", async ({ page }) => {
  await createIdentity(page);
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  await openInApp(page, "/rafsi/cku");
  const entry = page.locator("section.definition").first();
  const sent = posts(page);
  await entry.getByRole("button", { name: "Oppose", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Unlock your key" });
  await expect(
    dialog.getByText("Opposing cku for cukta needs your signature."),
  ).toBeVisible();
  await dialog.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const notice = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(
    notice.getByText("Opposing cku for cukta", { exact: true }),
  ).toBeVisible();
  await notice
    .getByRole("button", { name: "Sign opposition", exact: true })
    .click();
  await expect(status(page)).toHaveText("Your opposition is published.");
  expect(sent.map((envelope) => envelope.header.action)).toEqual([
    { kind: "judgment.set", target: fixture().pair, value: "curse" },
  ]);
});

test("a definition with no readable text draws no arrows, but keeps Clear for an own judgment", async ({
  page,
}) => {
  const id = fixture().definitions.cukta2;
  await createIdentity(page);
  await openWord(page, "cukta");
  await block(page, id).getByRole("button", { name: "Endorse" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(status(page)).toHaveText("Your endorsement is published.");
  // Now the body cannot be read. The card draws no Endorse or Oppose, but a
  // judgment of one's own can still be taken back.
  await page.route("**/api/v1/bodies/**", (route) => route.abort("failed"));
  await page.goto(`/definition/${encodeURIComponent(id)}`);
  await expect(
    page.getByRole("heading", { name: "Definition", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Endorse" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Oppose" })).toHaveCount(0);
  await page.locator("details.judgment-details > summary").click();
  await expect(
    page.getByRole("button", { name: "Clear my judgment" }),
  ).toBeVisible();
});

test("a body-less card offers only Clear even when own judgments conflict", async ({
  page,
}) => {
  const id = fixture().definitions.cukta2;
  const reader = new Signatory();
  const bless = reader.sign(
    { kind: "judgment.set", target: id, value: "bless" },
    null,
    [],
  );
  const curse = reader.sign(
    { kind: "judgment.set", target: id, value: "curse" },
    null,
    [],
  );
  await deliver(page, bless, curse);
  await signIn(page, reader);
  await page.route("**/api/v1/bodies/**", (route) => route.abort("failed"));
  await page.goto(`/definition/${encodeURIComponent(id)}`);
  await expect(
    page.getByRole("heading", { name: "Definition", exact: true }),
  ).toBeVisible();
  await page.locator("details.judgment-details > summary").click();
  await expect(
    page.getByRole("button", { name: "Clear my judgment" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Endorse" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Oppose" })).toHaveCount(0);
});

test("the first-signature notice for clearing names the button Clear judgment", async ({
  page,
}) => {
  const id = fixture().definitions.cukta1;
  const reader = new Signatory();
  await deliver(page, reader.bless(id));
  await signIn(page, reader, { firstSignatureAcknowledged: false });
  await openWord(page, "cukta");
  const entry = block(page, id);
  await expect(endorse(entry)).toHaveAttribute("aria-pressed", "true");
  await endorse(entry).click();
  const notice = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(
    notice.getByRole("button", { name: "Clear judgment", exact: true }),
  ).toBeVisible();
  await notice
    .getByRole("button", { name: "Clear judgment", exact: true })
    .click();
  await expect(status(page)).toHaveText("Your judgment is cleared.");
});

test("a pressed judgment is signed even if the reader goes on during the history read", async ({
  page,
}) => {
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, fixture().definitions.cukta1);
  const held = await hold(page, heads);
  await endorse(entry).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await held.seen;
  await openInApp(page, "/about");
  held.release();
  await expect.poll(async () => localActions(page)).toBe(1);
  expect(await lastAction(page)).toEqual({
    kind: "judgment.set",
    target: fixture().definitions.cukta1,
    value: "bless",
  });
});

test("opposing the second definition on a phone names it through key creation and the notice", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/word/cukta");
  const second = block(page, fixture().definitions.cukta2);
  await expect(second).toBeVisible();
  const sent = posts(page);
  await second.getByRole("button", { name: "Oppose", exact: true }).click();
  await expect(page).toHaveURL(/\/identity$/);
  await expect(
    page.getByText(
      "Opposing cukta · English will continue after you create or import a key.",
    ),
  ).toBeVisible();
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  const notice = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(
    notice.getByText("Opposing cukta · English", { exact: true }),
  ).toBeVisible();
  await notice
    .locator("details.disclosure > summary")
    .filter({ hasText: "Details" })
    .click();
  await expect(notice).toContainText(fixture().definitions.cukta2);
  await notice
    .getByRole("button", { name: "Sign opposition", exact: true })
    .click();
  await expect(status(page)).toHaveText("Your opposition is published.");
  expect(sent.map((envelope) => envelope.header.action)).toEqual([
    {
      kind: "judgment.set",
      target: fixture().definitions.cukta2,
      value: "curse",
    },
  ]);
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
  // The read for signing passes. Every later history read fails.
  let reads = 0;
  await page.route(heads, (route) =>
    ++reads > 1 ? busy(route) : route.continue(),
  );
  const failure = page.waitForResponse(
    (response) =>
      response.url().includes("/identity-heads/") && response.status() === 503,
  );
  await arrow.click();
  await acceptFirstSignature(page, "Sign endorsement");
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

test("a first judgment signs from saved history when the history read fails", async ({
  page,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  await createIdentity(page);
  await endorseCukta(page, cukta1);
  await page.route(heads, busy);
  await page.route("**/api/v1/events", (route) =>
    route.request().method() === "POST" ? busy(route) : route.continue(),
  );
  await page.goto("/word/cukta");
  const entry = block(page, cukta2);
  const arrow = endorse(entry);
  await expect(entry.locator(".own-judgment")).toHaveText(unknown);
  await expect(arrow).not.toHaveAttribute("aria-pressed");
  const count = await localActions(page);
  await arrow.click();
  await expect(
    page.getByRole("dialog", { name: "Unlock your key" }),
  ).toContainText("Endorsing cukta · English needs your signature.");
  await unlock(page);
  await expect(status(page)).toHaveText(savedHere);
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await expect(entry.locator(".own-judgment")).toHaveText(
    "Delivery of your endorsement is not confirmed. See Not delivered.",
  );
  expect(await localActions(page)).toBe(count + 1);
  expect(await lastAction(page)).toEqual({
    kind: "judgment.set",
    target: cukta2,
    value: "bless",
  });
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
  await expect(status(page)).toContainText("This browser switched from");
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

async function publicTrust(
  page: Page,
  subject: string,
  first = true,
  {
    mode = "Trust",
    rafsi = false,
    outcome = /Signed\. Others can build on it\./ as RegExp | null,
  } = {},
) {
  await openInApp(page, personPath(subject));
  await page.getByRole("button", { name: `${mode} their judgments` }).click();
  const panel = page.getByRole("region", { name: new RegExp(`^${mode}\\b`) });
  await panel.getByRole("radio", { name: /Publicly/ }).check();
  if (rafsi) {
    await panel
      .getByRole("button", { name: "limit by language, word, or rafsi" })
      .click();
    await panel.getByLabel("Kind").selectOption("rafsi");
  }
  await panel.getByRole("button", { name: mode, exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", {
      name: mode === "Trust" ? "Trust" : "Ignore publicly",
      exact: true,
    })
    .click();
  if (first) await acceptFirstSignature(page);
  if (outcome) await expect(status(page)).toContainText(outcome);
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
  await openTrust(page);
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
  await openTrust(page);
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
    await unlockTab(other);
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
    await openTrust(page);
    const undo = page.getByRole("button", { name: "Undo", exact: true });
    await expect(undo).toHaveCount(1);

    const accepted = await handover(subjectPage, subjectPosts);
    // Keep the old choice on screen until the press checks it.
    await hideTab(page);
    const other = await context.newPage();
    try {
      await unlockTab(other);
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
      await expect(trustRow(page, accepted.header.issuer)).toHaveCount(1);
      await expect(trustRow(page, original.identity)).toHaveCount(0);
    } finally {
      await other.close();
    }
  } finally {
    await subjectContext.close();
  }
});

test("actions on saved history need no information about trusted people", async ({
  page,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  const [narrow, first, second, later] = Array.from(
    { length: 4 },
    trustSubject,
  );
  await createIdentity(page);
  await endorseCukta(page, cukta1);
  const other = endorse(block(page, cukta2));
  await other.click();
  await expect(other).toHaveAttribute("aria-pressed", "true");
  await publicTrust(page, narrow, false, { rafsi: true });
  await publicTrust(page, first, false);
  // No page that reads actors opens after the second rule in this scope.
  await publicTrust(page, second, false);
  // The word stays readable, but no history read and no upload gets through.
  await page.route(heads, (route) => route.abort());
  await page.route("**/api/v1/events", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  await openInApp(page, "/word/cukta");
  const arrow = endorse(block(page, cukta1));
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await arrow.click();
  await expect(status(page)).toContainText(savedHere);
  expect(await lastAction(page)).toMatchObject({
    target: cukta1,
    value: "clear",
  });
  await expect(arrow).toHaveAttribute("aria-pressed", "false");

  await details(block(page, cukta2)).click();
  await block(page, cukta2)
    .getByRole("button", { name: "Clear my judgment" })
    .click();
  await expect(other).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(() => lastAction(page))
    .toMatchObject({ target: cukta2, value: "clear" });

  await openTrust(page);
  for (const [subject, kind, left] of [
    [narrow, "rafsi", 2],
    [first, "*", 1],
  ] as const) {
    await undo(trustRow(page, subject)).click();
    await expect(undo(page)).toHaveCount(left);
    await expect(trustRow(page, subject)).toHaveCount(0);
    expect(await lastAction(page)).toEqual({
      kind: "trust.set",
      subject,
      scope: { kind, word: "*", language: "*" },
      value: "clear",
    });
  }
  await publicTrust(page, later, false, { outcome: savedHere });
  expect(await lastAction(page)).toMatchObject({
    subject: later,
    value: "heed",
  });
});

test("public trust names the key that the reader signed after that person's handover", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const contexts = [await browser.newContext(), await browser.newContext()];
  const [person, reader] = await Promise.all(
    contexts.map((context) => context.newPage()),
  );
  const choices = async (tab: Page, key: string, shown: boolean) => {
    await openInApp(tab, personPath(key));
    await expect(
      tab.getByRole("button", { name: "Trust their judgments" }),
    ).toBeVisible();
    await expect(tab.getByText(/Trusted publicly for/)).toHaveCount(
      shown ? 1 : 0,
    );
  };
  try {
    const old = ((await createIdentity(person)) as { identity: string })
      .identity;
    const signed = posts(person);
    await endorseCukta(person, fixture().definitions.cukta1);
    await createIdentity(page);
    await publicTrust(page, old);
    const current = (await handover(person, signed)).header.issuer;

    // This reader signed a rule for the old key only.
    await choices(page, current, true);
    await choices(page, old, true);
    await openTrust(page);
    await expect(trustRow(page, old)).toHaveCount(1);
    await expect(trustRow(page, current)).toHaveCount(0);
    await undo(page).click();
    await expect(status(page)).toContainText("Signed a clear.");
    expect(await lastAction(page)).toMatchObject({
      subject: old,
      value: "clear",
    });
    await choices(page, current, false);

    // Rules for both keys are one rule, and the later one names it.
    await publicTrust(page, old, false);
    await publicTrust(page, current, false);
    await openTrust(page);
    await expect(undo(page)).toHaveCount(1);
    await expect(trustRow(page, current)).toHaveCount(1);
    await undo(page).click();
    await expect(status(page)).toContainText("Signed a clear.");
    expect(await lastAction(page)).toMatchObject({
      subject: current,
      value: "clear",
    });
    await expect(undo(page)).toHaveCount(0);

    // Another reader signed the new key, and another person in that scope.
    const stranger = trustSubject();
    await createIdentity(reader);
    await publicTrust(reader, current);
    await publicTrust(reader, stranger, false);
    await choices(reader, current, true);
    await choices(reader, old, true);
    await openTrust(reader);
    await expect(undo(reader)).toHaveCount(2);
    await expect(trustRow(reader, old)).toHaveCount(0);
    await undo(trustRow(reader, current)).click();
    await expect(status(reader)).toContainText("Signed a clear.");
    expect(await lastAction(reader)).toMatchObject({
      subject: current,
      value: "clear",
    });
    await expect(undo(reader)).toHaveCount(1);
    await expect(trustRow(reader, stranger)).toHaveCount(1);
  } finally {
    for (const context of contexts) await context.close();
  }
});

test("Undo of a conflict between two keys of one person clears each key", async ({
  page,
}) => {
  const [first, second] = [trustSubject(), trustSubject()];
  const backup = await createIdentity(page);
  // The branches of two devices that never saw each other's rule.
  await page.evaluate(
    async ({ backup, subjects, passphrase, corePath }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const key = await unlockKey(backup, passphrase);
      const events = [];
      for (const [index, subject] of subjects.entries())
        events.push(
          (
            await signWith(key, backup.identity, [], {
              kind: "trust.set",
              subject,
              scope: { kind: "*", word: "*", language: "*" },
              value: index ? "shun" : "heed",
            })
          ).envelope,
        );
      await (await import(String("/test/seed-own.ts"))).seedOwn(new LocalStore(), backup.identity, events);
    },
    {
      backup: backup as any,
      subjects: [first, second],
      passphrase: PASSPHRASE,
      corePath,
    },
  );
  // The home server reports one person for both keys.
  await page.route(
    `**/api/v1/identities/${encodeURIComponent(second)}**`,
    async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), actor: first },
      });
    },
  );
  await openTrust(page);
  const row = page
    .locator("main .row")
    .filter({ hasText: "your devices disagree" });
  await expect(row).toHaveCount(1);
  for (const key of [first, second])
    await expect(row.locator(`a[href="${personPath(key)}"]`)).toHaveCount(1);
  await undo(row).click();
  await acceptFirstSignature(page);
  await expect(status(page)).toContainText("Signed a clear.");
  const clears = (await savedRecords(page)).map((event) => event.header.action);
  expect(clears.map((action) => action.value)).toEqual(["clear", "clear"]);
  expect(clears.map((action) => action.subject).sort()).toEqual(
    [first, second].sort(),
  );
  await expect(undo(page)).toHaveCount(0);
});

test("offline Ignore and Make public show on the Trust page at once", async ({
  page,
  context,
}) => {
  const [ignored, shared] = [trustSubject(), trustSubject()];
  await createIdentity(page);
  await publicTrust(page, ignored);
  await openInApp(page, personPath(shared));
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  await page
    .getByRole("region", { name: /^Trust\b/ })
    .getByRole("button", { name: "Trust", exact: true })
    .click();
  await expect(status(page)).toContainText("Saved as a private rule");
  await openTrust(page);
  await expect(undo(page)).toHaveCount(1);
  const saved = page.getByText(
    "This list comes from the history saved in this browser. The server did not confirm it.",
  );
  await expect(saved).toHaveCount(0);
  await context.setOffline(true);
  try {
    await publicTrust(page, ignored, false, {
      mode: "Ignore",
      outcome: savedHere,
    });
    await openTrust(page);
    await expect(saved).toBeVisible();
    await expect(
      trustSection(page, "People I trust").locator(
        `a[href="${personPath(ignored)}"]`,
      ),
    ).toHaveCount(0);
    await expect(
      trustSection(page, "People I ignore").locator(
        `a[href="${personPath(ignored)}"]`,
      ),
    ).toHaveCount(1);
    await page.getByRole("button", { name: "Make public" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Trust", exact: true })
      .click();
    await expect(status(page)).toContainText(savedHere);
    await expect(undo(trustRow(page, shared))).toHaveCount(1);
    await undo(trustRow(page, ignored)).click();
    await expect(trustRow(page, ignored)).toHaveCount(0);
    expect(await lastAction(page)).toMatchObject({
      subject: ignored,
      value: "clear",
    });
    await expect(undo(trustRow(page, shared))).toHaveCount(1);
    await expect(trustSection(page, "People I ignore")).toHaveText(
      "Nobody in the history saved in this browser.",
    );
  } finally {
    await context.setOffline(false);
  }
});

test("a published rafsi claim shows its endorsement when later history reads fail", async ({
  page,
}) => {
  await createIdentity(page);
  // Other tests read the rafsi of cukta, so this claim is for another word.
  await openInApp(page, "/claim/dunda");
  await page.getByLabel("Rafsi spelling").fill("dud");
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  const publish = page.getByRole("button", {
    name: "Sign and publish the claim",
  });
  await expect(publish).toBeVisible();
  // The read for signing passes. Every later history read fails.
  let reads = 0;
  await page.route(heads, (route) =>
    ++reads > 1 ? busy(route) : route.continue(),
  );
  await publish.click();
  await acceptFirstSignature(page);
  await expect(status(page)).toHaveText(
    "Published the claim dud for dunda with your endorsement.",
  );
  await expect(
    page
      .getByRole("region", { name: "Rafsi claims" })
      .locator("div.definition", { hasText: "dud for dunda" })
      .getByRole("button", { name: "Endorse" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(reads).toBeGreaterThan(1);
});

test("a discarded judgment leaves every control when history reads fail", async ({
  page,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  await createIdentity(page);
  await endorseCukta(page, cukta1);
  await page.route("**/api/v1/events", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue(),
  );
  const entry = block(page, cukta2);
  const arrow = endorse(entry);
  await arrow.click();
  await expect(status(page)).toContainText(savedHere);
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await page.route(heads, busy);
  await openInApp(page, "/outbox");
  await page.getByRole("button", { name: "Stop retrying" }).click();
  await expect(status(page)).toContainText("Stopped.");
  page.once("dialog", (dialog) => void dialog.accept());
  await page.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(status(page)).toContainText("Discarded the local signed record");
  await openInApp(page, "/word/cukta");
  await expect(entry.locator(".own-judgment")).toHaveText(unknown);
  await expect(arrow).not.toHaveAttribute("aria-pressed");
  await expect(endorse(block(page, cukta1))).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await details(entry).click();
  await details(block(page, cukta1)).click();
  await expect(
    block(page, cukta1).getByRole("button", { name: "Clear my judgment" }),
  ).toBeEnabled();
  await expect(
    entry.getByRole("button", { name: "Clear my judgment" }),
  ).toHaveCount(0);
});

test("a public trust rule shows on the Trust page while its upload is open", async ({
  page,
}) => {
  const subject = trustSubject();
  await createIdentity(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const signed = posts(page);
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.continue().catch(() => {});
  });
  try {
    await publicTrust(page, subject, true, { outcome: null });
    await expect.poll(() => signed.length).toBe(1);
    await openTrust(page);
    await expect(undo(trustRow(page, subject))).toHaveCount(1);
  } finally {
    release();
  }
});

test("a history that is not read completely never counts as the whole saved history", async ({
  page: origin, browser,
}) => {
  const subject = trustSubject();
  await createIdentity(origin);
  const signed = posts(origin);
  await publicTrust(origin, subject);
  // Only the browser that made the handover knows it before evaluation.
  const manifest = "**/api/v1/manifest";
  const before = await (await origin.request.get("/api/v1/manifest")).json();
  const old = (route: Route) => route.fulfill({ json: before });
  await origin.route(manifest, old);
  await handover(origin, signed);
  await openTrust(origin);
  await expect(undo(trustRow(origin, subject))).toHaveCount(1);
  const backup = await origin.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return new LocalStore().get("keys", "selected");
  });
  const page = await browser.newPage();
  await page.goto("/about");
  await page.evaluate(async (backup) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().installIdentity(backup, "restore");
  }, backup);
  await page.route(manifest, old);
  await page.reload();
  const partial = page.getByText(
    "Your history was not read completely. Some of your public choices can be missing from this list.",
  );
  await openTrust(page);
  await expect(partial).toBeVisible();
  for (const heading of ["People I trust", "People I ignore"])
    await expect(trustSection(page, heading)).toHaveText(
      "Your public choices are unknown because your history could not be read.",
    );
  await expect(page.locator("main")).not.toContainText("saved in this browser");
  await expect(page.locator("main")).not.toContainText("Nobody");

  // The next page in the app reads the current snapshot, without a reload.
  await page.unroute(manifest, old);
  await openInApp(page, "/about");
  await expect(page).toHaveTitle(/About/);
  await openTrust(page);
  await expect(undo(trustRow(page, subject))).toHaveCount(1);
  await expect(partial).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("saved in this browser");
  await page.close();
});

test("the number of trusted people adds no request to an identity page or to a later Trust page", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const subjects = Array.from({ length: 5 }, trustSubject);
  await createIdentity(page);
  for (const [index, subject] of subjects.entries())
    await publicTrust(page, subject, index === 0);
  let asked: { subject: string; pinned: boolean }[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    const subject = decodeURIComponent(url.pathname.split("/").at(-1)!);
    if (
      url.pathname.startsWith("/api/v1/identities/") &&
      subjects.includes(subject)
    )
      asked.push({ subject, pinned: url.searchParams.has("snapshot") });
  });
  const openPerson = async (key: string) => {
    await openInApp(page, "/about");
    await expect(page).toHaveTitle(/About/);
    asked = [];
    await openInApp(page, personPath(key));
    await expect(page.getByText(/Trusted publicly for/)).toHaveCount(1);
  };
  const openList = async () => {
    asked = [];
    await openTrust(page);
    await expect(undo(page)).toHaveCount(subjects.length);
  };
  const pinned = () =>
    asked.filter((entry) => entry.pinned).map((entry) => entry.subject);
  const others = () => asked.filter((entry) => entry.subject !== subjects[0]);

  await openPerson(subjects[0]);
  expect(others()).toEqual([]);
  await openList();
  expect(new Set(pinned()).size).toBe(pinned().length);

  // One more signature gives a new snapshot. The saved answers stay.
  const snapshot = async () =>
    (await (await page.request.get("/api/v1/manifest")).json()).snapshot;
  const before = await snapshot();
  await endorseCukta(page, fixture().definitions.cukta1, false);
  await expect.poll(snapshot).not.toBe(before);
  await openList();
  expect(pinned()).toEqual([]);
  await openPerson(subjects[0]);
  expect(pinned()).toEqual([]);
  expect(others()).toEqual([]);
});

test("a choice about a person's new key replaces the choice about the old key", async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const context = await browser.newContext();
  const person = await context.newPage();
  try {
    const old = ((await createIdentity(person)) as { identity: string })
      .identity;
    const signed = posts(person);
    await endorseCukta(person, fixture().definitions.cukta1);
    await createIdentity(page);
    await publicTrust(page, old);
    const current = (await handover(person, signed)).header.issuer;
    // The reader never opens the Trust page, which asks for the person of a key.
    await publicTrust(page, current, false, { mode: "Ignore" });
    await expect(page.getByText(/Ignored publicly for/)).toHaveCount(1);
    await expect(page.getByText(/Trusted publicly for/)).toHaveCount(0);
    for (const key of [current, old]) {
      await openInApp(page, "/about");
      await expect(page).toHaveTitle(/About/);
      await openInApp(page, personPath(key));
      await expect(page.getByText(/Ignored publicly for/)).toHaveCount(1);
      await expect(page.getByText(/Trusted publicly for/)).toHaveCount(0);
    }
  } finally {
    await context.close();
  }
});

test("an open identity page replaces a public choice while its upload is open", async ({
  page,
}) => {
  const subject = trustSubject();
  await createIdentity(page);
  await publicTrust(page, subject);
  await openInApp(page, "/about");
  await expect(page).toHaveTitle(/About/);
  await openInApp(page, personPath(subject));
  const choices = page.getByText(/^Your choices:/);
  await expect(choices).toHaveText(
    "Your choices: Trusted publicly for all judgments. ",
  );
  const ignore = page.getByRole("button", { name: "Ignore their judgments" });

  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() === "POST") await held;
    await route.continue().catch(() => {});
  });
  const ignored = "Your choices: Ignored publicly for all judgments. ";
  try {
    await ignore.click();
    const panel = page.getByRole("region", { name: /^Ignore\b/ });
    await panel.getByRole("radio", { name: /Publicly/ }).check();
    await panel.getByRole("button", { name: "Ignore", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Ignore publicly", exact: true })
      .click();
    await expect(choices).toHaveText(ignored);
    await expect(panel).toBeVisible();
  } finally {
    release();
  }
  const signed = /^Signed\. Others can build on it\./;
  await expect(status(page)).toHaveText(signed);
  await expect(ignore).toBeFocused();
  await expect(ignore).toHaveAttribute("aria-expanded", "false");
  await expect(choices).toHaveText(ignored);
});

test("an open identity page shows a new private rule", async ({ page }) => {
  await createIdentity(page);
  await openInApp(page, personPath(trustSubject()));
  const trust = page.getByRole("button", { name: "Trust their judgments" });
  await expect(trust).toBeVisible();
  const choices = page.getByText(/^Your choices:/);
  await expect(choices).toHaveCount(0);
  await trust.click();
  await page
    .getByRole("region", { name: /^Trust\b/ })
    .getByRole("button", { name: "Trust", exact: true })
    .click();
  await expect(choices).toHaveText(
    "Your choices: Trusted privately for all judgments. ",
  );
  await expect(status(page)).toHaveText(
    "Saved as a private rule in this browser.",
  );
  await expect(trust).toBeFocused();
  await expect(trust).toBeInViewport();
});

test("the Trust page asks nothing about a key that the reader trusted on its identity page", async ({
  page,
}) => {
  const subjects = Array.from({ length: 3 }, trustSubject);
  await createIdentity(page);
  for (const [index, subject] of subjects.entries())
    await publicTrust(page, subject, index === 0);
  const asked: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname.startsWith("/api/v1/identities/") &&
      subjects.includes(decodeURIComponent(url.pathname.split("/").at(-1)!))
    )
      asked.push(url.href);
  });
  await openTrust(page);
  await expect(undo(page)).toHaveCount(subjects.length);
  expect(asked).toEqual([]);
});

const uploads = "**/api/v1/events";
/** Opens the preview of a claim, and returns its publish button. */
async function previewClaim(page: Page, word: string, rafsi: string) {
  await openInApp(page, `/claim/${word}`);
  await page.getByLabel("Rafsi spelling").fill(rafsi);
  await page.getByRole("button", { name: "Check claims and preview" }).click();
  const publish = page.getByRole("button", {
    name: "Sign and publish the claim",
  });
  await expect(publish).toBeVisible();
  return publish;
}

test("a late delivery answer does not replace a newer judgment", async ({
  page,
}) => {
  await createIdentity(page);
  // Other tests read the rafsi of cukta, so this claim is for another word.
  await (await previewClaim(page, "dunda", "dud")).click();
  await acceptFirstSignature(page);
  await expect(status(page)).toContainText("Published the claim dud for dunda");
  const pair = page
    .getByRole("region", { name: "Rafsi claims" })
    .locator("div.definition", { hasText: "dud for dunda" })
    .first();
  const arrow = (name: string) =>
    pair.getByRole("button", { name, exact: true }).first();
  await expect(arrow("Endorse")).toHaveAttribute("aria-pressed", "true");
  const answer = await hold(page, uploads, { answer: true });
  try {
    await arrow("Oppose").click();
    await answer.seen;
    await (await previewClaim(page, "dunda", "dud")).click();
    await expect(arrow("Endorse")).toHaveAttribute("aria-pressed", "true");
  } finally {
    answer.release();
  }
  await expect(status(page)).toHaveText("Your opposition is published.");
  await expect(arrow("Endorse")).toBeEnabled();
  await expect(arrow("Endorse")).toHaveAttribute("aria-pressed", "true");
  await expect(arrow("Oppose")).toHaveAttribute("aria-pressed", "false");
  await pair.locator("details.judgment-details > summary").click();
  await pair.getByRole("button", { name: "Clear my judgment" }).click();
  await expect(status(page)).toContainText("Your judgment is cleared.");
  expect((await lastAction(page)).value).toBe("clear");
  await expect(arrow("Endorse")).toHaveAttribute("aria-pressed", "false");
});

test("after a press, the arrows of that target wait for a history read that holds it", async ({
  page,
}) => {
  const { cukta1, cukta2 } = fixture().definitions;
  await createIdentity(page);
  await openWord(page, "cukta");
  const arrow = endorse(block(page, cukta1));
  const other = endorse(block(page, cukta2));
  await expect(arrow).toHaveAttribute("aria-pressed", "false");
  // The signer reads first. The next read starts at the commit.
  const read = await hold(page, heads, { after: 1 });
  try {
    await arrow.click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(status(page)).toHaveText("Your endorsement is published.");
    await read.seen;
    await expect(arrow).toBeDisabled();
    await arrow.click({ force: true });
    await expect(other).toBeEnabled();
    expect(await localActions(page)).toBe(1);
  } finally {
    read.release();
  }
  await expect(arrow).toHaveAttribute("aria-pressed", "true");
  await arrow.click();
  await expect(status(page)).toHaveText("Your judgment is cleared.");
  expect(await lastAction(page)).toMatchObject({
    target: cukta1,
    value: "clear",
  });
});

/** Holds a new public choice about a trusted person before its commit. */
async function heldIgnore(page: Page, subject: string, mode = "Ignore") {
  await openInApp(page, "/about");
  await expect(page).toHaveTitle(/About/);
  await openInApp(page, personPath(subject));
  await expect(page.getByText(/Trusted publicly for/)).toHaveCount(1);
  const read = await hold(page, heads);
  await publicTrust(page, subject, false, { mode, outcome: null });
  await read.seen;
  await openTrust(page);
  await expect(
    undo(trustSection(page, "People I trust")).first(),
  ).toBeVisible();
  return read;
}

test("an open Trust page follows an action that started on another page", async ({
  page,
}) => {
  const subject = trustSubject();
  await createIdentity(page);
  await publicTrust(page, subject);
  const read = await heldIgnore(page, subject);
  read.release();
  await expect(undo(trustSection(page, "People I ignore"))).toHaveCount(1);
  await expect(trustRow(page, subject)).toHaveCount(1);
  await expect(trustSection(page, "People I trust")).toHaveText(
    "Nobody yet. Open an identity page and choose Trust their judgments.",
  );
});

for (const place of ["the view ID field", "a rule"] as const)
  test(`a change of the Trust page keeps the focus in ${place}`, async ({
    page,
  }) => {
    const [subject, other] = [trustSubject(), trustSubject()];
    await createIdentity(page);
    await publicTrust(page, other);
    await publicTrust(page, subject, false);
    const read = await heldIgnore(page, subject);
    const explanation = page.locator("details", {
      hasText: "How the two views work",
    });
    await explanation.locator("summary").click();
    const field = page.getByLabel("Signed view event ID");
    await field.fill("jve1:12");
    const focused = place === "a rule" ? undo(trustRow(page, other)) : field;
    await focused.focus();
    read.release();
    await expect(undo(trustSection(page, "People I ignore"))).toHaveCount(1);
    await expect(focused).toBeFocused();
    await expect(field).toHaveValue("jve1:12");
    await expect(explanation).toHaveAttribute("open", "");
    for (const name of ["Trust", "People I trust", "People I ignore"])
      await expect(
        page.getByRole("heading", { name, exact: true }),
      ).toHaveCount(1);
  });

test("the open Trust page shows Undo and Make public before and after their delivery", async ({
  page,
}) => {
  const [undone, shared] = [trustSubject(), trustSubject()];
  await createIdentity(page);
  await publicTrust(page, undone);
  await openInApp(page, personPath(shared));
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  await page
    .getByRole("region", { name: /^Trust\b/ })
    .getByRole("button", { name: "Trust", exact: true })
    .click();
  await expect(status(page)).toContainText("Saved as a private rule");
  await openTrust(page);
  await expect(trustRow(page, undone)).toHaveCount(1);
  const clear = await hold(page, uploads);
  try {
    await undo(trustRow(page, undone)).click();
    await clear.seen;
    await expect(trustRow(page, undone)).toHaveCount(0);
  } finally {
    clear.release();
  }
  await expect(status(page)).toContainText("Signed a clear.");
  await expect(trustRow(page, undone)).toHaveCount(0);
  const rule = await hold(page, uploads);
  try {
    await page.getByRole("button", { name: "Make public" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Trust", exact: true })
      .click();
    await rule.seen;
    await expect(undo(trustRow(page, shared))).toHaveCount(1);
  } finally {
    rule.release();
  }
  await expect(status(page)).toContainText("Signed. Others can build on it.");
  await expect(undo(trustRow(page, shared))).toHaveCount(1);
  // A later draw of the private rows keeps the new public rows.
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(trustRow(page, shared)).toHaveCount(1);
  await expect(undo(trustRow(page, shared))).toHaveCount(1);
  await expect(trustRow(page, undone)).toHaveCount(0);
});

test("a claim that ends after the reader opened another page leaves that page open", async ({
  page,
}) => {
  await createIdentity(page);
  const publish = await previewClaim(page, "dunda", "dud");
  const upload = await hold(page, uploads);
  try {
    await publish.click();
    await acceptFirstSignature(page);
    await upload.seen;
    await openInApp(page, "/about");
    await expect(page).toHaveTitle(/About/);
  } finally {
    upload.release();
  }
  await expect(status(page)).toHaveText(
    "Published the claim dud for dunda with your endorsement.",
  );
  await expect(page).toHaveURL(/\/about$/);
  await expect(page).toHaveTitle(/About/);
});

/** Stops the browser from scrolling when content above the view changes. */
const noScrollAnchor = (page: Page) =>
  page.evaluate(() => {
    document.documentElement.style.overflowAnchor = "none";
    document.body.style.overflowAnchor = "none";
  });
/** Lets a held history read answer, and gives the page time to draw it. */
async function answerRead(page: Page, read: { release(): void }) {
  const answer = page.waitForResponse(heads);
  read.release();
  await answer;
  await page.waitForTimeout(300);
}
/** The one of two trusted keys that the Trust page lists first. */
async function topRow(page: Page, first: string, second: string) {
  await expect(undo(page)).toHaveCount(2);
  const link = trustSection(page, "People I trust").first().locator("a");
  return (await link.getAttribute("href")) === personPath(first)
    ? first
    : second;
}
const actions = async (page: Page) =>
  (await savedRecords(page)).map(({ header: { action } }) => [
    action.value,
    action.subject ?? action.target,
  ]);

for (const how of [...presses, finger])
  for (const place of ["above", "below"] as const)
    test(`an Undo pressed with ${how} works once while the row ${place} leaves`, async ({
      page,
      browserName,
    }) => {
      test.skip(how === finger && browserName !== "chromium");
      const [first, second] = [trustSubject(), trustSubject()];
      await createIdentity(page);
      await publicTrust(page, first);
      await publicTrust(page, second, false);
      await openTrust(page);
      const top = await topRow(page, first, second);
      const bottom = top === first ? second : first;
      const [leaves, stays] = place === "above" ? [top, bottom] : [bottom, top];
      const read = await hold(page, heads, { after: 1 });
      const upload = await hold(page, uploads);
      try {
        await undo(trustRow(page, leaves)).click();
        await read.seen;
        await upload.seen;
        const release = await press(page, undo(trustRow(page, stays)), how);
        await answerRead(page, read);
        await release();
        await expect(undo(page)).toHaveCount(0);
      } finally {
        read.release();
        upload.release();
      }
      await expect(status(page)).toContainText("Signed a clear.");
      expect(await actions(page)).toEqual([
        ["heed", first],
        ["heed", second],
        ["clear", leaves],
        ["clear", stays],
      ]);
    });

for (const how of presses)
  test(`Clear in Score details pressed with ${how} works once while another judgment is saved`, async ({
    page,
  }) => {
    const { cukta1, cukta2 } = fixture().definitions;
    await createIdentity(page);
    await endorseCukta(page, cukta1);
    const entry = block(page, cukta1);
    await details(entry).click();
    const clear = entry.getByRole("button", { name: "Clear my judgment" });
    await expect(clear).toBeEnabled();
    const read = await hold(page, heads, { after: 1 });
    const upload = await hold(page, uploads);
    try {
      await endorse(block(page, cukta2)).click();
      await read.seen;
      await upload.seen;
      const release = await press(page, clear, how);
      await answerRead(page, read);
      await expect(endorse(block(page, cukta2))).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(clear).toBeFocused();
      await release();
      await expect(clear).toHaveCount(0);
    } finally {
      read.release();
      upload.release();
    }
    await expect(endorse(entry)).toHaveAttribute("aria-pressed", "false");
    expect(await actions(page)).toEqual([
      ["bless", cukta1],
      ["bless", cukta2],
      ["clear", cukta1],
    ]);
  });

for (const how of presses)
  test(`Remove of a private rule pressed with ${how} works once while a public row leaves`, async ({
    page,
  }) => {
    const [shared, own] = [trustSubject(), trustSubject()];
    await createIdentity(page);
    await publicTrust(page, shared);
    await openInApp(page, personPath(own));
    await page.getByRole("button", { name: "Trust their judgments" }).click();
    await page
      .getByRole("region", { name: /^Trust\b/ })
      .getByRole("button", { name: "Trust", exact: true })
      .click();
    await expect(status(page)).toContainText("Saved as a private rule");
    await openTrust(page);
    const read = await hold(page, heads, { after: 1 });
    const upload = await hold(page, uploads);
    try {
      await undo(trustRow(page, shared)).click();
      await read.seen;
      const remove = trustRow(page, own).getByRole("button", {
        name: "Remove",
        exact: true,
      });
      const release = await press(page, remove, how);
      await answerRead(page, read);
      await expect(remove).toBeFocused();
      await release();
      await expect(page.locator("main .row")).toHaveCount(0);
    } finally {
      read.release();
      upload.release();
    }
    await expect(status(page)).toContainText("Signed a clear.");
    expect(await actions(page)).toEqual([
      ["heed", shared],
      ["clear", shared],
    ]);
  });

for (const how of [...presses, finger])
  for (const mode of ["Ignore", "Trust"] as const)
    test(`an Undo pressed with ${how} does nothing after a new ${mode} for its person`, async ({
      page,
      browserName,
    }) => {
      test.skip(how === finger && browserName !== "chromium");
      const [first, second] = [trustSubject(), trustSubject()];
      await createIdentity(page);
      await publicTrust(page, first);
      await publicTrust(page, second, false);
      await openTrust(page);
      // After Ignore, the other row takes the place of this one. After a
      // second Trust, the new Undo of this row takes the place of the old one.
      const subject = await topRow(page, first, second);
      const other = subject === first ? second : first;
      const read = await heldIgnore(page, subject, mode);
      const row = (await trustRow(page, subject).elementHandle())!;
      const old = (await undo(trustRow(page, subject)).elementHandle())!;
      const release = await press(page, undo(trustRow(page, subject)), how);
      read.release();
      await expect
        .poll(() => old.evaluate((node) => node.isConnected))
        .toBe(false);
      expect(await row.evaluate((node) => node.isConnected)).toBe(true);
      await release();
      await expect(status(page)).toContainText(
        "Signed. Others can build on it.",
      );
      await page.waitForTimeout(300);
      expect(await actions(page)).toEqual([
        ["heed", first],
        ["heed", second],
        [mode === "Trust" ? "heed" : "shun", subject],
      ]);
      await expect(undo(trustRow(page, subject))).toHaveCount(1);
      await expect(undo(trustRow(page, other))).toHaveCount(1);
    });

for (const how of ["mouse", "Enter"] as const)
  for (const mode of ["Ignore", "Trust"] as const)
    test(`the link to a person pressed with ${how} works once after a new ${mode} for that person`, async ({
      page,
    }) => {
      const [first, second] = [trustSubject(), trustSubject()];
      await createIdentity(page);
      await publicTrust(page, first);
      await publicTrust(page, second, false);
      await openTrust(page);
      const subject = await topRow(page, first, second);
      const read = await heldIgnore(page, subject, mode);
      const link = trustRow(page, subject).locator("a.identity-link");
      const old = (await undo(trustRow(page, subject)).elementHandle())!;
      const before = await page.evaluate(() => history.length);
      let release: () => Promise<unknown> = () => page.keyboard.press("Enter");
      if (how === "mouse") release = await press(page, link, how);
      else await link.focus();
      await answerRead(page, read);
      await expect(link).toBeFocused();
      if (how === "Enter")
        expect(await old.evaluate((node) => node.isConnected)).toBe(false);
      await release();
      await expect(page).toHaveURL(
        (url) => url.pathname === personPath(subject),
      );
      expect(await page.evaluate(() => history.length)).toBe(before + 1);
    });

test("an Undo that stays while another rule in its scope is saved still signs", async ({
  page,
}) => {
  const [subject, other] = [trustSubject(), trustSubject()];
  await createIdentity(page);
  await publicTrust(page, subject);
  const read = await hold(page, heads);
  await publicTrust(page, other, false, { outcome: null });
  await read.seen;
  await openTrust(page);
  const control = (await undo(trustRow(page, subject)).elementHandle())!;
  await expect(undo(page)).toHaveCount(1);
  read.release();
  await expect(undo(page)).toHaveCount(2);
  expect(await control.evaluate((node) => node.isConnected)).toBe(true);
  await control.click();
  await expect(trustRow(page, subject)).toHaveCount(0);
  await expect(trustRow(page, other)).toHaveCount(1);
  expect(await actions(page)).toEqual([
    ["heed", subject],
    ["heed", other],
    ["clear", subject],
  ]);
});

for (const delay of [300, 700])
  test(`a tap whose click comes ${delay} ms late signs nothing for another person`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium");
    const keys = Array.from({ length: 4 }, trustSubject);
    await createIdentity(page);
    for (const [index, key] of keys.entries())
      await publicTrust(page, key, index === 0);
    await openTrust(page);
    await expect(undo(page)).toHaveCount(4);
    const links = trustSection(page, "People I trust").locator("a");
    const paths = await links.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("href")),
    );
    const [, pressed, leaves] = paths.map(
      (path) => keys.find((key) => personPath(key) === path)!,
    );
    const read = await hold(page, heads, { after: 1 });
    const upload = await hold(page, uploads);
    try {
      await undo(trustRow(page, leaves)).click();
      await read.seen;
      await upload.seen;
      const release = await press(page, undo(trustRow(page, pressed)), finger);
      await answerRead(page, read);
      await page.evaluate((time) => {
        window.addEventListener("pointerup", () => {
          const start = performance.now();
          while (performance.now() - start < time);
        });
      }, delay);
      await release();
      await expect(trustRow(page, leaves)).toHaveCount(0);
      await page.waitForTimeout(500);
    } finally {
      read.release();
      upload.release();
    }
    await expect(status(page)).toContainText("Signed a clear.");
    const cleared = (await actions(page))
      .filter(([value]) => value === "clear")
      .map(([, subject]) => subject);
    expect(cleared[0]).toBe(leaves);
    // A late click can be lost, but it never acts on another row.
    expect([[], [pressed]]).toContainEqual(cleared.slice(1));
  });

for (const redrawn of [true, false])
  test(`a press on text whose click reaches an Undo ${redrawn ? "does nothing after a redraw" : "works without a redraw"}`, async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium");
    const [first, second, third] = Array.from({ length: 3 }, trustSubject);
    await createIdentity(page);
    await publicTrust(page, first);
    await publicTrust(page, second, false);
    const read = await hold(page, heads);
    if (redrawn) {
      await publicTrust(page, third, false, { outcome: null });
      await read.seen;
    }
    await openTrust(page);
    await expect(undo(page)).toHaveCount(2);
    await noScrollAnchor(page);
    // The status line covers the lower end of the view.
    await page.evaluate(() => window.scrollTo(0, 200));
    const [upper, lower] = [
      await center(undo(page).first()),
      await center(undo(page).last()),
    ];
    // One row lower, the finger is on no control yet.
    const height = lower.y - upper.y;
    const point = { x: lower.x, y: lower.y + height };
    const under = () =>
      page.evaluate(
        ({ x, y }) =>
          document.elementFromPoint(x, y)!.closest("a, button")?.textContent,
        point,
      );
    expect(await under()).toBeUndefined();
    const release = await touch(page, point);
    if (redrawn) {
      await answerRead(page, read);
      await expect(undo(page)).toHaveCount(3);
    } else
      await page.evaluate((space) => {
        const node = document.createElement("div");
        node.style.height = `${space}px`;
        document.querySelector("main h1")!.before(node);
      }, height);
    expect(await under()).toBe("Undo");
    await release();
    if (redrawn) await page.waitForTimeout(500);
    else {
      read.release();
      await expect(undo(page)).toHaveCount(1);
    }
    const clears = (await actions(page)).filter(([value]) => value === "clear");
    expect(clears).toHaveLength(redrawn ? 0 : 1);
  });

for (const how of ["mouse", finger] as const)
  test(`a control below the lists pressed with ${how} works while a row leaves`, async ({
    page,
    browserName,
  }) => {
    test.skip(how === finger && browserName !== "chromium");
    const subject = trustSubject();
    await createIdentity(page);
    await publicTrust(page, subject);
    await publicTrust(page, trustSubject(), false);
    await openTrust(page);
    await noScrollAnchor(page);
    const read = await hold(page, heads, { after: 1 });
    try {
      await undo(trustRow(page, subject)).click();
      await read.seen;
      const below = page.getByRole("button", { name: "Use this view" });
      const release = await press(page, below, how);
      await answerRead(page, read);
      await release();
      await expect(
        page.getByText("Enter a view event ID of the form"),
      ).toBeVisible();
      await expect(trustRow(page, subject)).toHaveCount(0);
    } finally {
      read.release();
    }
  });

test("a finger on an arrow signs nothing else when Score details above empties", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium");
  const { cukta1, cukta2 } = fixture().definitions;
  await createIdentity(page);
  await openWord(page, "cukta");
  const [upper, lower] =
    (await center(endorse(block(page, cukta1)))).y <
    (await center(endorse(block(page, cukta2)))).y
      ? [cukta1, cukta2]
      : [cukta2, cukta1];
  await endorseCukta(page, upper);
  await details(block(page, upper)).click();
  const clear = block(page, upper).getByRole("button", {
    name: "Clear my judgment",
  });
  await expect(clear).toBeEnabled();
  await noScrollAnchor(page);
  const read = await hold(page, heads);
  await endorse(block(page, upper)).click();
  await read.seen;
  const release = await press(page, endorse(block(page, lower)), finger);
  // The message about a second signature can replace the first one at once.
  const said = await status(page).evaluateHandle((node) => {
    const texts: string[] = [];
    new MutationObserver((records) => {
      for (const { addedNodes } of records)
        for (const added of addedNodes) texts.push(added.textContent ?? "");
    }).observe(node, { childList: true });
    return texts;
  });
  read.release();
  // The actions leave at the commit, also during the press.
  await expect(clear).toHaveCount(0);
  await release();
  await expect
    .poll(() => said.jsonValue())
    .toContain("Your judgment is cleared.");
  await page.waitForTimeout(500);
  const signed = await actions(page);
  expect(signed.slice(0, 2)).toEqual([
    ["bless", upper],
    ["clear", upper],
  ]);
  // The arrow can move away from the finger. The press is then lost.
  expect([[], [["bless", lower]]]).toContainEqual(signed.slice(2));
});

test("a redraw keeps a button only with a stated meaning, and a click without a press works", async ({
  page,
}) => {
  await createIdentity(page);
  const setUp = async () => {
    const { actsOn, redraw } = await import(String("/src/lib/redraw.ts"));
    const part = document.createElement("div");
    part.style.cssText = "position:fixed;inset:0;z-index:9;background:white";
    document.body.append(part);
    const clicked: string[] = [];
    const row = (id: string, meaning?: string) => {
      const node = document.createElement("div");
      const button = document.createElement("button");
      button.textContent = "Undo";
      button.addEventListener("click", () => clicked.push(id));
      node.append(button);
      return meaning ? actsOn(node, meaning) : node;
    };
    Object.assign(window, {
      clicked,
      draw: (...rows: [string, string?][]) =>
        redraw(
          part,
          rows.map(([id, meaning]) => row(id, meaning)),
        ),
      first: () => part.querySelector("button")!,
    });
  };
  await page.evaluate(setUp);
  const draw = (...rows: [string, string?][]) =>
    page.evaluate((list) => (window as any).draw(...list), rows);
  const clicked = () => page.evaluate(() => (window as any).clicked);
  const button = page.getByRole("button", { name: "Undo", exact: true });

  await draw(["first"]);
  await draw(["second"]);
  await button.click();
  expect(await clicked()).toEqual(["second"]);
  await draw(["third", "one rule"]);
  await draw(["fourth", "one rule"]);
  await button.click();
  expect(await clicked()).toEqual(["second", "third"]);

  // The pressed button leaves, so the browser sends no click for this press.
  await press(page, button, "mouse");
  await draw(["fifth", "another rule"]);
  await page.mouse.up();
  await page.evaluate(() =>
    (window as any)
      .first()
      .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })),
  );
  await button.focus();
  await page.keyboard.press("Space");
  expect(await clicked()).toEqual(["second", "third", "fifth", "fifth"]);
});

for (const pointer of ["got no click", "is still down"] as const)
  test(`Enter on a link works once after a press on another control that ${pointer}`, async ({
    browser,
  }) => {
    const touch = pointer === "got no click";
    const context = await browser.newContext({ hasTouch: touch });
    const page = await context.newPage();
    try {
      await createIdentity(page);
      await openWord(page, "cukta");
      const arrow = endorse(block(page, fixture().definitions.cukta1));
      await expect(arrow).toHaveAttribute("aria-pressed", "false");
      await arrow.scrollIntoViewIfNeeded();
      const point = await center(arrow);
      if (touch) {
        // The arrow waits for this read, so the tap on it gets no click.
        const read = await hold(page, heads, { after: 1 });
        try {
          await arrow.click();
          await acceptFirstSignature(page, "Sign endorsement");
          await read.seen;
          await expect(arrow).toBeDisabled();
          await page.touchscreen.tap(point.x, point.y);
        } finally {
          read.release();
        }
        await expect(arrow).toHaveAttribute("aria-pressed", "true");
        await expect(arrow).toBeEnabled();
      } else {
        await page.mouse.move(point.x, point.y);
        await page.mouse.down();
      }
      await page.getByRole("link", { name: /^Trust:/ }).focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveTitle(/Trust/);
    } finally {
      await context.close();
    }
  });

const ownLabel = (entry: ReturnType<typeof block>) =>
  entry.locator(".own-judgment");
const labelText = (judgment: string, state?: string) =>
  state
    ? `Delivery of your ${judgment} is ${state}. See Not delivered.`
    : `Your ${judgment} is not delivered yet.`;
/** The values of `aria-pressed` on Endorse and Oppose. */
const pressed = (entry: ReturnType<typeof block>) =>
  Promise.all(
    ["Endorse", "Oppose"].map((name) =>
      entry
        .getByRole("button", { name, exact: true })
        .first()
        .getAttribute("aria-pressed"),
    ),
  );
/** Signs a judgment on the word page. The first upload of it gets a 503. */
async function judgeWithFailure(
  page: Page,
  judgment: "endorsement" | "opposition" | "clear",
) {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await page.clock.install();
  if (judgment === "clear") await endorseCukta(page, target);
  else await openWord(page, "cukta");
  const entry = block(page, target);
  const name = judgment === "opposition" ? "Oppose" : "Endorse";
  const sent = posts(page);
  await page.route(uploads, busy, { times: 1 });
  await entry.getByRole("button", { name, exact: true }).first().click();
  if (judgment !== "clear")
    await acceptFirstSignature(
      page,
      judgment === "opposition" ? "Sign opposition" : "Sign endorsement",
    );
  await expect(status(page)).toHaveText(savedHere);
  const arrows = [
    String(judgment === "endorsement"),
    String(judgment === "opposition"),
  ];
  // The page draws the arrows and the label together, after the message.
  await expect(ownLabel(entry)).toHaveText(
    labelText(judgment, "not confirmed"),
  );
  expect(await pressed(entry)).toEqual(arrows);
  return { entry, sent, arrows };
}

for (const judgment of ["endorsement", "opposition", "clear"] as const) {
  test(`the label of an own ${judgment} goes after a later delivery on the open page`, async ({
    page,
  }) => {
    const { entry, sent, arrows } = await judgeWithFailure(page, judgment);
    const url = page.url();
    const signed = await localActions(page);
    await page.clock.fastForward(16_000);
    await expect(ownLabel(entry)).toHaveText("");
    expect(await pressed(entry)).toEqual(arrows);
    // The same record went out again, and the page stayed open.
    expect(sent.map(({ id }) => id)).toEqual([sent[0].id, sent[0].id]);
    expect(await localActions(page)).toBe(signed);
    expect(page.url()).toBe(url);
  });

  test(`the label of an own ${judgment} says that delivery stopped`, async ({
    page,
  }) => {
    const { entry, arrows } = await judgeWithFailure(page, judgment);
    await page.getByRole("link", { name: "1 not delivered" }).click();
    await page.getByRole("button", { name: "Stop retrying" }).click();
    await expect(status(page)).toContainText("Stopped.");
    await openInApp(page, "/word/cukta");
    for (const load of ["in the app", "again"]) {
      if (load === "again") await page.reload();
      await expect(ownLabel(entry)).toHaveText(labelText(judgment, "stopped"));
      expect(await pressed(entry)).toEqual(arrows);
    }
  });
}

test("the label of an own judgment says that the server refused it, and the actions stay", async ({
  page,
}) => {
  const { entry, arrows } = await judgeWithFailure(page, "endorsement");
  await details(entry).click();
  const clear = entry.getByRole("button", { name: "Clear my judgment" });
  const action = (await clear.elementHandle())!;
  await page.route(uploads, (route) =>
    route.fulfill({ status: 422, json: { message: "Not accepted." } }),
  );
  await page.clock.fastForward(16_000);
  await expect(ownLabel(entry)).toHaveText(labelText("endorsement", "refused"));
  expect(await pressed(entry)).toEqual(arrows);
  expect(await action.evaluate((node) => node.isConnected)).toBe(true);
});

for (const [first, second] of [
  ["bless", "bless"],
  ["bless", "curse"],
] as const)
  test(`the label covers each current head of ${first === second ? "equal" : "conflicting"} judgments`, async ({
    page,
  }) => {
    const target = fixture().definitions.cukta1;
    const backup = await createIdentity(page);
    await page.route(uploads, (route) =>
      route.request().method() === "POST" ? busy(route) : route.continue(),
    );
    await page.clock.install();
    // Two tabs signed at the same time, and the reader stopped one record.
    await page.evaluate(
      async ({ backup, passphrase, corePath, target, values }) => {
        const core = await import(corePath);
        await core.initializeCore();
        const { unlockKey } = await import(String("/src/data/keys.ts"));
        const { outboxItem, signWith } = await import(
          String("/src/data/lifecycle.ts")
        );
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const key = await unlockKey(backup, passphrase);
        for (const [index, value] of values.entries()) {
          const item = outboxItem(
            await signWith(key, backup.identity, [], {
              kind: "judgment.set",
              target,
              value,
            }),
            `tab ${index}`,
            0,
            {
              self: {
                origin: location.origin,
                base: "/api/v1",
                label: "This server",
              },
            },
          );
          await new LocalStore().queueGroup([{ ...item, stopped: !index }]);
        }
      },
      {
        backup: backup as any,
        passphrase: PASSPHRASE,
        corePath,
        target,
        values: [first, second],
      },
    );
    await page.goto("/word/cukta");
    const entry = block(page, target);
    const stopped = labelText("endorsement", "stopped");
    const waits = labelText(
      second === "bless" ? "endorsement" : "opposition",
      "not confirmed",
    );
    await expect(ownLabel(entry)).toContainText(stopped);
    await expect(ownLabel(entry)).toContainText(waits);
    const conflict =
      first === second
        ? ""
        : " Your judgment conflicts between devices. Endorsement, Opposition";
    const arrows = first === second ? ["true", "false"] : [null, null];
    expect(await pressed(entry)).toEqual(arrows);
    await page.unroute(uploads);
    await page.clock.fastForward(16_000);
    await expect(ownLabel(entry)).not.toContainText(waits);
    expect(
      (await ownLabel(entry).innerText())
        .replace("Opposition, Endorsement", "Endorsement, Opposition")
        .trim(),
    ).toBe(stopped + conflict);
    expect(await pressed(entry)).toEqual(arrows);
  });

test("a late lookup stays with its read when another tab clears the judgment", async ({ page, context }) => {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await endorseCukta(page, target);
  const reading = await page.evaluateHandle(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { OwnState } = await import(String("/src/app/context.ts"));
    const store = new LocalStore();
    const { identity } = await store.get("keys", "selected");
    const own = new OwnState(store, { identity, storageAvailable: true, subscribe() {} }, () => false);
    return { own, before: await own.registers() };
  });
  const other = await context.newPage();
  await unlockTab(other);
  await openWord(other, "cukta");
  const button = endorse(block(other, target));
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await button.click();
  await expect(status(other)).toHaveText("Your judgment is cleared.");
  await other.close();
  expect(await reading.evaluate(async ({ own, before }, id) => {
    own.invalidate();
    const after = await own.registers();
    return [after.judgments.get(id).value, before.judgments.get(id).value];
  }, target)).toEqual(["clear", "bless"]);
});

test("a slow judgment refresh explains the wait and keeps focus", async ({ page }) => {
  const target = fixture().definitions.cukta1;
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, target);
  const arrow = endorse(entry);
  let reads = 0, release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(heads, async (route) => {
    if (++reads > 1) await held;
    await route.continue();
  });
  try {
    await arrow.click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(entry.getByText("Updating your judgment…")).toBeVisible();
    await expect(status(page)).not.toContainText("Updating your judgment…");
    await expect(entry.locator('.score')).toBeFocused();
  } finally {
    release();
  }
  await expect(entry.getByText("Updating your judgment…")).toHaveCount(0);
  await expect(arrow).toBeEnabled();
  await expect(status(page)).not.toContainText("Updating your judgment…");
});

test("a reviewer count press survives the end of a judgment read", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 820 });
  await createIdentity(page);
  await openWord(page, "cukta");
  const entry = block(page, fixture().definitions.cukta1);
  const summary = details(entry);
  let reads = 0, release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(heads, async (route) => {
    if (++reads > 1) await held;
    await route.continue();
  });
  try {
    await endorse(entry).click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(entry.getByText("Updating your judgment…")).toBeVisible();
    await summary.scrollIntoViewIfNeeded();
    const box = (await summary.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    release();
    await expect(endorse(entry)).toBeEnabled();
    await page.mouse.up();
    await expect(summary.locator("..")).toHaveAttribute("open", "");
  } finally {
    release();
  }
});

test("replacing a focused conflict link moves focus to the score", async ({ page }) => {
  const target = fixture().definitions.cukta2;
  const user = new Signatory();
  await deliver(page, ...["bless", "curse"].map((value) =>
    user.sign({ kind: "judgment.set", target, value }, null, [])));
  await signIn(page, user);
  await openWord(page, "cukta");
  const entry = block(page, target);
  await expect(entry.locator(".own-judgment a")).toHaveCount(2);
  await expect(entry.locator(".own-judgment a").nth(0)).toBeVisible();
  await expect(entry.locator(".own-judgment a").nth(1)).toBeVisible();
  let release!: () => void, releaseAfter!: () => void, reached!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const heldAfter = new Promise<void>((resolve) => { releaseAfter = resolve; });
  const arrived = new Promise<void>((resolve) => { reached = resolve; });
  let reads = 0;
  await page.route(heads, async (route) => {
    if (++reads === 1) { reached(); await held; } else await heldAfter;
    await route.continue();
  });
  try {
    await endorse(entry).press("Enter");
    await arrived;
    await page.keyboard.press("Tab");
    await expect(entry.locator(".own-judgment a").first()).toBeFocused();
    release();
    await expect(entry.getByText("Updating your judgment…")).toBeVisible();
    await expect(entry.locator(".score")).toBeFocused();
  } finally {
    release();
    releaseAfter();
  }
});
