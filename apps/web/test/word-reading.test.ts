import { statusFixtures } from "./status-fixture.ts";
import { test, expect, type Page, type Request } from "@playwright/test";
import type { WordResponse } from "../src/model/types.ts";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  fixture,
  settledWord,
} from "./helpers.ts";

/** A synthetic definition record signed with a disposable seed. */
const definitionRecord = `(seed, index, word, language, patch) => {
  return core.createEvent(
    new Uint8Array(32).fill(seed),
    [],
    (index + 11).toString(16).padStart(2, "0").repeat(16),
    { kind: "definition.publish", word: core.wordId(word), language, parents: patch.parents ?? [], origin: "native" },
    {
      word, language, text: patch.text ?? [["Definition " + index]], frame: patch.frame ?? null, operands: [], glosses: [], notes: patch.notes ?? [],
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
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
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
          `/api/v1/words/${encodeURIComponent(fixture().words.cukta)}?spelling=cukta`,
          page.url() || "http://127.0.0.1",
        ).href,
      })
    ).json();
    await route.fulfill({ json: { ...real, languages: { ...real.languages, ...Object.fromEntries(records.map(r => [r.envelope.id, r.envelope.header.action.language])) }, ...patch } });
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
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  try {
    await page.goto("/word/cukta?lang=en");
    const heading = page.getByRole("heading", { name: "cukta", level: 1 });
    await expect(heading).toBeVisible();
    const message = page.getByText("Reading definitions…");
    await expect(message).toBeHidden();
    await page.clock.runFor(900);
    await expect(message).toBeHidden();
    await page.clock.runFor(100);
    await expect(message).toBeVisible();
    release();
    await expect(page.locator("article.definition").first()).toBeVisible();
    await expect(message).toHaveCount(0);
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
    expect(counts).toEqual({ word: 1, event: 4, body: 4 });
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
  const patch = {
    word: { language: "jbo", spelling: "brodatest" },
    definitions: ids,
    rafsi: [],
    assignments: [],
    layers: [[ids[2], ids[1]], [ids[0]]],
    status_version: 3,
    outside_retained_history: { definitions: [], rafsi: [] },
    cutoff_pending: { definitions: [], rafsi: [] },
    statuses: statusFixtures(ids, (index) =>
      ids[index] === ids[0] ? "deprecated" : "active",
    ),
    unavailable_scores: [],
    scores: ids.slice(0, 3).map(zeroScore),
  };
  const release = await serveWord(page, records, patch);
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
    await acceptFirstSignature(page, "Sign endorsement");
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
    Object.assign(patch, {
      ranking_failure: "resource_unavailable",
      calculation: null,
      scores: [],
      layers: [],
      unavailable_scores: ids,
    });
    await page.reload();
    await expect(page.getByText(omission, { exact: true })).toBeVisible();
    await expect(articles).toHaveCount(5);
    expect(await articles.evaluateAll((rows) => rows.map((r) => r.dataset.key)))
      .toEqual([ids[1], ids[0], ids[2], ids[3], ids[4]]);
    await expect(page.getByText(
      "Definitions with your judgments appear first, then the rest in a fixed order unrelated to quality.",
    )).toBeVisible();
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
  // Read the place inside the page, so a row that the page swaps between the
  // lookup and the read cannot leave a detached node behind.
  const place = () =>
    page.evaluate((key) => {
      const list = document.querySelector(".definition-list");
      const found = list?.querySelector<HTMLElement>(`[data-key="${key}"]`);
      return {
        index: list && found ? [...list.children].indexOf(found) : -1,
        state: found?.dataset.state,
        enabled: found?.querySelectorAll("button:enabled").length,
      };
    }, failed.envelope.id);
  const placeBefore = (await place()).index;
  holdRetry = true;
  retryGate = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  await retry.click();
  // The row of this definition stays in its place: the failed row with its
  // disabled button, or the loading row that takes its place after 150 ms.
  const during = await place();
  expect(["failed", "pending"]).toContain(during.state);
  expect(during).toMatchObject({ index: placeBefore, enabled: 0 });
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
  const pair = page.locator("section").filter({ has: page.locator("#rafsi-h") });
  await expect(pair.getByRole("button", { name: "Endorse" })).toHaveCount(0);
  await expect(pair.getByRole("button", { name: "Oppose" })).toHaveCount(0);
  failBody = false;
  await slot.getByRole("button", { name: "Retry reading" }).click();
  await expect(page.locator(".rafsi-line a[href='/rafsi/cku']")).toBeVisible();
  await expect(page.getByText("Could not load this claim.")).toHaveCount(0);
  await expect(pair.getByRole("button", { name: "Endorse" })).toHaveCount(1);
  await expect(pair.getByRole("button", { name: "Oppose" })).toHaveCount(1);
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

function profileFor(identity: string, name: string) {
  return {
    snapshot: "sha256:" + "ab".repeat(32),
    view: "site",
    identity,
    actor: identity,
    successor: null,
    retired: false,
    compromised: false,
    suspended: false,
    profile: {
      state: "known",
      claims: [
        {
          event: "jve1:" + "cd".repeat(32),
          issuer: identity,
          body_hash: "sha256:" + "ef".repeat(32),
          body: { name },
        },
      ],
    },
    counts: {
      definitions: 0,
      rafsi: 0,
      judgments: 0,
      trust: 0,
      reports: 0,
      other: 0,
    },
  };
}

async function nameAuthors(page: Page, names: Map<string, string>) {
  await page.route("**/api/v1/identities/*", async (route) => {
    const url = new URL(route.request().url());
    const identity = decodeURIComponent(
      url.pathname.split("/identities/")[1] ?? "",
    );
    const name = names.get(identity);
    if (!name || url.pathname.includes("/activity")) return route.fallback();
    await route.fulfill({ json: profileFor(identity, name) });
  });
}

/** Fails the named headers until `held.on` is false. Register after serveWord. */
async function failHeaders(page: Page, ids: string[], held: { on: boolean }) {
  await page.route("**/api/v1/events/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (held.on && ids.some((id) => url.includes(id))) {
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          message: "The header failed.",
          code: "unavailable",
        }),
      });
    }
    return route.fallback();
  });
}

test("a retried header matches the first read for the chosen language and for another", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Ada English"]] }),
      make(82, 1, word, "en", { text: [["Bea English"]] }),
      make(83, 2, word, "fr", { text: [["French only"]] }),
    ];
  });
  const english = records.filter((record: any) => record.body.language === "en");
  const french = records.find((record: any) => record.body.language === "fr");
  const ids = [
    english[0].envelope.id,
    english[1].envelope.id,
    french.envelope.id,
  ];
  const names = new Map<string, string>([
    [english[0].envelope.header.issuer, "Ada Author"],
    [english[1].envelope.header.issuer, "Bea Author"],
    [french.envelope.header.issuer, "Jean Fr"],
  ]);
  await nameAuthors(page, names);
  const bodies: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/v1/bodies/"))
      bodies.push(decodeURIComponent(request.url()));
  });
  const held = { on: true };
  await serveWord(page, records, wordPatch("brodatest", ids));
  await failHeaders(page, ids, held);
  await page.goto("/word/brodatest?lang=en");
  await expect(page.getByText("Could not load this definition.")).toHaveCount(2);
  held.on = false;
  const retries = page.getByRole("button", { name: "Retry reading" });
  for (let n = 0; n < 2; n++) {
    const before = await retries.count();
    await retries.first().click();
    await expect(retries).toHaveCount(before - 1);
  }
  await expect(page.getByText("Ada English", { exact: true })).toBeVisible();
  await expect(page.getByText("Bea English", { exact: true })).toBeVisible();
  await expect(page.getByText("French only", { exact: true })).toHaveCount(0);
  expect(bodies.some((url) => url.includes(french.envelope.header.content.hash))).toBe(
    false,
  );
  const englishTab = page.locator("nav.tabs a.tab", { hasText: "English" });
  const frenchTab = page.locator("nav.tabs a.tab", { hasText: "French" });
  await expect(englishTab.locator(".meta")).toHaveText("2");
  await expect(englishTab.locator(".meta")).toBeVisible();
  await expect(frenchTab.locator(".meta")).toHaveText("1");
  await expect(frenchTab.locator(".meta")).toBeVisible();
  await expect(englishTab).toHaveAttribute("aria-current", "true");
  await expect(
    page.locator("article.definition").nth(0).locator(".identity-link bdi"),
  ).toHaveText("Ada Author");
  await expect(
    page.locator("article.definition").nth(1).locator(".identity-link bdi"),
  ).toHaveText("Bea Author");
  await expect(page.locator(".definition-list article.definition")).toHaveCount(2);
  expect(
    await page
      .locator(".definition-list article.definition")
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.key)),
  ).toEqual([english[0].envelope.id, english[1].envelope.id]);
});

test("a retried header falls back to All when no text uses the chosen language", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(84, 0, word, "fr", { text: [["French one"]] }),
      make(85, 1, word, "fr", { text: [["French two"]] }),
    ];
  });
  const ids = records.map((record: any) => record.envelope.id);
  const names = new Map<string, string>([
    [records[0].envelope.header.issuer, "Jean Un"],
    [records[1].envelope.header.issuer, "Jean Deux"],
  ]);
  await nameAuthors(page, names);
  const held = { on: true };
  await serveWord(page, records, wordPatch("brodatest", ids));
  await failHeaders(page, ids, held);
  await page.goto("/word/brodatest?lang=en");
  await expect(page.getByText("Could not load this definition.")).toHaveCount(2);
  held.on = false;
  const retries = page.getByRole("button", { name: "Retry reading" });
  for (let n = 0; n < ids.length; n++) {
    const before = await retries.count();
    await retries.first().click();
    await expect(retries).toHaveCount(before - 1);
  }
  await expect(page.getByRole("link", { name: /^All/ })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(page.getByText("French one", { exact: true })).toBeVisible();
  await expect(page.getByText("French two", { exact: true })).toBeVisible();
  const frenchTab = page.locator("nav.tabs a.tab", { hasText: "French" });
  await expect(frenchTab.locator(".meta")).toHaveText("2");
  await expect(frenchTab.locator(".meta")).toBeVisible();
  await expect(
    page.locator("article.definition").nth(0).locator(".identity-link bdi"),
  ).toHaveText("Jean Un");
  await expect(
    page.locator("article.definition").nth(1).locator(".identity-link bdi"),
  ).toHaveText("Jean Deux");
  expect(
    await page
      .locator(".definition-list article.definition")
      .evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).dataset.key)),
  ).toEqual(ids);
});

test("a late header of another language does not hold an author name", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(86, 0, word, "fr", { text: [["French later"]] }),
      make(87, 1, word, "en", { text: [["English ready"]] }),
    ];
  });
  const french = records.find((record: any) => record.body.language === "fr");
  const english = records.find((record: any) => record.body.language === "en");
  const names = new Map<string, string>([
    [english.envelope.header.issuer, "Ada Ready"],
  ]);
  await nameAuthors(page, names);
  let frenchReads = 0;
  let releaseFrench = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseFrench = resolve;
  });
  await serveWord(
    page,
    records,
    wordPatch("brodatest", [french.envelope.id, english.envelope.id]),
  );
  await page.route("**/api/v1/events/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (url.includes(french.envelope.id)) { frenchReads++; await gate; }
    return route.fallback();
  });
  try {
    await page.goto("/word/brodatest?lang=en");
    await expect(page.getByText("English ready", { exact: true })).toBeVisible();
    await expect(page.locator("article.definition .identity-link bdi")).toHaveText(
      "Ada Ready",
    );
    expect(frenchReads).toBe(0);
    await expect(page.locator("nav.tabs a", { hasText: "French" }).locator(".meta")).toHaveText("1");
    await expect(page.getByText("French later", { exact: true })).toHaveCount(0);
  } finally {
    releaseFrench();
  }
});

test("the second text stays put when the first arrives", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(88, 0, word, "en", {
        text: [["First English"], ["A long first definition.".repeat(8)]],
      }),
      make(89, 1, word, "en", { text: [["Second English"]] }),
    ];
  });
  const firstHash = records[0].envelope.header.content.hash;
  let holdFirst = true;
  const waiting: (() => void)[] = [];
  const release = () => {
    holdFirst = false;
    waiting.splice(0).forEach((done) => done());
  };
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
    if (holdFirst && url.includes(firstHash))
      await new Promise<void>((done) => waiting.push(done));
    return route.fallback();
  });
  const second = () =>
    page.locator("article.definition").filter({ hasText: "Second English" });
  const top = () =>
    second().evaluate((node) => Math.round(node.getBoundingClientRect().top));
  const openHeld = async () => {
    holdFirst = true;
    await page.goto("/word/brodatest?lang=en");
    await expect(second()).toBeVisible();
    await page.evaluate(() => scrollTo(0, 0));
  };
  try {
    await openHeld();
    const plain = await top();
    expect(plain).toBeGreaterThan(0);
    expect(plain).toBeLessThan(844);
    release();
    await expect(page.getByText("First English", { exact: true })).toBeVisible();
    // No selection and no focus. The page stays at the top. The second card may move down.
    await expectTopStays(page, 844);
    expect(await top()).toBeGreaterThanOrEqual(plain - 2);

    await openHeld();
    await second().getByText("Second English", { exact: true }).selectText();
    const selected = await top();
    release();
    await expect(page.getByText("First English", { exact: true })).toBeVisible();
    expect(Math.abs((await top()) - selected)).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => getSelection()?.toString())).toContain(
      "Second English",
    );

    await openHeld();
    await second().locator("a.identity-link").focus();
    const focused = await top();
    release();
    await expect(page.getByText("First English", { exact: true })).toBeVisible();
    expect(Math.abs((await top()) - focused)).toBeLessThanOrEqual(2);
    await expect(second().locator("a.identity-link")).toBeFocused();
  } finally {
    release();
  }
});

test("a fast word does not show a row that leaves", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const made = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Fast English"]] }),
      make(82, 1, word, "en", { text: [["Fast second"]] }),
      ...Array.from({ length: 25 }, (_, index) =>
        make(83, index + 2, word, "fr", { text: [[`French ${index}`]] }),
      ),
    ];
  });
  const english = made.filter((record: any) => record.body.language === "en");
  const french = made.filter((record: any) => record.body.language === "fr");
  const ids = [
    ...english.map((record: any) => record.envelope.id),
    ...french.map((record: any) => record.envelope.id),
  ];
  await page.addInitScript((foreign: string[]) => {
    const foreignSet = new Set(foreign);
    const seen = new Set<string>();
    let overflow = false;
    let touched = false;
    const watch = () => {
      const rows = [
        ...document.querySelectorAll(".definition-list > [data-key]"),
      ];
      if (rows.length > 2) overflow = true;
      for (const row of rows) {
        const key = (row as HTMLElement).dataset.key ?? "";
        seen.add(key);
        if (foreignSet.has(key)) overflow = true;
      }
      if (touched) return;
      const card = document.querySelector("article.definition");
      if (!(card instanceof HTMLElement)) return;
      touched = true;
      const prose = card.querySelector(".prose");
      const node = prose?.firstChild;
      if (node) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      const link = card.querySelector("a");
      if (link instanceof HTMLElement) link.focus();
    };
    (window as any).__rowWatch = () => ({
      overflow,
      seen: [...seen],
      touched,
    });
    const start = () => {
      if (!document.documentElement) return;
      watch();
      new MutationObserver(watch).observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    };
    if (document.documentElement) start();
    else document.addEventListener("DOMContentLoaded", start);
  }, french.map((record: any) => record.envelope.id));
  await serveWord(page, made, wordPatch("brodatest", ids));
  await page.goto("/word/brodatest?lang=en");
  await expect(page.getByText("Fast English", { exact: true })).toBeVisible();
  await expect(page.getByText("Fast second", { exact: true })).toBeVisible();
  await expect(page.getByText("French 0", { exact: true })).toHaveCount(0);
  const watch = await page.evaluate(() => (window as any).__rowWatch());
  expect(watch.overflow).toBe(false);
  expect(watch.touched).toBe(true);
  for (const id of french.map((record: any) => record.envelope.id))
    expect(watch.seen).not.toContain(id);
});

test("a fast word shows no loading row", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [
      make(81, 0, word, "en", { text: [["Fast English"]] }),
      make(82, 1, word, "en", { text: [["Fast second"]] }),
    ];
  });
  const hashes = records.map((record: any) => record.envelope.header.content.hash);
  const asked = new Set<string>();
  page.on("request", (request) => {
    const url = decodeURIComponent(request.url());
    for (const hash of hashes) if (url.includes(hash)) asked.add(hash);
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
  // The clock of the page stands still, so a busy machine changes nothing. The
  // held texts keep each loading row that the page draws.
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  try {
    await page.goto("/word/brodatest?lang=en");
    await expect.poll(() => asked.size).toBe(2);
    const rows = page.locator(".definition-list [data-state='pending']");
    await expect(page.locator(".definition-list")).toBeAttached();
    await page.clock.runFor(149);
    expect(await rows.count()).toBe(0);
    await page.clock.runFor(1);
    await expect(rows).toHaveCount(2);
  } finally {
    release();
  }
  await expect(page.getByText("Fast English", { exact: true })).toBeVisible();
  await expect(page.getByText("Fast second", { exact: true })).toBeVisible();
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

const viewports = [
  { width: 390, height: 844 },
  { width: 1360, height: 900 },
];

/** Four definitions. One body waits until `release` runs, and can wait again. */
async function fourTexts(page: Page, heldIndex: number) {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    const prose = (label: string, lines: number) => [
      [label],
      ["A full definition line for the card height. ".repeat(lines)],
    ];
    return [
      make(91, 0, word, "en", { text: prose("First of four", 8) }),
      make(92, 1, word, "en", { text: [["Second of four"]] }),
      make(93, 2, word, "en", { text: prose("Third of four", 12) }),
      make(94, 3, word, "en", { text: prose("Fourth of four", 4) }),
    ];
  });
  const held = records[heldIndex].envelope.header.content.hash;
  let hold = true;
  const waiting: (() => void)[] = [];
  const release = () => {
    hold = false;
    waiting.splice(0).forEach((done) => done());
  };
  const arm = () => {
    hold = true;
  };
  await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  await page.unroute("**/api/v1/bodies/**");
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (hold && url.includes(held))
      await new Promise<void>((done) => waiting.push(done));
    const record = records.find((item: any) =>
      url.includes(item.envelope.header.content?.hash ?? "no-hash"),
    );
    if (!record) return route.fallback();
    await route.fulfill({
      json: record.body,
      headers: { "cache-control": "no-store" },
    }).catch(() => {});
  });
  return { release, arm };
}

function card(page: Page, label: string) {
  return page.locator("article.definition").filter({ hasText: label });
}

async function cardTop(page: Page, label: string) {
  return card(page, label).evaluate((node) =>
    Math.round(node.getBoundingClientRect().top),
  );
}

/** A reader wheel. The scroll position has settled before the caller measures. */
async function wheelBy(page: Page, delta: number) {
  const start = await page.evaluate(() => scrollY);
  await page.mouse.wheel(0, delta);
  let previous = -1;
  await expect
    .poll(async () => {
      const y = await page.evaluate(() => scrollY);
      const moved = Math.abs(y - start) > 1;
      const stable = y === previous;
      previous = y;
      return moved && stable;
    })
    .toBe(true);
}

/** The window is at the top, and the heading and the language tabs are on screen. */
async function expectTopStays(page: Page, height: number) {
  expect(await page.evaluate(() => scrollY)).toBe(0);
  const boxes = await page.evaluate(() => {
    const measure = (selector: string) => {
      const node = document.querySelector(selector);
      if (!(node instanceof HTMLElement)) return null;
      const rect = node.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    };
    return { heading: measure("main h1"), tabs: measure("nav.tabs") };
  });
  expect(boxes.heading).not.toBeNull();
  expect(boxes.tabs).not.toBeNull();
  expect(boxes.heading!.top).toBeGreaterThanOrEqual(0);
  expect(boxes.heading!.bottom).toBeLessThanOrEqual(height);
  expect(boxes.tabs!.top).toBeGreaterThanOrEqual(0);
  expect(boxes.tabs!.bottom).toBeLessThanOrEqual(height);
}

test("the second card stays when a text below it arrives", async ({ page }) => {
  const gate = await fourTexts(page, 2);
  try {
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      gate.arm();
      await page.goto("/word/brodatest?lang=en");
      await expect(card(page, "Second of four")).toBeVisible();
      await expect(card(page, "Fourth of four")).toBeVisible();
      await page.evaluate(() => {
        const found = [...document.querySelectorAll("article.definition")].find(
          (node) => node.textContent?.includes("Second of four"),
        );
        if (!found) return;
        scrollBy(0, found.getBoundingClientRect().top - 30);
      });
      await page.mouse.move(viewport.width / 2, viewport.height / 2);
      await wheelBy(page, -60);
      const before = await cardTop(page, "Second of four");
      gate.release();
      await expect(card(page, "Third of four")).toBeVisible();
      const after = await cardTop(page, "Second of four");
      expect(
        Math.abs(after - before),
        `${viewport.width}x${viewport.height}`,
      ).toBeLessThanOrEqual(2);
    }
  } finally {
    gate.release();
  }
});

test("a card in the middle stays when personal scores arrive", async ({
  page,
}) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto("/trust");
    await page
      .getByRole("radio", { name: "Mine: site view + my choices" })
      .check();
    await expect(
      page.getByRole("link", { name: "Trust: personal view" }),
    ).toBeVisible();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/v1/ranking-base?*", async (route) => {
      const response = await route.fetch();
      await held;
      await route.fulfill({ response }).catch(() => {});
    });
    try {
      await page.goto("/word/cukta?lang=en");
      await expect(page.locator("article.definition").nth(2)).toBeVisible();
      const key = await page.evaluate(() => {
        const cards = [
          ...document.querySelectorAll<HTMLElement>("article.definition"),
        ];
        const found = cards[1];
        const previous = cards[0];
        const foundTop = found.getBoundingClientRect().top;
        const previousBottom = previous
          ? previous.getBoundingClientRect().bottom
          : 0;
        // This card is the one a person reads. The card above it leaves the
        // page, so this card is the first one that is visible.
        scrollBy(0, Math.max(foundTop, previousBottom));
        return found.dataset.key ?? "";
      });
      // A person reaches the middle with the wheel. That starts reading, so
      // late scores do not reorder the list.
      await page.mouse.move(viewport.width / 2, viewport.height / 2);
      await wheelBy(page, 40);
      const target = page.locator(`article.definition[data-key="${key}"]`);
      const before = await target.evaluate((node) =>
        Math.round(node.getBoundingClientRect().top),
      );
      release();
      await expect(
        target.getByRole("img", { name: /in your personal view$/ }),
      ).toBeVisible({ timeout: 40000 });
      await page.waitForTimeout(300);
      const after = await target.evaluate((node) =>
        Math.round(node.getBoundingClientRect().top),
      );
      expect(
        Math.abs(after - before),
        `${viewport.width}x${viewport.height}`,
      ).toBeLessThanOrEqual(2);
    } finally {
      release();
      await page.unroute("**/api/v1/ranking-base?*");
    }
  }
});

test("the second card stays when the first of four arrives", async ({
  page,
}) => {
  const gate = await fourTexts(page, 0);
  try {
    for (const viewport of viewports) {
      for (const mode of ["plain", "selected", "focused"] as const) {
        await page.setViewportSize(viewport);
        gate.arm();
        await page.goto("/word/brodatest?lang=en");
        await expect(card(page, "Second of four")).toBeVisible();
        await expect(card(page, "Fourth of four")).toBeVisible();
        await page.evaluate(() => scrollTo(0, 0));
        if (mode === "selected")
          await card(page, "Second of four")
            .getByText("Second of four", { exact: true })
            .selectText();
        if (mode === "focused")
          await card(page, "Second of four").locator("button").first().focus();
        const before = await cardTop(page, "Second of four");
        gate.release();
        await expect(card(page, "First of four")).toBeVisible();
        const after = await cardTop(page, "Second of four");
        if (mode === "plain") {
          // The heading and the tabs stay. The second card may move down.
          await expectTopStays(page, viewport.height);
          expect(
            after,
            `${viewport.width}x${viewport.height} ${mode}`,
          ).toBeGreaterThanOrEqual(before - 2);
          continue;
        }
        expect(
          Math.abs(after - before),
          `${viewport.width}x${viewport.height} ${mode}`,
        ).toBeLessThanOrEqual(2);
      }
    }
  } finally {
    gate.release();
  }
});

async function scrollTop(page: Page) {
  return page.evaluate(() => Math.round(scrollY));
}

async function frames(page: Page) {
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
      ),
  );
}

/** Counts scrollBy. A turned window must not add to the count. The browser may still move. */
async function armScrollCount(page: Page) {
  await page.addInitScript(() => {
    const orig = window.scrollBy.bind(window);
    (window as unknown as { __scrollN: number }).__scrollN = 0;
    window.scrollBy = ((x: number | ScrollToOptions, y?: number) => {
      (window as unknown as { __scrollN: number }).__scrollN += 1;
      return orig(x as number, y as number);
    }) as typeof window.scrollBy;
  });
}

async function scrollCount(page: Page) {
  return page.evaluate(() => (window as unknown as { __scrollN: number }).__scrollN);
}

async function cardPlace(page: Page) {
  return page.evaluate(() => {
    const second = document.querySelectorAll("article.definition")[1] as
      | HTMLElement
      | undefined;
    const box = second?.getBoundingClientRect();
    const button = second?.querySelector('button[aria-label="Endorse"]');
    const btn = button?.getBoundingClientRect();
    return {
      y: Math.round(scrollY),
      d2Top: box ? Math.round(box.top) : null,
      d2Bottom: box ? Math.round(box.bottom) : null,
      btnTop: btn ? Math.round(btn.top) : null,
      h: innerHeight,
    };
  });
}

/**
 * Portrait to landscape and back. The page does not scroll by itself.
 * At the top the browser also stays at 0. The text can reflow.
 */
async function turnPhone(page: Page, before: number) {
  const start = await scrollCount(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await frames(page);
  const landscape = await cardPlace(page);
  expect(
    await scrollCount(page),
    `landscape ${landscape.y} from ${before} d2 ${landscape.d2Top} btn ${landscape.btnTop}`,
  ).toBe(start);
  if (before === 0) expect(landscape.y).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await frames(page);
  const portrait = await cardPlace(page);
  expect(
    await scrollCount(page),
    `portrait ${portrait.y} from ${before} d2 ${portrait.d2Top} btn ${portrait.btnTop}`,
  ).toBe(start);
  if (before === 0) expect(portrait.y).toBe(0);
  return { landscape, portrait };
}

test("a turned phone does not scroll the word page", async ({ page }) => {
  await armScrollCount(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    const line = "A full definition line for the card height. ";
    return [
      make(91, 0, word, "en", { text: [["First long"], [line.repeat(36)]] }),
      make(92, 1, word, "en", { text: [["Second long"], [line.repeat(8)]] }),
      make(93, 2, word, "en", { text: [["Third long"]] }),
      make(94, 3, word, "en", { text: [["Fourth long"]] }),
    ];
  });
  await serveWord(
    page,
    records,
    wordPatch(
      "brodatest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  const open = async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/word/brodatest?lang=en");
    await expect(page.getByText("Second long", { exact: true })).toBeVisible();
    await expect(page.getByText("Fourth long", { exact: true })).toBeVisible();
  };

  await open();
  const reading = await page.evaluate(() => {
    const cards = [...document.querySelectorAll("article.definition")];
    const first = cards[0] as HTMLElement;
    const second = cards[1] as HTMLElement;
    scrollBy(0, first.getBoundingClientRect().bottom - 80);
    return {
      y: Math.round(scrollY),
      d1Bottom: Math.round(first.getBoundingClientRect().bottom),
      d2Top: Math.round(second.getBoundingClientRect().top),
    };
  });
  expect(reading.d1Bottom).toBeGreaterThan(70);
  expect(reading.d1Bottom).toBeLessThan(90);
  expect(reading.d2Top).toBeGreaterThan(70);
  expect(reading.d2Top).toBeLessThan(120);
  await turnPhone(page, reading.y);
  // The turn remembered the new place. A later block holds that card.
  const held = await cardPlace(page);
  await page.evaluate(() => {
    const host = document.querySelector(".word-scored");
    if (!host) throw new Error("missing scored part");
    const spacer = document.createElement("div");
    spacer.style.height = "80px";
    host.prepend(spacer);
  });
  await frames(page);
  const parked = await cardPlace(page);
  expect(Math.abs((parked.d2Top ?? 0) - (held.d2Top ?? 0))).toBeLessThanOrEqual(2);

  await open();
  const focused = await page.evaluate(() => {
    const second = document.querySelectorAll("article.definition")[1] as HTMLElement;
    const button = second.querySelector(
      'button[aria-label="Endorse"]',
    ) as HTMLElement;
    if (!button) throw new Error("missing Endorse");
    scrollBy(0, button.getBoundingClientRect().top - 700);
    button.focus({ preventScroll: true });
    return {
      y: Math.round(scrollY),
      btnTop: Math.round(button.getBoundingClientRect().top),
    };
  });
  expect(focused.btnTop).toBeGreaterThan(640);
  expect(focused.btnTop).toBeLessThan(760);
  await turnPhone(page, focused.y);
  await expect(
    page.locator("article.definition").nth(1).getByRole("button", { name: "Endorse" }),
  ).toBeFocused();
});

/** A point in the first card's text that is not a link or a button. */
async function tapPlainText(page: Page) {
  await page.evaluate(() => {
    scrollTo(0, 0);
    const node = document.querySelector("article.definition .prose");
    if (!(node instanceof HTMLElement)) throw new Error("missing prose");
    const rect = node.getBoundingClientRect();
    let target: Element | null = null;
    let x = 0;
    let y = 0;
    for (let dy = 4; dy < rect.height && !target; dy += 6)
      for (let dx = 4; dx < Math.min(rect.width, 240) && !target; dx += 8) {
        const hit = document.elementFromPoint(rect.left + dx, rect.top + dy);
        if (!(hit instanceof Element) || !node.contains(hit)) continue;
        if (hit.closest("a, button, input, select, summary, textarea")) continue;
        target = hit;
        x = rect.left + dx;
        y = rect.top + dy;
      }
    if (!target) throw new Error("no plain text");
    if (y < 0 || y >= innerHeight) throw new Error("the plain text is off screen");
    const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 };
    target.dispatchEvent(
      new PointerEvent("pointerdown", { ...init, pointerId: 1, pointerType: "mouse" }),
    );
    target.dispatchEvent(new MouseEvent("click", init));
  });
}

test("a tap on plain text at the top holds nothing", async ({ page }) => {
  await armScrollCount(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/word/cukta?lang=en");
  await expect(page.locator("article.definition").first()).toBeVisible();
  await tapPlainText(page);
  expect(await scrollTop(page)).toBe(0);
  await turnPhone(page, 0);

  // A block above the text stands in for a late note. It arrives without a new press.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/word/cukta?lang=en");
  await expect(page.locator("article.definition").first()).toBeVisible();
  await page.evaluate(() => {
    scrollTo(0, 0);
    const node = document.querySelector("article.definition .prose");
    if (!(node instanceof HTMLElement)) throw new Error("missing prose");
    const rect = node.getBoundingClientRect();
    let target: Element | null = null;
    let x = 0;
    let y = 0;
    for (let dy = 4; dy < rect.height && !target; dy += 6)
      for (let dx = 4; dx < Math.min(rect.width, 240) && !target; dx += 8) {
        const hit = document.elementFromPoint(rect.left + dx, rect.top + dy);
        if (!(hit instanceof Element) || !node.contains(hit)) continue;
        if (hit.closest("a, button, input, select, summary, textarea")) continue;
        target = hit;
        x = rect.left + dx;
        y = rect.top + dy;
      }
    if (!target) throw new Error("no plain text");
    target.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
        button: 0,
        pointerId: 1,
        pointerType: "mouse",
      }),
    );
    const card = document.querySelector("article.definition");
    const host = card?.parentElement?.parentElement;
    if (!host?.classList.contains("word-scored"))
      throw new Error(host?.className || "no scored part");
    const spacer = document.createElement("div");
    spacer.style.height = "80px";
    host.prepend(spacer);
  });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null))),
      ),
  );
  expect(await scrollTop(page)).toBe(0);
});

test("slow headers show one reading message", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "holdtest" };
    return [
      make(97, 0, word, "en", { text: [["Held English"]] }),
      make(98, 1, word, "en", { text: [["Held second"]] }),
    ];
  });
  await serveWord(
    page,
    records,
    wordPatch(
      "holdtest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  let releaseHeaders = () => {};
  const headersHeld = new Promise<void>((resolve) => {
    releaseHeaders = resolve;
  });
  await page.route("**/api/v1/events/**", async (route) => {
    await headersHeld;
    return route.fallback();
  });
  await page.clock.install();
  await page.clock.pauseAt(Date.now() + 1000);
  try {
    await page.goto("/word/holdtest?lang=en");
    await expect(
      page.locator('.definition-list[data-headers="pending"]'),
    ).toBeAttached();
    const message = page.getByText("Reading definitions…");
    await expect(message).toBeHidden();
    await page.clock.runFor(150);
    await expect(message).toBeVisible();
    await expect(page.locator(".definition-list > [data-key]")).toHaveCount(0);
    await page.clock.runFor(1600);
    await expect(message).toBeVisible();
    await expect(page.locator(".definition-list > [data-key]")).toHaveCount(0);
    releaseHeaders();
    await expect(page.getByText("Held English", { exact: true })).toBeVisible();
    await expect(page.getByText("Reading definitions…")).toHaveCount(0);
  } finally {
    releaseHeaders();
  }
});

test("a change to All keeps a placeholder while the text is held", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "frasotest" };
    return [
      make(101, 0, word, "fr", { text: [["French one"]] }),
      make(102, 1, word, "fr", { text: [["French two"]] }),
    ];
  });
  const releaseBodies = await serveWord(
    page,
    records,
    wordPatch(
      "frasotest",
      records.map((record: any) => record.envelope.id),
    ),
    () => true,
  );
  let releaseHeaders = () => {};
  const headersHeld = new Promise<void>((resolve) => {
    releaseHeaders = resolve;
  });
  await page.route("**/api/v1/events/**", async (route) => {
    await headersHeld;
    return route.fallback();
  });
  try {
    await page.goto("/word/frasotest?lang=en");
    await expect(page.getByRole("heading", { name: "frasotest", level: 1 })).toBeVisible();
    await page.waitForTimeout(250);
    releaseHeaders();
    await expect(page.getByRole("link", { name: /^All/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    const pending = page.locator(".definition-list .definition[data-state='pending']");
    await expect(pending).toHaveCount(2);
    await expect(pending.first()).toHaveText("Loading…");
    await expect(page.getByText("French one", { exact: true })).toHaveCount(0);
    releaseBodies();
    await expect(page.getByText("French one", { exact: true })).toBeVisible();
    await expect(page.getByText("French two", { exact: true })).toBeVisible();
    await expect(pending).toHaveCount(0);
  } finally {
    releaseHeaders();
    releaseBodies();
  }
});

test("a retried text shows a placeholder while the body is held", async ({
  page,
}) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "retrytest" };
    return [make(103, 0, word, "en", { text: [["Retried English"]] })];
  });
  const hash = records[0].envelope.header.content.hash;
  let mode: "fail" | "hold" | "ok" = "fail";
  let releaseHold = () => {};
  let holdGate = Promise.resolve();
  await serveWord(
    page,
    records,
    wordPatch(
      "retrytest",
      records.map((record: any) => record.envelope.id),
    ),
  );
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (!url.includes(hash)) return route.fallback();
    if (mode === "hold") await holdGate;
    if (mode === "fail") {
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          message: "The body store failed.",
          code: "unavailable",
        }),
      });
    }
    return route.fallback();
  });
  try {
    await page.goto("/word/retrytest?lang=en");
    const slot = page.locator(".definition").filter({
      hasText: "Could not load this definition.",
    });
    await expect(slot).toBeVisible();
    mode = "hold";
    holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    await slot.getByRole("button", { name: "Retry reading" }).click();
    const pending = page.locator(".definition-list .definition[data-state='pending']");
    await expect(pending).toBeVisible();
    await expect(pending).toHaveText("Loading…");
    await expect(page.getByText("Could not load this definition.")).toHaveCount(0);
    mode = "ok";
    releaseHold();
    await expect(page.getByText("Retried English", { exact: true })).toBeVisible();
    await expect(pending).toHaveCount(0);
  } finally {
    mode = "ok";
    releaseHold();
  }
});

/** Four long cards, so a reader can scroll to the second or the last one. */
async function fourLongCards(page: Page) {
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    const line = "A full definition line for the card height. ";
    return [
      make(91, 0, word, "en", { text: [["First long"], [line.repeat(36)]] }),
      make(92, 1, word, "en", { text: [["Second long"], [line.repeat(8)]] }),
      make(93, 2, word, "en", { text: [["Third long"], [line.repeat(8)]] }),
      make(94, 3, word, "en", { text: [["Fourth long"], [line.repeat(36)]] }),
    ];
  });
  const ids = records.map((record: any) => record.envelope.id);
  await serveWord(page, records, wordPatch("brodatest", ids));
  return { records, ids };
}

/** The definition row that holds the focus, and the place of the page. */
const focusedKey = (page: Page) =>
  page.evaluate(
    () =>
      document.activeElement?.closest(".definition")?.getAttribute("data-key") ??
      null,
  );
const scrollPlace = (page: Page) => page.evaluate(() => Math.round(scrollY));

test("a retry below the first card keeps its row and its place", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const { records, ids } = await fourLongCards(page);
  let target = 1;
  let mode: "fail" | "hold" | "ok" = "fail";
  let releaseHold = () => {};
  let holdGate = Promise.resolve();
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (!url.includes(records[target].envelope.header.content.hash))
      return route.fallback();
    if (mode === "hold") await holdGate;
    if (mode === "fail")
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          message: "The body store failed.",
          code: "unavailable",
        }),
      });
    return route.fallback();
  });
  try {
    for (const index of [1, 3]) {
      for (const how of ["mouse", "keyboard"] as const) {
        target = index;
        mode = "fail";
        await page.goto("/word/brodatest?lang=en");
        await settledWord(page);
        const key = ids[index];
        const row = page.locator(`.definition-list > [data-key="${key}"]`);
        await expect(row).toHaveAttribute("data-state", "failed");
        // The last row has little content below it. Anchoring its top would
        // clamp the scroll, so anchor its bottom near the screen bottom.
        await row.evaluate((node, last) => {
          const rect = node.getBoundingClientRect();
          scrollBy(0, last ? rect.bottom - (innerHeight - 40) : rect.top - 120);
        }, index === 3);
        const before = await scrollPlace(page);
        expect(before).toBeGreaterThan(0);
        mode = "hold";
        holdGate = new Promise<void>((resolve) => (releaseHold = resolve));
        const retry = row.getByRole("button", { name: "Retry reading" });
        if (how === "mouse") await retry.click();
        else {
          await retry.evaluate((node) =>
            (node as HTMLElement).focus({ preventScroll: true }),
          );
          await page.keyboard.press("Enter");
        }
        await expect(row).toHaveAttribute("data-state", "pending");
        expect(await focusedKey(page), `${index} ${how} pending`).toBe(key);
        expect(
          Math.abs((await scrollPlace(page)) - before),
          `${index} ${how} pending`,
        ).toBeLessThanOrEqual(2);
        mode = "ok";
        releaseHold();
        await expect(row).toHaveAttribute("data-state", "ready");
        expect(await focusedKey(page), `${index} ${how} ready`).toBe(key);
        expect(
          Math.abs((await scrollPlace(page)) - before),
          `${index} ${how} ready`,
        ).toBeLessThanOrEqual(2);
      }
    }
  } finally {
    mode = "ok";
    releaseHold();
  }
});

test("a retry that fails again keeps its row and its place", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const { records, ids } = await fourLongCards(page);
  const hash = records[1].envelope.header.content.hash;
  let hold = false;
  let releaseHold = () => {};
  let holdGate = Promise.resolve();
  await page.route("**/api/v1/bodies/**", async (route) => {
    const url = decodeURIComponent(route.request().url());
    if (!url.includes(hash)) return route.fallback();
    if (hold) await holdGate;
    return route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        message: "The body store failed.",
        code: "unavailable",
      }),
    });
  });
  await page.goto("/word/brodatest?lang=en");
  await settledWord(page);
  const key = ids[1];
  const row = page.locator(`.definition-list > [data-key="${key}"]`);
  await expect(row).toHaveAttribute("data-state", "failed");
  await row.evaluate((node) =>
    scrollBy(0, node.getBoundingClientRect().top - 120),
  );
  const before = await scrollPlace(page);
  const retry = row.getByRole("button", { name: "Retry reading" });
  hold = true;
  holdGate = new Promise<void>((resolve) => (releaseHold = resolve));
  await retry.click();
  await expect(row).toHaveAttribute("data-state", "pending");
  expect(await focusedKey(page), "pending").toBe(key);
  expect(
    Math.abs((await scrollPlace(page)) - before),
    "pending",
  ).toBeLessThanOrEqual(2);
  releaseHold();
  await expect(retry).toBeEnabled();
  await expect(row).toHaveAttribute("data-state", "failed");
  await expect(row).toContainText("Could not load this definition.");
  expect(await focusedKey(page), "failed again").toBe(key);
  expect(
    Math.abs((await scrollPlace(page)) - before),
    "failed again",
  ).toBeLessThanOrEqual(2);
});

test("a retried claim keeps its row and its place", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const definitions = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    const line = "A full definition line for the card height. ";
    return [
      make(81, 0, word, "en", { text: [["Long English"], [line.repeat(40)]] }),
    ];
  });
  const claims = await build(page, claimRecord, (make) => {
    const word = { language: "jbo", spelling: "brodatest" };
    return [make(91, 0, word, "cku")];
  });
  const claim = claims[0].record;
  const hash = claim.envelope.header.content.hash;
  let mode: "fail" | "hold" | "ok" = "fail";
  let releaseHold = () => {};
  let holdGate = Promise.resolve();
  const onClaimRow = () =>
    page.evaluate(
      () => document.activeElement?.closest(".claim-source") !== null,
    );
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
    if (!url.includes(hash)) return route.fallback();
    if (mode === "hold") await holdGate;
    if (mode === "fail")
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          message: "The claim body failed.",
          code: "unavailable",
        }),
      });
    return route.fallback();
  });
  try {
    await page.goto("/word/brodatest?lang=en");
    const row = page.locator(".claim-source").first();
    await expect(row).toContainText("Could not load this claim.");
    // The row starts partly above the screen. A focus that scrolls would
    // pull it down; the button stays in view, so the click does not scroll.
    await row.evaluate((node) =>
      scrollBy(0, node.getBoundingClientRect().top + 20),
    );
    const before = await scrollPlace(page);
    expect(before).toBeGreaterThan(0);
    mode = "hold";
    holdGate = new Promise<void>((resolve) => (releaseHold = resolve));
    await row.getByRole("button", { name: "Retry reading" }).click();
    // While the retry is out the parked focus stays on this row, and the
    // page does not move.
    expect(await onClaimRow(), "held").toBe(true);
    expect(
      Math.abs((await scrollPlace(page)) - before),
      "held",
    ).toBeLessThanOrEqual(2);
    mode = "ok";
    releaseHold();
    await expect(page.locator(".rafsi-line a[href='/rafsi/cku']")).toBeVisible();
    expect(await onClaimRow(), "loaded").toBe(true);
    await expect(row).toBeInViewport();
  } finally {
    mode = "ok";
    releaseHold();
  }
});

/** Personal view, with the ranking base held until the test releases it. */
async function personalWithHeldBase(page: Page) {
  await page.goto("/trust");
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/ranking-base?*", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response }).catch(() => {});
  });
  return release;
}

/** The rafsi pair card, and the claim body route that can hold it. */
const pairCard = (page: Page) =>
  page.locator(".definition").filter({ has: page.locator(".claim-source") }).first();

async function holdClaimBody(page: Page) {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/bodies/**", async (route) => {
    const response = await route.fetch();
    const body = await response.json().catch(() => null);
    if (body && typeof body.rafsi === "string") await held;
    await route.fulfill({ response }).catch(() => {});
  });
  return release;
}

test("a late rafsi pair shows its reviewers in the personal view", async ({
  page,
}) => {
  // The claim body first, the personal scores after it.
  let release = await personalWithHeldBase(page);
  await page.goto("/word/cukta?lang=en");
  await expect(pairCard(page).locator(".judgment")).toBeVisible();
  await expect(pairCard(page).locator("details.judgment-details")).toHaveCount(0);
  release();
  await expect(
    page.locator("article.definition details.judgment-details").first(),
  ).toBeAttached();
  await expect(pairCard(page).locator("details.judgment-details")).toHaveCount(1);

  // The personal scores first, the claim body after them.
  await page.goto("/trust");
  const releaseClaim = await holdClaimBody(page);
  await page.goto("/word/cukta?lang=en");
  await expect(
    page.locator("article.definition details.judgment-details").first(),
  ).toBeAttached();
  releaseClaim();
  await expect(pairCard(page).locator(".judgment")).toBeVisible();
  await expect(pairCard(page).locator("details.judgment-details")).toHaveCount(1);
});

test("a retried claim shows its reviewers in the personal view", async ({
  page,
}) => {
  await page.goto("/trust");
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  let fail = true;
  await page.route("**/api/v1/bodies/**", async (route) => {
    const response = await route.fetch();
    const body = await response.json().catch(() => null);
    if (!fail || !body || typeof body.rafsi !== "string")
      return route.fulfill({ response }).catch(() => {});
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ message: "The claim body failed.", code: "unavailable" }),
    });
  });
  await page.goto("/word/cukta?lang=en");
  await expect(
    page.locator("article.definition details.judgment-details").first(),
  ).toBeAttached();
  const row = pairCard(page).locator(".claim-source").first();
  await expect(row).toContainText("Could not load this claim.");
  fail = false;
  await row.getByRole("button", { name: "Retry reading" }).click();
  await expect(pairCard(page).locator(".judgment")).toBeVisible();
  await expect(pairCard(page).locator("details.judgment-details")).toHaveCount(1);
});

test("a late rafsi pair states the reason when personal scores are unavailable", async ({
  page,
}) => {
  await page.goto("/trust");
  await page
    .getByRole("radio", { name: "Mine: site view + my choices" })
    .check();
  await expect(
    page.getByRole("link", { name: "Trust: personal view" }),
  ).toBeVisible();
  await page.route("**/api/v1/ranking-base?*", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ code: "resource_unavailable", message: "No live session." }),
    }),
  );
  const releaseClaim = await holdClaimBody(page);
  await page.goto("/word/cukta?lang=en");
  await expect(page.getByText(/^Personal scores are unavailable:/)).toBeVisible();
  releaseClaim();
  await expect(pairCard(page).locator(".judgment")).toBeVisible();
  const details = pairCard(page).locator("details.judgment-details");
  await expect(details).toHaveCount(1);
  await details.locator("summary").click();
  await expect(details).toContainText("personal view");
});

/** A lujvo whose compound names two other words, with one text held. */
async function compoundWord(page: Page) {
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "jbobautest" };
    return [
      make(81, 0, word, "en", { kind: "gismu", text: [["English gismu"]] }),
      make(82, 1, word, "fr", {
        kind: "lujvo",
        text: [["French lujvo"]],
        etymology: {
          text: [],
          formation: null,
          compound: {
            components: [
              { word: { language: "jbo", spelling: "valsi" }, definition: null, rafsi: "vla" },
              { word: { language: "jbo", spelling: "cukta" }, definition: null, rafsi: "cku" },
            ],
            morphology: { id: "https://jbovlacku.invalid/morphology/cll", version: "test" },
            scoring: { id: "https://jbovlacku.invalid/scoring/cll", version: "test" },
            score: 7917,
            notes: [],
          },
        },
      }),
    ];
  });
  return serveWord(
    page,
    records,
    wordPatch("jbobautest", records.map((record: any) => record.envelope.id)),
    (record) => record.body.language === "en",
  );
}

test("an arriving text keeps the focus on a related link and on a language tab", async ({
  page,
}) => {
  for (const target of ["related", "tab"] as const) {
    await page.goto("/");
    const release = await compoundWord(page);
    try {
      await page.goto("/word/jbobautest?lang=all");
      const related = page.locator(".related-words a");
      await expect(related.first()).toBeVisible();
      const focus =
        target === "related"
          ? related.last()
          : page.getByRole("link", { name: /^English/ });
      if (target === "related") {
        await related.first().focus();
        await page.keyboard.press("Tab");
      } else await focus.focus();
      await expect(focus).toBeFocused();
      // The placeholder of the held text arrives, then the text itself.
      await expect(page.locator(".definition[data-state='pending']")).toBeVisible();
      await expect(focus).toBeFocused();
      release();
      await expect(page.getByText("English gismu", { exact: true })).toBeVisible();
      await expect(focus).toBeFocused();
      if (target === "related")
        await expect(page.locator(".related-words")).toContainText("valsi");
    } finally {
      release();
    }
  }
});

test("an arriving text keeps the focus on a rafsi control", async ({ page }) => {
  await page.goto("/");
  let heldOnce = false;
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/api/v1/bodies/**", async (route) => {
    const response = await route.fetch();
    const body = await response.json().catch(() => null);
    if (!heldOnce && body && typeof body.rafsi !== "string") {
      heldOnce = true;
      await gate;
    }
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    await page.goto("/word/cukta?lang=en");
    const vote = pairCard(page).getByRole("button", { name: "Endorse" });
    await expect(vote).toBeVisible();
    await vote.focus();
    await expect(page.locator(".definition[data-state='pending']")).toBeVisible();
    await expect(vote).toBeFocused();
    release();
    await expect(page.locator(".definition[data-state='pending']")).toHaveCount(0);
    await expect(vote).toBeFocused();
  } finally {
    release();
  }
});

test("a slow text shows a placeholder on the first read", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "slowtest" };
    return [make(104, 0, word, "en", { text: [["Slow English"]] })];
  });
  const release = await serveWord(
    page,
    records,
    wordPatch(
      "slowtest",
      records.map((record: any) => record.envelope.id),
    ),
    () => true,
  );
  try {
    await page.goto("/word/slowtest?lang=en");
    await expect(page.getByRole("heading", { name: "slowtest", level: 1 })).toBeVisible();
    const pending = page.locator(".definition-list .definition[data-state='pending']");
    await expect(pending).toBeVisible();
    await expect(pending).toHaveText("Loading…");
    await expect(page.getByText("Slow English", { exact: true })).toHaveCount(0);
    release();
    await expect(page.getByText("Slow English", { exact: true })).toBeVisible();
    await expect(pending).toHaveCount(0);
  } finally {
    release();
  }
});

async function omitSiteRanking(page: Page, omit: (url: string) => boolean) {
  await page.route("**/api/v1/words/**", async (route) => {
    if (!omit(route.request().url())) return route.continue();
    const word = await (await route.fetch()).json();
    await route.fulfill({
      json: {
        ...word,
        ranking_failure: "resource_unavailable",
        calculation: null,
        scores: [],
        layers: [],
        unavailable_scores: [
          ...word.definitions,
          ...word.assignments.map((a: { id: string }) => a.id),
        ].sort(),
      },
    });
  });
}

const omission = "Ranking was not calculated.";

test("an omitted site ranking stays visible and the next visit asks again", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const counts = countReads(page);
  let omit = true;
  await omitSiteRanking(page, () => omit);
  await page.goto("/word/cukta?lang=en");
  const notice = page.getByText(omission, { exact: true });
  const first = page.locator("article.definition").first();
  await expect(first).toBeVisible();
  await expect(notice.first()).toBeVisible();
  await expect(page.locator(".judgment .score:not(.unavailable)")).toHaveCount(0);
  await expect(page.getByText("No judgments yet.")).toHaveCount(0);
  await settledWord(page);
  const links = page.locator("article.definition .byline a[href^='/definition/']");
  const order = await links.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("href")));
  const { cukta1, cukta2, cukta3, cuktaRev } = fixture().definitions;
  expect(order).toEqual(expect.arrayContaining(
    [cukta1, cukta2, cukta3, cuktaRev].map((id) => `/definition/${encodeURIComponent(id)}`),
  ));
  expect(order).toEqual([...order].sort());
  await expect(page.locator(".no-rank")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("word.png") });
  const details = first.locator(".judgment-details");
  await details.locator("summary").click();
  await expect(details.getByText(omission)).toBeVisible();
  await expect(details.getByText("No judgments yet.")).toHaveCount(0);
  const before = counts.word;
  await first.locator(".byline a[href^='/definition/']").first().click();
  await expect(page).toHaveURL(/\/definition\//);
  await expect(notice.first()).toBeVisible();
  await expect(first).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("definition.png") });
  omit = false;
  await page.goBack();
  await expect(page.locator(".judgment .score:not(.unavailable)").first()).toBeVisible();
  expect(counts.word).toBeGreaterThan(before);
  await expect(notice).toHaveCount(0);
});

test("an omitted site ranking leaves the short cache immediately", async ({ page }) => {
  await page.goto("/");
  let reads = 0;
  await omitSiteRanking(page, () => ++reads === 1);
  const scores = await page.evaluate(async (id) => {
    const { getWord } = await import(String("/src/data/api.ts"));
    const first = await getWord(id);
    const second = await getWord(id);
    return [first.scores.length, second.scores.length];
  }, fixture().words.cukta);
  expect(scores[0]).toBe(0);
  expect(scores[1]).toBeGreaterThan(0);
  // Even an empty word can have an omitted calculation and no unavailable IDs.
  reads = 0;
  await page.evaluate(async () => {
    const { getWord } = await import(String("/src/data/api.ts"));
    const empty = "jvw1:" + "0".repeat(64);
    await getWord(empty);
    await getWord(empty);
  });
  expect(reads).toBe(2);
});

test("an omitted site ranking on a reviewer request explains the missing details", async ({ page }) => {
  await omitSiteRanking(page, (url) => url.includes("reviewers=1"));
  await page.goto("/word/cukta?lang=en");
  await settledWord(page);
  const card = page.locator("article.definition").first();
  await card.getByText(/^\d+ reviewers?$/).click();
  await expect(card.getByText(omission)).toBeVisible();
  await expect(card.getByText("No judgments yet.")).toHaveCount(0);
});

test("an omitted site ranking leaves personal scores available", async ({ page }) => {
  await omitSiteRanking(page, () => true);
  await page.goto("/trust");
  await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  await page.goto("/word/cukta?lang=en");
  await expect(page.locator(".judgment .score:not(.unavailable)").first()).toBeVisible();
  await expect(page.getByText(omission)).toHaveCount(0);
});

for (const path of ["/search?q=book&lang=en", "/rafsi/cku"])
  test(`an omitted site ranking on ${path} gives no first choice`, async ({ page }) => {
    await omitSiteRanking(page, () => true);
    await page.goto(path);
    await expect(page.getByText(omission).first()).toBeVisible();
    await expect(page.getByText("See first")).toHaveCount(0);
    await expect(page.locator(".judgment .score:not(.unavailable)")).toHaveCount(0);
  });

test("an omitted site ranking needs no notice without candidates", async ({ page }) => {
  await serveWord(page, [], {
    word: null,
    definitions: [], statuses: [], rafsi: [], assignments: [],
    outside_retained_history: { definitions: [fixture().definitions.cukta1], rafsi: [] },
    ranking_failure: "resource_unavailable",
    calculation: null, scores: [], layers: [], unavailable_scores: [],
  });
  await page.goto("/word/cukta?lang=en");
  await expect(page.getByText("Records that do not count")).toBeVisible();
  await expect(page.getByText(omission)).toHaveCount(0);
});

test("an omitted site ranking with personal inputs is a complete read", async ({ page }) => {
  await page.goto("/");
  const counts = countReads(page);
  await omitSiteRanking(page, () => true);
  const missed = await page.evaluate(async (id) => {
    const { getWord, serverReadEvents } = await import(String("/src/data/api.ts"));
    let misses = 0;
    serverReadEvents.addEventListener("missed", () => misses++);
    await getWord(id, { inputs: true });
    await getWord(id, { inputs: true });
    return misses;
  }, fixture().words.cukta);
  expect([missed, counts.word]).toEqual([0, 1]);
});

test("missing ranking offers a view switch without promising scores", async ({ page }) => {
  await page.goto("/trust");
  await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  await serveWord(page, [], {
    ranking_failure: "resource_unavailable", ranking_inputs: null,
    calculation: null, scores: [], layers: [], unavailable_scores: [],
  });
  await page.goto("/word/cukta?lang=en");
  await settledWord(page);
  const site = page.getByRole("button", { name: "Use the site view" });
  await expect(site).toBeVisible();
  const details = page.locator(".definition-list .judgment-details").first();
  await details.locator("summary").click();
  await expect(details.getByRole("link", { name: "Open the Trust page" })).toHaveAttribute("href", "/trust");
  expect.soft(await details.innerText())
    .toContain("You can switch to the site view on the Trust page.");
  await site.click();
  await expect(page.getByText(omission, { exact: true })).toBeVisible();
  await expect(page.locator(".definition-list .score:not(.unavailable)")).toHaveCount(0);
});

test("missing ranking stays off excluded definitions and pairs without claims", async ({ page }) => {
  const fx = fixture();
  await page.route("**/api/v1/words/**", async (route) => {
    const word = await (await route.fetch()).json();
    await route.fulfill({ json: {
      ...word, word: null, definitions: [], statuses: [], assignments: [], rafsi: [],
      outside_retained_history: { definitions: word.definitions, rafsi: word.rafsi },
      ranking_failure: "resource_unavailable",
      calculation: null, scores: [], layers: [], unavailable_scores: [],
    } });
  });
  await page.goto(`/definition/${encodeURIComponent(fx.definitions.dunda1)}`);
  await expect(page.locator("article.definition")).toBeVisible();
  expect.soft(await page.getByText(omission).count()).toBe(0);
  const details = page.locator("article.definition .judgment-details").first();
  await details.locator("summary").click();
  await expect(details).toContainText("This definition has no rank.");
  await page.goto("/rafsi/cku");
  await expect(page.getByText("No claim in the selected view").first()).toBeVisible();
  expect(await page.getByText(omission).count()).toBe(0);
});

for (const omitted of [false, true]) {
  test(`score details explain records outside a ranking (omitted = ${omitted})`, async ({ page }) => {
    let pending = true;
    await page.route("**/api/v1/words/**", async (route) => {
      const word = await (await route.fetch()).json();
      await route.fulfill({ json: {
        ...word, definitions: [], statuses: [], assignments: [], rafsi: [],
        cutoff_pending: { definitions: pending ? word.definitions : [], rafsi: [] },
        scores: [], layers: [], unavailable_scores: [],
        ...(omitted ? { ranking_failure: "resource_unavailable", calculation: null } : {}),
      } });
    });
    const check = async (url: string, explanation: string) => {
      await page.goto(url);
      const details = page.locator(".judgment-details").first();
      await details.locator("summary").click();
      await expect(details).toContainText(explanation);
      await expect(details).not.toContainText(/Score unavailable|Ranking for this word is unavailable/);
    };
    const url = `/definition/${encodeURIComponent(fixture().definitions.dunda1)}`;
    await check(url, "The cutoff for this definition is still pending.");
    pending = false;
    await check(url, "This definition has no rank in this view and snapshot.");
    await check("/rafsi/cku", "No claim in the selected view.");
  });
}

test("exact conversion keeps ordinary reads unchanged", async ({ page }) => {
  const words: WordResponse[] = [];
  await page.route("**/api/v1/words/**", async (route) => {
    const response = await route.fetch();
    words.push(await response.json());
    await route.fulfill({ response });
  });
  for (const path of ["/word/cukta?lang=en", "/definition/" + fixture().definitions.cukta1]) {
    const counts = countReads(page);
    await page.goto(path);
    const wordPage = path.startsWith("/word");
    if (wordPage) await settledWord(page);
    await expect(page.locator("article.definition").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    // Both pages read each definition once. Only the word page reads the claims.
    const word = words.pop()!;
    const records = word.definitions.length + (wordPage
      ? word.assignments.reduce((total, pair) => total + pair.claims.length, 0)
      : 0);
    expect(counts).toEqual({ word: 1, event: records, body: records });
  }
});

for (const personal of [false,true]) {
  test(`exact conversion of an earlier revision, personal = ${personal}`, async ({ page }) => {
    if (personal) {
      await page.goto("/trust");
      await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
      await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
    }
    const id = fixture().definitions.cukta1;
    const scoreReads: URL[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.includes("/api/v1/words/") && url.searchParams.has("spelling"))
        scoreReads.push(url);
    });
    await page.goto("/definition/" + id);
    await page.getByText("Place conversions", { exact: true }).click();
    await page.getByRole("link", { name: "se cukta", exact: true }).click();
    await expect(page.locator("h1")).toHaveText("se cukta");
    expect(new URL(page.url()).searchParams.get("base")).toBe(id);
    await expect(page.locator("article .score:not(.unavailable)")).toBeVisible();
    await expect(page.getByRole("group", { name: "Your judgment on se cukta" })).toHaveCount(1);
    const target = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1)!);
    await expect(page.locator("article.definition")).toHaveAttribute("data-key", target);
    await page.locator(".judgment-details summary").click();
    await expect(page.locator(".judgment-details")).toContainText("Direct reviewers");
    expect(scoreReads.map(u => u.searchParams.get("spelling"))).toEqual(personal ? ["se cukta"] : []);
    await page.reload();
    await expect(page.getByRole("link", { name: "cukta", exact: true })).toHaveAttribute("href", "/definition/" + encodeURIComponent(id));
  });
}

test("exact conversion renders the reviewed klama text and its place mapping", async ({ page }) => {
  const {readFileSync} = await import("node:fs");
  const records = readFileSync(new URL("../../../packages/core/test/fixtures/place-conversions-reviewed/carriers.jsonl", import.meta.url), "utf8");
  const record = records.trim().split("\n").map(line => JSON.parse(line))
    .find(row => row.body.word.spelling === "klama");
  await openConversion(page, record, "se");
  await expect(page.locator(".prose").first()).toContainText("comes/goes to destination");
  await expect(page.locator(".place-strip > span").first()).toContainText("destination");
  await page.getByText("Places in detail", { exact: true }).click();
  await expect(page.locator("tbody tr").first()).toContainText("klama place 2");
  await expect(page.locator("tbody tr").nth(1)).toContainText("klama place 1");
});

async function openConversion(page: Page, record: any, conversion: string) {
  const base = record.envelope.id;
  await serveWord(page, [record], wordPatch(record.body.word.spelling, [base]));
  await page.route("**/api/v1/virtual-definitions/**", async route => {
    const url = new URL(route.request().url());
    const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
    const word = await (await page.request.get("/api/v1/words/" + fixture().words.cukta)).json();
    await route.fulfill({json:{
      id, descriptor:{base, conversion, rule:"place-conversion-v1"},
      snapshot:word.snapshot, view:word.view, status_version:word.status_version,
      base_body:record.envelope.header.content.hash,
      word:{language:"jbo",spelling:conversion + " " + record.body.word.spelling},
      status:{id,base,eligibility:"eligible",reasons:[],base_status:statusFixtures([base])[0]},
      score:zeroScore(id),calculation:word.calculation,
    }});
  });
  await page.goto("/definition/" + base);
  await page.getByText("Place conversions", { exact: true }).click();
  await page.getByRole("link", { name: conversion+" "+record.body.word.spelling, exact: true }).click();
  await expect(page.locator("article .score")).toBeVisible();
}

test("exact conversion of du keeps a gap and a literal number", async ({ page }) => {
  await page.goto("/");
  const record = await build(page, definitionRecord, make => make(74, 15,
    {language:"jbo",spelling:"du"}, "en", {
      text:[[1," equals ",3,". Literal 1."]], kind:"cmavo",
      frame:{role:"predicate",arity:{mode:"context"},places:[{index:1},{index:3}]},
    }));
  await openConversion(page, record, "te");
  await expect(page.locator("h1")).toHaveText("te du");
  await expect(page.locator(".prose").first()).toContainText("Literal 1.");
  await expect(page.locator(".place-strip [id]")).toHaveCount(2);
  await expect(page.locator(".place-strip [id]").last()).toHaveAttribute("id",/-3$/);
});

test("exact conversion distinguishes failed, withheld and missing bodies and unavailable views", async ({ page }) => {
  await page.goto("/definition/" + fixture().definitions.cukta1);
  await page.getByText("Place conversions", { exact: true }).click();
  const url = await page.getByRole("link", { name: "se cukta", exact: true }).getAttribute("href");
  await page.route("**/api/v1/bodies/**", route => route.fulfill({ json: {} }));
  await page.goto(url!);
  await expect(page.locator("main")).toContainText("We could not read this conversion.");
  await expect(page.locator("article.definition")).toHaveCount(0);
  await page.unroute("**/api/v1/bodies/**");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator("article.definition")).toBeVisible();
  for (const [status, code, message] of [
    [403,"withheld","This server withholds"],
    [404,"missing","The text of the base definition is missing."],
    [503,"resource_unavailable","We could not read this conversion."],
  ] as const) {
    await page.route("**/api/v1/bodies/**", route => route.fulfill({status,json:{code,message:"Unavailable"}}));
    await page.goto(url!);
    await expect(page.locator("main")).toContainText(message);
    await expect(page.locator("article.definition")).toHaveCount(0);
    await page.unroute("**/api/v1/bodies/**");
  }
  for (const status of [404, 422]) {
    await page.route("**/api/v1/virtual-definitions/**", route => route.fulfill({
      status, json: { code: "view_unavailable", message: "Requested view is unavailable." },
    }));
    await page.goto(url!);
    await expect(page.locator("main")).toContainText("Requested view is unavailable.");
    await page.unroute("**/api/v1/virtual-definitions/**");
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.locator("article.definition")).toBeVisible();
  }
});

test("a retired conversion shows its calculated score in both views", async ({ page, browserName }) => {
  const { startCore, Signatory, deliver } = await import("./retire-rig.ts");
  await startCore();
  const author = new Signatory();
  const word = { language: "jbo" as const, spelling: browserName === "chromium" ? "tavla" : "tavle" };
  const { wordId } = await import("../../../packages/core/src/index.ts");
  const base = author.sign({
    kind: "definition.publish", word: wordId(word), language: "en", parents: [], origin: "native",
  }, {
    word, language: "en", text: [[1, " talks to ", 2]],
    frame: { role: "predicate", arity: { mode: "fixed", count: 2 }, places: [{ index: 1 }, { index: 2 }] },
    classification: { kind: "gismu" }, license: { expression: "CC0-1.0" },
  });
  const id = base.envelope.id;
  await deliver(page, base, author.status(id, "deprecated"));
  const path = "/definition/" + id;
  await page.goto(path);
  await page.getByText("Place conversions", { exact: true }).click();
  const url = (await page.getByRole("link", { name: "se " + word.spelling, exact: true }).getAttribute("href"))!;
  const details = page.locator(".judgment-details");
  for (const personal of [false, true]) {
    if (personal) {
      await page.goto("/trust");
      await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
      await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
    }
    for (const target of [url, path, "/conversion/" + word.spelling + "/se"]) {
      await page.goto(target);
      if (target !== path) await expect(page.locator("main")).toContainText("The base definition is retired.");
      await expect(page.locator("article .score").first()).toHaveText("0");
      await details.locator("summary").click();
      await expect(details).toContainText("Direct reviewers");
      await expect(details).not.toContainText("No judgments yet.");
    }
    if (!personal) {
      await page.route("**/api/v1/virtual-definitions/**", async route => {
        const result = await (await route.fetch()).json();
        await route.fulfill({ json: { ...result, score: null, calculation: null } });
      });
      await page.goto(url);
      await expect(page.locator("article .score.unavailable")).toBeVisible();
      await details.locator("summary").click();
      await expect(details).toContainText("Score unavailable.");
      await page.unroute("**/api/v1/virtual-definitions/**");
    }
  }
});

test("exact conversion stays readable without automatic spelling recognition", async ({ page }) => {
  await page.goto("/");
  const record = await build(page, definitionRecord, make => make(75, 2,
    { language: "jbo", spelling: "se klama" }, "en", {
      text: [[1, " and ", 2, "."]],
      frame: { role: "predicate", arity: { mode: "context" }, places: [{ index: 1 }, { index: 2 }] },
    }));
  await openConversion(page, record, "se");
  const exact = page.url();
  await page.goto("/trust");
  await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  // The word route does not expand conversion chains.
  await page.route("**/api/v1/words/**", async route => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("spelling")).toBe("se se klama");
    const result = await (await route.fetch()).json();
    expect(result.virtuals).toEqual([]);
    await route.fulfill({ json: result });
  });
  await page.goto(exact);
  await expect(page.locator("main")).toContainText("Personal scores are unavailable for this conversion in this view and snapshot.");
  await page.locator(".judgment-details summary").click();
  await expect(page.locator(".judgment-details")).toContainText("Personal scores are unavailable for this conversion in this view and snapshot.");
  await expect(page.locator("article .prose")).toContainText("and");
  await expect(page.locator("article .score:not(.unavailable)")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

for (const personal of [false, true]) {
  test(`conversion group reads canonical spelling and alias, personal = ${personal}`, async ({ page }) => {
    if (personal) {
      await page.goto("/trust");
      await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
      await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
    }
    const counts = countReads(page);
    await page.goto("/word/cukta?lang=en");
    await settledWord(page);
    const before = { ...counts };
    await page.getByText("Place conversions", { exact: true }).click();
    const links = page.locator('#place-conversions a[href="/conversion/cukta/se?lang=en"]');
    await expect(links).toHaveCount(3);
    expect(counts).toEqual(before);
    await links.first().click();
    const cards = page.locator("article.definition");
    const books = cards.filter({ has: page.getByRole("group", { name: "Your judgment on se cukta" }) });
    for (const path of ["", "/word/se%20cukta", "/word/selcku"]) {
      // Another word can also claim cku. Read the exact layers for this alias.
      const alias = path === "/word/selcku" ? page.waitForResponse("**/api/v1/words/**") : null;
      if (path) await page.goto(path);
      await expect(page.locator(".rafsi-line")).toHaveCount(path === "/word/selcku" ? 1 : 0);
      await settledWord(page);
      const order = alias && (await (await alias).json()).layers.flat();
      await expect(cards.locator(".score:not(.unavailable)")).toHaveCount(order?.length ?? 3);
      if (order)
        expect(await cards.evaluateAll(nodes => nodes.map(n => n.dataset.key))).toEqual(order);
      else await expect(cards).toHaveCount(3);
      await expect(books).toHaveCount(3);
      await expect(page.locator("main")).not.toContainText("lists no definition");
      await expect(books.first()).toContainText("Derived from cukta");
      await expect(books.first().getByRole("link", { name: "se cukta" })).toHaveAttribute("href", "/conversion/cukta/se?lang=en");
      if (!path) {
        await page.locator('a[href="/conversion/cukta/se?lang=all"]').click();
        await expect(page).toHaveURL(/conversion\/cukta\/se\?lang=all/);
      }
    }
    const id = await books.first().getAttribute("data-key");
    await books.first().getByText("Permanent link").click();
    await expect(page.locator("article.definition")).toHaveAttribute("data-key", id!);
    await page.getByText("All definitions").click();
    await expect(cards).toHaveCount(3);
  });
}

test("conversion group retries missing base reads and keeps ordinary phrases plain", async ({ page }) => {
  await page.route("**/api/v1/bodies/**", route => route.abort());
  await page.goto("/word/se%20cukta");
  await expect(page.getByText("Could not load this conversion.")).toHaveCount(3);
  await page.unroute("**/api/v1/bodies/**");
  await page.getByText("Retry reading").first().click();
  await expect(page.locator("article.definition").first()).toBeVisible();
  await page.goto("/word/mi%20klama");
  await expect(page.locator("main")).toContainText("lists no definition");
  await expect(page.locator("main")).not.toContainText("conversion");
});

test("conversion group uses combined layers, language counts and separate stored actions", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, (make) => {
    const word = { language: "jbo", spelling: "selcku" };
    return [make(75, 1, word, "en", {}), make(76, 2, word, "fr", {})];
  });
  await serveWord(page, records, {});
  const ids = records.map((r: any) => r.envelope.id);
  let order: string[] = [];
  await page.route("**/api/v1/words/**", async route => {
    const w = await (await route.fetch()).json();
    const virtual = (w.virtuals ?? []).map((v: any) => v.id);
    order = [virtual[0], ids[0], ...virtual.slice(1)];
    await route.fulfill({ json: {
      ...w, ...wordPatch("selcku", [...ids].sort()),
      languages: { ...w.languages, [ids[0]]: "en", [ids[1]]: "fr" },
      layers: [[order[0]], order.slice(1), [ids[1]]],
      scores: [...w.scores, ...ids.map(zeroScore)],
    } });
  });
  await page.goto("/word/selcku?lang=en");
  await settledWord(page);
  const cards = page.locator("article.definition");
  await expect(cards.filter({ hasText: "Derived from cukta" })).toHaveCount(3);
  expect(await cards.evaluateAll(nodes => nodes.map(n => n.dataset.key))).toEqual(order);
  await expect(cards.nth(1)).toContainText("Written for selcku");
  await expect(cards.nth(1).getByRole("link", { name: /This definition/ })).toBeVisible();
  await expect(cards.first().getByRole("link", { name: /This definition/ })).toHaveCount(0);
  const all = page.locator('a[href="/word/selcku?lang=all"]');
  await expect(all).toContainText(String(order.length + 1));
  await expect(page.locator('a[href="/word/selcku?lang=fr"]')).toContainText("1");
  await all.click();
  await expect(cards).toHaveCount(order.length + 1);
  expect(await cards.evaluateAll(nodes => nodes.map(n => n.dataset.key))).toEqual([...order, ids[1]]);
});

async function baseWithPlaces(spelling: string) {
  const { Signatory } = await import("./retire-rig.ts");
  const { wordId } = await import("../../../packages/core/src/index.ts");
  const word = { language: "jbo" as const, spelling };
  const writer = new Signatory();
  const template = new Signatory().define(spelling, "Independent spelling.");
  return writer.sign({
    kind: "definition.publish", word: wordId(word), language: "en", parents: [], origin: "native",
  }, {
    ...(template.body as object), text: [[1, " contains ", 2, "."]],
    frame: { role: "predicate", arity: { mode: "fixed", count: 2 }, places: [{ index: 1 }, { index: 2 }] },
  });
}

test("conversion group honors existing judgments on real mixed answers in both views", async ({ page, browserName }) => {
  const { deliver, openInApp, signIn, Signatory, startCore } = await import("./retire-rig.ts");
  const { wordId } = await import("../../../packages/core/src/index.ts");
  await startCore();
  // Each browser has a separate group. A vote on an alias also changes
  // reviewer details for the same target on its exact page.
  const base = browserName === "chromium" ? "pilno" : "nelci";
  const spelling = "sel" + base;
  const stored = new Signatory().define(spelling, "An independent definition.");
  await deliver(page, stored, await baseWithPlaces(base), await baseWithPlaces(base));
  const id = wordId({ language: "jbo", spelling });
  const answer = await (await page.request.get(`/api/v1/words/${id}?spelling=${spelling}`)).json();
  const layer = answer.layers.find((group: string[]) => group.filter(id => id.startsWith("jvv1:")).length > 1);
  const target = layer.filter((id: string) => id.startsWith("jvv1:")).at(-1);
  const virtual = answer.virtuals.find((ref: any) => ref.id === target).descriptor;
  const reader = new Signatory();
  await deliver(page, reader.sign({ kind: "judgment.set", target, virtual, value: "bless" }));
  await signIn(page, reader, { myJudgmentsFirst: true });
  for (const personal of [false, true]) {
    if (personal) {
      await openInApp(page, "/trust");
      await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
      await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
    }
    await openInApp(page, "/word/" + spelling);
    await settledWord(page);
    const cards = page.locator("article.definition");
    await expect(cards.locator(".score:not(.unavailable)")).toHaveCount(3);
    await expect(page.locator('article[data-key^="jvv1:"]')).toHaveCount(2);
    await expect(page.locator(`article[data-key="${stored.envelope.id}"]`)).toContainText("Written for " + spelling);
    const first = page.locator('article[data-key^="jvv1:"]').first();
    await expect(first).toHaveAttribute("data-key", target);
    if (!personal) {
      const request = page.waitForRequest(r => new URL(r.url()).searchParams.has("reviewers"));
      await first.locator(".judgment-details summary").click();
      const url = new URL((await request).url());
      expect(url.searchParams.get("spelling")).toBe("se " + base);
      expect(decodeURIComponent(url.pathname)).toBe("/api/v1/words/" + wordId({ language: "jbo", spelling: "se " + base }));
    }
  }
});

test("conversion group keeps the exact spelling of each verified base", async ({ page, browserName }) => {
  const { deliver, startCore } = await import("./retire-rig.ts");
  await startCore();
  const spelling = browserName === "chromium" ? "Cukta" : "cukta.";
  const record = await baseWithPlaces(spelling);
  await deliver(page, record);
  await page.goto(`/word/${spelling}#place-conversions`);
  const path = `/conversion/${spelling}/se?lang=en`;
  await page.locator(`#place-conversions a[href="${path}"]`).click();
  await settledWord(page);
  const card = page.locator("article.definition").filter({ hasText: "contains" });
  await expect(card.getByRole("link", { name: spelling, exact: true })).toHaveAttribute(
    "href", "/definition/" + encodeURIComponent(record.envelope.id),
  );
  await expect(card.getByText("se " + spelling, { exact: true })).toHaveAttribute("href", path);
  await expect(page.locator('article a[href="/conversion/cukta/se?lang=en"]')).toHaveCount(3);
  await expect(page.getByText(/This view lists no conversion/)).toHaveCount(0);
});

