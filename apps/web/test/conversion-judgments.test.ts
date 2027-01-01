import { expect, test, type Page } from "@playwright/test";
import { fixture, PASSPHRASE, hold } from "./helpers.ts";
import { deliver, openInApp, saved, settled, signIn, Signatory, startCore } from "./retire-rig.ts";
import { createEvent, canonicalize, utf8, virtualDefinitionId, type VirtualDescriptor } from "../../../packages/core/src/index.ts";

test.beforeAll(startCore);
function publication(writer: Signatory, parents: string[] = []) {
  const template = new Signatory().define("citka", "Eating.", parents);
  return writer.sign(template.envelope.header.action, {
    ...(template.body as object), text: [[1, " eats ", 2, "."]],
    frame: { role: "predicate", arity: { mode: "fixed", count: 3 }, places: [{ index: 1 }, { index: 2 }, { index: 3 }] },
  });
}
async function conversion(page: Page, writer = new Signatory()) {
  const event = publication(writer);
  await deliver(page, event);
  return subject(event.envelope.id);
}
function subject(base: string, conversion: "se" | "te" = "se") {
  const virtual: VirtualDescriptor = { base, conversion, rule: "place-conversion-v1" };
  const target = virtualDefinitionId(virtual);
  const path = "/virtual-definition/" + encodeURIComponent(target) + "?" + new URLSearchParams({ ...virtual });
  return { virtual, target, path };
}
const group = (page: Page) => page.getByRole("group", { name: "Your judgment on se citka", exact: true }).first();
const status = (page: Page) => page.locator("#app > [role=status]");
const arrow = (page: Page, name = "Endorse") => group(page).getByRole("button", { name, exact: true });
const unlock = async (page: Page) => {
  const dialog = page.getByRole("dialog", { name: "Unlock your key" });
  await expect(dialog).toContainText("This judgment is public.");
  await dialog.getByLabel("Passphrase").fill(PASSPHRASE);
  await dialog.getByRole("button", { name: "Unlock", exact: true }).click();
};

test("conversion judgment survives alias, toggle, restart and delivery", async ({ page }) => {
  const reader = new Signatory();
  await signIn(page, reader);
  const { target, virtual, path } = await conversion(page);
  const sent: string[] = [];
  await page.route("**/api/v1/events", route => {
    sent.push(route.request().postData()!);
    return route.abort();
  });
  await openInApp(page, path);
  await expect(group(page)).toBeVisible();
  const source = page.locator("article details").filter({ has: page.locator("summary", { hasText: "Base definition" }) });
  await source.locator("summary").first().click();
  await expect(source).toContainText(target);
  await expect(source).toContainText(virtual.base);
  await arrow(page).press("Enter");
  await expect(status(page)).toContainText("signed and saved here");
  await expect(group(page).getByRole("img")).toBeFocused();
  await expect(arrow(page)).toHaveAttribute("aria-pressed", "true");
  const [vote] = await saved(page);
  expect(vote.envelope.header.action).toEqual({ kind: "judgment.set", value: "bless", target, virtual });
  expect(vote.body).toBeNull();
  await page.goto("/outbox");
  const row = page.locator(`[data-outbox-record="${vote.envelope.id}"]`);
  await expect(row.getByRole("link", { name: "se citka (place conversion)" })).toHaveAttribute("href", path);
  await page.unroute("**/api/v1/events");
  const retry = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/events"));
  await row.getByRole("button", { name: "Try now" }).click();
  expect((await retry).postData()).toBe(sent[0]);
  await page.locator("summary").filter({ hasText: "Retained records" }).click();
  await expect(row.getByRole("link", { name: "open" })).toHaveAttribute("href", path);
  await openInApp(page, "/word/selcitka");
  const card = page.locator(`article[data-key="${target}"]`);
  const oppose = card.getByRole("button", { name: "Oppose", exact: true });
  await expect(card.getByRole("button", { name: "Endorse" })).toHaveAttribute("aria-pressed", "true");
  await oppose.click();
  await unlock(page);
  await expect(oppose).toHaveAttribute("aria-pressed", "true");
  await oppose.click();
  await expect(oppose).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await saved(page)).length).toBe(3);
  for (const item of await saved(page)) expect(item.envelope.header.action).toMatchObject({ target, virtual });
  await openInApp(page, "/identity/" + encodeURIComponent(reader.id));
  await expect(page.locator('ol[aria-label="Recent activity"] a[href^="/virtual-definition/"]').first()).toHaveAttribute("href", path);
});

