import { test, expect, type Page } from "@playwright/test";
import { PASSPHRASE, blockServer, corePath, createIdentity } from "./helpers.ts";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const ALPHA =
  "Alpha sentence about a book that a reader keeps and that no other row may repeat here today.";
const BETA =
  "Beta sentence about a book that a reader lends and that no other row may repeat here today.";
const REASON = "The pump room key was copied on Tuesday.";

async function plant(
  page: Page,
  passphrase: string,
  kind: "votes" | "report",
  deliver: boolean,
) {
  return page.evaluate(
    async ({ corePath, passphrase, kind, deliver, alpha, beta, reason }) => {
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
        Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, "0"),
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
          envelope: { id: string; header: { content: unknown } };
          body: unknown;
        };
      };
      const definition = (text: string, previous: string[]) => {
        const word = { language: "jbo" as const, spelling: "r4votek" };
        return sign(
          previous,
          {
            kind: "definition.publish",
            word: core.wordId(word),
            language: "en",
            parents: previous,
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
      const ids: string[] = [];
      const save = async (transport: { envelope: { id: string } }) => {
        ids.push(transport.envelope.id);
        await store.queueGroup([
          outboxItem(transport as never, crypto.randomUUID(), 0, {
            self: {
              origin: location.origin,
              base: "/api/v1",
              label: "this server",
            },
          }),
        ]);
        if (!deliver) return;
        const response = await fetch("/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(transport),
        });
        if (!response.ok) throw new Error(await response.text());
      };
      if (kind === "report") {
        await save(
          await sign(
            [],
            {
              kind: "report.set",
              subject: identity,
              category: "impersonation",
              value: "report",
            },
            { text: [[reason]] },
          ),
        );
      } else {
        const first = await definition(alpha, []);
        await save(first);
        const second = await definition(beta, []);
        await save(second);
        await save(
          await sign(
            [first.envelope.id],
            { kind: "judgment.set", target: first.envelope.id, value: "bless" },
            null,
          ),
        );
        await save(
          await sign(
            [second.envelope.id],
            {
              kind: "judgment.set",
              target: second.envelope.id,
              value: "bless",
            },
            { text: [["A short reason for the second vote."]] },
          ),
        );
      }
      if (deliver)
        for (const item of await store.list("outbox"))
          await store.delete("outbox", item.id);
      return ids;
    },
    { corePath, passphrase, kind, deliver, alpha: ALPHA, beta: BETA, reason: REASON },
  );
}

