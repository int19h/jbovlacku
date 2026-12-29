import { expect, test, type Page } from "@playwright/test";
import { fixture } from "./helpers.ts";
import type { WordResponse } from "../src/model/types.ts";

const event = (n: number) => "jve1:" + n.toString(16).padStart(64, "0");
const selectedView = event(20);
const entries = [
  ["broda", "Retired match", "retired", true],
  ["broda", "Active match for volume", "active", true],
  ["broda", "A different definition", "active", false],
  ["brode", "Only retired match", "retired", true],
] as const;

const rowFor = (page: Page, word: string) =>
  page
    .getByRole("region", { name: "Definitions", exact: true })
    .locator("article")
    .filter({ has: page.getByRole("link", { name: word, exact: true }) });

async function savePackage(page: Page, evidence: "same" | "other" | "none") {
  await page.goto("/");
  await page.evaluate(
    async ({ entries, selectedView, packageView }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.setPreferences({
        searchMode: "local",
        view: selectedView,
        useAiAssistance: false,
      });
      await store.put("packages", "en", {
        snapshot: "sha256:" + "a".repeat(64),
        version: 2,
        ...(packageView ? { search_view: packageView } : {}),
        entries: entries.map(
          ([spelling, plain_text, status, matches], index) => ({
            event: "jve1:" + (index + 1).toString(16).padStart(64, "0"),
            word: { language: "jbo", spelling },
            language: "en",
            glosses: matches
              ? (index === 0 ? ["needle", "volume"] : ["needle"]).map(
                  (text) => ({ language: "en", text, sense: null }),
                )
              : [],
            plain_text,
            classification: { kind: "gismu", selmaho: [] },
            body: null,
            issuer: "ed25519:" + "b".repeat(64),
            notes: false,
            rafsi: [],
            attribution: null,
            ...(packageView ? { search_status: status } : {}),
          }),
        ),
      });
    },
    {
      entries,
      selectedView,
      packageView:
        evidence === "same"
          ? selectedView
          : evidence === "other"
            ? event(21)
            : null,
    },
  );
  await page.route("**/api/v1/**", (route) => route.abort());
}

