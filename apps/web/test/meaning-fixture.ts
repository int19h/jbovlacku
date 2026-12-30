import type { Page } from "@playwright/test";
import { corePath } from "./helpers.ts";

/**
 * Installs mocked semantic search capabilities, profiles, search responses,
 * and signed synthetic definition records on a Playwright page.
 */
export async function meaningService(page: Page, count = 1) {
  await page.goto("/");
  const records = await page.evaluate(
    async ({ corePath, count }) => {
      const core = await import(corePath);
      await core.initializeCore();
      const seed = new Uint8Array(32).fill(59);
      return Array.from({ length: count }, (_, index) => {
        const word = { language: "jbo", spelling: "meaning" + index };
        const record = core.createEvent(
          seed,
          [],
          (index + 1).toString(16).padStart(32, "0"),
          {
            kind: "definition.publish",
            word: core.wordId(word),
            language: "en",
            parents: [],
            origin: "native",
          },
          {
            word,
            language: "en",
            text: [["A synthetic related definition."]],
            classification: { kind: "other" },
            license: { expression: "CC0-1.0" },
          },
        );
        return { ...record, word: core.wordId(word) };
      });
    },
    { corePath, count },
  );
  const state = {
    enabled: true,
    available: true,
    provider: "Synthetic Embedding Provider",
    profile: "sha256:" + "d".repeat(64),
    calls: [] as any[],
    fail: false,
    failDefinitions: false,
    expireDefinitions: false,
    failIndices: [] as number[],
    records,
    pending: 3,
    profileReplies: 0,
    holdSemantic: null as null | (() => Promise<void>),
    onSemanticCall: null as null | ((view: string) => void),
    selectRecords: null as null | ((all: typeof records, body: any) => typeof records),
  };
  await page.route("**/api/v1/capabilities", async (route) => {
    const response = await route.fetch();
    const caps = await response.json();
    caps.features.semantic_search = state.enabled;
    caps.features.assistance = false;
    caps.assistance_profiles = [];
    caps.embedding_profiles = [state.profile];
    await route.fulfill({ json: caps });
  });
  await page.route("**/api/v1/embedding-profiles**", async (route) => {
    await route.fulfill({
      json: {
        profiles: [
          {
            id: state.profile,
            label: state.provider,
            query_available: state.available,
            indexed: count,
            eligible: count + 3,
            pending: 3,
            limitations: [],
          },
        ],
      },
    });
    state.profileReplies++;
  });
  await page.route("**/api/v1/search/semantic", async (route) => {
    const body = route.request().postDataJSON();
    state.calls.push({
      url: route.request().url(),
      method: route.request().method(),
      ...body,
    });
    state.onSemanticCall?.(body.view);
    if (state.holdSemantic) await state.holdSemantic();
    if (state.fail)
      return route.fulfill({
        status: 503,
        json: {
          code: "semantic_unavailable",
          message: "Synthetic meaning failure.",
          event: null,
          field: null,
        },
      });
    const selected = state.selectRecords
      ? state.selectRecords(records, body)
      : records;
    return route.fulfill({
      json: {
        ...body,
        query_hash: "sha256:" + "e".repeat(64),
        hits: selected.map((record, index) => ({
          event: record.envelope.id,
          word: record.word,
          distance: index / 100,
          position: index + 1,
        })),
        coverage: {
          indexed: selected.length,
          eligible: selected.length + 4,
          pending: state.pending,
          failed: 1,
        },
      },
    });
  });
  await page.route("**/api/v1/events/**", (route) => {
    const record = records.find((record) =>
      decodeURIComponent(new URL(route.request().url()).pathname).endsWith(
        record.envelope.id,
      ),
    );
    if (
      record &&
      (state.failDefinitions ||
        state.failIndices.includes(records.indexOf(record)))
    )
      return route.fulfill({
        status: state.expireDefinitions ? 410 : 503,
        json: {
          code: state.expireDefinitions ? "snapshot_expired" : "busy",
          message: "Synthetic definition busy.",
          event: null,
          field: null,
        },
      });
    return record ? route.fulfill({ json: record.envelope }) : route.fallback();
  });
  await page.route("**/api/v1/bodies/**", (route) => {
    const record = records.find((record) =>
      decodeURIComponent(new URL(route.request().url()).pathname).endsWith(
        record.envelope.header.content!.hash,
      ),
    );
    return record ? route.fulfill({ json: record.body }) : route.fallback();
  });
  return state;
}
