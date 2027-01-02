import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { before, test } from "node:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { waitFor } from "./fixtures/wait-for.ts";
import {
  createEvent,
  initializeCore,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import {
  AssistanceService,
  estimateAssistanceCost,
  maximumAssistanceCost,
  parseAssistRequest,
  type AssistRequest,
  type AssistanceBudgetStore,
  type AssistanceOptions,
  type ContextDefinition,
} from "../src/assistance.ts";
import {
  AssistanceError,
  inferenceTurnCost,
  EMBEDDING_MODEL,
  providerConfig,
  reportedCost,
  type ProviderConfig,
} from "../src/inference.ts";
import { DictionaryService } from "../src/service.ts";
import { createQwenProfile, profileId } from "../src/semantic/profile.ts";
import { SemanticIndexer } from "../src/semantic/indexer.ts";
import { createLifecycleServer } from "../../../apps/server/src/lifecycle.ts";
import { SqliteAssistanceBudgetStore } from "../../../apps/server/src/assistance.ts";
import { SqliteVectorStore } from "../../../apps/server/src/semantic.ts";
import { NodeVectorScanner } from "../../../apps/server/src/semantic-scanner.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);

const terraSettings = {
  JVC_AI_ENABLED: "enabled",
  JVC_AI_MODEL: "openai/gpt-6.1-terra",
  JVC_AI_PROVIDER_ROUTE: "openai",
  JVC_AI_REASONING_EFFORT: "medium",
  JVC_AI_INPUT_PRICE: "1.25",
  JVC_AI_OUTPUT_PRICE: "5",
};
const paddedPriceSettings = {
  JVC_AI_ENABLED: "enabled",
  JVC_AI_INPUT_PRICE: "0.45",
};

function paddedParagraphs(quoteChars: number): string[][] {
  return [[`x1 goes to x2. ${'"'.repeat(quoteChars)}`]];
}

function definitionRequest(quoteChars = 10): AssistRequest {
  return {
    operation: "definition",
    draft_revision: "d2-budget-test",
    language: "en",
    meaning: "A traveler goes to a destination.",
    current: {
      word_type: "gismu",
      classification: { kind: "gismu", selmaho: [] },
      spelling: "klama",
      text: paddedParagraphs(quoteChars),
      frame: null,
      glosses: [],
      formation: null,
      compound: null,
    },
    context: [],
    profile: "default",
  };
}

function requestWithReservation(
  targetUsd: number,
  provider: ProviderConfig,
): AssistRequest {
  const base = definitionRequest(0);
  const baseEstimate = estimateAssistanceCost(base, [], provider);
  const deltaEstimate =
    estimateAssistanceCost(definitionRequest(1000), [], provider) -
    baseEstimate;
  const perQuoteChar = deltaEstimate / 1000;
  const quoteChars = Math.max(
    1,
    Math.round((targetUsd - baseEstimate) / perQuoteChar),
  );
  const tuned = definitionRequest(quoteChars);
  parseAssistRequest(tuned);
  const estimate = estimateAssistanceCost(tuned, [], provider);
  assert.ok(
    Math.abs(estimate - targetUsd) < 0.005,
    `Expected ~${targetUsd} USD reservation, got ${estimate} USD.`,
  );
  return tuned;
}

function definitionCompletion(cost: number | null) {
  return {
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
                  text: "x1 travels to destination x2.",
                  reason: "Clear definition.",
                }),
              },
            },
          ],
        },
      },
    ],
    usage:
      cost === null ? {} : { prompt_tokens: 100, completion_tokens: 50, cost },
  };
}

