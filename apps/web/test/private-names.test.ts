/** Saved names of private choices. No request asks for a name because of one. */
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  acceptFirstSignature,
  corePath,
  createIdentity,
  fingerprintText,
  fixture,
  openWord,
} from "./helpers.ts";
import type { Overlay } from "../src/data/store.ts";

const all = { kind: "*", word: "*", language: "*" } as const;
const rafsiOnly = { ...all, kind: "rafsi" } as const;
/** Noon, so the local date is the same in the time zones of test hosts. */
const day = (date: string) => `${date}T12:00:00.000Z`;
const status = (page: Page) => page.locator("#app > [role=status]");
const personPath = (key: string) => `/identity/${encodeURIComponent(key)}`;
const short = (key: string) => `${key.slice(8, 12)}…${key.slice(-4)}`;
function newKey() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const point = publicKey.export({ format: "jwk" }).x!;
  return `ed25519:${Buffer.from(point, "base64url").toString("hex")}`;
}
/** The server answers with these profile names. A test can change them. */
async function serveNames(page: Page, names: Record<string, string>) {
  await page.route("**/api/v1/identities/*", async (route) => {
    const key = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/").at(-1)!,
    );
    if (!names[key]) return route.continue();
    const response = await route.fetch();
    const json = await response.json();
    json.profile = {
      state: "known",
      claims: [
        {
          event: `jve1:${"a".repeat(64)}`,
          issuer: key,
          body_hash: null,
          body: { name: names[key], bio: [], links: [] },
          body_status: "present",
        },
      ],
      claims_count: 1,
      claims_complete: true,
    };
    await route.fulfill({ response, json });
  });
}
/** The API requests of the page from now on, as decoded paths. */
function requests(page: Page) {
  const paths: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/v1/"))
      paths.push(decodeURIComponent(url.pathname + url.search));
  });
  return {
    all: paths,
    about: (key: string) => paths.filter((path) => path.includes(key)),
    clear: () => (paths.length = 0),
  };
}
const overlay = (page: Page): Promise<Overlay> =>
  page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    return new LocalStore().overlay();
  });
async function setOverlay(page: Page, value: Partial<Overlay>) {
  await page.evaluate(async (value) => {
    const { LocalStore, emptyOverlay } = await import(
      String("/src/data/store.ts")
    );
    await new LocalStore().setOverlay({ ...emptyOverlay(), ...value });
  }, value);
}
async function openPanel(page: Page, mode: "Trust" | "Ignore") {
  await page.getByRole("button", { name: `${mode} their judgments` }).click();
  return page.getByRole("region", { name: new RegExp(`^${mode}\\b`) });
}
/** Saves a choice with "Just for me" on the open identity page. */
async function choose(page: Page, mode: "Trust" | "Ignore", kind = "*") {
  const panel = await openPanel(page, mode);
  if (kind !== "*") {
    await panel
      .getByRole("button", { name: "limit by language, word, or rafsi" })
      .click();
    await panel.getByLabel("Kind").selectOption(kind);
  }
  await panel.getByRole("button", { name: mode, exact: true }).click();
  await expect(status(page)).toContainText(
    `Saved as a private ${mode === "Trust" ? "rule" : "block"}`,
  );
  // The status can be from an earlier choice. The panel closes after the save.
  await expect(panel).toHaveCount(0);
}
/** Signs a public Trust on the open identity page. */
async function signTrust(page: Page) {
  const panel = await openPanel(page, "Trust");
  await panel.getByRole("radio", { name: /Publicly/ }).check();
  await button(panel, "Trust").click();
  await button(page.getByRole("dialog"), "Trust").click();
}
/** Opens the Trust page and waits for its last part. */
async function openTrust(page: Page) {
  await page.goto("/trust");
  await expect(
    page.getByText("Settings and history", { exact: true }),
  ).toBeVisible();
}
/** Opens an identity page inside the app, so that the key stays unlocked. */
const visit = (page: Page, key: string) =>
  page.evaluate(
    async (path) => (await import(String("/src/app/router.ts"))).navigate(path),
    personPath(key),
  );
const openPerson = async (page: Page, key: string) => {
  await visit(page, key);
  await expect(
    page.getByText("No signed records from this key are retained"),
  ).toBeVisible();
};
const rows = (page: Page, key: string, kind = "private") =>
  page
    .locator("main .row")
    .filter({ has: page.locator(`a[href="${personPath(key)}"]`) })
    .filter({ has: page.locator(".k", { hasText: new RegExp(`^${kind}$`) }) });
