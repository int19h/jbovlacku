import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createEvent, identityFromSeed, initializeCore } from "../../../packages/core/src/index.ts";
import { corePath, createIdentity, createSuccessor, fixture, PASSPHRASE, settledWord, tickHandoverApprovals } from "./helpers.ts";
import type { SignedGroup } from "../src/app/actions.ts";

const snapshot = "sha256:" + "a".repeat(64);
const newer = "sha256:" + "b".repeat(64);
const target = "jve1:" + "c".repeat(64);
const nonce = (n: number) => n.toString(16).padStart(32, "0");
const seed = (n: number) => new Uint8Array(32).fill(n);
const ordered = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : 1;
type Record = ReturnType<typeof createEvent>["envelope"];
const busy = { status: 503, json: { code: "busy", message: "The test server stopped answering." } };
const expired = { status: 410, json: { code: "snapshot_expired", message: "The snapshot expired." } };

test.beforeAll(async () => initializeCore(await readFile("packages/core/generated/jvc_runtime_bg.wasm")));
test.afterEach(async ({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

function judgments(key: Uint8Array, length: number, parents: string[] = [], first = target) {
  const records: Record[] = [];
  for (let n = 0; n < length; n++)
    records.push(createEvent(key, n ? [records[n - 1].id] : parents, nonce(n + 1), {
      kind: "judgment.set", target: n === 0 ? first : "jve1:" + nonce(n).repeat(2), value: "bless",
    }, null).envelope);
  return records;
}

async function followLink(page: Page, href: string) {
  await page.evaluate((href) => {
    const link = document.createElement("a");
    link.href = href;
    document.body.append(link);
    link.click();
    link.remove();
  }, href);
  await expect(page).toHaveURL((url) => url.pathname + url.search === href);
}

async function freshKey(page: Page) {
  await page.route("**/history-others-fixture", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>History fixture</title>" }),
  );
  await page.goto("/history-others-fixture");
  return page.evaluate(async ({ corePath, passphrase }) => {
    await (await import(corePath)).initializeCore();
    const { createKey } = await import(String("/src/data/keys.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { backup } = await createKey(passphrase);
    await new LocalStore().put("keys", "selected", backup);
    return backup;
  }, { corePath, passphrase: PASSPHRASE });
}

async function countSaved(page: Page, identity: string) {
  return page.evaluate(async (identity) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    const rows = [...await store.list("ownhistory"), ...await store.list("meta")];
    return new Set(rows.filter((row: any) => row?.header?.issuer === identity).map((row: any) => row.id)).size;
  }, identity);
}

for (const [depth, retry] of [[1, false], [2, false], [2, true]] as const) {
  test(`a new device resumes the earlier key after ${depth} transfer(s)${retry ? " with Retry" : ""}`, async ({ page, browserName }, info) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const current = await freshKey(page);
    const old = identityFromSeed(seed(151));
    const middle = identityFromSeed(seed(152));
    const { cukta1, cukta2, cukta3 } = fixture().definitions;
    const [middleTarget, currentTarget, oldTarget] = [cukta1, cukta2, cukta3].sort();
    const choice = depth === 2 ? oldTarget : target;
    const oldRecords = judgments(seed(151), 130, [], choice);
    const transfer = createEvent(seed(151), [oldRecords.at(-1)!.id], nonce(1000), {
      kind: "identity.transfer", successor: depth === 1 ? current.identity : middle,
    }, null).envelope;
    const lastAncestor = [...oldRecords, transfer].sort(ordered).at(-1)!.id;
    let later: Record;
    let n = 1100;
    do {
      later = createEvent(seed(151), [transfer.id], nonce(n++), {
        kind: "judgment.set", target: choice, value: "curse",
      }, null).envelope;
    } while (later.id <= lastAncestor);
    const middleRoot = createEvent(seed(152), [], nonce(1002), {
      kind: "identity.accept", transfer: transfer.id,
    }, null).envelope;
    const middleChoice = createEvent(seed(152), [middleRoot.id], nonce(1004), {
      kind: "judgment.set", target: middleTarget, value: "bless",
    }, null).envelope;
    const second = createEvent(seed(152), [middleChoice.id], nonce(1003), {
      kind: "identity.transfer", successor: current.identity,
    }, null).envelope;
    const acceptance = await page.evaluate(async ({ current, corePath, transfer, passphrase }) => {
      await (await import(corePath)).initializeCore();
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      return (await signWith(await unlockKey(current, passphrase), current.identity, [], {
        kind: "identity.accept", transfer,
      })).envelope;
    }, { current, corePath, transfer: depth === 1 ? transfer.id : second.id, passphrase: PASSPHRASE }) as Record;
    const native = depth === 2 ? await page.evaluate(async ({ current, acceptance, corePath, passphrase }) => {
      const core = await import(corePath);
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const key = await unlockKey(current, passphrase);
      const word = { language: "jbo", spelling: "cukta" };
      const action = { kind: "definition.publish", word: core.wordId(word), language: "en", parents: [], origin: "native" };
      const body = {
        word, language: "en", text: [["A new book definition"]], frame: null, operands: [], glosses: [], notes: [],
        etymology: { text: [], formation: null, compound: null }, examples: [],
        classification: { kind: "gismu", selmaho: [] }, labels: [], sources: [],
        license: { expression: "CC0-1.0", url: null, attribution: "Fixture" }, legacy: null,
      };
      const prepared = core.prepareSigning(current.identity, [acceptance.id], "7".repeat(32), action, body);
      return core.finishSigning(prepared, new Uint8Array(await crypto.subtle.sign("Ed25519", key, prepared.signing_bytes)));
    }, { current, acceptance, corePath, passphrase: PASSPHRASE }) : null;
    const currentChoice = native && await page.evaluate(async ({ current, id, currentTarget, passphrase }) => {
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({ myJudgmentsFirst: true, firstSignatureAcknowledged: true });
      return (await signWith(await unlockKey(current, passphrase), current.identity, [id], {
        kind: "judgment.set", target: currentTarget, value: "bless",
      })).envelope;
    }, { current, id: native.envelope.id, currentTarget, passphrase: PASSPHRASE });
    const byKey = new Map<string, Record[]>([
      [old, [...oldRecords, transfer, later]],
      [middle, [middleRoot, middleChoice, second]],
      [current.identity, native && currentChoice ? [acceptance, native.envelope, currentChoice] : [acceptance]],
    ]);
    const cuts: (string | null)[] = [];
    let link = "recognized";
    let stop = true;
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    await page.route("**/api/v1/{identity-heads,events,manifest,identities}**", async (route) => {
      const url = new URL(route.request().url());
      const id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
      if (url.pathname.endsWith("/manifest")) return route.fallback();
      if (url.pathname.includes("/events/")) {
        const record = [...byKey.values()].flat().find((row) => row.id === id);
        return record ? route.fulfill({ json: record }) : route.fallback();
      }
      const records = byKey.get(id);
      if (!records) return route.fallback();
      if (url.pathname.includes("/identity-heads/"))
        return route.fulfill({ json: { identity: id, snapshot, heads: [records.at(-1)!.id], next: null } });
      if (!url.pathname.endsWith("/activity"))
        return route.fulfill({ json: {
          snapshot: url.searchParams.get("snapshot") ?? snapshot, view: url.searchParams.get("view") ?? undefined,
          identity: id, actor: old, profile: { state: "none", claims: [] }, counts: {},
          suspended: link === "suspended", compromised: false, retired: id !== current.identity && link !== "unfinished",
          successor: id === current.identity || link === "unfinished" || (id === old && link === "rejected") ? null : id === old && depth === 2 ? middle : current.identity,
        } });
      const after = url.searchParams.get("after");
      if (id === old) {
        cuts.push(after);
        if (stop && after) {
          await gate;
          return route.fulfill(busy);
        }
      }
      const remaining = [...records].sort(ordered).filter((event) => !after || event.id > after);
      const envelopes = remaining.slice(0, id === old && remaining.length > 1 && after ? remaining.length - 1 : 128);
      return route.fulfill({ json: {
        snapshot, identity: id, history: "accepted", envelopes,
        next: remaining.length > envelopes.length ? envelopes.at(-1)!.id : null,
      } });
    });
    if (depth === 2) {
      await page.route("**/api/v1/words/**", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), calculation: null, layers: [], scores: [] } });
      });
      await page.route("**/api/v1/events", (route) => route.fulfill(busy));
      await page.goto("/identity");
      await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
      await page.getByRole("button", { name: "Unlock", exact: true }).click();
      await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
      await followLink(page, "/word/cukta?lang=en");
    } else await page.goto("/trust");
    const notice = page.getByRole("region", { name: "Signing history" });
    await expect(notice).toContainText("Loading history from your earlier key.");
    await expect(notice).toContainText("Saved 128 records.");
    expect(await countSaved(page, old)).toBe(128);
    if (depth === 2)
      await expect.soft(page.locator(`article.definition[data-key="${middleTarget}"]`).getByRole("button", { name: "Endorse" }))
        .toHaveAttribute("aria-pressed", "true", { timeout: 4000 });
    if (native) {
      const evaluated = await (await page.request.get("/api/v1/manifest")).json();
      await page.evaluate(async ({ current, old, corePath, evaluated, native }) => {
        await (await import(corePath)).initializeCore();
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { OwnState } = await import(String("/src/app/context.ts"));
        const { definitionStatus } = await import(String("/src/components/status.ts"));
        const store = new LocalStore();
        const session = { identity: current.identity, storageAvailable: true, subscribe() {}, signingDisabled: async () => null };
        const own = new OwnState(store, session, () => true);
        const article = document.createElement("article");
        article.setAttribute("aria-label", "Current definition");
        document.body.append(article);
        const { notes, actions, own: status } = definitionStatus(
          { own, session, delivery: { unfinished: () => [], follow: () => () => {} } }, article, native,
          { snapshot: evaluated.snapshot, view: evaluated.view, assignments: [],
            statuses: [{ event: native.envelope.id, state: "active", authority: "native", controller: old, frontier: [], reasons: [] }] },
          { signal: new AbortController().signal },
        );
        article.append(notes, actions, status);
      }, { current, old, corePath, evaluated, native });
      await expect.soft(page.getByRole("article", { name: "Current definition" }).getByRole("button", { name: /^Retire/ })).toBeVisible({ timeout: 4000 });
    }
    if (browserName === "chromium" && depth === 1)
      await page.screenshot({ path: info.outputPath("earlier-key-390.png") });

    const endorse = (id: string) => page.locator(`article.definition[data-key="${id}"]`).getByRole("button", { name: "Endorse" });
    if (depth === 1) {
      const attempt = await page.evaluate(async ({ corePath, current, target, passphrase }) => {
        await (await import(corePath)).initializeCore();
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { Signer } = await import(String("/src/app/actions.ts"));
        const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
        const { unlockKey } = await import(String("/src/data/keys.ts"));
        const store = new LocalStore();
        const signer = new Signer({
          backup: current, workingKey: await unlockKey(current, passphrase),
          storageAvailable: true, preferences: { peers: [] }, signingDisabled: async () => null, touch() {}, store,
        }, new DeliveryEngine(store), () => true);
        const fixed = await signer.sign([{ action: { kind: "judgment.set", target: "jve1:" + "d".repeat(64), value: "bless" }, body: null }]);
        fixed.action.release();
        const failure = await signer.sign([{
          action: { kind: "judgment.set", target, value: "curse" }, body: null, checkHistory() {},
        }]).then(() => "", (error: Error) => error.message);
        return { parents: JSON.parse(fixed.items[0].transport).envelope.header.previous, failure };
      }, { corePath, current, target, passphrase: PASSPHRASE });
      expect(attempt.parents).toEqual([acceptance.id]);
      expect(attempt.failure).toContain("Finish loading history from your earlier key");
    } else {
      await expect.soft(page.getByText(/Earlier choices are still loading/)).toBeVisible({ timeout: 2500 });
      await followLink(page, "/trust");
      await followLink(page, "/word/cukta?lang=en");
      for (const id of [middleTarget, currentTarget])
        await expect.soft(endorse(id)).toHaveAttribute("aria-pressed", "true", { timeout: 2500 });
      // The next read must paint the clear while the earlier page is still held.
      await endorse(middleTarget).click();
      await expect.soft(endorse(middleTarget)).toHaveAttribute("aria-pressed", "false", { timeout: 2500 });
      await expect.soft(endorse(middleTarget)).toBeEnabled({ timeout: 2500 });
      expect.soft(cuts).toHaveLength(2);
    }
    release();
    await expect(notice).toContainText("The test server stopped answering.");
    await expect(notice.getByRole("button", { name: "Retry" })).toBeVisible();
    if (depth === 2) {
      const again = notice.getByRole("button", { name: "Retry" });
      await expect(page.getByText(/Earlier choices were not loaded/)).toBeVisible();
      await expect(endorse(currentTarget)).toHaveAttribute("aria-pressed", "true");
      if (retry) {
        stop = false;
        await again.click();
        await expect(notice).toBeHidden();
        await expect(page.getByText(/This order uses the judgments available/)).toBeVisible();
        await expect(page.getByText(/Earlier choices (are still loading|were not loaded)/)).toHaveCount(0);
        const dunda = fixture().definitions.dunda1;
        for (const state of ["suspended", "unfinished"]) {
          await followLink(page, "/word/dunda?lang=en");
          await expect(endorse(dunda)).toHaveAttribute("aria-pressed", "false");
          link = state;
          await endorse(dunda).click();
          const suspended = state === "suspended";
          await expect(notice).toContainText(suspended ? "suspended the link" : "Finish loading history");
          await expect(again).toBeVisible({ visible: !suspended });
          await expect.soft(endorse(dunda)).not.toHaveAttribute("aria-pressed", "false");
          await expect(page.getByText(suspended ? /This order uses .*suspended the link/ : /Earlier choices were not loaded/)).toBeVisible();
          await followLink(page, "/word/cukta?lang=en");
          await settledWord(page);
          await expect.soft(page.getByText(suspended ? /This order uses .*suspended the link/ : /Earlier choices were not loaded/)).toBeVisible();
          await expect.soft(page.locator(`article.definition[data-key="${oldTarget}"]`)).toContainText("Your judgment is unknown here");
          link = "recognized";
          await followLink(page, "/word/dunda?lang=en");
          await settledWord(page);
          await expect.soft(notice).toBeHidden();
          await expect(endorse(dunda)).toHaveAttribute("aria-pressed", "false");
        }
        await followLink(page, "/word/cukta?lang=en");
        link = "rejected";
        await page.reload();
        await settledWord(page);
        await expect(endorse(currentTarget)).toHaveAttribute("aria-pressed", "true");
        await expect(endorse(oldTarget)).toHaveAttribute("aria-pressed", "false");
        await expect(notice).toBeHidden();
        return;
      }
      await followLink(page, "/identity");
      await page.getByText("Offline signing", { exact: true }).click();
      await page.getByLabel("Sign from history saved in this browser only").check();
      await followLink(page, "/word/cukta?lang=en");
      await expect.soft(page.getByText(/Earlier choices were not loaded/)).toBeVisible({ timeout: 2500 });
    }
    stop = false;
    await page.reload();
    const result = await page.evaluate(async ({ corePath, current, target, later }) => {
      await (await import(corePath)).initializeCore();
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { deriveRegisters, loadOwnHistory } = await import(String("/src/data/history.ts"));
      const history = await loadOwnHistory(new LocalStore(), current.identity, { registers: true });
      return {
        complete: history.complete, choice: deriveRegisters(history, target).judgments.get(target),
        later: history.events.has(later), links: history.inherited?.size,
      };
    }, { corePath, current, target: choice, later: later.id });
    expect(result).toEqual({
      complete: true, choice: { known: true, value: "bless", conflicted: false, events: [oldRecords[0].id] },
      later: false, links: depth,
    });
    if (depth === 2) {
      await page.reload();
      await settledWord(page);
      const ordered = await page.locator("article.definition").evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.key));
      expect(ordered.indexOf(oldTarget)).toBeLessThan(ordered.indexOf(middleTarget));
      await expect(page.getByText(/Earlier choices (are still loading|were not loaded)/)).toHaveCount(0);
    }
    expect(cuts.slice(0, 3)).toEqual([null, [...byKey.get(old)!].sort(ordered)[127].id, cuts[1]]);
    expect(await countSaved(page, old)).toBe(131);
    expect(cuts).not.toContain(lastAncestor);
    const unfinished = await page.evaluate(async (old) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      return !!(await new LocalStore().get("keys", `own-load:${old}`))?.pending;
    }, old);
    expect(unfinished).toBe(false);
  });
}

