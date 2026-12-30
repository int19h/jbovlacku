import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  openWord,
  openNextVersion,
} from "./helpers.ts";

const nextValue = (page: Page, store: string, key: string) =>
  page.evaluate(
    ([store, key]) => (window as any).nextStore.get(store, key),
    [store, key],
  );

test("an upgrade keeps the data, and a failed upgrade changes nothing", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto("/about");
  const result = await page.evaluate(async () => {
    const { LocalStore, databaseSteps } = await import(
      String("/src/data/store.ts")
    );
    const name = `upgrade-${crypto.randomUUID()}`;
    const read = async (steps: unknown) => {
      const store = new LocalStore(name, steps);
      const db = await store.database;
      const tx = db.transaction(["drafts", "prefs"]);
      const draft = tx.objectStore("drafts").get("current");
      const prefs = tx.objectStore("prefs").get("preferences");
      await new Promise<void>((resolve, reject) => {
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve();
      });
      const seen = {
        version: db.version,
        stores: [...db.objectStoreNames],
        draft: draft.result,
        theme: prefs.result.theme,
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
    return { before, ran, failure, afterFailure, upgraded, old, baseVersion: databaseSteps.length };
  });
  expect(result.before).toMatchObject({
    version: result.baseVersion,
    draft: { version: 2, spelling: "cukta" },
    theme: "dark",
  });
  expect(result.ran).toBe(1);
  expect(result.failure).toContain("Local storage did not open.");
  expect(result.afterFailure).toEqual(result.before);
  expect(result.upgraded).toEqual({
    version: result.baseVersion + 1,
    stores: [...result.before.stores, "next"].sort(),
    draft: { version: 2, spelling: "cukta", added: true },
    theme: "dark",
  });
  expect(result.old).toEqual([
    "NewerVersionError",
    expect.stringContaining("This version does not read or change that data."),
  ]);
  expect(pageErrors).toEqual([]);
});

test("a skipped database version runs each step after the previous one", async ({ page }) => {
  await page.goto("/about");
  const result = await page.evaluate(async () => {
    const { LocalStore, databaseSteps } = await import(String("/src/data/store.ts"));
    const request = <T>(operation: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        operation.onsuccess = () => resolve(operation.result);
        operation.onerror = () => reject(operation.error);
      });
    const step = (number: number) => async (_db: IDBDatabase, tx: IDBTransaction) => {
      const meta = tx.objectStore("meta");
      const row = await request(meta.get("step-order"));
      await request(meta.put([...row, number], "step-order"));
    };
    const steps = [...databaseSteps, step(2), step(3)];
    const read = async (incremental: boolean, fail = false) => {
      const name = crypto.randomUUID();
      const first = new LocalStore(name);
      await first.put("meta", "step-order", [1]);
      (await first.database).close();
      if (incremental) (await new LocalStore(name, steps.slice(0, databaseSteps.length + 1)).database).close();
      const latest = new LocalStore(name, fail ? [
        ...steps.slice(0, databaseSteps.length + 1),
        (db: IDBDatabase, tx: IDBTransaction) => {
          const work = step(3)(db, tx).then(() => {
            throw new Error("The last step failed.");
          });
          void work.catch(() => {});
          return work;
        },
      ] : steps);
      const failure = await latest.database.then(
        () => null,
        (error: Error) => error.message,
      );
      const store = failure ? new LocalStore(name) : latest;
      const db = await store.database;
      return { failure, version: db.version, order: await store.get("meta", "step-order") };
    };
    const incremental = await read(true);
    const skipped = await read(false);
    return { incremental, skipped, failed: await read(false, true), baseVersion: databaseSteps.length };
  });
  expect(result.incremental).toEqual({ failure: null, version: result.baseVersion + 2, order: [1, 2, 3] });
  expect(result.skipped).toEqual(result.incremental);
  expect(result.failed).toEqual({
    failure: expect.stringContaining("Local storage did not open"),
    version: result.baseVersion,
    order: [1],
  });
});

