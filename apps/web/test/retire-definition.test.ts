import { readFile } from "node:fs/promises";
import { expect, test, type Page, type Route } from "@playwright/test";
import { acceptFirstSignature, fixture, hold } from "./helpers.ts";
import {
  action,
  actionsOf,
  card,
  choose,
  definitionPath,
  deliver,
  openInApp,
  own,
  ownRead,
  posts,
  publishOne,
  saved,
  settled,
  sheet,
  signIn,
  Signatory,
  startCore,
  unlock,
  wordAnswer,
} from "./retire-rig.ts";

const RETIRED = "Retired";
const INACTIVE =
  "This definition is retired. Its judgments stay on record but do not count toward its score.";
const CONFLICT =
  "The status records disagree. This definition is left out of the ranking until the author chooses a status.";
const OWN_CONFLICT = "Your devices disagree. Choose which status to keep.";
const RETIRING = "You signed a request to retire this definition.";
const RESTORING = "You signed a request to restore this definition.";
const SIGNED_NOTHING =
  "This attempt signed nothing. The status or key history changed. Refresh the status and choose again.";
const UNCONFIRMED =
  "Could not confirm which key controls this definition. Connect and refresh the status.";
const events = "**/api/v1/events";
const receipts = "**/api/v1/receipts/*";
/** A root of the site view. Its judgments give a score. */
const root = () => new Signatory(new Uint8Array(32).fill(202));

test.use({ actionTimeout: 30_000 });
test.beforeAll(startCore);

for (const view of ["site", "personal"] as const)
  test(`A1: one definition retires and restores in the ${view} view`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const spelling = view === "site" ? "kanxu" : "tarlu";
    const { author, id } = await publishOne(page, spelling);
    const revision = author.define(spelling, "A revised meaning.", [id]);
    await deliver(page, revision, root().bless(id));
    const other = revision.envelope.id;
    await signIn(page, author, {
      firstSignatureAcknowledged: false,
      viewMode: view,
    });
    const order = () =>
      page
        .locator("article.definition")
        .evaluateAll((nodes) =>
          nodes.map((node) => (node as HTMLElement).dataset.key),
        );
    await openInApp(page, `/word/${spelling}`);
    const entry = card(page, id);
    await expect.poll(order).toEqual([id, other]);
    await expect(entry).not.toContainText(RETIRED);
    if (view === "personal") {
      // The scores of the next page wait. The sheet opens before they come.
      await page.evaluate(async () => {
        const { Ranker } = await import(String("/src/data/ranker.ts"));
        const rank = Ranker.prototype.rank;
        Ranker.prototype.rank = async function (...args: unknown[]) {
          Ranker.prototype.rank = rank;
          await new Promise<void>((go) => ((window as any).rankNow = go));
          return rank.apply(this, args);
        };
      });
      await openInApp(page, "/about");
      // Leave after the about page finishes its own read. An aborted
      // capabilities read must not stay open on the word page.
      await expect(
        page.getByRole("heading", { name: "About jbovlacku", exact: true }),
      ).toBeVisible();
      await openInApp(page, `/word/${spelling}`);
    }
    await action(entry, "Retire").click();
    const retire = sheet(page, "Retire");
    if (view === "personal") {
      await page.evaluate(() => (window as any).rankNow());
      await expect(entry.locator(".judgment .score").first()).toHaveAttribute(
        "aria-label",
        /in your personal view$/,
      );
    }
    await expect(
      retire.getByText(`${spelling} · English`, { exact: true }),
    ).toBeVisible();
    await expect(
      retire.getByText(`A test meaning of ${spelling}.`, { exact: true }),
    ).toBeVisible();
    for (const line of [
      "Readers still see this definition below the others, marked Retired. Search hides it unless readers include retired results. Its votes stop counting.",
      "Your choice is a public signed record. This signed record is permanent.",
      "If the connection fails, this browser can use saved history. It can miss changes from other devices.",
    ])
      await expect(retire.getByText(line, { exact: true })).toBeVisible();
    // Another active definition of this word keeps its rafsi as they are.
    await expect(retire).not.toContainText("rafsi");
    await retire
      .locator("details.disclosure > summary")
      .filter({ hasText: "Details" })
      .click();
    for (const [name, value] of [
      ["Record", id],
      ["Signing key", author.id],
    ])
      await expect(
        retire.locator("dl.kv > div").filter({ hasText: name }).first(),
      ).toContainText(value);
    await expect(retire).not.toContainText("This choice follows all");
    await action(retire, "Retire").click();
    await acceptFirstSignature(page);
    await expect(entry).toContainText(RETIRED, { timeout: 30_000 });
    await expect(action(entry, "Restore")).toBeVisible();
    await expect(action(entry, "Retire")).toHaveCount(0);
    await expect(entry).not.toContainText(RETIRING);
    await expect(card(page, other)).not.toContainText(RETIRED);
    // If the focus is on the card first, a personal order is only an offer.
    if (view === "personal") {
      const offer = page.getByRole("button", { name: "Show in score order" });
      await expect
        .poll(async () => (await offer.count()) > 0 || (await order())[0])
        .not.toBe(id);
      if (await offer.count()) await offer.click();
    }
    await expect.poll(order).toEqual([other, id]);
    await entry.locator("details.judgment-details > summary").click();
    await expect(entry.getByText(INACTIVE, { exact: true })).toBeVisible();
    const after = await wordAnswer(page, spelling);
    expect(
      Object.fromEntries(after.statuses.map((s: any) => [s.event, s.state])),
    ).toEqual({ [id]: "deprecated", [other]: "active" });

    await openInApp(page, definitionPath(id));
    await action(entry, "Restore").click();
    const restore = sheet(page, "Restore");
    await expect(
      restore.getByText(`${spelling} · English`, { exact: true }),
    ).toBeVisible();
    await expect(
      restore.getByText("Its votes can count again.", { exact: true }),
    ).toBeVisible();
    await expect(
      restore.getByText(
        "Your choice is a public signed record. This signed record is permanent.",
        { exact: true },
      ),
    ).toBeVisible();
    await action(restore, "Restore").click();
    await expect(action(entry, "Retire")).toBeVisible({ timeout: 30_000 });
    await expect(entry).not.toContainText(RETIRED);
    await openInApp(page, `/word/${spelling}`);
    await expect.poll(order).toEqual([id, other]);
    const records = await saved(page);
    expect(records.map(({ envelope }) => envelope.header.action)).toEqual([
      { kind: "status.set", target: id, value: "deprecated" },
      { kind: "status.set", target: id, value: "active" },
    ]);
    for (const { envelope, body } of records) {
      expect(body).toBeNull();
      expect(envelope.header.content).toBeNull();
      expect(envelope.header.issuer).toBe(author.id);
    }
    expect(records[0].envelope.header.previous).toEqual([other]);
    expect(records[1].envelope.header.previous).toEqual([
      records[0].envelope.id,
    ]);
  });