for (const mode of ["slow", "lost", "expired", "lost after expiry"] as const) {
  test(`handover with a mirror that is ${mode}`, async ({ page }) => {
    const identity = (await freshKey(page)).identity;
    const { records, head } = await page.evaluate(async ({ identity, corePath, passphrase, target }) => {
      await (await import(corePath)).initializeCore();
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const store = new LocalStore();
      await store.setPreferences({ peers: [
        { id: "self", base: "/api/v1", label: "this server" },
        { id: "mirror", base: "/mirror/api/v1", label: "Mirror" },
      ] });
      const key = await unlockKey(await store.get("keys", "selected"), passphrase);
      const records = [];
      let heads: string[] = [];
      for (let n = 0; n < 8; n++) {
        const { envelope } = await signWith(key, identity, heads, { kind: "judgment.set", target, value: "bless" });
        records.push(envelope);
        heads = [envelope.id];
      }
      return { records, head: heads[0] };
    }, { identity, corePath, passphrase: PASSPHRASE, target }) as { records: Record[]; head: string };
    const sorted = [...records].sort(ordered);
    let captures = 0;
    let mirrorDown = false;
    let homeRequests = 0;
    const cuts: (string | null)[] = [];
    if (mode === "slow") await page.addInitScript(() => {
      const origin = Date.now();
      let elapsed = 0;
      const deadlines = new Map<AbortController, number>();
      const fetchPage = window.fetch.bind(window);
      Date.now = () => origin + elapsed;
      AbortSignal.timeout = (milliseconds) => {
        const controller = new AbortController();
        deadlines.set(controller, elapsed + milliseconds);
        return controller.signal;
      };
      window.fetch = async (input, init) => {
        const result = await fetchPage(input, init);
        const url = String(input);
        if (url.includes("/mirror/api/v1/") && !url.includes("/identity-heads/")) {
          elapsed += 15000;
          for (const [controller, deadline] of deadlines) {
            if (deadline > elapsed) continue;
            controller.abort(new DOMException("Timed out.", "TimeoutError"));
            deadlines.delete(controller);
          }
          init?.signal?.throwIfAborted();
        }
        return result;
      };
    });
    await page.route("**/mirror/api/v1/events/**", (route) => {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").at(-1)!);
      return route.fulfill({ json: records.find((record) => record.id === id) });
    });
    await page.route("**/api/v1/identity-heads/**", (route) => {
      const mirror = route.request().url().includes("/mirror/");
      if (!mirror) homeRequests++;
      if (mirror && (++captures > 1 && mode === "lost after expiry" || mirrorDown)) return route.fulfill(busy);
      return route.fulfill({ json: { identity, snapshot: mirror && captures > 1 ? newer : snapshot, next: null, heads: mirror ? [mode === "expired" && captures === 1 ? records.at(-2)!.id : head] : [] } });
    });
    await page.route("**/mirror/api/v1/identities/**", (route) => {
      const query = new URL(route.request().url()).searchParams;
      if (!query.has("envelopes")) return route.fulfill({ json: {
        identity, snapshot: query.get("snapshot"), history: "accepted",
        view: target, items: [], next: null,
      } });
      const after = query.get("after");
      cuts.push(after);
      if (cuts.length === 2 && mode === "lost") return route.fulfill(busy);
      if (cuts.length === 2 && (mode === "expired" || mode === "lost after expiry"))
        return route.fulfill(expired);
      const remaining = sorted.filter((record) => !after || record.id > after);
      const envelopes = remaining.slice(0, 1);
      return route.fulfill({ json: {
        identity, snapshot: query.get("snapshot"), history: "accepted", envelopes,
        next: remaining.length > 1 ? envelopes[0].id : null,
      } });
    });
    await page.goto("/identity/transfer");
    const region = page.getByRole("region", { name: "Known history", exact: true });
    if (mode.startsWith("lost")) {
      await expect(region).toContainText("Mirror: incomplete: The test server stopped answering.");
      await expect(region).not.toContainText("Mirror: did not answer");
      await expect(region.getByRole("button", { name: "Retry" })).toBeVisible();
      expect(await countSaved(page, identity)).toBe(1);
      if (mode === "lost") {
        const previous = homeRequests;
        mirrorDown = true;
        await page.reload();
        await expect(region).toContainText("Mirror: did not answer");
        await expect(region).not.toContainText("Resume the history check");
        expect(homeRequests).toBeGreaterThan(previous);
        await page.goto("/trust");
        await expect(page.getByRole("region", { name: "Signing history" })).toBeHidden();
        const signed = await page.evaluate(async ({ corePath, passphrase, target }) => {
          await (await import(corePath)).initializeCore();
          const { LocalStore } = await import(String("/src/data/store.ts"));
          const { Signer } = await import(String("/src/app/actions.ts"));
          const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
          const { unlockKey } = await import(String("/src/data/keys.ts"));
          const store = new LocalStore();
          await store.setPreferences({ peers: [{ id: "self", base: "/api/v1", label: "this server" }] });
          const backup = await store.get("keys", "selected");
          const session = { backup, workingKey: await unlockKey(backup, passphrase),
            storageAvailable: true, preferences: { peers: [] }, signingDisabled: async () => null, touch() {}, store };
          const parents = [];
          for (const offline of [false, true]) {
            const group = await new Signer(session, new DeliveryEngine(store), () => offline)
              .sign([{ action: { kind: "judgment.set", target, value: "bless" }, body: null }]);
            group.action.release();
            parents.push(JSON.parse(group.items[0].transport).envelope.header.previous.length);
          }
          return parents;
        }, { corePath, passphrase: PASSPHRASE, target });
        expect(signed).toEqual([0, 1]);
      }
    } else {
      await expect(region).toContainText("Mirror: one head, scan complete.");
      expect(await countSaved(page, identity)).toBe(records.length);
      expect(captures).toBeGreaterThan(1);
      if (mode === "slow")
        expect(cuts.length * 15000).toBeGreaterThanOrEqual(120000);
    }
    expect(cuts.slice(0, 2)).toEqual([null, sorted[0].id]);
  });
}

