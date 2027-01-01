import { secondClick } from "./second-click.ts";
import { test, expect, type Page } from "@playwright/test";
import {
  acceptFirstSignature,
  createIdentity,
  createSuccessor,
  establishOwnHistory,
  fingerprintText,
  hideTab,
  hold,
  fixture,
  PASSPHRASE,
  settledWord,
  tickHandoverApprovals,
} from "./helpers.ts";
import { openInApp, unlock } from "./retire-rig.ts";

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
  await openInApp(page, "/claim/tadni");
  await page.getByLabel("Rafsi spelling").fill("tad");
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
      await expect(page.getByLabel("Rafsi spelling")).toHaveValue("tad");
      await expect(page.getByRole("textbox", { name: "Rationale" })).toHaveText(
        "Short and free.",
      );
    },
    names: () => "Claiming tad for tadni and endorsing that pair",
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

    expect(await secondClick(sign)).toEqual([]);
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
    expect(await secondClick(unlockPrompt(page).getByRole("button", { name: "Unlock" }))).toEqual([]);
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
  expect(await secondClick(page.getByRole("button", { name: "Sign and publish the profile" }))).toEqual([]);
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
      await press(page, "Discard report");
      await expect(page).toHaveURL(/\/identity$/);
    } else if (way === "edits it") await press(page, "Edit report");
    else {
      await preview(page).getByRole("button", { name: "Cancel" }).click();
      await press(page, "Keep editing");
    }
    const answered = page.waitForResponse("**/api/v1/identity-heads/**");
    history.release();
    await answered;
    if (way === "leaves the page") {
      // Nothing of the report is on the next page, also no word about a save.
      await expect(page.locator("dialog")).toHaveCount(0);
      await expect(page.locator("main h1")).toBeFocused();
      await page.waitForTimeout(300);
      await expect(status(page)).toBeEmpty();
    } else {
      const reason = page.locator("dialog").getByRole("alert").last();
      await expect(reason).toHaveText("Review the changes before signing.");
      await expect(page.locator("dialog")).toContainText("Many false records");
    }
    expect(await saved(page)).toEqual([]);
    expect(sent).toEqual([]);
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

const other = () => personPath(fixture().identities.curator);
const ways = {
  Back: async (page: Page) => {
    await openInApp(page, other());
    await openInApp(page, personPath());
    return () => page.goBack();
  },
  Forward: async (page: Page) => {
    await openInApp(page, personPath());
    await openInApp(page, other());
    await page.goBack();
    return () => page.goForward();
  },
  "a link": async (page: Page) => {
    await openInApp(page, personPath());
    return () => openInApp(page, other());
  },
};
for (const [way, start] of Object.entries(ways))
  test(`a report goes with its page when the person leaves by ${way}`, async ({
    page,
  }) => {
    await createIdentity(page);
    const leave = await start(page);
    const heading = page.locator("main h1");
    await expect(heading).toBeVisible();
    const person = await heading.innerText();
    await press(page, "Report abuse");
    await expect(editor(page)).toContainText(person);
    await expect(editor(page)).toContainText(fingerprintText(author()));
    await reason(page).click();
    await reason(page).pressSequentially("Many false records");
    for (const place of [editor, preview]) {
      if (place === preview) await press(page, "Preview the public report");
      await expect(place(page)).toContainText(person);
      await leave();
      await expect(discardSheet(page)).toBeVisible();
      await press(page, "Keep editing");
      await expect(page).toHaveURL(new RegExp(`${personPath()}$`));
      await expect(place(page)).toContainText("Many false records");
      await expect(page.locator("dialog")).toHaveCount(1);
      if (way === "Forward") break; // A refused move drops the later pages.
    }
    if (way === "Forward") {
      await openInApp(page, other());
    } else await leave();
    await press(page, "Discard report");
    await expect(page).toHaveURL(new RegExp(`${other()}$`));
    await expect(page.locator("dialog")).toHaveCount(0);
    await expect(heading).toBeFocused();
    await expect(status(page)).toBeEmpty();
    // Without a text there is no question.
    await openInApp(page, personPath());
    await press(page, "Report abuse");
    await expect(reason(page)).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`${other()}$`));
    await expect(page.locator("dialog")).toHaveCount(0);
    await expect(heading).toBeFocused();
    expect(await saved(page)).toEqual([]);
  });