function buildApp(
  provider: ProviderConfig,
  now: () => number,
  options: Partial<AssistanceOptions> = {},
  context: ContextDefinition[] = [],
) {
  const service = new AssistanceService(
    { provider, ...options, now },
    "d2-budget-test",
    async (ids) => context.filter((entry) => ids.includes(entry.event)),
  );
  const route = (
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
    network = "198.51.100.1",
    method = body ? "POST" : "GET",
  ) =>
    service.route(
      new Request(`http://localhost${path}`, {
        method,
        headers: { origin: "http://localhost", ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
      path,
      async () => new TextEncoder().encode(JSON.stringify(body)),
      network,
    );
  const session = async (network = "198.51.100.1") => {
    const response = (await route("/session", {}, undefined, network))!;
    assert.equal(response.status, 200);
    return {
      cookie: response.headers.get("set-cookie")!.split(";")[0],
      "x-csrf-token": ((await response.json()) as { csrf: string }).csrf,
    };
  };
  const poll = async (
    id: string,
    headers: Record<string, string>,
    network = "198.51.100.1",
  ) => {
    let value: { state: string } = { state: "queued" };
    await waitFor(async () => {
      value = (await (await route(
        `/jobs/${id}`,
        headers,
        undefined,
        network,
      ))!.json()) as { state: string };
      return !["queued", "running", "cancel_requested"].includes(value.state);
    }, "Job did not finish.");
    return value;
  };
  const runSettled = async (request: AssistRequest, network: string) => {
    const headers = await session(network);
    const response = (await route("/assist", headers, request, network))!;
    assert.equal(
      response.status,
      202,
      `Expected 202 during setup, got ${response.status}: ${await response.clone().text()}`,
    );
    const id = ((await response.json()) as { job: string }).job;
    assert.equal((await poll(id, headers, network)).state, "completed");
    await route(`/jobs/${id}`, headers, undefined, network, "DELETE");
  };
  return { service, route, session, poll, runSettled };
}

async function spendNinetyNineNinetyOverTenDays(
  setClock: (value: number) => void,
  startUtcMs: number,
  runSettled: (request: AssistRequest, network: string) => Promise<void>,
  request: AssistRequest,
) {
  // 10 days * 9 requests/day * 1.11 USD = 99.90 USD.
  // Each request comes from a distinct network, spaced 1 hour apart:
  // hourly spend <= 1.11 USD (<= 5), daily spend = 9.99 USD (<= 10),
  // per-network spend before admission = 0 (< 1 and < 2).
  for (let day = 0; day < 10; day++) {
    for (let slot = 0; slot < 9; slot++) {
      setClock(startUtcMs + day * 86400000 + (slot + 1) * 3600000);
      await runSettled(request, `198.51.${day}.${slot + 1}`);
    }
  }
  // Move more than 24 hours past the last request of day 9 so hourly and 24-hour windows are empty.
  setClock(startUtcMs + 10 * 86400000 + 12 * 3600000);
}

test("9.6.1: spending 99.90 USD over 10 days refuses a 0.40 USD request with 429 billing_monthly_limit and Retry-After above 19 days", async (t) => {
  const start = Date.UTC(2026, 11, 1, 0, 0, 0);
  let clock = start;
  t.mock.method(Date, "now", () => clock);
  let currentCost = 1.11;
  const provider: ProviderConfig = {
    ...providerConfig(paddedPriceSettings, async () => "disposable-d2-key")!,
    fetch: (async () =>
      Response.json(definitionCompletion(currentCost))) as typeof fetch,
  };
  const fortyCentRequest = requestWithReservation(0.4, provider);
  const app = buildApp(provider, () => clock);
  await spendNinetyNineNinetyOverTenDays(
    (value) => {
      clock = value;
    },
    start,
    app.runSettled,
    fortyCentRequest,
  );
  currentCost = 0.01;
  const headers = await app.session("203.0.113.50");
  const refused = (await app.route(
    "/assist",
    headers,
    fortyCentRequest,
    "203.0.113.50",
  ))!;
  assert.equal(refused.status, 429);
  const body = (await refused.json()) as { code: string; message: string };
  assert.equal(body.code, "billing_monthly_limit");
  const retryAfter = Number(refused.headers.get("retry-after"));
  assert.ok(
    Number.isInteger(retryAfter) && retryAfter > 19 * 86400,
    `Expected Retry-After > ${19 * 86400}s (19 days), got ${refused.headers.get("retry-after")}`,
  );
});

test("9.6.2: the 30-day limit persists after closing and rebuilding the service on the same ledger file", async (t) => {
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "ai-budget-d2-"));
  const ledgerPath = join(directory, "assistance-spending.sqlite");
  let store: SqliteAssistanceBudgetStore | undefined =
    new SqliteAssistanceBudgetStore(ledgerPath);
  try {
    const start = Date.UTC(2026, 11, 1, 0, 0, 0);
    let clock = start;
    t.mock.method(Date, "now", () => clock);
    const makeProvider = (cost: number): ProviderConfig => ({
      ...providerConfig(paddedPriceSettings, async () => "disposable-d2-key")!,
      fetch: (async () =>
        Response.json(definitionCompletion(cost))) as typeof fetch,
    });
    const firstProvider = makeProvider(1.11);
    const fortyCentRequest = requestWithReservation(0.4, firstProvider);
    const firstApp = buildApp(firstProvider, () => clock, {
      budgetStore: store as AssistanceBudgetStore,
    });
    await spendNinetyNineNinetyOverTenDays(
      (value) => {
        clock = value;
      },
      start,
      firstApp.runSettled,
      fortyCentRequest,
    );
    store.close();
    store = new SqliteAssistanceBudgetStore(ledgerPath);
    const secondApp = buildApp(makeProvider(0.01), () => clock, {
      budgetStore: store as AssistanceBudgetStore,
    });
    const headers = await secondApp.session("203.0.113.51");
    const refused = (await secondApp.route(
      "/assist",
      headers,
      fortyCentRequest,
      "203.0.113.51",
    ))!;
    assert.equal(refused.status, 429);
    const body = (await refused.json()) as { code: string };
    assert.equal(body.code, "billing_monthly_limit");
    const retryAfter = Number(refused.headers.get("retry-after"));
    assert.ok(
      Number.isInteger(retryAfter) && retryAfter > 19 * 86400,
      `Expected Retry-After > 19 days after restart, got ${refused.headers.get("retry-after")}`,
    );
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("9.6.3: after the clock passes Retry-After, the 30-day-limited request runs", async (t) => {
  const start = Date.UTC(2026, 11, 1, 0, 0, 0);
  let clock = start;
  t.mock.method(Date, "now", () => clock);
  let currentCost = 1.11;
  const provider: ProviderConfig = {
    ...providerConfig(paddedPriceSettings, async () => "disposable-d2-key")!,
    fetch: (async () =>
      Response.json(definitionCompletion(currentCost))) as typeof fetch,
  };
  const fortyCentRequest = requestWithReservation(0.4, provider);
  const app = buildApp(provider, () => clock);
  await spendNinetyNineNinetyOverTenDays(
    (value) => {
      clock = value;
    },
    start,
    app.runSettled,
    fortyCentRequest,
  );
  currentCost = 0.01;
  const refused = (await app.route(
    "/assist",
    await app.session("203.0.113.60"),
    fortyCentRequest,
    "203.0.113.60",
  ))!;
  assert.equal(refused.status, 429);
  assert.equal(
    ((await refused.json()) as { code: string }).code,
    "billing_monthly_limit",
  );
  const retryAfter = Number(refused.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 19 * 86400);
  clock += retryAfter * 1000 + 1000;
  const headers = await app.session("203.0.113.61");
  const accepted = (await app.route(
    "/assist",
    headers,
    fortyCentRequest,
    "203.0.113.61",
  ))!;
  assert.equal(accepted.status, 202);
  const id = ((await accepted.json()) as { job: string }).job;
  assert.equal(
    (await app.poll(id, headers, "203.0.113.61")).state,
    "completed",
  );
});

test("9.6.4: providerConfig defaults with no budget settings are 7, 10, 1, 2, and 100 USD", () => {
  const defaults = providerConfig(
    { JVC_AI_ENABLED: "enabled" },
    async () => "disposable-d2-key",
  )!;
  assert.ok(defaults);
  assert.equal(defaults.hourlyBudgetUsd, 7);
  assert.equal(defaults.dailyBudgetUsd, 10);
  assert.equal(defaults.networkHourlyBudgetUsd, 1);
  assert.equal(defaults.networkDailyBudgetUsd, 2);
  assert.equal(defaults.monthlyBudgetUsd, 100);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function byteLimitCompoundRequest(): {
  request: AssistRequest;
  context: ContextDefinition[];
} {
  const place = () => ({
    index: 1,
    description: [["A traveler."]],
    glosses: [],
    type_hints: [],
    defaults: [],
    constraints: [],
    derivation: [],
  });
  const baseParts = ["klama", "karce"].map((spelling, index) => ({
    word: { language: "jbo", spelling },
    definition: `jve1:${String(index + 1).repeat(64)}`,
    rafsi: spelling.slice(0, 4),
  }));
  const request: AssistRequest = {
    operation: "places-glosses",
    draft_revision: "r".repeat(128),
    language: "en",
    meaning: "M".repeat(16384),
    current: {
      word_type: "lujvo",
      classification: null,
      spelling: "klamkarce",
      text: [[""]],
      frame: null,
      glosses: [],
      formation: null,
      compound: {
        components: Array.from(
          { length: 64 },
          (_, index) => baseParts[index % baseParts.length],
        ),
        morphology: { id: "https://example.test/morphology", version: "1" },
        scoring: { id: "https://example.test/scoring", version: "1" },
      },
    },
    context: [],
    profile: "default",
  };
  const context: ContextDefinition[] = baseParts.map((component) => ({
    event: component.definition,
    body: {
      word: component.word,
      frame: {
        role: "predicate",
        arity: { mode: "fixed", count: 256 },
        places: Array.from({ length: 256 }, (_, index) => ({
          ...place(),
          index: index + 1,
        })),
        tail: null,
        constraints: [],
      },
    },
  }));
  while (context.length < 32) {
    const event = `jve1:${context.length.toString(16).padStart(64, "0")}`;
    if (context.some((entry) => entry.event === event)) continue;
    context.push({
      event,
      body: { word: { language: "jbo", spelling: "broda" }, text: [] },
    });
  }
  request.context = context.map((entry) => entry.event);
  const bodyRoom =
    262144 - new TextEncoder().encode(JSON.stringify(request)).byteLength;
  request.current.text = [['"'.repeat(Math.floor(bodyRoom / 2))]];
  context[0].body.text = [[""]];
  const contextRoom =
    131072 - new TextEncoder().encode(JSON.stringify(context)).byteLength;
  context[0].body.text = [['"'.repeat(Math.floor(contextRoom / 2))]];
  parseAssistRequest(request);
  return { request, context };
}

function multiStepPlacesCompletion(body: string, cost = 0.005) {
  const parsed = JSON.parse(body);
  const tool = parsed.tools?.[0]?.function;
  const props = tool?.parameters?.properties ?? {};
  let answer: Record<string, unknown>;
  if ("places" in props) {
    answer = {
      places: [{ description: "x1 goes to destination." }],
      reason: "One place.",
    };
  } else if ("word" in props) {
    answer = {
      word: { gloss: "traveler", sense: "motion to a destination" },
      x1: { gloss: "goer", sense: "the traveler" },
    };
  } else if (
    "x1" in props &&
    props.x1?.type === "array" &&
    props.x1?.items?.properties?.component
  ) {
    answer = {
      x1: [
        {
          component: "unclear",
          reason: "unclear: Multiple component definitions can match.",
        },
      ],
    };
  } else {
    answer = {
      x1: [{ type: "agent", reason: "The participant acts." }],
    };
  }
  if ("report" in props) answer.report = "Mock decision report.";
  return {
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
                arguments: JSON.stringify(answer),
              },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50, cost },
  };
}

function existingFramePlacesRequest(
  targetUsd: number,
  provider: ProviderConfig,
): AssistRequest {
  const make = (quoteChars: number): AssistRequest => ({
    operation: "places-glosses",
    draft_revision: "d2-existing-places-test",
    language: "en",
    meaning: "A traveler goes somewhere.",
    current: {
      word_type: "gismu",
      classification: { kind: "gismu", selmaho: [] },
      spelling: "klama",
      text: paddedParagraphs(quoteChars),
      frame: {
        role: "predicate",
        arity: { mode: "fixed", count: 1 },
        places: [
          {
            index: 1,
            description: [["A traveler."]],
            glosses: [],
            type_hints: [],
            defaults: [],
            constraints: [],
            derivation: [],
          },
        ],
        tail: null,
        constraints: [],
      },
      glosses: [],
      formation: null,
      compound: null,
    },
    context: [],
    profile: "default",
  });
  const base = make(0);
  const baseEstimate = estimateAssistanceCost(base, [], provider);
  const perQuoteChar =
    (estimateAssistanceCost(make(1000), [], provider) - baseEstimate) / 1000;
  const quoteChars = Math.max(
    0,
    Math.round((targetUsd - baseEstimate) / perQuoteChar),
  );
  const request = make(quoteChars);
  parseAssistRequest(request);
  const estimate = estimateAssistanceCost(request, [], provider);
  assert.ok(
    Math.abs(estimate - targetUsd) < 0.01,
    `Expected ~${targetUsd} USD reservation, got ${estimate} USD.`,
  );
  return request;
}

function gismuPlacesRequestWithReservation(
  targetUsd: number,
  provider: ProviderConfig,
): { request: AssistRequest; context: ContextDefinition[] } {
  const ctxEvent = `jve1:${"9".repeat(64)}`;
  const make = (
    reqQuotes: number,
    ctxQuotes: number,
  ): { request: AssistRequest; context: ContextDefinition[] } => {
    const context: ContextDefinition[] =
      ctxQuotes > 0
        ? [
            {
              event: ctxEvent,
              body: {
                word: { language: "jbo", spelling: "broda" },
                text: paddedParagraphs(ctxQuotes),
              },
            },
          ]
        : [];
    const request: AssistRequest = {
      operation: "places-glosses",
      draft_revision: "d2-gismu-places-test",
      language: "en",
      meaning: "A traveler goes somewhere.",
      current: {
        word_type: "gismu",
        classification: { kind: "gismu", selmaho: [] },
        spelling: "klama",
        text: paddedParagraphs(reqQuotes),
        frame: null,
        glosses: [],
        formation: null,
        compound: null,
      },
      context: context.map((entry) => entry.event),
      profile: "default",
    };
    return { request, context };
  };
  const base = make(0, 0);
  const baseEstimate = estimateAssistanceCost(
    base.request,
    base.context,
    provider,
  );
  const sample = make(1000, 0);
  const perQuoteChar =
    (estimateAssistanceCost(sample.request, sample.context, provider) -
      baseEstimate) /
    1000;
  const totalQuotes = Math.max(
    0,
    Math.round((targetUsd - baseEstimate) / perQuoteChar),
  );
  const reqQuotes = Math.min(totalQuotes, 100000);
  const ctxQuotes = Math.max(0, totalQuotes - reqQuotes);
  const built = make(reqQuotes, ctxQuotes);
  parseAssistRequest(built.request);
  const estimate = estimateAssistanceCost(
    built.request,
    built.context,
    provider,
  );
  assert.ok(
    Math.abs(estimate - targetUsd) < 0.01,
    `Expected ~${targetUsd} USD reservation, got ${estimate} USD.`,
  );
  return built;
}

function placesRequestWithReservation(
  targetUsd: number,
  provider: ProviderConfig,
): { request: AssistRequest; context: ContextDefinition[] } {
  const baseParts = ["klama", "karce"].map((spelling, index) => ({
    word: { language: "jbo", spelling },
    definition: `jve1:${String(index + 1).repeat(64)}`,
    rafsi: spelling.slice(0, 4),
  }));
  const context: ContextDefinition[] = baseParts.map((component) => ({
    event: component.definition,
    body: {
      word: component.word,
      frame: {
        role: "predicate",
        arity: { mode: "fixed", count: 1 },
        places: [
          {
            index: 1,
            description: [["A traveler."]],
            glosses: [],
            type_hints: [],
            defaults: [],
            constraints: [],
            derivation: [],
          },
        ],
        tail: null,
        constraints: [],
      },
      text: [[""]],
    },
  }));
  while (context.length < 16) {
    const event = `jve1:${context.length.toString(16).padStart(64, "0")}`;
    if (context.some((entry) => entry.event === event)) continue;
    context.push({
      event,
      body: { word: { language: "jbo", spelling: "broda" }, text: [[""]] },
    });
  }
  const make = (quoteChars: number): AssistRequest => ({
    operation: "places-glosses",
    draft_revision: "d2-places-test",
    language: "en",
    meaning: "M".repeat(16384),
    current: {
      word_type: "lujvo",
      classification: null,
      spelling: "klamkarce",
      text: paddedParagraphs(quoteChars),
      frame: null,
      glosses: [],
      formation: null,
      compound: {
        components: baseParts,
        morphology: { id: "https://example.test/morphology", version: "1" },
        scoring: { id: "https://example.test/scoring", version: "1" },
      },
    },
    context: context.map((entry) => entry.event),
    profile: "default",
  });
  const base = make(0);
  const baseEstimate = estimateAssistanceCost(base, context, provider);
  const deltaEstimate =
    estimateAssistanceCost(make(1000), context, provider) - baseEstimate;
  const perQuoteChar = deltaEstimate / 1000;
  const needed = Math.max(
    0,
    Math.round((targetUsd - baseEstimate) / perQuoteChar),
  );
  // Keep request <= 262144 bytes and put any extra quote chars into context <= 131072 bytes.
  const maxRequestQuotes = 110000;
  const reqQuotes = Math.min(needed, maxRequestQuotes);
  const ctxQuotes = Math.max(0, needed - reqQuotes);
  context[2].body.text = paddedParagraphs(ctxQuotes);
  const request = make(reqQuotes);
  parseAssistRequest(request);
  const estimate = estimateAssistanceCost(request, context, provider);
  assert.ok(
    Math.abs(estimate - targetUsd) < 0.015,
    `Expected ~${targetUsd} USD reservation, got ${estimate} USD.`,
  );
  return { request, context };
}

test("9.6.6 and 9.6.6c: one byte-limit request starts, and a second gets Retry-After then runs, and 2 per-network requests run while a 3rd gets billing_network_busy", async (t) => {
  let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const firstGate = deferred();
  let holdFirst = true;
  const provider: ProviderConfig = {
    ...providerConfig(
      {
        JVC_AI_ENABLED: "enabled",
        JVC_AI_REASONING_EFFORT: "xhigh",
        JVC_AI_DECISION_REPORTS: "enabled",
        JVC_AI_MAX_TOKENS: "20480",
      },
      async () => "disposable-d2-key",
    )!,
    fetch: (async (_url, init) => {
      if (holdFirst) {
        holdFirst = false;
        await firstGate.promise;
      }
      return Response.json(
        multiStepPlacesCompletion(String(init?.body ?? "{}"), 0.005),
      );
    }) as typeof fetch,
  };
  assert.equal(provider.hourlyBudgetUsd, 7);
  assert.equal(provider.dailyBudgetUsd, 10);
  assert.equal(provider.networkHourlyBudgetUsd, 1);
  assert.equal(provider.networkDailyBudgetUsd, 2);
  assert.equal(provider.monthlyBudgetUsd, 100);

  const largest = byteLimitCompoundRequest();
  const largestEstimate = estimateAssistanceCost(
    largest.request,
    largest.context,
    provider,
  );
  assert.ok(
    largestEstimate > 1.59 && largestEstimate < 1.61,
    `Expected largest byte-limit reservation ~1.60 USD, got ${largestEstimate}`,
  );
  assert.ok(maximumAssistanceCost(provider) <= provider.hourlyBudgetUsd);

  provider.hourlyBudgetUsd = largestEstimate * 1.5;
  const app = buildApp(provider, () => clock, {}, largest.context);

  const net1Headers = await app.session("198.51.100.1");
  const firstRes = (await app.route(
    "/assist",
    net1Headers,
    largest.request,
    "198.51.100.1",
  ))!;
  assert.equal(firstRes.status, 202);
  const firstJob = ((await firstRes.json()) as { job: string }).job;

  // The second network must wait for room in the server's hourly allowance.
  const net2Headers = await app.session("198.51.100.2");
  const refusedSecond = (await app.route(
    "/assist",
    net2Headers,
    largest.request,
    "198.51.100.2",
  ))!;
  assert.equal(refusedSecond.status, 429);
  const refusedBody = (await refusedSecond.json()) as { code: string };
  assert.equal(refusedBody.code, "billing_pending");
  const retryHeader = Number(refusedSecond.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryHeader) && retryHeader > 0);

  // After the first request settles, the second network can run.
  firstGate.resolve();
  assert.equal(
    (await app.poll(firstJob, net1Headers, "198.51.100.1")).state,
    "completed",
  );
  await app.route(
    `/jobs/${firstJob}`,
    net1Headers,
    undefined,
    "198.51.100.1",
    "DELETE",
  );

  const acceptedSecond = (await app.route(
    "/assist",
    net2Headers,
    largest.request,
    "198.51.100.2",
  ))!;
  assert.equal(acceptedSecond.status, 202);
  const secondJob = ((await acceptedSecond.json()) as { job: string }).job;
  assert.equal(
    (await app.poll(secondJob, net2Headers, "198.51.100.2")).state,
    "completed",
  );
  await app.route(
    `/jobs/${secondJob}`,
    net2Headers,
    undefined,
    "198.51.100.2",
    "DELETE",
  );

  // Two requests of one network run at once, and a third gets 429 billing_network_busy with Retry-After.
  const gateA = deferred();
  const gateB = deferred();
  let callIndex = 0;
  const concurrentProvider: ProviderConfig = {
    ...providerConfig(
      { JVC_AI_ENABLED: "enabled" },
      async () => "disposable-d2-key",
    )!,
    timeoutMs: 30000,
    fetch: (async (url) => {
      const idx = ++callIndex;
      if (idx === 1) await gateA.promise;
      else if (idx === 2) await gateB.promise;
      if (String(url).endsWith("/embeddings")) {
        return Response.json({
          model: EMBEDDING_MODEL,
          data: [
            {
              index: 0,
              embedding: Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1)),
            },
          ],
          usage: { prompt_tokens: 10, total_tokens: 10, cost: 0.00001 },
        });
      }
      return Response.json(definitionCompletion(0.01));
    }) as typeof fetch,
  };
  const concurrentApp = buildApp(concurrentProvider, () => clock);
  const smallReq = definitionRequest(10);
  const h1 = await concurrentApp.session("198.51.100.10");
  const h2 = await concurrentApp.session("198.51.100.10");
  const h3 = await concurrentApp.session("198.51.100.10");
  const run1 = (await concurrentApp.route(
    "/assist",
    h1,
    smallReq,
    "198.51.100.10",
  ))!;
  const run2 = (await concurrentApp.route(
    "/assist",
    h2,
    smallReq,
    "198.51.100.10",
  ))!;
  assert.equal(run1.status, 202);
  assert.equal(run2.status, 202);

  const run3 = (await concurrentApp.route(
    "/assist",
    h3,
    smallReq,
    "198.51.100.10",
  ))!;
  assert.equal(run3.status, 429);
  assert.equal(
    ((await run3.json()) as { code: string }).code,
    "billing_network_busy",
  );
  assert.equal(run3.headers.get("retry-after"), "30");

  // Query embedding from the same network also gets 429 billing_network_busy with retryAfterMs.
  await assert.rejects(
    concurrentApp.service.embed([new TextEncoder().encode("travel")], {
      kind: "query",
      network: "198.51.100.10",
      route: "nebius",
    }),
    (failure: unknown) =>
      failure instanceof AssistanceError &&
      failure.status === 429 &&
      failure.code === "billing_network_busy" &&
      failure.retryAfterMs === 30000,
  );

  gateA.resolve();
  gateB.resolve();
  const job1 = ((await run1.json()) as { job: string }).job;
  const job2 = ((await run2.json()) as { job: string }).job;
  assert.equal(
    (await concurrentApp.poll(job1, h1, "198.51.100.10")).state,
    "completed",
  );
  assert.equal(
    (await concurrentApp.poll(job2, h2, "198.51.100.10")).state,
    "completed",
  );
});

test("terra settings keep every operation available with the default allowances", async () => {
  const gate = deferred();
  const provider = providerConfig(
    terraSettings,
    async () => "disposable-d2-key",
  )!;
  provider.fetch = async (_url, init) => {
    await gate.promise;
    return Response.json(multiStepPlacesCompletion(String(init?.body), 0.005));
  };
  const largest = byteLimitCompoundRequest();
  const app = buildApp(provider, Date.now, {}, largest.context);
  assert.deepEqual(
    app.service.capabilities().find(({ id }) => id === "default")?.operations,
    provider.operations,
  );
  const ordinary = gismuPlacesRequestWithReservation(1.75, provider).request;
  assert.deepEqual(ordinary.context, []);
  const networks = ["198.51.100.6", "198.51.100.7"];
  const headers = await Promise.all(
    networks.map((network) => app.session(network)),
  );
  const start = async (request: AssistRequest, index: number) =>
    (await app.route("/assist", headers[index], request, networks[index]))!;
  try {
    const refused = await start(largest.request, 0);
    assert.equal(refused.status, 429);
    assert.equal(
      ((await refused.json()) as any).code,
      "billing_request_too_large",
    );
    assert.equal(refused.headers.get("retry-after"), null);
    const responses = await Promise.all(
      networks.map((_network, index) => start(ordinary, index)),
    );
    for (const response of responses) assert.equal(response.status, 202);
    gate.resolve();
    for (const [index, response] of responses.entries()) {
      const { job } = (await response.json()) as { job: string };
      assert.equal(
        (await app.poll(job, headers[index], networks[index])).state,
        "completed",
      );
    }
  } finally {
    gate.resolve();
  }
});

test("9.6.6a: 50 sequential 0.01 USD requests in an hour succeed for one network, and 2.00 USD in 24 hours blocks only that network", async (t) => {
  let clock = Date.UTC(2026, 11, 16, 0, 0, 0);
  t.mock.method(Date, "now", () => clock);
  let settledCost = 0.01;
  const provider: ProviderConfig = {
    ...providerConfig(paddedPriceSettings, async () => "disposable-d2-key")!,
    fetch: (async () =>
      Response.json(definitionCompletion(settledCost))) as typeof fetch,
  };
  const req = requestWithReservation(0.45, provider);
  const app = buildApp(provider, () => clock);
  const authorHeaders = await app.session("198.51.100.20");
  for (let i = 0; i < 50; i++) {
    clock += 30000;
    const response = (await app.route(
      "/assist",
      authorHeaders,
      req,
      "198.51.100.20",
    ))!;
    assert.equal(response.status, 202, `Request ${i + 1} failed`);
    const id = ((await response.json()) as { job: string }).job;
    assert.equal(
      (await app.poll(id, authorHeaders, "198.51.100.20")).state,
      "completed",
    );
    await app.route(
      `/jobs/${id}`,
      authorHeaders,
      undefined,
      "198.51.100.20",
      "DELETE",
    );
  }

  // Second network spends 2.00 USD across three hours within 24 hours (0.70 + 0.70 + 0.60 = 2.00 USD).
  clock = Date.UTC(2026, 11, 17, 0, 0, 0);
  for (const [offsetHours, cost] of [
    [0, 0.7],
    [2, 0.7],
    [4, 0.6],
  ] as const) {
    clock = Date.UTC(2026, 11, 17, offsetHours, 0, 0);
    settledCost = cost;
    await app.runSettled(req, "198.51.100.21");
  }
  settledCost = 0.01;
  const blockedHeaders = await app.session("198.51.100.21");
  const blocked = (await app.route(
    "/assist",
    blockedHeaders,
    req,
    "198.51.100.21",
  ))!;
  assert.equal(blocked.status, 429);
  assert.equal(
    ((await blocked.json()) as { code: string }).code,
    "billing_network_limit",
  );
  assert.ok(Number(blocked.headers.get("retry-after")) > 3600);

  // Another network is admitted at the exact same moment.
  await app.runSettled(req, "198.51.100.22");
});

test("9.6.6b: 10 concurrent 1.80 USD requests from 10 networks never exceed 7 USD in the hour, including after reopen with open requests", async (t) => {
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "ai-budget-6b-"));
  const ledgerPath = join(directory, "assistance-spending.sqlite");
  let store: SqliteAssistanceBudgetStore | undefined =
    new SqliteAssistanceBudgetStore(ledgerPath);
  const gates: ReturnType<typeof deferred>[] = [];
  try {
    let clock = Date.UTC(2026, 11, 18, 9, 0, 0);
    t.mock.method(Date, "now", () => clock);
    const makeProvider = (): ProviderConfig => ({
      ...providerConfig(terraSettings, async () => "disposable-d2-key")!,
      concurrency: 10,
      fetch: (async (_url, init) => {
        const gate = deferred();
        gates.push(gate);
        await gate.promise;
        return Response.json(
          multiStepPlacesCompletion(String(init?.body ?? "{}"), 0.01),
        );
      }) as typeof fetch,
    });
    const firstProvider = makeProvider();
    const { request: oneEightyReq, context: oneEightyCtx } =
      gismuPlacesRequestWithReservation(1.8, firstProvider);
    const firstApp = buildApp(
      firstProvider,
      () => clock,
      { budgetStore: store },
      oneEightyCtx,
    );
    const firstSessions = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        firstApp.session(`198.51.101.${index + 1}`),
      ),
    );
    const responses = await Promise.all(
      firstSessions.map((headers, index) =>
        firstApp.route(
          "/assist",
          headers,
          oneEightyReq,
          `198.51.101.${index + 1}`,
        ),
      ),
    );
    const admitted = responses.filter((res) => res!.status === 202);
    const refused = responses.filter((res) => res!.status === 429);
    assert.equal(admitted.length, 3);
    assert.equal(refused.length, 7);

    const openSnapshot = (await store.load())!;
    assert.equal(openSnapshot.version, 3);
    const heldDuringRun = openSnapshot.entries.reduce(
      (sum, entry) => sum + Math.max(entry.reservedUsd, entry.settledUsd),
      0,
    );
    assert.ok(
      heldDuringRun <= 7 && Math.abs(heldDuringRun - 5.4) < 0.02,
      `Expected ~5.40 USD <= 7 USD held during concurrent run, got ${heldDuringRun}`,
    );

    // Simulate closing the service with the 3 open requests unsettled and reopening on the same ledger.
    store.close();
    store = new SqliteAssistanceBudgetStore(ledgerPath);
    const secondProvider = makeProvider();
    const secondApp = buildApp(
      secondProvider,
      () => clock,
      { budgetStore: store },
      oneEightyCtx,
    );
    const secondSessions = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        secondApp.session(`198.51.102.${index + 1}`),
      ),
    );
    const afterRestartResponses = await Promise.all(
      secondSessions.map((headers, index) =>
        secondApp.route(
          "/assist",
          headers,
          oneEightyReq,
          `198.51.102.${index + 1}`,
        ),
      ),
    );
    assert.equal(
      afterRestartResponses.every((res) => res!.status === 429),
      true,
    );
    const afterRestartSnapshot = (await store.load())!;
    const heldAfterRestart = afterRestartSnapshot.entries.reduce(
      (sum, entry) => sum + Math.max(entry.reservedUsd, entry.settledUsd),
      0,
    );
    assert.ok(heldAfterRestart <= 7 && Math.abs(heldAfterRestart - 5.4) < 0.02);
  } finally {
    for (const gate of gates) gate.resolve();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("9.6.7: a crash after saving a reservation counts the reservation in full across 1h, 24h, and 30d windows", async (t) => {
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "ai-budget-7-"));
  const ledgerPath = join(directory, "assistance-spending.sqlite");
  let store: SqliteAssistanceBudgetStore | undefined =
    new SqliteAssistanceBudgetStore(ledgerPath);
  const crashedCall = deferred();
  const providerEntered = deferred();
  try {
    let clock = Date.UTC(2026, 11, 19, 10, 0, 0);
    t.mock.method(Date, "now", () => clock);
    const crashedProvider: ProviderConfig = {
      ...providerConfig(
        { JVC_AI_ENABLED: "enabled" },
        async () => "disposable-d2-key",
      )!,
      fetch: (async () => {
        providerEntered.resolve();
        await crashedCall.promise;
        return Response.json(definitionCompletion(0.01));
      }) as typeof fetch,
    };
    const { request: largeRequest, context } = byteLimitCompoundRequest();
    const crashedReservation = estimateAssistanceCost(
      largeRequest,
      context,
      crashedProvider,
    );
    const firstApp = buildApp(
      crashedProvider,
      () => clock,
      { budgetStore: store },
      context,
    );
    const h = await firstApp.session("198.51.103.1");
    const started = (await firstApp.route(
      "/assist",
      h,
      largeRequest,
      "198.51.103.1",
    ))!;
    assert.equal(started.status, 202);
    await providerEntered.promise;

    // Close the SQLite ledger without settlement.
    store.close();
    store = new SqliteAssistanceBudgetStore(ledgerPath);

    const monthlyLimit = Number((crashedReservation + 0.5).toFixed(4));
    const nextProvider: ProviderConfig = {
      ...providerConfig(
        {
          ...paddedPriceSettings,
          JVC_AI_MONTHLY_BUDGET_USD: String(monthlyLimit),
        },
        async () => "disposable-d2-key",
      )!,
      fetch: (async () =>
        Response.json(definitionCompletion(0.01))) as typeof fetch,
    };
    const eightyCentReq = existingFramePlacesRequest(0.8, nextProvider);
    const fortyCentReq = requestWithReservation(0.4, nextProvider);
    const secondApp = buildApp(nextProvider, () => clock, {
      budgetStore: store,
    });

    // The crashed reservation leaves only 0.50 USD in the monthly window.
    const refused = (await secondApp.route(
      "/assist",
      await secondApp.session("198.51.103.2"),
      eightyCentReq,
      "198.51.103.2",
    ))!;
    assert.equal(refused.status, 429);

    // Move 2 days forward so 1h and 24h windows expire and the crashed reservation rolls into closed UTC days.
    clock += 2 * 86400000;
    // The 0.80 USD request still exceeds the room in the monthly window.
    const refusedMonthly = (await secondApp.route(
      "/assist",
      await secondApp.session("198.51.103.3"),
      eightyCentReq,
      "198.51.103.3",
    ))!;
    assert.equal(refusedMonthly.status, 429);
    assert.equal(
      ((await refusedMonthly.json()) as { code: string }).code,
      "billing_monthly_limit",
    );

    // The 0.40 USD request fits in the same window.
    await secondApp.runSettled(fortyCentReq, "198.51.103.4");
  } finally {
    crashedCall.resolve();
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("9.6.8 and class check: unreadable ledger stops paid calls with 503 while word search and writes work, and 429 limits never call reportError", async (t) => {
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "ai-budget-8-"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
  );
  const objects = new FileObjectStore(join(directory, "objects"));
  const vectors = new SqliteVectorStore(
    join(directory, "semantic-vectors.sqlite"),
  );
  const scanner = new NodeVectorScanner(
    join(directory, "semantic-vectors.sqlite"),
  );
  const profile = createQwenProfile("88".repeat(16), "nebius");
  const selectedProfile = profileId(profile);
  const seed = new Uint8Array(32).fill(52);
  const view = createEvent(
    seed,
    [],
    "a".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "Unreadable ledger test view",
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
  const word = { language: "jbo", spelling: "klama" } as const;
  const def1 = createEvent(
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
      text: [["x1 goes to destination x2 from origin x3."]],
      frame: null,
      operands: [],
      glosses: [{ language: "en", text: "go", sense: null }],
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

  let providerCalls = 0;
  let corruptLedger = true;
  let memorySnapshot: any = null;
  const reportedErrors: unknown[] = [];
  let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
  t.mock.method(Date, "now", () => clock);

  const budgetStore: AssistanceBudgetStore = {
    async load() {
      if (corruptLedger) throw new Error("Simulated unreadable SQLite ledger.");
      return structuredClone(memorySnapshot);
    },
    async save(snapshot) {
      if (corruptLedger) throw new Error("Simulated unwritable SQLite ledger.");
      memorySnapshot = structuredClone(snapshot);
    },
  };
  const provider: ProviderConfig = {
    ...providerConfig(
      {
        ...paddedPriceSettings,
        JVC_AI_MONTHLY_BUDGET_USD: "1.5",
      },
      async () => "disposable-d2-key",
    )!,
    fetch: (async (url) => {
      providerCalls++;
      if (String(url).endsWith("/embeddings")) {
        return Response.json({
          model: EMBEDDING_MODEL,
          data: [
            {
              index: 0,
              embedding: Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1)),
            },
          ],
          usage: { prompt_tokens: 10, total_tokens: 10, cost: 1.4 },
        });
      }
      return Response.json(definitionCompletion(0.01));
    }) as typeof fetch,
  };

  const service = new DictionaryService(objects, coordinator, {
    serverId: "unreadable-ledger-test",
    selectedView: view.envelope.id,
    policyUrl: "https://example.invalid/policy",
    now: () => clock,
    reportError: (err) => reportedErrors.push(err),
    assistance: {
      provider,
      budgetStore,
      now: () => clock,
    },
    semantic: {
      profile: selectedProfile,
      store: vectors,
      cache: vectors.queryCache,
      scanner,
    },
  });

  try {
    await service.admitMany(
      [view, def1].map((record) => utf8(JSON.stringify(record))),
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
            Float32Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1)),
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

    const manifest = (await (
      await service.fetch(new Request("http://127.0.0.1/api/v1/manifest"))
    ).json()) as { snapshot: string };

    // 1. Unreadable ledger: /api/v1/assist returns 503 billing_unavailable with 0 provider calls.
    const sess = await service.fetch(
      new Request("http://127.0.0.1/api/v1/session", {
        headers: { origin: "http://127.0.0.1" },
      }),
      "198.51.104.1",
    );
    const cookie = sess.headers.get("set-cookie")!.split(";")[0];
    const { csrf } = (await sess.json()) as { csrf: string };
    const assist503 = await service.fetch(
      new Request("http://127.0.0.1/api/v1/assist", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1",
          "content-type": "application/json",
          cookie,
          "x-csrf-token": csrf,
        },
        body: JSON.stringify(definitionRequest(10)),
      }),
      "198.51.104.1",
    );
    assert.equal(assist503.status, 503);
    assert.equal(
      ((await assist503.json()) as { code: string }).code,
      "billing_unavailable",
    );

    // 2. Unreadable ledger: /api/v1/search/semantic returns 503 billing_unavailable with 0 provider calls.
    const semantic503 = await service.fetch(
      new Request("http://127.0.0.1/api/v1/search/semantic", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: "travel to a destination",
          language: "en",
          snapshot: manifest.snapshot,
          view: view.envelope.id,
          profile: selectedProfile,
          limit: 10,
        }),
      }),
      "198.51.104.1",
    );
    assert.equal(semantic503.status, 503);
    assert.equal(
      ((await semantic503.json()) as { code: string }).code,
      "billing_unavailable",
    );
    assert.equal(providerCalls, 0);

    // 3. Word search, word reads, and record writes continue to work while ledger is unreadable.
    const wordSearch = await service.fetch(
      new Request(
        "http://127.0.0.1/api/v1/search?q=klama&language=en&group=lojban",
      ),
      "198.51.104.1",
    );
    assert.equal(wordSearch.status, 200);
    const searchJson = (await wordSearch.json()) as { hits: unknown[] };
    assert.equal(searchJson.hits.length, 1);

    const wordRead = await service.fetch(
      new Request(
        `http://127.0.0.1/api/v1/words/${encodeURIComponent(wordId(word))}`,
      ),
      "198.51.104.1",
    );
    assert.equal(wordRead.status, 200);

    const profileEvent = createEvent(
      seed,
      [def1.envelope.id],
      "c".repeat(32),
      { kind: "identity.profile" },
      { name: "Test writer", bio: [], links: [] },
    );
    const writeRes = await service.fetch(
      new Request("http://127.0.0.1/api/v1/events", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify(profileEvent),
      }),
      "198.51.104.1",
    );
    assert.equal(writeRes.status, 201);

    // 4. Class check (Section 0): 429 budget responses never call reportError and carry Retry-After.
    corruptLedger = false;
    reportedErrors.length = 0;
    const semanticOk = await service.fetch(
      new Request("http://127.0.0.1/api/v1/search/semantic", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: "first paid semantic query",
          language: "en",
          snapshot: manifest.snapshot,
          view: view.envelope.id,
          profile: selectedProfile,
          limit: 10,
        }),
      }),
      "198.51.104.2",
    );
    assert.equal(semanticOk.status, 200);
    // 1.40 USD spent: 198.51.104.2 exceeded 1.00 USD network hourly limit -> 429 billing_limit with Retry-After, 0 reportError!
    const semanticNet429 = await service.fetch(
      new Request("http://127.0.0.1/api/v1/search/semantic", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: "second semantic query same network",
          language: "en",
          snapshot: manifest.snapshot,
          view: view.envelope.id,
          profile: selectedProfile,
          limit: 10,
        }),
      }),
      "198.51.104.2",
    );
    assert.equal(semanticNet429.status, 429);
    assert.ok(Number(semanticNet429.headers.get("retry-after")) > 0);

    // Move 2 days forward so 1.40 USD is in closed UTC days against 1.50 USD monthly limit -> 0.40 USD assist hits 429 billing_monthly_limit with Retry-After, 0 reportError!
    clock += 2 * 86400000;
    const sess2 = await service.fetch(
      new Request("http://127.0.0.1/api/v1/session", {
        headers: { origin: "http://127.0.0.1" },
      }),
      "198.51.104.3",
    );
    const cookie2 = sess2.headers.get("set-cookie")!.split(";")[0];
    const csrf2 = ((await sess2.json()) as { csrf: string }).csrf;
    const assistMonthly429 = await service.fetch(
      new Request("http://127.0.0.1/api/v1/assist", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1",
          "content-type": "application/json",
          cookie: cookie2,
          "x-csrf-token": csrf2,
        },
        body: JSON.stringify(requestWithReservation(0.4, provider)),
      }),
      "198.51.104.3",
    );
    assert.equal(assistMonthly429.status, 429);
    assert.equal(
      ((await assistMonthly429.json()) as { code: string }).code,
      "billing_monthly_limit",
    );
    assert.ok(Number(assistMonthly429.headers.get("retry-after")) > 28 * 86400);

    const tooLarge429 = await service.fetch(
      new Request("http://127.0.0.1/api/v1/assist", {
        method: "POST",
        headers: {
          origin: "http://127.0.0.1",
          "content-type": "application/json",
          cookie: cookie2,
          "x-csrf-token": csrf2,
        },
        body: JSON.stringify(
          gismuPlacesRequestWithReservation(1.8, provider).request,
        ),
      }),
      "198.51.104.3",
    );
    assert.equal(tooLarge429.status, 429);
    assert.equal(
      ((await tooLarge429.json()) as { code: string }).code,
      "billing_request_too_large",
    );
    assert.equal(reportedErrors.length, 0);
  } finally {
    await service.drainSemanticQueries();
    await service.prepareEvaluationShutdown();
    await scanner.close();
    vectors.close();
    coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("9.3 and 9.4 logs and operator CLI: startup logs ai_limit_small and omitted operations, ai_budget logs once per window with no network address, and semantic-cli stops at the 30-day limit", async (t) => {
  // 1. Startup logs: default limits emit nothing; smaller limits emit ai_limit_small and ai_operations_omitted.
  const defaultLogs: Record<string, unknown>[] = [];
  const defaultProvider = providerConfig(
    { JVC_AI_ENABLED: "enabled" },
    async () => "disposable-d2-key",
  )!;
  new AssistanceService(
    {
      provider: defaultProvider,
      reportLog: (entry) => defaultLogs.push(entry),
    },
    "log-test",
    async () => [],
  );
  assert.deepEqual(defaultLogs, []);

  const smallLogs: Record<string, unknown>[] = [];
  const smallProvider = providerConfig(
    {
      JVC_AI_ENABLED: "enabled",
      JVC_AI_HOURLY_BUDGET_USD: "0.08",
    },
    async () => "disposable-d2-key",
  )!;
  new AssistanceService(
    { provider: smallProvider, reportLog: (entry) => smallLogs.push(entry) },
    "log-test",
    async () => [],
  );
  assert.equal(
    smallLogs.some((entry) => entry.event === "ai_operations_omitted"),
    true,
  );
  assert.equal(
    smallLogs.some((entry) => entry.event === "ai_limit_small"),
    true,
  );

  // 2. Transition logs: ai_budget logs reached once in the window (not per refusal, no network value) and resumed once.
  let clock = Date.UTC(2026, 11, 1, 0, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const budgetLogs: Record<string, unknown>[] = [];
  let cost = 1.11;
  const trackedProvider: ProviderConfig = {
    ...defaultProvider,
    inputPrice: Number(paddedPriceSettings.JVC_AI_INPUT_PRICE),
    fetch: (async () =>
      Response.json(definitionCompletion(cost))) as typeof fetch,
  };
  const fortyCentReq = requestWithReservation(0.4, trackedProvider);
  const trackedApp = buildApp(trackedProvider, () => clock, {
    reportLog: (entry) => budgetLogs.push(entry),
  });
  await spendNinetyNineNinetyOverTenDays(
    (value) => {
      clock = value;
    },
    Date.UTC(2026, 11, 1, 0, 0, 0),
    trackedApp.runSettled,
    fortyCentReq,
  );
  cost = 0.01;
  for (let i = 0; i < 4; i++) {
    const res = (await trackedApp.route(
      "/assist",
      await trackedApp.session(`203.0.113.${80 + i}`),
      fortyCentReq,
      `203.0.113.${80 + i}`,
    ))!;
    assert.equal(res.status, 429);
  }
  assert.equal(budgetLogs.length, 1);
  assert.equal(budgetLogs[0].event, "ai_budget");
  assert.equal(budgetLogs[0].state, "reached");
  assert.equal(budgetLogs[0].limit, "monthly");
  assert.equal(typeof budgetLogs[0].until, "string");
  assert.equal(JSON.stringify(budgetLogs).includes("203.0.113"), false);

  // Capabilities remain populated while the limit is temporarily reached (Section 9.4).
  assert.equal(trackedApp.service.capabilities().length > 0, true);

  clock += 21 * 86400000;
  await trackedApp.runSettled(fortyCentReq, "203.0.113.99");
  assert.equal(budgetLogs.length, 2);
  assert.deepEqual(budgetLogs[1], {
    event: "ai_budget",
    state: "resumed",
    limit: "monthly",
  });

  // 3. Operator semantic-cli run stops at the 30-day server limit with a message naming the limit.
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "ai-budget-cli-"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
  );
  const objects = new FileObjectStore(join(directory, "objects"));
  const vectors = new SqliteVectorStore(
    join(directory, "semantic-vectors.sqlite"),
  );
  const profile = createQwenProfile("77".repeat(16), "nebius");
  const seed = new Uint8Array(32).fill(61);
  const view = createEvent(
    seed,
    [],
    "a".repeat(32),
    { kind: "view.publish", parents: [] },
    {
      name: "Operator CLI 30-day test view",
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
  const word = { language: "jbo", spelling: "klama" } as const;
  const def = createEvent(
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
      text: [["x1 goes to destination x2."]],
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
  const dict = new DictionaryService(objects, coordinator, {
    serverId: "cli-monthly-test",
    selectedView: view.envelope.id,
    policyUrl: "https://example.invalid/policy",
  });
  let generationId = "";
  try {
    await dict.admitMany([view, def].map((e) => utf8(JSON.stringify(e))));
    const source = await dict.semanticSource(profile);
    const generation = await vectors.create(source.context, profile);
    generationId = generation.id;
    const prepIndexer = new SemanticIndexer(vectors, {
      embed: async () => {
        throw new Error("Prepare does not embed.");
      },
    });
    await prepIndexer.prepare(generation.id, source);
  } finally {
    await dict.prepareEvaluationShutdown();
    vectors.close();
    coordinator.close();
  }

  // Write 100.00 USD in closed UTC days (5 days ago) into assistance-spending.sqlite.
  const todayDay = Math.floor(Date.now() / 86400000);
  const cliLedger = new SqliteAssistanceBudgetStore(
    join(directory, "assistance-spending.sqlite"),
  );
  await cliLedger.save({
    version: 3,
    networkHashKey: "ab".repeat(32),
    entries: [],
    days: [{ day: todayDay - 5, settledUsd: 100 }],
  });
  cliLedger.close();

  const keyFile = join(directory, "disposable-cli-key.txt");
  await writeFile(keyFile, "disposable-cli-key", { mode: 0o600 });
  const preloadFile = join(directory, "forbid-fetch.mjs");
  await writeFile(
    preloadFile,
    'globalThis.fetch = async () => { throw new Error("Provider must not be called at the 30-day limit."); };\n',
  );

  const runCli = () => promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        preloadFile,
        fileURLToPath(
          new URL("../../../apps/server/src/semantic-cli.ts", import.meta.url),
        ),
        "--data",
        directory,
        "--command",
        "run",
        "--job",
        generationId,
        "--max-cost-usd",
        "50",
      ],
      {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        env: {
          PATH: process.env.PATH,
          TMPDIR: directory,
          JVC_VIEW: view.envelope.id,
          JVC_AI_ENABLED: "enabled",
          JVC_AI_KEY_FILE: keyFile,
        },
        timeout: 30000,
      },
    );
  try {
    const { stdout } = await runCli();
    const lines = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const runLine = lines.find((line) => line.event === "run");
    assert.ok(runLine);
    assert.equal(runLine.generation.state, "paused");
    assert.equal(runLine.generation.error, "billing_monthly_limit");
    assert.match(
      runLine.message,
      /30-day AI spending limit.*JVC_AI_MONTHLY_BUDGET_USD/,
    );
    const ledgerPath = join(directory, "assistance-spending.sqlite");
    const reopened = new SqliteAssistanceBudgetStore(ledgerPath);
    await reopened.save({ version: 3, networkHashKey: "ab".repeat(32), entries: [], days: [] });
    reopened.close();
    await writeFile(preloadFile, `
      globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        process.once("SIGTERM", () => {
          console.log(JSON.stringify({ event: "provider_stop", aborted: signal.aborted }));
          reject(signal.reason ?? new Error("The stop did not abort the request."));
        });
        process.kill(process.pid, "SIGTERM");
      });
    `);
    const stopped = (await runCli()).stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(stopped.find((line) => line.event === "provider_stop"), {
      event: "provider_stop", aborted: true,
    });
    const settled = new SqliteAssistanceBudgetStore(ledgerPath);
    try {
      const [charge] = (await settled.load())!.entries;
      assert.equal(charge.active, false);
      assert.ok(charge.settledUsd > 0);
    } finally {
      settled.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("9.7 measurement: simulated 365-day year of paid traffic keeps assistance-spending.sqlite well below 1 MiB", async (t) => {
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "ai-budget-year-"));
  const ledgerPath = join(directory, "assistance-spending.sqlite");
  let store: SqliteAssistanceBudgetStore | undefined =
    new SqliteAssistanceBudgetStore(ledgerPath);
  try {
    const start = Date.UTC(2026, 0, 1, 0, 0, 0);
    let clock = start;
    t.mock.method(Date, "now", () => clock);
    const provider: ProviderConfig = {
      ...providerConfig(
        { JVC_AI_ENABLED: "enabled" },
        async () => "disposable-year-key",
      )!,
      fetch: (async (url) => {
        if (String(url).endsWith("/embeddings")) {
          return Response.json({
            model: EMBEDDING_MODEL,
            data: [
              {
                index: 0,
                embedding: Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1)),
              },
            ],
            usage: { prompt_tokens: 20, total_tokens: 20, cost: 0.002 },
          });
        }
        return Response.json(definitionCompletion(0.15));
      }) as typeof fetch,
    };
    const app = buildApp(provider, () => clock, {
      budgetStore: store,
      sessionJobs: 1000,
      networkJobs: 1000,
    });
    const req = definitionRequest(40);
    const embedBytes = [new TextEncoder().encode("year simulation query")];

    // Simulate 365 full days: 12 editor jobs + 8 query embeddings + 2 index batches every day (8,030 paid calls).
    for (let day = 0; day < 365; day++) {
      for (let slot = 0; slot < 12; slot++) {
        clock = start + day * 86400000 + slot * 3600000 + 60000;
        await app.runSettled(req, `198.51.${day % 250}.${slot + 1}`);
      }
      for (let q = 0; q < 8; q++) {
        clock = start + day * 86400000 + (12 + q) * 3600000 + 60000;
        await app.service.embed(embedBytes, {
          kind: "query",
          network: `203.0.113.${((day + q) % 250) + 1}`,
          route: "nebius",
        });
      }
      for (let idx = 0; idx < 2; idx++) {
        clock = start + day * 86400000 + (20 + idx) * 3600000 + 60000;
        await app.service.embed(embedBytes, {
          kind: "index",
          route: "nebius",
        });
      }
    }

    const fileSizeOrZero = async (path: string) => {
      try {
        return (await stat(path)).size;
      } catch {
        return 0;
      }
    };
    const snapshot = (await store.load())!;
    assert.equal(snapshot.version, 3);
    assert.ok(snapshot.days.length <= 31);
    assert.equal(snapshot.entries.length, 22);

    const openDbBytes = await fileSizeOrZero(ledgerPath);
    const openWalBytes = await fileSizeOrZero(`${ledgerPath}-wal`);
    const openShmBytes = await fileSizeOrZero(`${ledgerPath}-shm`);
    const openTotalBytes = openDbBytes + openWalBytes + openShmBytes;

    store.close();
    store = undefined;

    const closedDbBytes = await fileSizeOrZero(ledgerPath);
    const closedWalBytes = await fileSizeOrZero(`${ledgerPath}-wal`);
    const closedTotalBytes = closedDbBytes + closedWalBytes;

    t.diagnostic(
      JSON.stringify({
        measurement: "simulated_year_ai_ledger",
        simulated_days: 365,
        paid_calls: 365 * 22,
        retained_open_entries: snapshot.entries.length,
        retained_closed_days: snapshot.days.length,
        open_db_bytes: openDbBytes,
        open_wal_bytes: openWalBytes,
        open_shm_bytes: openShmBytes,
        open_total_bytes: openTotalBytes,
        closed_db_bytes: closedDbBytes,
        closed_wal_bytes: closedWalBytes,
        closed_total_bytes: closedTotalBytes,
        limit_bytes: 1048576,
      }),
    );

    assert.ok(
      openTotalBytes < 1048576,
      `Expected open SQLite ledger + WAL < 1 MiB (1048576 B), got ${openTotalBytes} B`,
    );
    assert.ok(
      closedTotalBytes < 1048576,
      `Expected closed SQLite ledger < 1 MiB (1048576 B), got ${closedTotalBytes} B`,
    );
  } finally {
    store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("9.6.10: five canceled requests for places count only their sent answers, and a definition of the same network then runs", async (t) => {
  let clock = Date.UTC(2026, 11, 20, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  let hang = true;
  let calls = 0;
  const provider: ProviderConfig = {
    ...providerConfig(terraSettings, async () => "disposable-d2-key")!,
    fetch: (async (_url, init) => {
      calls++;
      if (!hang) return Response.json(definitionCompletion(0.01));
      return new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener(
          "abort",
          () => reject(init!.signal!.reason),
          { once: true },
        ),
      );
    }) as typeof fetch,
  };
  const { request, context } = gismuPlacesRequestWithReservation(1.8, provider);
  const app = buildApp(provider, () => clock, {}, context);
  const network = "198.51.100.40";
  const headers = await app.session(network);
  for (let cancel = 1; cancel <= 5; cancel++) {
    const started = (await app.route("/assist", headers, request, network))!;
    assert.equal(
      started.status,
      202,
      `Request ${cancel}: ${await started.clone().text()}`,
    );
    const id = ((await started.json()) as { job: string }).job;
    await waitFor(
      () => calls >= cancel,
      `Answer ${cancel} was not sent.`,
    );
    assert.equal(calls, cancel, "The first answer must be sent.");
    await app.route(`/jobs/${id}`, headers, undefined, network, "DELETE");
    assert.equal((await app.poll(id, headers, network)).state, "canceled");
    clock += 20000;
  }
  hang = false;
  await app.runSettled(definitionRequest(), network);
});

test("9.6.11: a provider that refuses each request and bills nothing never uses up a limit in 30 days", async (t) => {
  let clock = Date.UTC(2026, 11, 1, 0, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const provider: ProviderConfig = {
    ...providerConfig(terraSettings, async () => "disposable-d2-key")!,
    fetch: (async () =>
      Response.json(
        {
          error: { code: 429, message: "Too many requests." },
          usage: { cost: 0 },
        },
        { status: 429 },
      )) as typeof fetch,
  };
  const { request, context } = gismuPlacesRequestWithReservation(1.8, provider);
  const app = buildApp(provider, () => clock, {}, context);
  for (let hour = 0; hour < 30 * 24; hour++) {
    for (let author = 0; author < 4; author++) {
      const network = `198.51.${hour % 250}.${author + 1}`;
      const headers = await app.session(network);
      const started = (await app.route("/assist", headers, request, network))!;
      assert.equal(
        started.status,
        202,
        `Hour ${hour}, author ${author + 1}: ${await started.clone().text()}`,
      );
      const id = ((await started.json()) as { job: string }).job;
      assert.equal((await app.poll(id, headers, network)).state, "failed");
      await app.route(`/jobs/${id}`, headers, undefined, network, "DELETE");
    }
    clock += 3600000;
  }
});

test("9.6.12: an answer without a cost counts its own worst case at the configured prices", async (t) => {
  const clock = Date.UTC(2026, 11, 21, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  for (const [env, prices] of [
    [{}, { prompt: 0.125, completion: 0.5 }],
    [{ JVC_AI_MAX_PRICE: "0.15" }, { prompt: 0.125, completion: 0.15 }],
  ] as const) {
    let body = "";
    let saved: Awaited<ReturnType<AssistanceBudgetStore["load"]>> = null;
    const provider: ProviderConfig = {
      ...providerConfig(
        { JVC_AI_ENABLED: "enabled", ...env },
        async () => "disposable-d2-key",
      )!,
      fetch: (async (_url, init) => {
        body = String(init!.body);
        return Response.json(definitionCompletion(null));
      }) as typeof fetch,
    };
    const app = buildApp(provider, () => clock, {
      budgetStore: {
        load: async () => saved,
        save: async (value) => {
          saved = structuredClone(value);
        },
      },
    });
    await app.runSettled(definitionRequest(), "198.51.100.41");
    await waitFor(
      () => saved?.entries[0]?.active === false,
      "The settled charge was not saved.",
    );
    const sent = JSON.parse(body);
    assert.deepEqual(sent.provider.max_price, prices);
    const worst = inferenceTurnCost(
      provider,
      utf8(body).byteLength,
      sent.max_tokens,
    );
    const [entry] = saved!.entries;
    assert.equal(entry.active, false);
    assert.ok(Math.abs(entry.settledUsd - worst) < 1e-12);
    assert.equal(entry.reservedUsd, 0);
  }
});

const queryVector = () =>
  Response.json({
    model: EMBEDDING_MODEL,
    data: [
      {
        index: 0,
        embedding: Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1)),
      },
    ],
    usage: { prompt_tokens: 10, total_tokens: 10, cost: 0.00001 },
  });

for (const indexing of [false, true])
  test(`9.6.13: with the default values one network runs two tasks, another starts a task, and a third gets a meaning search${indexing ? " while the index runs a batch" : ""}`, async (t) => {
    const clock = Date.UTC(2026, 11, 22, 9, 0, 0);
    t.mock.method(Date, "now", () => clock);
    const gate = deferred();
    let holdEmbedding = indexing;
    const provider: ProviderConfig = {
      ...providerConfig(
        { JVC_AI_ENABLED: "enabled" },
        async () => "disposable-d2-key",
      )!,
      fetch: (async (url) => {
        if (String(url).endsWith("/embeddings")) {
          if (holdEmbedding) {
            holdEmbedding = false;
            await gate.promise;
          }
          return queryVector();
        }
        await gate.promise;
        return Response.json(definitionCompletion(0.01));
      }) as typeof fetch,
    };
    const app = buildApp(provider, () => clock);
    const input = [new TextEncoder().encode("travel")];
    const batch = indexing
      ? app.service.embed(input, { kind: "index", route: "nebius" })
      : undefined;
    try {
      for (const network of ["198.51.100.1", "198.51.100.1", "203.0.113.2"]) {
        const started = (await app.route(
          "/assist",
          await app.session(network),
          definitionRequest(),
          network,
        ))!;
        assert.equal(
          started.status,
          202,
          `${network}: ${await started.clone().text()}`,
        );
      }
      const found = await app.service.embed(input, {
        kind: "query",
        network: "192.0.2.3",
        route: "nebius",
      });
      assert.equal(found.vectors.length, 1);
    } finally {
      gate.resolve();
      await batch;
    }
  });

test("9.3: a person at a full server reads that AI help is busy, and only a person with earlier results reads about them", async (t) => {
  let clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const provider: ProviderConfig = {
    ...providerConfig(
      { JVC_AI_ENABLED: "enabled" },
      async () => "disposable-d2-key",
    )!,
    concurrency: 4,
    fetch: (async () =>
      Response.json(definitionCompletion(0.01))) as typeof fetch,
  };
  const app = buildApp(provider, () => clock);
  // Two authors get two results each and do not read them.
  const owners: Record<string, string>[] = [];
  for (const network of ["198.51.100.1", "203.0.113.2"]) {
    const headers = await app.session(network);
    owners.push(headers);
    for (let i = 0; i < 2; i++) {
      const started = (await app.route(
        "/assist",
        headers,
        definitionRequest(),
        network,
      ))!;
      assert.equal(started.status, 202);
      const id = ((await started.json()) as { job: string }).job;
      assert.equal((await app.poll(id, headers, network)).state, "completed");
    }
  }
  clock += 20000;
  const refusal = async (headers: Record<string, string>, network: string) => {
    const refused = (await app.route(
      "/assist",
      headers,
      definitionRequest(),
      network,
    ))!;
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get("retry-after"), "100");
    return (await refused.json()) as { code: string; message: string };
  };
  const stranger = await refusal(await app.session("192.0.2.3"), "192.0.2.3");
  assert.equal(stranger.code, "billing_pending");
  assert.equal(
    stranger.message,
    "AI help is busy for now on this server. Try again at 09:02 UTC, or sooner.",
  );
  // A second session on the first network has no results of its own.
  const neighbor = await refusal(
    await app.session("198.51.100.1"),
    "198.51.100.1",
  );
  assert.equal(neighbor.code, "billing_pending");
  const owner = await refusal(owners[0], "198.51.100.1");
  assert.equal(owner.code, "quota");
  assert.match(owner.message, /Save or dismiss earlier results/);
});

test("9.3: the hourly number of tasks of one network names the time and no earlier results", async (t) => {
  const clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const provider: ProviderConfig = {
    ...providerConfig(
      { JVC_AI_ENABLED: "enabled" },
      async () => "disposable-d2-key",
    )!,
    fetch: (async () =>
      Response.json(definitionCompletion(0.001))) as typeof fetch,
  };
  const network = "198.51.100.1";
  const app = buildApp(provider, () => clock, { networkJobs: 1 });
  await app.runSettled(definitionRequest(), network);
  const refused = (await app.route(
    "/assist",
    await app.session(network),
    definitionRequest(),
    network,
  ))!;
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "3600");
  assert.deepEqual(await refused.json(), {
    code: "billing_network_limit",
    message: "AI help is used up for your network until 10:00 UTC.",
    event: null,
    field: null,
  });
});

test("9.3: session and network hourly task limits keep cause apart from the latest retry time", async (t) => {
  let clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const provider: ProviderConfig = {
    ...providerConfig(
      { JVC_AI_ENABLED: "enabled" },
      async () => "disposable-d2-key",
    )!,
    fetch: (async () =>
      Response.json(definitionCompletion(0.001))) as typeof fetch,
  };
  const network = "198.51.100.1";
  const app = buildApp(provider, () => clock, {
    sessionJobs: 1,
    networkJobs: 2,
  });
  const finishIn = async (headers: Record<string, string>) => {
    const response = (await app.route(
      "/assist",
      headers,
      definitionRequest(),
      network,
    ))!;
    assert.equal(response.status, 202);
    const id = ((await response.json()) as { job: string }).job;
    assert.equal((await app.poll(id, headers, network)).state, "completed");
    await app.route(`/jobs/${id}`, headers, undefined, network, "DELETE");
  };

  // 1. Session limit alone: same session gets billing_session_limit; another session on the network passes.
  const first = await app.session(network);
  await finishIn(first);
  const sessionOnly = (await app.route(
    "/assist",
    first,
    definitionRequest(),
    network,
  ))!;
  assert.equal(sessionOnly.status, 429);
  assert.equal(sessionOnly.headers.get("retry-after"), "3600");
  assert.deepEqual(await sessionOnly.json(), {
    code: "billing_session_limit",
    message: "You used up AI help in this session until 10:00 UTC.",
    event: null,
    field: null,
  });

  // 2. Both limits reached, with the session clearing later than the network: network cause, latest retry time.
  clock += 15 * 60 * 1000;
  const second = await app.session(network);
  await finishIn(second);
  const both = (await app.route(
    "/assist",
    second,
    definitionRequest(),
    network,
  ))!;
  assert.equal(both.status, 429);
  assert.equal(both.headers.get("retry-after"), "3600");
  assert.deepEqual(await both.json(), {
    code: "billing_network_limit",
    message: "AI help is used up for your network until 10:15 UTC.",
    event: null,
    field: null,
  });

  // 3. Network limit alone: fresh session gets billing_network_limit until the network window clears.
  const networkOnly = (await app.route(
    "/assist",
    await app.session(network),
    definitionRequest(),
    network,
  ))!;
  assert.equal(networkOnly.status, 429);
  assert.equal(networkOnly.headers.get("retry-after"), "2700");
  assert.deepEqual(await networkOnly.json(), {
    code: "billing_network_limit",
    message: "AI help is used up for your network until 10:00 UTC.",
    event: null,
    field: null,
  });
});

for (const [name, network, other] of [
  ["one IPv4 address", () => "198.51.100.1", "203.0.113.9"],
  [
    "one IPv6 /48",
    (index: number) => `2001:db8:1:${(index % 65536).toString(16)}::1`,
    "2001:db8:2::1",
  ],
] as const)
  test(`9.6.14: 17,000 meaning searches of ${name} in 2 hours leave the ledger free for others and count in full`, async (t) => {
    let clock = Date.UTC(2026, 11, 23, 9, 30, 0);
    t.mock.method(Date, "now", () => clock);
    const cost = 0.000001;
    const answer = JSON.stringify({
      model: EMBEDDING_MODEL,
      data: [
        {
          index: 0,
          embedding: Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1)),
        },
      ],
      usage: { prompt_tokens: 10, total_tokens: 10, cost },
    });
    let bill = 0;
    let saved: Awaited<ReturnType<AssistanceBudgetStore["load"]>> = null;
    const provider: ProviderConfig = {
      ...providerConfig(
        { JVC_AI_ENABLED: "enabled" },
        async () => "disposable-d2-key",
      )!,
      fetch: (async (url) => {
        if (!String(url).endsWith("/embeddings"))
          return Response.json(definitionCompletion(0.01));
        bill += cost;
        return new Response(answer);
      }) as typeof fetch,
    };
    const app = buildApp(provider, () => clock, {
      budgetStore: {
        load: async () => null,
        save: async (value) => {
          saved = value;
        },
      },
    });
    const search = (index: number, from: string) =>
      app.service.embed([new TextEncoder().encode(`query ${index}`)], {
        kind: "query",
        network: from,
        route: "nebius",
      });
    for (let index = 0; index < 17000; index++) {
      clock += 420;
      await search(index, network(index));
    }
    await search(17000, other);
    await app.runSettled(definitionRequest(), other);
    await waitFor(
      () => (saved?.entries.length ?? 10) < 10,
      "The spending ledger was not compacted.",
    );
    assert.ok(
      saved!.entries.length < 10,
      `The ledger holds ${saved!.entries.length} rows.`,
    );
    const counted = saved!.entries.reduce(
      (sum, entry) => sum + Math.max(entry.reservedUsd, entry.settledUsd),
      0,
    );
    assert.ok(
      Math.abs(counted - bill - 0.01) < 1e-9,
      `counted ${counted}, billed ${bill + 0.01}`,
    );
    // The merged rows still count for the network that sent the searches.
    provider.networkHourlyBudgetUsd = 0.001;
    await assert.rejects(
      search(17001, network(0)),
      (failure: any) => failure.code === "billing_network_limit",
    );
  });

test("9.6.13: one author on an unused network runs two tasks for places at once, and the two places refuse a third request, not the money", async (t) => {
  let clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const gate = deferred();
  const network = "198.51.100.1";
  const provider: ProviderConfig = {
    ...providerConfig(terraSettings, async () => "disposable-d2-key")!,
    fetch: (async (url) => {
      if (String(url).endsWith("/embeddings")) return queryVector();
      await gate.promise;
      return Response.json(definitionCompletion(0.01));
    }) as typeof fetch,
  };
  const app = buildApp(provider, () => clock);
  const places = gismuPlacesRequestWithReservation(1.8, provider);
  assert.ok(1.8 > provider.networkHourlyBudgetUsd!);
  const headers = await app.session(network);
  const start = async () =>
    (await app.route("/assist", headers, places.request, network))!;
  const search = () =>
    app.service.embed([new TextEncoder().encode("travel")], {
      kind: "query",
      network,
      route: "nebius",
    });
  try {
    const first = await start();
    assert.equal(first.status, 202, await first.clone().text());
    // A meaning search of the same author runs beside the task.
    assert.equal((await search()).vectors.length, 1);
    const second = await start();
    assert.equal(second.status, 202, await second.clone().text());
    const third = await start();
    assert.equal(third.status, 429);
    assert.equal(
      ((await third.json()) as { code: string }).code,
      "billing_network_busy",
    );
    await assert.rejects(
      search(),
      (failure: any) => failure.code === "billing_network_busy",
    );
  } finally {
    gate.resolve();
  }
});

test("9.2: a running request counts its settled answers against its network and its full reservation against the server", async (t) => {
  let clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const gate = deferred();
  const network = "198.51.100.1";
  let answers = 0;
  const provider: ProviderConfig = {
    ...providerConfig(terraSettings, async () => "disposable-d2-key")!,
    fetch: (async () => {
      // The first answer costs the whole hourly amount of the network and needs a correction.
      if (answers++ === 0)
        return Response.json({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "bad",
                    type: "function",
                    function: { name: "submit_answer", arguments: "{}" },
                  },
                ],
              },
            },
          ],
          usage: { cost: 1 },
        });
      await gate.promise;
      return Response.json(definitionCompletion(0.01));
    }) as typeof fetch,
  };
  const app = buildApp(provider, () => clock);
  const places = gismuPlacesRequestWithReservation(1.8, provider);
  try {
    const first = (await app.route(
      "/assist",
      await app.session(network),
      places.request,
      network,
    ))!;
    assert.equal(first.status, 202, await first.clone().text());
    await waitFor(
      () => answers >= 2,
      "The task did not reach its second answer.",
    );
    assert.equal(answers, 2, "The task must wait for its second answer.");
    clock += 1000;
    const refused = (await app.route(
      "/assist",
      await app.session(network),
      definitionRequest(),
      network,
    ))!;
    assert.equal(refused.status, 429);
    assert.equal(
      ((await refused.json()) as { code: string }).code,
      "billing_network_limit",
    );
    assert.ok(Number(refused.headers.get("retry-after")) >= 3599);
    // The server still holds the full 1.80 USD.
    provider.hourlyBudgetUsd = 1.9;
    const other = "203.0.113.2";
    const blocked = (await app.route(
      "/assist",
      await app.session(other),
      definitionRequest(),
      other,
    ))!;
    assert.equal(blocked.status, 429);
    assert.equal(
      ((await blocked.json()) as { code: string }).code,
      "billing_pending",
    );
  } finally {
    gate.resolve();
  }
});

