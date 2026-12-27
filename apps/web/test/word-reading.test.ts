import { statusFixtures } from "./status-fixture.ts";
import { test, expect, type Page, type Request } from "@playwright/test";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  fixture,
} from "./helpers.ts";

/** A synthetic definition record signed with a disposable seed. */
const definitionRecord = `(seed, index, word, language, patch) => {
  return core.createEvent(
    new Uint8Array(32).fill(seed),
    [],
    (index + 11).toString(16).padStart(2, "0").repeat(16),
    { kind: "definition.publish", word: core.wordId(word), language, parents: patch.parents ?? [], origin: "native" },
    {
      word, language, text: patch.text ?? [["Definition " + index]], frame: null, operands: [], glosses: [], notes: patch.notes ?? [],
      etymology: patch.etymology ?? { text: [], formation: null, compound: null }, examples: [],
      classification: { kind: patch.kind ?? "gismu", selmaho: [] }, labels: [], sources: [],
      license: { expression: "CC0-1.0", url: null, attribution: "Disposable fixture" }, legacy: null,
    },
  );
}`;

const claimRecord = `(seed, index, word, rafsi) => {
  const pair = { word: core.wordId(word), rafsi };
  const assignment =
    "jvr1:" +
    core
      .contentHash(
        core.utf8(
          "jbovlacku-rafsi-v1\\n" +
            core.canonicalize(core.utf8(JSON.stringify(pair))),
        ),
      )
      .slice(7);
  return {
    assignment,
    record: core.createEvent(
      new Uint8Array(32).fill(seed),
      [],
      (index + 81).toString(16).padStart(2, "0").repeat(16),
      { kind: "rafsi.publish", word: pair.word, assignment, origin: "native" },
      { word, rafsi, rationale: [], sources: [], legacy: null },
    ),
  };
}`;

const zero = { numerator: "0", denominator: "1" };
const zeroScore = (target: string) => ({
  target,
  support: [zero, zero],
  opposition: [zero, zero],
  net: [zero, zero],
  direct_reviewers: 0,
  status: "active",
});

async function build(
  page: Page,
  source: string,
  call: (build: (...args: any[]) => any) => unknown,
) {
  return page.evaluate(
    async ({ path, source, callSource }) => {
      const core = await import(path);
      await core.initializeCore();
      const make = new Function("core", "return " + source)(core);
      const run = new Function("make", "return (" + callSource + ")(make)");
      return run(make);
    },
    { path: corePath, source, callSource: call.toString() },
  );
}

function wordPatch(
  spelling: string,
  ids: string[],
  extra: Record<string, unknown> = {},
) {
  return {
    word: { language: "jbo", spelling },
    definitions: ids,
    rafsi: [],
    assignments: [],
    layers: [ids],
    status_version: 3,
    statuses: statusFixtures(ids),
    unavailable_scores: [],
    scores: ids.map(zeroScore),
    ...extra,
  };
}