test("A3: control and status follow accepted handovers", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const [first, second, third] = [0, 1, 2].map(() => new Signatory());
  const spelling = "mindu";
  const definition = first.define(spelling, "A meaning by the first key.");
  const id = definition.envelope.id;
  const retired = first.status(id, "deprecated");
  const [transfer, accept] = first.handOver(second);
  // The old key also signed a choice that the transfer does not follow.
  const late = first.status(id, "active", [retired.envelope.id]);
  await deliver(page, definition, retired, transfer, accept, late);
  await signIn(page, second);
  await openInApp(page, `/word/${spelling}`);
  const entry = card(page, id);
  await expect(entry).toContainText(RETIRED);
  await expect(
    entry.locator(`a[href="/identity/${encodeURIComponent(first.id)}"]`),
  ).not.toHaveCount(0);
  await choose(page, entry, "Restore");
  await expect(action(entry, "Retire")).toBeVisible({ timeout: 30_000 });
  await choose(page, entry, "Retire");
  await expect(action(entry, "Restore")).toBeVisible({ timeout: 30_000 });
  const [restore, retire] = await saved(page);
  expect(restore.envelope.header.issuer).toBe(second.id);
  expect(restore.envelope.header.previous).toEqual([accept.envelope.id]);
  expect(retire.envelope.header.previous).toEqual([restore.envelope.id]);

  second.heads = [retire.envelope.id];
  const again = second.handOver(third);
  await deliver(page, ...again);
  const other = await browser.newContext();
  try {
    const fresh = await other.newPage();
    await signIn(fresh, third);
    await openInApp(fresh, definitionPath(id));
    const moved = card(fresh, id);
    await expect(moved).toContainText(RETIRED);
    await choose(fresh, moved, "Restore");
    await expect(action(moved, "Retire")).toBeVisible({ timeout: 30_000 });
    const [record] = await saved(fresh);
    expect(record.envelope.header.issuer).toBe(third.id);
    expect(record.envelope.header.previous).toEqual([again[1].envelope.id]);
    const { statuses } = await wordAnswer(page, spelling);
    expect(statuses[0]).toMatchObject({
      state: "active",
      controller: first.id,
      frontier: [record.envelope.id],
    });
  } finally {
    await other.close();
  }
});

test("A4: only the key that controls a definition gets actions", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const spelling = "sotka";
  const { author, id, path } = await publishOne(page, spelling);
  await page.goto(path);
  await expect(card(page, id)).toBeVisible();
  await ownRead(page, id);
  await expect(actionsOf(page, id)).toHaveCount(0);

  /** Opens both pages in a new browser of the key. */
  const visit = async (
    who: Signatory,
    target: string,
    word: string,
    see: (tab: Page) => Promise<void>,
  ) => {
    const other = await browser.newContext();
    try {
      const tab = await other.newPage();
      const sent = posts(tab);
      await signIn(tab, who);
      for (const href of [`/word/${word}`, definitionPath(target)]) {
        await openInApp(tab, href);
        await expect(card(tab, target)).toBeVisible();
        await see(tab);
      }
      expect(sent).toHaveLength(0);
    } finally {
      await other.close();
    }
  };
  await visit(author, id, spelling, (tab) =>
    expect(action(card(tab, id), "Retire")).toBeVisible(),
  );
  const none = (target: string) => async (tab: Page) => {
    await expect(card(tab, target)).toBeVisible();
    await ownRead(tab, target);
    await expect(actionsOf(tab, target)).toHaveCount(0);
    await expect(card(tab, target)).not.toContainText(UNCONFIRMED);
  };
  await visit(new Signatory(), id, spelling, none(id));
  const successor = new Signatory();
  await deliver(page, ...author.handOver(successor));
  await visit(author, id, spelling, none(id));

  const lost = new Signatory();
  const leaked = lost.define("ralju", "A meaning by a compromised key.");
  await deliver(
    page,
    leaked,
    lost.sign({ kind: "identity.compromise", safe: [leaked.envelope.id] }),
  );
  await visit(lost, leaked.envelope.id, "ralju", none(leaked.envelope.id));

  // A second transfer after the accepted successor acted puts control in dispute.
  const before = [id];
  const acted = successor.status(id, "deprecated");
  author.heads = before;
  await deliver(page, acted, ...author.handOver(new Signatory()));
  await visit(successor, id, spelling, async (tab) => {
    const entry = card(tab, id);
    await expect(entry).toContainText(
      "The key handover is in dispute. This definition is left out of the ranking.",
    );
    await none(id)(tab);
    await entry.getByText("Status records", { exact: true }).click();
    await expect(
      entry.locator(`a[href="${definitionPath(acted.envelope.id)}"]`),
    ).toBeVisible();
  });
});

