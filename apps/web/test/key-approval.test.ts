import { test, expect, type Page } from "@playwright/test";
import {
  PASSPHRASE,
  corePath,
  createIdentity,
  createSuccessor,
  hold,
  settledWord,
  transferFixture,
} from "./helpers.ts";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const status = (page: Page) => page.locator("#app > [role=status]");

async function armSigns(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as {
      __signs: number;
      __originalSign?: SubtleCrypto["sign"];
    };
    if (!w.__originalSign)
      w.__originalSign = crypto.subtle.sign.bind(crypto.subtle);
    w.__signs = 0;
    const sign = w.__originalSign;
    crypto.subtle.sign = ((...args: Parameters<SubtleCrypto["sign"]>) => {
      w.__signs += 1;
      return sign(...args);
    }) as SubtleCrypto["sign"];
  });
}

async function signs(page: Page) {
  return page.evaluate(
    () => (window as unknown as { __signs: number }).__signs ?? 0,
  );
}

async function handoverRows(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    return items.filter((item: { label: { action: string } }) =>
      ["key handover", "handover acceptance", "compromise notice"].includes(
        item.label.action,
      ),
    ).length;
  });
}

async function selected(page: Page) {
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return (await new LocalStore().get("keys", "selected")).identity as string;
  });
}

/**
 * After the held read is released, a mistaken signature fails this as soon as
 * it happens. The status sentence is the decision. A missing sentence still
 * fails at the end of the wait. `minMs` stays only for a recovery check: once
 * the approval is gone that check returns before any request, so a signature
 * from a missed return has no request event.
 */
async function expectWithdrawn(page: Page, dwellMs: number, minMs = 0) {
  const step = 200;
  for (let waited = 0; waited < dwellMs; waited += step) {
    const n = await signs(page);
    expect(n, "a withdrawn approval still signed").toBe(0);
    const text = (await status(page).textContent()) ?? "";
    if (text.includes("Nothing was signed") && waited >= minMs) {
      expect(await handoverRows(page)).toBe(0);
      return;
    }
    await page.waitForTimeout(step);
  }
  expect(await signs(page), "a withdrawn approval still signed").toBe(0);
  await expect(status(page)).toContainText("Nothing was signed");
  expect(await handoverRows(page)).toBe(0);
}

/**
 * Releases one held history read and waits until that request ends.
 * One poll step after the response lets the page count a signature.
 */
async function settleHeads(page: Page, release: () => void) {
  const response = page
    .waitForResponse(
      (item) => item.url().includes("/api/v1/identity-heads/"),
      { timeout: 20000 },
    )
    .then(() => true)
    .catch(() => false);
  const failed = page
    .waitForEvent("requestfailed", {
      predicate: (request) => request.url().includes("/api/v1/identity-heads/"),
      timeout: 20000,
    })
    .then(() => true)
    .catch(() => false);
  release();
  await Promise.race([response, failed]);
  await page.waitForTimeout(200);
}

async function openHandover(page: Page) {
  const old = await createIdentity(page);
  await page.getByRole("link", { name: "Start", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Move to a new key" }),
  ).toBeVisible();
  const successor = await createSuccessor(page);
  await expect(page.getByText(/One known head|known head/)).toBeVisible();
  return { old, successor };
}

async function approveHandover(page: Page) {
  const boxes = page.getByRole("checkbox");
  await expect(boxes).toHaveCount(3);
  for (const box of await boxes.all()) await box.check();
  const sign = page.getByRole("button", { name: "Sign the handover" });
  await expect(sign).toBeEnabled();
  return sign;
}

test("withdrawing retirement during the history check signs nothing", async ({
  page,
}) => {
  test.setTimeout(180000);
  const { old } = await openHandover(page);
  const sign = await approveHandover(page);
  await armSigns(page);
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/v1/events"))
      posts.push(request.url());
  });
  const gate = await hold(page, "**/api/v1/identity-heads/**");
  await sign.click();
  await expect(
    page.getByRole("button", { name: "Checking the known history…" }),
  ).toBeVisible();
  await gate.seen;
  await page
    .getByRole("checkbox", { name: /old key retires now/ })
    .uncheck();
  await settleHeads(page, () => gate.release());
  await expectWithdrawn(page, 20000);
  expect(posts).toEqual([]);
  expect(await selected(page)).toBe(old.identity);
  await expect(
    page.getByRole("button", { name: "Sign the handover" }),
  ).toBeDisabled();
});