const button = (scope: Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });
const saved = (name: string, key: string) => `${name} (${short(key)})`;
const today = () => {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
};
/** Time for a request that the page would send late. */
const settle = (page: Page) => page.waitForTimeout(300);

for (const mode of ["Trust", "Ignore"] as const) {
  test(`a private ${mode} keeps the name on screen without a request`, async ({
    page,
  }) => {
    const key = newKey();
    await serveNames(page, { [key]: "Alice" });
    await createIdentity(page);
    await openPerson(page, key);
    const sent = requests(page);
    const before = Date.now();
    await choose(page, mode);
    await settle(page);
    expect(sent.all).toEqual([]);
    const { trust, blocked } = await overlay(page);
    const entries = mode === "Trust" ? trust : blocked;
    expect(entries).toHaveLength(1);
    expect(trust.length + blocked.length).toBe(1);
    expect(entries[0].saved_name!.name).toBe("Alice");
    const at = Date.parse(entries[0].saved_name!.at);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    await openTrust(page);
    await expect(rows(page, key).locator("a")).toHaveText(saved("Alice", key));
    await expect(rows(page, key).locator("a bdi")).toHaveText("Alice");
    await expect(rows(page, key)).toContainText(`name saved ${today()} ·`);
  });

  test(`a private ${mode} on a page without a name shows the fingerprint, and its actions work`, async ({
    page,
  }) => {
    const key = newKey();
    await createIdentity(page);
    await openPerson(page, key);
    await choose(page, mode);
    const { trust, blocked } = await overlay(page);
    expect([...trust, ...blocked]).toHaveLength(1);
    expect(Object.keys([...trust, ...blocked][0])).not.toContain("saved_name");
    // Stay in this document, so that the key stays unlocked.
    await page.getByRole("link", { name: /^Trust:/ }).click();
    const row = rows(page, key);
    await expect(row.locator("a")).toHaveText(short(key));
    await expect(row).not.toContainText("name saved");
    await button(row, "Make public").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(
      `Subject: ${short(key)} · ${fingerprintText(key)}`,
    );
    await button(
      dialog,
      mode === "Trust" ? "Trust" : "Ignore publicly",
    ).click();
    await acceptFirstSignature(page);
    await expect(rows(page, key, "public")).toHaveCount(1);
    await expect(row).toHaveCount(1);
    await button(row, "Remove").click();
    await expect(row).toHaveCount(0);
    await expect(rows(page, key, "public")).toHaveCount(1);
  });
}

test("the Trust page asks for no name of a private choice, and Make public and Remove send no request", async ({
  page,
}) => {
  const { identity } = await createIdentity(page);
  const [named, plain, ignored, hidden, foreign, damaged] = Array.from(
    { length: 6 },
    newKey,
  );
  const keys = [named, plain, ignored, hidden, foreign, damaged];
  await serveNames(
    page,
    Object.fromEntries(keys.map((key) => [key, "Current name"])),
  );
  const name = { name: "Saved name", at: day("2026-01-02") };
  const rule = { scope: all, value: "heed", weight: null } as const;
  await setOverlay(page, {
    trust: [
      { ...rule, issuer: identity, subject: named, saved_name: name },
      { ...rule, issuer: identity, subject: plain },
      { ...rule, issuer: newKey(), subject: foreign, saved_name: name },
      {
        ...rule,
        issuer: identity,
        subject: damaged,
        saved_name: { name: "Bad", at: "no date" },
      },
      { ...rule, issuer: identity, subject: identity },
    ],
    blocked: [
      { identity: ignored, scope: all, saved_name: name },
      { identity: hidden, scope: all },
    ],
  });
  const sent = requests(page);
  await openTrust(page);
  await settle(page);
  for (const key of keys) expect(sent.about(key)).toEqual([]);
  for (const key of [named, ignored, foreign]) {
    await expect(rows(page, key).locator("a")).toHaveText(
      saved("Saved name", key),
    );
    await expect(rows(page, key)).toContainText("name saved 2026-01-02 ·");
  }
  for (const key of [plain, hidden, damaged]) {
    await expect(rows(page, key).locator("a")).toHaveText(short(key));
    await expect(rows(page, key)).not.toContainText("name saved");
  }
  await expect(rows(page, identity).locator("a")).toHaveText("you");
  await expect(
    page.getByText("A private row shows the name that this browser saved"),
  ).toHaveCount(1);

  sent.clear();
  for (const key of [named, plain, ignored, hidden]) {
    const label = await rows(page, key).locator("a").textContent();
    await button(rows(page, key), "Make public").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(
      `Subject: ${label} · ${fingerprintText(key)}`,
    );
    await settle(page);
    await button(dialog, "Cancel").click();
    await expect(dialog).toHaveCount(0);
  }
  for (const key of keys) {
    await button(rows(page, key), "Remove").click();
    await expect(rows(page, key)).toHaveCount(0);
  }
  await button(rows(page, identity), "Remove").click();
  await expect(
    page.getByText("A private row shows the name that this browser saved"),
  ).toHaveCount(0);
  await settle(page);
  expect(sent.all).toEqual([]);
});