test("first key keeps the converted choice through navigation", async ({ page }) => {
  const { path, target, virtual } = await conversion(page);
  await page.goto(path);
  await arrow(page, "Oppose").click();
  await expect(page).toHaveURL(/\/identity$/);
  await expect(page.locator("main")).toContainText("Oppose se citka");
  await page.getByLabel("New passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByLabel("Repeat passphrase").fill(PASSPHRASE);
  await page.getByRole("button", { name: "Create a key" }).click();
  const notice = page.getByRole("dialog", { name: "Before your first public signature" });
  await expect(notice).toContainText("This judgment is public.");
  await expect(notice).toContainText("“se citka” is derived from the definition of “citka” by");
  await expect(notice).not.toContainText(/jvv1:|jve1:/);
  await notice.getByRole("button", { name: "Sign opposition" }).click();
  await expect(status(page)).toContainText("Your opposition is published");
  expect((await saved(page))[0].envelope.header.action).toEqual({ kind: "judgment.set", value: "curse", target, virtual });
});

for (const [name, value] of [["Endorse", "bless"], ["Oppose", "curse"], ["Clear my judgment", "clear"]]) {
  test("resolve a conversion conflict with " + name, async ({ page }) => {
    const reader = new Signatory();
    const { target, virtual, path } = await conversion(page);
    const vote = { kind: "judgment.set", target, virtual };
    const left = reader.sign({ ...vote, value: "bless" });
    const right = reader.sign({ ...vote, value: "curse" }, null, []);
    await deliver(page, left, right);
    await signIn(page, reader);
    await openInApp(page, path);
    const details = page.locator(".judgment-details");
    await details.locator("summary").click();
    await expect(details).toContainText("Your judgment conflicts");
    await details.getByRole("button", { name, exact: true }).press("Enter");
    await expect.poll(async () => (await saved(page)).length).toBe(1);
    await expect(details.locator("summary")).toBeFocused();
    const [event] = await saved(page);
    expect(event.body).toBeNull();
    expect(event.envelope.header.action).toEqual({ ...vote, value });
    expect(event.envelope.header.previous).toEqual([left.envelope.id, right.envelope.id].sort());
  });
}

test("unlock rejects a changed conversion register", async ({ page }) => {
  const reader = new Signatory();
  const { target, virtual, path } = await conversion(page);
  await signIn(page, reader);
  await page.goto(path);
  await arrow(page).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await deliver(page, reader.sign({ kind: "judgment.set", target, virtual, value: "bless" }));
  await unlock(page);
  await expect(status(page)).toContainText("Your judgment changed");
  expect(await saved(page)).toEqual([]);
});

test("lost base and failed queue both leave nothing to deliver", async ({ page }) => {
  await signIn(page, new Signatory());
  await openInApp(page, (await conversion(page)).path);
  await expect(group(page)).toBeVisible();
  await page.evaluate(async () => (await import(String("/src/data/api.ts"))).clearRecordCache());
  const bodies = "**/api/v1/bodies/**";
  await page.route(bodies, route => route.abort());
  const sent: string[] = [];
  page.on("request", r => { if (r.method() === "POST" && r.url().endsWith("/events")) sent.push(r.url()); });
  await arrow(page).click();
  await expect(status(page)).toContainText("We could not verify this conversion. Nothing was signed.");
  await page.unroute(bodies);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    LocalStore.prototype.queueGroup = async () => { throw new Error("The disk is full."); };
  });
  await arrow(page).click();
  await expect(status(page)).toContainText("The disk is full.");
  expect(await saved(page)).toEqual([]);
  expect(sent).toEqual([]);
});

test("unlock keeps the pressed revision even after a newer one arrives", async ({ page }) => {
  const writer = new Signatory();
  const { target, virtual, path } = await conversion(page, writer);
  await signIn(page, new Signatory());
  await page.goto(path);
  await arrow(page).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("“se citka” is derived from the definition of “citka” by");
  await expect(dialog).toContainText(await page.locator("article .attribution").first().innerText());
  await expect(dialog).not.toContainText(/jvv1:|jve1:/);
  const revision = publication(writer, [virtual.base]);
  await deliver(page, revision);
  await unlock(page);
  await expect(status(page)).toContainText("Your endorsement is published");
  expect((await saved(page))[0].envelope.header.action).toMatchObject({ target, virtual });
  await openInApp(page, subject(revision.envelope.id).path);
  await expect(arrow(page)).toHaveAttribute("aria-pressed", "false");
  await openInApp(page, "/definition/" + virtual.base);
  await expect(page.getByRole("button", { name: "Endorse", exact: true })).toHaveAttribute("aria-pressed", "false");
});

