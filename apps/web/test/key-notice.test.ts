import { test, expect, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  acceptFirstSignature,
  corePath,
  createIdentity,
  createSuccessor,
  fingerprintText,
  tickHandoverApprovals,
  hold,
  openWord,
} from "./helpers.ts";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const status = (page: Page) => page.locator("#app > [role=status]");

function shortIdentity(identity: string): string {
  const hex = identity.split(":")[1] ?? identity;
  return `${hex.slice(0, 4)}…${hex.slice(-4)}`;
}

async function selected(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().get("keys", "selected")).identity as string;
  });
}

async function handOver(page: Page) {
  await page.getByRole("link", { name: "Start", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Move to a new key" }),
  ).toBeVisible();
  const successor = await createSuccessor(page);
  await tickHandoverApprovals(page);
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await expect(status(page)).toContainText("This browser switched from");
  await expect(page).toHaveURL(/\/identity$/);
  // The next handover reads this history. Wait until both records are stored,
  // so a late acceptance is not a change that clears the next approval.
  await page.waitForFunction(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = (await new LocalStore().list("outbox")) as {
      label: { action: string };
      peers: { self: { state: string } };
    }[];
    const rows = items.filter(
      (item) =>
        item.label.action === "key handover" ||
        item.label.action === "handover acceptance",
    );
    return (
      rows.length >= 2 &&
      rows.every((item) => item.peers.self.state === "accepted")
    );
  });
  return successor;
}