test("a dialog that can sign goes with its page", async ({ page }) => {
  await createIdentity(page);
  const open = async () => {
    await openInApp(page, other());
    await openInApp(page, personPath());
    await press(page, "Trust their judgments");
    await page.getByRole("radio", { name: /Publicly/ }).check();
    await press(page, "Trust");
  };
  const trust = page.getByRole("dialog", {
    name: "Trust: public signed record",
  });
  const leave = async (how = () => page.goBack() as Promise<unknown>) => {
    await how();
    await expect(page.locator("dialog")).toHaveCount(0);
    await expect(page.locator("main h1")).toBeFocused();
  };
  await open();
  await expect(trust).toBeVisible();
  await leave();
  await open();
  await trust.getByRole("button", { name: "Trust", exact: true }).click();
  await expect(notice(page)).toBeVisible();
  await leave();
  await open();
  await trust.getByRole("button", { name: "Trust", exact: true }).click();
  await leave(() =>
    notice(page).getByRole("link", { name: "key page" }).click(),
  );
  await expect(page).toHaveURL(/\/identity$/);
  await press(page, "Lock");
  await open();
  await trust.getByRole("button", { name: "Trust", exact: true }).click();
  await expect(unlockPrompt(page)).toBeVisible();
  await leave();
  expect(await saved(page)).toEqual([]);
});

test("a key that another tab creates ends every request for a key", async ({
  page,
}) => {
  const main = page.locator("main");
  await page.goto("/claim/cukta");
  await expect(main).toContainText("You need a key to sign a rafsi claim.");
  await createIdentity(await page.context().newPage());
  await main.getByRole("link", { name: "Your key", exact: true }).click();
  await expect(page.getByText("Locked", { exact: true })).toBeVisible();
  await expect(page.getByLabel("New passphrase", { exact: true })).toHaveCount(
    0,
  );
  await page.goBack();
  await expect(page.getByLabel("Rafsi spelling")).toBeVisible();
});

for (const kind of ["report", "claim", "judgment"] as const)
  test(`a press for a ${kind} finds the key of another tab`, async ({
    page,
  }) => {
    await page.goto(
      kind === "report"
        ? personPath()
        : kind === "claim"
          ? "/about"
          : "/word/cukta",
    );
    await expect(page.locator("main h1").first()).toBeVisible();
    if (kind === "judgment") await settledWord(page);
    await createIdentity(await page.context().newPage());
    if (kind === "report") {
      await press(page, "Report abuse");
      await expect(editor(page)).toBeVisible();
    } else if (kind === "claim") {
      await openInApp(page, "/claim/cukta");
      await expect(page.getByLabel("Rafsi spelling")).toBeVisible();
    } else {
      await page.getByRole("button", { name: "Endorse" }).first().click();
      await expect(unlockPrompt(page)).toBeVisible();
      await expect(page).toHaveURL(/\/word\/cukta$/);
    }
  });