test("an approved handover stops when the home server answers then disappears", async ({ page }) => {
  const backup = await freshKey(page);
  const [parent, head] = await page.evaluate(async ({ backup, corePath, passphrase, target }) => {
    await (await import(corePath)).initializeCore();
    const { unlockKey } = await import(String("/src/data/keys.ts"));
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { signWith } = await import(String("/src/data/lifecycle.ts"));
    const key = await unlockKey(backup, passphrase);
    const action = { kind: "judgment.set", target, value: "bless" };
    const { envelope: parent } = await signWith(key, backup.identity, [], action);
    const { envelope: head } = await signWith(key, backup.identity, [parent.id], action);
    await (await import(String("/test/seed-own.ts"))).seedOwn(new LocalStore(), backup.identity, [parent]);
    return [parent, head];
  }, { backup, corePath, passphrase: PASSPHRASE, target });
  let checking = false;
  let captures = 0;
  await page.route("**/api/v1/identity-heads/**", (route) =>
    !checking || ++captures === 1
      ? route.fulfill({ json: { snapshot, identity: backup.identity, heads: [checking ? head.id : parent.id], next: null } })
      : route.fulfill(busy),
  );
  await page.route("**/api/v1/identities/**/activity**", (route) => route.fulfill(expired));
  await page.route(`**/api/v1/events/${encodeURIComponent(head.id)}**`, (route) => route.fulfill(expired));
  const known = page.getByRole("region", { name: "Known history", exact: true });
  await page.goto("/identity");
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Start", exact: true }).click();
  await expect(known).toContainText("One known head");
  await createSuccessor(page);
  await tickHandoverApprovals(page);
  await page.evaluate(() => {
    const sign = crypto.subtle.sign.bind(crypto.subtle);
    (window as any).historySignatures = 0;
    crypto.subtle.sign = (...args) => {
      (window as any).historySignatures++;
      return sign(...args);
    };
  });
  checking = true;
  await page.getByRole("button", { name: "Sign the handover" }).click();
  await expect(known).toContainText("incomplete: The test server stopped answering.");
  await expect(known).not.toContainText("did not answer");
  expect(captures).toBe(2);
  const saved = await page.evaluate(async (identity) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const store = new LocalStore();
    return {
      heads: await store.get("heads", identity),
      outbox: (await store.list("outbox")).length,
      signatures: (window as any).historySignatures,
    };
  }, backup.identity);
  expect(saved).toEqual({ heads: [parent.id], outbox: 0, signatures: 0 });
});

