import { expect, test, type Locator, type Page } from "@playwright/test";
import { corePath, fixture } from "./helpers.ts";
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

async function savePackage(
  page: Page,
  evidence: "same" | "other" | "none",
  packageEntries: readonly (readonly [string, string, string, boolean])[] = entries,
) {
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
        search_view: "jve1:" + "a".repeat(64),
        snapshot: "sha256:" + "a".repeat(64),
        version: 3,
        ...(packageView ? { search_view: packageView } : {}),
        entries: entries.map(
          ([spelling, plain_text, status, matches], index) => ({
            rafsi_complete: true,
            search_status: "active",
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
      entries: packageEntries,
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

async function doubleTextAt320(page: Page) {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addStyleTag({
    content: `
      .hit .line1 { font-size: 32px }
      .hit .hw { font-size: 42px }
      .hit .text { font-size: 34px }
      .hit .meta, .hit .rafsi, .hit .score { font-size: 26px }
    `,
  });
}

async function expectCountTextFits(links: Locator, count: number) {
  await expect(links).toHaveCount(count);
  const clipped = await links.evaluateAll((nodes) =>
    nodes.flatMap((link) => {
      const range = document.createRange();
      range.selectNodeContents(link);
      const width = document.documentElement.clientWidth;
      return [...range.getClientRects()]
        .filter(({ left, right }) => left < 0 || right > width)
        .map(({ left, right }) => ({ label: link.textContent, left, right }));
    }),
  );
  expect(clipped).toEqual([]);
}

test("download counts fit at 320 px with doubled text", async ({ page }) => {
  await savePackage(page, "same", [
    ...entries,
    ...Array.from(
      { length: 12 },
      () => ["brodi", "Another match", "active", true] as const,
    ),
  ]);
  await page.goto("/search?q=needle&lang=en");
  await doubleTextAt320(page);
  const group = page.getByRole("region", { name: "Definitions", exact: true });
  for (const count of [3, 12])
    await expect(
      group.getByRole("link", { name: `${count} definitions in this download` }),
    ).toBeVisible();
  await expectCountTextFits(group.locator(".hit-links a"), 2);
  await group.screenshot({
    path: test.info().outputPath("download-counts-320.png"),
  });
});

test("search rows mark empty and whitespace selmaho across preview, backfill, and local packages", async ({
  page,
}) => {
  // 1. Local downloaded package path.
  await page.goto("/");
  await page.evaluate(
    async ({ selectedView }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      const store = new LocalStore();
      await store.setPreferences({
        searchMode: "local",
        view: selectedView,
        useAiAssistance: false,
      });
      await store.put("packages", "en", {
        snapshot: "sha256:" + "a".repeat(64),
        version: 3,
        search_view: selectedView,
        entries: [
          {
            rafsi_complete: true,
            event: "jve1:" + "1".padStart(64, "0"),
            word: { language: "jbo", spelling: "broda" },
            language: "en",
            glosses: [{ language: "en", text: "needle", sense: null }],
            plain_text: "A local cmavo match",
            classification: { kind: "cmavo", selmaho: ["", "   ", "UI"] },
            body: null,
            issuer: "ed25519:" + "b".repeat(64),
            notes: false,
            rafsi: [],
            attribution: null,
            search_status: "active",
          },
        ],
      });
    },
    { selectedView },
  );
  await page.route("**/api/v1/**", (route) => route.abort());
  await page.goto("/search?q=needle&lang=en");
  await expect(rowFor(page, "broda").locator('.line1 .meta[lang="jbo"]')).toHaveText(
    "(empty), (spaces), UI",
  );
  await page.unroute("**/api/v1/**");

  // 2. Remote server preview path and signed-record backfill path.
  const spelling = "zoi";
  const seeded = await page.evaluate(
    async ({ corePath, spelling }) => {
      const { LocalStore } = await import(String("/src/data/store.ts"));
      await new LocalStore().setPreferences({
        searchMode: "remote",
        view: null,
        useAiAssistance: false,
      });
      const core = await import(corePath);
      await core.initializeCore();
      const { getReceipt, postEvent } = await import(String("/src/data/api.ts"));
      const body = {
        word: { language: "jbo", spelling },
        language: "en",
        text: [["blank selmaho backfill test"]],
        frame: null,
        operands: [],
        glosses: [{ language: "en", text: "blankbackfill", sense: null }],
        notes: [],
        etymology: { text: [], formation: null, compound: null },
        examples: [],
        classification: { kind: "cmavo", selmaho: ["", "   ", "UI"] },
        labels: [],
        sources: [],
        license: {
          expression: "CC0-1.0",
          url: "https://creativecommons.org/publicdomain/zero/1.0/",
          attribution: "",
        },
        legacy: null,
      };
      const ev = core.createEvent(
        crypto.getRandomValues(new Uint8Array(32)),
        [],
        "a".repeat(32),
        {
          kind: "definition.publish",
          word: core.wordId(body.word),
          language: "en",
          parents: [],
          origin: "native",
        },
        body,
      );
      let receipt = await postEvent(
        JSON.stringify({ envelope: ev.envelope, body: ev.body }),
      );
      for (let i = 0; i < 60 && receipt.snapshot === null; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        receipt = await getReceipt(ev.envelope.id);
      }
      return { id: ev.envelope.id, wordId: core.wordId(body.word) };
    },
    { corePath, spelling },
  );
  await page.reload();
  const f = fixture();
  let mode: "preview" | "backfill" = "preview";
  await page.route("**/api/v1/search?**", async (route) => {
    const url = new URL(route.request().url());
    const response = await route.fetch();
    const json = await response.json();
    if (url.searchParams.get("group") !== "definitions")
      return route.fulfill({ response, json: { ...json, hits: [], next: null } });
    if (mode === "preview") {
      const hit = json.hits.find(
        (item: { word_id: string }) => item.word_id === f.words.cukta,
      );
      if (hit)
        hit.preview = {
          ...hit.preview,
          word_kind: "cmavo",
          selmaho: ["", "   ", "BAI"],
        };
      return route.fulfill({
        response,
        json: { ...json, hits: hit ? [hit] : [], next: null },
      });
    }
    const hit = json.hits.find(
      (item: { word_id: string }) => item.word_id === seeded.wordId,
    );
    if (hit?.preview) delete hit.preview.selmaho;
    return route.fulfill({
      response,
      json: { ...json, hits: hit ? [hit] : [], next: null },
    });
  });

  await page.goto("/search?q=book&lang=en");
  await expect(rowFor(page, "cukta").locator('.line1 .meta[lang="jbo"]')).toHaveText(
    "(empty), (spaces), BAI",
  );

  mode = "backfill";
  await page.goto("/search?q=blankbackfill&lang=en");
  await expect(
    rowFor(page, spelling).locator('.line1 .meta[lang="jbo"]'),
  ).toHaveText("(empty), (spaces), UI");
});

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
      "meaning-expired",
    ] as const)
      test(`online rows use the ${order} order`, async ({ page }) => {
        const f = fixture();
        const meaning = order.startsWith("meaning");
        const groupName =
          order === "lojban"
            ? "Lojban words"
            : meaning
              ? "Similar in meaning"
              : "Definitions";
        const expired = order.includes("expired");
        const single = order === "expired-single";
        const narrowCheck =
          width === 390 && (order === "site" || order === "tie");
        const definitionCount = narrowCheck ? 12 : 3;
        const countLabel = `${definitionCount} definitions`;
        const wrapping = order === "long" || order === "rafsi";
        const spelling = order === "long" ? "broda".repeat(8) : "cukta";
        const [shown, leader, third] = [
          meaning ? f.definitions.cukta3 : f.definitions.cukta1,
          f.definitions.cukta2,
          meaning ? f.definitions.cukta1 : f.definitions.cukta3,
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
            meaning,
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
            hit.definitions = [shown];
            hit.definition_count = single ? 1 : definitionCount;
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
            definition_count: 1,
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
                !meaning
                  ? [hit, next]
                  : [],
              next: null,
            },
          });
        });
        if (meaning) {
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
                    definition_count: 3,
                    distance: 0,
                    position: 1,
                  },
                  {
                    event: f.definitions.dunda1,
                    word: f.words.dunda,
                    definition_count: 1,
                    distance: 0.1,
                    position: 2,
                  },
                  ...(expired
                    ? [{
                        event: third,
                        word: f.words.cukta,
                        definition_count: 3,
                        distance: 0.2,
                        position: 3,
                      }]
                    : []),
                ],
                coverage: { indexed: 2, eligible: 2, pending: 0, failed: 0 },
              },
            }),
          );
        }
        await page.route(
          (url) =>
            !meaning &&
            [shown, f.definitions.dunda1].some(
              (id) =>
                decodeURIComponent(url.pathname) === `/api/v1/events/${id}`,
            ),
          (route) => route.abort(),
        );
        let reads = 0;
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
            const url = new URL(route.request().url());
            expect(url.searchParams.get("spelling")).toBe(spelling);
            // The wrapping case replaces only the display spelling of cukta.
            if (order === "long") url.searchParams.set("spelling", "cukta");
            const response = await route.fetch({ url: url.href });
            const json = await response.json();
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
          if (meaning) await page.goto("/search?q=book&lang=en");
          else
            await page.evaluate(async () => {
              const { navigate } = await import(String("/src/app/router.ts"));
              navigate("/search?q=book&lang=en");
            });
          const group = page.getByRole("region", {
            name: groupName,
            exact: true,
          });
          if (meaning)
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
            meaning
              ? group
              : page.getByRole("region", {
                  name: "Search results",
                  exact: true,
                }),
          ).toHaveAttribute("aria-busy", "false");
          const header = row.locator(".line1");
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
                  ".hit .line1 { font-size: 32px } .hit .hw { font-size: 42px } .hit .meta, .hit .rafsi { font-size: 26px }",
              })
            : null;
          if (wrapping) await verifyWrap("before-double");
          await expect(
            meaning
              ? group
              : page.getByRole("region", {
                  name: "Search results",
                  exact: true,
                }),
          ).toHaveAttribute("aria-busy", "false");
          await next.focus();
          const nextTop = () => next.evaluate(
            (link, mayScroll) => link.getBoundingClientRect().top + (mayScroll ? scrollY : 0),
            expired,
          );
          const before = await nextTop();
          const sentence = await preview.textContent();
          if (order === "site")
            await group.screenshot({
              path: test.info().outputPath("before-word.png"),
            });
          const countedRows =
            meaning && expired ? [row, group.locator("article").nth(2)] : [row];
          const checkCount = async () => {
            for (const countedRow of countedRows) {
              const count = countedRow.getByRole("link", {
                name: countLabel,
                exact: true,
              });
              if (single) await expect(count).toHaveCount(0);
              else
                await expect(count).toHaveAttribute(
                  "href",
                  `/word/${spelling}?lang=en`,
                );
            }
          };
          await checkCount();
          const wordLinks = row.locator(".hit-links");
          const linkHeight = single
            ? undefined
            : (await wordLinks.boundingBox())?.height;
          expect(await header.evaluate((line) => line.clientWidth)).toBe(
            await row.evaluate((article) => article.clientWidth),
          );
          await expect(group.locator("article").nth(1).locator(".hit-links"))
            .toHaveCount(0);
          release();
          if (expired)
            for (const countedRow of countedRows)
              await expect(countedRow.locator(".hit-judgment .score")).toBeVisible();
          await checkCount();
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
          if (single) await expect(wordLinks).toHaveCount(0);
          else expect((await wordLinks.boundingBox())?.height).toBe(linkHeight);
          if (meaning && !expired)
            await expect(row.locator(".attribution-line a")).toBeVisible();
          await expect(next).toBeFocused();
          expect.soft(Math.abs((await nextTop()) - before)).toBeLessThanOrEqual(6);
          if (expired) {
            await expect(page.getByRole("region", { name: "Page status" }))
              .toContainText("The dictionary has changed");
            await expect.poll(() => next.evaluate((link) => {
              const focused = link.getBoundingClientRect();
              const notice = document.querySelector(".page-status")!.getBoundingClientRect();
              return Math.max(-focused.top, focused.bottom - notice.top);
            })).toBeLessThanOrEqual(1);
          }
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
          if (!meaning || !expired) expect(reads).toBe(1);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
          ).toBeLessThanOrEqual(width);
          await row.screenshot({
            path: test.info().outputPath(`online-${order}.png`),
          });
          if (narrowCheck) {
            await doubleTextAt320(page);
            await expectCountTextFits(
              wordLinks.locator("a"),
              order === "site" ? 2 : 1,
            );
            await row.screenshot({
              path: test.info().outputPath(`online-${order}-320.png`),
            });
          }
        } finally {
          release();
        }
      });
  });
}