test("A4: an open page still gets its own answer about the key while others write", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const spelling = "cipra";
  const { author, id, path } = await publishOne(page, spelling);
  const second = author.define(spelling, "Another test meaning.");
  await deliver(page, second);
  await signIn(page, author);
  const identities = `**/api/v1/identities/${encodeURIComponent(author.id)}?*`;
  const identity = await hold(page, identities);
  await page.setViewportSize({ width: 800, height: 400 });
  await openInApp(page, path);
  const entry = card(page, id);
  await expect(entry).toBeVisible();
  await identity.seen;
  const search = page.locator("input.search-input");
  await search.fill("typed text");
  // Let Firefox scroll the caret into view before the reader scrolls away.
  await search.evaluate(() => new Promise<void>((done) =>
    requestAnimationFrame(() => requestAnimationFrame(() => done())),
  ));
  await page.evaluate(() => window.scrollTo(0, 120));
  const place = () =>
    page.evaluate(() => ({
      scroll: window.scrollY,
      focus: document.activeElement?.className,
      cards: [...document.querySelectorAll("article.definition")].map((node) =>
        node.getAttribute("aria-labelledby"),
      ),
    }));
  const before = await place();
  expect(before.cards).toHaveLength(2);
  expect(before.focus).toContain("search-input");
  expect(before.scroll).toBeGreaterThan(0);

  // Two later writes are complete, and the server still builds a third one.
  const other = new Signatory();
  for (const text of ["First.", "Second."])
    await deliver(page, other.define("klesi", text));
  const builds = `http://127.0.0.1:${process.env.JVC_READY_PORT}/builds`;
  expect((await page.request.get(`${builds}/hold`)).ok()).toBe(true);
  const last = other.define("klesi", "Third.");
  try {
    const accepted = await page.request.post("/api/v1/events", { data: last });
    expect(accepted.status()).toBe(201);
    expect((await page.request.get(`${builds}/held`)).ok()).toBe(true);
    const answered = page.waitForResponse(
      (response) =>
        response.url().includes("/api/v1/identities/") &&
        response.url().includes(encodeURIComponent(author.id)),
    );
    identity.release();
    expect((await answered).status()).toBe(200);
    await expect(action(entry, "Retire")).toBeVisible();
    await expect(
      action(card(page, second.envelope.id), "Retire"),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Refresh status" }),
    ).toHaveCount(0);
    expect(await place()).toEqual(before);
    await expect(search).toHaveValue("typed text");
  } finally {
    await page.request.get(`${builds}/release`);
  }
  await settled(page, last.envelope.id);
});

test("A4: a card without sure facts gives no action", async ({ page }) => {
  test.setTimeout(120_000);
  const { author, id, path } = await publishOne(page, "xalka");
  await signIn(page, author);
  const identities = `**/api/v1/identities/${encodeURIComponent(author.id)}?*`;
  await page.route(identities, async (route) => {
    const response = await route.fetch();
    const { suspended: _, ...rest } = await response.json();
    await route.fulfill({ json: rest });
  });
  await openInApp(page, path);
  const entry = card(page, id);
  await expect(entry.getByText(UNCONFIRMED, { exact: true })).toBeVisible();
  await expect(actionsOf(page, id)).toHaveCount(0);
  await page.unroute(identities);
  await action(entry, "Refresh status").click();
  await expect(action(entry, "Retire")).toBeVisible({ timeout: 30_000 });
  await expect(entry).not.toContainText(UNCONFIRMED);

  await page.route("**/api/v1/words/**", (route) =>
    route.fulfill({ status: 503, json: { message: "Temporary failure." } }),
  );
  await page.waitForTimeout(16_000);
  await openInApp(page, definitionPath(id));
  await expect(entry).toContainText("The status is unavailable in this view.");
  await ownRead(page, id);
  await expect(actionsOf(page, id)).toHaveCount(0);
  await page.unroute("**/api/v1/words/**");

  const { definitions, claim } = fixture();
  await openInApp(page, definitionPath(definitions.imported));
  // The page draws this line last.
  const receipt = page.locator("main").getByText(/^This server: admission /);
  await expect(receipt).toBeVisible();
  await expect(card(page, definitions.imported)).toBeVisible();
  await expect(actionsOf(page, definitions.imported)).toHaveCount(0);
  await expect(page.locator(".definition-status")).toHaveCount(0);
  await openInApp(page, definitionPath(claim));
  await expect(page.locator("main")).toContainText(/Rafsi \S+ claimed for/);
  const anywhere = page.getByRole("button", { name: /^(Retire|Restore)$/ });
  await expect(anywhere).toHaveCount(0);

  // The server has this envelope without its body.
  const { envelope } = author.define("xalka", "A body that stays away.");
  await deliver(page, { envelope, body: null });
  await openInApp(page, definitionPath(envelope.id));
  await expect(receipt).toContainText(/body missing/);
  await expect(anywhere).toHaveCount(0);

  await openInApp(page, `/new/editor?revise=${encodeURIComponent(id)}`);
  await expect(page.getByLabel("Headword")).toHaveValue("xalka");
  await openInApp(page, "/new/publish");
  await expect(page.locator("article.definition").first()).toBeVisible();
  await expect(anywhere).toHaveCount(0);
  await expect(page.locator(".definition-status")).toHaveCount(0);
});