/** Hands the key over in another tab, and returns the new key. */
async function handOver(page: Page) {
  const tab = await page.context().newPage();
  await unlock(tab);
  await openInApp(tab, "/identity/transfer");
  const successor = await createSuccessor(tab);
  await tickHandoverApprovals(tab);
  await press(tab, "Sign the handover");
  await expect(status(tab)).toContainText("This browser switched from");
  await page.bringToFront();
  return successor;
}
const unlockNow = async (page: Page) => {
  await unlockPrompt(page).getByLabel("Passphrase").fill(PASSPHRASE);
  await unlockPrompt(page).getByRole("button", { name: "Unlock" }).click();
};
async function previewProfile(page: Page) {
  const own = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().get("keys", "selected")).identity;
  });
  await openInApp(page, `${personPath(own)}#edit`);
  await page.getByLabel("Name", { exact: true }).fill("Kept Name");
  await press(page, "Preview the signed claim");
}
const approvals = {
  report: {
    ...kinds.report,
    reason: (page: Page) => editor(page).getByRole("alert").last(),
    async kept(page: Page) {
      await expect(reason(page)).toContainText("Many false records");
    },
    again: "Preview the public report",
  },
  claim: { ...kinds.claim, again: "Check claims and preview" },
  profile: {
    write: previewProfile,
    sign: "Sign and publish the profile",
    reason: status,
    async kept(page: Page) {
      await expect(page.getByLabel("Name", { exact: true })).toHaveValue(
        "Kept Name",
      );
    },
    records: 1,
    again: "Preview the signed claim",
  },
};
for (const kind of ["report", "claim", "profile"] as const)
  test(`a preview of a ${kind} belongs to the key that it was made for`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await createIdentity(page);
    await establishOwnHistory(page);
    const k = approvals[kind];
    await k.write(page);
    const successor = await handOver(page);
    if (kind === "claim" || kind === "profile") {
      await page.getByRole("button", { name: "Open this page again" }).click();
      await expect(page.getByRole("dialog", { name: "Leave without saving?" })).toBeVisible();
      await page.getByRole("button", { name: "Keep editing" }).click();
      await k.kept(page);
      await expect(page.getByRole("button", { name: "Open this page again" })).toBeVisible();
    }
    const before = (await saved(page)).length;
    const sign = page.getByRole("button", { name: k.sign, exact: true });
    await sign.click();
    await expect(k.reason(page)).toContainText("in another tab");
    await k.kept(page);
    // The old preview is gone, so the person looks at a new one.
    await expect(sign).toHaveCount(0);
    expect(await saved(page)).toHaveLength(before);

    await press(page, k.again);
    if (kind === "profile")
      await expect(
        page.getByRole("region", { name: "Profile preview" }),
      ).toContainText(fingerprintText(successor));
    if (kind === "claim") await refuseDelivery(page); // Keep the shared rafsi of cukta unchanged.
    await sign.click();
    await unlockNow(page);
    await expect
      .poll(async () => (await saved(page)).length)
      .toBe(before + k.records);
    for (const record of (await saved(page)).slice(before))
      expect(record.envelope.header.issuer).toBe(successor);
  });

test("the publish page asks again when another tab hands the key over", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await createIdentity(page);
  await establishOwnHistory(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { newDraft } = await import(String("/src/model/draft.ts"));
    const store = new LocalStore();
    const word = "A disposable meaning.";
    await store.put(
      "drafts",
      "current",
      newDraft({
        spelling: "cukta",
        kind: "gismu",
        meaning: word,
        text: word,
        structured: false,
        step: 5,
      }),
    );
    await store.put("packages", "en", {
      search_view: "jve1:" + "a".repeat(64),
      version: 3,
      snapshot: "sha256:" + "a".repeat(64),
      entries: [
        {
          search_status: "active",
          event: "jve1:" + "1".repeat(64),
          word: { language: "jbo", spelling: "cukta" },
          language: "en",
          glosses: [],
          plain_text: "Synthetic entry.",
          classification: { kind: "gismu", selmaho: [] },
          body: null,
          issuer: "ed25519:" + "1".repeat(64),
          notes: false,
          attribution: null,
          rafsi: ["cku"],
          rafsi_complete: true,
        },
      ],
    });
  });
  await openInApp(page, "/new/publish");
  const box = page.getByLabel(/I publish cukta although the local package/);
  const publish = page
    .locator("aside")
    .getByRole("button", { name: "Publish", exact: true });
  await box.check();
  const successor = await handOver(page);
  await expect(page.getByText("Open this page again")).toBeVisible();
  await expect(box).toBeChecked();
  const before = (await saved(page)).length;
  await refuseDelivery(page);
  await publish.click();
  await expect(status(page)).toContainText("in another tab");
  await expect(page.locator("aside")).toContainText(fingerprintText(successor));
  await expect(box).not.toBeChecked();
  await expect(publish).toBeDisabled();
  expect(await saved(page)).toHaveLength(before);

  await box.check();
  await publish.click();
  await unlockNow(page);
  await expect
    .poll(async () => (await saved(page)).length)
    .toBeGreaterThan(before);
  for (const record of (await saved(page)).slice(before))
    expect(record.envelope.header.issuer).toBe(successor);
});

