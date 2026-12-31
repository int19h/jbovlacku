import { secondClick } from "./second-click.ts";
import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEvent,
  initializeCore,
  utf8,
  wordId,
} from "../../../packages/core/src/index.ts";
import { DictionaryService } from "../../../packages/service/src/service.ts";
import {
  EMBEDDING_MODEL,
  providerConfig,
} from "../../../packages/service/src/inference.ts";
import {
  createQwenProfile,
  profileId,
} from "../../../packages/service/src/semantic/profile.ts";
import { SemanticIndexer } from "../../../packages/service/src/semantic/indexer.ts";
import { SqliteVectorStore } from "../../server/src/semantic.ts";
import { NodeVectorScanner } from "../../server/src/semantic-scanner.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../server/src/storage.ts";
import { SqliteAssistanceBudgetStore } from "../../server/src/assistance.ts";

let coreReady: Promise<unknown> | undefined;
function ensureCore() {
  return (coreReady ??= readFile(
    new URL(
      "../../../packages/core/generated/jvc_runtime_bg.wasm",
      import.meta.url,
    ),
  ).then((bytes) => initializeCore(bytes)));
}

const unitVector = () =>
  Array.from({ length: 4096 }, (_, index) => (index === 0 ? 1 : 0));

test("9.6.5: meaning search at a reached budget limit shows word results and the time line, and the editor works by hand", async ({
  page,
}) => {
  await ensureCore();
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "web-ai-budget-"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
    4,
  );
  const objects = new FileObjectStore(join(directory, "objects"));
  const vectors = new SqliteVectorStore(
    join(directory, "semantic-vectors.sqlite"),
  );
  const scanner = new NodeVectorScanner(
    join(directory, "semantic-vectors.sqlite"),
  );
  const budgetStore = new SqliteAssistanceBudgetStore(
    join(directory, "assistance-spending.sqlite"),
  );
  const realNow = Date.now.bind(Date);
  const targetNow = realNow();
  let clock = targetNow - 10 * 86400000;

  const profile = createQwenProfile("42".repeat(16), "nebius");
  const selectedProfile = profileId(profile);
  const seed = new Uint8Array(32).fill(71);
  const view = createEvent(
    seed,
    [],
    "a".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "Budget browser test view",
      description: [],
      notes: [],
      roots: [],
      rafsi_threshold: { numerator: 1, denominator: 1 },
      H: { numerator: 3, denominator: 1 },
      alpha: { numerator: 1, denominator: 2 },
      excluded: [],
      calculation: "simple-routes-bounds-v1",
      work: 1000,
      import_sets: [],
      account_witnesses: [],
      account_authority: false,
    },
  );
  const word = { language: "jbo", spelling: "cukta" } as const;
  const definition = createEvent(
    seed,
    [view.envelope.id],
    "b".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    },
    {
      word,
      language: "en",
      text: [["x1 is a book about subject x2 by author x3."]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: "book", sense: "printed work" }],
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

  let currentCost = 1.0;
  const provider = {
    ...providerConfig(
      {
        JVC_AI_ENABLED: "enabled",
        JVC_AI_BASE_URL: "https://openrouter.ai/api/v1",
      },
      async () => "disposable-browser-budget-key",
    )!,
    fetch: (async (url) => {
      if (String(url).endsWith("/embeddings")) {
        return Response.json({
          model: EMBEDDING_MODEL,
          data: [{ index: 0, embedding: unitVector() }],
          usage: { prompt_tokens: 20, total_tokens: 20, cost: currentCost },
        });
      }
      return Response.json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              tool_calls: [
                {
                  id: "answer",
                  type: "function",
                  function: {
                    name: "submit_answer",
                    arguments: JSON.stringify({
                      word_type: "gismu",
                      alternative: null,
                      alternative_reason: null,
                      existing: null,
                      reason: "Root word.",
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, cost: currentCost },
      });
    }) as typeof fetch,
  };

  let service: DictionaryService | undefined;
  try {
    service = new DictionaryService(objects, coordinator, {
      serverId: "budget-browser-test",
      selectedView: view.envelope.id,
      policyUrl: "https://example.invalid/policy",
      now: () => clock,
      assistance: {
        provider,
        budgetStore,
        ...({ now: () => clock } as Record<string, unknown>),
      },
      semantic: {
        profile: selectedProfile,
        store: vectors,
        cache: vectors.queryCache,
        scanner,
      },
    });
    await service.admitMany(
      [view, definition].map((record) => utf8(JSON.stringify(record))),
    );
    const source = await service.semanticSource(profile);
    const generation = await vectors.create(source.context, profile);
    const indexer = new SemanticIndexer(vectors, {
      embed: async (inputs, _caller, _signal, before) => {
        const operation = "embedding:index:fixture";
        await before?.(operation);
        return {
          operation,
          model: profile.model,
          vectors: inputs.map(() =>
            Float32Array.from({ length: 4096 }, (_, i) => (i === 0 ? 1 : 0)),
          ),
          usage: {
            inputTokens: inputs.length,
            totalTokens: inputs.length,
            costUsd: 0,
          },
        };
      },
    });
    await indexer.prepare(generation.id, source);
    await indexer.run(generation.id);
    await vectors.publish(generation.id, null);

    // Spend 100.00 USD across 10 past days using the injected clock (10 USD/day, 1 USD/network).
    Date.now = () => clock;
    try {
      const startDay = Math.floor((targetNow - 11 * 86400000) / 86400000);
      for (let day = 0; day < 10; day++) {
        for (let slot = 0; slot < 10; slot++) {
          clock =
            (startDay + day) * 86400000 +
            Math.floor(slot / 2) * 3600000 +
            60000;
          const network = `198.51.${day}.${slot + 1}`;
          const sessionRes = await service.fetch(
            new Request("http://127.0.0.1/api/v1/session", {
              headers: { origin: "http://127.0.0.1" },
            }),
            network,
          );
          const cookie = sessionRes.headers.get("set-cookie")!.split(";")[0];
          const { csrf } = (await sessionRes.json()) as { csrf: string };
          const assistRes = await service.fetch(
            new Request("http://127.0.0.1/api/v1/assist", {
              method: "POST",
              headers: {
                origin: "http://127.0.0.1",
                "content-type": "application/json",
                cookie,
                "x-csrf-token": csrf,
              },
              body: JSON.stringify({
                operation: "type",
                draft_revision: `setup-${day}-${slot}`,
                language: "en",
                meaning: "A book.",
                current: {
                  word_type: null,
                  classification: null,
                  spelling: null,
                  text: [],
                  frame: null,
                  glosses: [],
                  formation: null,
                  compound: null,
                },
                context: [],
                profile: "default",
              }),
            }),
            network,
          );
          expect(assistRes.status).toBe(202);
          const { job } = (await assistRes.json()) as { job: string };
          for (let attempt = 0; attempt < 100; attempt++) {
            const pollRes = await service.fetch(
              new Request(`http://127.0.0.1/api/v1/jobs/${job}`, {
                headers: { origin: "http://127.0.0.1", cookie },
              }),
              network,
            );
            const state = ((await pollRes.json()) as { state: string }).state;
            if (!["queued", "running"].includes(state)) break;
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          await service.fetch(
            new Request(`http://127.0.0.1/api/v1/jobs/${job}`, {
              method: "DELETE",
              headers: {
                origin: "http://127.0.0.1",
                cookie,
                "x-csrf-token": csrf,
              },
            }),
            network,
          );
        }
      }
      clock = targetNow;
    } finally {
      Date.now = realNow;
    }

    currentCost = 0.001;
    let cookieHeader = "";
    await page.route("**/api/v1/**", async (route) => {
      const incoming = route.request();
      const headers = new Headers(await incoming.allHeaders());
      if (cookieHeader && !headers.has("cookie"))
        headers.set("cookie", cookieHeader);
      const body = incoming.postDataBuffer();
      const response = await service!.fetch(
        new Request(incoming.url(), {
          method: incoming.method(),
          headers,
          body: body ? new Uint8Array(body) : undefined,
        }),
        "203.0.113.77",
      );
      const setCookie = response.headers.get("set-cookie");
      if (setCookie) cookieHeader = setCookie.split(";")[0];
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() !== "set-cookie") responseHeaders[key] = value;
      });
      await route.fulfill({
        status: response.status,
        headers: responseHeaders,
        body: Buffer.from(await response.arrayBuffer()),
      });
    });

    // 1. Meaning search at the reached limit: word results stay visible and meaning search shows the time line.
    await page.goto("/search?q=book&lang=en");
    const definitions = page.getByRole("region", {
      name: "Definitions",
      exact: true,
    });
    await expect(
      definitions.getByRole("link", { name: "cukta", exact: true }),
    ).toBeVisible();
    const meaning = page.getByRole("region", {
      name: "Similar in meaning",
      exact: true,
    });
    expect(await secondClick(meaning.getByRole("button", { name: "Allow meaning search" }))).toEqual([]);
    await meaning
      .getByRole("button", { name: "Allow meaning search", exact: true })
      .click();
    await expect(meaning).toContainText(
      /Meaning search is not available until [A-Z][a-z]{2} \d{1,2}/,
    );
    await expect(
      definitions.getByRole("link", { name: "cukta", exact: true }),
    ).toBeVisible();

    // Every refusal keeps the button, and a short one says that the search is busy.
    const again = meaning.getByRole("button", {
      name: "Try meaning search again",
      exact: true,
    });
    await expect(again).toBeVisible();
    let refusal: { code: string; seconds: string } | null = null;
    let attempts = 0;
    await page.route("**/api/v1/search/semantic", async (route) => {
      attempts++;
      if (!refusal) return route.fallback();
      await route.fulfill({
        status: 429,
        headers: { "retry-after": refusal.seconds },
        json: {
          code: refusal.code,
          message: "The server refuses the search.",
          event: null,
          field: null,
        },
      });
    });
    for (const [code, seconds, text] of [
      [
        "embedding_busy",
        "90",
        /Meaning search is busy\. Try again at .+, or sooner\./,
      ],
      [
        "billing_network_busy",
        "90",
        /Meaning search is busy\. Try again at .+, or sooner\./,
      ],
      [
        "billing_pending",
        "90",
        /Meaning search is busy\. Try again at .+, or sooner\./,
      ],
      ["billing_network_limit", "3000", /Meaning search is used up for your network until /],
      ["billing_limit", "3000", /Meaning search is not available until /],
      ["embedding_rate_limited", "5", /Meaning search is not available until /],
    ] as const) {
      refusal = { code, seconds };
      const before = attempts;
      await again.click();
      await expect.poll(() => attempts).toBe(before + 1);
      await expect(meaning).toContainText(text);
      await expect(again).toBeVisible();
    }
    // A place is free again, although the latest possible time has not passed.
    refusal = null;
    provider.monthlyBudgetUsd = 200;
    await again.click();
    await expect(
      meaning.getByRole("link", { name: "cukta", exact: true }),
    ).toBeVisible();
    await expect(again).toHaveCount(0);
    provider.monthlyBudgetUsd = 100;

    // 2. Editor at the reached limit: shows the limit notice with date and remains usable by hand.
    await page.goto("/new");
    await page
      .getByLabel("Meaning", { exact: true })
      .fill("A printed book for readers.");
    await page.getByRole("link", { name: /Skip to the full editor/i }).click();
    await page
      .getByRole("button", {
        name: /Fill in places and glosses|Rewrite definition|Suggest|Recommend/i,
      })
      .first()
      .click();
    const consentDialog = page.getByRole("dialog", {
      name: "Before using AI assistance",
    });
    await expect(consentDialog).toBeVisible();
    expect(await secondClick(consentDialog.getByRole("button", { name: "Allow these tasks" }))).toEqual([]);
    await consentDialog
      .getByRole("button", { name: "Allow these tasks", exact: true })
      .click();
    await expect(page.locator(".ai-action .notice").first()).toContainText(
      /AI help is used up for this month on this server until [A-Z][a-z]{2} \d{1,2}/,
    );

    // Edit fields by hand after the refusal and continue to review.
    const headwordInput = page.getByLabel("Headword", { exact: true });
    await headwordInput.fill("broda");
    await expect(headwordInput).toHaveValue("broda");
    await page.getByLabel("Type", { exact: true }).selectOption("gismu");
    const glossInput = page.getByLabel("Add a gloss", { exact: true });
    await glossInput.fill("sample book");
    await glossInput.press("Enter");
    await expect(page.getByText("sample book", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await expect(page).toHaveURL(/\/new\/publish$/);
  } finally {
    Date.now = realNow;
    await service?.drainSemanticQueries();
    await service?.prepareEvaluationShutdown();
    await scanner.close();
    vectors.close();
    budgetStore.close();
    coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("9.3: editor shows clear text and stays usable by hand for every AI budget limit case", async ({
  page,
}) => {
  const cases: {
    code: string;
    message: string;
    retryAfter?: string;
    expected: RegExp;
  }[] = [
    {
      code: "billing_network_limit",
      message: "The server can word this in any way.",
      retryAfter: "1800",
      expected:
        /AI help is used up for your network until .+\. You can fill the fields in by hand\./,
    },
    {
      code: "billing_session_limit",
      message: "The server can word this in any way.",
      retryAfter: "1800",
      expected:
        /You used up AI help in this session until .+\. You can fill the fields in by hand\./,
    },
    {
      code: "billing_network_busy",
      message:
        "Another AI task from your network still runs. Try again at 14:02 UTC, or sooner.",
      retryAfter: "45",
      expected:
        /Another AI task from your network still runs\. Try again at .+, or sooner\. You can fill the fields in by hand\./,
    },
    {
      code: "billing_limit",
      message: "The server can word this in any way.",
      retryAfter: "1800",
      expected:
        /AI help is used up for now on this server until .+\. You can fill the fields in by hand\./,
    },
    {
      code: "quota",
      message:
        "The private inference quota is exhausted. Save or dismiss earlier results, then try again.",
      retryAfter: "100",
      expected:
        /The private inference quota is exhausted\. Save or dismiss earlier results, then try again\. You can fill the fields in by hand\./,
    },
    {
      code: "billing_pending",
      message:
        "AI help is busy for now on this server. Try again at 14:02 UTC, or sooner.",
      retryAfter: "60",
      expected:
        /AI help is busy for now on this server\. Try again at .+, or sooner\. You can fill the fields in by hand\./,
    },
    {
      code: "billing_monthly_limit",
      message:
        "AI help is used up for this month on this server until Jan 15, 2027.",
      retryAfter: String(20 * 86400),
      expected:
        /AI help is used up for this month on this server until [A-Z][a-z]{2} \d{1,2}.*\. You can fill the fields in by hand\./,
    },
    {
      code: "billing_request_too_large",
      message:
        "Make the request smaller: use less context or a shorter text. This request exceeds a server spending limit.",
      expected:
        /Make the request smaller: use less context or a shorter text\. This request exceeds a server spending limit\. You can fill the fields in by hand\./,
    },
  ];

  let active = cases[0];
  await page.route("**/api/v1/capabilities", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.features.assistance = true;
    json.assistance_profiles = [
      {
        id: "default",
        label: "AI assistance",
        provider: "Synthetic Budget Provider",
        model: "synthetic-model",
        operations: [
          "type",
          "lujvo",
          "gismu-sources",
          "cmavo-class",
          "definition",
          "places-glosses",
        ],
        disclosure: "Synthetic budget disclosure.",
      },
    ];
    await route.fulfill({ json });
  });
  await page.route("**/api/v1/session", (route) =>
    route.fulfill({
      status: 200,
      headers: {
        "set-cookie":
          "__Host-jvc-assist=00000000-0000-0000-0000-000000000001; Path=/; HttpOnly; SameSite=Strict",
      },
      json: { csrf: "synthetic-csrf" },
    }),
  );
  await page.route("**/api/v1/assist", (route) =>
    route.fulfill({
      status: 429,
      headers: active.retryAfter ? { "retry-after": active.retryAfter } : {},
      json: {
        code: active.code,
        message: active.message,
        event: null,
        field: null,
      },
    }),
  );

  await page.goto("/new");
  await page
    .getByLabel("Meaning", { exact: true })
    .fill("A traveler goes somewhere.");
  await page.getByRole("link", { name: /Skip to the full editor/i }).click();

  for (let index = 0; index < cases.length; index++) {
    active = cases[index];
    const buttonName =
      index === 0 ? /Suggest|Rewrite|Fill|Recommend/i : "Try again";
    await page.getByRole("button", { name: buttonName }).first().click();
    if (index === 0) {
      const dialog = page.getByRole("dialog", {
        name: "Before using AI assistance",
      });
      await expect(dialog).toBeVisible();
      await dialog
        .getByRole("button", { name: "Allow these tasks", exact: true })
        .click();
    }
    const notice = page.locator(".ai-action .notice").first();
    await expect(notice).toHaveText(active.expected);
    const headword = page.getByLabel("Headword", { exact: true });
    await headword.fill(`broda${index + 1}`);
    await expect(headword).toHaveValue(`broda${index + 1}`);
  }
});
