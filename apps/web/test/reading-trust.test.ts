import { test, expect, type Page } from "@playwright/test";
import { acceptedHistoryFixture } from "./accepted-history-fixture.ts";
import {
  corePath,
  createIdentity,
  fixture,
  PASSPHRASE,
  openWord,
  acceptFirstSignature,
  transferFixture,
  failLifecycleListener,
} from "./helpers.ts";

test("private trust needs a key while private Ignore stays available", async ({
  page,
}) => {
  await page.goto(
    `/identity/${encodeURIComponent(fixture().identities.curator)}`,
  );
  await page.getByRole("button", { name: "Trust their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Trust / });
  await expect(
    panel.getByRole("link", { name: "Create or restore your key" }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Trust", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toContainText(
    "Create or restore a key",
  );
  expect(
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return (await new LocalStore().overlay()).trust;
    }),
  ).toEqual([]);
});

test("private scopes convert spellings and reject bad language tags before storage", async ({
  page,
}) => {
  await page.goto(
    `/identity/${encodeURIComponent(fixture().identities.curator)}`,
  );
  await page.getByRole("button", { name: "Ignore their judgments" }).click();
  const panel = page.getByRole("region", { name: /^Ignore / });
  await panel
    .getByRole("button", { name: "limit by language, word, or rafsi" })
    .click();
  await panel.getByLabel("Word ID").fill("klama");
  await panel.getByLabel("Definition language").fill("a-en");
  await panel.getByRole("button", { name: "Ignore", exact: true }).click();
  await expect(page.locator("#app > [role=status]")).toContainText("BCP 47");
  await panel.getByLabel("Definition language").fill("en");
  await panel.getByRole("button", { name: "Ignore", exact: true }).click();
  const result = await page.evaluate(async (corePath) => {
    const core = await import(corePath);
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const overlay = await new LocalStore().overlay();
    return {
      blocked: overlay.blocked,
      word: core.wordId({ language: "jbo", spelling: "klama" }),
    };
  }, corePath);
  expect(result.blocked).toHaveLength(1);
  expect(result.blocked[0].scope).toEqual({
    kind: "*",
    word: result.word,
    language: "en",
  });
});

for (const mode of ["create", "restore"] as const) {
  test(`legacy private trust migrates in one overlay write on key ${mode}`, async ({
    page,
  }) => {
    await page.goto("/identity");
    await page.evaluate(async (subject) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      const overlay = await store.overlay();
      overlay.trust.push({
        issuer: "local",
        subject,
        scope: { kind: "*", word: "*", language: "*" },
        value: "heed",
        weight: null,
      });
      await store.setOverlay(overlay);
    }, fixture().identities.curator);
    if (mode === "create") await createIdentity(page);
    else {
      const backup = await page.evaluate(async (corePath) => {
        const core = await import(corePath);
        await core.initializeCore();
        const { createKey } = await import(String("/src/data/keys.ts"));
        return (await createKey("test passphrase with spaces")).backup;
      }, corePath);
      await page.getByLabel("Backup file").setInputFiles({
        name: "key.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(backup)),
      });
      await page.getByLabel("Backup passphrase").fill(PASSPHRASE);
      await page.getByRole("button", { name: "Open backup locally" }).click();
      await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
    }
    const result = await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      return {
        overlay: await store.overlay(),
        key: await store.get("keys", "selected"),
      };
    });
    expect(result.overlay.trust[0].issuer).toBe(result.key.identity);
  });
}

test("the Trust page names the publisher and isolates invalid or unrelated private rules", async ({
  page,
}) => {
  await createIdentity(page);
  await page.evaluate(async (f) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const overlay = await store.overlay();
    overlay.trust.push({
      issuer: f.identities.rootA,
      subject: f.identities.curator,
      scope: { kind: "*", word: "bad", language: "*" },
      value: "heed",
      weight: null,
    });
    overlay.trust.push({
      issuer: f.identities.rootB,
      subject: f.identities.delegate,
      scope: { kind: "*", word: "*", language: "*" },
      value: "heed",
      weight: null,
    });
    await store.setOverlay(overlay);
  }, fixture());
  await page.goto("/trust");
  await expect(page.getByText("Published by", { exact: false })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Private rules that need attention" }),
  ).toBeVisible();
  const rows = page
    .locator("main .row")
    .filter({ hasText: "Invalid saved scope" });
  await expect(rows).toHaveCount(1);
  await rows.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(
    page.getByText("Invalid saved scope", { exact: false }),
  ).toHaveCount(0);
  await expect(
    page.getByText(
      "Nobody yet. Open an identity page and choose Trust their judgments.",
    ),
  ).toBeVisible();
  await expect(page.locator("main .row")).toHaveCount(1);
  await expect(page.locator("main .row")).toContainText(
    "This browser holds no ranking inputs now. This rule applies only when the inputs connect its issuer to your key. Open a word in the personal view to see it.",
  );
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await page.evaluate(async () =>
    (await import(String("/src/app/router.ts"))).navigate("/word/cukta"),
  );
  await expect(
    page.locator("article.definition .judgment .score").first(),
  ).toHaveAttribute("aria-label", /in your personal view$/, { timeout: 15000 });
  await page.evaluate(async () =>
    (await import(String("/src/app/router.ts"))).navigate("/trust"),
  );
  await expect(
    page.getByText(
      "Nobody yet. Open an identity page and choose Trust their judgments.",
    ),
  ).toBeVisible();
  await expect(page.locator("main .row")).toHaveCount(1);
  await expect(page.locator("main .row")).toContainText(
    "This rule does not apply. The ranking inputs of that snapshot do not connect its issuer to your key.",
  );
});