/** Serves synthetic records. Held bodies wait until the returned function runs. */
async function serveWord(
  page: Page,
  records: any[],
  patch: Record<string, unknown>,
  hold: (record: any) => boolean = () => false,
) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/words/**", async (route) => {
    const real = await (
      await route.fetch({
        url: new URL(
          `/api/v1/words/${encodeURIComponent(fixture().words.cukta)}`,
          page.url() || "http://127.0.0.1",
        ).href,
      })
    ).json();
    await route.fulfill({ json: { ...real, ...patch } });
  });
  await page.route("**/api/v1/events/**", (route) => {
    const url = decodeURIComponent(route.request().url());
    const record = records.find((item) => url.includes(item.envelope.id));
    return record
      ? route.fulfill({ json: record.envelope })
      : route.continue();
  });
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    const record = records.find((item) =>
      url.includes(item.envelope.header.content?.hash ?? "no-hash"),
    );
    if (!record) return route.continue();
    if (hold(record)) await gate;
    await route.fulfill({ json: record.body }).catch(() => {});
  });
  return release;
}

function countReads(page: Page) {
  const counts = { word: 0, event: 0, body: 0 };
  const onRequest = (request: Request) => {
    if (request.method() !== "GET") return;
    const path = new URL(request.url()).pathname;
    if (path.includes("/api/v1/words/")) counts.word += 1;
    else if (path.includes("/api/v1/events/")) counts.event += 1;
    else if (path.includes("/api/v1/bodies/")) counts.body += 1;
  };
  page.on("request", onRequest);
  return counts;
}

test("a fast word does not flash the reading status", async ({ page }) => {
  await page.goto("/word/cukta?lang=en");
  await expect(page.locator("article.definition").first()).toBeVisible();
  await expect(page.getByText("Reading definitions…")).toHaveCount(0);
});

test("the spelling appears at once and the reading status waits one second", async ({
  page,
}) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/words/**", async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await page.goto("/word/cukta?lang=en");
    const heading = page.getByRole("heading", { name: "cukta", level: 1 });
    await expect(heading).toBeVisible();
    await expect(page.getByText("Reading definitions…")).toBeHidden();
    await page.waitForTimeout(1100);
    await expect(page.getByText("Reading definitions…")).toBeVisible();
    release();
    await expect(page.locator("article.definition").first()).toBeVisible();
    await expect(page.getByText("Reading definitions…")).toHaveCount(0);
  } finally {
    release();
  }
});

test("English text appears while another language stays unread", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Shown English"]] }),
      make(82, 1, word, "en", { text: [["Second English"]] }),
      make(83, 2, word, "fr", { text: [["French only"]] }),
    ].sort((a, b) => (a.envelope.id < b.envelope.id ? -1 : 1));
  });
  const ids = records.map((record: any) => record.envelope.id);
  const bodies: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/bodies/"))
      bodies.push(decodeURIComponent(request.url()));
  });
  const release = await serveWord(
    page,
    records,
    wordPatch("brodatest", ids),
    (record) => record.body.language === "fr",
  );
  const frenchHash = records.find((record: any) => record.body.language === "fr")
    .envelope.header.content.hash;
  try {
    await page.goto("/word/brodatest?lang=en");
    await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
    await expect(page.getByText("Second English", { exact: true })).toBeVisible();
    await expect(page.getByText("French only", { exact: true })).toHaveCount(0);
    expect(bodies.some((url) => url.includes(frenchHash))).toBe(false);
  } finally {
    release();
  }
});

test("the example reads the chosen language and claims, then the rest on All", async ({
  page,
}) => {
  await page.goto("/");
  const made = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    const definitions = [
      make(81, 0, word, "en", { text: [["English one"]] }),
      make(82, 1, word, "en", { text: [["English two"]] }),
      ...Array.from({ length: 25 }, (_, index) =>
        make(83, index + 2, word, "fr", { text: [[`French ${index}`]] }),
      ),
    ].sort((a, b) => (a.envelope.id < b.envelope.id ? -1 : 1));
    return definitions;
  });
  const claims = await build(page, claimRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [make(91, 0, word, "cku"), make(92, 1, word, "cuk")];
  });
  const records = [
    ...made,
    ...claims.map((claim: any) => claim.record),
  ];
  const ids = made.map((record: any) => record.envelope.id);
  const release = await serveWord(
    page,
    records,
    wordPatch("brodatest", ids, {
      assignments: claims.map((claim: any) => ({
        id: claim.assignment,
        claims: [claim.record.envelope.id],
        status: "eligible",
      })),
    }),
    (record) => record.body.language === "fr",
  );
  const counts = countReads(page);
  try {
    await page.goto("/word/brodatest?lang=en");
    await expect.poll(() => counts.body, { timeout: 15000 }).toBeGreaterThan(0);
    await page.waitForTimeout(800);
    console.log(
      `word-reading counts language ${JSON.stringify({ ...counts })}`,
    );
    expect(counts).toEqual({ word: 1, event: 29, body: 4 });
    await expect(page.getByText("English one", { exact: true })).toBeVisible();
    await expect(page.getByText("English two", { exact: true })).toBeVisible();
    await expect(page.getByText("French 0", { exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: /^All/ }).click();
    await expect.poll(() => counts.body).toBe(29);
    console.log(`word-reading counts all ${JSON.stringify({ ...counts })}`);
    expect(counts).toEqual({ word: 1, event: 29, body: 29 });
  } finally {
    release();
  }
});

test("one held English body and a held claim leave the other English card up", async ({
  page,
}) => {
  await page.goto("/");
  const definitions = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Held English"]] }),
      make(82, 1, word, "en", { text: [["Shown English"]] }),
    ];
  });
  const claims = await build(page, claimRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [make(91, 0, word, "cku")];
  });
  const records = [
    ...definitions,
    ...claims.map((claim: any) => claim.record),
  ];
  const held = new Set([
    definitions[0].envelope.header.content.hash,
    claims[0].record.envelope.header.content.hash,
  ]);
  const release = await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      definitions.map((record: any) => record.envelope.id),
      {
        assignments: [
          {
            id: claims[0].assignment,
            claims: [claims[0].record.envelope.id],
            status: "eligible",
          },
        ],
      },
    ),
    (record) => held.has(record.envelope.header.content.hash),
  );
  try {
    await page.goto("/word/brodatest?lang=en");
    await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
    await expect(page.getByText("Held English", { exact: true })).toHaveCount(0);
  } finally {
    release();
  }
});

test("a hidden translation keeps the only compound off this language", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "jbobautest" };
    return [
    make(81, 0, word, "en", {
      kind: "gismu",
      text: [["English gismu"]],
    }),
    make(82, 1, word, "fr", {
      kind: "lujvo",
      text: [["French lujvo"]],
      etymology: {
        text: [],
        formation: null,
        compound: {
          components: [
            {
              word: { language: "jbo", spelling: "valsi" },
              definition: null,
              rafsi: "vla",
            },
            {
              word: { language: "jbo", spelling: "cukta" },
              definition: null,
              rafsi: "cku",
            },
          ],
          morphology: {
            id: "https://jbovlacku.invalid/morphology/cll",
            version: "test",
          },
          scoring: {
            id: "https://jbovlacku.invalid/scoring/cll",
            version: "test",
          },
          score: 7917,
          notes: [],
        },
      },
    }),
    ];
  });
  const bodies: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/bodies/"))
      bodies.push(decodeURIComponent(request.url()));
  });
  const release = await serveWord(
    page,
    records,
    wordPatch(
      "jbobautest",
      records.map((record: any) => record.envelope.id),
    ),
    (record) => record.body.language === "fr",
  );
  const frenchHash = records[1].envelope.header.content.hash;
  try {
    await page.goto("/word/jbobautest?lang=en");
    await expect(page.getByText("English gismu", { exact: true })).toBeVisible();
    await expect(page.locator(".composition-line")).toBeHidden();
    await expect(page.getByRole("heading", { name: "See also" })).toHaveCount(0);
    expect(bodies.some((url) => url.includes(frenchHash))).toBe(false);
    release();
    await page.getByRole("link", { name: /^All/ }).click();
    await expect(page.locator(".composition-line")).toContainText("valsi");
    await expect(page.getByRole("heading", { name: "See also" })).toBeVisible();
  } finally {
    release();
  }
});

test("the page keeps the ranked order for ties, a retirement and an own judgment", async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return Array.from({ length: 5 }, (_, index) =>
      make(81, index, word, index === 4 ? "fr" : "en", {
        text: [[`Order ${index}`]],
      }),
    ).sort((a, b) => (a.envelope.id < b.envelope.id ? -1 : 1));
  });
  const ids = records.map((record: any) => record.envelope.id);
  const release = await serveWord(page, records, {
    word: { language: "jbo", spelling: "brodatest" },
    definitions: ids,
    rafsi: [],
    assignments: [],
    layers: [[ids[2], ids[1]], [ids[0]]],
    status_version: 3,
    statuses: statusFixtures(ids, (index) =>
      ids[index] === ids[0] ? "deprecated" : "active",
    ),
    unavailable_scores: [],
    scores: ids.slice(0, 3).map(zeroScore),
  });
  try {
    await createIdentity(page);
    await page.evaluate(() => {
      const anchor = document.createElement("a");
      anchor.href = "/word/brodatest?lang=en";
      document.body.append(anchor);
      anchor.click();
    });
    const judged = page.locator("article.definition").filter({
      has: page.locator(
        `a[href="/definition/${encodeURIComponent(ids[1])}"]`,
      ),
    });
    await judged.getByRole("button", { name: "Endorse" }).click();
    await acceptFirstSignature(page);
    await expect(page.getByRole("status")).toContainText(
      "Your endorsement is published.",
    );
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByLabel("Show my judgments first on word pages").check();
    await page.evaluate(() => {
      const anchor = document.createElement("a");
      anchor.href = "/word/brodatest?lang=en";
      document.body.append(anchor);
      anchor.click();
    });
    const articles = page.locator("article.definition");
    await expect(articles).toHaveCount(4);
    const href = (id: string) => `/definition/${encodeURIComponent(id)}`;
    expect(
      await articles
        .locator(".byline a[href^='/definition/']")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
    ).toEqual([ids[1], ids[2], ids[0], ids[3]].map(href));
    await expect(
      page.getByText("Your judgments appear first within this layer."),
    ).toBeVisible();
    await expect(page.getByText("Retired", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: /^All/ }).click();
    await expect(articles).toHaveCount(5);
    expect(
      await articles
        .locator(".byline a[href^='/definition/']")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
    ).toEqual([ids[1], ids[2], ids[0], ids[3], ids[4]].map(href));
  } finally {
    release();
  }
});

function shortEvent(id: string) {
  const hex = id.split(":")[1] ?? id;
  return `${id.split(":")[0]}:${hex.slice(0, 8)}…`;
}

test("a failed definition stays in its place and can be read again", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Failed English"]] }),
      make(82, 1, word, "en", { text: [["Shown English"]] }),
    ];
  });
  const failed = records[0];
  const hash = failed.envelope.header.content.hash;
  let failBody = true;
  let holdRetry = false;
  let releaseRetry = () => {};
  let retryGate = Promise.resolve();
  await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (!url.includes(hash)) return route.fallback();
    if (holdRetry) await retryGate;
    if (!failBody) return route.fallback();
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        message: "The body store failed.",
        code: "unavailable",
      }),
    });
  });
  const counts = countReads(page);
  await page.goto("/word/brodatest?lang=en");
  const shown = page.locator("article.definition").filter({
    hasText: "Shown English",
  });
  await expect(shown).toBeVisible();
  const slot = page.locator(".definition").filter({
    hasText: "Could not load this definition.",
  });
  await expect(slot).toBeVisible();
  await expect(slot).toContainText(shortEvent(failed.envelope.id));
  await expect(slot).toContainText("The body store failed.");
  const retry = slot.getByRole("button", { name: "Retry reading" });
  await expect(retry).toBeEnabled();
  const endorse = shown.getByRole("button", { name: "Endorse" });
  await endorse.evaluate((node) => {
    node.dataset.same = "shown-endorse";
  });
  const events = counts.event;
  const bodies = counts.body;
  holdRetry = true;
  retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  await retry.click();
  await expect(retry).toBeDisabled();
  failBody = false;
  releaseRetry();
  const arrived = page.locator("article.definition").filter({
    hasText: "Failed English",
  });
  await expect(arrived).toBeVisible();
  await expect(page.getByText("Could not load this definition.")).toHaveCount(0);
  // The retry control had focus, and the card that replaces it keeps that focus.
  await expect(arrived).toBeFocused();
  await expect(shown.locator("button[data-same='shown-endorse']")).toHaveCount(1);
  expect(counts.event).toBe(events);
  expect(counts.body).toBe(bodies + 1);
});

test("a failed word names the failure and does not offer to add a definition", async ({
  page,
}) => {
  await page.route("**/api/v1/words/**", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        message: "The word store failed.",
        code: "unavailable",
      }),
    }),
  );
  await page.goto("/word/brodatest?lang=en");
  await expect(
    page.getByRole("heading", { name: "brodatest", level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("Could not load this word.")).toBeVisible();
  await expect(page.getByText("The word store failed.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Retry reading" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Add a definition" })).toHaveCount(
    0,
  );
  await expect(
    page.getByText("No definitions are available for this spelling on this server."),
  ).toHaveCount(0);
});

test("a failed claim stays in its place and can be read again", async ({
  page,
}) => {
  await page.goto("/");
  const definitions = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [make(81, 0, word, "en", { text: [["Shown English"]] })];
  });
  const claims = await build(page, claimRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [make(91, 0, word, "cku")];
  });
  const claim = claims[0].record;
  const hash = claim.envelope.header.content.hash;
  let failBody = true;
  await serveWord(
    page,
    [...definitions, claim],
    wordPatch(
      "brodatest",
      definitions.map((record: any) => record.envelope.id),
      {
        assignments: [
          {
            id: claims[0].assignment,
            claims: [claim.envelope.id],
            status: "eligible",
          },
        ],
      },
    ),
  );
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (!failBody || !url.includes(hash)) return route.fallback();
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        message: "The claim body failed.",
        code: "unavailable",
      }),
    });
  });
  await page.goto("/word/brodatest?lang=en");
  await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
  const slot = page.locator(".claim-source").filter({
    hasText: "Could not load this claim.",
  });
  await expect(slot).toBeVisible();
  await expect(slot).toContainText(shortEvent(claim.envelope.id));
  await expect(slot).toContainText("The claim body failed.");
  failBody = false;
  await slot.getByRole("button", { name: "Retry reading" }).click();
  await expect(page.locator(".rafsi-line a[href='/rafsi/cku']")).toBeVisible();
  await expect(page.getByText("Could not load this claim.")).toHaveCount(0);
  await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
});

test("a lost connection keeps a loaded card and retries the failed one", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Offline English"]] }),
      make(82, 1, word, "en", { text: [["Shown English"]] }),
    ];
  });
  const hash = records[0].envelope.header.content.hash;
  let offline = true;
  await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (!offline || !url.includes(hash)) return route.fallback();
    return route.abort("internetdisconnected");
  });
  await page.goto("/word/brodatest?lang=en");
  await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
  const slot = page.locator(".definition").filter({
    hasText: "Could not load this definition.",
  });
  await expect(slot).toContainText("No connection to the server.");
  offline = false;
  await slot.getByRole("button", { name: "Retry reading" }).click();
  await expect(page.getByText("Offline English", { exact: true })).toBeVisible();
  await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
  await expect(page.getByText("Could not load this definition.")).toHaveCount(0);
});

test("a missing snapshot body retries the whole word", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Missing English"]] }),
      make(82, 1, word, "en", { text: [["Shown English"]] }),
    ];
  });
  const hash = records[0].envelope.header.content.hash;
  await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (!url.includes(hash)) return route.fallback();
    return route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({
        message: "Snapshot is missing this body.",
        code: "missing",
      }),
    });
  });
  await page.goto("/word/brodatest?lang=en");
  await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
  const slot = page.locator(".definition").filter({
    hasText: "Could not load this definition.",
  });
  await expect(slot).toContainText("Snapshot is missing this body.");
  await slot.getByRole("button", { name: "Retry reading" }).click();
  await expect(page).toHaveURL(/[?&]fresh=1/);
  await expect(page.getByText("Shown English", { exact: true })).toBeVisible();
});

test("an open history gains a late revision without rebuilding the card", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    const parent = make(81, 0, word, "en", {
      text: [["Parent text"]],
      notes: [["Parent note."]],
    });
    const child = make(82, 1, word, "en", {
      text: [["Child text"]],
      parents: [parent.envelope.id],
    });
    return [parent, child];
  });
  const child = records[1];
  let releaseChild = () => {};
  const childGate = new Promise<void>((resolve) => {
    releaseChild = resolve;
  });
  await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  await page.route("**/api/v1/events/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (url.includes(child.envelope.id)) await childGate;
    return route.fallback();
  });
  await page.goto("/word/brodatest?lang=en");
  const parent = page.locator("article.definition").filter({
    hasText: "Parent text",
  });
  await expect(parent).toBeVisible();
  await parent.getByText("Notes", { exact: true }).click();
  await expect(parent.getByText("Parent note.", { exact: true })).toBeVisible();
  await parent.getByText("History", { exact: true }).click();
  const childHref = `/definition/${encodeURIComponent(child.envelope.id)}`;
  await expect(parent.locator(`a[href="${childHref}"]`)).toHaveCount(0);
  const selection = parent.getByText("Parent text", { exact: true });
  await selection.selectText();
  releaseChild();
  await expect(parent.locator(`a[href="${childHref}"]`)).toBeVisible();
  await expect(parent.getByRole("link", { name: "Compare" })).toBeVisible();
  await expect(parent.getByText("Parent note.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => getSelection()?.toString())).toBe(
    "Parent text",
  );
});

