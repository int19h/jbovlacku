import { test, expect } from "@playwright/test";
import { fixture } from "./helpers.ts";

const V6_STORES = [
  "keys",
  "drafts",
  "outbox",
  "heads",
  "packages",
  "packageRevisions",
  "prefs",
  "ownhistory",
  "inventory",
  "records",
  "projections",
  "meta",
  "selections",
] as const;

const V7_STORES = [
  "drafts",
  "heads",
  "keys",
  "meta",
  "outbox",
  "ownhistory",
  "packageRevisions",
  "packages",
  "prefs",
] as const;

test("upgrading a version 6 database to version 7 removes record and projection stores and projection meta keys while preserving every remaining store and meta entry", async ({
  page,
}) => {
  const fx = fixture();
  await page.goto("/about");

  const outcome = await page.evaluate(
    async ({ v6Stores, curator }) => {
      const dbName = `v6-upgrade-${crypto.randomUUID()}`;
      const idA = "ed25519:" + "1".repeat(64);
      const idB = "ed25519:" + "2".repeat(64);
      const idC = "ed25519:" + "3".repeat(64);
      const subjectId = "ed25519:" + "4".repeat(64);
      const actorId = "ed25519:" + "5".repeat(64);
      const eventA = "jve1:" + "a".repeat(64);
      const eventB = "jve1:" + "b".repeat(64);
      const transferId = "jve1:" + "c".repeat(64);
      const compromiseId = "jve1:" + "d".repeat(64);
      const snap1 = "sha256:" + "e".repeat(64);
      const snap2 = "sha256:" + "f".repeat(64);
      const selHash = "sha256:" + "9".repeat(64);

      const retainedSeed: Record<string, [string, unknown][]> = {
        keys: [
          [`compromise-known:${idC}`, compromiseId],
          [`discarded:${eventA}`, true],
          [`handover-of:${idB}`, { old: idA, successor: idB }],
          [
            "selected",
            {
              format: "jbovlacku-key-backup",
              version: 1,
              identity: idA,
              jwe: "eyJhbGciOiJQQkVTMi1IUzI1NitBMTI4S1cifQ.synthetic.jwe",
            },
          ],
          [`tested:${idA}`, true],
          [`transfer-known:${idA}`, transferId],
        ],
        drafts: [
          [
            "current",
            {
              version: 2,
              revision: "rev-current-001",
              spelling: "cukta",
              meaning: "x1 is a book about x2 by author x3",
              language: "en",
              kind: "gismu",
              step: 4,
              updatedAt: 1735000000000,
              savedDrafts: [
                {
                  key: "saved:11111111-2222-4333-8444-555555555555",
                  label: "banli",
                },
              ],
            },
          ],
          [
            "published:last",
            {
              revision: "rev-pub-001",
              draftKey: "current",
              group: "grp-001",
              ids: [eventA],
              identity: idA,
              signedAt: 1734999900000,
            },
          ],
          [
            "published:rev-pub-001",
            {
              revision: "rev-pub-001",
              draftKey: "current",
              group: "grp-001",
              ids: [eventA],
              identity: idA,
              signedAt: 1734999900000,
            },
          ],
          [
            "saved-index",
            {
              kind: "saved-drafts",
              version: 1,
              entries: [
                {
                  key: "saved:11111111-2222-4333-8444-555555555555",
                  label: "banli",
                },
              ],
            },
          ],
          [
            "saved:11111111-2222-4333-8444-555555555555",
            {
              version: 2,
              revision: "rev-saved-002",
              spelling: "banli",
              meaning: "x1 is great in property x2",
              language: "en",
              kind: "gismu",
              step: 2,
              updatedAt: 1734999800000,
            },
          ],
        ],
        outbox: [
          [
            eventA,
            {
              id: eventA,
              identity: idA,
              transport: '{"envelope":{},"body":null}',
              recipients: {
                self: {
                  origin: location.origin,
                  base: "/api/v1",
                  label: "this server",
                },
              },
              group: "grp-001",
              order: 0,
              label: {
                action: "Endorse definition",
                subject: "cukta",
                href: "/word/cukta",
              },
              peers: {
                self: {
                  state: "accepted",
                  attempts: 1,
                  lastAttempt: 1734999901000,
                  nextAttempt: null,
                  error: null,
                  failure: null,
                  receipt: { id: eventA, status: "accepted" },
                },
              },
              stopped: false,
              signedAt: 1734999900000,
            },
          ],
          [
            eventB,
            {
              id: eventB,
              identity: idA,
              transport: '{"envelope":{"pending":true},"body":{"text":[]}}',
              recipients: {
                self: {
                  origin: location.origin,
                  base: "/api/v1",
                  label: "this server",
                },
              },
              group: "grp-002",
              order: 0,
              label: {
                action: "Publish definition",
                subject: "banli",
                href: "/word/banli",
              },
              peers: {
                self: {
                  state: "queued",
                  attempts: 2,
                  lastAttempt: 1735000001000,
                  nextAttempt: 1735000031000,
                  error: "No connection to the server.",
                  failure: "offline",
                  receipt: null,
                  sendAttempt: "attempt-xyz",
                  sendStarted: 1735000001000,
                },
              },
              stopped: false,
              signedAt: 1735000000000,
            },
          ],
        ],
        heads: [[idA, [eventA, eventB]]],
        packages: [
          [
            "en",
            {
              language: "en",
              snapshot: snap1,
              entries: [
                {
                  id: eventA,
                  word: "cukta",
                  glosses: ["book"],
                  text: "x1 is a book about x2",
                },
              ],
            },
          ],
        ],
        packageRevisions: [["en", "0123456789abcdef0123456789abcdef"]],
        prefs: [
          [
            "overlay",
            {
              version: 1,
              base_view: "jve1:" + "7".repeat(64),
              root_changes: [
                { identity: idA, q: { numerator: 3, denominator: 2 } },
              ],
              trust: [
                {
                  issuer: idA,
                  subject: subjectId,
                  scope: { kind: "*", word: "*", language: "*" },
                  value: "heed",
                  weight: { numerator: 1, denominator: 2 },
                  saved_name: {
                    name: "Saved Scholar",
                    at: "2026-12-23T18:04:05.000Z",
                  },
                },
              ],
              blocked: [
                {
                  identity: curator,
                  scope: { kind: "*", word: "*", language: "*" },
                  saved_name: {
                    name: "Saved Curator",
                    at: "2026-12-23T19:00:00.000Z",
                  },
                },
              ],
              work: 4000,
            },
          ],
          [
            "preferences",
            {
              useAiAssistance: false,
              useMeaningSearch: false,
              aiConsents: [
                {
                  provider: "local-mock",
                  scope: "draft",
                  tasks: ["gloss"],
                  dataScope: ["draft"],
                },
              ],
              definitionLanguage: "en",
              searchMode: "remote",
              remoteSearchDisclosed: true,
              theme: "dark",
              firstSignatureAcknowledged: true,
              myJudgmentsFirst: true,
              viewMode: "personal",
              view: null,
              orthography: "latin",
              peers: [{ id: "self", base: "/api/v1", label: "this server" }],
            },
          ],
          [`rediscovered:${idA}`, true],
        ],
        ownhistory: [
          [
            eventA,
            {
              id: eventA,
              header: {
                version: 1,
                issuer: idA,
                previous: [],
                nonce: "1".repeat(32),
                action: { kind: "judgment.set", target: eventB, value: "bless" },
                content: null,
              },
              signature: "sigA",
            },
          ],
          [
            eventB,
            {
              id: eventB,
              header: {
                version: 1,
                issuer: idA,
                previous: [eventA],
                nonce: "2".repeat(32),
                action: { kind: "identity.profile" },
                content: { hash: snap1, bytes: 18 },
              },
              signature: "sigB",
            },
          ],
        ],
        meta: [
          [`own-continuity:${idA}`, [[transferId, idB]]],
          [`own-continuity:${idB}`, []],
          [`own-trust-actors:${idA}`, [[subjectId, actorId]]],
        ],
      };

      const removedSeed: Record<string, [string, unknown][]> = {
        inventory: [
          [
            "latest",
            {
              snapshot: snap1,
              logical_inventory: snap2,
              events_digest: snap1,
              view: "jve1:" + "7".repeat(64),
              events: [eventA, eventB],
              bodies: [snap1],
              selections: [selHash],
            },
          ],
          [
            snap1,
            {
              snapshot: snap1,
              logical_inventory: snap2,
              events_digest: snap1,
              view: "jve1:" + "7".repeat(64),
              events: [eventA],
              bodies: [],
              selections: [],
            },
          ],
        ],
        records: [
          [
            eventA,
            {
              id: eventA,
              envelope: '{"id":"' + eventA + '"}',
              body: null,
              bodyHash: null,
              bodyStatus: "none",
            },
          ],
          [
            eventB,
            {
              id: eventB,
              envelope: '{"id":"' + eventB + '"}',
              body: '{"name":"Alice"}',
              bodyHash: snap1,
              bodyStatus: "present",
            },
          ],
        ],
        projections: [
          [eventA, new Uint8Array([1, 2, 3, 4])],
          [eventB, new Uint8Array([5, 6, 7, 8])],
        ],
        selections: [[selHash, JSON.stringify([eventA])]],
        meta: [
          ["projection:latest", snap1],
          ["projection:producer", "sha256:" + "8".repeat(64)],
          [
            `projection:${snap1}`,
            {
              version: 1,
              build: "sha256:" + "8".repeat(64),
              events_digest: snap1,
              rows_hash: snap2,
              count: 2,
            },
          ],
          [
            `projection:${snap2}`,
            {
              version: 1,
              build: "sha256:" + "8".repeat(64),
              events_digest: snap2,
              rows_hash: snap1,
              count: 1,
            },
          ],
        ],
      };

      const v6Db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(dbName, 6);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const storeName of v6Stores)
            if (!db.objectStoreNames.contains(storeName))
              db.createObjectStore(storeName);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });

      await new Promise<void>((resolve, reject) => {
        const tx = v6Db.transaction([...v6Stores], "readwrite");
        for (const [storeName, entries] of Object.entries(retainedSeed)) {
          const store = tx.objectStore(storeName);
          for (const [key, value] of entries) store.put(value, key);
        }
        for (const [storeName, entries] of Object.entries(removedSeed)) {
          const store = tx.objectStore(storeName);
          for (const [key, value] of entries) store.put(value, key);
        }
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
      const v6StoreNames = [...v6Db.objectStoreNames].sort();
      v6Db.close();

      const { LocalStore } = await import(String("/src/data/store.ts"));
      const upgraded = new LocalStore(dbName);
      const v7Db = await upgraded.database;
      const v7Version = v7Db.version;
      const v7StoreNames = [...v7Db.objectStoreNames].sort();

      const actualRetained: Record<string, [string, unknown][]> = {};
      await new Promise<void>((resolve, reject) => {
        const tx = v7Db.transaction(v7StoreNames, "readonly");
        for (const storeName of v7StoreNames) {
          const store = tx.objectStore(storeName);
          const keysReq = store.getAllKeys();
          const valsReq = store.getAll();
          let ready = 0;
          const finish = () => {
            if (++ready < 2) return;
            actualRetained[storeName] = (keysReq.result as unknown[]).map(
              (k: unknown, idx: number) => [String(k), valsReq.result[idx]],
            );
          };
          keysReq.onsuccess = finish;
          valsReq.onsuccess = finish;
        }
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });

      const sessionState = await upgraded.loadSessionState();
      const loadedOverlay = await upgraded.overlay();
      const loadedPackage = await upgraded.get("packages", "en");

      v7Db.close();
      await new Promise<void>((resolve) => {
        const del = indexedDB.deleteDatabase(dbName);
        del.onsuccess = () => resolve();
        del.onerror = () => resolve();
        del.onblocked = () => resolve();
      });

      return {
        v6StoreNames,
        v7Version,
        v7StoreNames,
        expectedRetained: retainedSeed,
        actualRetained,
        viewModeAfterUpgrade: sessionState.preferences.viewMode,
        selectedIdentityAfterUpgrade: sessionState.backup?.identity ?? null,
        blockedCountAfterUpgrade: loadedOverlay.blocked.length,
        packageSnapshotAfterUpgrade:
          (loadedPackage as { snapshot?: string } | undefined)?.snapshot ??
          null,
      };
    },
    { v6Stores: [...V6_STORES], curator: fx.identities.curator },
  );

  expect(outcome.v6StoreNames).toEqual([...V6_STORES].sort());
  expect(outcome.v7Version).toBe(7);
  expect(outcome.v7StoreNames).toEqual([...V7_STORES]);
  for (const deletedStore of [
    "inventory",
    "records",
    "projections",
    "selections",
  ]) {
    expect(outcome.v7StoreNames).not.toContain(deletedStore);
  }
  expect(outcome.actualRetained).toEqual(outcome.expectedRetained);
  expect(outcome.viewModeAfterUpgrade).toBe("personal");
  expect(outcome.selectedIdentityAfterUpgrade).toBe(
    "ed25519:" + "1".repeat(64),
  );
  expect(outcome.blockedCountAfterUpgrade).toBe(1);
  expect(outcome.packageSnapshotAfterUpgrade).toBe("sha256:" + "e".repeat(64));

  // Verify the default browser database upgrades cleanly on navigation and keeps personal mode active.
  await page.evaluate(
    async ({ v6Stores, curator }) => {
      await new Promise<void>((resolve, reject) => {
        const del = indexedDB.deleteDatabase("jbovlacku-browser-v1");
        del.onsuccess = () => resolve();
        del.onerror = () => reject(del.error);
        del.onblocked = () => resolve();
      });
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("jbovlacku-browser-v1", 6);
        req.onupgradeneeded = () => {
          const res = req.result;
          for (const s of v6Stores)
            if (!res.objectStoreNames.contains(s)) res.createObjectStore(s);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(
          [
            "prefs",
            "inventory",
            "records",
            "projections",
            "selections",
            "meta",
          ],
          "readwrite",
        );
        tx.objectStore("prefs").put({ viewMode: "personal" }, "preferences");
        tx.objectStore("prefs").put(
          {
            version: 1,
            base_view: null,
            root_changes: [],
            trust: [],
            blocked: [
              {
                identity: curator,
                scope: { kind: "*", word: "*", language: "*" },
                saved_name: {
                  name: "Curator",
                  at: "2026-12-24T00:00:00.000Z",
                },
              },
            ],
            work: null,
          },
          "overlay",
        );
        tx.objectStore("inventory").put({ snapshot: "old" }, "latest");
        tx.objectStore("records").put({ id: "old" }, "jve1:" + "0".repeat(64));
        tx.objectStore("projections").put(
          new Uint8Array([9, 9]),
          "jve1:" + "0".repeat(64),
        );
        tx.objectStore("selections").put("[]", "sha256:" + "0".repeat(64));
        tx.objectStore("meta").put("old", "projection:latest");
        tx.objectStore("meta").put([], "own-continuity:ed25519:" + "1".repeat(64));
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    },
    { v6Stores: [...V6_STORES], curator: fx.identities.curator },
  );

  await page.goto("/word/cukta");
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  const curated = page.locator("article.definition").filter({
    has: page.locator(
      `a[href="/definition/${encodeURIComponent(fx.definitions.cukta1)}"]`,
    ),
  });
  await expect(curated.locator(".score")).toHaveAttribute(
    "aria-label",
    /^Score 0: 0 for, 0 against, \d+ reviewers?, in your personal view$/,
  );
});