test("a failed history read, another tab, and cancel leave the handover unsigned", async ({
  page,
}) => {
  test.setTimeout(180000);
  const { old } = await openHandover(page);
  await armSigns(page);
  const sign = await approveHandover(page);
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        code: "busy",
        message: "The history read failed.",
        event: null,
        field: null,
      }),
    }),
  );
  await sign.click();
  await expect(status(page)).toContainText("Could not check the history.");
  await expect(status(page)).toContainText("Try again.");
  expect(await signs(page)).toBe(0);
  await expect(page.locator(".fingerprint").first()).toBeVisible();
  await page.unroute("**/api/v1/identity-heads/**");

  for (const box of await page.getByRole("checkbox").all()) await box.check();
  const selection = await hold(page, "**/api/v1/identity-heads/**");
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await selection.seen;
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const current = await store.get("keys", "selected");
    await store.put("keys", "selected", {
      ...current,
      identity: "ed25519:" + "ab".repeat(32),
    });
  });
  selection.release();
  await expect(status(page)).toContainText(
    "The selected key changed. Return to Your key.",
    { timeout: 20000 },
  );
  expect(await signs(page)).toBe(0);
  await page.evaluate(async (identity) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const current = await store.get("keys", "selected");
    await store.put("keys", "selected", { ...current, identity });
  }, old.identity);

  for (const box of await page.getByRole("checkbox").all()) await box.check();
  const heads = await hold(page, "**/api/v1/identity-heads/**");
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await heads.seen;
  const other = await page.context().newPage();
  await other.route("**/approval-history-fixture", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Saved branch</title>" }),
  );
  await other.goto("/approval-history-fixture");
  await other.evaluate(async ({ corePath, old, passphrase }) => {
    const core = await import(corePath);
    await core.initializeCore();
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { unlockKey } = await import(String("/src/data/keys.ts"));
    const { signWith } = await import(String("/src/data/lifecycle.ts"));
    const store = new LocalStore();
    const previous = (await store.get("heads", old.identity)) ?? [];
    const key = await unlockKey(old, passphrase);
    const signed = await signWith(key, old.identity, previous, { kind: "identity.merge" });
    await (await import(String("/test/seed-own.ts"))).seedOwn(store, old.identity, [signed.envelope]);
  }, { corePath, old, passphrase: PASSPHRASE });
  await other.close();
  heads.release();
  await expect(status(page)).toContainText(
    "The history changed. Review it and approve again.",
    { timeout: 20000 },
  );
  expect(await signs(page)).toBe(0);
  expect(await handoverRows(page)).toBe(0);

  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "Sign the handover" }).click();
  const dialog = page.getByRole("dialog", { name: "Unlock your key" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(status(page)).toContainText(
    "Nothing was signed. Review your choices and press Sign again.",
  );
  expect(await signs(page)).toBe(0);
  await expect(
    page.getByRole("button", { name: "Sign the handover" }),
  ).toBeEnabled();
});

test("leaving during the check cancels, and a later approved press signs once", async ({
  page,
}) => {
  test.setTimeout(180000);
  await openHandover(page);
  await armSigns(page);
  const sign = await approveHandover(page);
  const gate = await hold(page, "**/api/v1/identity-heads/**");
  await sign.click();
  await gate.seen;
  await page.getByRole("link", { name: "Cancel", exact: true }).click();
  await expect(page).toHaveURL(/\/identity$/);
  await settleHeads(page, () => gate.release());
  expect(await signs(page)).toBe(0);
  expect(await handoverRows(page)).toBe(0);
  await expect(page).toHaveTitle(/Your key/);

  await page.getByRole("link", { name: "Start", exact: true }).click();
  await createSuccessor(page);
  await approveHandover(page);
  const first = await hold(page, "**/api/v1/identity-heads/**");
  const second = await hold(page, "**/api/v1/identity-heads/**");
  await page.evaluate(() => {
    const w = window as unknown as {
      __signs: number;
      __originalSign: SubtleCrypto["sign"];
      __releaseSign: () => void;
    };
    const sign = w.__originalSign;
    const gates: Array<() => void> = [];
    w.__signs = 0;
    w.__releaseSign = () => {
      gates.shift()?.();
    };
    crypto.subtle.sign = ((...args: Parameters<SubtleCrypto["sign"]>) => {
      w.__signs += 1;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      gates.push(release);
      return gate.then(() => sign(...args));
    }) as SubtleCrypto["sign"];
  });
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await second.seen;
  await page.getByRole("checkbox", { name: /old key retires now/ }).uncheck();
  await page.getByRole("checkbox", { name: /old key retires now/ }).check();
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await first.seen;
  first.release();
  await expect(page.getByRole("button", { name: "Signing…" })).toBeVisible();
  for (const box of await page.getByRole("checkbox").all())
    await expect(box).toBeDisabled();
  await page.evaluate(() =>
    (window as unknown as { __releaseSign: () => void }).__releaseSign(),
  );
  await expect.poll(() => signs(page)).toBe(2);
  for (const box of await page.getByRole("checkbox").all())
    await expect(box).toBeDisabled();
  await page.evaluate(() =>
    (window as unknown as { __releaseSign: () => void }).__releaseSign(),
  );
  await expect(status(page)).toContainText("This browser switched from");
  expect(await handoverRows(page)).toBe(2);
  expect(await signs(page)).toBe(2);
  await settleHeads(page, () => second.release());
  expect(await signs(page)).toBe(2);
  expect(await handoverRows(page)).toBe(2);
  await expect(page).toHaveURL(/\/identity$/);
});