test("conflicting public trust has its own section and names the shun effect", async ({
  page,
}) => {
  const backup = await createIdentity(page);
  await page.evaluate(
    async ({ backup, subject, passphrase, corePath }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const key = await unlockKey(backup, passphrase);
      const events = [];
      for (const value of ["heed", "shun"])
        events.push(
          (
            await signWith(key, backup.identity, [], {
              kind: "trust.set",
              subject,
              scope: { kind: "*", word: "*", language: "*" },
              value,
            })
          ).envelope,
        );
      await new LocalStore().recordBranch(backup.identity, events);
    },
    {
      backup,
      subject: fixture().identities.curator,
      passphrase: PASSPHRASE,
      corePath,
    },
  );
  await page.goto("/trust");
  await expect(
    page.getByRole("heading", { name: "Conflicting public choices" }),
  ).toBeVisible();
  await expect(
    page.locator("main .row").filter({ hasText: "your devices disagree" }),
  ).toContainText("conflict that contains shun refuses this issuer route");
  await expect(
    page.locator("main .row").filter({ hasText: "your devices disagree" }),
  ).toContainText(/Values: (heed, shun|shun, heed)\./);
});

test("an ordinary signature keeps the personal scores on the open word page", async ({
  page,
}) => {
  await createIdentity(page);
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await openWord(page, "cukta");
  await expect(
    page
      .locator("article.definition")
      .first()
      .getByRole("img", { name: /in your personal view$/ }),
  ).toBeVisible();
  const readScores = () =>
    page
      .locator("article.definition .judgment .score")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("aria-label")),
      );
  const before = await readScores();
  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/"))
      requests.push(decodeURIComponent(url.pathname + url.search));
  });
  const firstEndorse = page
    .locator("article.definition")
    .first()
    .getByRole("button", { name: "Endorse" });
  await firstEndorse.click();
  await acceptFirstSignature(page, "Sign endorsement");
  await expect(page.locator("#app > [role=status]")).toContainText("published");
  await expect(firstEndorse).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(
      () => requests.filter((path) => path.startsWith("/api/v1/words/")).length,
    )
    .toBe(1);
  await page.waitForTimeout(300);
  expect(await readScores()).toEqual(before);
  const wordReads = requests.filter((path) =>
    path.startsWith("/api/v1/words/"),
  );
  expect(wordReads).toHaveLength(1);
  expect(wordReads[0]).toContain("inputs=1");
  expect(
    requests.filter((path) =>
      /^\/api\/v1\/(ranking-base|records|inventory)\b/.test(path),
    ),
  ).toEqual([]);
});

test("a lost acceptance search shows authenticated peer evidence and blocks another signature", async ({
  page,
}) => {
  const data = await transferFixture(page, true);
  await page.goto("/identity/transfer");
  const recovery = page.getByRole("region", { name: "Acceptance recovery" });
  await expect(recovery).toContainText(data.accept!.id);
  await expect(recovery).toContainText("authenticated acceptance");
  await expect(recovery).toContainText(
    "An acceptance already exists. Use the new key's backup.",
  );
  await expect(recovery).toContainText(
    "If you changed keys on another device, open the new backup in a fresh browser profile.",
  );
  await expect(
    recovery.getByRole("button", { name: "Sign one recovery acceptance" }),
  ).toHaveCount(0);
});

test("a complete negative acceptance scan allows one warned recovery and retires the old key", async ({
  page,
}) => {
  const data = await transferFixture(page);
  const sends: string[] = [];
  await page.route("**/api/v1/events", (route) => {
    sends.push(route.request().postDataJSON().envelope.header.action.kind);
    return route.fulfill({
      status: 503,
      headers: { "Retry-After": "600" },
      json: { code: "busy", message: "Later." },
    });
  });
  await page.route("**/api/v1/receipts/**", (route) =>
    route.fulfill({
      status: 404,
      json: { message: "Missing." },
    }),
  );
  await page.goto("/identity/transfer");
  const form = page.getByRole("form", { name: "Recover a lost acceptance" });
  await expect(form).toBeVisible();
  await form.getByLabel("Successor backup file").setInputFiles({
    name: "successor.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(data.successor)),
  });
  await form.getByLabel("Successor backup passphrase").fill(PASSPHRASE);
  const sign = form.getByRole("button", {
    name: "Sign one recovery acceptance",
  });
  await expect(sign).toBeDisabled();
  for (const checkbox of await form.getByRole("checkbox").all())
    await checkbox.check();
  await failLifecycleListener(page, "delivery");
  await sign.dblclick();
  await expect(page.locator("html")).toHaveAttribute(
    "data-failed-subscriber",
    "delivery",
  );
  await expect(page.locator("#app > [role=status]")).toContainText(
    "This browser switched from",
  );
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const rows = await new LocalStore().list("outbox");
        return rows.filter(
          (row: any) =>
            row.peers.self.state === "unknown" &&
            row.peers.self.sendStarted === undefined,
        ).length;
      }),
    )
    .toBe(2);
  expect(sends).toEqual(["identity.transfer", "identity.accept"]);
  const result = await page.evaluate(
    async ({ old, transfer }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      return {
        selected: await store.get("keys", "selected"),
        retired: await store.get("keys", `retired:${old}`),
        handover: await store.get("keys", `handover:${old}`),
        recovery: await store.get("keys", `recovery:${transfer}`),
        items: await store.list("outbox"),
      };
    },
    { old: data.old.identity, transfer: data.transfer.id },
  );
  expect(result.selected).toEqual(data.successor);
  expect(result.retired).toEqual(data.old);
  expect(result.items).toHaveLength(2);
  expect(result.handover.accept).toBe(result.recovery);
  const envelope = JSON.parse(
    result.items.find((item: any) => item.id === result.recovery).transport,
  ).envelope;
  expect(envelope.header.previous).toEqual([]);
  expect(envelope.header.action).toEqual({
    kind: "identity.accept",
    transfer: data.transfer.id,
  });
  await page.goto("/identity/transfer");
  await expect(
    page.getByRole("button", { name: "Sign one recovery acceptance" }),
  ).toHaveCount(0);
});