for (const control of ["Endorse", "Make public", "Undo"] as const)
  test(`${control} says that another tab handed the key over`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await createIdentity(page);
    await establishOwnHistory(page);
    if (control === "Endorse") {
      await openInApp(page, "/word/cukta");
      await settledWord(page);
    } else {
      await openInApp(page, personPath());
      await press(page, "Trust their judgments");
      const trust = page.getByRole("region", { name: /^Trust\b/ });
      if (control === "Undo")
        await trust.getByRole("radio", { name: /^Publicly/ }).check();
      await trust.getByRole("button", { name: "Trust", exact: true }).click();
      if (control === "Undo")
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "Trust", exact: true })
          .click();
      await expect(trust).toHaveCount(0);
      await openInApp(page, "/trust");
    }
    const target = page.getByRole("button", { name: control }).first();
    await expect(target).toBeEnabled();
    // Exercise a press before this tab sees the handover.
    await hideTab(page);
    const successor = await handOver(page);
    const before = (await saved(page)).length;
    const pending = control === "Undo" ? await hold(page, "**/api/v1/identity-heads/**") : null;
    await target.click();
    if (control === "Make public")
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Trust", exact: true })
        .click();
    await expect(status(page)).toContainText("in another tab");
    expect(await saved(page)).toHaveLength(before);
    // The successor inherits the choice. Only a new press can clear it.
    if (pending) {
      await pending.seen;
      expect(await target.count()).toBe(0);
      pending.release();
      await target.click();
      await unlockNow(page);
      await expect(target).toHaveCount(0);
      const clear = (await saved(page)).find(({ envelope }: { envelope: import("../src/model/types.ts").Envelope }) =>
        envelope.header.issuer === successor && envelope.header.action.value === "clear");
      expect(clear).toBeDefined();
    }
    expect(errors).toEqual([]);
  });

test("a handover during the unlock prompt signs nothing", async ({ page }) => {
  test.setTimeout(180_000);
  await createIdentity(page);
  await establishOwnHistory(page);
  await openInApp(page, "/identity");
  await press(page, "Lock");
  await openInApp(page, "/word/cukta");
  await settledWord(page);
  await page.getByRole("button", { name: "Endorse" }).first().click();
  await expect(unlockPrompt(page)).toBeVisible();
  await handOver(page);
  const before = (await saved(page)).length;
  await unlockNow(page);
  await expect(status(page)).toContainText("in another tab");
  expect(await saved(page)).toHaveLength(before);
});

for (const kind of ["profile", "claim"] as const)
  test(`a new preview of a ${kind} does not wait for the read of the old one`, async ({
    page,
  }) => {
    await createIdentity(page);
    const sent = await refuseDelivery(page);
    const preview =
      kind === "profile"
        ? "Preview the signed claim"
        : "Check claims and preview";
    const sign =
      kind === "profile" ? "Sign and publish the profile" : kinds.claim.sign;
    if (kind === "claim") await previewClaim(page);
    else {
      await page.getByRole("link", { name: "Edit public profile" }).click();
      await page.getByLabel("Name", { exact: true }).fill("A person");
      await press(page, preview);
    }
    const history = await holdHistory(page);
    await press(page, sign);
    await acceptFirstSignature(page);
    await history.asked;
    await press(page, preview);
    const button = page.getByRole("button", { name: sign, exact: true });
    await expect(button).toBeEnabled();
    await button.click();
    await expect(button).toBeDisabled();
    history.release();
    await expect(status(page)).toContainText("signed and saved here");
    expect(await saved(page)).toHaveLength(kind === "profile" ? 1 : 2);
    expect(new Set(sent).size).toBe(sent.length);
  });

/** Holds every delivery until the returned function runs, and then refuses it. */
async function holdDelivery(page: Page) {
  const sent: string[] = [];
  let refuse!: () => void;
  const gate = new Promise<void>((resolve) => (refuse = resolve));
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    sent.push(route.request().postDataJSON().envelope.id);
    await gate;
    await route.abort().catch(() => {});
  });
  return { sent, refuse };
}
const ids = async (page: Page) =>
  (await saved(page)).map((record: { id: string }) => record.id);
const ALREADY = "This is signed and saved here. Change it to sign again.";

