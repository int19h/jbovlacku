import { test, expect, type Page } from "@playwright/test";
import {
  acceptFirstSignature,
  createIdentity,
  fingerprintText,
  fixture,
  PASSPHRASE,
} from "./helpers.ts";
import { openInApp } from "./retire-rig.ts";

const author = () => fixture().identities.author;
const personPath = (subject = author()) =>
  `/identity/${encodeURIComponent(subject)}`;
const status = (page: Page) => page.locator("#app > [role=status]");
const press = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).click();
const editor = (page: Page) =>
  page.getByRole("dialog", { name: "Report identity abuse" });
const preview = (page: Page) =>
  page.getByRole("dialog", { name: "Preview the public report" });
const discardSheet = (page: Page) =>
  page.getByRole("dialog", { name: "Discard this report?" });
const unlockPrompt = (page: Page) =>
  page.getByRole("dialog", { name: "Unlock your key" });
const notice = (page: Page) =>
  page.getByRole("dialog", { name: "Before your first public signature" });
const reason = (page: Page) =>
  page.getByRole("textbox", { name: "Explanation", exact: true });

const saved = (page: Page) =>
  page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().list("outbox"))
      .sort((a: any, b: any) => a.order - b.order)
      .map((item: any) => ({ id: item.id, ...JSON.parse(item.transport) }));
  });

/** Refuses every delivery and lists what the page tried to send. */
async function refuseDelivery(page: Page) {
  const sent: string[] = [];
  await page.route("**/api/v1/events", (route) => {
    if (route.request().method() !== "POST") return route.continue();
    sent.push(route.request().postDataJSON().envelope.id);
    return route.abort();
  });
  return sent;
}

/** The next save of a signed group fails once in this browser. */
const failNextSave = (page: Page) =>
  page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const queue = LocalStore.prototype.queueGroup;
    LocalStore.prototype.queueGroup = async () => {
      LocalStore.prototype.queueGroup = queue;
      throw new Error("The disk is full.");
    };
  });

/** Holds the reads of the own history until the returned function runs. */
async function holdHistory(page: Page) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const asked = new Promise<void>((resolve) => (reached = resolve));
  await page.route("**/api/v1/identity-heads/**", async (route) => {
    reached();
    await gate;
    await route.continue().catch(() => {});
  });
  return { asked, release };
}

async function writeReport(page: Page) {
  await openInApp(page, personPath());
  await press(page, "Report abuse");
  await page.getByLabel("Category").selectOption("spam-flooding");
  await reason(page).click();
  await reason(page).pressSequentially("Many false records");
  await page.keyboard.press("Enter");
  await reason(page).pressSequentially("every day.");
}
async function previewReport(page: Page) {
  await writeReport(page);
  await press(page, "Preview the public report");
  await expect(preview(page)).toContainText("Spam flooding");
}
async function previewClaim(page: Page) {
  await openInApp(page, "/claim/cukta");
  await page.getByLabel("Rafsi spelling").fill("cuk");
  const rationale = page.getByRole("textbox", { name: "Rationale" });
  await rationale.click();
  await rationale.pressSequentially("Short and free.");
  await press(page, "Check claims and preview");
}

const kinds = {
  report: {
    write: previewReport,
    sign: "Sign and publish the report",
    place: preview,
    // The dialog covers the status line, so the reason is in the dialog.
    reason: (page: Page) => preview(page).getByRole("alert"),
    async kept(page: Page) {
      await expect(preview(page)).toContainText("Many false records");
      await expect(preview(page)).toContainText("every day.");
    },
    names: () => `Reporting ${author().slice(8, 12)}…${author().slice(-4)}`,
    records: 1,
  },
  claim: {
    write: previewClaim,
    sign: "Sign and publish the claim",
    place: (page: Page) => page.locator("main"),
    reason: status,
    async kept(page: Page) {
      await expect(page.getByLabel("Rafsi spelling")).toHaveValue("cuk");
      await expect(page.getByRole("textbox", { name: "Rationale" })).toHaveText(
        "Short and free.",
      );
    },
    names: () => "Claiming cuk for cukta and endorsing that pair",
    records: 2,
  },
} as const;

