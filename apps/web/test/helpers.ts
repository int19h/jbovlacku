import {
  expect,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const corePath = `/@fs${resolve("packages/core/src/browser.ts")}`;
export const abortFetchPath = `/@fs${resolve("packages/service/test/fixtures/abort-fetch.ts")}`;
export interface Fixture {
  origin: string;
  /** The server's selected view: the two-root view under the bounds profile. */
  view: string;
  /** Every signed view of the fixture. The shun scenario has one view per profile. */
  views: Record<"bounds" | "shun" | "shunGraphBounds", string>;
  identities: Record<
    | "rootA"
    | "rootB"
    | "curator"
    | "delegate"
    | "author"
    | "importer"
    | "rootC"
    | "rootD"
    | "curator2"
    | "delegate2"
    | "outcast"
    | "loner"
    | "scoped",
    string
  >;
  words: Record<"cukta" | "vlacku" | "lo" | "ckusro" | "dunda", string>;
  definitions: Record<
    | "cukta1"
    | "cukta2"
    | "cukta3"
    | "cuktaRev"
    | "vlacku"
    | "lo"
    | "imported"
    | "dunda1"
    | "dunda2",
    string
  >;
  pair: string;
  claim: string;
}
export function fixture(): Fixture {
  return JSON.parse(readFileSync(process.env.JVC_FIXTURE_FILE!, "utf8"));
}
/** Add a view to the loopback fixture's explicit comparison list. */
export async function offerFixtureView(view: string) {
  const response = await fetch(
    `http://127.0.0.1:${process.env.JVC_READY_PORT}/test-views/${view}`,
    { method: "POST" },
  );
  expect(response.status).toBe(204);
}
export const PASSPHRASE = "test passphrase with spaces";
const guardedWebKitContexts = new WeakSet<BrowserContext>();
/**
 * Linux WebKit with libgcrypt before WebKit 323215@main rejects an Ed25519
 * generateKey result with OperationError when the public or private key starts
 * with a zero byte (WebKit bug 307095, 511/65536). Retry only that exact
 * prototype call on Linux WebKit so own-property mocks and other errors pass
 * through unchanged.
 */
export async function guardLinuxWebKitEd25519(page: Page) {
  if (
    process.platform !== "linux" ||
    page.context().browser()?.browserType().name() !== "webkit"
  )
    return;
  const context = page.context();
  if (guardedWebKitContexts.has(context)) return;
  guardedWebKitContexts.add(context);
  await context.addInitScript(() => {
    const proto = SubtleCrypto.prototype as SubtleCrypto & {
      __linuxWebKitEd25519Guard?: boolean;
    };
    if (proto.__linuxWebKitEd25519Guard) return;
    proto.__linuxWebKitEd25519Guard = true;
    const original = proto.generateKey;
    proto.generateKey = async function (
      this: SubtleCrypto,
      algorithm: AlgorithmIdentifier,
      extractable: boolean,
      keyUsages: readonly KeyUsage[],
    ) {
      const name = typeof algorithm === "string" ? algorithm : algorithm?.name;
      if (String(name).toLowerCase() !== "ed25519")
        return original.call(this, algorithm, extractable, keyUsages);
      for (let attempt = 0; ; attempt++) {
        try {
          return await original.call(this, algorithm, extractable, keyUsages);
        } catch (error) {
          if (
            attempt < 7 &&
            error instanceof DOMException &&
            error.name === "OperationError"
          )
            continue;
          throw error;
        }
      }
    } as typeof proto.generateKey;
  });
}
/** Creates a disposable key through the page and leaves it unlocked. */
export async function createIdentity(page: Page, passphrase = PASSPHRASE) {
  await guardLinuxWebKitEd25519(page);
  await page.goto("/identity");
  await page.getByLabel("New passphrase", { exact: true }).fill(passphrase);
  await page.getByLabel("Repeat passphrase").fill(passphrase);
  await page.getByRole("button", { name: "Create a key" }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  return page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return new LocalStore().get("keys", "selected");
  });
}
/** A locked key asks for the passphrase before the first-signature notice. */
export async function unlockIfAsked(page: Page) {
  const unlock = page.getByRole("dialog", { name: "Unlock your key" });
  const first = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(unlock.or(first)).toBeVisible();
  if (await unlock.isVisible()) {
    await unlock.getByLabel("Passphrase").fill(PASSPHRASE);
    await unlock.getByRole("button", { name: "Unlock" }).click();
  }
}
/**
 * Accepts the one-time first-signature explanation when it appears. Without a
 * label it presses whichever signing button the action shows. A test about the
 * button's name passes that name.
 */