test("changing the trusted records after approval disables the notice", async ({
  page,
}) => {
  test.setTimeout(180000);
  await createIdentity(page);
  for (const word of ["cukta", "vlacku"]) {
    await page.getByLabel("Search words and meanings").fill(word);
    await page.getByLabel("Search words and meanings").press("Enter");
    await page
      .getByRole("region", { name: "Search results" })
      .getByRole("link", { name: word, exact: true })
      .first()
      .click();
    await settledWord(page);
    await page
      .locator("article.definition")
      .first()
      .getByRole("button", { name: "Endorse" })
      .click();
    if (word === "cukta") {
      await page
        .getByRole("dialog", { name: "Before your first public signature" })
        .getByRole("button", { name: "Sign endorsement" })
        .click();
    }
    await expect(status(page)).toContainText("Your endorsement is published.");
  }
  await page.getByRole("link", { name: /key (unlocked|locked)/ }).click();
  await page.getByRole("link", { name: /^Report ed25519 / }).click();
  const records = page.getByRole("list", { name: "Own records in causal order" });
  await expect(records.getByRole("checkbox")).toHaveCount(2);
  await records.getByRole("checkbox").nth(0).check();
  await records.getByRole("checkbox").nth(1).check();
  await page
    .getByRole("checkbox", { name: /I'm reporting .+ as stolen/ })
    .check();
  const sign = page.getByRole("button", { name: "Sign the notice" });
  await expect(sign).toBeEnabled();
  await records.getByRole("checkbox").nth(1).uncheck();
  await expect(
    page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }),
  ).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toBeDisabled();
});

test("unticking and reticking during the notice read signs nothing", async ({
  page,
}) => {
  test.setTimeout(180000);
  await createIdentity(page);
  await page.getByRole("link", { name: /key (unlocked|locked)/ }).click();
  await page.getByRole("link", { name: /^Report ed25519 / }).click();
  await expect(
    page.getByRole("heading", { name: "Report a stolen key" }),
  ).toBeVisible();
  await page
    .getByRole("checkbox", { name: /I'm reporting .+ as stolen/ })
    .check();
  await page
    .getByRole("checkbox", { name: /disabling all authority/ })
    .check();
  await armSigns(page);
  const gate = await hold(page, "**/api/v1/identity-heads/**");
  await page.getByRole("button", { name: "Sign the notice" }).click();
  await gate.seen;
  const acknowledge = page.getByRole("checkbox", {
    name: /I'm reporting .+ as stolen/,
  });
  await acknowledge.uncheck();
  await acknowledge.check();
  await settleHeads(page, () => gate.release());
  await expectWithdrawn(page, 25000);
});

test("recovery ignores a withdrawn approval and a changed file", async ({
  page,
}) => {
  test.setTimeout(180000);
  const data = await transferFixture(page);
  await page.evaluate(() => {
    const anchor = document.createElement("a");
    anchor.href = "/identity/transfer";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  });
  const form = page.getByRole("form", { name: "Recover a lost acceptance" });
  await expect(form).toBeVisible();
  await form.getByLabel("Successor backup file").setInputFiles({
    name: "successor.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(data.successor)),
  });
  await form.getByLabel("Successor backup passphrase").fill(PASSPHRASE);
  for (const box of await form.getByRole("checkbox").all()) await box.check();
  await page.evaluate(() => {
    const original = File.prototype.text;
    let gate: Promise<void> | null = null;
    let open: (() => void) | null = null;
    const marker = window as unknown as {
      __armFile: () => void;
      __releaseFile: () => void;
      __fileWaiting: boolean;
    };
    marker.__armFile = () => {
      gate = new Promise((resolve) => {
        open = resolve;
      });
    };
    marker.__releaseFile = () => open?.();
    marker.__fileWaiting = false;
    File.prototype.text = function () {
      const pending = gate;
      gate = null;
      const value = original.call(this);
      if (!pending) return value;
      marker.__fileWaiting = true;
      return pending.then(() => value);
    };
  });
  await armSigns(page);
  await page.evaluate(
    () => (window as unknown as { __armFile: () => void }).__armFile(),
  );
  await form
    .getByRole("button", { name: "Sign one recovery acceptance" })
    .click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __fileWaiting: boolean }).__fileWaiting,
      ),
    )
    .toBe(true);
  await form
    .getByRole("checkbox", { name: /undiscovered acceptance/ })
    .uncheck();
  await page.evaluate(
    () => (window as unknown as { __releaseFile: () => void }).__releaseFile(),
  );
  await expectWithdrawn(page, 60000, 4000);

  await form
    .getByRole("checkbox", { name: /undiscovered acceptance/ })
    .check();
  await page.evaluate(() => {
    (window as unknown as { __fileWaiting: boolean }).__fileWaiting = false;
    (window as unknown as { __armFile: () => void }).__armFile();
  });
  await form
    .getByRole("button", { name: "Sign one recovery acceptance" })
    .click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __fileWaiting: boolean }).__fileWaiting,
      ),
    )
    .toBe(true);
  await form.getByLabel("Successor backup file").setInputFiles({
    name: "other.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ format: "other" })),
  });
  await page.evaluate(
    () => (window as unknown as { __releaseFile: () => void }).__releaseFile(),
  );
  await expectWithdrawn(page, 60000, 4000);
});