test("Remove of a private rule does not repeat failed requests about a public rule", async ({
  page,
}) => {
  const [open, secret] = [newKey(), newKey()];
  const { identity } = await createIdentity(page);
  await visit(page, open);
  await signTrust(page);
  await acceptFirstSignature(page);
  await expect(status(page)).toContainText("Signed.");
  await setOverlay(page, {
    trust: [
      {
        issuer: identity,
        subject: secret,
        scope: all,
        value: "heed",
        weight: null,
      },
    ],
  });
  // The browser has no saved answer to whom the public key belongs.
  await page.evaluate(async (key) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().delete("meta", key);
  }, `own-trust-actors:${identity}`);
  await page.route("**/api/v1/identities/*", (route) =>
    route.fulfill({ status: 503, json: { message: "Temporary failure." } }),
  );
  await openTrust(page);
  const sent = requests(page);
  await button(rows(page, secret), "Remove").click();
  await expect(rows(page, secret)).toHaveCount(0);
  await expect(rows(page, open, "public")).toHaveCount(1);
  await settle(page);
  expect(sent.all).toEqual([]);
});

test("a saved name does not follow a new public name until the reader saves the choice again", async ({
  page,
}) => {
  const key = newKey();
  const names = { [key]: "Old name" };
  await serveNames(page, names);
  await createIdentity(page);
  await visit(page, key);
  await choose(page, "Trust");
  await signTrust(page);
  await acceptFirstSignature(page);
  await expect(status(page)).toContainText("Signed.");
  const { trust } = await overlay(page);
  trust[0].saved_name!.at = day("2026-01-02");
  await setOverlay(page, { trust });

  names[key] = "New name";
  await openTrust(page);
  const row = rows(page, key);
  await expect(rows(page, key, "public").locator("a")).toHaveText("New name");
  await expect(row.locator("a")).toHaveText(saved("Old name", key));
  await expect(row).toContainText("name saved 2026-01-02 ·");
  // The browser now holds the new public name. A later draw keeps the old one.
  await page.getByRole("link", { name: "jbovlacku" }).first().click();
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await expect(rows(page, key, "public")).toHaveCount(1);
  await expect(row.locator("a")).toHaveText(saved("Old name", key));

  await row.locator("a").click();
  await expect(page.locator("main h1")).toHaveText("New name");
  await choose(page, "Trust");
  expect((await overlay(page)).trust).toHaveLength(1);
  await openTrust(page);
  await expect(row.locator("a")).toHaveText(saved("New name", key));
  await expect(row).toContainText(`name saved ${today()} ·`);
});

test("Remove deletes the name with its choice, and the export holds the names", async ({
  page,
}) => {
  const key = newKey();
  await serveNames(page, { [key]: "Alice" });
  await createIdentity(page);
  await openPerson(page, key);
  await choose(page, "Trust");
  await choose(page, "Trust", "rafsi");
  await page.goto("/preferences");
  const download = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "Export private trust preferences" })
    .click();
  const file = JSON.parse(
    await readFile(await (await download).path(), "utf8"),
  ) as Overlay;
  expect(file).toEqual(await overlay(page));
  expect(file.trust.map((rule) => rule.saved_name?.name)).toEqual([
    "Alice",
    "Alice",
  ]);
  await openTrust(page);
  const row = rows(page, key);
  await expect(row).toHaveCount(2);
  await button(row.first(), "Remove").click();
  await expect(row).toHaveCount(1);
  await expect(row.locator("a")).toHaveText(saved("Alice", key));
  await button(row, "Remove").click();
  await expect(row).toHaveCount(0);
  expect(JSON.stringify(await overlay(page))).not.toContain("Alice");
});