test("an online theft notice requires the mirror's answer", async ({ page }) => {
  const { identity } = await freshKey(page);
  await page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().setPreferences({ peers: [
      { id: "self", base: "/api/v1", label: "this server" },
      { id: "mirror", base: "/mirror/api/v1", label: "Mirror" },
    ] });
  });
  await page.route("**/mirror/api/v1/**", (route) => route.abort());
  await page.goto(`/identity/compromise?key=${encodeURIComponent(identity)}`);
  await expect(page.locator("main")).toContainText("Mirror: No connection to the server.");
  await expect(page.locator("main")).toContainText("A compromise notice needs a complete scan of every configured peer.");
  await expect(page.getByRole("button", { name: "Sign the notice" })).toHaveCount(0);
});

for (const gap of [false, true]) {
  test(`offline lifecycle checks keep ${gap ? "a saved home gap" : "an unanswered home server"} unfinished`, async ({ page }) => {
    const { identity } = await freshKey(page);
    const [parent, child] = await page.evaluate(async ({ corePath, passphrase }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const { unlockKey } = await import(String("/src/data/keys.ts"));
      const store = new LocalStore();
      await store.setPreferences({ peers: [
        { id: "self", base: "/api/v1", label: "this server" },
        { id: "mirror", base: "/mirror/api/v1", label: "Mirror" },
      ] });
      await (await import(corePath)).initializeCore();
      const backup = await store.get("keys", "selected");
      const key = await unlockKey(backup, passphrase);
      const action = { kind: "identity.merge" };
      const { envelope: parent } = await signWith(key, backup.identity, [], action);
      const { envelope: child } = await signWith(key, backup.identity, [parent.id], action);
      return [parent, child];
    }, { corePath, passphrase: PASSPHRASE });
    let requests = 0;
    let newest = false;
    let mirrorNew = false;
    await page.route("**/api/v1/identity-heads/**", (route) => {
      requests++;
      const mirror = route.request().url().includes("/mirror/");
      if (!mirror && !gap) return route.fulfill(busy);
      return route.fulfill({ json: { identity, snapshot, heads: mirror ? (mirrorNew ? [child.id] : gap ? [] : [parent.id]) : [newest ? child.id : parent.id], next: null } });
    });
    await page.route("**/api/v1/{identities/**/activity,events/*}**", (route) => {
      requests++;
      const url = route.request().url();
      if (url.includes("/mirror/") && mirrorNew)
        return route.fulfill({ json: url.includes("/events/") ? child : { identity, snapshot, history: "accepted", envelopes: [parent, child].sort(ordered), next: null } });
      return newest ? route.fulfill(busy) : route.fulfill({ json: { identity, snapshot, history: "accepted", envelopes: [parent], next: null } });
    });
    await page.goto("/identity/transfer");
    const known = page.getByRole("region", { name: "Known history", exact: true });
    await expect(known).toContainText(gap ? "One known head" : "The test server stopped answering");
    if (gap) {
      mirrorNew = true;
      await page.reload();
      await expect(known).toContainText("Mirror: one head, scan complete.");
      const heads = await page.evaluate(async (identity) => {
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { loadOwnHistory } = await import(String("/src/data/history.ts"));
        return (await loadOwnHistory(new LocalStore(), identity, { offline: true })).frontier;
      }, identity);
      expect.soft(heads).toEqual([parent.id]);
      newest = true;
      await page.reload();
      await expect(known).toContainText("incomplete:");
    } else {
      const attempts = await page.evaluate(async ({ corePath, passphrase }) => {
        await (await import(corePath)).initializeCore();
        const { LocalStore } = await import(String("/src/data/store.ts"));
        const { Signer } = await import(String("/src/app/actions.ts"));
        const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
        const { unlockKey } = await import(String("/src/data/keys.ts"));
        const store = new LocalStore();
        const backup = await store.get("keys", "selected");
        const session = { backup, workingKey: await unlockKey(backup, passphrase), store,
          storageAvailable: true, preferences: { peers: [] }, signingDisabled: async () => null, touch() {} };
        return Promise.all([true, false].map((offline) => new Signer(session, new DeliveryEngine(store), () => offline)
          .sign([{ action: { kind: "judgment.set", target: "jve1:" + "d".repeat(64), value: "bless" }, body: null }])
          .then((group: SignedGroup) => { group.action.release(); return "signed"; }, (error: Error) => error.message)));
      }, { corePath, passphrase: PASSPHRASE });
      for (const attempt of attempts) expect.soft(attempt).toContain("Finish loading your signing history");
    }
    await followLink(page, "/identity");
    await page.getByText("Offline signing", { exact: true }).click();
    await page.getByLabel("Sign from history saved in this browser only").check();
    const before = requests;
    await followLink(page, "/identity/transfer");
    await expect.soft(known).toContainText("This browser has not finished loading", { timeout: 2500 });
    await followLink(page, `/identity/compromise?key=${encodeURIComponent(identity)}`);
    await expect.soft(page.locator("main")).toContainText("This browser has not finished loading", { timeout: 2500 });
    await expect.soft(page.getByText("Other records of this key may be missing from this list.")).toBeVisible({ timeout: 2500 });
    await expect(page.locator("#h-preview")).toHaveCount(0);
    expect(requests).toBe(before);
  });
}