for (const outcome of ["unreachable", "malformed"] as const) {
  test(`lost acceptance recovery blocks a peer whose scan is ${outcome}`, async ({
    page,
  }) => {
    await transferFixture(page);
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      const prefs = await store.preferences();
      await store.setPreferences({
        peers: [
          ...prefs.peers,
          { id: "other", base: "/other-api", label: "other peer" },
        ],
      });
    });
    await page.route("**/other-api/**", async (route) => {
      if (outcome === "unreachable") return route.abort();
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/manifest")) {
        const response = await page.request.get("/api/v1/manifest");
        return route.fulfill({ json: await response.json() });
      }
      return route.fulfill({ json: { malformed: true } });
    });
    await page.goto("/identity/transfer");
    const recovery = page.getByRole("region", { name: "Acceptance recovery" });
    await expect(recovery).toContainText(
      "An unanswered or incomplete peer blocks it",
    );
    await expect(
      recovery.getByRole("button", { name: "Sign one recovery acceptance" }),
    ).toHaveCount(0);
  });
}

test("personal roots use accepted continuity from the ranking base, including zero and removal", async ({
  page,
}) => {
  const f = fixture();
  await page.goto("/");
  const { source, sourceView } = await page.evaluate(async (fx) => {
    const { loadRecord } = await import(String("/src/data/api.ts"));
    return {
      source: await loadRecord(fx.definitions.cukta1),
      sourceView: await loadRecord(fx.view),
    };
  }, f);
  const { readFile } = await import("node:fs/promises");
  const nodeCore = await import("../../../packages/core/src/index.ts");
  await nodeCore.initializeCore(
    await readFile(
      new URL(
        "../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
  const oldSeed = crypto.getRandomValues(new Uint8Array(32));
  const nextSeed = crypto.getRandomValues(new Uint8Array(32));
  const old = nodeCore.identityFromSeed(oldSeed);
  const successor = nodeCore.identityFromSeed(nextSeed);
  const create = (
    seed: Uint8Array,
    previous: string[],
    action: Record<string, unknown>,
    body: unknown = null,
  ) =>
    nodeCore.createEvent(
      seed,
      previous,
      crypto.randomUUID().replaceAll("-", ""),
      action,
      body,
    );
  const definition = create(
    oldSeed,
    [],
    { ...(source.envelope.header.action as Record<string, unknown>), parents: [] },
    source.body,
  );
  const judgment = create(oldSeed, [definition.envelope.id], {
    kind: "judgment.set",
    target: definition.envelope.id,
    value: "bless",
  });
  const transfer = create(oldSeed, [judgment.envelope.id], {
    kind: "identity.transfer",
    successor,
  });
  const accept = create(nextSeed, [], {
    kind: "identity.accept",
    transfer: transfer.envelope.id,
  });
  const view = create(
    crypto.getRandomValues(new Uint8Array(32)),
    [],
    { kind: "view.publish", parents: [] },
    {
      ...(sourceView.body as Record<string, unknown>),
      roots: [{ identity: old, q: { numerator: 1, denominator: 2 } }],
      import_sets: [],
    },
  );
  const records = [definition, judgment, transfer, accept, view];
  let revision = 1;
  const buildInputs = (items: typeof records) => {
    const snapshot = "sha256:" + String(revision++).padStart(64, "0");
    const baseId = "sha256:" + String(revision++).padStart(64, "0");
    const session = nodeCore.evaluateSession({
      events: items.map((i) =>
        nodeCore.canonicalize(nodeCore.utf8(JSON.stringify(i.envelope))),
      ),
      bodies: Object.fromEntries(
        items
          .filter((i) => i.body !== null)
          .map((i) => [
            i.envelope.id,
            nodeCore.canonicalize(nodeCore.utf8(JSON.stringify(i.body))),
          ]),
      ),
      selected_view: view.envelope.id,
      import_selections: {},
    });
    try {
      const base = JSON.parse(session.rankingBase());
      const wordInputs = {
        ...session.rankingInputs(f.words.cukta),
        base: baseId,
        logical_inventory: "sha256:" + "a".repeat(64),
      };
      return {
        baseResponse: {
          snapshot,
          view: view.envelope.id,
          id: baseId,
          base,
        },
        wordResponse: {
          status_version: nodeCore.STATE_EXPORT_VERSION,
          outside_retained_history: { definitions: [], rafsi: [] },
          cutoff_pending: { definitions: [], rafsi: [] },
          snapshot,
          view: view.envelope.id,
          calculation: null,
          word: { language: "jbo", spelling: "cukta" },
          definitions: [definition.envelope.id],
          rafsi: [],
          assignments: [],
          scores: [],
          statuses: [],
          layers: [],
          unavailable_scores: [],
          ranking_inputs: wordInputs,
        },
      };
    } finally {
      session.free();
    }
  };
  const withAccept = buildInputs(records);
  const withoutAccept = buildInputs(records.filter((item) => item !== accept));

  const result = await page.evaluate(
    async ({ f, old, successor, viewId, withAccept, withoutAccept }) => {
      const { LocalStore, emptyOverlay } = await import(
        String("/src/data/store.ts")
      );
      const { Ranker } = await import(String("/src/data/ranker.ts"));
      const { effectiveOverlay, overlayDigest } = await import(
        String("/src/data/overlay.ts")
      );
      const store = new LocalStore(`continuity-${crypto.randomUUID()}`);
      let current = withAccept;
      const ranker = new Ranker(
        store,
        { identity: successor },
        async () => current.baseResponse,
      );
      const supports = [];
      for (const change of [
        undefined,
        { numerator: 0, denominator: 1 },
        null,
      ]) {
        const overlay = emptyOverlay();
        if (change !== undefined)
          overlay.root_changes.push({ identity: old, q: change });
        await store.setOverlay(overlay);
        const ranked = await ranker.rank(f.words.cukta, current.wordResponse);
        if (!ranked.scores.length)
          throw new Error(JSON.stringify({ ranked }));
        supports.push(ranked.scores[0].support);
      }
      await store.setOverlay(emptyOverlay());
      await store.put("keys", `handover-of:${successor}`, { old, successor });
      // The next snapshot omits the acceptance. Local lifecycle metadata cannot supply continuity.
      current = withoutAccept;
      const rankedWithoutAccept = await ranker.rank(
        f.words.cukta,
        current.wordResponse,
      );
      const expected = overlayDigest(
        effectiveOverlay(
          emptyOverlay(),
          viewId,
          { identity: successor, actors: {} },
          [old],
        ),
      );
      const db = await store.database;
      db.close();
      indexedDB.deleteDatabase(db.name);
      return { supports, digest: rankedWithoutAccept.overlay, expected };
    },
    {
      f,
      old,
      successor,
      viewId: view.envelope.id,
      withAccept,
      withoutAccept,
    },
  );
  expect(result.supports).toEqual([
    [
      { numerator: "1", denominator: "2" },
      { numerator: "1", denominator: "2" },
    ],
    [
      { numerator: "0", denominator: "1" },
      { numerator: "0", denominator: "1" },
    ],
    [
      { numerator: "0", denominator: "1" },
      { numerator: "0", denominator: "1" },
    ],
  ]);
  expect(result.digest).toBe(result.expected);
});

test("revision authorship uses actor responses at the displayed snapshot and falls back when unavailable", async ({
  page,
}) => {
  // This page reads no identity, so the counted requests are those of the probe.
  await page.goto("/about");
  await expect(page).toHaveTitle(/About/);
  const ids = fixture().identities;
  const actorRequests: string[] = [];
  await page.route("**/api/v1/identities/*?snapshot=*", async (route) => {
    const url = new URL(route.request().url());
    actorRequests.push(url.searchParams.get("snapshot")!);
    const identity = decodeURIComponent(url.pathname.split("/").at(-1)!);
    await route.fulfill({
      json: {
        snapshot: url.searchParams.get("snapshot"),
        identity,
        actor: ids.author,
        successor: null,
        retired: false,
        compromised: false,
        suspended: false,
        profile: { state: "none", claims: [] },
        counts: {},
      },
    });
  });
  const snapshot = await page.evaluate(
    async ({ f }) => {
      const { definitionBlock } = await import(
        String("/src/components/definition.ts")
      );
      const { getWord, loadRecord } = await import(String("/src/data/api.ts"));
      const word = await getWord(f.words.cukta);
      const original = await loadRecord(f.definitions.cukta1, word.snapshot);
      const revision = {
        ...original,
        envelope: {
          ...original.envelope,
          id: "jve1:" + "d".repeat(64),
          header: {
            ...original.envelope.header,
            issuer: f.identities.rootB,
            action: {
              ...original.envelope.header.action,
              parents: [original.envelope.id],
            },
          },
        },
      };
      const app = {
        session: {
          subscribe: () => () => {},
          preferences: {},
          storageAvailable: true,
        },
        own: { registers: async () => null, subscribe: () => () => {} },
        delivery: { unfinished: () => [], follow: () => () => {} },
        offlineSigning: { value: false },
      };
      const host = document.createElement("div");
      host.id = "revision-probe";
      host.append(
        definitionBlock(app, original, {
          score: null,
          unavailable: true,
          revisions: [revision],
          word,
        }),
      );
      document.body.append(host);
      (window as any).__revisionProbe = { app, original, revision, word };
      return word.snapshot;
    },
    { f: fixture() },
  );
  await expect(page.locator("#revision-probe .revision-notice")).toContainText(
    "the author through accepted key continuity",
  );
  expect(actorRequests).toEqual([snapshot, snapshot]);
  await page.unroute("**/api/v1/identities/*?snapshot=*");
  await page.route("**/api/v1/identities/*?snapshot=*", (route) =>
    route.abort(),
  );
  await page.evaluate(async () => {
    const { definitionBlock } = await import(
      String("/src/components/definition.ts")
    );
    const { app, original, revision, word } = (window as any).__revisionProbe;
    document.querySelector("#revision-probe")!.replaceChildren(
      definitionBlock(app, original, {
        score: null,
        unavailable: true,
        revisions: [revision],
        word,
      }),
    );
  });
  await expect(page.locator("#revision-probe .revision-notice")).toContainText(
    "a different key",
  );
});

for (const change of ["judgment", "transfer", "compromise"] as const) {
  test(`a peer ${change} history change during the handover unlock wait needs new approval`, async ({
    page,
  }) => {
    const pendingHistory = await acceptedHistoryFixture(page);
    try {
      const old = await createIdentity(page);
      await page.getByRole("link", { name: "Start", exact: true }).click();
      await page.getByLabel("New passphrase for the new key").fill(PASSPHRASE);
      await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
      await page.getByRole("button", { name: "Create the new key" }).click();
      const downloadPromise = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "Download the new key's backup" })
        .click();
      const backupPath = await (await downloadPromise).path();
      await page.getByLabel("Backup file").setInputFiles(backupPath!);
      await page.getByLabel("Its passphrase").fill(PASSPHRASE);
      await page.getByRole("button", { name: "Test the backup" }).click();
      await expect(
        page.locator("main").getByRole("status").last(),
      ).toContainText("recovers the new key");
      await expect(page.getByRole("checkbox")).toHaveCount(3);
      for (const box of await page.getByRole("checkbox").all())
        await box.check();
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      await page.getByRole("button", { name: "Sign the handover" }).click();
      const dialog = page.getByRole("dialog", { name: "Unlock your key" });
      await expect(dialog).toBeVisible();
      pendingHistory.hold();
      const learned = await page.evaluate(
        async ({ old, passphrase, target, change }) => {
          const { unlockKey } = await import(String("/src/data/keys.ts"));
          const { signWith } = await import(String("/src/data/lifecycle.ts"));
          const { createKey } = await import(String("/src/data/keys.ts"));
          const successor =
            change === "transfer" ? await createKey(passphrase) : null;
          const transport = await signWith(
            await unlockKey(old, passphrase),
            old.identity,
            [],
            successor
              ? {
                  kind: "identity.transfer",
                  successor: successor.backup.identity,
                }
              : change === "compromise"
                ? { kind: "identity.compromise", safe: [] }
                : { kind: "judgment.set", target, value: "bless" },
          );
          const response = await fetch("/api/v1/events", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(transport),
          });
          if (!response.ok) throw new Error(await response.text());
          return transport.envelope.id;
        },
        {
          old,
          passphrase: PASSPHRASE,
          target: fixture().definitions.cukta1,
          change,
        },
      );
      const captured = await pendingHistory.pending();
      expect(captured.accepted).not.toBe(captured.completed);
      expect(await pendingHistory.ordinary()).toEqual([
        captured.completed,
        captured.completed,
        captured.completed,
      ]);
      await pendingHistory.watchSignatures();
      await dialog.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
      await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
      await expect(page.locator(".status")).toContainText(
        "The history changed",
      );
      if (change === "transfer") {
        const recovery = page.getByRole("region", {
          name: "Acceptance recovery",
        });
        await expect(recovery).toContainText(learned);
        await expect(recovery).toContainText(
          "No acceptance for this transfer was found",
        );
        await expect(
          page.getByRole("button", { name: "Sign the handover" }),
        ).toHaveCount(0);
      }
      for (const box of await page.getByRole("checkbox").all())
        await expect(box).not.toBeChecked();
      expect(
        await page.evaluate(async () => {
          const { LocalStore } = await import(String("/src/data/store.ts"));
          return (await new LocalStore().list("outbox")).length;
        }),
      ).toBe(0);
      expect(await pendingHistory.signatures()).toBe(0);
      expect((await pendingHistory.pending()).completed).toBe(
        captured.completed,
      );
    } finally {
      await pendingHistory.close();
    }
  });
}