test("context belongs in details after numbered places and in an empty strip", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, make => [[], [{ index: 1 }]].map((places, i) =>
    make(71 + i, i, { language: "jbo", spelling: "du" }, "en", {
      frame: { role: "predicate", arity: { mode: "context" }, places },
    })));
  await serveWord(page, records, wordPatch("du", records.map((r: any) => r.envelope.id).sort()));
  await page.goto("/word/du");
  await settledWord(page);
  for (const [i, record] of records.entries()) {
    const card = page.locator(`article[data-key="${record.envelope.id}"]`);
    if (i) await expect(card.locator(".place-strip")).not.toContainText("context");
    else await expect(card.locator(".place-strip")).toHaveText("places depend on context");
    await card.getByText("Places in detail").click();
    await expect(card).toContainText("Frame: predicate, depends on context.");
  }
});

test("a language that contradicts a signed header gives a reason instead of a card", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, make => [
    make(87, 1, { language: "jbo", spelling: "brodatest" }, "fr", { text: [["French only"]] }),
  ]);
  const id = records[0].envelope.id;
  await serveWord(page, records, wordPatch("brodatest", [id], { languages: { [id]: "en" } }));
  await page.goto("/word/brodatest?lang=en");
  await expect(page.getByText(/disagree about its language/)).toBeVisible();
  await expect(page.getByText("French only")).toHaveCount(0);
});