for (const width of [390, 1280]) {
  test.describe(`search rows at ${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test("downloaded rows filter retired matches and count nonmatching definitions", async ({
      page,
    }) => {
      await savePackage(page, "same");
      await page.goto("/search?q=needle&lang=en");
      const active = rowFor(page, "broda");
      const retired = rowFor(page, "brode");
      await expect(active.locator(".text")).toHaveText(
        "Active match for volume",
      );
      await expect(
        active.getByRole("link", { name: "3 definitions" }),
      ).toHaveAttribute("href", "/word/broda?lang=en");
      await expect(retired).toHaveCount(0);
      await page
        .getByRole("checkbox", { name: "Include retired results" })
        .check();
      await expect(
        retired.getByText("Retired result", { exact: true }),
      ).toBeVisible();
      await expect(retired.locator(".text")).toHaveText("Only retired match");
      await expect(active.locator(".text")).toHaveText(
        "Active match for volume",
      );
      await active.screenshot({
        path: test.info().outputPath("downloaded-active.png"),
      });
      await retired.screenshot({
        path: test.info().outputPath("downloaded-retired.png"),
      });
      await page.goto("/search?q=volume&lang=en&retired=1");
      await expect(active.locator(".text")).toHaveText("Retired match");
      await expect(
        active.getByText("Retired result", { exact: true }),
      ).toBeVisible();
      await active.screenshot({
        path: test.info().outputPath("downloaded-stronger-retired.png"),
      });
    });

    for (const evidence of ["other", "none"] as const)
      test(`downloaded rows keep matches when status is ${evidence}`, async ({
        page,
      }) => {
        await savePackage(page, evidence);
        await page.goto("/search?q=needle&lang=en");
        const row = rowFor(page, "broda");
        await expect(row.locator(".text")).toHaveText("Retired match");
        await expect(
          row.getByText("Retired result", { exact: true }),
        ).toHaveCount(0);
        await expect(rowFor(page, "brode")).toHaveCount(1);
        await expect(
          page.getByText(
            /This package cannot tell you which definitions are retired in this view/,
          ),
        ).toHaveCount(1);
        await expect(
          page.getByText(/Known-word ordering|Publication status is unknown/),
        ).toHaveCount(0);
        await row.screenshot({
          path: test.info().outputPath(`downloaded-${evidence}.png`),
        });
      });

    for (const order of ["site", "tie", "unknown", "personal"] as const)
      test(`online rows use the ${order} order`, async ({ page }) => {
        const f = fixture();
        const [shown, leader, third] = [
          f.definitions.cukta1,
          f.definitions.cukta2,
          f.definitions.cukta3,
        ];
        await page.goto("/");
        await page.evaluate(
          async (viewMode) => {
            const { LocalStore } = await import(String("/src/data/store.ts"));
            await new LocalStore().setPreferences({
              searchMode: "remote",
              useAiAssistance: false,
              viewMode,
            });
          },
          order === "personal" ? "personal" : "site",
        );
        await page.reload();
        if (order === "personal") {
          await page.evaluate(
            async ({ shown, leader, third }) => {
              const { Ranker } = await import(String("/src/data/ranker.ts"));
              Ranker.prototype.rank = async function (
                _id: string,
                word: WordResponse,
              ) {
                return {
                  snapshot: word.snapshot,
                  view: word.view,
                  overlay: word.calculation!.overlay,
                  calculation: word.calculation,
                  layers: [[third], [shown], [leader]],
                  scores: word.scores,
                  unavailable_scores: [],
                };
              };
            },
            { shown, leader, third },
          );
        }
        await page.route("**/api/v1/search?**", async (route) => {
          const response = await route.fetch();
          const json = await response.json();
          const hit = json.hits.find(
            (hit: { word_id: string }) => hit.word_id === f.words.cukta,
          );
          if (hit) {
            hit.definitions = [shown];
            hit.preview = {
              ...hit.preview,
              event: shown,
              plain_text: "The matching book definition.",
            };
          }
          await route.fulfill({
            response,
            json: { ...json, hits: hit ? [hit] : [], next: null },
          });
        });
        await page.route(
          (url) =>
            decodeURIComponent(url.pathname) === `/api/v1/events/${shown}`,
          (route) => route.abort(),
        );
        let reads = 0;
        let definitionCount = 0;
        let release!: () => void;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(
          (url) =>
            decodeURIComponent(url.pathname) ===
            `/api/v1/words/${f.words.cukta}`,
          async (route) => {
            reads++;
            const response = await route.fetch();
            const json = await response.json();
            definitionCount = json.definitions.length;
            await hold;
            json.layers =
              order === "tie"
                ? [[leader, shown], [third]]
                : [[leader], [shown], [third]];
            if (order === "unknown") {
              json.calculation = null;
              json.layers = [];
            }
            await route.fulfill({ response, json });
          },
        );
        try {
          await page.evaluate(async () => {
            const { navigate } = await import(String("/src/app/router.ts"));
            navigate("/search?q=book&lang=en");
          });
          const row = rowFor(page, "cukta");
          const preview = row.locator(".text");
          await expect(preview).toHaveText("The matching book definition.");
          const headword = row.getByRole("link", {
            name: "cukta",
            exact: true,
          });
          await headword.focus();
          const before = await preview.boundingBox();
          release();
          await expect.poll(() => definitionCount).toBeGreaterThan(1);
          await expect(
            row.getByRole("link", { name: `${definitionCount} definitions` }),
          ).toBeVisible();
          const leading = row.getByRole("link", { name: "First in this view" });
          if (order === "site" || order === "personal")
            await expect(leading).toHaveAttribute(
              "href",
              `/definition/${encodeURIComponent(order === "personal" ? third : leader)}`,
            );
          else await expect(leading).toHaveCount(0);
          await expect(headword).toBeFocused();
          expect(await preview.boundingBox()).toEqual(before);
          await expect(preview).toHaveText("The matching book definition.");
          expect(reads).toBe(1);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          await row.screenshot({
            path: test.info().outputPath(`online-${order}.png`),
          });
        } finally {
          release();
        }
      });
  });
}