test("a peer compromise during the notice unlock wait resets approval before any signature", async ({
  page,
}) => {
  const self = await acceptedHistoryFixture(page);
  const mirror = await acceptedHistoryFixture(page, "/mirror/api/v1");
  try {
    const old = await createIdentity(page);
    const branch = await page.evaluate(
      async ({ old, passphrase }) => {
        const { unlockKey } = await import(String("/src/data/keys.ts"));
        const { signWith } = await import(String("/src/data/lifecycle.ts"));
        return signWith(await unlockKey(old, passphrase), old.identity, [], {
          kind: "identity.merge",
        });
      },
      { old, passphrase: PASSPHRASE },
    );
    await mirror.admit(branch);
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({
        peers: [
          { id: "self", base: "/api/v1", label: "this server" },
          { id: "mirror", base: "/mirror/api/v1", label: "mirror" },
        ],
      });
    });
    await page.goto(
      `/identity/compromise?key=${encodeURIComponent(old.identity)}`,
    );
    const records = page.getByRole("list", {
      name: "Own records in causal order",
    });
    await expect(records.getByRole("checkbox")).toHaveCount(1);
    await records.getByRole("checkbox").check();
    await page
      .getByRole("checkbox", { name: /I'm reporting .+ as stolen/ })
      .check();
    await page.getByRole("button", { name: "Sign the notice" }).click();
    const dialog = page.getByRole("dialog", {
      name: /^Unlock /,
    });
    await expect(dialog).toBeVisible();
    mirror.hold();
    const notice = await page.evaluate(
      async ({ old, passphrase, branch }) => {
        const { unlockKey } = await import(String("/src/data/keys.ts"));
        const { signWith } = await import(String("/src/data/lifecycle.ts"));
        return signWith(
          await unlockKey(old, passphrase),
          old.identity,
          [branch],
          { kind: "identity.compromise", safe: [branch] },
        );
      },
      { old, passphrase: PASSPHRASE, branch: branch.envelope.id },
    );
    await mirror.admit(notice);
    const captured = await mirror.pending();
    expect(await mirror.ordinary()).toEqual([
      captured.completed,
      captured.completed,
      captured.completed,
    ]);
    await mirror.watchSignatures();
    await dialog.getByLabel(/^Passphrase for /).fill(PASSPHRASE);
    await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(page.locator("#app > [role=status]")).toContainText(
      "The history changed",
    );
    await expect(records.getByRole("checkbox")).toHaveCount(2);
    for (const box of await page.getByRole("checkbox").all())
      await expect(box).not.toBeChecked();
    await expect(
      page.getByRole("button", { name: "Sign the notice" }),
    ).toBeDisabled();
    expect(
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().list("outbox")).length;
      }),
    ).toBe(0);
    expect(await mirror.signatures()).toBe(0);
    expect((await mirror.pending()).completed).toBe(captured.completed);
    await page.route("**/mirror/api/v1/**", (route) =>
      route.abort("connectionreset"),
    );
    await page.reload();
    await expect(page.locator("main")).toContainText(
      "needs a complete scan of every configured peer",
    );
    await expect(
      page.getByRole("button", { name: "Sign the notice" }),
    ).toHaveCount(0);
  } finally {
    await mirror.close();
    await self.close();
  }
});