test("9.2: with the default allowances and terra pricing two large tasks of one author and help with places for another author run at once", async (t) => {
  const clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const gate = deferred();
  const provider: ProviderConfig = {
    ...providerConfig(terraSettings, async () => "disposable-d2-key")!,
    fetch: (async () => {
      await gate.promise;
      return Response.json(definitionCompletion(0.01));
    }) as typeof fetch,
  };
  const app = buildApp(provider, () => clock);
  // The reservations of help with places for a lujvo of two words and for a gismu.
  const large = gismuPlacesRequestWithReservation(2.52, provider).request;
  const places = gismuPlacesRequestWithReservation(1.8, provider).request;
  try {
    for (const [network, request] of [
      ["198.51.100.1", large],
      ["198.51.100.1", large],
      ["203.0.113.2", places],
    ] as const) {
      const started = (await app.route(
        "/assist",
        await app.session(network),
        request,
        network,
      ))!;
      assert.equal(
        started.status,
        202,
        `${network}: ${await started.clone().text()}`,
      );
    }
  } finally {
    gate.resolve();
  }
});

for (const { name, spentUsd, pair, starts } of [
  {
    name: "two large tasks on an empty hour",
    spentUsd: 0,
    pair: ["large", "large"],
    starts: true,
  },
  {
    name: "two tasks that would leave too little room",
    spentUsd: 0,
    pair: ["largest", "large"],
    starts: false,
  },
  {
    name: "two tasks for places in an hour with 3 USD spent",
    spentUsd: 3,
    pair: ["places", "places"],
    starts: false,
  },
] as const)
  test(`9.2: the second task of one network leaves room for help with places of another network: ${name}`, async (t) => {
    const clock = Date.UTC(2026, 11, 22, 23, 59, 0);
    t.mock.method(Date, "now", () => clock);
    const gate = deferred();
    const provider: ProviderConfig = {
      ...providerConfig(terraSettings, async () => "disposable-d2-key")!,
      fetch: (async (url) => {
        if (String(url).endsWith("/embeddings")) return queryVector();
        await gate.promise;
        return Response.json(definitionCompletion(0.01));
      }) as typeof fetch,
    };
    const largest = placesRequestWithReservation(4.2, provider);
    const requests = {
      largest: largest.request,
      large: gismuPlacesRequestWithReservation(2.52, provider).request,
      places: gismuPlacesRequestWithReservation(1.8, provider).request,
    };
    const app = buildApp(
      provider,
      () => clock,
      {
        budgetStore: {
          load: async () => ({
            version: 3 as const,
            networkHashKey: "ab".repeat(32),
            entries: spentUsd
              ? [
                  {
                    id: "earlier",
                    at: clock - 60000,
                    reservedUsd: 0,
                    settledUsd: spentUsd,
                    active: false,
                    networkHashes: ["cd".repeat(32)],
                    deadline: clock - 60000,
                    costKnown: true,
                  },
                ]
              : [],
            days: [],
          }),
          save: async () => {},
        },
      },
      largest.context,
    );
    const network = "198.51.100.1";
    const headers = await app.session(network);
    const start = async (
      kind: keyof typeof requests,
      from: string,
      session: Record<string, string>,
    ) => (await app.route("/assist", session, requests[kind], from))!;
    try {
      const first = await start(pair[0], network, headers);
      assert.equal(first.status, 202, await first.clone().text());
      const second = await start(pair[1], network, headers);
      if (starts) assert.equal(second.status, 202, await second.clone().text());
      else {
        assert.equal(second.status, 429);
        assert.equal(second.headers.get("retry-after"), "120");
        assert.deepEqual(await second.json(), {
          code: "billing_network_busy",
          message:
            "Another AI task from your network still runs. Try again on Dec 23 at 00:01 UTC, or sooner.",
          event: null,
          field: null,
        });
        // The rule is for a second task. A meaning search beside the first one runs.
        const found = await app.service.embed(
          [new TextEncoder().encode("travel")],
          { kind: "query", network, route: "nebius" },
        );
        assert.equal(found.vectors.length, 1);
      }
      const other = "203.0.113.2";
      const places = await start("places", other, await app.session(other));
      assert.equal(places.status, 202, await places.clone().text());
    } finally {
      gate.resolve();
    }
  });