for (const verb of ["Retire", "Restore"] as const)
  test(`A5: the author settles a conflict with ${verb}`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const spelling = verb === "Retire" ? "dirba" : "bakni";
    const { author, id, path } = await publishOne(page, spelling);
    const branches = (["deprecated", "active"] as const).map((value) => {
      const choice = author.status(id, value, [id]);
      return { choice, later: author.bless(id) };
    });
    await deliver(
      page,
      ...branches.flatMap(({ choice, later }) => [choice, later]),
    );
    const choices = branches.map(({ choice }) => choice.envelope.id).sort();
    const other = await browser.newContext();
    try {
      const stranger = await other.newPage();
      for (const href of [path, definitionPath(id)]) {
        await stranger.goto(href);
        const entry = card(stranger, id);
        await expect(entry.getByText(CONFLICT, { exact: true })).toBeVisible();
        await entry.getByText("Status records", { exact: true }).click();
        const links = entry.locator(".definition-status li a");
        await expect(links).toHaveText(choices);
        for (const [index, choice] of choices.entries())
          await expect(links.nth(index)).toHaveAttribute(
            "href",
            definitionPath(choice),
          );
        await ownRead(stranger, id);
        await expect(actionsOf(stranger, id)).toHaveCount(0);
      }
    } finally {
      await other.close();
    }
    const { unavailable_scores, scores } = await wordAnswer(page, spelling);
    expect(unavailable_scores).toEqual([id]);
    expect(scores).toEqual([]);
    await signIn(page, author);
    await openInApp(page, path);
    const entry = card(page, id);
    await expect(entry.getByText(OWN_CONFLICT, { exact: true })).toBeVisible();
    await entry.getByText("Status records", { exact: true }).click();
    await expect(entry.locator(".definition-status li a").first()).toHaveText(
      /^(Retire|Restore) jve1:/,
    );
    await action(entry, verb).click();
    const dialog = sheet(page, verb);
    await expect(dialog).toContainText(
      "This choice follows all the status records shown here.",
    );
    for (const choice of choices) await expect(dialog).toContainText(choice);
    await action(dialog, verb).click();
    await expect(
      action(entry, verb === "Retire" ? "Restore" : "Retire"),
    ).toBeVisible({ timeout: 30_000 });
    await expect(entry).not.toContainText(CONFLICT);
    const [record, ...rest] = await saved(page);
    expect(rest).toHaveLength(0);
    expect(record.envelope.header.previous).toEqual(
      branches.map(({ later }) => later.envelope.id).sort(),
    );
    const { statuses } = await wordAnswer(page, spelling);
    expect(statuses[0]).toMatchObject({
      state: verb === "Retire" ? "deprecated" : "active",
      frontier: [record.envelope.id],
    });
  });

test("A6: equal choices are one choice, also from three heads and an old key", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { author, id, path } = await publishOne(page, "cipni");
  const equal = [0, 1].map(() => author.status(id, "deprecated", [id]));
  await deliver(page, ...equal);
  await signIn(page, author);
  await openInApp(page, path);
  const entry = card(page, id);
  await expect(entry).toContainText(RETIRED);
  await expect(actionsOf(page, id)).toHaveText(["Restore"]);
  await choose(page, entry, "Restore");
  await expect(actionsOf(page, id)).toHaveText(["Retire"], { timeout: 30_000 });
  const [restore] = await saved(page);
  expect(restore.envelope.header.previous).toEqual(
    equal.map(({ envelope }) => envelope.id).sort(),
  );

  // One saved branch cannot leave this browser. Two others are public.
  await page.route(events, (route) => route.abort());
  await choose(page, entry, "Retire");
  await expect(entry).toContainText(RETIRING);
  const base = [restore.envelope.id];
  const remote = [
    author.status(id, "active", base),
    author.status(id, "deprecated", base),
  ];
  await deliver(page, ...remote);
  await action(entry, "Refresh status").click();
  await expect(entry).toContainText("Your saved status records disagree.", {
    timeout: 30_000,
  });
  const local = (await saved(page)).at(-1)!;
  await expect(
    entry.locator('a[href="/outbox"]', { hasText: local.envelope.id }),
  ).toBeVisible();
  await page.unroute(events);
  await action(entry, "Restore").click();
  const dialog = sheet(page, "Restore");
  for (const { envelope } of [...remote, local])
    await expect(dialog).toContainText(envelope.id);
  await action(dialog, "Restore").click();
  await expect
    .poll(async () => (await saved(page)).length, { timeout: 30_000 })
    .toBe(3);
  const settling = (await saved(page)).at(-1)!;
  expect(settling.envelope.header.previous).toEqual(
    [...remote, local].map(({ envelope }) => envelope.id).sort(),
  );
  await expect(entry).not.toContainText("disagree");
  await settled(page, settling.envelope.id);
  await expect
    .poll(async () => (await wordAnswer(page, "cipni")).statuses[0], {
      timeout: 30_000,
    })
    .toMatchObject({ state: "active", frontier: [settling.envelope.id] });
});

test("A6: a successor settles a conflict that it inherited", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { author, id, path } = await publishOne(page, "cidja");
  const fork = (["deprecated", "active"] as const).map((value) =>
    author.status(id, value, [id]),
  );
  author.heads = fork.map(({ envelope }) => envelope.id);
  const successor = new Signatory();
  const [transfer, accept] = author.handOver(successor);
  await deliver(page, ...fork, transfer, accept);
  await signIn(page, successor);
  await openInApp(page, path);
  const entry = card(page, id);
  await expect(entry.getByText(OWN_CONFLICT, { exact: true })).toBeVisible();
  await choose(page, entry, "Retire");
  await expect(actionsOf(page, id)).toHaveText(["Restore"], {
    timeout: 30_000,
  });
  const [record] = await saved(page);
  expect(record.envelope.header.previous).toEqual([accept.envelope.id]);
});