test("a pending judgment takes effect on arrival, pauses on retirement and can be cleared", async ({ page }) => {
  const writer = new Signatory(), reader = new Signatory();
  const event = publication(writer);
  const { path, virtual, target } = subject(event.envelope.id);
  const vote = reader.sign({ kind: "judgment.set", value: "bless", target, virtual });
  await deliver(page, vote);
  const receipt = async () => (await page.request.get("/api/v1/receipts/" + vote.envelope.id)).json();
  expect((await receipt()).reasons).toContain("target_pending");
  await deliver(page, event);
  const reviewers = async () => {
    const answer = await (await page.request.get("/api/v1" + path.replace("virtual-definition/", "virtual-definitions/"))).json();
    return answer.score?.direct_reviewers ?? 0;
  };
  expect(await reviewers()).toBe(1);
  await deliver(page, writer.status(virtual.base, "deprecated"));
  expect(await reviewers()).toBe(0);
  await deliver(page, writer.status(virtual.base, "active"));
  expect(await reviewers()).toBe(1);
  await deliver(page, writer.status(virtual.base, "deprecated"));
  await signIn(page, reader);
  await openInApp(page, path);
  await expect(arrow(page)).toHaveAttribute("aria-pressed", "true");
  await page.locator(".judgment-details summary").click();
  await page.getByRole("button", { name: "Clear my judgment" }).click();
  await expect(status(page)).toContainText("Your judgment is cleared");
  const [clear] = await saved(page);
  expect(clear.envelope.header.action).toMatchObject({ target, virtual, value: "clear" });
  await settled(page, clear.envelope.id);
  await deliver(page, writer.status(virtual.base, "active"));
  expect(await reviewers()).toBe(0);
});

test("locking the key during the base check cancels signing", async ({ page }) => {
  const { path } = await conversion(page);
  await signIn(page, new Signatory());
  await openInApp(page, path);
  await expect(group(page)).toBeVisible();
  await page.evaluate(async () => (await import(String("/src/data/api.ts"))).clearRecordCache());
  const base = await hold(page, "**/api/v1/bodies/**", { answer: true });
  await arrow(page).click();
  await base.seen;
  await openInApp(page, "/identity");
  await page.getByRole("button", { name: "Lock", exact: true }).click();
  base.release();
  await expect(status(page)).toContainText("Unlock this identity again before signing.");
  expect(await saved(page)).toEqual([]);
});

test("cancel a locked choice without sending it", async ({ page }) => {
  const { path } = await conversion(page);
  await signIn(page, new Signatory());
  await page.goto(path);
  await arrow(page).click();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await saved(page)).toEqual([]);
});

test("a personal score still has a public choice on just the pressed conversion", async ({ page }) => {
  const { virtual, target, path } = await conversion(page);
  await signIn(page, new Signatory(), { firstSignatureAcknowledged: false });
  await openInApp(page, "/trust");
  await page.getByRole("radio", { name: "Mine: site view + my choices" }).check();
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  await openInApp(page, path);
  await expect(group(page)).toHaveAccessibleDescription(/This judgment is public/);
  await arrow(page).click();
  const notice = page.getByRole("dialog");
  await expect(notice).toContainText("Endorse se citka");
  await expect(notice).toContainText("This judgment is public.");
  const send = await hold(page, "**/api/v1/events");
  await notice.getByRole("button", { name: "Sign endorsement" }).click();
  await send.seen;
  const other = subject(virtual.base, "te");
  await openInApp(page, other.path);
  const second = page.getByRole("group", { name: "Your judgment on te citka" });
  await expect(second.getByRole("button", { name: "Endorse" })).toHaveAttribute("aria-pressed", "false");
  send.release();
  const [event] = await saved(page);
  await settled(page, event.envelope.id);
  expect(event.envelope.header.action).toEqual({ kind: "judgment.set", target, virtual, value: "bless" });
});