for (const control of ["link", "Make public", "Remove"])
  test(`a choice saved again in another tab keeps the focus on its ${control}`, async ({
    page,
    context,
  }) => {
    const [key, other] = [newKey(), newKey()];
    const { identity } = await createIdentity(page);
    const rule = (subject: string) => ({
      issuer: identity,
      subject,
      scope: all,
      value: "heed" as const,
      weight: null,
    });
    await setOverlay(page, {
      trust: [
        {
          ...rule(key),
          saved_name: { name: "Old name", at: day("2026-01-02") },
        },
        rule(other),
      ],
    });
    await openTrust(page);
    const second = await context.newPage();
    await second.goto("/");
    await serveNames(second, { [key]: "New name" });
    await openPerson(second, key);
    await choose(second, "Trust");
    await second.close();
    const row = rows(page, key);
    await expect(row.locator("a")).toHaveText(saved("Old name", key));
    const node = control === "link" ? row.locator("a") : button(row, control);
    const element = (await node.elementHandle())!;
    // Another row leaves. The page then reads the choices again.
    await rows(page, other)
      .getByRole("button", { name: "Remove" })
      .evaluate((remove: HTMLElement) => remove.click());
    await node.focus();
    await expect(rows(page, other)).toHaveCount(0);
    await expect(row.locator("a")).toHaveText(saved("New name", key));
    await expect(row).toContainText(`name saved ${today()} ·`);
    expect(
      await element.evaluate((node) => node === document.activeElement),
    ).toBe(true);
    if (control === "Make public") {
      await element.click();
      await expect(page.getByRole("dialog")).toContainText(
        `Subject: ${saved("New name", key)} · `,
      );
    } else if (control === "Remove") {
      await element.click();
      await expect(row).toHaveCount(0);
    } else {
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL((url) => url.pathname === personPath(key));
    }
  });

test("the personal score details show saved names and ask for none of the trusting people", async ({
  page,
  browser,
}) => {
  const f = fixture();
  const { rootA, rootB, curator, author } = f.identities;
  // This person endorses the third meaning and trusts its author.
  const other = await browser.newContext();
  let both: string;
  try {
    const page = await other.newPage();
    both = (await createIdentity(page)).identity;
    await openWord(page, "cukta");
    await page
      .locator(`article.definition[data-key="${f.definitions.cukta3}"]`)
      .getByRole("button", { name: "Endorse", exact: true })
      .first()
      .click();
    await acceptFirstSignature(page, "Sign endorsement");
    await expect(status(page)).toHaveText("Your endorsement is published.");
    await visit(page, author);
    await signTrust(page);
    await expect(status(page)).toContainText("Signed. Others can build on it.");
  } finally {
    await other.close();
  }
  await serveNames(page, { [both]: "New name", [curator]: "Curator" });
  const { identity } = await createIdentity(page);
  const rule = (subject: string, scope: Overlay["trust"][0]["scope"]) => ({
    issuer: identity,
    subject,
    scope,
    value: "heed" as const,
    weight: null,
  });
  const choices = [
    {
      ...rule(rootA, all),
      saved_name: { name: "Older", at: day("2026-01-02") },
    },
    {
      ...rule(rootA, rafsiOnly),
      saved_name: { name: "Newer", at: day("2026-01-03") },
    },
    {
      ...rule(both, all),
      saved_name: { name: "Old name", at: day("2026-01-02") },
    },
  ];
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({ viewMode: "personal" });
  });
  const block = (id: string) =>
    page.locator(`article.definition[data-key="${id}"]`);
  const scores = () =>
    page
      .locator("article.definition .score")
      .evaluateAll((nodes) => nodes.map((n) => n.getAttribute("aria-label")));
  const open = async () => {
    await page.goto("/word/cukta");
    await expect(block(f.definitions.cukta1).locator(".score")).toHaveAttribute(
      "aria-label",
      /in your personal view$/,
    );
  };
  const source = page.locator("details.word-source p").first();
  // An entry from before saved names ranks the same as one with a name.
  await setOverlay(page, {
    trust: choices.map(({ saved_name: _, ...entry }) => entry),
  });
  await open();
  const [ranked, digest] = [await scores(), await source.textContent()];
  expect(digest).toMatch(/overlay [0-9a-f]{12}/);
  await setOverlay(page, { trust: choices });
  const sent = requests(page);
  await open();
  expect(await scores()).toEqual(ranked);
  expect(await source.textContent()).toBe(digest);

  const table = async (id: string) => {
    await block(id).locator("details.judgment-details > summary").click();
    return block(id).getByRole("region", { name: "Reviewers" });
  };
  const note = (id: string) =>
    block(id).getByText(
      "In the “trusted by” lists, a name with a fingerprint in parentheses is a name that this browser saved with one of your private choices. It can be old.",
    );
  const cell = (scope: Locator, reviewer: string, column: number) =>
    scope
      .getByRole("row")
      .filter({
        has: page.locator(`td:first-child a[href="${personPath(reviewer)}"]`),
      })
      .locator("td")
      .nth(column);
  const link = (scope: Locator, key: string) =>
    scope.locator(`a[href="${personPath(key)}"]`);
  const first = await table(f.definitions.cukta1);
  // The lists hold the reader's private trust, so the text calls none public.
  await expect(block(f.definitions.cukta1)).toContainText(
    "The “trusted by” lists come from the trust rules that this calculation uses.",
  );
  const third = await table(f.definitions.cukta3);
  await expect(link(cell(first, curator, 1), rootA)).toHaveCount(1);
  await expect(link(cell(third, author, 1), both)).toHaveCount(1);
  await settle(page);
  for (const key of [rootA, rootB, identity])
    expect(sent.about(`/identities/${key}`)).toEqual([]);
  await expect(cell(first, curator, 0)).toContainText("Curator endorses");
  await expect(link(cell(first, curator, 1), rootA)).toHaveText(
    saved("Newer", rootA),
  );
  await expect(link(cell(first, curator, 1), rootB)).toHaveText(short(rootB));
  await expect(note(f.definitions.cukta1)).toHaveCount(1);
  await expect(link(cell(third, both, 0), both)).toHaveText("New name");
  await expect(link(cell(third, author, 1), both)).toHaveText(
    saved("Old name", both),
  );
  await expect(link(cell(third, both, 1), identity)).toHaveText("you");
  // The listed reviewers are public, so their names are looked up.
  for (const key of [curator, both])
    expect(sent.about(`/identities/${key}`)).not.toEqual([]);
  // Without a saved name in the table, the line about such names is absent.
  await setOverlay(page, { trust: [rule(both, all)] });
  await open();
  await expect(
    link(cell(await table(f.definitions.cukta3), author, 1), both),
  ).toHaveText(short(both));
  await expect(note(f.definitions.cukta3)).toHaveCount(0);

  // The site view names public trust, so it still looks the names up.
  await setOverlay(page, { trust: choices });
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({ viewMode: "site" });
  });
  await page.goto("/word/cukta");
  sent.clear();
  await expect(
    link(cell(await table(f.definitions.cukta1), curator, 1), rootA),
  ).toHaveText(short(rootA));
  await expect.poll(() => sent.about(`/identities/${rootA}`)).toHaveLength(1);
});