test("a bare address and a missing key do not choose a key", async ({
  page,
}) => {
  let reads = 0;
  await page.route("**/api/v1/identity-heads/**", (route) => {
    reads += 1;
    return route.continue();
  });
  const me = await createIdentity(page);
  await page.goto("/identity/compromise");
  await expect(page.getByLabel("Which key")).toHaveValue("");
  await expect(page.getByRole("option", { name: "Choose a key" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
  await page.waitForTimeout(400);
  expect(reads).toBe(0);
  await page.goto(
    `/identity/compromise?key=${encodeURIComponent("ed25519:" + "ab".repeat(32))}&key=${encodeURIComponent(me.identity)}`,
  );
  await expect(page.getByText("This browser can't find that key.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Your key", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
  expect(reads).toBe(0);
  await page.goto(
    `/identity/compromise?key=${encodeURIComponent("not-a-key")}`,
  );
  await expect(
    page.getByText(
      "This browser can't find that key. Choose a key or open its backup on Your key.",
    ),
  ).toBeVisible();
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const backup = await store.get("keys", "selected");
    await store.put("keys", "selected", {
      ...backup,
      identity: "ed25519:" + "cd".repeat(32),
    });
  });
  await page.getByRole("link", { name: "Your key", exact: true }).click();
  await page.locator('a[href^="/identity/compromise"]').first().click();
  await expect(
    page.getByText("The selected key changed. Reload this page."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
});

test("a slow choice and a reload keep the key in the address", async ({
  page,
}) => {
  test.setTimeout(180000);
  const me = await createIdentity(page);
  await openWord(page, "cukta");
  await page
    .locator("article.definition")
    .first()
    .getByRole("button", { name: "Endorse" })
    .click();
  await acceptFirstSignature(page);
  await expect(status(page)).toHaveText("Your endorsement is published.");
  const retired = await page.evaluate(async (passphrase) => {
    const { createKey } = await import(String("/src/data/keys.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const created = await createKey(passphrase);
    await new LocalStore().put(
      "keys",
      `retired:${created.backup.identity}`,
      created.backup,
    );
    return created.backup.identity as string;
  }, PASSPHRASE);
  const gate = await hold(page, "**/api/v1/identity-heads/**");
  await page.goto(
    `/identity/compromise?key=${encodeURIComponent(me.identity)}`,
  );
  await gate.seen;
  await page.getByLabel("Which key").selectOption(retired);
  await expect(page).toHaveURL(
    new RegExp(`key=${encodeURIComponent(retired).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  await expect(page.getByText("This key has no known records.")).toBeVisible();
  await expect(page.getByRole("list").getByRole("checkbox")).toHaveCount(0);
  gate.release();
  await page.waitForTimeout(1500);
  await expect(page.getByLabel("Which key")).toHaveValue(retired);
  await expect(page.getByRole("list").getByRole("checkbox")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: `Preview for ${fingerprintText(retired)}` }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Which key")).toHaveValue(retired);
  await expect(page.getByText("This key has no known records.")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: `Preview for ${fingerprintText(me.identity)}` }),
  ).toHaveCount(0);
});

test("the keyboard opens the older retired key at phone size", async ({
  page,
}) => {
  test.setTimeout(180000);
  const older = await createIdentity(page);
  await handOver(page);
  const current = await handOver(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/identity");
  const olderName = `Report it stolen ${fingerprintText(older.identity)}`;
  const olderLink = page.getByRole("link", { name: olderName, exact: true });
  await expect(olderLink).toHaveAttribute(
    "href",
    `/identity/compromise?key=${encodeURIComponent(older.identity)}`,
  );
  await expect(
    page.getByRole("link", {
      name: `Report ${fingerprintText(current)}`,
      exact: true,
    }),
  ).toHaveAttribute(
    "href",
    `/identity/compromise?key=${encodeURIComponent(current)}`,
  );
  await page.locator("main h1").focus();
  let found = false;
  for (let step = 0; step < 40; step++) {
    await page.keyboard.press("Tab");
    const name = await page.evaluate(
      () =>
        document.activeElement?.getAttribute("aria-label") ??
        document.activeElement?.textContent ??
        "",
    );
    if (name === olderName) {
      found = true;
      break;
    }
  }
  expect(found).toBe(true);
  await page.keyboard.press("Enter");
  expect(new URL(page.url()).searchParams.get("key")).toBe(older.identity);
  await expect(page.getByLabel("Which key")).toHaveValue(older.identity);
  await expect(
    page.getByRole("heading", {
      name: `Preview for ${fingerprintText(older.identity)}`,
    }),
  ).toBeVisible();
  const approval = `I'm reporting ${fingerprintText(older.identity)} as stolen. I understand that I can't undo this notice.`;
  await page.getByRole("list", { name: "Own records in causal order" }).getByRole("checkbox").first().check();
  await page.getByRole("checkbox", { name: approval, exact: true }).check();
  await page.getByRole("button", { name: "Sign the notice" }).click();
  const dialog = page.getByRole("dialog", {
    name: `Unlock ${shortIdentity(older.identity)}`,
    exact: true,
  });
  await expect(dialog).toBeVisible();
  const pass = dialog.getByLabel(
    `Passphrase for ${shortIdentity(older.identity)}`,
    { exact: true },
  );
  await expect(pass).toHaveAttribute("type", "password");
  await pass.fill(PASSPHRASE);
  await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(status(page)).toContainText(
    `This browser saved a theft notice for ${shortIdentity(older.identity)}.`,
  );
  await expect(status(page)).toContainText(
    `Ordinary actions with ${shortIdentity(older.identity)} are disabled.`,
  );
  const notice = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    return items.find(
      (item: { label: { action: string }; identity: string; transport: string }) =>
        item.label.action === "compromise notice",
    );
  });
  const action = JSON.parse(notice.transport).envelope.header.action;
  expect(notice.identity).toBe(older.identity);
  expect(JSON.parse(notice.transport).envelope.header.issuer).toBe(older.identity);
  expect(action.safe).toHaveLength(1);
  expect(await selected(page)).toBe(current);
});

test("a notice list keeps the brodu branch and excludes the sibling", async ({
  page,
}) => {
  test.setTimeout(180000);
  const me = await createIdentity(page);
  const seeded = await page.evaluate(
    async ({ corePath, passphrase }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { outboxItem } = await import(String("/src/data/lifecycle.ts"));
      const store = new LocalStore();
      const backup = await store.get("keys", "selected");
      const key = await unlockKey(backup, passphrase, true);
      const identity = backup.identity as string;
      const nonce = () =>
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
          n.toString(16).padStart(2, "0"),
        ).join("");
      const sign = async (
        previous: string[],
        action: Record<string, unknown>,
        body: unknown,
      ) => {
        const prepared = core.prepareSigning(
          identity,
          previous,
          nonce(),
          action,
          body,
        );
        const signature = new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            key,
            prepared.signing_bytes as BufferSource,
          ),
        );
        return core.finishSigning(prepared, signature) as {
          envelope: { id: string };
          body: unknown;
        };
      };
      const definition = (
        spelling: string,
        text: string,
        previous: string[],
        parents: string[],
      ) => {
        const word = { language: "jbo" as const, spelling };
        return sign(
          previous,
          {
            kind: "definition.publish",
            word: core.wordId(word),
            language: "en",
            parents,
            origin: "native",
          },
          {
            word,
            language: "en",
            text: [[text]],
            frame: null,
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
      };
      const save = async (transport: { envelope: { id: string } }) => {
        const item = outboxItem(transport as never, crypto.randomUUID(), 0, {
          self: {
            origin: location.origin,
            base: "/api/v1",
            label: "this server",
          },
        });
        await store.queueGroup([item]);
        return transport.envelope.id;
      };
      const meaning =
        "a test word that the notice list shows before the cutoff mark and after it";
      const brodu = await save(await definition("brodu", meaning, [], []));
      const revision = await save(
        await definition("brodu", meaning, [brodu], [brodu]),
      );
      const retire = await save(
        await sign(
          [revision],
          { kind: "status.set", target: revision, value: "deprecated" },
          null,
        ),
      );
      const restore = await save(
        await sign(
          [retire],
          { kind: "status.set", target: revision, value: "active" },
          null,
        ),
      );
      const sibling = await definition("ckusro", "a sibling branch", [brodu], []);
      await store.recordBranch(identity, [sibling.envelope as never]);
      return { brodu, revision, retire, restore, ckusro: sibling.envelope.id, meaning };
    },
    { corePath, passphrase: PASSPHRASE },
  );
  await page.goto("/identity");
  await page.getByText("Offline signing", { exact: true }).click();
  await page
    .getByLabel("Sign from history saved in this browser only")
    .check();
  await page.locator('a[href^="/identity/compromise"]').first().click();
  const records = page.getByRole("list", { name: "Own records in causal order" });
  await expect(records.getByRole("checkbox")).toHaveCount(5);
  await expect(page.getByText("You can choose up to 64.")).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: `Preview for ${fingerprintText(me.identity)}`,
    }),
  ).toBeVisible();
  const revised = records.getByRole("checkbox", { name: /revised definition/ });
  await expect(revised).toHaveAccessibleName(
    new RegExp(seeded.meaning.slice(0, 60)),
  );
  const restore = records.getByRole("checkbox", { name: /restored definition/ });
  await restore.check();
  const brodu = records.getByRole("listitem").filter({ hasText: "brodu" });
  await expect(brodu).toHaveCount(4);
  for (const row of await brodu.all()) await expect(row).toContainText("Kept");
  const sibling = records.getByRole("listitem").filter({ hasNotText: "brodu" });
  await expect(sibling).toHaveCount(1);
  await expect(sibling).toContainText("Excluded");
  await expect(page.getByText("Kept 4 · Excluded 1")).toBeVisible();
  const approval = page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ });
  await approval.check();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toBeEnabled();
  let fetches = 0;
  await page.route("**/api/v1/**", (route) => {
    fetches += 1;
    return route.abort();
  });
  const before = fetches;
  await sibling.getByRole("button", { name: "Show record" }).focus();
  await page.keyboard.press("Enter");
  await expect(sibling).toContainText("Text unavailable.");
  expect(fetches).toBe(before);
  await expect(approval).toBeChecked();
  await expect(restore).toBeChecked();
  await restore.uncheck();
  await expect(approval).not.toBeChecked();
  const empty = page.getByRole("checkbox", {
    name: "I approve disabling all authority of this key.",
    exact: true,
  });
  await expect(empty).toBeVisible();
  await expect(empty).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toBeDisabled();
  await expect(page.getByText("Kept 0 · Excluded 5")).toBeVisible();
});