export async function acceptFirstSignature(page: Page, label?: string) {
  const dialog = page.getByRole("dialog", {
    name: "Before your first public signature",
  });
  await expect(dialog).toBeVisible();
  const name =
    label ?? /^(Continue|Sign endorsement|Sign opposition|Clear judgment)$/;
  await dialog.getByRole("button", { name, exact: true }).click();
}
/**
 * Waits until every definition place on the word page has settled.
 * A later text can appear above an earlier card, so the first card is
 * stable only after every header has arrived and no row is still loading.
 */
export async function settledWord(page: Page) {
  const list = page.locator(".definition-list");
  await expect(list).toBeAttached();
  await expect(list).toHaveAttribute("data-headers", "ready");
  await expect(list.locator(":scope > .definition[data-state='pending']")).toHaveCount(0);
}
/** Waits until the person page finishes loading its activity list above the footer. */
export async function settledPerson(page: Page) {
  await expect(
    page.locator('ol[aria-label="Recent activity"] + p > *').first(),
  ).toBeAttached();
}
/** Opens the Trust page from the footer after the current page finishes drawing. */
export async function openTrust(page: Page) {
  const path = new URL(page.url()).pathname;
  if (path === "/about")
    await expect(
      page.getByRole("heading", { name: "Source and notices", exact: true }),
    ).toBeVisible();
  else if (path.startsWith("/word/")) await settledWord(page);
  else if (
    path.startsWith("/identity/") &&
    path !== "/identity/transfer" &&
    path !== "/identity/compromise"
  )
    await settledPerson(page);
  else if (path === "/identity")
    await expect(
      page
        .getByText("This site supplies the code", { exact: false })
        .or(page.getByRole("form", { name: "Create a key" })),
    ).toBeVisible();
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await expect(
    page.getByRole("heading", { name: "Site view", exact: true }),
  ).toBeVisible();
}
/** Navigates inside the app, keeping the in-memory key, by using the header search. */
export async function openWord(page: Page, spelling: string) {
  await page.getByLabel("Search words and meanings").fill(spelling);
  await page.getByLabel("Search words and meanings").press("Enter");
  const results = page.getByRole("region", { name: "Search results" });
  await expect(results).toHaveAttribute("aria-busy", "false");
  await results
    .getByRole("link", { name: spelling, exact: true })
    .first()
    .click();
  await expect(page).toHaveTitle(`${spelling} · jbovlacku`);
  await settledWord(page);
}
export function fingerprintText(identity: string): string {
  const [prefix, hex] = identity.split(":");
  return `${prefix} ${hex.match(/.{1,4}/g)!.join(" ")}`;
}

/** Ordinary page text uses the human spelling of lexical kinds. */
export async function expectKindSpelling(page: Page) {
  const details = page.locator("details").filter({
    has: page.locator("summary", { hasText: /^Developer details$/ }),
  });
  if (
    (await details.count()) &&
    (await details.evaluate((node) => (node as HTMLDetailsElement).open))
  )
    await details.locator("summary").click();
  await expect(page.locator("main")).toContainText("fu'ivla");
  expect(await page.locator("body").innerText()).not.toMatch(
    /\b(?:fuhivla|fuivla)\b/,
  );
}
/**
 * Publishes one endorsement and its clear online, so this browser holds own
 * history for the key. Signing from the history saved in the browser needs
 * that history. The two accepted records then move from the outbox into the
 * saved own history, so a test that counts outbox records does not see them.
 * This accepts the first-signature notice and ends on the identity page,
 * with the key still unlocked.
 */