for (const kind of ["claim", "profile"] as const) {
  const k = approvals[kind];
  const sign = (page: Page) =>
    page.getByRole("button", { name: k.sign, exact: true });
  test(`a saved ${kind} is not signed again while its delivery is slow or refused`, async ({
    page,
  }) => {
    await createIdentity(page);
    const delivery = await holdDelivery(page);
    await k.write(page);
    await sign(page).click();
    await acceptFirstSignature(page);
    await expect.poll(() => delivery.sent.length).toBeGreaterThan(0);
    const first = await ids(page);
    expect(first).toHaveLength(k.records);
    await press(page, k.again);
    await expect(status(page)).toHaveText(ALREADY);
    await k.kept(page);
    await expect(sign(page)).toBeDisabled();
    await press(page, k.again);
    expect(await ids(page)).toEqual(first);

    delivery.refuse();
    await expect(status(page)).toContainText("signed and saved here. Delivery");
    expect(await ids(page)).toEqual(first);
    // The retry uses the saved IDs. Keep the shared server's fixtures intact.
    await openInApp(page, "/outbox");
    const before = delivery.sent.length;
    await page.getByRole("button", { name: "Try now" }).first().click();
    await expect.poll(() => delivery.sent.length).toBeGreaterThan(before);
    for (const id of delivery.sent.slice(before)) expect(first).toContain(id);
    expect(await ids(page)).toEqual(first);
  });

  test(`an edit during the delivery of a ${kind} makes a new signature possible`, async ({
    page,
  }) => {
    await createIdentity(page);
    const delivery = await holdDelivery(page);
    await k.write(page);
    await sign(page).click();
    await acceptFirstSignature(page);
    await expect.poll(() => delivery.sent.length).toBeGreaterThan(0);
    if (kind === "claim") await page.getByLabel("Rafsi spelling").fill("cku");
    else await page.getByLabel("Name", { exact: true }).fill("Another Name");
    await expect(sign(page)).toHaveCount(0);
    await press(page, k.again);
    await sign(page).click();
    await expect.poll(() => ids(page)).toHaveLength(2 * k.records);
    delivery.refuse();
  });

  test(`a ${kind} whose delivery stops with an error is not signed again`, async ({
    page,
  }) => {
    await createIdentity(page);
    await k.write(page);
    await page.evaluate(async () => {
      const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
      DeliveryEngine.prototype.deliverGroup = async () => {
        throw new Error("The delivery stopped.");
      };
    });
    await sign(page).click();
    await acceptFirstSignature(page);
    await expect(status(page)).toContainText("The delivery stopped.");
    const first = await ids(page);
    expect(first).toHaveLength(k.records);
    for (const name of [k.sign, k.again]) {
      await press(page, name);
      await expect(status(page)).toHaveText(ALREADY);
      expect(await ids(page)).toEqual(first);
      await page.evaluate(() => {
        document.querySelector("#app > [role=status]")!.textContent = "";
      });
    }
  });
}

test("another tab learns of a key without replacing the form", async ({ page, context }) => {
  await page.goto("/identity");
  const input = page.getByLabel("New passphrase", { exact: true });
  await input.fill("Still entering this");
  await createIdentity(await context.newPage());
  await expect(page.locator('header a[href="/identity"]')).toContainText("key locked");
  await expect(page.getByText("Open this page again")).toBeVisible();
  await expect(input).toHaveValue("Still entering this");
  await expect(input).toBeFocused();
  await page.getByRole("button", { name: "Open this page again" }).click();
  await page.getByRole("button", { name: "Leave without saving", exact: true }).click();
  await expect(input).not.toBeVisible();
});

test("the key notice opens an empty rafsi claim without a question", async ({ page }) => {
  test.setTimeout(180_000);
  await createIdentity(page);
  await establishOwnHistory(page);
  await openInApp(page, "/claim/tadni");
  await handOver(page);
  await page.getByRole("button", { name: "Open this page again" }).click();
  await expect(page.getByRole("button", { name: "Open this page again" })).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Leave without saving?" })).toHaveCount(0);
  await expect(page.getByLabel("Rafsi spelling")).toHaveValue("");
});

test("the key notice protects either part of a rafsi claim", async ({ page }) => {
  test.setTimeout(180_000);
  await createIdentity(page);
  await establishOwnHistory(page);
  await openInApp(page, "/claim/tadni");
  const spelling = page.getByLabel("Rafsi spelling");
  const rationale = page.getByRole("textbox", { name: "Rationale" });
  await spelling.fill("tad");
  await handOver(page);
  const reopen = page.getByRole("button", { name: "Open this page again" });
  await reopen.click();
  await page.getByRole("button", { name: "Keep editing" }).click();
  await expect(spelling).toHaveValue("tad");
  await spelling.fill("");
  await rationale.fill("A reason");
  await reopen.click();
  await page.getByRole("button", { name: "Leave without saving", exact: true }).click();
  await expect(rationale).toHaveText("");
});

