import assert from "node:assert/strict";
import { before, test } from "node:test";
import { readFile } from "node:fs/promises";
import { initializeCore } from "../../core/src/index.ts";
import {
  AssistanceService,
  estimateAssistanceCost,
  runAssistance,
  type AssistRequest,
  type ContextDefinition,
} from "../src/assistance.ts";
import { waitFor } from "./fixtures/wait-for.ts";
import {
  estimateInferenceCost,
  INFERENCE_FEEDBACK_BYTES,
  INFERENCE_RESPONSE_BYTES,
  INFERENCE_VISIBLE_RESPONSE_BYTES,
  INFERENCE_MAX_OUTPUT_TOKENS,
  INFERENCE_INITIAL_REQUEST_BYTES,
  INFERENCE_GENERATED_FRAME_BYTES,
  inferenceTurnCost,
  InferenceRunner,
  newLog,
  providerConfig,
  taskMessages,
  taskMaxTokens,
  type ProviderConfig,
  type TaskCase,
} from "../src/inference.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);
const config = (overrides: Partial<ProviderConfig> = {}) => ({
  ...providerConfig(
    { JVC_AI_ENABLED: "enabled" },
    async () => "disposable-reservation-key",
  )!,
  ...overrides,
});
const draft = (): AssistRequest => ({
  operation: "type",
  draft_revision: "reservation-fixture",
  language: "en",
  meaning: "A traveler.",
  current: {
    word_type: null,
    classification: null,
    spelling: null,
    text: [["A traveler."]],
    frame: null,
    glosses: [],
    formation: null,
    compound: null,
  },
  context: [],
  profile: "default",
});
const frame = (description = "A traveler.") => ({
  role: "predicate",
  arity: { mode: "fixed", count: 1 },
  places: [
    {
      index: 1,
      description: [[description]],
      glosses: [],
      type_hints: [],
      defaults: [],
      constraints: [],
      derivation: [],
    },
  ],
  tail: null,
  constraints: [],
});
function completion(answer: unknown, summary = "") {
  if (answer && typeof answer === "object" && "word_type" in answer)
    answer = {
      alternative: null,
      alternative_reason: null,
      existing: null,
      ...answer,
    };
  return {
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: "",
          reasoning_details: [{ type: "reasoning.summary", summary }],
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
    usage: {},
  };
}
function maximumCorrection() {
  const value = completion(
    { word_type: "invalid", reason: "A".repeat(100000) },
    "",
  );
  value.choices[0].message.reasoning_details[0].summary = "R".repeat(
    INFERENCE_VISIBLE_RESPONSE_BYTES - JSON.stringify(value).length,
  );
  const encoded = JSON.stringify(value);
  assert.equal(
    new TextEncoder().encode(encoded).byteLength,
    INFERENCE_VISIBLE_RESPONSE_BYTES,
  );
  return encoded;
}