test("a stopped tab ignores a preference change from the newer tab", async ({ page, context }) => {
  await page.goto("/about");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const newer = await context.newPage();
  await newer.goto("/about");
  await openNextVersion(newer);
  await expect(page.getByRole("alert")).toContainText("A newer version");
  await page.evaluate(async () => {
    const { Session } = await import(String("/src/app/session.ts"));
    const refresh = Session.prototype.refreshPreferences;
    Session.prototype.refreshPreferences = async function () {
      try {
        return await refresh.call(this);
      } finally {
        document.documentElement.dataset.preferencesRefreshed = "true";
      }
    };
  });
  await newer.evaluate(async () => {
    await (window as any).nextStore.setPreferences({ theme: "dark" });
    const channel = new BroadcastChannel("jbovlacku-preferences");
    channel.postMessage("changed");
    channel.close();
  });
  await expect(page.locator("html")).toHaveAttribute("data-preferences-refreshed", "true");
  expect(errors).toEqual([]);
});

test("a blocked upgrade reports the open tab and closes its late connection", async ({
  page,
}) => {
  await page.goto("/about");
  const outcome = await page.evaluate(async () => {
    const { LocalStore, databaseSteps } = await import(String("/src/data/store.ts"));
    const name = `blocked-${crypto.randomUUID()}`;
    const first = new LocalStore(name);
    await first.setPreferences({ theme: "dark" });
    const db = await first.database;
    db.onversionchange = () => {};
    const steps = [...databaseSteps, (next: IDBDatabase) => {
      next.createObjectStore("next");
    }];
    const blocked = new LocalStore(name, steps);
    const message = await blocked.database.catch((error: Error) => error.message);
    db.close();

    // The next open would block if the first upgrade leaked its connection.
    const retry = new LocalStore(name, [
      ...steps,
      (next: IDBDatabase) => next.createObjectStore("third"),
    ]);
    const latest = await retry.database;
    const outcome = [message, latest.version - databaseSteps.length, (await retry.preferences()).theme];
    latest.close();
    return outcome;
  });
  expect(outcome).toEqual([
    expect.stringContaining("Local storage is blocked by another open tab."),
    2,
    "dark",
  ]);
});

test("an app blocked by another tab asks the reader to close it and reload", async ({
  page,
  context,
}) => {
  await page.goto("/about");
  const name = await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const db = await store.database;
    db.onversionchange = () => {};
    return db.name;
  });
  const upgrading = await context.newPage();
  await upgrading.addInitScript((name) => {
    const open = indexedDB.open.bind(indexedDB);
    indexedDB.open = (database, version) =>
      open(database, database === name && version ? version + 1 : version);
  }, name);
  await upgrading.goto("/search?q=book&lang=en");
  await expect(upgrading.getByRole("alert")).toContainText(
    "Close the other tabs that use this app, then reload this page.",
  );
  await expect(upgrading.getByRole("link", { name: "cukta", exact: true })).not.toHaveCount(0);
  await page.close();
  await upgrading.reload();
  await expect(upgrading.getByRole("alert")).toHaveCount(0);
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
  await page.addInitScript(() => {
    const open = indexedDB.open.bind(indexedDB);
    const remove = indexedDB.deleteDatabase.bind(indexedDB);
    const operations: string[] = [];
    (window as any).storageOperations = operations;
    indexedDB.open = (name, version) => {
      operations.push(`open ${name}`);
      return open(name, version);
    };
    indexedDB.deleteDatabase = (name) => {
      operations.push(`delete ${name}`);
      return remove(name);
    };
  });
  await page.goto("/new/meaning");
  await expect(page.getByLabel("Meaning", { exact: true })).toHaveValue("");
  expect(await page.evaluate(() => (window as any).storageOperations)).toEqual([
    "open jbovlacku",
  ]);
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

  const refused = await page.evaluate(async () => {
    const { semanticSearch } = await import(
      String("/src/data/semantic-search.ts")
    );
    return semanticSearch("book", "en", {}, "profile").catch(
      (error: Error) => error.message,
    );
  });
  expect(refused).toContain("A newer version of this app opened");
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
  await newer.route("**/database-upgrade-fixture", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Database upgrade</title>" }),
  );
  await newer.goto("/database-upgrade-fixture");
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
    return [1, 2, "2"].map((version) => {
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