for (const kind of ["report", "claim"] as const) {
  const k = kinds[kind];
  test(`a ${kind} keeps its text through every refusal and is then sent once`, async ({
    page,
  }) => {
    await createIdentity(page);
    await press(page, "Lock");
    const sent = await refuseDelivery(page);
    await k.write(page);
    const sign = page.getByRole("button", { name: k.sign, exact: true });

    await sign.click();
    await unlockPrompt(page).getByLabel("Passphrase").fill("not this one");
    await unlockPrompt(page).getByRole("button", { name: "Unlock" }).click();
    await expect(unlockPrompt(page).getByRole("alert")).toBeVisible();
    await unlockPrompt(page).getByRole("button", { name: "Cancel" }).click();
    await expect(k.reason(page)).toHaveText("Nothing was signed.");
    await k.kept(page);
    await expect(sign).toBeFocused();

    await sign.click();
    await unlockPrompt(page).getByLabel("Passphrase").fill(PASSPHRASE);
    await unlockPrompt(page).getByRole("button", { name: "Unlock" }).click();
    await expect(notice(page)).toContainText(k.names());
    await notice(page).getByRole("button", { name: "Not now" }).click();
    await expect(k.reason(page)).toHaveText("Nothing was signed.");
    await k.kept(page);
    await expect(sign).toBeFocused();

    await failNextSave(page);
    await sign.click();
    await acceptFirstSignature(page);
    await expect(k.reason(page)).toHaveText(
      kind === "report"
        ? "Report not saved. Try again. The disk is full."
        : "The disk is full.",
    );
    await k.kept(page);
    await expect(sign).toBeFocused();
    expect(await saved(page)).toEqual([]);
    expect(sent).toEqual([]);

    await sign.click();
    await expect(status(page)).toContainText("signed and saved here");
    await expect(page.locator("dialog")).toHaveCount(0);
    const records = await saved(page);
    expect(records).toHaveLength(k.records);
    expect(new Set(sent).size).toBe(sent.length);
    // A later attempt repeats the saved record and signs nothing new.
    await openInApp(page, "/outbox");
    const before = sent.length;
    await page.getByRole("button", { name: "Try now" }).first().click();
    await expect.poll(() => sent.length).toBeGreaterThan(before);
    const ids = records.map((record: any) => record.id);
    for (const id of sent) expect(ids).toContain(id);
    expect(await saved(page)).toHaveLength(k.records);
  });
}

test("the first-signature notice of a profile says what is signed", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: "Edit public profile" }).click();
  await page.getByLabel("Name", { exact: true }).fill("A person");
  await press(page, "Preview the signed claim");
  await press(page, "Sign and publish the profile");
  await expect(notice(page)).toContainText("Publishing your profile");
  await notice(page).getByRole("button", { name: "Not now" }).click();
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue(
    "A person",
  );
});

test("Edit report goes back to the same category and explanation", async ({
  page,
}) => {
  await createIdentity(page);
  await refuseDelivery(page);
  await previewReport(page);
  await press(page, "Edit report");
  await expect(editor(page).getByLabel("Category")).toHaveValue(
    "spam-flooding",
  );
  await expect(reason(page)).toBeFocused();
  await expect(reason(page).locator("p")).toHaveText([
    "Many false records",
    "every day.",
  ]);
  await editor(page).getByLabel("Category").selectOption("other");
  await press(page, "Preview the public report");
  await expect(preview(page)).toContainText("Other");
  await press(page, "Sign and publish the report");
  await acceptFirstSignature(page);
  await expect(status(page)).toContainText("signed and saved here");
  await expect(
    page.getByRole("button", { name: "Report abuse" }),
  ).toBeFocused();
  const [record] = await saved(page);
  expect(record.envelope.header.action).toMatchObject({
    kind: "report.set",
    subject: author(),
    category: "other",
  });
  expect(JSON.stringify(record.body)).toContain("every day.");
});