test("exact conversion keeps a heading and keyboard focus across loading, unavailable states and retry", async ({ page }) => {
  await page.goto("/definition/" + fixture().definitions.cukta1);
  await page.getByText("Place conversions", { exact: true }).click();
  const seLink = page.getByRole("link", { name: "se cukta", exact: true });
  const exactUrl = (await seLink.getAttribute("href"))!;

  // Loading state (held request) has a heading immediately.
  let seenHeld!: () => void;
  const heldSeen = new Promise<void>((r) => (seenHeld = r));
  let releaseHeld!: () => void;
  const held = new Promise<void>((r) => (releaseHeld = r));
  await page.route("**/api/v1/virtual-definitions/**", async (route) => {
    seenHeld();
    await held;
    await route.continue().catch(() => {});
  });
  try {
    await seLink.focus();
    await page.keyboard.press("Enter");
    await heldSeen;
    await expect(page.locator("main h1")).toHaveText("Place conversion");
    releaseHeld();
    await expect(page.locator("main h1")).toHaveText("se cukta");
  } finally {
    releaseHeld();
    await page.unroute("**/api/v1/virtual-definitions/**");
  }

  // Invalid link has a heading.
  await page.goto("/virtual-definition/jvv1:bad?base=bad&conversion=se&rule=place-conversion-v1");
  await expect(page.locator("main h1")).toHaveText("Place conversion unavailable");

  // Conflicted base via keyboard Enter focuses the heading instead of document.body.
  await page.goto("/definition/" + fixture().definitions.cukta1);
  await page.getByText("Place conversions", { exact: true }).click();
  await page.route("**/api/v1/virtual-definitions/**", async (route) => {
    const result = await (await route.fetch()).json();
    result.status.eligibility = "unavailable";
    result.status.reasons = ["conflicted"];
    result.score = result.calculation = null;
    await route.fulfill({ json: result });
  });
  await page.getByRole("link", { name: "se cukta", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toContainText("in conflict");
  await expect(page.locator("main h1")).toHaveText("Place conversion unavailable");
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("H1");
  await page.unroute("**/api/v1/virtual-definitions/**");

  // Failed read / offline and keyboard Enter on "Try again" keep focus on the heading.
  await page.route("**/api/v1/virtual-definitions/**", (route) =>
    route.abort("internetdisconnected"),
  );
  await page.goto(exactUrl);
  await expect(page.locator("main h1")).toHaveText("Place conversion unavailable");
  const retryButton = page.getByRole("button", { name: "Try again" });
  await retryButton.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("main h1")).toHaveText("Place conversion unavailable");
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe("H1");
  await page.unroute("**/api/v1/virtual-definitions/**");
});

test("place conversions and converted cards isolate author glosses and text in bdi", async ({ page }) => {
  await page.goto("/");
  const rtlGloss = "\u0648\u062c\u0647\u0629\u202eRTL";
  const senseText = "dir\u0007bell";
  const record = await build(page, definitionRecord, make => make(76, 3,
    { language: "jbo", spelling: "klama" }, "en", {
      text: [[1, " goes to ", 2, "."]],
      frame: {
        role: "predicate",
        arity: { mode: "variadic", minimum: 2 },
        tail: { from: 3, description: [["extra\u202etail"]], type_hints: [] },
        places: [
          { index: 1, glosses: [{ language: "en", text: "goer", sense: null }] },
          {
            index: 2,
            glosses: [{ language: "ar", text: "\u0648\u062c\u0647\u0629\u202eRTL", sense: "dir\u0007bell" }],
            defaults: [{ kind: "suggested", value: { format: "prose", language: "ar", text: "def\u202eRTL" }, condition: [], explanation: [] }],
          },
        ],
      },
    }));
  await openConversion(page, record, "se");
  // Check card glosses, place strip, and Places in detail on the exact conversion page.
  await expect(page.locator(".glosses bdi[lang='ar']")).toHaveText([rtlGloss, senseText]);
  await expect(page.locator(".place-strip bdi[lang='ar']")).toHaveText(rtlGloss);
  await expect(page.locator(".place-strip bdi[lang='en']")).toHaveText(["goer", "extra\u202etail"]);
  await page.getByText("Places in detail", { exact: true }).click();
  await expect(page.locator(".places-table bdi[lang='ar']")).toHaveText([rtlGloss, senseText, "def\u202eRTL"]);

  // Return to base definition and check "Place conversions" disclosure uses the same isolation.
  await page.getByRole("link", { name: "klama", exact: true }).click();
  await page.getByText("Place conversions", { exact: true }).click();
  const convRow = page.locator(".word-head details .body p").first();
  await expect(convRow.locator("bdi[lang='ar']")).toHaveText([rtlGloss, senseText]);
  await page.goto("/word/klama?lang=en");
  await settledWord(page);
  await page.locator("#place-conversions summary").click();
  await expect(page.locator("#place-conversions bdi[lang=ar]")).toHaveText([rtlGloss, senseText]);
});

test("the repeated-place note reads as running text on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const record = await build(page, definitionRecord, (make) =>
    make(77, 4, { language: "jbo", spelling: "simxu" }, "en", {
      text: [[1, " and ", 2, " act together."]],
      frame: {
        role: "predicate",
        arity: { mode: "variadic", minimum: 2 },
        places: [{ index: 1 }, { index: 2 }],
        tail: {
          from: 3,
          description: [["further members who take part in each round of the shared group activity"]],
          type_hints: [],
        },
      },
    }),
  );
  await openConversion(page, record, "se");
  const note = page.locator(".place-strip > .meta");
  const expected =
    "places 3 and on: further members who take part in each round of the shared group activity";
  await expect(note).toBeVisible();
  expect(await note.textContent()).toBe(expected);
  const { copied, lineOffset } = await note.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const copied = selection.toString();
    selection.removeAllRanges();

    const prefix = element.firstElementChild!.firstChild!;
    const description = element.querySelector("bdi")!.firstChild!;
    const colon = prefix.textContent!.indexOf(":");
    range.setStart(prefix, colon);
    range.setEnd(prefix, colon + 1);
    const colonTop = range.getBoundingClientRect().top;
    range.setStart(description, 0);
    range.setEnd(description, "further".length);
    return { copied, lineOffset: Math.abs(range.getBoundingClientRect().top - colonTop) };
  });
  expect.soft(copied).toBe(expected);
  expect(lineOffset).toBeLessThan(1);
});