for (const hidden of [false, true])
  test(`another tab learns of a judgment, hidden = ${hidden}`, async ({ page, context }) => {
    await createIdentity(page);
    await establishOwnHistory(page);
    const other = await context.newPage();
    const id = fixture().definitions.cukta1;
    const arrow = (tab: Page) => tab.locator(`article[data-key="${id}"]`).getByRole("button", { name: "Endorse", exact: true });
    if (hidden) await other.addInitScript(() => {
      Object.defineProperty(window, "BroadcastChannel", { value: undefined });
    });
    await openInApp(page, "/word/cukta");
    await other.goto("/word/cukta");
    for (const tab of [page, other]) {
      await settledWord(tab);
      await expect(arrow(tab)).toHaveAttribute("aria-pressed", "false");
    }
    const summary = other.locator(`article[data-key="${id}"] .judgment-details summary`).first();
    await summary.click();
    const input = other.getByLabel("Search words and meanings");
    await input.fill("still typing");
    if (hidden) await hideTab(other);
    const post = await hold(page, "**/api/v1/events");
    await arrow(page).click();
    await post.seen;
    if (hidden) await other.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect(arrow(other)).toHaveAttribute("aria-pressed", "true");
    await expect(arrow(other)).toHaveClass(/pending/);
    post.release();
    if (hidden) {
      await expect(arrow(page)).not.toHaveClass(/pending/);
      await other.evaluate(() => document.dispatchEvent(new Event("resume")));
    }
    await expect(arrow(other)).not.toHaveClass(/pending/);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("still typing");
    await expect(summary.locator("..")).toHaveAttribute("open", "");
  });

test("another tab learns of private trust and public Undo", async ({ page, context }) => {
  await createIdentity(page);
  await establishOwnHistory(page);
  const other = await context.newPage();
  await other.goto("/trust");
  await expect(other.getByRole("heading", { name: "Trust", exact: true })).toBeVisible();
  for (const publicly of [false, true]) {
    await openInApp(page, personPath(publicly ? fixture().identities.curator : author()));
    await press(page, "Trust their judgments");
    const panel = page.getByRole("region", { name: /^Trust / });
    if (publicly) await panel.getByRole("radio", { name: /Publicly/ }).check();
    await panel.getByRole("button", { name: "Trust", exact: true }).click();
    if (publicly) await page.getByRole("dialog").getByRole("button", { name: "Trust", exact: true }).click();
    await expect(other.getByRole("button", { name: publicly ? "Undo" : "Make public", exact: true })).toBeVisible();
  }
});