/** Nothing was signed, and the card asks for a new decision. */
async function refused(page: Page, id: string, count = 0) {
  await expect(
    card(page, id).getByText(SIGNED_NOTHING, { exact: true }),
  ).toBeVisible({
    timeout: 30_000,
  });
  expect(await saved(page)).toHaveLength(count);
}
test("A7: a status that arrives during the confirmation needs a new decision", async ({
  page,
}) => {
  const { author, id, path } = await publishOne(page, "djacu");
  await signIn(page, author);
  const sent = posts(page);
  await openInApp(page, path);
  const entry = card(page, id);
  await action(entry, "Retire").click();
  await deliver(page, author.status(id, "deprecated"));
  await action(sheet(page, "Retire"), "Retire").click();
  await refused(page, id);
  await expect(actionsOf(page, id)).toHaveCount(0);
  await action(entry, "Refresh status").click();
  await action(entry, "Restore").click();
  // The same value again, as another record.
  await deliver(page, author.status(id, "deprecated"));
  await action(sheet(page, "Restore"), "Restore").click();
  await refused(page, id);
  expect(sent).toHaveLength(0);
});

test("A7: of two tabs only one saves a choice", async ({ page, context }) => {
  test.setTimeout(120_000);
  const { author, id, path } = await publishOne(page, "flira");
  await signIn(page, author);
  const other = await context.newPage();
  await unlock(other);
  for (const tab of [page, other]) await openInApp(tab, path);
  await page.evaluate(() => {
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    crypto.subtle.sign = async (...args: Parameters<SubtleCrypto["sign"]>) => {
      await new Promise<void>((go) => ((window as any).signNow = go));
      return sign(...args);
    };
  });
  await choose(page, card(page, id), "Retire");
  await page.waitForFunction(() => (window as any).signNow);
  await choose(other, card(other, id), "Retire");
  await expect(action(card(other, id), "Restore")).toBeVisible({
    timeout: 30_000,
  });
  const sent = posts(page);
  await page.evaluate(() => (window as any).signNow());
  await expect(own(card(page, id))).toContainText(
    "Your signing history changed in this browser. Nothing was saved or sent.",
    { timeout: 30_000 },
  );
  expect(await saved(page)).toHaveLength(1);
  expect(sent).toHaveLength(0);
  await expect(actionsOf(page, id)).toHaveCount(0);
});

for (const change of ["key", "handover"] as const)
  test(`A7: a changed ${change} ends the decision`, async ({ page }) => {
    const { author, id, path } = await publishOne(
      page,
      change === "key" ? "grute" : "jesni",
    );
    const successor = new Signatory();
    await deliver(page, ...author.handOver(successor));
    await signIn(page, successor);
    await openInApp(page, path);
    await action(card(page, id), "Retire").click();
    if (change === "key")
      // Another tab selects another key while the question is open.
      await page.evaluate(async (identity) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const store = new LocalStore();
        const selected = await store.get("keys", "selected");
        await store.put("keys", "selected", { ...selected, identity });
      }, author.id);
    else {
      author.heads = [id];
      await deliver(page, ...author.handOver(new Signatory()));
    }
    await action(sheet(page, "Retire"), "Retire").click();
    if (change === "handover") return refused(page, id);
    await expect(own(card(page, id))).toContainText(
      "in another tab. Nothing was signed.",
    );
    expect(await saved(page)).toEqual([]);
  });

const REFUSE = { status: 503, json: { message: "Temporary failure." } };
const outboxRow = (page: Page, id: string) =>
  page.locator(`[data-outbox-record="${id}"]`);

test("A8: a saved choice survives offline signing, a reload, a stop and a discard", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const { author, id, path } = await publishOne(page, "krasi");
  await signIn(page, author);
  await openInApp(page, path);
  const entry = card(page, id);
  await choose(page, entry, "Retire");
  await expect(action(entry, "Restore")).toBeVisible({ timeout: 30_000 });
  await context.setOffline(true);
  await choose(page, entry, "Restore");
  await expect(own(entry)).toContainText(
    `${RESTORING} Delivery is incomplete. See Not delivered.`,
    { timeout: 30_000 },
  );
  await expect(entry).toContainText(RETIRED);
  await expect(own(entry).getByRole("link")).toHaveAttribute("href", "/outbox");
  await expect(actionsOf(page, id)).toHaveCount(0);
  const [retire, restore] = await saved(page);
  expect(restore.envelope.header.previous).toEqual([retire.envelope.id]);

  await page.route(events, (route) => route.abort());
  await context.setOffline(false);
  await unlock(page);
  await openInApp(page, path);
  await expect(own(entry)).toContainText(RESTORING);
  await expect(own(entry)).toContainText("Delivery is incomplete.");
  await expect(actionsOf(page, id)).toHaveCount(0);

  await openInApp(page, "/outbox");
  const row = outboxRow(page, restore.envelope.id);
  await expect(row).toContainText(/krasi.*restored definition/);
  await action(row, "Stop retrying").click();
  const download = page.waitForEvent("download");
  await action(row, "Save as file").click();
  expect(
    JSON.parse(await readFile((await (await download).path())!, "utf8")),
  ).toEqual(restore);
  page.once("dialog", (dialog) => dialog.accept());
  await action(row, "Discard").click();
  await expect(row).toHaveCount(0);
  await openInApp(page, path);
  await expect(actionsOf(page, id)).toHaveText(["Restore"]);

  // The next one stays, and the later retry sends the same bytes.
  await openInApp(page, "/identity");
  await page.getByText("Offline signing", { exact: true }).click();
  await page.getByLabel("Sign from history saved in this browser only").check();
  await openInApp(page, path);
  await choose(page, entry, "Restore");
  await expect(own(entry)).toContainText("Delivery is incomplete.", {
    timeout: 30_000,
  });
  const kept = (await saved(page)).at(-1)!;
  await page.unroute(events);
  const sent = posts(page);
  await openInApp(page, "/outbox");
  await action(outboxRow(page, kept.envelope.id), "Try now").click();
  await expect.poll(() => sent.length, { timeout: 30_000 }).toBe(1);
  expect(sent[0]).toEqual(kept);
  await settled(page, kept.envelope.id);
  await openInApp(page, path);
  await expect(actionsOf(page, id)).toHaveText(["Retire"], { timeout: 30_000 });
});