test("9.2: the room for another network is exactly the price of ordinary help with places", async (t) => {
  const clock = Date.UTC(2026, 11, 22, 9, 0, 0);
  t.mock.method(Date, "now", () => clock);
  const gate = deferred();
  const provider: ProviderConfig = {
    ...providerConfig(
      { JVC_AI_ENABLED: "enabled" },
      async () => "disposable-d2-key",
    )!,
    fetch: (async () => {
      await gate.promise;
      return Response.json(definitionCompletion(0.01));
    }) as typeof fetch,
  };
  const task = definitionRequest();
  const quote = estimateAssistanceCost(task, [], provider);
  // The reference is a root word with 4,096 characters of meaning and no other text.
  const room = estimateAssistanceCost(
    {
      ...task,
      operation: "places-glosses",
      draft_revision: "a",
      language: "aa",
      meaning: "M".repeat(4096),
      current: {
        ...task.current,
        word_type: null,
        classification: null,
        spelling: "",
        text: [],
      },
    },
    [],
    provider,
  );
  const places = gismuPlacesRequestWithReservation(
    room - 0.001,
    provider,
  ).request;
  assert.ok(room >= estimateAssistanceCost(places, [], provider));
  const boundary = quote + quote + room;
  try {
    for (const [hourlyBudgetUsd, secondStatus] of [
      [boundary, 202],
      [boundary - 0.000001, 429],
    ]) {
      const app = buildApp({ ...provider, hourlyBudgetUsd }, () => clock);
      const start = async (
        request: AssistRequest,
        network: string,
        headers: Record<string, string>,
      ) => (await app.route("/assist", headers, request, network))!;
      const network = "198.51.100.1";
      const headers = await app.session(network);
      assert.equal((await start(task, network, headers)).status, 202);
      const second = await start(task, network, headers);
      assert.equal(second.status, secondStatus);
      if (secondStatus === 429)
        assert.equal((await second.json()).code, "billing_network_busy");
      const other = "203.0.113.2";
      const help = await start(places, other, await app.session(other));
      assert.equal(help.status, 202, await help.clone().text());
    }
  } finally {
    gate.resolve();
  }
});

