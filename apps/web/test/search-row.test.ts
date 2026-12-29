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
        active.getByRole("link", { name: "3 definitions in this download" }),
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

    for (const order of [
      "site",
      "tie",
      "unknown",
      "personal",
      "expired",
      "expired-single",
      "long",
      "rafsi",
      "lojban",
      "meaning",
    ] as const)
      test(`online rows use the ${order} order`, async ({ page }) => {
        const f = fixture();
        const groupName =
          order === "lojban"
            ? "Lojban words"
            : order === "meaning"
              ? "Similar in meaning"
              : "Definitions";
        const matches = order === "expired" ? 2 : 1;
        const expired = order.startsWith("expired");
        const wrapping = order === "long" || order === "rafsi";
        const spelling = order === "long" ? "broda".repeat(8) : "cukta";
        const [shown, leader, third] = [
          order === "meaning" ? f.definitions.cukta3 : f.definitions.cukta1,
          f.definitions.cukta2,
          order === "meaning" ? f.definitions.cukta1 : f.definitions.cukta3,
        ];
        await page.goto("/");
        await page.evaluate(
          async ({ viewMode, meaning }) => {
            const { LocalStore } = await import(String("/src/data/store.ts"));
            await new LocalStore().setPreferences({
              searchMode: "remote",
              useAiAssistance: meaning,
              viewMode,
            });
          },
          {
            viewMode: order === "personal" ? "personal" : "site",
            meaning: order === "meaning",
          },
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
                if (word.definitions.includes(shown))
                  await new Promise<void>((resolve) => {
                    window.addEventListener(
                      "release-test-ranking",
                      () => resolve(),
                      { once: true },
                    );
                  });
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
          const url = new URL(route.request().url());
          const group = url.searchParams.get("group");
          url.searchParams.set("group", "definitions");
          const response = await route.fetch({ url: url.href });
          const json = await response.json();
          const hit = json.hits.find(
            (hit: { word_id: string }) => hit.word_id === f.words.cukta,
          );
          if (hit) {
            hit.definitions = matches === 2 ? [shown, leader] : [shown];
            hit.word.spelling = spelling;
            if (order === "lojban") hit.match = "headword";
            hit.preview = {
              ...hit.preview,
              event: shown,
              plain_text: "The matching book definition.",
              ...(order === "rafsi"
                ? {
                    rafsi: ["cku", "cuk", "bav", "zba"],
                    word_kind: "compound",
                    selmaho: ["BAI"],
                  }
                : {}),
            };
          }
          const next = hit && {
            ...hit,
            word: { language: "jbo", spelling: "dunda" },
            word_id: f.words.dunda,
            definitions: [f.definitions.dunda1],
            preview: {
              ...hit.preview,
              event: f.definitions.dunda1,
              notes: false,
            },
          };
          await route.fulfill({
            response,
            json: {
              ...json,
              hits:
                hit &&
                group === (order === "lojban" ? "lojban" : "definitions") &&
                order !== "meaning"
                  ? [hit, next]
                  : [],
              next: null,
            },
          });
        });
        if (order === "meaning") {
          const profile = "sha256:" + "b".repeat(64);
          await page.route("**/api/v1/capabilities", async (route) => {
            const response = await route.fetch();
            const json = await response.json();
            await route.fulfill({
              response,
              json: {
                ...json,
                features: { ...json.features, semantic_search: true },
                embedding_profiles: [profile],
              },
            });
          });
          await page.route("**/api/v1/embedding-profiles**", (route) =>
            route.fulfill({
              json: {
                profiles: [
                  {
                    id: profile,
                    label: "Test provider",
                    query_available: true,
                    indexed: 2,
                    eligible: 2,
                    pending: 0,
                    limitations: [],
                  },
                ],
              },
            }),
          );
          await page.route("**/api/v1/search/semantic", (route) =>
            route.fulfill({
              json: {
                ...route.request().postDataJSON(),
                query_hash: "sha256:" + "c".repeat(64),
                hits: [
                  {
                    event: shown,
                    word: f.words.cukta,
                    distance: 0,
                    position: 1,
                  },
                  {
                    event: f.definitions.dunda1,
                    word: f.words.dunda,
                    distance: 0.1,
                    position: 2,
                  },
                ],
                coverage: { indexed: 2, eligible: 2, pending: 0, failed: 0 },
              },
            }),
          );
        }
        await page.route(
          (url) =>
            order !== "meaning" &&
            [shown, f.definitions.dunda1].some(
              (id) =>
                decodeURIComponent(url.pathname) === `/api/v1/events/${id}`,
            ),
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
            if (expired)
              return route.fulfill({
                status: 410,
                json: {
                  code: "snapshot_expired",
                  message: "The snapshot expired.",
                },
              });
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
          if (order === "meaning") await page.goto("/search?q=book&lang=en");
          else
            await page.evaluate(async () => {
              const { navigate } = await import(String("/src/app/router.ts"));
              navigate("/search?q=book&lang=en");
            });
          const group = page.getByRole("region", {
            name: groupName,
            exact: true,
          });
          if (order === "meaning")
            await group
              .getByRole("button", { name: "Allow meaning search" })
              .click();
          const row = group.locator("article").first();
          const preview = row.locator(".text");
          const next = group.locator("article .hw").nth(1);
          await expect(next).toBeVisible();
          await expect(
            row.getByRole("link", { name: spelling, exact: true }),
          ).toBeVisible();
          await expect(
            order === "meaning"
              ? group
              : page.getByRole("region", {
                  name: "Search results",
                  exact: true,
                }),
          ).toHaveAttribute("aria-busy", "false");
          const header = row.locator(".hit-heading");
          const verifyWrap = async (phase: string) => {
            expect(
              await header.evaluate((node) => {
                const bounds = node.getBoundingClientRect();
                if (
                  [...node.children].some(
                    (child) => child.scrollWidth > child.clientWidth + 1,
                  )
                )
                  return false;
                const walker = document.createTreeWalker(
                  node,
                  NodeFilter.SHOW_TEXT,
                );
                while (walker.nextNode()) {
                  const range = document.createRange();
                  range.selectNodeContents(walker.currentNode);
                  for (const box of range.getClientRects())
                    if (
                      box.left < bounds.left - 1 ||
                      box.right > bounds.right + 1
                    )
                      return false;
                }
                return true;
              }),
            ).toBe(true);
            if (order === "long") {
              const headword = row.getByRole("link", {
                name: spelling,
                exact: true,
              });
              await headword.focus();
              expect(
                await headword.evaluate((link) =>
                  parseFloat(getComputedStyle(link).outlineOffset),
                ),
              ).toBeGreaterThanOrEqual(0);
            }
            await page.screenshot({
              path: test.info().outputPath(`${order}-${phase}.png`),
            });
          };
          if (wrapping) await verifyWrap("before");
          const zoom = wrapping
            ? await page.addStyleTag({
                content:
                  ".hit-heading { font-size: 32px } .hit-heading .hw { font-size: 42px } .hit-heading .meta, .hit-heading .rafsi { font-size: 26px }",
              })
            : null;
          if (wrapping) await verifyWrap("before-double");
          await expect(
            order === "meaning"
              ? group
              : page.getByRole("region", {
                  name: "Search results",
                  exact: true,
                }),
          ).toHaveAttribute("aria-busy", "false");
          await next.focus();
          const before = (await next.boundingBox())!.y;
          const sentence = await preview.textContent();
          if (order === "site")
            await group.screenshot({
              path: test.info().outputPath("before-word.png"),
            });
          release();
          if (expired) {
            await expect(row.locator(".hit-judgment .score")).toBeVisible();
            const count = row.getByRole("link", {
              name:
                matches === 1
                  ? "1 matching definition"
                  : "2 matching definitions",
            });
            await expect(count).toHaveAttribute("href", "/word/cukta?lang=en");
            await expect(count).toHaveText(
              matches === 1 ? "1 match" : "2 matches",
            );
          } else {
            await expect.poll(() => definitionCount).toBeGreaterThan(1);
            await expect(
              row.getByRole("link", { name: `${definitionCount} definitions` }),
            ).toBeVisible();
          }
          const leading = row.getByRole("link", {
            name: /^(See the first definition in this view|First in this view)$/,
          });
          if (order === "personal") {
            await expect(leading).toHaveCount(0);
            const beforeRanking = (await next.boundingBox())!.y;
            await page.evaluate(() =>
              window.dispatchEvent(new Event("release-test-ranking")),
            );
            await expect(leading).toBeVisible();
            expect(
              Math.abs((await next.boundingBox())!.y - beforeRanking),
            ).toBeLessThanOrEqual(1);
          }
          if (
            ["site", "personal", "lojban", "meaning", "long", "rafsi"].includes(
              order,
            )
          )
            await expect(leading).toHaveAttribute(
              "href",
              `/definition/${encodeURIComponent(order === "personal" ? third : leader)}`,
            );
          else await expect(leading).toHaveCount(0);
          if (order === "meaning")
            await expect(row.locator(".attribution-line a")).toBeVisible();
          await expect(next).toBeFocused();
          expect
            .soft(Math.abs((await next.boundingBox())!.y - before))
            .toBeLessThanOrEqual(6);
          if (
            ["site", "personal", "lojban", "meaning", "long", "rafsi"].includes(
              order,
            )
          )
            await expect(leading).toHaveAccessibleName(
              "See the first definition in this view",
            );
          await expect(preview).toHaveText(sentence!);
          if (order === "site")
            await page.screenshot({
              path: test.info().outputPath("after-word.png"),
            });
          if (wrapping) {
            await verifyWrap("after-double");
            await zoom!.evaluate((style) => {
              style.parentNode?.removeChild(style);
            });
            await verifyWrap("after");
            await leading.focus();
            expect(
              await leading.evaluate((link) =>
                parseFloat(getComputedStyle(link).outlineOffset),
              ),
            ).toBeGreaterThanOrEqual(0);
          }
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