test("A8: a successor signs offline only with its complete saved proof", async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  const { author, id, path } = await publishOne(page, "mamta");
  const successor = new Signatory();
  const [transfer, accept] = author.handOver(successor);
  await deliver(page, transfer, accept);
  await signIn(page, successor);
  await openInApp(page, path);
  const entry = card(page, id);
  await expect(action(entry, "Retire")).toBeVisible();
  for (const store of ["meta", "ownhistory"]) {
    // First the saved link to the first key goes, then the saved records.
    await context.setOffline(true);
    await page.evaluate(async (name) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      for (const key of await store.keys(name)) await store.delete(name, key);
    }, store);
    await choose(page, entry, "Retire");
    await expect(own(entry)).not.toHaveText("", { timeout: 30_000 });
    await expect(own(entry)).not.toContainText(RETIRING);
    expect(await saved(page)).toHaveLength(0);
    await context.setOffline(false);
    await openInApp(page, "/about");
    await openInApp(page, path);
    await expect(action(entry, "Retire")).toBeVisible();
  }
  // A read of the page saves the complete proof again.
  await context.setOffline(true);
  await choose(page, entry, "Retire");
  await expect(own(entry)).toContainText(RETIRING, { timeout: 30_000 });
  const [retire] = await saved(page);
  expect(retire.envelope.header.issuer).toBe(successor.id);
  expect(retire.envelope.header.previous).toEqual([accept.envelope.id]);
  await context.setOffline(false);
  await expect(action(entry, "Restore")).toBeVisible({ timeout: 45_000 });
});

const answers = {
  "a lost answer": async (route: Route) => {
    await route.fetch();
    await route.abort();
  },
  "status 429": (route: Route) =>
    route.fulfill({
      status: 429,
      headers: { "retry-after": "600" },
      json: { message: "Too many requests." },
    }),
  "status 503": (route: Route) =>
    route.fulfill({ ...REFUSE, headers: { "retry-after": "600" } }),
  "a refusal": (route: Route) =>
    route.fulfill({
      status: 422,
      json: { message: "Probe refusal.", code: "probe" },
    }),
};
for (const [index, [name, answer]] of Object.entries(answers).entries())
  test(`A9: ${name} keeps one saved choice`, async ({ page }) => {
    test.setTimeout(120_000);
    const spelling = ["ninmu", "patfu", "remna", "sakci"][index];
    const { author, id, path } = await publishOne(page, spelling);
    await signIn(page, author);
    await openInApp(page, path);
    const entry = card(page, id);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(events, async (route) => {
      await held;
      await answer(route);
    });
    // The home server cannot confirm the lost answer yet.
    await page.route(receipts, (route) => route.fulfill(REFUSE));
    await choose(page, entry, "Retire");
    await expect(own(entry)).toContainText(
      `${RETIRING} Sending your status record…`,
    );
    await expect(actionsOf(page, id)).toHaveCount(0);
    await expect(entry).not.toContainText(RETIRED);
    release();
    await expect(own(entry)).toContainText(
      `${RETIRING} Delivery is incomplete. See Not delivered.`,
      { timeout: 45_000 },
    );
    await expect(actionsOf(page, id)).toHaveCount(0);
    await page.unroute(events);
    await page.unroute(receipts);
    await openInApp(page, "/outbox");
    const [record, ...rest] = await saved(page);
    expect(rest).toHaveLength(0);
    const row = outboxRow(page, record.envelope.id);
    if (name === "a lost answer") {
      // The app can find the stored record before the press.
      await action(row, "Try now")
        .click({ timeout: 5000 })
        .catch(() => {});
    } else await action(row, "Try now").click();
    await settled(page, record.envelope.id);
    await openInApp(page, path);
    await expect(actionsOf(page, id)).toHaveText(["Restore"], {
      timeout: 30_000,
    });
    expect(await saved(page)).toEqual([record]);
  });

for (const place of ["word", "definition"] as const)
  test(`A9: the ${place} page tells an old view from the result`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const spelling = place === "word" ? "sakta" : "sanga";
    const { author, id, path } = await publishOne(page, spelling);
    await signIn(page, author);
    await openInApp(page, place === "word" ? path : definitionPath(id));
    const entry = card(page, id);
    await expect(action(entry, "Retire")).toBeVisible();
    const words = "**/api/v1/words/**";
    const old = await wordAnswer(page, spelling);
    if (place === "word") Object.assign(old, { virtuals: [], virtual_statuses: [] });
    let state: "pending" | "unknown" | "inert" | "failed" = "pending";
    await page.route(words, (route) =>
      state === "failed" ? route.fulfill(REFUSE) : route.fulfill({ json: old }),
    );
    const receipt = async (route: Route) => {
      if (state === "unknown") return route.fulfill(REFUSE);
      const response = await route.fetch();
      const json = await response.json();
      if (state === "pending")
        Object.assign(json, {
          interpretation: "pending",
          snapshot: null,
          reasons: ["evaluation_pending"],
        });
      if (state === "inert")
        Object.assign(json, {
          interpretation: "inert",
          snapshot: old.snapshot,
        });
      return route.fulfill({ response, json });
    };
    await page.route(events, receipt);
    await page.route(receipts, receipt);
    await choose(page, entry, "Retire");
    await expect(own(entry)).toContainText(
      `${RETIRING} This server stored your record. Its view is still updating.`,
      { timeout: 45_000 },
    );
    await expect(actionsOf(page, id)).toHaveCount(0);
    state = "inert";
    await action(entry, "Refresh status").click();
    await expect(own(entry)).toContainText(
      "This record has no effect in this view.",
      { timeout: 45_000 },
    );
    const [record] = await saved(page);
    await expect(
      own(entry).locator(`a[href="${definitionPath(record.envelope.id)}"]`),
    ).toBeVisible();
    state = "unknown";
    await action(entry, "Refresh status").click();
    await expect(own(entry)).toContainText(
      `${RETIRING} This view does not show the result yet.`,
      { timeout: 45_000 },
    );
    state = "failed";
    await action(entry, "Refresh status").click();
    await expect(own(entry)).toContainText(
      "Could not update the status. Try again.",
      { timeout: 45_000 },
    );
    await expect(own(entry)).toContainText(RETIRING);
    await expect(actionsOf(page, id)).toHaveCount(0);

    // A later record of another device decides the real result.
    await deliver(page, author.status(id, "active", [record.envelope.id]));
    for (const url of [words, events, receipts]) await page.unroute(url);
    await action(entry, "Refresh status").click();
    await expect(actionsOf(page, id)).toHaveText(["Retire"], {
      timeout: 45_000,
    });
    await expect(own(entry)).toHaveText("");
    expect(await saved(page)).toHaveLength(1);
  });