test("handover still requires a head discarded during the second server check", async ({ page }) => {
  const backup = await freshKey(page);
  const head = await page.evaluate(async ({ backup, corePath, passphrase, target }) => {
    await (await import(corePath)).initializeCore();
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { unlockKey } = await import(String("/src/data/keys.ts"));
    const { outboxItem, signWith } = await import(String("/src/data/lifecycle.ts"));
    const store = new LocalStore();
    await store.setPreferences({ peers: [
      { id: "self", base: "/api/v1", label: "this server" },
      { id: "mirror", base: "/mirror/api/v1", label: "Mirror" },
    ] });
    const key = await unlockKey(backup, passphrase);
    const transport = await signWith(key, backup.identity, [], { kind: "judgment.set", target, value: "bless" });
    await store.queueGroup([{ ...outboxItem(transport, "test", 0, {}), stopped: true }]);
    return transport.envelope.id;
  }, { backup, corePath, passphrase: PASSPHRASE, target });

  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  await page.route("**/api/v1/identity-heads/**", async (route) => {
    const mirror = route.request().url().includes("/mirror/");
    if (mirror) await gate;
    await route.fulfill({ json: { identity: backup.identity, snapshot, next: null, heads: mirror ? [] : [head] } });
  });
  const checking = page.waitForRequest("**/mirror/api/v1/identity-heads/**");
  await page.goto("/identity/transfer");
  await checking;
  const tab = await page.context().newPage();
  await tab.goto("/about");
  await tab.evaluate(async (head) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    await new LocalStore().discardOutbox(head);
  }, head);
  await tab.close();
  release();
  const known = page.getByRole("region", { name: "Known history", exact: true });
  await expect(known).toContainText("The saved history changed during the check.");
  await expect(known.getByRole("button", { name: "Retry" })).toBeVisible();
});