test("both provider routes count charges paid with an upstream key", async () => {
  const now = () => Date.UTC(2026, 11, 1);
  const usage = {
    cost: 0.01,
    is_byok: true,
    cost_details: { upstream_inference_cost: 0.6 },
  };
  const provider = {
    ...providerConfig({ JVC_AI_ENABLED: "enabled" }, async () => "disposable-key")!,
    fetch: async (url: RequestInfo | URL) =>
      String(url).endsWith("/embeddings")
        ? Response.json({ usage }, { status: 500 })
        : Response.json({ ...definitionCompletion(usage.cost), usage }),
  };
  const ledger = new SqliteAssistanceBudgetStore(":memory:");
  try {
    const app = buildApp(provider, now, { budgetStore: ledger });
    await app.runSettled(definitionRequest(), "198.51.100.1");
    await assert.rejects(
      app.service.embed([utf8("test")], {
        kind: "query", network: "198.51.100.1", route: "nebius",
      }),
      { code: "embedding_provider" },
    );
    await app.service.drainEmbeddingTransports();
    assert.deepEqual((await ledger.load())!.entries.map((row) => row.settledUsd), [0.61, 0.61]);
  } finally {
    ledger.close();
  }
});

test("an ordered stop settles a sent turn before storage closes", async () => {
  const now = () => Date.UTC(2026, 11, 1);
  let sent!: () => void;
  const started = new Promise<void>((resolve) => { sent = resolve; });
  let canceled = false;
  const provider = {
    ...providerConfig({ JVC_AI_ENABLED: "enabled" }, async () => "disposable-key")!,
    fetch: async (_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        signal.addEventListener("abort", () => {
          canceled = true;
          reject(signal.reason);
        }, { once: true });
        sent();
      }),
  };
  const ledger = new SqliteAssistanceBudgetStore(":memory:");
  const app = buildApp(provider, now, { budgetStore: ledger });
  const host = createLifecycleServer({
    assetsDir: ".", acceptedHosts: [], clientIpHeader: "x-real-ip",
    trustedProxies: [], corsOrigins: [], log: () => {},
    servicePromise: Promise.resolve({
      fetch: async () => new Response(),
      service: app.service,
    }),
  });
  try {
    await host.settled;
    const response = await app.route("/assist", await app.session(), definitionRequest());
    assert.equal(response?.status, 202);
    await started;
    const reserved = (await ledger.load())!.entries[0].reservedUsd;
    await host.stopAccepting();
    assert.equal(canceled, true);
    const [row] = (await ledger.load())!.entries;
    assert.equal(row.active, false);
    assert.equal(row.reservedUsd, 0);
    assert.ok(row.settledUsd > 0 && row.settledUsd < reserved);
  } finally {
    ledger.close();
  }
});

test("itemized costs without an upstream key flag count only once", () => {
  assert.equal(reportedCost({
    cost: 0.012,
    cost_details: { upstream_inference_cost: 0.01 },
  }), 0.012);
});