test("A9: another server that accepts first is not the home server", async ({
  page,
}) => {
  const { author, id, path } = await publishOne(page, "sarcu");
  await signIn(page, author, {
    peers: [
      { id: "self", base: "/api/v1", label: "this server" },
      { id: "mirror", base: "/mirror", label: "mirror" },
    ],
  });
  await openInApp(page, path);
  const entry = card(page, id);
  await page.route(events, (route) => route.fulfill(REFUSE));
  await page.route("**/mirror/events", async (route) => {
    const response = await page.request.post("/api/v1/events", {
      data: route.request().postDataJSON(),
    });
    await route.fulfill({ response });
  });
  await page.route(receipts, (route) => route.fulfill(REFUSE));
  await choose(page, entry, "Retire");
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { LocalStore } = await import(String("/src/data/store.ts"));
          const [item] = await new LocalStore().list("outbox");
          return item?.peers.mirror.state;
        }),
      { timeout: 30_000 },
    )
    .toBe("accepted");
  await expect(own(entry)).toContainText(
    `${RETIRING} Delivery is incomplete. See Not delivered. This view does not show the result yet.`,
    { timeout: 30_000 },
  );
  await expect(entry).not.toContainText(RETIRED);
  await expect(actionsOf(page, id)).toHaveCount(0);
});

for (const place of ["word", "definition"] as const)
  test(`A9: the ${place} page names an open delivery after the home server shows the choice`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const conflict = place === "definition";
    const { author, id, path } = await publishOne(
      page,
      conflict ? "mluni" : "danlu",
    );
    if (conflict)
      await deliver(
        page,
        author.status(id, "deprecated", [id]),
        author.status(id, "active", [id]),
      );
    await signIn(page, author, {
      peers: [
        { id: "self", base: "/api/v1", label: "this server" },
        { id: "mirror", base: "/mirror", label: "mirror" },
      ],
    });
    const href = conflict ? definitionPath(id) : path;
    await openInApp(page, href);
    const entry = card(page, id);
    const mirror = "**/mirror/**";
    await page.route(mirror, (route) => route.abort());
    const open = async (next: string) => {
      await expect(actionsOf(page, id)).toHaveText([next], { timeout: 45_000 });
      await expect(own(entry)).toHaveText(
        "Delivery is incomplete. See Not delivered.",
        { timeout: 30_000 },
      );
      await expect(
        own(entry).getByRole("link", { name: "Not delivered", exact: true }),
      ).toHaveAttribute("href", "/outbox");
    };
    // A choice, or the end of a conflict. Then the opposite choice.
    await choose(page, entry, "Retire");
    await open("Restore");
    await unlock(page);
    await openInApp(page, href);
    await open("Restore");
    await choose(page, entry, "Restore");
    await open("Retire");
    await page.goto(href);
    await open("Retire");
    const records = await saved(page);
    expect(records).toHaveLength(2);

    await page.unroute(mirror);
    await page.route(mirror, async (route) => {
      const url = route.request().url().replace("/mirror/", "/api/v1/");
      await route.fulfill({ response: await route.fetch({ url }) });
    });
    await openInApp(page, "/outbox");
    for (const { envelope } of records)
      await action(outboxRow(page, envelope.id), "Try now")
        .click({ timeout: 5000 })
        // The app can send the record before the press.
        .catch(() => {});
    await openInApp(page, href);
    await expect(actionsOf(page, id)).toHaveText(["Retire"]);
    await expect(own(entry)).toHaveText("", { timeout: 45_000 });
    expect(await saved(page)).toEqual(records);
  });

test("A10: a failed save keeps nothing, a failed receipt keeps the record", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { author, id, path } = await publishOne(page, "selfu");
  await signIn(page, author);
  const sent = posts(page);
  await openInApp(page, path);
  const entry = card(page, id);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { queueGroup } = LocalStore.prototype;
    LocalStore.prototype.queueGroup = async () => {
      LocalStore.prototype.queueGroup = queueGroup;
      throw new Error("Injected save failure.");
    };
  });
  await choose(page, entry, "Retire");
  await expect(own(entry)).toContainText("Injected save failure.");
  await expect(action(entry, "Retire")).toBeEnabled();
  expect(await saved(page)).toHaveLength(0);
  expect(sent).toHaveLength(0);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { mergeOutbox } = LocalStore.prototype;
    LocalStore.prototype.mergeOutbox = async function (
      id: string,
      merge: (item: any) => any,
    ) {
      return mergeOutbox.call(this, id, (item: any) => {
        const next = merge(item);
        if (next?.peers.self.state === "accepted")
          throw new Error("Injected receipt failure.");
        return next;
      });
    };
  });
  await choose(page, entry, "Retire");
  await expect.poll(() => sent.length, { timeout: 30_000 }).toBe(1);
  // The card says this after the receipt failed, not while it sends.
  await expect(own(entry)).toContainText(`${RETIRING} Delivery is incomplete.`);
  await expect(action(entry, "Retire")).toHaveCount(0);
  expect(await saved(page)).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