test("a late card keeps keyboard focus, an open note and a selection", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Held English"]] }),
      make(82, 1, word, "en", {
        text: [["Shown English"]],
        notes: [["Shown note."]],
      }),
    ];
  });
  const release = await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
    (record) => record.envelope.id === records[0].envelope.id,
  );
  try {
    await page.goto("/word/brodatest?lang=en");
    const shown = page.locator("article.definition").filter({
      hasText: "Shown English",
    });
    await expect(shown).toBeVisible();
    await shown.getByText("Notes", { exact: true }).click();
    await expect(shown.getByText("Shown note.", { exact: true })).toBeVisible();
    const endorse = shown.getByRole("button", { name: "Endorse" });
    await shown.evaluate((article) => {
      article.tabIndex = -1;
      article.focus();
    });
    for (
      let step = 0;
      step < 15 &&
      !(await endorse.evaluate((node) => node === document.activeElement));
      step += 1
    )
      await page.keyboard.press("Tab");
    await expect(endorse).toBeFocused();
    await page.evaluate(() => {
      const prose = document.querySelector("article.definition .prose");
      const range = document.createRange();
      range.selectNodeContents(prose!);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(
      "Shown English",
    );
    release();
    await expect(page.getByText("Held English", { exact: true })).toBeVisible();
    await expect(endorse).toBeFocused();
    await expect(shown.getByText("Shown note.", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(
      "Shown English",
    );
  } finally {
    release();
  }
});

test("a touch on the scored part holds a late card until the touch ends", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Held English"]] }),
      make(82, 1, word, "en", {
        text: [["Shown English"]],
        notes: [["Shown note."]],
      }),
    ];
  });
  const release = await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
    (record) => record.envelope.id === records[0].envelope.id,
  );
  const touch = {
    button: 0,
    pointerType: "touch",
    bubbles: true,
    cancelable: true,
    isPrimary: true,
    pointerId: 1,
  };
  try {
    await page.goto("/word/brodatest?lang=en");
    const shown = page.locator("article.definition").filter({
      hasText: "Shown English",
    });
    await expect(shown).toBeVisible();
    await shown.getByText("Notes", { exact: true }).click();
    await expect(shown.getByText("Shown note.", { exact: true })).toBeVisible();
    await shown.locator(".prose").dispatchEvent("pointerdown", touch);
    const bodyDone = page.waitForResponse(
      (response) =>
        response.url().includes("/api/v1/bodies/") && response.ok(),
    );
    release();
    await bodyDone;
    await page.waitForTimeout(400);
    await expect(page.getByText("Held English", { exact: true })).toHaveCount(0);
    await expect(shown.getByText("Shown note.", { exact: true })).toBeVisible();
    await shown.locator(".prose").dispatchEvent("pointerup", touch);
    await expect(page.getByText("Held English", { exact: true })).toBeVisible();
    await expect(shown.getByText("Shown note.", { exact: true })).toBeVisible();
  } finally {
    release();
  }
});

test("a slow body does nothing after the reader leaves the word", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [make(81, 0, word, "en", { text: [["Late English"]] })];
  });
  const release = await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
    () => true,
  );
  try {
    await page.goto("/word/brodatest?lang=en");
    await expect(page.getByRole("heading", { name: "brodatest" })).toBeVisible();
    await page.goto("/search");
    release();
    await page.waitForTimeout(400);
    await expect(page.getByText("Late English", { exact: true })).toHaveCount(0);
  } finally {
    release();
  }
});