test("changing the compromise key during unlock cannot replace the approved preview", async ({
  page,
}) => {
  const history = await acceptedHistoryFixture(page);
  try {
    const me = await createIdentity(page);
    const retired = await page.evaluate(async (passphrase) => {
      const { createKey } = await import(String("/src/data/keys.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const created = await createKey(passphrase);
      await new LocalStore().put(
        "keys",
        `retired:${created.backup.identity}`,
        created.backup,
      );
      return created.backup.identity;
    }, PASSPHRASE);
    await page.goto(
      `/identity/compromise?key=${encodeURIComponent(me.identity)}`,
    );
    await expect(page.getByRole("checkbox")).toHaveCount(2);
    for (const box of await page.getByRole("checkbox").all()) await box.check();
    await page.getByRole("button", { name: "Sign the notice" }).click();
    const dialog = page.getByRole("dialog", {
      name: /^Unlock /,
    });
    await expect(dialog).toBeVisible();
    await page
      .getByLabel("Which key")
      .evaluate((node: HTMLSelectElement, identity) => {
        node.value = identity;
        node.dispatchEvent(new Event("change", { bubbles: true }));
      }, retired);
    await history.watchSignatures();
    await dialog.getByLabel(/^Passphrase for /).fill(PASSPHRASE);
    await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
    await expect(page.locator("#app > [role=status]")).toContainText(
      "The history changed",
    );
    for (const box of await page.getByRole("checkbox").all())
      await expect(box).not.toBeChecked();
    expect(await history.signatures()).toBe(0);
    expect(
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().list("outbox")).length;
      }),
    ).toBe(0);
  } finally {
    await history.close();
  }
});