test("oversized corrections stop before an unknown charge can exceed the reservation", async () => {
  let turn = 0;
  let settled = 0;
  let reservation = 0;
  let latest: any;
  const provider = config({
    fetch: (async () =>
      new Response(
        turn++ < 2
          ? maximumCorrection()
          : JSON.stringify(
              completion({ word_type: "gismu", reason: "A root." }),
            ),
      )) as typeof fetch,
  });
  const app = new AssistanceService(
    {
      provider,
      budgetStore: {
        load: async () => null,
        save: async (snapshot) => {
          latest = structuredClone(snapshot);
          reservation = Math.max(
            reservation,
            ...snapshot.entries.map((entry) => entry.reservedUsd),
          );
          settled = snapshot.entries.reduce(
            (sum, entry) => sum + entry.settledUsd,
            0,
          );
        },
      },
    },
    "reservation-fixture",
    async () => [],
  );
  const route = (
    path: string,
    headers: Record<string, string> = {},
    body?: unknown,
  ) =>
    app.route(
      new Request(`http://localhost${path}`, {
        method: body ? "POST" : "GET",
        headers: { origin: "http://localhost", ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
      path,
      async () => new TextEncoder().encode(JSON.stringify(body)),
      "local",
    );
  const session = (await route("/session"))!;
  const headers = {
    cookie: session.headers.get("set-cookie")!.split(";")[0],
    "x-csrf-token": ((await session.json()) as any).csrf,
  };
  const accepted = (await route("/assist", headers, {
    ...draft(),
    operation: "definition",
  }))!;
  assert.equal(accepted.status, 202);
  const { job } = (await accepted.json()) as any;
  await waitFor(
    () => latest?.entries[0]?.active === false,
    "The reserved charge did not settle.",
  );
  const result = (await (await route(`/jobs/${job}`, headers))!.json()) as any;
  assert.equal(result.state, "failed");
  assert.equal(result.error.code, "billing_request_too_large");
  assert.equal(result.error.log.answers, 2);
  assert.equal(result.error.log.cost_usd, null);
  assert.equal(turn, 2);
  assert.equal(latest.entries[0].active, false);
  // The sent answers count their worst case, and the rest of the reservation is free.
  assert.equal(latest.entries[0].reservedUsd, 0);
  assert.ok(settled > 0);
  assert.ok(
    settled <= reservation,
    `${settled} exceeds admission reservation ${reservation}`,
  );
});

test("generated frames reserve room for accepted descriptions in later requests", async () => {
  let turn = 0;
  const provider = config({
    maxTokens: 128,
    fetch: (async () => {
      const answer =
        turn++ === 0
          ? { places: [{ description }], reason: "The traveler acts." }
          : turn === 2
            ? {
                word: { gloss: "travel", sense: "act of travel" },
                x1: { gloss: "traveler", sense: "" },
              }
            : { x1: [{ type: "agent", reason: "The traveler acts." }] };
      return Response.json(completion(answer));
    }) as typeof fetch,
  });
  const request = { ...draft(), operation: "places-glosses" as const };
  const description = '"汉ি'.repeat(50);
  const actual = structuredClone(request);
  actual.current.frame = frame(description);
  const estimatedGenerated = estimateAssistanceCost(request, [], provider);
  const actualFollowing = estimateAssistanceCost(actual, [], provider);
  assert.ok(
    estimatedGenerated > actualFollowing,
    `${estimatedGenerated} does not cover following tasks ${actualFollowing}`,
  );
  const result = await runAssistance(
    request,
    provider,
    [],
    AbortSignal.timeout(5000),
    newLog(request.operation, provider, "generated-frame-fixture"),
    () => {},
    undefined,
    estimatedGenerated,
  );
  assert.equal(
    (result.proposals[0].value as any).places[0].description[0][0],
    description,
  );
  assert.equal(result.log.answers, 3);
});

test("network spending configuration uses fixed defaults and validates overrides", () => {
  const defaults = config() as any;
  assert.equal(defaults.hourlyBudgetUsd, 7);
  assert.equal(defaults.dailyBudgetUsd, 10);
  assert.equal(defaults.monthlyBudgetUsd, 100);
  assert.equal(defaults.networkHourlyBudgetUsd, 1);
  assert.equal(defaults.networkDailyBudgetUsd, 2);
  const custom = providerConfig(
    {
      JVC_AI_ENABLED: "enabled",
      JVC_AI_HOURLY_BUDGET_USD: "8",
      JVC_AI_DAILY_BUDGET_USD: "30",
      JVC_AI_MONTHLY_BUDGET_USD: "250",
    },
    async () => "disposable",
  ) as any;
  assert.equal(custom.monthlyBudgetUsd, 250);
  assert.equal(custom.networkHourlyBudgetUsd, 1);
  assert.equal(custom.networkDailyBudgetUsd, 2);
  for (const name of [
    "JVC_AI_MONTHLY_BUDGET_USD",
    "JVC_AI_NETWORK_HOURLY_BUDGET_USD",
    "JVC_AI_NETWORK_DAILY_BUDGET_USD",
  ]) {
    assert.equal(
      (
        providerConfig(
          { JVC_AI_ENABLED: "enabled", [name]: "0.25" },
          async () => "disposable",
        ) as any
      )[
        name.includes("MONTHLY")
          ? "monthlyBudgetUsd"
          : name.includes("HOURLY")
            ? "networkHourlyBudgetUsd"
            : "networkDailyBudgetUsd"
      ],
      0.25,
    );
    for (const value of ["NaN", "-1", "0", "Infinity"])
      assert.throws(
        () =>
          providerConfig(
            { JVC_AI_ENABLED: "enabled", [name]: value },
            async () => "disposable",
          ),
        /Invalid/,
      );
  }
});

test("explicit output limits accept the ceiling and reject values above it at startup", () => {
  const configured = (value: string) =>
    providerConfig(
      { JVC_AI_ENABLED: "enabled", JVC_AI_MAX_TOKENS: value },
      async () => "disposable-limit-key",
    )!;
  assert.equal(configured("20480").maxTokens, 20480);
  assert.equal(configured("128.9").maxTokens, 128);
  for (const value of ["20481", "20480.5", "32768"])
    assert.throws(() => configured(value), {
      message: "JVC_AI_MAX_TOKENS must be from 128 through 20480.",
    });
  for (const value of ["", "127", "-1", "NaN", "Infinity"])
    assert.throws(() => configured(value), {
      message: "Invalid JVC_AI_MAX_TOKENS.",
    });
});

test("output limits respect the ceiling", () => {
  let largest = 0;
  for (const reasoningEffort of [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
  ])
    for (const maxTokens of [undefined, 128, 20480, 32768, Infinity])
      for (const task of [
        "glosses",
        "hints",
        "mappings",
        "sources",
        "type",
        "components",
        "cmavo-class",
        "definition",
        "places",
      ] as const) {
        const cap = taskMaxTokens(
          {
            reasoningEffort,
            maxTokens,
          },
          task,
        );
        assert.ok(
          cap <= 20480,
          `${task}/${reasoningEffort}/${maxTokens}: ${cap}`,
        );
        largest = Math.max(largest, cap);
      }
  assert.equal(largest, INFERENCE_MAX_OUTPUT_TOKENS);
});

test("a ceiling-sized encrypted answer fits through correction and frame suggestions", async () => {
  const maxTokens = INFERENCE_MAX_OUTPUT_TOKENS;
  const encrypted = "ciphertext-canary-" + "R".repeat(20 * maxTokens);
  const answers = [
    {},
    { places: [{ description: "A traveler." }], reason: "The traveler acts." },
    {
      word: { gloss: "travel", sense: "act of travel" },
      x1: { gloss: "traveler", sense: "" },
    },
    { x1: [{ type: "agent", reason: "The traveler acts." }] },
  ];
  let calls = 0;
  const provider = config({
    maxTokens,
    maxLogBytes: 2 * 1024 * 1024,
    fetch: async (_url, init) => {
      assert.ok(!String(init?.body).includes("ciphertext-canary"));
      const request = JSON.parse(String(init?.body));
      assert.equal(request.max_tokens, maxTokens);
      if (calls === 1) assert.equal(request.messages.length, 4);
      if (calls === 2) assert.equal(request.messages.length, 2);
      const {
        choices: [choice],
      } = completion(answers[calls++]);
      const body = JSON.stringify({
        choices: [
          {
            ...choice,
            message: {
              ...choice.message,
              reasoning_details: [
                { type: "reasoning.encrypted", data: encrypted },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: maxTokens,
          cost: 0.01,
        },
      });
      assert.ok(Buffer.byteLength(body) > 20 * maxTokens);
      return new Response(body);
    },
  });
  const request = { ...draft(), operation: "places-glosses" as const };
  const log = newLog(request.operation, provider, "encrypted-ceiling");
  await runAssistance(
    request,
    provider,
    [],
    AbortSignal.timeout(5000),
    log,
    () => {},
  );
  assert.equal(calls, answers.length);
  assert.equal(log.output_tokens, answers.length * maxTokens);
  assert.equal(log.cost_usd, 0.04);
  assert.ok(!JSON.stringify(log).includes("ciphertext-canary"));
});

test("the raw response limit cancels an oversized stream before it ends", async () => {
  const chunk = new Uint8Array(65536);
  let reads = 0;
  let canceled = false;
  const provider = config({
    fetch: async () =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              reads++;
              controller.enqueue(chunk);
            },
            cancel() {
              canceled = true;
            },
          },
          { highWaterMark: 0 },
        ),
      ),
  });
  await assert.rejects(
    new InferenceRunner(
      provider,
      newLog("definition", provider, "oversized"),
      AbortSignal.timeout(2000),
    ).run({ task: "definition", input: "A root." }),
    { code: "provider_size" },
  );
  assert.equal(reads, INFERENCE_RESPONSE_BYTES / chunk.byteLength + 1);
  assert.equal(canceled, true);
});

test("an oversized visible response settles its charge without keeping the payload", async () => {
  const answer = {
    ...completion({ text: "A root.", reason: "It fits." }),
    usage: { cost: 0.02 },
    metadata: "R".repeat(INFERENCE_VISIBLE_RESPONSE_BYTES),
  };
  const body = JSON.stringify(answer);
  assert.ok(Buffer.byteLength(body) < INFERENCE_RESPONSE_BYTES);
  const charges: unknown[] = [];
  const provider = config({
    fetch: async () => new Response(body),
    onCost: async (cost) => {
      charges.push(cost);
    },
  });
  const log = newLog("definition", provider, "oversized-visible");
  await assert.rejects(
    new InferenceRunner(provider, log, AbortSignal.timeout(2000)).run({
      task: "definition",
      input: "A root.",
    }),
    {
      code: "provider_size",
      message: "The visible provider response exceeded the byte limit.",
    },
  );
  assert.deepEqual(charges, [0.02]);
  assert.equal(log.exchanges[0].attempts[0].response, null);
});

test("a malformed response does not keep unfiltered text in the log", async () => {
  const provider = config({
    fetch: async () =>
      new Response('{"type":"reasoning.encrypted","data":"ciphertext-canary"'),
  });
  const log = newLog("definition", provider, "malformed");
  await assert.rejects(
    new InferenceRunner(provider, log, AbortSignal.timeout(2000)).run({
      task: "definition",
      input: "A root.",
    }),
    { code: "provider_error", message: "The provider returned invalid JSON." },
  );
  assert.equal(log.exchanges[0].attempts[0].response, null);
});

test("effort caps and overrides agree across requests, reservations, and unknown charges", async () => {
  const tasks: TaskCase["task"][] = [
    "glosses",
    "hints",
    "mappings",
    "sources",
    "type",
    "components",
    "cmavo-class",
    "definition",
    "places",
  ];
  const caps = {
    low: [1536, 1536, 1536, 1536, 1024, 1536, 1024, 1024, 1536],
    medium: [2816, 2816, 2816, 5120, 3072, 3328, 3584, 1536, 2816],
    high: [3840, 3840, 4608, 8704, 5120, 4608, 4608, 3072, 3840],
    xhigh: [7680, 7680, 7936, 18944, 10496, 9216, 6912, 4864, 7680],
  };
  for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh"])
    for (const reports of [false, true])
      for (const explicit of [undefined, "128", "20480", "direct-32768"])
        for (const [index, task] of tasks.entries()) {
          const cap =
            explicit === undefined
              ? caps[
                  effort === "none" || effort === "minimal"
                    ? "low"
                    : (effort as keyof typeof caps)
                ][index]
              : explicit === "direct-32768"
                ? 20480
                : Number(explicit);
          const label = `${task}/${effort}/${reports}/${explicit}`;
          const spec: TaskCase = {
            task,
            input: "A traveler.",
            language: "en",
            check: () => ["Correct this answer."],
          };
          const charges: number[] = [];
          const provider = providerConfig(
            {
              JVC_AI_ENABLED: "enabled",
              JVC_AI_REASONING_EFFORT: effort,
              JVC_AI_DECISION_REPORTS: reports ? "enabled" : "disabled",
              JVC_AI_MAX_TOKENS:
                explicit === "direct-32768" ? undefined : explicit,
            },
            async () => "disposable-effort-key",
          )!;
          if (explicit === "direct-32768") provider.maxTokens = 32768;
          assert.equal(
            provider.maxTokens,
            explicit === undefined
              ? undefined
              : explicit === "direct-32768"
                ? 32768
                : Number(explicit),
            label,
          );
          let turns = 0;
          let firstBytes = 0;
          provider.onCost = async (reported, estimated) => {
            assert.equal(reported, null);
            charges.push(estimated);
          };
          provider.fetch = (async (_url, init) => {
            const body = String(init?.body);
            const bytes = new TextEncoder().encode(body).byteLength;
            const request = JSON.parse(body);
            assert.equal(request.max_tokens, cap, label);
            assert.equal(request.reasoning.effort, effort);
            assert.equal(
              request.messages[0].content.includes(
                "Before you call submit_answer, write a report",
              ),
              reports,
            );
            if (!turns++) firstBytes = bytes;
            assert.equal(charges.length, (turns - 1) * 2);
            charges.push(inferenceTurnCost(provider, bytes, cap));
            return Response.json(completion({}));
          }) as typeof fetch;
          await assert.rejects(
            new InferenceRunner(
              provider,
              newLog(task, provider, "effort-caps"),
              AbortSignal.timeout(2000),
            ).run(spec),
            { code: "invalid_answer" },
          );
          assert.equal(turns, 3, label);
          for (let i = 0; i < 6; i += 2)
            assert.equal(charges[i + 1], charges[i], label);
          const correction = 4 * cap + 4096 + INFERENCE_FEEDBACK_BYTES;
          const reservation =
            3 * inferenceTurnCost(provider, firstBytes + correction, cap);
          assert.equal(
            estimateInferenceCost(provider, spec),
            reservation,
            label,
          );
          assert.ok(
            charges
              .filter((_charge, i) => i % 2 === 1)
              .reduce((sum, charge) => sum + charge, 0) <= reservation,
            label,
          );
        }
});

test("none and minimal effort use the low-effort caps without changing the provider effort", () => {
  for (const effort of ["none", "minimal"])
    for (const task of ["glosses", "sources", "definition"] as const) {
      const provider = config({ reasoningEffort: effort });
      assert.equal(
        taskMaxTokens(provider, task),
        taskMaxTokens({ ...provider, reasoningEffort: "low" }, task),
      );
    }
});

test("initial inference requests enforce the same byte limit before reservation and provider work", async () => {
  let calls = 0;
  const provider = config({
    fetch: (async () => {
      calls++;
      return Response.json(
        completion({ word_type: "gismu", reason: "A root." }),
      );
    }) as typeof fetch,
  });
  const spec: TaskCase = {
    task: "type",
    input: "A".repeat(INFERENCE_INITIAL_REQUEST_BYTES),
  };
  assert.throws(() => estimateInferenceCost(provider, spec), {
    status: 413,
    code: "size",
  });
  await assert.rejects(
    new InferenceRunner(
      provider,
      newLog("type", provider, "initial-cap"),
      AbortSignal.timeout(2000),
    ).run(spec),
    { status: 413, code: "size" },
  );
  assert.equal(calls, 0);
});

test("a generated frame keeps its reserved initial allowance in downstream requests", async () => {
  let calls = 0;
  const provider = config({
    fetch: (async (_url, init) => {
      calls++;
      const bytes = new TextEncoder().encode(String(init?.body)).byteLength;
      assert.ok(bytes > INFERENCE_INITIAL_REQUEST_BYTES);
      assert.ok(
        bytes <=
          INFERENCE_INITIAL_REQUEST_BYTES + INFERENCE_GENERATED_FRAME_BYTES,
      );
      return Response.json(
        completion({ word: { gloss: "travel", sense: "the act of travel" } }),
      );
    }) as typeof fetch,
  });
  const spec: TaskCase = {
    task: "glosses",
    input: "A".repeat(INFERENCE_INITIAL_REQUEST_BYTES),
    keys: ["word"],
  };
  const result = await new InferenceRunner(
    provider,
    newLog("places-glosses", provider, "generated-cap"),
    AbortSignal.timeout(2000),
  ).run(spec, INFERENCE_GENERATED_FRAME_BYTES);
  assert.equal(result.word.gloss, "travel");
  assert.equal(calls, 1);
});

function mappingFixture(includeUnique: boolean) {
  const components = ["a", "b", ...(includeUnique ? ["c"] : [])].map(
    (letter) => ({
      word: { language: "jbo", spelling: letter === "c" ? "karce" : "klama" },
      definition: `jve1:${letter.repeat(64)}`,
      rafsi: letter === "c" ? "karc" : "klam",
    }),
  );
  const request = { ...draft(), operation: "places-glosses" as const };
  request.current.spelling = "klamklama";
  request.current.frame = frame();
  request.current.compound = {
    components,
    morphology: { id: "https://example.test/morphology", version: "1" },
    scoring: { id: "https://example.test/scoring", version: "1" },
  };
  request.context = components.map((part) => part.definition);
  const context: ContextDefinition[] = components.map((part) => ({
    event: part.definition,
    body: { word: part.word, frame: frame() },
  }));
  return { request, context };
}

for (const unique of [true, false])
  test(`mapping requests identify ambiguous names before the first answer (${unique ? "some" : "all"} ambiguous)`, async () => {
    const { request, context } = mappingFixture(unique);
    let turn = 0;
    const input = JSON.stringify({
      meaning: request.meaning,
      language: request.language,
      current: request.current,
      definitions: context,
    });
    const mappingSpec: TaskCase = {
      task: "mappings",
      input: JSON.stringify({
        ...JSON.parse(input),
        component_places: request.current.compound!.components.map(
          (component: any) => ({
            word: component.word,
            definition: component.definition,
            places: [1],
          }),
        ),
      }),
      keys: ["x1"],
      word: request.current.spelling!,
      components: unique ? ["klama[1]", "karce[1]"] : ["klama[1]"],
      ambiguousComponents: ["klama[1]"],
    };
    const provider = config({
      fetch: (async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        if (turn++ === 0)
          return Response.json(
            completion({
              word: { gloss: "travel", sense: "act of travel" },
              x1: { gloss: "traveler", sense: "" },
            }),
          );
        if (turn === 2)
          return Response.json(
            completion({
              x1: [{ type: "agent", reason: "The traveler acts." }],
            }),
          );
        const input = body.messages[1].content;
        assert.match(input, /Ambiguous component places: klama\[1\]/);
        assert.match(input, /for example (karce\[1\]|unclear)/);
        if (unique) assert.match(input, /for example karce\[1\]/);
        else {
          assert.match(input, /for example unclear/);
          assert.match(
            input,
            /Each listed name refers to more than one selected definition/,
          );
        }
        assert.doesNotMatch(input, /for example klama\[1\]/);
        return Response.json(
          completion({
            x1: [
              {
                component: "unclear",
                reason: "unclear: the selected definitions differ.",
              },
            ],
          }),
        );
      }) as typeof fetch,
    });
    const result = await runAssistance(
      request,
      provider,
      context,
      AbortSignal.timeout(5000),
      newLog(request.operation, provider, "mapping-fixture"),
      () => {},
    );
    assert.equal(result.log.corrections, 0);
    assert.deepEqual(
      (result.proposals[0].value as any).places[0].derivation,
      [],
    );
    assert.equal(
      taskMessages(provider, mappingSpec).input,
      result.log.exchanges[2].request,
    );
    const actualCost = result.log.exchanges.reduce(
      (sum, exchange) =>
        sum +
        estimateInferenceCost(
          provider,
          exchange.task === "mappings"
            ? mappingSpec
            : {
                task: exchange.task,
                input,
                word: request.current.spelling!,
                keys: exchange.task === "glosses" ? ["word", "x1"] : ["x1"],
              },
        ),
      0,
    );
    assert.equal(
      estimateAssistanceCost(request, context, provider),
      actualCost,
    );
  });

test("blank prices and blank provider names stop the enabled configuration, and an explicit price of zero stays", () => {
  const configure = (env: Record<string, string>) =>
    providerConfig({ JVC_AI_ENABLED: "enabled", ...env }, async () => "")!;
  for (const name of [
    "JVC_AI_INPUT_PRICE",
    "JVC_AI_OUTPUT_PRICE",
    "JVC_AI_PROVIDER_NAME",
    "JVC_AI_PROVIDER_ROUTE",
    "JVC_AI_MODEL",
  ])
    for (const blank of ["", "  "]) {
      assert.throws(
        () => configure({ [name]: blank }),
        { message: `Invalid ${name}.` },
        `${name}=${JSON.stringify(blank)}`,
      );
      // The setting has no effect while AI help is off.
      assert.equal(
        providerConfig({ [name]: blank }, async () => ""),
        undefined,
      );
    }
  assert.equal(configure({}).inputPrice, 0.125);
  assert.equal(configure({}).outputPrice, 0.5);
  assert.equal(configure({ JVC_AI_INPUT_PRICE: "0" }).inputPrice, 0);
  assert.equal(configure({ JVC_AI_OUTPUT_PRICE: "0" }).outputPrice, 0);
  assert.equal(configure({ JVC_AI_INPUT_PRICE: "0.3" }).inputPrice, 0.3);
  // Both keep their documented meaning.
  assert.deepEqual(configure({ JVC_AI_OPERATIONS: "" }).operations, []);
  assert.equal(
    configure({ JVC_AI_EMBEDDING_INPUT_PRICE: "" }).embeddingDisabledReason,
    "Embedding inference is disabled because JVC_AI_EMBEDDING_INPUT_PRICE is invalid.",
  );
});