test("exact conversion aligns site omission notice and personal failure details and retry with definition page", async ({ page }) => {
  await page.goto("/definition/" + fixture().definitions.cukta1);
  await page.getByText("Place conversions", { exact: true }).click();
  const exactUrl = (await page.getByRole("link", { name: "se cukta", exact: true }).getAttribute("href"))!;

  // 1. Site view: calculation null without ranking_failure does not claim Ranking was not calculated.
  await page.route("**/api/v1/virtual-definitions/**", async (route) => {
    const result = await (await route.fetch()).json();
    result.calculation = null;
    result.score = null;
    delete result.ranking_failure;
    await route.fulfill({ json: result });
  });
  await page.goto(exactUrl);
  await expect(page.locator("main")).not.toContainText("Ranking was not calculated.");
  await page.locator(".judgment-details summary").click();
  await expect(page.locator(".judgment-details")).toContainText("Score unavailable. No numeric score is assumed.");
  await page.unroute("**/api/v1/virtual-definitions/**");

  // 2. Site view: ranking_failure on an outdated snapshot says Ranking was not calculated and offers Update this page.
  await page.route("**/api/v1/virtual-definitions/**", async (route) => {
    const result = await (await route.fetch()).json();
    result.calculation = null;
    result.score = null;
    result.ranking_failure = "resource_unavailable";
    await route.fulfill({ json: result });
  });
  await page.route("**/api/v1/manifest", async (route) => {
    const result = await (await route.fetch()).json();
    result.snapshot = "sha256:" + "a".repeat(64);
    await route.fulfill({ json: result });
  });
  await page.goto(exactUrl);
  await expect(page.locator("main")).toContainText("Ranking was not calculated.");
  await expect(page.locator(".shell-notices")).toContainText("Update this page");
  await page.unroute("**/api/v1/virtual-definitions/**");
  await page.unroute("**/api/v1/manifest");

  // 3. Personal view: failed word read shows reason and keeps Score details, and Try again asks again.
  await page.goto("/trust");
  await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  let wordCalls = 0;
  await page.route("**/api/v1/words/**", async (route) => {
    wordCalls++;
    if (wordCalls === 1) {
      await route.fulfill({ status: 503, json: { code: "resource_unavailable", message: "Busy" } });
      return;
    }
    await route.continue();
  });
  await page.goto(exactUrl);
  await expect(page.locator("main")).toContainText("The word did not load.");
  await expect(page.locator(".judgment-details")).toHaveCount(1);
  await page.locator(".judgment-details summary").click();
  await expect(page.locator(".judgment-details")).toContainText("The word did not load.");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator("article .score:not(.unavailable)")).toBeVisible();
  expect(wordCalls).toBe(2);
  await page.unroute("**/api/v1/words/**");
});

