import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  openWord,
} from "./helpers.ts";

/** Opens the app's database as a made-up next version of the app does. */
async function openNextVersion(page: Page) {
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
const nextValue = (page: Page, store: string, key: string) =>
  page.evaluate(
    ([store, key]) => (window as any).nextStore.get(store, key),
    [store, key],
  );

test("an upgrade keeps the data, and a failed upgrade changes nothing", async ({
  page,
}) => {
  await page.goto("/about");
  const result = await page.evaluate(async () => {
    const { LocalStore, databaseSteps } = await import(
      String("/src/data/store.ts")
    );
    const name = `upgrade-${crypto.randomUUID()}`;
    const read = async (steps: unknown) => {
      const store = new LocalStore(name, steps);
      const db = await store.database;
      const seen = {
        version: db.version,
        stores: [...db.objectStoreNames],
        draft: await store.get("drafts", "current"),
        theme: (await store.preferences()).theme,
      };
      db.close();
      return seen;
    };
    const first = new LocalStore(name);
    await first.put("drafts", "current", { version: 2, spelling: "cukta" });
    await first.setPreferences({ theme: "dark" });
    (await first.database).close();
    const before = await read(databaseSteps);
    let ran = 0;
    // The step changes and removes data before it fails.
    const failing = [
      ...databaseSteps,
      (db: IDBDatabase, tx: IDBTransaction) => {
        ran++;
        tx.objectStore("drafts").put("changed", "current");
        db.deleteObjectStore("prefs");
        throw new Error("The made-up step fails.");
      },
    ];
    const failure = await new LocalStore(name, failing).database.then(
      () => "opened",
      (error: Error) => error.message,
    );
    const afterFailure = await read(databaseSteps);
    const upgraded = await read([
      ...databaseSteps,
      (db: IDBDatabase, tx: IDBTransaction) => {
        db.createObjectStore("next");
        const drafts = tx.objectStore("drafts");
        const request = drafts.get("current");
        request.onsuccess = () =>
          drafts.put({ ...request.result, added: true }, "current");
      },
    ]);
    const old = await new LocalStore(name).database.then(
      () => "opened",
      (error: Error) => [error.constructor.name, error.message],
    );
    indexedDB.deleteDatabase(name);
    return { before, ran, failure, afterFailure, upgraded, old };
  });
  expect(result.before).toMatchObject({
    version: 1,
    draft: { version: 2, spelling: "cukta" },
    theme: "dark",
  });
  expect(result.ran).toBe(1);
  expect(result.failure).toContain("Local storage did not open.");
  expect(result.afterFailure).toEqual(result.before);
  expect(result.upgraded).toEqual({
    version: 2,
    stores: [...result.before.stores, "next"].sort(),
    draft: { version: 2, spelling: "cukta", added: true },
    theme: "dark",
  });
  expect(result.old).toEqual([
    "NewerVersionError",
    expect.stringContaining("This version does not read or change that data."),
  ]);
});

test("the first version starts empty and leaves the database of a development build alone", async ({
  page,
}) => {
  await page.route("**/src/main.ts*", (route) => route.abort());
  await page.goto("/");
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("jbovlacku-browser-v1", 7);
        request.onupgradeneeded = () =>
          request.result.createObjectStore("drafts").put({ old: true }, "current");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          request.result.close();
          resolve();
        };
      }),
  );
  await page.unroute("**/src/main.ts*");
  await page.goto("/new/meaning");
  await expect(page.getByLabel("Meaning", { exact: true })).toHaveValue("");
  const old = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("jbovlacku-browser-v1");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const read = db.transaction("drafts").objectStore("drafts").get("current");
          read.onsuccess = () => {
            resolve([db.version, read.result]);
            db.close();
          };
        };
      }),
  );
  expect(old).toEqual([7, { old: true }]);
});