test("Cancel and Escape ask before they drop a report", async ({ page }) => {
  await createIdentity(page);
  await writeReport(page);
  // The rich editor keeps Escape for itself, so the press starts elsewhere.
  await editor(page).getByLabel("Category").focus();
  // Escape again and again only closes the question. After a few presses a
  // browser no longer lets a page stop the close.
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Escape");
    await expect(discardSheet(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(discardSheet(page)).toHaveCount(0);
    await expect(editor(page)).toBeVisible();
  }
  await expect(reason(page)).toContainText("Many false records");
  await press(page, "Preview the public report");
  await preview(page).getByRole("button", { name: "Cancel" }).click();
  await press(page, "Keep editing");
  await expect(preview(page)).toContainText("Many false records");
  await preview(page).getByRole("button", { name: "Cancel" }).click();
  await press(page, "Discard report");
  await expect(page.locator("dialog")).toHaveCount(0);
  // A report about another person starts empty, and closes without a question.
  await openInApp(page, personPath(fixture().identities.curator));
  await press(page, "Report abuse");
  await expect(reason(page)).toHaveText("");
  await page.keyboard.press("Escape");
  await expect(page.locator("dialog")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Report abuse" }),
  ).toBeFocused();
  expect(await saved(page)).toEqual([]);
});

for (const way of ["leaves the page", "edits it", "cancels it"] as const)
  test(`a report is not signed when the person ${way} during the last read`, async ({
    page,
  }) => {
    await createIdentity(page);
    const sent = await refuseDelivery(page);
    await previewReport(page);
    const history = await holdHistory(page);
    await press(page, "Sign and publish the report");
    await acceptFirstSignature(page);
    await history.asked;
    if (way === "leaves the page") {
      await page.goBack();
      await expect(page).toHaveURL(/\/identity$/);
    } else if (way === "edits it") await press(page, "Edit report");
    else {
      await preview(page).getByRole("button", { name: "Cancel" }).click();
      await press(page, "Keep editing");
    }
    const answered = page.waitForResponse("**/api/v1/identity-heads/**");
    history.release();
    await answered;
    await expect(
      page.locator("dialog").getByRole("alert").last(),
    ).toContainText("Review the changes before signing.");
    expect(await saved(page)).toEqual([]);
    expect(sent).toEqual([]);
    await expect(page.locator("dialog")).toContainText("Many false records");
  });

for (const kind of ["report", "claim"] as const)
  test(`without a key the page asks for one before the form of a ${kind}`, async ({
    page,
  }) => {
    const path = kind === "report" ? personPath() : "/claim/cukta";
    const form = () =>
      kind === "report" ? editor(page) : page.getByLabel("Rafsi spelling");
    await page.goto(path);
    if (kind === "report") await press(page, "Report abuse");
    const main = page.locator("main");
    await expect(main).toContainText(
      `You need a key to sign a ${kind === "report" ? "report" : "rafsi claim"}.`,
    );
    await expect(form()).toHaveCount(0);
    await main.getByRole("link", { name: "Your key", exact: true }).click();
    await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
    await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
    await press(page, "Create a key");
    await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/identity$/);
    expect(await saved(page)).toEqual([]);
    await page.goBack();
    if (kind === "report") {
      await expect(main).toContainText(fingerprintText(author()));
      await press(page, "Report abuse");
    }
    await expect(form()).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
    expect(await saved(page)).toEqual([]);
  });

test("a link that names no word asks for no key", async ({ page }) => {
  await page.goto("/claim/%20");
  await expect(page.getByText("This link names no word.")).toBeVisible();
  await expect(page.getByText("You need a key")).toHaveCount(0);
});