for (const kind of ["handover", "recovery", "theft"] as const)
  test(`a failed save allows a fresh approval for ${kind} on the same page`, async ({ page }) => {
    let old: string;
    let selected: string;
    const pass = page.getByLabel("Successor backup passphrase");
    if (kind === "handover") {
      const data = await openHandover(page);
      old = data.old.identity;
      selected = data.successor;
    } else if (kind === "recovery") {
      const data = await transferFixture(page);
      old = data.old.identity;
      selected = data.successor.identity;
      await page.goto("/identity/transfer");
      await page.getByLabel("Successor backup file").setInputFiles({
        name: "successor.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(data.successor)),
      });
      await pass.fill(PASSPHRASE);
    } else {
      old = selected = (await createIdentity(page)).identity;
      await page.getByRole("link", { name: /key (unlocked|locked)/ }).click();
      await page.getByRole("link", { name: /^Report ed25519 / }).click();
    }
    const current = () => page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return (await new LocalStore().get("keys", "selected")).identity;
    });
    const boxes = page.getByRole("checkbox");
    const sign = page.getByRole("button", {
      name: /^Sign (the handover|one recovery acceptance|the notice)$/,
    });
    await expect(boxes).toHaveCount(kind === "handover" ? 3 : 2);
    for (const box of await boxes.all()) await box.check();
    // Intercept the first outbox write of each transaction.
    const onWrite = (abort: boolean) => page.evaluate((abort) => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args);
        if (this.name === "outbox") {
          IDBObjectStore.prototype.put = put;
          request.addEventListener("success", () => {
            if (abort) return this.transaction.abort();
            document.body.dataset.saving = "yes";
            const keepOpen = () => {
              if (document.body.dataset.saving) this.get(request.result).onsuccess = keepOpen;
            };
            keepOpen();
          });
        }
        return request;
      };
    }, abort);
    await onWrite(true);
    await sign.click();
    await expect(status(page)).toHaveText("Could not save. Nothing was sent.");
    expect(await current()).toBe(old);
    if (kind === "recovery") {
      await expect(pass).toHaveValue("");
      await expect(pass).toBeFocused();
      await pass.fill(PASSPHRASE);
    } else await expect(boxes.first()).toBeFocused();
    if (kind === "theft") await expect(page.getByLabel("Which key")).toBeEnabled();
    await expect(sign).toBeDisabled();
    for (const box of await boxes.all()) {
      await expect(box).not.toBeChecked();
      await box.check();
    }
    const control = kind === "handover"
      ? page.getByRole("button", { name: "Test the backup" })
      : kind === "theft" ? page.getByRole("link", { name: "Cancel", exact: true }) : pass;
    const target = await control.elementHandle();
    await onWrite(false);
    await sign.click();
    await expect(page.locator("body")).toHaveAttribute("data-saving", "yes");
    try {
      await target!.focus();
      const reached = await target!.evaluate((node) => document.activeElement === node);
      await page.keyboard.press("Enter");
      expect(reached).toBe(false);
      await expect(status(page)).not.toContainText("Nothing was signed.");
    } finally {
      await page.evaluate(() => { delete document.body.dataset.saving; });
    }
    await expect(status(page)).toContainText(kind === "theft" ? "saved a theft notice" : "This browser switched from");
    expect(await current()).toBe(selected);
  });