for (const home of [true, false]) {
  test(`lifecycle records from ${home ? "home" : "the mirror"} link to the acceptance`, async ({ page }) => {
    const { identity } = await freshKey(page);
    const { root, transfer, accept, notice } = await page.evaluate(async ({ corePath, passphrase }) => {
      await (await import(corePath)).initializeCore();
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const { createKey, unlockKey } = await import(String("/src/data/keys.ts"));
      const { signWith } = await import(String("/src/data/lifecycle.ts"));
      const store = new LocalStore();
      await store.setPreferences({ peers: [
        { id: "self", base: "/api/v1", label: "this server" },
        { id: "mirror", base: "/mirror/api/v1", label: "Mirror" },
      ] });
      const backup = await store.get("keys", "selected");
      const key = await unlockKey(backup, passphrase);
      const next = await createKey(passphrase);
      const { envelope: root } = await signWith(key, backup.identity, [], { kind: "identity.merge" });
      const { envelope: transfer } = await signWith(key, backup.identity, [root.id], { kind: "identity.transfer", successor: next.backup.identity });
      const { envelope: accept } = await signWith(next.key, next.backup.identity, [], { kind: "identity.accept", transfer: transfer.id });
      const { envelope: notice } = await signWith(key, backup.identity, [transfer.id], { kind: "identity.compromise", safe: [] });
      return { root, transfer, accept, notice };
    }, { corePath, passphrase: PASSPHRASE });
    let malformed = !home;
    await page.route("**/api/v1/identity-heads/**", (route) => {
      const url = new URL(route.request().url());
      const who = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const mirror = url.pathname.startsWith("/mirror");
      if (mirror && malformed) return route.fulfill({ json: {} });
      const heads = mirror === home ? [] : [who === identity ? home ? transfer.id : notice.id : accept.id];
      return route.fulfill({ json: { snapshot, identity: who, heads, next: null } });
    });
    await page.route("**/api/v1/identities/**/activity**", (route) => {
      const url = new URL(route.request().url());
      const who = decodeURIComponent(url.pathname.split("/").at(-2)!);
      const remaining = (who === identity ? [root, transfer, ...home ? [] : [notice]] : [accept]).sort(ordered)
        .filter((event) => event.id > (url.searchParams.get("after") ?? ""));
      const envelopes = remaining.slice(0, 1);
      return route.fulfill({ json: { snapshot, identity: who, history: "accepted", envelopes,
        next: remaining.length > 1 ? envelopes[0].id : null } });
    });
    const known = page.getByRole("region", { name: "Known history", exact: true });
    await page.goto("/identity/transfer");
    if (!home) {
      await expect(known).toContainText("Mirror: incomplete:");
      await expect(known).not.toContainText("Mirror: did not answer");
      malformed = false;
      await known.getByRole("button", { name: "Retry" }).click();
      await expect(known).toContainText("A transfer by this key already exists on Mirror");
      await expect(known).toContainText("A compromise notice by this key exists on Mirror");
      await expect(known).toContainText("Mirror: authenticated acceptance");
    }
    const accepted = known.getByRole("link", { name: accept.id });
    const paths = `**/api/v1/events/${encodeURIComponent(accept.id)}**`;
    await page.context().route(paths, (route) => route.fulfill({ json: accept }));
    await expect(accepted).toBeVisible({ timeout: 4000 });
    await expect(known.getByRole("button", { name: "Retry" })).toHaveCount(0);
    if (home) {
      await accepted.click();
      await expect(page.locator("main h1")).toHaveText("Signed identity.accept record", { timeout: 2500 });
    } else {
      await expect(accepted).toHaveAttribute("target", "_blank", { timeout: 2500 });
      const popup = page.waitForEvent("popup", { timeout: 4000 });
      await accepted.click();
      const mirror = await popup;
      await expect(mirror).toHaveURL(new URL(`/mirror/api/v1/events/${encodeURIComponent(accept.id)}`, page.url()).href);
      await expect(mirror.locator("body")).toContainText(accept.id);
      await mirror.close();
    }
  });
}

test("both lifecycle saves reject heads that changed after the read", async ({ page }) => {
  const old = await freshKey(page);
  const outcome = await page.evaluate(async ({ corePath, old, passphrase }) => {
    await (await import(corePath)).initializeCore();
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { createKey, unlockKey } = await import(String("/src/data/keys.ts"));
    const { signWith, outboxItem, queueCompromise, queueHandover } = await import(String("/src/data/lifecycle.ts"));
    const store = new LocalStore();
    const next = await createKey(passphrase);
    const key = await unlockKey(old, passphrase);
    const identity = old.identity;
    const transfer = await signWith(key, identity, [], { kind: "identity.transfer", successor: next.backup.identity });
    const accept = await signWith(next.key, next.backup.identity, [], { kind: "identity.accept", transfer: transfer.envelope.id });
    const notice = await signWith(key, identity, [], { kind: "identity.compromise", safe: [] });
    const other = await signWith(key, identity, [], { kind: "identity.merge" });
    await new LocalStore().queueGroup([outboxItem(other, "other", 0, {})]);
    const stale = [];
    for (const save of [
      () => queueCompromise(store, outboxItem(notice, "notice", 0, {}), []),
      () => queueHandover(store, {
        transfer: outboxItem(transfer, "handover", 0, {}), accept: outboxItem(accept, "handover", 1, {}),
        expectedHeads: [], successorTested: false, old, successor: next.backup,
      }),
    ]) stale.push(await save().then(() => "", (error: Error) => error.message));
    return { stale, heads: await store.get("heads", identity), expected: [other.envelope.id] };
  }, { corePath, old, passphrase: PASSPHRASE });
  expect(outcome.stale).toEqual([expect.stringContaining("history changed during signing"), expect.stringContaining("history changed during signing")]);
  expect(outcome.heads).toEqual(outcome.expected);
});