test("a second version 6 connection receives versionchange when version 7 opens", async ({
  page,
}) => {
  await page.goto("/about");

  const outcome = await page.evaluate(async (v6Stores) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));

    // Case 1: An open v6 connection handles versionchange by closing (like an older tab), allowing v7 to finish.
    const cooperatingName = `v6-versionchange-${crypto.randomUUID()}`;
    const v6Cooperating = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(cooperatingName, 6);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of v6Stores)
          if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = v6Cooperating.transaction(
        ["prefs", "records", "meta"],
        "readwrite",
      );
      tx.objectStore("prefs").put({ viewMode: "personal" }, "preferences");
      tx.objectStore("records").put({ id: "r1" }, "r1");
      tx.objectStore("meta").put("snap", "projection:latest");
      tx.objectStore("meta").put([], "own-continuity:ed25519:" + "a".repeat(64));
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });

    const cooperatingEvents: {
      oldVersion: number;
      newVersion: number | null;
    }[] = [];
    v6Cooperating.onversionchange = (event) => {
      cooperatingEvents.push({
        oldVersion: event.oldVersion,
        newVersion: event.newVersion,
      });
      v6Cooperating.close();
    };

    const upgradedStore = new LocalStore(cooperatingName);
    const v7Db = await upgradedStore.database;
    let oldConnectionClosed = false;
    try {
      v6Cooperating.transaction("prefs", "readonly");
    } catch (error) {
      oldConnectionClosed = (error as DOMException).name === "InvalidStateError";
    }
    const prefsAfter = await upgradedStore.preferences();
    const metaKeysAfter = await upgradedStore.keys("meta");
    const storeNamesAfter = [...v7Db.objectStoreNames].sort();
    v7Db.close();
    indexedDB.deleteDatabase(cooperatingName);

    // Case 2: An open v6 connection receives versionchange and does not close; v7 reports blocked until closed.
    const blockingName = `v6-blocked-${crypto.randomUUID()}`;
    const v6Blocking = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(blockingName, 6);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const s of v6Stores)
          if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const blockingEvents: {
      oldVersion: number;
      newVersion: number | null;
    }[] = [];
    v6Blocking.onversionchange = (event) => {
      blockingEvents.push({
        oldVersion: event.oldVersion,
        newVersion: event.newVersion,
      });
    };

    let blockedError = "";
    try {
      await new LocalStore(blockingName).database;
    } catch (error) {
      blockedError = (error as Error).message;
    }
    v6Blocking.close();

    const unblockedStore = new LocalStore(blockingName);
    const unblockedDb = await unblockedStore.database;
    const unblockedVersion = unblockedDb.version;
    unblockedDb.close();
    indexedDB.deleteDatabase(blockingName);

    return {
      cooperatingEvents,
      oldConnectionClosed,
      v7Version: v7Db.version,
      viewModeAfter: prefsAfter.viewMode,
      metaKeysAfter,
      storeNamesAfter,
      blockingEvents,
      blockedError,
      unblockedVersion,
    };
  }, [...V6_STORES]);

  expect(outcome.cooperatingEvents).toEqual([
    { oldVersion: 6, newVersion: 7 },
  ]);
  expect(outcome.oldConnectionClosed).toBe(true);
  expect(outcome.v7Version).toBe(7);
  expect(outcome.viewModeAfter).toBe("personal");
  expect(outcome.metaKeysAfter).toEqual([
    "own-continuity:ed25519:" + "a".repeat(64),
  ]);
  expect(outcome.storeNamesAfter).toEqual([...V7_STORES]);
  expect(outcome.blockingEvents).toEqual([{ oldVersion: 6, newVersion: 7 }]);
  expect(outcome.blockedError).toBe(
    "Local storage is blocked by another open tab.",
  );
  expect(outcome.unblockedVersion).toBe(7);
});