test("a late acceptance found by the final recovery scan prevents a new signature", async ({
  page,
}) => {
  const pendingHistory = await acceptedHistoryFixture(page);
  try {
    const data = await transferFixture(page);
    await page.goto("/identity/transfer");
    const form = page.getByRole("form", { name: "Recover a lost acceptance" });
    await expect(form).toBeVisible();
    await form.getByLabel("Successor backup file").setInputFiles({
      name: "successor.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(data.successor)),
    });
    await form.getByLabel("Successor backup passphrase").fill(PASSPHRASE);
    for (const checkbox of await form.getByRole("checkbox").all())
      await checkbox.check();
    pendingHistory.hold();
    const acceptance = await page.evaluate(
      async ({ data, passphrase }) => {
        const { unlockKey } = await import(String("/src/data/keys.ts"));
        const { signWith } = await import(String("/src/data/lifecycle.ts"));
        const transport = await signWith(
          await unlockKey(data.successor, passphrase),
          data.successor.identity,
          [],
          { kind: "identity.accept", transfer: data.transfer.id },
        );
        await fetch("/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(transport),
        });
        return transport.envelope.id;
      },
      { data, passphrase: PASSPHRASE },
    );
    const captured = await pendingHistory.pending();
    expect(captured.accepted).not.toBe(captured.completed);
    expect(await pendingHistory.ordinary()).toEqual([
      captured.completed,
      captured.completed,
      captured.completed,
    ]);
    await pendingHistory.watchSignatures();
    await form
      .getByRole("button", { name: "Sign one recovery acceptance" })
      .click();
    await expect(
      page.getByRole("region", { name: "Acceptance recovery" }),
    ).toContainText(acceptance);
    await expect(page.locator("#app > [role=status]")).toContainText(
      "acceptance search changed",
    );
    expect(
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().list("outbox")).length;
      }),
    ).toBe(0);
    expect(await pendingHistory.signatures()).toBe(0);
    expect((await pendingHistory.pending()).completed).toBe(captured.completed);
  } finally {
    await pendingHistory.close();
  }
});

test("a late acceptance held only by a mirror blocks recovery before any signature", async ({
  page,
}) => {
  const self = await acceptedHistoryFixture(page);
  const mirror = await acceptedHistoryFixture(page, "/mirror/api/v1");
  try {
    const data = await transferFixture(page);
    await mirror.admit({ envelope: data.transfer, body: null });
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({
        peers: [
          { id: "self", base: "/api/v1", label: "this server" },
          { id: "mirror", base: "/mirror/api/v1", label: "mirror" },
        ],
      });
    });
    await page.goto("/identity/transfer");
    const form = page.getByRole("form", { name: "Recover a lost acceptance" });
    await expect(form).toBeVisible();
    await form.getByLabel("Successor backup file").setInputFiles({
      name: "successor.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(data.successor)),
    });
    await form.getByLabel("Successor backup passphrase").fill(PASSPHRASE);
    for (const checkbox of await form.getByRole("checkbox").all())
      await checkbox.check();
    const ownBefore = await self.history(data.old.identity);
    const mirrorBefore = await mirror.history(data.old.identity);
    expect(ownBefore.heads).toEqual([data.transfer.id]);
    expect(mirrorBefore.heads).toEqual(ownBefore.heads);
    expect((await self.history(data.successor.identity)).events).toEqual([]);
    expect((await mirror.history(data.successor.identity)).events).toEqual([]);

    // Only the mirror receives this successor event. Old-key heads stay fixed.
    mirror.hold();
    const acceptance = await page.evaluate(
      async ({ data, passphrase }) => {
        const { unlockKey } = await import(String("/src/data/keys.ts"));
        const { signWith } = await import(String("/src/data/lifecycle.ts"));
        return signWith(
          await unlockKey(data.successor, passphrase),
          data.successor.identity,
          [],
          { kind: "identity.accept", transfer: data.transfer.id },
        );
      },
      { data, passphrase: PASSPHRASE },
    );
    await mirror.admit(acceptance);
    const captured = await mirror.pending();
    expect(captured.accepted).not.toBe(captured.completed);
    expect(await self.history(data.old.identity)).toEqual(ownBefore);
    expect((await mirror.history(data.old.identity)).heads).toEqual(
      mirrorBefore.heads,
    );
    expect((await self.history(data.successor.identity)).events).toEqual([]);
    expect((await mirror.history(data.successor.identity)).events).toEqual([
      acceptance.envelope.id,
    ]);
    expect(await mirror.history(data.successor.identity, false)).toEqual({
      snapshot: captured.completed,
      heads: [],
      events: [],
    });
    expect(await mirror.ordinary()).toEqual([
      captured.completed,
      captured.completed,
      captured.completed,
    ]);
    expect(
      await page.evaluate(async (identity) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { loadOwnHistory } = await import(String("/src/data/history.ts"));
        const own = await loadOwnHistory(new LocalStore(), identity, {
          accepted: true,
        });
        return { complete: own.complete, events: [...own.events.keys()] };
      }, data.successor.identity),
    ).toEqual({ complete: true, events: [] });

    await mirror.watchSignatures();
    await form
      .getByRole("button", { name: "Sign one recovery acceptance" })
      .click();
    await expect(page.locator("#app > [role=status]")).toContainText(
      /acceptance search changed|This browser switched from/,
    );
    expect(await mirror.signatures()).toBe(0);
    expect(
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().list("outbox")).length;
      }),
    ).toBe(0);
    await expect(page.locator("#app > [role=status]")).toContainText(
      "acceptance search changed",
    );
    const recovery = page.getByRole("region", { name: "Acceptance recovery" });
    await expect(recovery).toContainText(acceptance.envelope.id);
    await expect(recovery).toContainText("authenticated acceptance");
    expect(await self.history(data.old.identity)).toEqual(ownBefore);
    expect((await self.history(data.successor.identity)).events).toEqual([]);
    expect((await mirror.pending()).completed).toBe(captured.completed);
  } finally {
    await mirror.close();
    await self.close();
  }
});