test("incomplete definitions say they have no rank in this view and snapshot", async ({
  page,
}) => {
  await page.goto("/");
  const built = await page.evaluate(async (path) => {
    const core = await import(path);
    await core.initializeCore();
    const hex = () =>
      [...crypto.getRandomValues(new Uint8Array(16))]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    const word = { language: "jbo", spelling: "dunda" };
    const action = {
      kind: "definition.publish",
      word: core.wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    };
    const makeBody = (text: string) => ({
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
        url: null,
        attribution: "Disposable fixture",
      },
      legacy: null,
    });
    const key1 = crypto.getRandomValues(new Uint8Array(32));
    const key2 = crypto.getRandomValues(new Uint8Array(32));
    const missingBody = core.createEvent(
      key1,
      [],
      hex(),
      action,
      makeBody(`Missing body ${hex()}`),
    );
    const prior = core.createEvent(
      key2,
      [],
      hex(),
      action,
      makeBody(`Missing predecessor prior ${hex()}`),
    );
    const missingPrevious = core.createEvent(
      key2,
      [prior.envelope.id],
      hex(),
      action,
      makeBody(`Missing predecessor child ${hex()}`),
    );
    return {
      missingBody: { envelope: missingBody.envelope, body: null },
      missingPrevious,
    };
  }, corePath);

  const cases = [
    { record: built.missingBody, reason: "body_unavailable" },
    { record: built.missingPrevious, reason: "own_history_pending" },
  ];
  for (const { record, reason } of cases) {
    const posted = await page.request.post("/api/v1/events", { data: record });
    expect(posted.ok()).toBe(true);
    await expect
      .poll(async () => {
        const res = await page.request.get(
          `/api/v1/receipts/${encodeURIComponent(record.envelope.id)}`,
        );
        if (!res.ok()) return null;
        const r = await res.json();
        return typeof r.snapshot === "string" &&
          Array.isArray(r.reasons) &&
          !r.reasons.includes("index_lag") &&
          !r.reasons.includes("evaluation_pending")
          ? r.reasons
          : null;
      })
      .toContain(reason);
  }

  let baseRequests = 0;
  let releaseBase!: () => void;
  const heldBase = new Promise<void>((resolve) => (releaseBase = resolve));
  await page.route("**/api/v1/ranking-base*", async (route) => {
    baseRequests++;
    await heldBase;
    await route.continue().catch(() => {});
  });

  try {
    for (const mode of ["site", "personal"] as const) {
      if (mode === "personal") {
        await page.goto("/trust");
        await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
        await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
      }
      for (const { record } of cases) {
        await page.goto(`/definition/${encodeURIComponent(record.envelope.id)}`);
        const details = page.locator(".judgment-details").first();
        await details.locator("summary").click();
        await expect(details).toContainText(
          "This definition has no rank in this view and snapshot.",
        );
        await expect(details).not.toContainText("This view did not select");
        await expect(
          page
            .locator("main")
            .getByText(
              /Personal scores are not ready|Ranking was not calculated|Retry/,
            ),
        ).toHaveCount(0);
      }
    }
    expect(baseRequests).toBe(0);
  } finally {
    releaseBase();
  }
});

