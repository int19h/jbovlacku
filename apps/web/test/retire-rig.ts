import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Locator, type Page } from "@playwright/test";
import {
  createEvent,
  identityFromSeed,
  initializeCore,
  rafsiPairId,
  wordId,
} from "../../../packages/core/src/index.ts";
import { createIdentity, PASSPHRASE } from "./helpers.ts";
import type { Envelope } from "../src/model/types.ts";

export type Signed = { envelope: Envelope; body: unknown };
export type Value = "active" | "deprecated";

export const startCore = async () =>
  initializeCore(
    await readFile(
      new URL(
        "../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
/** A disposable key that signs here and can also sign in to a browser. */
export class Signatory {
  readonly id: string;
  /** The parents of the next record. */
  heads: string[] = [];
  constructor(readonly seed: Uint8Array = randomBytes(32)) {
    this.id = identityFromSeed(seed);
  }
  sign(
    action: Record<string, unknown>,
    body: unknown = null,
    previous = this.heads,
  ): Signed {
    const event = createEvent(
      this.seed,
      [...previous].sort(),
      randomBytes(16).toString("hex"),
      action,
      body,
    ) as Signed;
    this.heads = [event.envelope.id];
    return event;
  }
  define(spelling: string, text: string, parents: string[] = []) {
    const word = { language: "jbo" as const, spelling };
    return this.sign(
      {
        kind: "definition.publish",
        word: wordId(word),
        language: "en",
        parents,
        origin: "native",
      },
      {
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
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      },
    );
  }
  status(target: string, value: Value, previous = this.heads) {
    return this.sign({ kind: "status.set", target, value }, null, previous);
  }
  claim(spelling: string, rafsi: string) {
    const word = { language: "jbo" as const, spelling };
    const id = wordId(word);
    return this.sign(
      {
        kind: "rafsi.publish",
        word: id,
        assignment: rafsiPairId(id, rafsi),
        origin: "native",
      },
      {
        word,
        rafsi,
        rationale: [["A test claim."]],
        sources: [],
        legacy: null,
      },
    );
  }
  bless(target: string) {
    return this.sign({ kind: "judgment.set", target, value: "bless" });
  }
  /** The transfer to a new key, and its acceptance. */
  handOver(to: Signatory): [Signed, Signed] {
    const transfer = this.sign({
      kind: "identity.transfer",
      successor: to.id,
    });
    const accept = to.sign({
      kind: "identity.accept",
      transfer: transfer.envelope.id,
    });
    return [transfer, accept];
  }
}
/** Sends records to the home server and waits until a snapshot holds them. */
export async function deliver(page: Page, ...events: Signed[]) {
  for (const event of events) {
    const response = await page.request.post("/api/v1/events", { data: event });
    expect(response.ok(), await response.text()).toBe(true);
  }
  for (const { envelope } of events) await settled(page, envelope.id);
}
export const settled = (page: Page, id: string) =>
  expect
    .poll(
      async () => {
        const response = await page.request.get(
          `/api/v1/receipts/${encodeURIComponent(id)}`,
        );
        if (!response.ok()) return false;
        const { snapshot, reasons } = await response.json();
        return (
          snapshot !== null &&
          !reasons.includes("index_lag") &&
          !reasons.includes("evaluation_pending")
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);

/** Gives this browser the key of `who`, unlocked, with saved preferences. */
export async function signIn(
  page: Page,
  who: Signatory,
  preferences: Record<string, unknown> = {},
) {
  await page.goto("/about");
  await page.evaluate(
    async (preferences) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences(preferences);
    },
    { firstSignatureAcknowledged: true, ...preferences },
  );
  const pkcs8 = [
    ...Buffer.from("302e020100300506032b657004220420", "hex"),
    ...who.seed,
  ];
  await page.addInitScript((bytes) => {
    crypto.subtle.generateKey = (async () => {
      const privateKey = await crypto.subtle.importKey(
        "pkcs8",
        new Uint8Array(bytes),
        { name: "Ed25519" },
        true,
        ["sign"],
      );
      return { privateKey };
    }) as unknown as typeof crypto.subtle.generateKey;
  }, pkcs8);
  await createIdentity(page);
}
/** Opens a page of the app and keeps the key unlocked. */
export const openInApp = (page: Page, href: string) =>
  page.evaluate(
    async (href) => (await import(String("/src/app/router.ts"))).navigate(href),
    href,
  );
export const definitionPath = (id: string) =>
  `/definition/${encodeURIComponent(id)}`;
export const card = (page: Page, id: string) =>
  page.locator(`article.definition[aria-labelledby="def-${id.slice(5, 17)}"]`);
/** A button by its first word: a status button also names its definition. */
export const action = (entry: Locator, name: string) =>
  entry.getByRole("button", {
    name: new RegExp(
      `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`,
    ),
  });
export const sheet = (page: Page, verb: string) =>
  page.getByRole("dialog", { name: `${verb} this definition?`, exact: true });

/** An author with one published definition of a new word. */
export async function publishOne(
  page: Page,
  spelling: string,
  text = `A test meaning of ${spelling}.`,
) {
  const author = new Signatory();
  const event = author.define(spelling, text);
  await deliver(page, event);
  return { author, id: event.envelope.id, path: `/word/${spelling}` };
}
export const actionsOf = (page: Page, id: string) =>
  card(page, id).getByRole("button", { name: /^(Retire|Restore)(\s|$)/ });
/**
 * Waits until the card has read whether this key controls its definition.
 * This is only for a test that expects no action. The page shows nothing to a
 * person at that moment. A test that expects an action waits for the action.
 */
export const ownRead = (page: Page, id: string) =>
  expect(own(card(page, id))).toHaveAttribute("data-own-read", "");

/** Presses Retire or Restore and approves the sheet. */
export async function choose(
  page: Page,
  entry: Locator,
  verb: "Retire" | "Restore",
) {
  await action(entry, verb).click();
  await action(sheet(page, verb), verb).click();
}
/** Opens the saved key in another tab of the browser. */
export async function unlock(page: Page) {
  await page.goto("/identity");
  await page.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page.getByText("Unlocked", { exact: true })).toBeVisible();
}
/** What the author's part of a card says. */
export const own = (entry: Locator) => entry.locator(".own-status");
/** The records that this browser signed, in signing order. */
export const saved = (page: Page): Promise<Signed[]> =>
  page.evaluate(async () => {
    const { LocalStore } = await import(String("/src/data/store.ts"));
    const items = await new LocalStore().list("outbox");
    items.sort((a: any, b: any) => a.signedAt - b.signedAt);
    return items.map((item: any) => JSON.parse(item.transport));
  });
/** The records that a page posts. */
export function posts(page: Page) {
  const events: Signed[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/v1/events"))
      events.push(request.postDataJSON());
  });
  return events;
}
export async function wordAnswer(page: Page, spelling: string) {
  const id = wordId({ language: "jbo", spelling });
  const response = await page.request.get(
    `/api/v1/words/${encodeURIComponent(id)}`,
  );
  expect(response.ok()).toBe(true);
  return response.json();
}