test("ordinary and rafsi judgments keep the original signed bytes", async ({ page }) => {
  const reader = new Signatory();
  await signIn(page, reader);
  const sent: string[] = [];
  page.on("request", r => {
    if (r.method() === "POST" && r.url().endsWith("/events")) sent.push(r.postData()!);
  });
  const base = fixture().definitions.cukta1;
  for (const [href, target] of [["/definition/" + base, base], ["/rafsi/cku", fixture().pair]]) {
    await openInApp(page, href);
    const button = page.getByRole("button", { name: "Oppose", exact: true }).first();
    await expect(button).toHaveAttribute("aria-pressed", "false");
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => sent.length).toBe(1);
    const bytes = sent.shift()!;
    const { previous, nonce } = JSON.parse(bytes).envelope.header;
    const original = createEvent(reader.seed, previous, nonce, { kind: "judgment.set", target, value: "curse" }, null);
    expect(bytes).toBe(canonicalize(utf8(JSON.stringify(original))));
  }
});

test("search counts conversions and links to the personal winner", async ({ page, browserName }) => {
  const base = browserName === "chromium" ? "sidju" : "punji";
  const alias = "ter" + base;
  const a = new Signatory(), b = new Signatory(), me = new Signatory();
  const template = new Signatory().define(base, "Tool.");
  const event = b.sign(template.envelope.header.action, {
    ...(template.body as object),
    frame: { role: "predicate", arity: { mode: "fixed", count: 3 }, places: [{ index: 1 }, { index: 2 }, { index: 3 }] },
  });
  const { target, virtual, path } = subject(event.envelope.id, "te");
  const plain = a.define(alias, "An aardvark.");
  await deliver(page, event, plain, b.define(alias, "Different."),
    me.sign({ kind: "judgment.set", target: plain.envelope.id, value: "curse" }),
    me.sign({ kind: "judgment.set", target, virtual, value: "bless" }));
  await signIn(page, me, { myJudgmentsFirst: false });
  await page.goto("/trust");
  await page.locator('input[value="personal"]').check();
  await expect(page.getByRole("link", { name: "Trust: personal view" })).toBeVisible();
  await page.goto("/search?q=aardvark&lang=en");
  const row = page.locator("article.hit").filter({ hasText: alias }).first();
  await expect.soft(row.locator(".hit-links")).toContainText("3 definitions");
  await expect(row.getByText("See first")).toHaveAttribute("href", path);
});

test("a French conversion stays on its language tab even with an English alternative", async ({ page, browserName }) => {
  const base = browserName === "chromium" ? "jundi" : "mukti";
  const template = new Signatory().define(base, "En français.");
  const french = new Signatory().sign(
    { ...template.envelope.header.action, language: "fr" },
    { ...(template.body as object), language: "fr",
      frame: { role: "predicate", arity: { mode: "fixed", count: 2 }, places: [{ index: 1 }, { index: 2 }] } },
  );
  await deliver(page, french, new Signatory().define("se " + base, "English alternative."));
  await page.goto("/word/" + base + "?lang=fr");
  await page.getByText("Place conversions", { exact: true }).click();
  await page.locator("#place-conversions").getByText("se " + base, { exact: true }).click();
  await expect(page.locator("article .prose")).toContainText("En français.");
  await page.getByText("Permanent link").click();
  await page.getByText("All definitions").click();
  await expect(page.locator("article .prose")).toContainText("En français.");
});

test("a language tab gets its own view refusal during a judgment refresh", async ({ page, browserName }) => {
  const spelling = browserName === "chromium" ? "tercitka" : "selcitka";
  const plain = new Signatory().define(spelling, "Written here.");
  await deliver(page, publication(new Signatory()), plain);
  const view = fixture().views.shun;
  await signIn(page, new Signatory(), { view });
  await openInApp(page, `/word/${spelling}?lang=en`);
  const oppose = page.locator(`article[data-key="${plain.envelope.id}"]`).getByRole("button", { name: "Oppose", exact: true });
  await expect(oppose).toHaveAttribute("aria-pressed", "false");

  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const words = "**/api/v1/words/**";
  await page.route(words, async route => {
    await held;
    await route.fulfill({ status: 422, json: {
      code: "view_not_offered", field: "view", event: view, message: "This server does not offer that view.",
    } });
  });
  try {
    await Promise.all([page.waitForRequest(words), oppose.click()]);
    await page.locator('.tabs a[href$="lang=all"]').click();
    await expect(page).toHaveURL(/lang=all$/);
    await expect(page.getByText("Reading definitions…", { exact: true })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.getByRole("region", { name: "View unavailable" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Back to the server's view" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: /retry|try again/i })).toHaveCount(0);
});