test("a pinned reviewer read that comes back empty after a newer snapshot explains the omission", async ({
  page,
}) => {
  let oldSnapshot = "";
  const reviewerUrls: string[] = [];
  let seenPinned!: () => void;
  const pinnedSeen = new Promise<void>((resolve) => (seenPinned = resolve));
  let releasePinned!: () => void;
  const pinnedHeld = new Promise<void>((resolve) => (releasePinned = resolve));
  let pinnedResponse: { status: number; scores: unknown[]; failure: unknown } | null = null;

  await page.route("**/api/v1/words/**", async (route) => {
    const url = route.request().url();
    if (url.includes("reviewers=1")) {
      reviewerUrls.push(url);
      if (reviewerUrls.length === 1) {
        seenPinned();
        await pinnedHeld;
        const response = await route.fetch();
        const json = await response.json();
        pinnedResponse = {
          status: response.status(),
          scores: json.scores,
          failure: json.ranking_failure,
        };
        await route.fulfill({ response, json });
        return;
      }
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const json = await response.json();
    if (!oldSnapshot && typeof json.snapshot === "string")
      oldSnapshot = json.snapshot;
    await route.fulfill({ response, json });
  });

  try {
    await page.goto("/word/cukta?lang=en");
    await settledWord(page);
    expect(oldSnapshot).toMatch(/^sha256:/);
    const card = page.locator(
      `article.definition[data-key="${fixture().definitions.cukta1}"]`,
    );
    const details = card.locator(".judgment-details");
    const summary = details.locator("summary");
    const beforeSummary = await summary.innerText();
    expect(beforeSummary).toMatch(/^\d+ reviewers?$/);

    await summary.click();
    await pinnedSeen;
    expect(reviewerUrls).toHaveLength(1);
    expect(new URL(reviewerUrls[0]).searchParams.get("snapshot")).toBe(
      oldSnapshot,
    );

    const advance = await page.evaluate(async (path) => {
      const core = await import(path);
      await core.initializeCore();
      const hex = (bytes: number) =>
        [...crypto.getRandomValues(new Uint8Array(bytes))]
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      return core.createEvent(
        crypto.getRandomValues(new Uint8Array(32)),
        [],
        hex(16),
        { kind: "judgment.set", target: `jve1:${hex(32)}`, value: "bless" },
        null,
      );
    }, corePath);
    const posted = await page.request.post("/api/v1/events", { data: advance });
    expect(posted.ok()).toBe(true);
    await expect
      .poll(async () => {
        const res = await page.request.get("/api/v1/manifest");
        if (!res.ok()) return "";
        return (await res.json()).snapshot ?? "";
      })
      .not.toBe(oldSnapshot);

    releasePinned();
    await expect(details).toContainText(
      "Reviewer details are unavailable for this result.",
    );
    expect(pinnedResponse).toEqual({ status: 200, scores: [], failure: undefined });
    await expect(details).not.toContainText(
      "This server does not supply reviewer details.",
    );
    await expect(details).not.toContainText(omission);
    await expect(summary).toHaveText(beforeSummary);
    await expect(details.locator("dl")).toBeVisible();
    expect(reviewerUrls).toHaveLength(1);
  } finally {
    releasePinned();
  }
});

test("a late definition keeps focus on the conversion link already shown", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, make =>
    [0, 1].map(index => make(71 + index, index, { language: "jbo", spelling: "cukta" }, "en", {
      text: [[1, " contains ", 2, ". Example " + index]],
      frame: { role: "predicate", arity: { mode: "fixed", count: 2 }, places: [{ index: 1 }, { index: 2 }] },
    })),
  );
  const ids = records.map((record: any) => record.envelope.id);
  const release = await serveWord(page, records, wordPatch("cukta", ids), record => record.envelope.id === ids[1]);
  try {
    await page.goto("/word/cukta");
    const conversions = page.locator("#place-conversions");
    await conversions.locator("summary").click();
    const links = conversions.getByRole("link", { name: "se cukta", exact: true });
    await expect(links).toHaveCount(1);
    await links.first().focus();
    release();
    await expect(links).toHaveCount(2);
    await expect(links.first()).toBeFocused();
  } finally {
    release();
  }
});