test("a burst of tab hints checks the store once and makes no request for unchanged choices", async ({ page }) => {
  await createIdentity(page);
  await openInApp(page, "/word/cukta");
  await settledWord(page);
  await expect(page.locator("article.definition").first().getByRole("button", { name: "Endorse" }))
    .toHaveAttribute("aria-pressed", "false");
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/")) requests.push(request.url());
  });
  await page.evaluate(async () => {
    const { Session } = await import(String("/src/app/session.ts"));
    const refresh = Session.prototype.refreshKey;
    const checks = { count: 0 };
    Object.assign(window, { checks });
    Session.prototype.refreshKey = async function () {
      await refresh.call(this);
      checks.count++;
    };
    const sender = new BroadcastChannel("jbovlacku-key-changes");
    // A second endpoint in this document receives the same burst as the app.
    const receiver = new BroadcastChannel(sender.name);
    await new Promise<void>((resolve) => {
      let received = 0;
      receiver.onmessage = () => { if (++received === 100) resolve(); };
      for (let i = 0; i < 100; i++) sender.postMessage("saved");
    });
    sender.close();
    receiver.close();
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.runFor(1500);
  await expect.poll(() => page.evaluate(() => (window as any).checks.count)).toBe(1);
  expect(requests).toEqual([]);
});
test("other tabs keep an open trust panel and focus through private and signed choices", async ({ page, context }) => {
  await createIdentity(page);
  await establishOwnHistory(page);
  await openInApp(page, personPath(fixture().identities.curator));
  await press(page, "Trust their judgments");
  const sender = page.getByRole("region", { name: /^Trust / });
  await sender.getByRole("radio", { name: /Publicly/ }).check();
  await sender.getByRole("button", { name: "Trust", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Trust", exact: true }).click();
  await expect(status(page)).toContainText("Signed. Others can build on it.");

  const person = await context.newPage();
  await person.goto(personPath());
  await press(person, "Trust their judgments");
  const panel = person.getByRole("region", { name: /^Trust / });
  const choice = panel.getByRole("radio", { name: /Publicly/ });
  await choice.check();
  await choice.focus();
  const trust = await context.newPage();
  await trust.goto("/trust");
  const undo = trust.getByRole("button", { name: "Undo", exact: true });
  await undo.focus();
  const kept = async () => {
    await expect(panel).toBeVisible();
    await expect(choice).toBeChecked();
    await expect(choice).toBeFocused();
    await expect(undo).toBeFocused();
  };

  await openInApp(page, personPath());
  await press(page, "Trust their judgments");
  await sender.getByRole("button", { name: "Trust", exact: true }).click();
  const line = person.getByText(/Your choices: Trusted privately/);
  await expect(line).toBeVisible();
  await expect(trust.getByRole("button", { name: "Make public" })).toBeVisible();
  await kept();

  // Wait for the second redraw in each tab before checking focus again.
  const previous = await line.elementHandle();
  await openInApp(page, "/word/cukta");
  await settledWord(page);
  await page.locator(`article[data-key="${fixture().definitions.cukta1}"]`)
    .getByRole("button", { name: "Endorse", exact: true }).click();
  await expect(trust.getByText(/This list comes from the history saved/)).toBeVisible();
  await previous!.waitForElementState("hidden");
  await expect(line).toBeVisible();
  await kept();
});
test("a key change during decryption explains why the judgment stopped", async ({ page }) => {
  await createIdentity(page);
  await establishOwnHistory(page);
  await press(page, "Lock");
  await openInApp(page, "/word/cukta");
  await settledWord(page);
  await page.getByRole("button", { name: "Endorse" }).first().click();
  await page.evaluate(() => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    crypto.subtle.decrypt = async (...args) => {
      Object.assign(window, { releaseUnlock: release });
      await gate;
      return decrypt(...args);
    };
  });
  await unlockNow(page);
  await page.waitForFunction(() => "releaseUnlock" in window);
  const successor = await handOver(page);
  const before = (await saved(page)).length;
  await expect(page.locator("header")).toContainText(successor.slice(8, 12));
  await page.evaluate(() => (window as any).releaseUnlock());
  await expect(status(page)).toContainText("in another tab");
  expect(await saved(page)).toHaveLength(before);
});

for (const kind of ["claim", "profile"] as const) for (const mode of ["busy", "saved", "edited"] as const) {
  test(`the key notice explains signing and recognizes a saved ${kind}, mode = ${mode}`, async ({ page }) => {
    test.setTimeout(180_000);
    await createIdentity(page);
    await establishOwnHistory(page);
    const k = approvals[kind];
    await k.write(page);
    await handOver(page);
    await expect(page.getByRole("button", { name: "Open this page again" })).toBeVisible();
    await press(page, k.sign);
    await expect(k.reason(page)).toContainText("in another tab");
    await press(page, k.again);
    const history = await holdHistory(page);
    const delivery = await holdDelivery(page);
    try {
      await press(page, k.sign);
      await unlockNow(page);
      await history.asked;
      const reopen = page.getByRole("button", { name: "Open this page again" });
      if (mode === "busy") {
        await reopen.click();
        await expect(status(page)).toHaveText("Please wait until signing finishes.");
      }
      history.release();
      await expect.poll(() => delivery.sent.length).toBeGreaterThan(0);
      await press(page, k.again);
      await expect(status(page)).toHaveText(ALREADY);
      if (mode === "edited") {
        if (kind === "claim") {
          await page.getByLabel("Rafsi spelling").fill("");
          await page.getByRole("textbox", { name: "Rationale" }).fill("");
        } else await page.getByLabel("Name", { exact: true }).fill("");
        await reopen.click();
        await expect(page.getByRole("dialog", { name: "Leave without saving?" })).toBeVisible();
        await press(page, "Keep editing");
      } else {
        await reopen.click();
        await expect(page.getByRole("dialog", { name: "Leave without saving?" })).toHaveCount(0);
        await expect(reopen).toHaveCount(0);
      }
    } finally {
      history.release();
      delivery.refuse();
    }
  });
}
