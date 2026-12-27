import { expect, test, type Page } from "@playwright/test";
import { corePath, fixture } from "./helpers.ts";

const CARRIER = "zdcarrier";
const SPECIALS = [
  { spelling: ".", token: "qn7dotword", digit: "1" },
  { spelling: "..", token: "qn7twodotword", digit: "2" },
  { spelling: "", token: "qn7idword", digit: "3" },
];

async function publishSpecialWords(page: Page, idSpelling: string) {
  await page.goto("/");
  await page.evaluate(
    async ({ corePath, idSpelling, carrier }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const seed = new Uint8Array(32).fill(231);
      const specials = [
        { spelling: ".", token: "qn7dotword" },
        { spelling: "..", token: "qn7twodotword" },
        { spelling: idSpelling, token: "qn7idword" },
      ];
      const words = [
        ...specials.map((row) => ({
          spelling: row.spelling,
          text: [[row.token]],
        })),
        {
          spelling: carrier,
          text: [
            specials.flatMap((row, index) => [
              ...(index ? [" "] : []),
              {
                word: { language: "jbo", spelling: row.spelling },
                label: row.spelling,
              },
            ]),
          ],
        },
      ];
      let previous: string[] = [];
      for (const [index, row] of words.entries()) {
        const word = { language: "jbo" as const, spelling: row.spelling };
        const body = {
          word,
          language: "en",
          text: row.text,
          frame: null,
          operands: [],
          glosses: [],
          notes: [],
          etymology: { text: [], formation: null, compound: null },
          examples: [],
          classification: { kind: "other", selmaho: [] },
          labels: [],
          sources: [],
          license: {
            expression: "CC0-1.0",
            url: "https://creativecommons.org/publicdomain/zero/1.0/",
            attribution: "",
          },
          legacy: null,
        };
        const event = core.createEvent(
          seed,
          previous,
          `${80 + index}`.repeat(16),
          {
            kind: "definition.publish",
            word: core.wordId(word),
            language: "en",
            parents: [],
            origin: "native",
          },
          body,
        );
        const response = await fetch("/api/v1/events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(event),
        });
        if (!response.ok) throw new Error(await response.text());
        previous = [event.envelope.id];
      }
    },
    { corePath, idSpelling, carrier: CARRIER },
  );
}

async function savePackageRow(page: Page, spelling: string, digit: string) {
  await page.goto("/");
  await page.evaluate(
    async ({ spelling, digit }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.setPreferences({
        definitionLanguage: "en",
        searchMode: "local",
      });
      await store.put("packages", "en", {
        version: 2,
        snapshot: "sha256:" + "a".repeat(64),
        entries: [
          {
            event: "jve1:" + digit.repeat(64),
            word: { language: "jbo", spelling },
            language: "en",
            glosses: [{ language: "en", text: "saved", sense: null }],
            plain_text: "saved",
            classification: { kind: "other", selmaho: [] },
            body: null,
            issuer: "ed25519:" + "a".repeat(64),
            notes: false,
            rafsi: [],
            rafsi_complete: true,
            attribution: null,
          },
        ],
      });
    },
    { spelling, digit },
  );
}

test("a dot, a dot-dot, and an id-shaped spelling open their own word from a definition, from search, and from the wizard", async ({
  page,
}) => {
  test.setTimeout(180000);
  const idSpelling = fixture().words.cukta;
  const cases = SPECIALS.map((row) =>
    row.spelling ? row : { ...row, spelling: idSpelling },
  );
  await publishSpecialWords(page, idSpelling);

  for (const row of cases) {
    await page.goto(`/word/${CARRIER}`);
    const link = page
      .locator("article.definition")
      .getByRole("link", { name: row.spelling, exact: true });
    await expect(link).toBeVisible();
    await link.click();
    await expect.soft(page).toHaveTitle(`${row.spelling} · jbovlacku`);
  }

  for (const row of cases) {
    await page.goto(`/search?q=${row.token}&lang=en`);
    const hits = page.locator("article.hit");
    await expect(hits).toHaveCount(1);
    await hits.getByRole("link", { name: row.spelling, exact: true }).click();
    await expect.soft(page).toHaveTitle(`${row.spelling} · jbovlacku`);
  }

  for (const row of cases) {
    await savePackageRow(page, row.spelling, row.digit);
    await page.goto("/new/meaning?lang=en");
    await page
      .getByRole("textbox", { name: "Lojban word", exact: true })
      .fill(row.spelling);
    const typed = page.getByRole("region", { name: "Typed word" });
    await expect(typed).toContainText("Already exists:");
    await typed.getByRole("link", { name: row.spelling, exact: true }).click();
    await expect.soft(page).toHaveTitle(`${row.spelling} · jbovlacku`);
  }
});