test("reopening Place conversions shows the earlier row that arrived while closed", async ({ page }) => {
  await page.goto("/");
  const records = await build(page, definitionRecord, make =>
    [0, 1].map(index => make(71 + index, index, { language: "jbo", spelling: "cukta" }, "en", {
      text: [[1, " contains ", 2, ". Example " + index]],
      frame: { role: "predicate", arity: { mode: "fixed", count: 2 }, places: [{ index: 1 }, { index: 2 }] },
    })),
  );
  const ids = records.map((record: any) => record.envelope.id);
  const release = await serveWord(page, records, wordPatch("cukta", ids), record => record.envelope.id === ids[0]);
  try {
    await page.goto("/word/cukta");
    const conversions = page.locator("#place-conversions");
    await conversions.locator("summary").click();
    const links = conversions.getByRole("link", { name: "se cukta", exact: true });
    await expect(links).toHaveCount(1);
    const summary = conversions.locator("summary");
    const baseLinks = conversions.locator('a[href^="/definition/"]');
    await expect(baseLinks.first()).toHaveAttribute("href", "/definition/" + encodeURIComponent(ids[1]));
    await summary.press("Enter");
    await expect(links).toHaveCount(0);
    release();
    await settledWord(page);
    await summary.press("Enter");
    await expect(links).toHaveCount(2);
    expect(await baseLinks.evaluateAll(nodes => nodes.map(node => node.getAttribute("href"))))
      .toEqual(ids.map((id: string) => "/definition/" + encodeURIComponent(id)));
  } finally {
    release();
  }
});