async function waitReceipts(page: Page, ids: string[]) {
  for (const id of ids) {
    await expect
      .poll(() =>
        page.evaluate(async (eventId) => {
          const response = await fetch(
            `/api/v1/receipts/${encodeURIComponent(eventId)}`,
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
}

async function openReport(page: Page) {
  await page.getByRole("link", { name: /^Report / }).click();
  await expect(
    page.getByRole("heading", { name: "Report a stolen key" }),
  ).toBeVisible();
}

test("two local votes name two definitions while offline", async ({ page }) => {
  test.setTimeout(180000);
  await createIdentity(page);
  await plant(page, PASSPHRASE, "votes", false);
  await page.getByText("Offline signing", { exact: true }).click();
  await page
    .getByLabel("Sign from history saved in this browser only")
    .check();
  const reads = await blockServer(page);
  await openReport(page);
  const list = page.getByRole("list", { name: "Own records in causal order" });
  const votes = list.getByRole("listitem").filter({ hasText: "endorsement" });
  await expect(votes).toHaveCount(2);
  await expect(page.getByText(/This browser has not finished loading/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
  await expect(page.getByText(/Kept \d+ · Excluded/)).toHaveCount(0);
  const alpha = votes.filter({ hasText: ALPHA.slice(0, 60) });
  const beta = votes.filter({ hasText: BETA.slice(0, 60) });
  await expect(alpha).toHaveCount(1);
  await expect(beta).toHaveCount(1);
  const box = alpha.getByRole("checkbox");
  await box.check();
  const show = alpha.getByRole("button", { name: "Show record" });
  await show.focus();
  await show.press("Enter");
  await expect(alpha).toContainText(ALPHA);
  await expect(show).toBeFocused();
  await expect(box).toBeChecked();
  expect(reads).toEqual([]);
  const betaShow = beta.getByRole("button", { name: "Show record" });
  await betaShow.focus();
  await betaShow.press("Enter");
  await expect(beta).toContainText(BETA);
  await expect(beta).toContainText("A short reason for the second vote.");
  await expect(betaShow).toBeFocused();
  expect(reads).toEqual([]);
});

test("two votes load their definitions one at a time", async ({ page }) => {
  test.setTimeout(180000);
  await createIdentity(page);
  const ids = await plant(page, PASSPHRASE, "votes", true);
  await waitReceipts(page, ids);
  await openReport(page);
  const list = page.getByRole("list", { name: "Own records in causal order" });
  const votes = list.getByRole("listitem").filter({ hasText: "endorsement" });
  await expect(votes).toHaveCount(2);
  const first = votes.nth(0);
  const second = votes.nth(1);
  await expect(first).not.toContainText(ALPHA.slice(0, 40));
  await expect(first).not.toContainText(BETA.slice(0, 40));
  await expect(second).not.toContainText(ALPHA.slice(0, 40));
  await expect(second).not.toContainText(BETA.slice(0, 40));
  const bodies: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/bodies/")) bodies.push(request.url());
  });
  const box = first.getByRole("checkbox");
  await box.check();
  const show = first.getByRole("button", { name: "Show record" });
  await show.focus();
  await show.press("Enter");
  await expect(show).toBeFocused();
  await expect(box).toBeChecked();
  const seen = async (row: typeof first) => {
    const text = await row.innerText();
    if (text.includes(ALPHA)) return "alpha" as const;
    if (text.includes(BETA)) return "beta" as const;
    return "" as const;
  };
  await expect.poll(() => seen(first)).not.toBe("");
  const which = await seen(first);
  await expect(second).not.toContainText(ALPHA.slice(0, 40));
  await expect(second).not.toContainText(BETA.slice(0, 40));
  const afterFirst = bodies.length;
  expect(afterFirst).toBeGreaterThan(0);
  const secondShow = second.getByRole("button", { name: "Show record" });
  await secondShow.focus();
  await secondShow.press("Enter");
  await expect(secondShow).toBeFocused();
  await expect(box).toBeChecked();
  await expect.poll(() => seen(second)).toBe(which === "alpha" ? "beta" : "alpha");
  await expect(first).toContainText(which === "alpha" ? ALPHA : BETA);
  if (which === "beta") await expect(first).toContainText("A short reason for the second vote.");
  else await expect(second).toContainText("A short reason for the second vote.");
  expect(bodies.length).toBeGreaterThan(afterFirst);
});

test("a key report shows its reason", async ({ page }) => {
  test.setTimeout(180000);
  await createIdentity(page);
  await plant(page, PASSPHRASE, "report", false);
  await page.getByText("Offline signing", { exact: true }).click();
  await page
    .getByLabel("Sign from history saved in this browser only")
    .check();
  await openReport(page);
  const row = page
    .getByRole("list", { name: "Own records in causal order" })
    .getByRole("listitem")
    .filter({ hasText: "abuse report" });
  await expect(row).toHaveCount(1);
  await row.getByRole("button", { name: "Show record" }).click();
  await expect(row).toContainText(REASON);
});

test("a saved notice replaces the form", async ({ page }) => {
  test.setTimeout(120000);
  const identity = await createIdentity(page);
  await page.evaluate(async (id) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put("keys", `compromised:${id}`, `jve1:${"cd".repeat(32)}`);
  }, identity.identity);
  await page.goto(`/identity/compromise?key=${encodeURIComponent(identity.identity)}`);
  await expect(page.getByText(/This browser already saved a theft notice for /)).toBeVisible();
  await expect(page.getByRole("link", { name: "Your key" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
  await expect(
    page.getByRole("list", { name: "Own records in causal order" }),
  ).toHaveCount(0);
});

test("a notice saved in another tab replaces the form on Sign", async ({
  page,
  context,
}) => {
  test.setTimeout(180000);
  const identity = await createIdentity(page);
  await openReport(page);
  await expect(page.getByText("This key has no known records.")).toBeVisible();
  await page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }).check();
  await page
    .getByRole("checkbox", { name: "I approve disabling all authority of this key." })
    .check();
  const other = await context.newPage();
  await other.goto(
    `/identity/compromise?key=${encodeURIComponent(identity.identity)}`,
  );
  await expect(other.getByText("This key has no known records.")).toBeVisible();
  await other.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }).check();
  await other
    .getByRole("checkbox", { name: "I approve disabling all authority of this key." })
    .check();
  await other.getByRole("button", { name: "Sign the notice" }).click();
  const dialog = other.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByLabel(/Passphrase for /).fill(PASSPHRASE);
  await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(other.locator("#app > [role=status]")).toContainText(
    "saved a theft notice",
  );
  await expect(other.getByRole("region", { name: /Notice status/ })).toContainText(
    "Notice delivered.",
  );
  await page.getByRole("button", { name: "Sign the notice" }).click();
  const unlock = page.getByRole("dialog");
  if (await unlock.isVisible()) {
    await unlock.getByLabel(/Passphrase for /).fill(PASSPHRASE);
    await unlock.getByRole("button", { name: "Unlock", exact: true }).click();
  }
  await expect(
    page.getByText(/This browser already saved a theft notice for /),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Your key" })).toBeVisible();
  await expect(page.locator("#app > [role=status]")).not.toContainText(
    "The history changed",
  );
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
  await expect(
    page.getByRole("checkbox", { name: /I'm reporting .+ as stolen/ }),
  ).toHaveCount(0);
  await other.close();
});

test("a learned notice still allows an own notice", async ({ page }) => {
  test.setTimeout(120000);
  const identity = await createIdentity(page);
  await page.evaluate(async (id) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().put(
      "keys",
      `compromise-known:${id}`,
      `jve1:${"11".repeat(32)}`,
    );
  }, identity.identity);
  await page.goto(`/identity/compromise?key=${encodeURIComponent(identity.identity)}`);
  await expect(page.getByText("This key has no known records.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign the notice" })).toBeVisible();
  await expect(page.getByText(/This browser already saved a theft notice/)).toHaveCount(0);
});