test("an old tab stops when a newer version opens, says so, and still exports its text", async ({
  page,
  context,
}) => {
  await page.goto("/new/meaning");
  const meaning = page.getByLabel("Meaning", { exact: true });
  await meaning.fill("The saved text.");
  await expect(page.getByText("Saved in this browser")).toBeVisible();

  const newer = await context.newPage();
  await newer.goto("/about");
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(request.url());
  });
  await openNextVersion(newer);
  const alert = page.getByRole("alert");
  await expect(alert).toContainText(
    "A newer version of this app opened in another tab.",
  );
  await expect(alert).toContainText(
    "Text that is not saved stays on this page until you leave it.",
  );

  await expect(meaning).toHaveValue("The saved text.");
  await meaning.fill("The text after the newer version opened.");
  await expect(
    page.getByText(/Not saved: A newer version of this app opened/),
  ).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export draft" }).click();
  const file = JSON.parse(
    await readFile((await (await download).path())!, "utf8"),
  );
  expect(file.meaning).toBe("The text after the newer version opened.");
  expect(await nextValue(newer, "drafts", "current")).toMatchObject({
    version: 2,
    meaning: "The saved text.",
  });

  // Both paid calls go through the one check, also when a page already waits.
  const refused = await page.evaluate(async () => {
    const { serverFetch } = await import(String("/src/data/api.ts"));
    const { semanticSearch } = await import(
      String("/src/data/semantic-search.ts")
    );
    const message = (error: Error) => error.message;
    return [
      await serverFetch("/api/v1/assist", { method: "POST" }).catch(message),
      await semanticSearch("book", "en", {}, "profile").catch(message),
    ];
  });
  for (const text of refused)
    expect(text).toContain("A newer version of this app opened");
  expect(posts).toEqual([]);

  // The new version works on, and a reload of the old one refuses its data.
  await page.reload();
  await expect(page.getByRole("alert")).toContainText(
    "A newer version of this app wrote the data in this browser.",
  );
  expect(await nextValue(newer, "drafts", "current")).toMatchObject({
    meaning: "The saved text.",
  });
});

test("an old tab signs nothing and sends no record after a newer version opens", async ({
  page,
  context,
}) => {
  await createIdentity(page);
  await openWord(page, "cukta");
  const cards = page.locator("article.definition");
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const sent: string[] = [];
  await page.route("**/api/v1/events", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.push(route.request().postDataJSON().envelope.id);
    await held;
    await route.abort();
  });
  await cards.first().getByRole("button", { name: "Endorse" }).click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect.poll(() => sent.length).toBe(1);

  const newer = await context.newPage();
  await newer.goto("/about");
  await openNextVersion(newer);
  await expect(page.getByRole("alert")).toContainText("A newer version");
  const stored = () =>
    newer.evaluate(async () => (window as any).nextStore.list("outbox"));
  const before = await stored();
  // The answer of the running send comes late. It changes nothing.
  release();
  await expect(
    cards.nth(1).getByRole("button", { name: "Endorse" }),
  ).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(1500);
  expect(sent).toHaveLength(1);
  const after = await stored();
  expect(after).toEqual(before);
  // The record waits for the newer version, which first asks for a receipt.
  expect(after).toHaveLength(1);
  expect(after[0].peers.self.state).toBe("queued");
  expect(after[0].peers.self.sendAttempt).toBeTruthy();
});

test("a key backup of a newer version is refused with its reason", async ({
  page,
}) => {
  await page.goto("/about");
  const messages = await page.evaluate(async (corePath) => {
    const core = await import(corePath);
    await core.initializeCore();
    const { createKey, parseBackup } = await import(
      String("/src/data/keys.ts")
    );
    const { backup } = await createKey("test passphrase with spaces");
    return [1, 2, "2x"].map((version) => {
      try {
        return parseBackup(JSON.stringify({ ...backup, version })).version;
      } catch (error) {
        return (error as Error).message;
      }
    });
  }, corePath);
  expect(messages).toEqual([
    1,
    expect.stringContaining("A newer version of this app made this backup."),
    "This backup format is not supported.",
  ]);
});