test("a saved name is text in its own bdi element, and a new key takes the name with its rule", async ({
  page,
}) => {
  await page.goto("/");
  const names = [
    "\u202eecila",
    "Dana\u2069\u202e",
    "\u200b",
    "<b>Bob</b> &amp;",
  ];
  const result = await page.evaluate(
    async ({ names, corePath }) => {
      await (await import(corePath)).initializeCore();
      const { savedIdentityLink } = await import(
        String("/src/components/saved-name.ts")
      );
      const { LocalStore, emptyOverlay } = await import(
        String("/src/data/store.ts")
      );
      const { createKey } = await import(String("/src/data/keys.ts"));
      const key = (digit: string) => `ed25519:${digit.repeat(64)}`;
      const drawn = names.map((name) => {
        const link = savedIdentityLink(key("b"), key("a"), { name, at: "" });
        return {
          parts: [...link.children].map((node) => node.tagName),
          inner: link.querySelector("bdi")!.childElementCount,
          name: link.querySelector("bdi")!.textContent,
          text: link.textContent,
        };
      });
      const store = new LocalStore(`private-names-${crypto.randomUUID()}`);
      const { backup } = await createKey("test passphrase with spaces");
      const scope = { kind: "*", word: "*", language: "*" };
      const rule = (issuer: string, subject: string, name: string) => ({
        issuer,
        subject,
        scope,
        value: "heed",
        weight: null,
        saved_name: { name, at: "2026-01-02T12:00:00.000Z" },
      });
      await store.setOverlay({
        ...emptyOverlay(),
        trust: [
          rule("local", key("1"), "Moved"),
          rule("local", key("2"), "Dropped"),
          rule(backup.identity, key("2"), "Kept"),
        ],
      });
      await store.installIdentity(backup);
      const { trust } = await store.overlay();
      (await store.database).close();
      indexedDB.deleteDatabase(store.name);
      return { drawn, trust, identity: backup.identity };
    },
    { names, corePath },
  );
  const fingerprint = "bbbb…bbbb";
  expect(result.drawn).toEqual(
    names.map((name) => ({
      parts: ["BDI", "SPAN"],
      inner: 0,
      name,
      text: `${name} (${fingerprint})`,
    })),
  );
  expect(
    result.trust.map((rule: Overlay["trust"][0]) => [
      rule.issuer,
      rule.saved_name?.name,
    ]),
  ).toEqual([
    [result.identity, "Moved"],
    [result.identity, "Kept"],
  ]);
});