test("recovery blocks signatures when a peer's final accepted snapshot keeps expiring", async ({
  page,
}) => {
  const self = await acceptedHistoryFixture(page);
  let expired = 0;
  let pattern: string | null = null;
  try {
    const data = await transferFixture(page);
    await page.goto("/identity/transfer");
    const form = page.getByRole("form", { name: "Recover a lost acceptance" });
    await expect(form).toBeVisible();
    await form.getByLabel("Successor backup file").setInputFiles({
      name: "successor.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(data.successor)),
    });
    await form.getByLabel("Successor backup passphrase").fill(PASSPHRASE);
    for (const checkbox of await form.getByRole("checkbox").all())
      await checkbox.check();

    // Only the final successor scan expires. The approved preview was complete.
    pattern = `**/api/v1/identities/${encodeURIComponent(data.successor.identity)}/activity**`;
    await page.route(pattern, async (route) => {
      const url = new URL(route.request().url());
      if (
        url.searchParams.get("accepted") !== "1" ||
        !url.searchParams.has("snapshot")
      )
        return route.fallback();
      expired++;
      await route.fulfill({
        status: 410,
        contentType: "application/json",
        body: JSON.stringify({
          code: "snapshot_expired",
          message: "The fixture snapshot expired.",
          event: null,
          field: null,
        }),
      });
    });
    await self.watchSignatures();
    await form
      .getByRole("button", { name: "Sign one recovery acceptance" })
      .click();
    await expect(page.locator("#app > [role=status]")).toContainText(
      "acceptance search changed",
    );
    await expect(page.locator("main")).toContainText(
      "incomplete: the server snapshots kept expiring. Retry before signing",
    );
    await expect(
      page.getByRole("region", { name: "Acceptance recovery" }),
    ).toContainText(
      "Recovery needs a complete answer from every configured peer",
    );
    await expect(
      page.getByRole("button", { name: "Sign one recovery acceptance" }),
    ).toHaveCount(0);
    expect(expired).toBe(3);
    expect(await self.signatures()).toBe(0);
    expect(
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().list("outbox")).length;
      }),
    ).toBe(0);
  } finally {
    if (pattern) await page.unroute(pattern);
    await self.close();
  }
});

test("concurrent recovery writes save one acceptance and finish delivery with the original transfer", async ({
  page,
}) => {
  const data = await transferFixture(page);
  await page.goto("/identity/transfer");
  await expect(
    page.getByRole("form", { name: "Recover a lost acceptance" }),
  ).toBeVisible();
  const results = await page.evaluate(
    async ({ data, passphrase }) => {
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith, queueRecoveryAcceptance, outboxItem } = await import(
        String("/src/data/lifecycle.ts")
      );
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
      const store = new LocalStore();
      const key = await unlockKey(data.successor, passphrase);
      const concurrent = await signWith(
        await unlockKey(data.old, passphrase),
        data.old.identity,
        [],
        {
          kind: "trust.set",
          subject: data.successor.identity,
          scope: { kind: "*", word: "*", language: "*" },
          value: "clear",
        },
      );
      await store.recordBranch(data.old.identity, [concurrent.envelope]);
      const transports = await Promise.all(
        [0, 1].map(() =>
          signWith(key, data.successor.identity, [], {
            kind: "identity.accept",
            transfer: data.transfer.id,
          }),
        ),
      );
      const recipients = {
        self: {
          origin: location.origin,
          base: "/api/v1",
          label: "this server",
        },
      };
      const written = await Promise.allSettled(
        transports.map((transport) =>
          queueRecoveryAcceptance(
            store,
            data.transfer,
            outboxItem(transport, crypto.randomUUID(), 0, recipients),
            data.old,
            data.successor,
          ),
        ),
      );
      const rows = written.find((entry) => entry.status === "fulfilled")!.value;
      const delivery = new DeliveryEngine(store);
      for (const { id } of rows) await delivery.tryNow(id);
      const { loadOwnHistory } = await import(String("/src/data/history.ts"));
      const history = await loadOwnHistory(store, data.old.identity, {
        offline: true,
      });
      return {
        states: written.map((entry) => entry.status),
        items: await store.list("outbox"),
        oldEvents: [...history.events.keys()].sort(),
        expectedOldEvents: [data.transfer.id, concurrent.envelope.id].sort(),
        oldHeads: await store.get("heads", data.old.identity),
        concurrent: concurrent.envelope.id,
      };
    },
    { data, passphrase: PASSPHRASE },
  );
  expect(results.states.sort()).toEqual(["fulfilled", "rejected"]);
  expect(results.items).toHaveLength(2);
  expect(results.oldEvents).toEqual(results.expectedOldEvents);
  expect(results.oldHeads).toContain(results.concurrent);
  expect(
    results.items.every((item: any) => item.peers.self.state === "accepted"),
  ).toBe(true);
  expect(
    results.items.find((item: any) => item.id === data.transfer.id).transport,
  ).toContain(data.transfer.signature);
  await page.goto("/identity");
  await expect(
    page.getByRole("region", { name: "Handover status" }),
  ).toContainText("Both events delivered.");
});