export async function establishOwnHistory(page: Page) {
  await openWord(page, "cukta");
  const first = page.locator("article.definition").first();
  await first.getByRole("button", { name: "Endorse" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.getByRole("status")).toContainText(
    "Your endorsement is published.",
  );
  const pressed = page.locator(
    'article.definition:has(button[aria-pressed="true"])',
  );
  await expect(pressed).toHaveCount(1, { timeout: 30000 });
  await pressed.getByRole("button", { name: "Endorse" }).click();
  await expect(page.getByRole("status")).toContainText(
    "Your judgment is cleared.",
  );
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { LocalStore } = await import(String("/src/data/store.ts"));
          const items = await new LocalStore().list("outbox");
          return items.map((item: any) => item.peers.self.state).join(",");
        }),
      { timeout: 30000 },
    )
    .toBe("accepted,accepted");
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const items = await store.list("outbox");
    await (await import(String("/test/seed-own.ts"))).seedOwn(
      store,
      items[0].identity,
      items.map((item: any) => JSON.parse(item.transport).envelope),
    );
    for (const item of items) await store.delete("outbox", item.id);
  });
  // Navigate inside the app, so the key stays unlocked.
  await page.evaluate(() => {
    const anchor = document.createElement("a");
    anchor.href = "/identity";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  });
  await expect(page).toHaveTitle(/·/);
}
/**
 * Signs a transfer from a new key to a successor key, and its acceptance when
 * `accepted` is true, and waits until a snapshot contains them.
 */
export async function transferFixture(
  page: Page,
  accepted = false,
  base = "/api/v1",
) {
  const old = await createIdentity(page);
  const data = await page.evaluate(
    async ({ old, accepted, base, corePath, passphrase }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { createKey, unlockKey } = await import(
        String("/src/data/keys.ts")
      );
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const successor = await createKey(passphrase);
      const transfer = await signWith(
        await unlockKey(old, passphrase),
        old.identity,
        [],
        { kind: "identity.transfer", successor: successor.backup.identity },
      );
      const send = async (transport: unknown) => {
        const response = await fetch(`${base}/events`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(transport),
        });
        if (!response.ok) throw new Error(await response.text());
      };
      await send(transfer);
      let accept = null;
      if (accepted) {
        accept = await signWith(successor.key, successor.backup.identity, [], {
          kind: "identity.accept",
          transfer: transfer.envelope.id,
        });
        await send(accept);
      }
      return {
        old,
        successor: successor.backup,
        transfer: transfer.envelope,
        accept: accept?.envelope,
      };
    },
    { old, accepted, base, corePath, passphrase: PASSPHRASE },
  );
  // Recovery tests require these peer records in the completed snapshot.
  for (const event of [data.transfer, ...(data.accept ? [data.accept] : [])]) {
    await expect
      .poll(() =>
        page.evaluate(
          async ({ id, base }) => {
            const response = await fetch(
              `${base}/receipts/${encodeURIComponent(id)}`,
            );
            if (!response.ok) return false;
            const receipt = await response.json();
            return (
              receipt.snapshot !== null &&
              !receipt.reasons.some((reason: string) =>
                ["index_lag", "evaluation_pending"].includes(reason),
              )
            );
          },
          { id: event.id, base },
        ),
      )
      .toBe(true);
  }
  return data;
}

/**
 * Creates the successor key on the handover page and passes its backup test.
 * Returns the identity of the new key.
 */
export async function createSuccessor(page: Page) {
  await guardLinuxWebKitEd25519(page);
  await page.getByLabel("New passphrase for the new key").fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Create the new key" }).click();
  await page
    .getByRole("button", { name: "Download the new key's backup" })
    .click();
  const download = await downloadPromise;
  const path = await download.path();
  const fingerprint = (
    await page
      .getByRole("region", { name: "New key" })
      .locator(".fingerprint")
      .innerText()
  ).replace(/\s+/g, "");
  await page.getByLabel("Backup file").setInputFiles(path!);
  await page.getByLabel("Its passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Test the backup" }).click();
  await expect(page.locator("main").getByRole("status").last()).toContainText(
    "recovers the new key",
  );
  return "ed25519:" + fingerprint.replace(/^ed25519/, "");
}