/** Where the characters of a saved name and its fingerprint are on screen. */
const look = (scope: Locator, key: string) =>
  scope
    .locator(`a[href="${personPath(key)}"]`)
    .first()
    .evaluate((anchor) => {
      const boxes = (node: Node) =>
        [...node.textContent!].reduce<{ at: number; boxes: DOMRect[] }>(
          ({ at, boxes }, character) => {
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + character.length);
            const box = range.getBoundingClientRect();
            if (character.trim() && box.width) boxes.push(box);
            return { at: at + character.length, boxes };
          },
          { at: 0, boxes: [] },
        ).boxes;
      const name = boxes(anchor.querySelector("bdi")!.firstChild!);
      const print = boxes(anchor.lastElementChild!.firstChild!);
      const right = Math.max(...name.map((box) => box.right));
      const below = Math.max(...name.map((box) => box.bottom));
      return {
        characters: print.length,
        oneLine: print.every((box) => Math.abs(box.top - print[0].top) < 2),
        inOrder: print.every((box, i) => !i || box.left > print[i - 1].left),
        apart: print[0].left - right >= 2 || print[0].top >= below - 2,
      };
    });
/** All parts of "(ab12…cd34)" are in order on one line, after the name. */
const intact = { characters: 11, oneLine: true, inOrder: true, apart: true };

test("a saved name and its fingerprint are apart, and the fingerprint is whole, on a narrow screen", async ({
  page,
}) => {
  const f = fixture();
  await page.setViewportSize({ width: 360, height: 800 });
  const { identity } = await createIdentity(page);
  const names = [
    "Alice",
    "Maria del Carmen Fernandez Rui",
    "The Working Group For The Names Of Plants And Animals In The Dictionary Of Today",
    "Dana\u2069\u202e",
  ];
  expect(names.map((name) => name.length)).toEqual([5, 30, 80, 6]);
  const entry = (subject: string, name: string) => ({
    issuer: identity,
    subject,
    scope: all,
    value: "heed" as const,
    weight: null,
    saved_name: { name, at: day("2026-01-02") },
  });
  const trusted = names.map((name) => ({ name, key: newKey() }));
  const ignored = names.map((name) => ({ name, key: newKey() }));
  await setOverlay(page, {
    trust: trusted.map(({ key, name }) => entry(key, name)),
    blocked: ignored.map(({ key, name }) => ({
      identity: key,
      scope: all,
      saved_name: entry(key, name).saved_name,
    })),
  });
  await openTrust(page);
  for (const { name, key } of [...trusted, ...ignored]) {
    expect(await look(rows(page, key), key), `row of ${name}`).toEqual(intact);
    await button(rows(page, key), "Make public").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    expect(await look(dialog, key), `preview of ${name}`).toEqual(intact);
    await button(dialog, "Cancel").click();
    await expect(dialog).toHaveCount(0);
  }
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({ viewMode: "personal" });
  });
  const { rootA, rootB } = f.identities;
  for (const [a, b] of [names.slice(0, 2), names.slice(2)]) {
    await setOverlay(page, { trust: [entry(rootA, a), entry(rootB, b)] });
    await page.goto("/word/cukta");
    const block = page.locator(
      `article.definition[data-key="${f.definitions.cukta1}"]`,
    );
    await expect(block.locator(".score")).toHaveAttribute(
      "aria-label",
      /in your personal view$/,
    );
    await block.locator("details.judgment-details > summary").click();
    const table = block.getByRole("region", { name: "Reviewers" });
    await expect(
      table.locator(`a[href="${personPath(rootB)}"]`).first(),
    ).toBeVisible();
    expect(await look(table, rootA), `trusted by ${a}`).toEqual(intact);
    expect(await look(table, rootB), `trusted by ${b}`).toEqual(intact);
  }
  // One trusting person gives the narrowest list, because the public name of
  // the reviewer takes the rest of the table.
  await serveNames(page, { [f.identities.curator]: "Alexandra Montgomery" });
  await page.setViewportSize({ width: 280, height: 800 });
  await setOverlay(page, {
    trust: [entry(rootA, "Alice")],
    root_changes: [{ identity: rootB, q: null }],
    blocked: [{ identity: rootB, scope: all }],
  });
  await page.goto("/word/cukta");
  const block = page.locator(
    `article.definition[data-key="${f.definitions.cukta1}"]`,
  );
  await expect(block.locator(".score")).toHaveAttribute(
    "aria-label",
    /in your personal view$/,
  );
  await block.locator("details.judgment-details > summary").click();
  const table = block.getByRole("region", { name: "Reviewers" });
  await expect(table).toContainText("Alexandra Montgomery");
  expect(await look(table, rootA), "trusted by Alice alone").toEqual(intact);
});