test("A10: the sheet asks once, gives the focus back and fits a narrow page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 740 });
  const { author, id, path } = await publishOne(page, "simsa");
  const widest = () =>
    page.evaluate(() =>
      Math.max(
        document.documentElement.scrollWidth,
        ...[...document.querySelectorAll("dialog[open] *, .definition *")].map(
          (node) => Math.floor(node.getBoundingClientRect().right),
        ),
      ),
    );
  await signIn(page, author);
  const sent = posts(page);
  await openInApp(page, path);
  const entry = card(page, id);
  const retire = action(entry, "Retire");
  const dialog = sheet(page, "Retire");
  await retire.click();
  await expect(dialog).toBeVisible();
  expect(await widest()).toBeLessThanOrEqual(360);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(retire).toBeFocused();
  await retire.click();
  await action(dialog, "Cancel").click();
  await expect(retire).toBeFocused();
  // A held Enter opens the sheet and does not approve it.
  for (let press = 0; press < 6; press++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(dialog).toBeVisible();
  await openInApp(page, "/about");
  await expect(page).toHaveTitle(/About/);
  await expect(dialog).toHaveCount(0);
  await openInApp(page, path);
  await expect(retire).toBeVisible();
  expect(await saved(page)).toHaveLength(0);

  const gate = await hold(page, events);
  await retire.click();
  await action(dialog, "Retire").dblclick();
  await gate.seen;
  await expect(own(entry)).toContainText(RETIRING);
  expect(await widest()).toBeLessThanOrEqual(360);
  gate.release();
  await expect(action(entry, "Restore")).toBeVisible({ timeout: 30_000 });
  await expect(entry).toBeFocused();
  expect(await saved(page)).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

test("A11: two revisions that differ only at the end retire by their own sentence", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const base =
    "This is a long definition of brodu used to check that the retirement dialog shows the ending of the sentence. ";
  const author = new Signatory();
  const first = author.define(
    "brodu",
    `${base}The original ending of this definition.`,
  );
  const second = author.define(
    "brodu",
    `${base}The corrected ending of this definition.`,
    [first.envelope.id],
  );
  await deliver(page, first, second);
  await signIn(page, author);
  await openInApp(page, "/word/brodu");
  const firstCard = card(page, first.envelope.id);
  const secondCard = card(page, second.envelope.id);
  const firstName = await action(firstCard, "Retire").getAttribute("aria-label");
  const secondName = await action(secondCard, "Retire").getAttribute(
    "aria-label",
  );
  expect(firstName).not.toEqual(secondName);
  expect(firstName).toContain("original ending");
  expect(secondName).toContain("corrected ending");
  await action(firstCard, "Retire").click();
  const firstSheet = sheet(page, "Retire");
  await expect(
    firstSheet.getByText(/original ending of this definition/),
  ).toBeVisible();
  await expect(firstSheet).not.toContainText("corrected ending");
  await action(firstSheet, "Cancel").click();
  await action(secondCard, "Retire").click();
  const secondSheet = sheet(page, "Retire");
  await expect(
    secondSheet.getByText(/corrected ending of this definition/),
  ).toBeVisible();
  await expect(secondSheet).not.toContainText("original ending");
  await action(secondSheet, "Cancel").click();
});

test("A11: retiring the last active definition warns about the word's rafsi", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const author = new Signatory();
  const definition = author.define("zbasu", "A test meaning of zbasu.");
  const id = definition.envelope.id;
  await deliver(page, definition, author.claim("zbasu", "zba"));
  await signIn(page, author);
  await openInApp(page, "/word/zbasu");
  const answer = await wordAnswer(page, "zbasu");
  expect(answer.assignments.map((a: any) => a.status)).toEqual(["eligible"]);
  const entry = card(page, id);
  await action(entry, "Retire").click();
  const retire = sheet(page, "Retire");
  await expect(
    retire.getByText(
      "Retiring the last active definition also makes the word's rafsi inactive.",
      { exact: true },
    ),
  ).toBeVisible();
  await action(retire, "Cancel").click();
});

test("A11: another active definition keeps the rafsi warning away", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const author = new Signatory();
  const first = author.define("jbena", "A test meaning of jbena.");
  const second = author.define("jbena", "Another meaning of jbena.", [
    first.envelope.id,
  ]);
  await deliver(page, first, second, author.claim("jbena", "jbe"));
  await signIn(page, author);
  await openInApp(page, "/word/jbena");
  await action(card(page, first.envelope.id), "Retire").click();
  const retire = sheet(page, "Retire");
  await expect(retire).not.toContainText("rafsi");
  await action(retire, "Cancel").click();
});

test("A11: a word without a rafsi pair gets no rafsi warning", async ({
  page,
}) => {
  const { author, id, path } = await publishOne(page, "plita");
  await signIn(page, author);
  await openInApp(page, path);
  await action(card(page, id), "Retire").click();
  const retire = sheet(page, "Retire");
  await expect(retire).not.toContainText("rafsi");
  await action(retire, "Cancel").click();
});

test("A11: a change to the rafsi evidence before signing reopens the choice", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const author = new Signatory();
  const definition = author.define("tanru", "A test meaning of tanru.");
  const id = definition.envelope.id;
  await deliver(page, definition, author.claim("tanru", "tan"));
  await signIn(page, author);
  await openInApp(page, "/word/tanru");
  const entry = card(page, id);
  const sent = posts(page);
  await action(entry, "Retire").click();
  const retire = sheet(page, "Retire");
  await expect(
    retire.getByText(/Retiring the last active definition/),
  ).toBeVisible();
  // Another active definition arrives while the sheet is open.
  await deliver(page, author.define("tanru", "Another meaning of tanru.", [id]));
  await action(retire, "Retire").click();
  await refused(page, id);
  expect(sent).toHaveLength(0);
});