test("reaching the transfer leaves no unfinished read of the earlier key", async ({ page }) => {
  const retired = seed(173);
  const identity = identityFromSeed(retired);
  const transfer = createEvent(retired, [], nonce(1), {
    kind: "identity.transfer", successor: identityFromSeed(seed(174)),
  }, null).envelope;
  let extra: Record;
  let n = 2;
  do {
    extra = createEvent(retired, [transfer.id], nonce(n++), { kind: "identity.merge" }, null).envelope;
  } while (extra.id < transfer.id);
  await page.route("**/api/v1/identity-heads/**", (route) =>
    route.fulfill({ json: { snapshot, identity, heads: [extra.id], next: null } }),
  );
  let pages = 0;
  await page.route("**/api/v1/identities/**/activity**", (route) => {
    pages++;
    return route.fulfill({ json: { snapshot, identity, history: "accepted", envelopes: [transfer], next: transfer.id } });
  });
  await page.goto("/about");
  const result = await page.evaluate(async ({ corePath, identity, transfer }) => {
    await (await import(corePath)).initializeCore();
    const { LocalStore, ownLoadKey } = await import(String("/src/data/store.ts"));
    const { loadOwnHistory } = await import(String("/src/data/history.ts"));
    const store = new LocalStore();
    const history = await loadOwnHistory(store, identity, { transfer });
    const ordinary = await loadOwnHistory(store, identity, { offline: true });
    return {
      retained: history.events.has(transfer),
      pending: !!(await store.get("keys", ownLoadKey(identity)))?.pending,
      complete: !!(await store.get("keys", ownLoadKey(identity)))?.complete,
      ordinary: { complete: ordinary.complete, heads: ordinary.storedHeads },
      staged: (await store.list("meta")).some((entry: any) => entry?.pending),
    };
  }, { corePath, identity, transfer: transfer.id });
  expect(pages).toBe(1);
  expect(result).toEqual({ retained: true, pending: false, complete: false, staged: false,
    ordinary: { complete: false, heads: [] } });
});

test("a new key and its offline handover are complete when they are saved", async ({ page }) => {
  const { identity } = await createIdentity(page);
  const result = await page.evaluate(async ({ identity, passphrase }) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { loadOwnHistory } = await import(String("/src/data/history.ts"));
    const { createKey, unlockKey } = await import(String("/src/data/keys.ts"));
    const { outboxItem, queueHandover, signWith } = await import(String("/src/data/lifecycle.ts"));
    const store = new LocalStore();
    const old = await store.get("keys", "selected");
    const read = (key: string) => loadOwnHistory(store, key, { offline: true, committed: true });
    const initial = await read(identity);
    await store.installIdentity(old, "restore");
    const restored = await read(identity);
    const next = await createKey(passphrase);
    const transfer = await signWith(await unlockKey(old, passphrase), identity, [], { kind: "identity.transfer", successor: next.backup.identity });
    const accept = await signWith(next.key, next.backup.identity, [], { kind: "identity.accept", transfer: transfer.envelope.id });
    await queueHandover(store, {
      old, successor: next.backup, successorTested: true, expectedHeads: [], expectedRevision: restored.revision,
      transfer: outboxItem(transfer, transfer.envelope.id, 0, {}), accept: outboxItem(accept, transfer.envelope.id, 1, {}),
    });
    const successor = await read(next.backup.identity);
    const choices = (id: string) => loadOwnHistory(store, id, { offline: true, registers: true });
    const one = await choices(next.backup.identity);
    const third = await createKey(passphrase);
    const handover = await signWith(next.key, next.backup.identity, successor.frontier, { kind: "identity.transfer", successor: third.backup.identity });
    const second = await signWith(third.key, third.backup.identity, [], { kind: "identity.accept", transfer: handover.envelope.id });
    await queueHandover(store, {
      old: next.backup, successor: third.backup, successorTested: true, expectedHeads: successor.frontier, expectedRevision: one.revision,
      transfer: outboxItem(handover, "second", 0, {}), accept: outboxItem(second, "second", 1, {}),
    });
    const two = await choices(third.backup.identity);
    const online = await loadOwnHistory(store, third.backup.identity, { registers: true });
    return { links: [one, two, online].map(h => h.inherited.size), initial: initial.complete, restored: restored.complete, successor: successor.complete, heads: successor.frontier, accept: accept.envelope.id };
  }, { identity, passphrase: PASSPHRASE });
  expect(result).toMatchObject({ links: [1, 2, 2], initial: true, restored: true, successor: true, heads: [result.accept] });
});