/** Ticks the three handover approvals after the history has drawn them. */
export async function tickHandoverApprovals(page: Page) {
  const boxes = page.getByRole("checkbox");
  await expect(boxes).toHaveCount(3);
  for (const box of await boxes.all()) await box.check();
}

/**
 * Blocks the server and returns the list of blocked reads of a record or of
 * its text. The delivery of saved records can still go on, and it is no read.
 */
export async function blockServer(page: Page): Promise<string[]> {
  const reads: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    if (
      request.method() === "GET" &&
      /\/api\/v1\/(?:events|bodies)\//.test(request.url())
    )
      reads.push(request.url());
    return route.abort();
  });
  return reads;
}

/** Installs a failing page subscriber on the next saved lifecycle change. */
export async function failLifecycleListener(
  page: Page,
  source: "identity" | "history" | "delivery",
) {
  await page.evaluate(async (source) => {
    const target =
      source === "identity"
        ? (await import(String("/src/app/session.ts"))).Session.prototype
        : source === "history"
          ? (await import(String("/src/app/context.ts"))).OwnState.prototype
          : (await import(String("/src/data/delivery.ts"))).DeliveryEngine
              .prototype;
    const method = {
      identity: "adoptSuccessor",
      history: "invalidate",
      delivery: "holdAutomatic",
    }[source];
    const original = target[method];
    target[method] = function (...args: unknown[]) {
      target[method] = original;
      this.subscribe(() => {
        document.documentElement.dataset.failedSubscriber = source;
        throw new Error("The page could not draw.");
      });
      return original.apply(this, args);
    };
  }, source);
}

/** Holds one request that matches, or only its answer, until the release. */
export async function hold(
  page: Page,
  url: string,
  { after = 0, answer = false } = {},
) {
  let release!: () => void;
  let start!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const seen = new Promise<void>((resolve) => (start = resolve));
  let count = 0;
  await page.route(url, async (route) => {
    if (count++ !== after) return route.fallback();
    const response = answer ? await route.fetch() : undefined;
    start();
    await gate;
    await (response ? route.fulfill({ response }) : route.continue()).catch(
      () => {},
    );
  });
  return { seen, release };
}

export const presses = ["mouse", "Space"] as const;
export const finger = "a finger" as const;
/** Only Chromium lets a test hold a finger on the screen. */
export type Press = (typeof presses)[number] | typeof finger;
/** Puts a finger on a point. The result lifts it. */
export async function touch(page: Page, point: { x: number; y: number }) {
  const browser = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchEnd") =>
    browser.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchStart" ? [point] : [],
    });
  await send("touchStart");
  return () => send("touchEnd");
}
export async function center(control: Locator) {
  const box = (await control.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
/** Starts a press on a control. The result ends the press. */
export async function press(page: Page, control: Locator, how: Press) {
  await control.scrollIntoViewIfNeeded();
  if (how === "Space") {
    await control.focus();
    await page.keyboard.down("Space");
    return () => page.keyboard.up("Space");
  }
  const point = await center(control);
  if (how === finger) return touch(page, point);
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  return () => page.mouse.up();
}

/** Opens the app's database as a made-up next version of the app does. */
export async function openNextVersion(page: Page) {
  await page.evaluate(async () => {
    const { LocalStore, databaseSteps } = await import(
      String("/src/data/store.ts")
    );
    const next = new LocalStore("jbovlacku", [
      ...databaseSteps,
      (db: IDBDatabase) => db.createObjectStore("next"),
    ]);
    await next.database;
    (window as any).nextStore = next;
  });
}

/** Wait until the page status has its message before pressing its button. */
export async function clickPageStatus(page: Page, name: string) {
  const notice = page.getByRole("region", { name: "Page status" });
  await expect(notice.locator("p")).not.toBeEmpty();
  await notice.getByRole("button", { name, exact: true }).click();
}

/** Keep this tab on its old reading until the next press or wake. */
export async function hideTab(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  });
}