test("private rule labels use the loaded calculation continuity across a newer accepted handover", async ({
  page,
}) => {
  const transfer = await transferFixture(page);
  const result = await page.evaluate(
    async ({ transfer, passphrase, subject, cuktaWord }) => {
      const { LocalStore, emptyOverlay } = await import(
        String("/src/data/store.ts")
      );
      const { getWord } = await import(String("/src/data/api.ts"));
      const { Ranker } = await import(String("/src/data/ranker.ts"));
      const { trustPage } = await import(String("/src/pages/trust.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const store = new LocalStore(`trust-snapshot-${crypto.randomUUID()}`);
      const overlay = emptyOverlay();
      overlay.trust.push({
        issuer: transfer.old.identity,
        subject,
        scope: { kind: "*", word: "*", language: "*" },
        value: "heed",
        weight: { numerator: 1, denominator: 1 },
      });
      await store.setOverlay(overlay);
      const session = {
        identity: transfer.successor.identity,
        preferences: { viewMode: "personal" },
      };
      const ranker = new Ranker(store, session);
      const wordBefore = await getWord(cuktaWord, {
        fresh: true,
        inputs: true,
      });
      await ranker.rank(cuktaWord, wordBefore);
      const acceptance = await signWith(
        await unlockKey(transfer.successor, passphrase),
        transfer.successor.identity,
        [],
        { kind: "identity.accept", transfer: transfer.transfer.id },
      );
      const response = await fetch("/api/v1/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(acceptance),
      });
      if (!response.ok) throw new Error(await response.text());
      // Admission precedes evaluation. Wait before requesting the newer word inputs.
      const deadline = Date.now() + 10000;
      for (;;) {
        const response = await fetch(
          `/api/v1/receipts/${encodeURIComponent(acceptance.envelope.id)}`,
        );
        if (!response.ok) throw new Error(await response.text());
        const receipt = await response.json();
        if (
          receipt.snapshot !== null &&
          !receipt.reasons.some((reason: string) =>
            ["index_lag", "evaluation_pending"].includes(reason),
          )
        )
          break;
        if (Date.now() >= deadline)
          throw new Error("The handover evaluation did not finish.");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const main = document.createElement("main");
      const app = {
        store,
        ranker,
        session,
        own: { trust: async () => null, subscribe: () => () => {} },
      };
      const render = async (activeApp = app) => {
        main.replaceChildren();
        await trustPage(
          {} as any,
          {
            main,
            title() {},
            live: () => true,
            signal: new AbortController().signal,
          } as any,
          activeApp as any,
        );
        const trusted = [...main.querySelectorAll("h2")].find(
          (node) => node.textContent === "People I trust",
        )!.nextElementSibling!;
        return {
          trusted: Boolean(
            trusted.querySelector(
              `a[href='/identity/${encodeURIComponent(subject)}']`,
            ),
          ),
          text: main.textContent,
        };
      };
      const beforeRefresh = await render();
      const wordAfter = await getWord(cuktaWord, {
        fresh: true,
        inputs: true,
      });
      await ranker.rank(cuktaWord, wordAfter);
      const afterRefresh = await render();
      const freshRanker = new Ranker(store, session);
      const withoutCalculation = await render({
        ...app,
        ranker: freshRanker,
      });
      const db = await store.database;
      db.close();
      indexedDB.deleteDatabase(db.name);
      return {
        cached: wordBefore.snapshot,
        refreshed: wordAfter.snapshot,
        beforeRefresh,
        afterRefresh,
        withoutCalculation,
      };
    },
    {
      transfer,
      passphrase: PASSPHRASE,
      subject: fixture().identities.curator,
      cuktaWord: fixture().words.cukta,
    },
  );
  expect(result.cached).not.toBe(result.refreshed);
  expect(result.beforeRefresh.trusted).toBe(false);
  expect(result.beforeRefresh.text).toContain(result.cached);
  expect(result.beforeRefresh.text).toContain(
    "This rule does not apply. The ranking inputs of that snapshot do not connect its issuer to your key.",
  );
  expect(result.afterRefresh.trusted).toBe(true);
  expect(result.afterRefresh.text).toContain(result.refreshed);
  expect(result.withoutCalculation.trusted).toBe(false);
  expect(result.withoutCalculation.text).toContain(
    "This browser holds no ranking inputs now. This rule applies only when the inputs connect its issuer to your key. Open a word in the personal view to see it.",
  );
});

test("recovery keeps the incomplete-peer reason for an authenticated mirror transfer", async ({
  page,
}) => {
  const self = await acceptedHistoryFixture(page);
  const mirror = await acceptedHistoryFixture(page, "/mirror/api/v1");
  let pattern: string | null = null;
  try {
    const data = await transferFixture(page, false, "/mirror/api/v1");
    expect((await self.history(data.old.identity)).events).toEqual([]);
    expect((await mirror.history(data.old.identity)).events).toEqual([
      data.transfer.id,
    ]);
    await page.evaluate(async () => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({
        peers: [
          { id: "self", base: "/api/v1", label: "this server" },
          { id: "mirror", base: "/mirror/api/v1", label: "mirror" },
        ],
      });
    });
    pattern = `${new URL(page.url()).origin}/api/v1/identities/${encodeURIComponent(data.old.identity)}/activity**`;
    await page.route(pattern, async (route) => {
      const url = new URL(route.request().url());
      if (
        url.searchParams.get("accepted") !== "1" ||
        !url.searchParams.has("snapshot")
      )
        return route.fallback();
      return route.fulfill({
        status: 410,
        json: {
          code: "snapshot_expired",
          message: "The fixture snapshot expired.",
          event: null,
          field: null,
        },
      });
    });
    await page.goto("/identity/transfer");
    const recovery = page.getByRole("region", { name: "Acceptance recovery" });
    await expect(recovery).toContainText(data.transfer.id);
    await expect(recovery).toContainText(
      "Recovery needs a complete answer from every configured peer",
    );
    await expect(recovery).not.toContainText("could not be authenticated");
    await expect(
      page.getByRole("button", { name: "Sign one recovery acceptance" }),
    ).toHaveCount(0);
    expect(
      await page.evaluate(async () => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        return (await new LocalStore().list("outbox")).length;
      }),
    ).toBe(0);
  } finally {
    if (pattern) await page.unroute(pattern);
    await mirror.close();
    await self.close();
  }
});