for (const mode of ["Trust", "Ignore"] as const)
  test(`a private ${mode} row that gets its first saved name shows it apart from the fingerprint`, async ({
    page,
    context,
  }) => {
    const [key, other] = [newKey(), newKey()];
    const { identity } = await createIdentity(page);
    const rule = (subject: string) => ({
      issuer: identity,
      subject,
      scope: all,
      value: "heed" as const,
      weight: null,
    });
    await setOverlay(
      page,
      mode === "Trust"
        ? { trust: [rule(key), rule(other)] }
        : {
            trust: [rule(other)],
            blocked: [{ identity: key, scope: all }],
          },
    );
    await openTrust(page);
    const second = await context.newPage();
    await second.goto("/");
    await serveNames(second, { [key]: "New name" });
    await openPerson(second, key);
    await choose(second, mode);
    await second.close();
    const row = rows(page, key);
    await expect(row.locator("a")).toHaveText(short(key));
    // Another row leaves. The page then reads the choices again.
    await button(rows(page, other), "Remove").click();
    await expect(row.locator("a")).toHaveText(saved("New name", key));
    expect(await look(row, key)).toEqual(intact);
    // The preview takes the person from the row.
    await button(row, "Make public").click();
    expect(await look(page.getByRole("dialog"), key)).toEqual(intact);
  });

const again = "Open the Trust page again to read the rule.";
const boundsRule =
  "In the calculation profile of the signed view in use, simple-routes-bounds-v1:";
/** The "Make public" preview of the private row. The press sends no request. */
async function previewOf(page: Page, key: string, sent: { all: string[] }) {
  const before = sent.all.length;
  await button(rows(page, key), "Make public").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Your public refusal to heed.");
  const shown = (await dialog.textContent())!;
  await button(dialog, "Cancel").click();
  await expect(dialog).toHaveCount(0);
  await settle(page);
  expect(sent.all.slice(before)).toEqual([]);
  return shown;
}
/** Opens the Trust page again with the link in the footer. */
async function openAgain(page: Page) {
  const old = (await page.locator("main .row").first().elementHandle())!;
  await page.getByRole("link", { name: /^Trust:/ }).click();
  await expect.poll(() => old.evaluate((node) => node.isConnected)).toBe(false);
  await expect(
    page.getByText("Settings and history", { exact: true }),
  ).toBeVisible();
}

test("the preview gives no rule of a view that another tab replaced", async ({
  page,
  context,
}) => {
  const f = fixture();
  const key = newKey();
  await createIdentity(page);
  await setOverlay(page, { blocked: [{ identity: key, scope: all }] });
  await openTrust(page);
  const sent = requests(page);
  expect(await previewOf(page, key, sent)).toContain(boundsRule);
  const second = await context.newPage();
  await openTrust(second);
  const chosen = second.getByText("You chose this view by its event ID.");
  await second.getByLabel("Signed view event ID").fill(f.views.shun);
  await button(second.locator("main"), "Use this view").click();
  await expect(chosen).toBeVisible();
  await expect.poll(() => chosenView(page)).toBe(f.views.shun);
  const old = await previewOf(page, key, sent);
  expect(old).toContain(
    `its route rule is unavailable: You chose another signed view after this page opened. ${again}`,
  );
  expect(old).not.toContain("simple-routes");
  await openAgain(page);
  expect(await previewOf(page, key, sent)).toContain(
    "In the calculation profile of the signed view in use, simple-routes-shun-v1:",
  );
  // Back to the server's view, in the other tab.
  await button(second.locator("main"), "Back to the server's view").click();
  await expect(chosen).toHaveCount(0);
  await expect.poll(() => chosenView(page)).toBeNull();
  const back = await previewOf(page, key, sent);
  expect(back).toContain(again);
  expect(back).not.toContain("simple-routes");
});