for (const end of ["finished", "failed"]) {
  test(`an earlier read that ${end} clears its running notice without a subscriber`, async ({ page }) => {
    const old = seed(181);
    const current = seed(182);
    const identity = identityFromSeed(current);
    const transfer = createEvent(old, [], nonce(1), { kind: "identity.transfer", successor: identity }, null).envelope;
    const accept = createEvent(current, [], nonce(2), { kind: "identity.accept", transfer: transfer.id }, null).envelope;
    await freshKey(page);
    await page.evaluate(async ({ corePath, identity, transfer, accept, snapshot, end }) => {
      await (await import(corePath)).initializeCore();
      const { OwnState } = await import(String("/src/app/context.ts"));
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore("notice-owner");
      const { seedOwn } = await import(String("/test/seed-own.ts"));
      await seedOwn(store, identity, [accept]);
      let status: any;
      const output = document.createElement("output");
      document.body.append(output);
      const own = new OwnState(store, { identity, storageAvailable: true, subscribe() {} }, () => false, (value: any) => {
        status = value;
        output.textContent = value ? value.cause ?? "running" : "finished";
      });
      let reached!: () => void;
      const activity = new Promise<void>((resolve) => { reached = resolve; });
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const retired = transfer.header.issuer;
      const event = (url: URL) => decodeURIComponent(url.pathname.split("/").at(-1)!);
      let unavailable = end === "failed";
      window.fetch = async (input, options) => {
        const url = new URL(String(input), location.origin);
        if (url.pathname.includes("/identity-heads/"))
          return Response.json({ snapshot, identity: event(url), heads: [event(url) === identity ? accept.id : transfer.id], next: null });
        if (url.pathname.endsWith("/manifest"))
          return Response.json({ snapshot, view: accept.id, manifest: {}, packages: [] });
        if (url.pathname.includes("/events/")) return Response.json(event(url) === accept.id ? accept : transfer);
        if (!url.pathname.endsWith("/activity"))
          return Response.json({ snapshot, view: accept.id, identity: retired, actor: retired, successor: identity, suspended: false,
            profile: { state: "none", claims: [] }, counts: {} });
        reached();
        await Promise.race([held, new Promise((_, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true }))]);
        return unavailable ? Response.json({ code: "busy", message: "The server stopped answering." }, { status: 503 })
          : Response.json({ snapshot, identity: retired, history: "accepted", envelopes: [transfer], next: null });
      };
      void own.registers();
      await activity;
      own.navigated();
      own.invalidate();
      release();
      await own.history(true);
      if (unavailable) {
        if (status?.cause !== "The server stopped answering.") throw new Error(output.textContent);
        unavailable = false;
        const next = await own.load(identity, { registers: true });
        if (!next.complete) throw new Error(next.earlier);
      }
    }, { corePath, identity, transfer, accept, snapshot, end });
    await expect(page.locator("output")).toHaveText("finished", { timeout: 4000 });
  });
}

for (const rejection of ["theft", "theft during suspension", "second transfer", "different successor"])
test(`a recovered key drops inherited choices after ${rejection}`, async ({ page }) => {
  const { identity } = await createIdentity(page);
  const results = await page.evaluate(async ({ identity, passphrase, snapshot, rejection, other }) => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { createKey, unlockKey } = await import(String("/src/data/keys.ts"));
    const { outboxItem, queueRecoveryAcceptance, signWith } = await import(String("/src/data/lifecycle.ts"));
    const { Signer } = await import(String("/src/app/actions.ts"));
    const { DeliveryEngine } = await import(String("/src/data/delivery.ts"));
    const store = new LocalStore();
    const old = await store.get("keys", "selected");
    const { key, backup } = await createKey(passphrase);
    const transfer = await signWith(await unlockKey(old, passphrase), identity, [], { kind: "identity.transfer", successor: backup.identity });
    const accept = await signWith(key, backup.identity, [], { kind: "identity.accept", transfer: transfer.envelope.id });
    await store.put("keys", `transfer-known:${identity}`, transfer.envelope.id);
    await queueRecoveryAcceptance(store, transfer.envelope, outboxItem(accept, "recover", 1, {}), old, backup);
    let mode = "offline";
    const signer = new Signer({
      backup, workingKey: key, storageAvailable: true, preferences: { peers: [] },
      signingDisabled: async () => null, touch() {}, store,
    }, new DeliveryEngine(store), () => mode === "offline");
    const view = accept.envelope.id;
    const { loadOwnHistory } = await import(String("/src/data/history.ts"));
    window.fetch = async input => {
      const path = decodeURIComponent(new URL(String(input), location.origin).pathname);
      if (mode === "503") return Response.json({ code: "busy", message: "Busy." }, { status: 503 });
      if (path.includes("/identity-heads/")) return Response.json({ snapshot, identity: backup.identity, heads: [], next: null });
      if (path.endsWith("/manifest")) return Response.json({ snapshot, view, manifest: {}, packages: [] });
      if (path.includes("/events/")) {
        if (mode === "pending" || (["accept only", "other transfer only"].includes(mode) && path.endsWith(transfer.envelope.id)))
          return Response.json({ code: "not_found", message: "Unknown." }, { status: 404 });
        return Response.json(path.endsWith(accept.envelope.id) ? accept.envelope : transfer.envelope);
      }
      return Response.json({ snapshot, view, identity, actor: identity,
        successor: mode === "recognized" ? backup.identity : ["other transfer only", "different successor"].includes(mode) ? other : null,
        retired: !["pending", "accept only"].includes(mode), compromised: mode.startsWith("theft"),
        suspended: mode === "suspended" || mode === "theft during suspension", profile: { state: "none", claims: [] }, counts: {} });
    };
    const answers: (boolean | string)[] = [];
    const attempts = ["offline", "503", "pending", "accept only", "other transfer only", "suspended", "recognized", rejection, rejection, "undo"];
    for (mode of attempts) {
      const undo = mode === "undo";
      if (undo) mode = rejection;
      const target = "jve1:" + String(undo ? attempts.indexOf("recognized") : answers.length).repeat(64);
      const action = { kind: "judgment.set", target, value: undo ? "clear" : "bless" };
      answers.push(await signer.sign([{ action, body: null, checkHistory() {} }])
        .then((group: SignedGroup) => { group.action.release(); return true; }, (error: Error) => error.message));
      if (mode === "recognized" || mode === rejection) {
        const history = await loadOwnHistory(store, backup.identity, { registers: true });
        if (!history.complete || history.inherited.size !== Number(mode === "recognized"))
          answers.push(history.earlier ?? "Wrong inherited choices");
      }
    }
    return answers;
  }, { identity, passphrase: PASSPHRASE, snapshot, rejection, other: identityFromSeed(seed(46)) });
  const waiting = expect.stringContaining("Finish loading");
  expect.soft(results).toEqual([true, true, true, waiting, waiting,
    expect.stringContaining("suspended"), true, true, true, true]);
  await page.route("**/history-others-fixture", route => route.fulfill({ contentType: "text/html", body: "<title>Offline</title>" }));
  await page.goto("/history-others-fixture");
  expect(await page.evaluate(async (corePath) => {
    await (await import(corePath)).initializeCore();
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const { loadOwnHistory } = await import(String("/src/data/history.ts"));
    const store = new LocalStore();
    const key = await store.get("keys", "selected");
    const history = await loadOwnHistory(store, key.identity, { offline: true, registers: true });
    return [history.complete, history.inherited.size];
  }, corePath)).toEqual([true, 0]);
});