/** The signed view that this tab knows as the choice of the reader. */
const chosenView = (page: Page): Promise<string | null> =>
  page.evaluate(async () =>
    (await import(String("/src/data/api.ts"))).getPreferredView(),
  );
const shunRule =
  "In the calculation profile of the signed view in use, simple-routes-shun-v1:";
for (const slow of ["the manifest is", "the manifest and the view record are"])
  test(`the preview gives the rule of the view in use when the choice changes while ${slow} slow`, async ({
    page,
    context,
  }) => {
    const f = fixture();
    const key = newKey();
    // A reader with a key reads their history before the rows appear.
    await page.goto("/");
    await setOverlay(page, { blocked: [{ identity: key, scope: all }] });
    const second = await context.newPage();
    await openTrust(second);
    const choose = async (view: string | null) => {
      if (view) {
        await second.getByLabel("Signed view event ID").fill(view);
        await button(second.locator("main"), "Use this view").click();
      } else
        await button(
          second.locator("main"),
          "Back to the server's view",
        ).click();
      await expect.poll(() => chosenView(page)).toBe(view);
    };
    const hold = async (pattern: string) => {
      let release = () => {};
      let waits = false;
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route(pattern, async (route) => {
        waits = true;
        await held;
        await route.continue();
      });
      return {
        release,
        reached: () => expect.poll(() => waits).toBe(true),
      };
    };
    const manifest = await hold("**/api/v1/manifest*");
    const record = slow.includes("record")
      ? await hold(`**/api/v1/events/${encodeURIComponent(f.views.shun)}*`)
      : null;
    const sent = requests(page);
    await page.goto("/trust");
    await expect(rows(page, key)).toHaveCount(1);
    await manifest.reached();
    expect(await chosenView(page)).toBeNull();
    // The load reads the choice after the manifest, so it loads this view.
    await choose(f.views.shun);
    manifest.release();
    const loaded = page.getByText("Settings and history", { exact: true });
    if (record) {
      await record.reached();
      await choose(null);
      record.release();
      await expect(loaded).toBeVisible();
    } else {
      await expect(loaded).toBeVisible();
      expect(await previewOf(page, key, sent)).toContain(shunRule);
      await choose(null);
    }
    const old = await previewOf(page, key, sent);
    expect(old).toContain(again);
    expect(old).not.toContain("simple-routes");
    // The page has this view again, so it can give the rule.
    await choose(f.views.shun);
    expect(await previewOf(page, key, sent)).toContain(shunRule);
    await choose(null);
    await openAgain(page);
    expect(await previewOf(page, key, sent)).toContain(boundsRule);
    // The server's view is the view in use, by its event ID and without it.
    await choose(f.view);
    expect(await previewOf(page, key, sent)).toContain(boundsRule);
    await openAgain(page);
    await choose(null);
    expect(await previewOf(page, key, sent)).toContain(boundsRule);
  });

for (const cause of ["a failed request", "no connection"])
  test(`the preview after ${cause} says how to read the rule`, async ({
    page,
    context,
  }) => {
    const f = fixture();
    const key = newKey();
    await createIdentity(page);
    await setOverlay(page, { blocked: [{ identity: key, scope: all }] });
    const sent = requests(page);
    const record = `**/api/v1/events/${encodeURIComponent(f.view)}*`;
    if (cause === "no connection") {
      // The test server sends the code of a page only while it is online.
      await openTrust(page);
      await previewOf(page, key, sent);
      await page.getByRole("link", { name: "jbovlacku" }).first().click();
      await expect(rows(page, key)).toHaveCount(0);
      await context.setOffline(true);
      await page.getByRole("link", { name: /^Trust:/ }).click();
    } else {
      // The browser keeps a view that it read, so the first read must fail.
      await page.route(record, (route) =>
        route.fulfill({ status: 503, json: { message: "Temporary failure" } }),
      );
      await page.goto("/trust");
    }
    await expect(rows(page, key)).toHaveCount(1);
    await settle(page);
    const reason =
      cause === "no connection"
        ? "No connection to the server."
        : "Temporary failure.";
    const text = `The signed view in use did not load, so its route rule is unavailable: ${reason} Open the Trust page again to retry.`;
    expect(await previewOf(page, key, sent)).toContain(text);
    if (cause === "no connection") await context.setOffline(false);
    else await page.unroute(record);
    expect(await previewOf(page, key, sent)).toContain(text);
    await openAgain(page);
    expect(await previewOf(page, key, sent)).toContain(boundsRule);
  });
