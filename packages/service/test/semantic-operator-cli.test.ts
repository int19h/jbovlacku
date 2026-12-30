import assert from "node:assert/strict";
import { before, test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createEvent,
  initializeCore,
  semanticProjectionVersion,
  utf8,
  wordId,
} from "../../core/src/index.ts";
import { DictionaryService } from "../src/service.ts";
import { SemanticIndexer } from "../src/semantic/indexer.ts";
import {
  createQwenProfile,
  profileId,
  inputHash,
} from "../src/semantic/profile.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
} from "../../../apps/server/src/storage.ts";
import { SqliteVectorStore } from "../../../apps/server/src/semantic.ts";
import { SqliteAssistanceBudgetStore } from "../../../apps/server/src/assistance.ts";

before(async () =>
  initializeCore(
    await readFile(
      new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
    ),
  ),
);
const hash = (n: number, prefix = "sha256:") =>
  prefix + n.toString(16).padStart(64, "0");
const unit = () => Float32Array.from({ length: 4096 }, (_, i) => (i ? 0 : 1));
const seed = new Uint8Array(32).fill(83);
const viewBody = {
  name: "Operator test",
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
};
const word = { language: "jbo", spelling: "klama" } as const;
const definitionBody = (text: string) => ({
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
});
async function fixture(
  run: (value: {
    directory: string;
    vectors: SqliteVectorStore;
    service: DictionaryService;
    view: string;
    definition: ReturnType<typeof createEvent>;
    profile: ReturnType<typeof createQwenProfile>;
  }) => Promise<void>,
) {
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "operator-cli-"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
  );
  const vectors = new SqliteVectorStore(
    join(directory, "semantic-vectors.sqlite"),
  );
  const view = createEvent(
    seed,
    [],
    "a".repeat(32),
    { kind: "view.publish", parents: [] },
    viewBody,
  );
  const one = createEvent(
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
    definitionBody("A traveler goes somewhere."),
  );
  const two = createEvent(
    seed,
    [view.envelope.id],
    "c".repeat(32),
    {
      kind: "definition.publish",
      word: wordId(word),
      language: "en",
      parents: [],
      origin: "native",
    },
    definitionBody("A second traveler goes elsewhere."),
  );
  const service = new DictionaryService(
    new FileObjectStore(join(directory, "objects")),
    coordinator,
    {
      serverId: "operator-test",
      selectedView: view.envelope.id,
      policyUrl: "https://example.invalid",
    },
  );
  const profile = createQwenProfile("19".repeat(16));
  try {
    await service.admitMany(
      [view, one, two].map((event) => utf8(JSON.stringify(event))),
    );
    const source = await service.semanticSource(profile);
    const generation = await vectors.create(source.context, profile);
    const indexer = new SemanticIndexer(vectors, {
      embed: async (inputs, _caller, _signal, before) => {
        const operation = "embedding:index:operator-fixture";
        await before?.(operation);
        return {
          operation,
          model: profile.model,
          vectors: inputs.map(unit),
          usage: {
            inputTokens: inputs.length,
            totalTokens: inputs.length,
            costUsd: 0.000001,
          },
        };
      },
    });
    await indexer.prepare(generation.id, source);
    await indexer.run(generation.id);
    await run({
      directory,
      vectors,
      service,
      view: view.envelope.id,
      definition: two,
      profile,
    });
  } finally {
    await service.prepareEvaluationShutdown();
    vectors.close();
    coordinator.close();
    await rm(directory, { recursive: true });
  }
}
async function cli(
  directory: string,
  args: string[],
  env: Record<string, string> = {},
  preload?: string,
) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      ...(preload ? ["--import", pathToFileURL(preload).href] : []),
      fileURLToPath(
        new URL("../../../apps/server/src/semantic-cli.ts", import.meta.url),
      ),
      "--data",
      directory,
      ...args,
    ],
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env: { PATH: process.env.PATH, TMPDIR: directory, ...env },
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  return stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("operator prepare reuses an existing profile across views and rejects unsafe reuse", async () =>
  fixture(
    async ({ directory, vectors, service, view, definition, profile }) => {
      const nextView = createEvent(
        seed,
        [view],
        "d".repeat(32),
        { kind: "view.publish", parents: [] },
        { ...viewBody, name: "New operator view" },
      );
      const revision = createEvent(
        seed,
        [definition.envelope.id],
        "e".repeat(32),
        {
          kind: "definition.publish",
          word: wordId(word),
          language: "en",
          parents: [definition.envelope.id],
          origin: "native",
        },
        definitionBody("The traveler uses a changed definition."),
      );
      await service.admitMany(
        [nextView, revision].map((event) => utf8(JSON.stringify(event))),
      );
      const env = { JVC_VIEW: nextView.envelope.id };
      const selected = profileId(profile);
      const output = await cli(
        directory,
        ["--command", "prepare", "--profile", selected],
        env,
      );
      const prepared = output.find((row) => row.event === "prepared");
      assert.equal(prepared.generation.profile, selected);
      assert.equal(prepared.generation.view, nextView.envelope.id);
      assert.equal(prepared.reused_inputs, 2);
      const changed = (await vectors.page(prepared.generation.id)).rows.find(
        (row) => row.event === revision.envelope.id,
      )!;
      assert(changed);
      assert.equal(changed.vector, null);
      assert.deepEqual(output.at(-1).coverage, {
        eligible: 3,
        indexed: 2,
        pending: 1,
        failed: 0,
      });
      const fresh = await cli(directory, ["--command", "prepare"], env);
      assert.notEqual(fresh[0].generation.profile, selected);
      assert.equal(
        fresh.find((row) => row.event === "prepared").reused_inputs,
        0,
      );
      await assert.rejects(
        cli(directory, ["--command", "prepare", "--profile", hash(99999)], env),
        (failure: any) =>
          failure.stdout.includes("stored embedding profile is unavailable"),
      );
      const incompatible = {
        ...profile,
        runtime: { name: "different-runtime", version: "1" },
      };
      await vectors.create(
        {
          snapshot: hash(9991),
          view,
          profile: profileId(incompatible),
          eligible: 0,
        },
        incompatible,
      );
      await assert.rejects(
        cli(
          directory,
          ["--command", "prepare", "--profile", profileId(incompatible)],
          env,
        ),
        (failure: any) => failure.stdout.includes("incompatible"),
      );
      await assert.rejects(
        cli(
          directory,
          [
            "--command",
            "prepare",
            "--job",
            prepared.generation.id,
            "--profile",
            fresh[0].generation.profile,
          ],
          env,
        ),
        (failure: any) =>
          failure.stdout.includes(
            "The selected profile does not match the saved job.",
          ),
      );
      await vectors.suspend(selected, "semantic_model_drift");
      await assert.rejects(
        cli(directory, ["--command", "prepare", "--profile", selected], env),
        (failure: any) => failure.stdout.includes("suspended"),
      );
    },
  ));

test("operator prepare selects a route and preserves stored profile routes", async () =>
  fixture(async ({ directory, vectors, profile, view }) => {
    const env = { JVC_VIEW: view };
    const prepared = async (args: string[]) =>
      (await cli(directory, ["--command", "prepare", ...args], env)).find(
        (row) => row.event === "prepared",
      ).generation;
    const fresh = await prepared([]);
    const freshProfile = await vectors.profile(fresh.id);
    assert.equal(freshProfile.provider, "openrouter:nebius");
    assert.equal(freshProfile.parameters.route, "nebius");
    const routed = await prepared(["--route", "deepinfra/us"]);
    const routedProfile = await vectors.profile(routed.id);
    assert.equal(routedProfile.provider, "openrouter:deepinfra/us");
    assert.equal(routedProfile.parameters.route, "deepinfra/us");
    assert.notEqual(routed.profile, fresh.profile);
    const silicon = await prepared(["--route", "siliconflow/fp8"]);
    const siliconProfile = await vectors.profile(silicon.id);
    assert.equal(siliconProfile.provider, "openrouter:siliconflow/fp8");
    assert.equal(siliconProfile.parameters.route, "siliconflow/fp8");
    const siliconSaved = await prepared(["--profile", silicon.profile]);
    assert.equal(siliconSaved.profile, silicon.profile);
    assert.deepEqual(await vectors.profile(siliconSaved.id), siliconProfile);
    await assert.rejects(
      prepared(["--profile", silicon.profile, "--route", "nebius"]),
      (failure: any) =>
        failure.stdout.includes(
          "The selected route does not match the stored profile.",
        ),
    );
    const reused = await prepared(["--profile", routed.profile]);
    assert.equal(reused.profile, routed.profile);
    assert.equal(
      (await vectors.profile(reused.id)).provider,
      "openrouter:deepinfra/us",
    );
    const matching = await prepared([
      "--profile",
      routed.profile,
      "--route",
      "deepinfra/us",
    ]);
    assert.equal(matching.profile, routed.profile);
    const saved = await prepared(["--job", routed.id]);
    assert.equal(saved.id, routed.id);
    assert.equal(saved.profile, routed.profile);
    const matchingJob = await prepared([
      "--job",
      routed.id,
      "--route",
      "deepinfra/us",
    ]);
    assert.equal(matchingJob.id, routed.id);
    assert.equal(matchingJob.profile, routed.profile);
    const legacy = await prepared(["--profile", profileId(profile)]);
    assert.equal(legacy.profile, profileId(profile));
    assert.equal((await vectors.profile(legacy.id)).parameters.route, "nebius");
    const legacyJob = await prepared(["--job", legacy.id]);
    assert.equal(
      (await vectors.profile(legacyJob.id)).provider,
      "openrouter:nebius",
    );
    const explicitNebius = await prepared(["--route", "nebius"]);
    assert.equal(
      (await vectors.profile(explicitNebius.id)).provider,
      "openrouter:nebius",
    );
    for (const selector of [
      ["--profile", routed.profile],
      ["--job", routed.id],
      ["--job", routed.id, "--profile", routed.profile],
    ]) {
      await assert.rejects(
        prepared([...selector, "--route", "nebius"]),
        (failure: any) =>
          failure.stdout.includes(
            "The selected route does not match the stored profile.",
          ),
      );
    }
    for (const route of ["unknown", "deepinfra", "DeepInfra/US", ""]) {
      await assert.rejects(prepared(["--route", route]), (failure: any) =>
        failure.stdout.includes(
          route
            ? "Use nebius, siliconflow/fp8, or deepinfra/us with --route."
            : "Use semantic-cli.ts",
        ),
      );
    }
    const status = await cli(directory, [
      "--command",
      "status",
      "--job",
      routed.id,
      "--route",
      "deepinfra/us",
    ]);
    assert.equal(status.at(-1).request_route, "deepinfra/us");
    assert.equal((await vectors.generation(routed.id)).profile, routed.profile);
  }));

test("operator run selects a compatible transport without changing stored profiles", async () =>
  fixture(async ({ directory, vectors }) => {
    const key = join(directory, "route-key.txt");
    const evidence = join(directory, "route-calls.jsonl");
    const preload = join(directory, "route-provider.mjs");
    await writeFile(key, "disposable-route-key", { mode: 0o600 });
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';
globalThis.fetch=async(url,init)=>{if(String(url)!=='https://openrouter.ai/api/v1/embeddings')throw new Error('Unexpected network request');
const body=JSON.parse(init.body); appendFileSync(process.env.OPERATOR_TEST_EVIDENCE,JSON.stringify(body.provider)+'\\n');
return Response.json({model:'qwen/qwen3-embedding-8b',data:body.input.map((_,index)=>({index,embedding:Array.from({length:4096},(_,i)=>i?0:1)})),usage:{prompt_tokens:1,total_tokens:1,cost:0.000001}});};`,
    );
    const env = {
      JVC_AI_ENABLED: "enabled",
      JVC_AI_KEY_FILE: key,
      OPERATOR_TEST_EVIDENCE: evidence,
    };
    const profiles = ["nebius", "siliconflow/fp8", "deepinfra/us"] as const;
    let sequence = 0;
    const calls = async () =>
      (await readFile(evidence, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    for (const storedRoute of profiles) {
      for (const requested of [undefined, ...profiles]) {
        const i = ++sequence;
        const profile = createQwenProfile(
          i.toString(16).padStart(32, "0"),
          storedRoute,
        );
        const selected = profileId(profile);
        const job = await vectors.create(
          {
            snapshot: hash(90000 + i),
            view: hash(91000, "jve1:"),
            profile: selected,
            eligible: 1,
          },
          profile,
        );
        const input = utf8(`Operator route input ${i}`);
        const document = {
          event: hash(92000 + i, "jve1:"),
          envelope: hash(93000 + i),
          body: hash(94000 + i),
          word: hash(95000 + i, "jvw1:"),
          language: "en",
          extraction_version: semanticProjectionVersion(),
          input,
          input_hash: inputHash(input),
          error: null,
        };
        await vectors.stage(job.id, null, {
          documents: [document],
          next: document.event,
          done: true,
        });
        const args = ["--command", "run", "--job", job.id];
        if (requested) args.push("--route", requested);
        const compatible =
          requested === undefined ||
          (storedRoute === "deepinfra/us") === (requested === "deepinfra/us");
        const before = await calls().catch(() => []);
        if (compatible) {
          const output = await cli(directory, args, env, preload);
          assert.equal(
            output.find((row) => row.event === "run").generation.state,
            "completed",
          );
          const after = await calls();
          assert.equal(after.length, before.length + 1);
          const route =
            requested ??
            (storedRoute === "deepinfra/us" ? storedRoute : "siliconflow/fp8");
          assert.deepEqual(after.at(-1).only, [route]);
          assert.deepEqual(after.at(-1).order, [route]);
          assert.equal(after.at(-1).allow_fallbacks, false);
        } else {
          const generation = await vectors.generation(job.id);
          await assert.rejects(
            cli(directory, args, env, preload),
            (failure: any) =>
              failure.stdout.includes(
                "The selected route is incompatible with the stored profile.",
              ),
          );
          assert.deepEqual(await vectors.generation(job.id), generation);
          assert.deepEqual(await vectors.batches(job.id), []);
          assert.deepEqual(await calls().catch(() => []), before);
        }
        assert.equal((await vectors.generation(job.id)).profile, selected);
        assert.deepEqual(await vectors.profile(job.id), profile);
      }
    }
  }));

test("the shipped operator run admits eight large batches despite user ceilings and honors its own cost ceiling", async () =>
  fixture(async ({ directory, vectors, view }) => {
    const profile = createQwenProfile("29".repeat(16), "deepinfra/us");
    async function generation(prefix: string, count: number) {
      const job = await vectors.create(
        {
          snapshot: hash(9992),
          view,
          profile: profileId(profile),
          eligible: count,
        },
        profile,
      );
      for (let offset = 0; offset < count; offset += 128) {
        const documents = Array.from(
          { length: Math.min(128, count - offset) },
          (_, j) => {
            const i = j + offset;
            const input = utf8(`${prefix} ${i}`);
            return {
              event: hash(i + 10000, "jve1:"),
              envelope: hash(i + 20000),
              body: hash(i + 30000),
              word: hash(i + 40000, "jvw1:"),
              language: "en",
              extraction_version: semanticProjectionVersion(),
              input,
              input_hash: inputHash(input),
              error: null,
            };
          },
        );
        await vectors.stage(
          job.id,
          offset ? hash(offset - 1 + 10000, "jve1:") : null,
          {
            documents,
            next: documents.at(-1)!.event,
            done: offset + documents.length === count,
          },
        );
      }
      return job;
    }
    const job = await generation("Bulk operator input", 256);
    const key = join(directory, "disposable-key.txt");
    await writeFile(key, "disposable-operator-key", { mode: 0o600 });
    const evidence = join(directory, "mock-calls.jsonl");
    const preload = join(directory, "mock-provider.mjs");
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';
let active=0; let release; const gate=new Promise(resolve=>{release=resolve;});
globalThis.fetch=async(url,init)=>{if(String(url)!=='https://openrouter.ai/api/v1/embeddings')throw new Error('Unexpected network request');
const body=JSON.parse(init.body); active++; appendFileSync(process.env.OPERATOR_TEST_EVIDENCE,JSON.stringify({active,count:body.input.length,provider:body.provider})+'\\n'); if(active===Number(process.env.OPERATOR_TEST_GATE??8))release(); await gate; active--;
return Response.json({model:'qwen/qwen3-embedding-8b',data:body.input.map((_,index)=>({index,embedding:Array.from({length:4096},(_,i)=>i?0:1)})),usage:{prompt_tokens:1,total_tokens:1,cost:0.000001}});};`,
    );
    const env = {
      JVC_AI_ENABLED: "enabled",
      JVC_AI_KEY_FILE: key,
      JVC_AI_CONCURRENCY: "1",
      JVC_AI_HOURLY_BUDGET_USD: "0.000001",
      JVC_AI_DAILY_BUDGET_USD: "0.000001",
      JVC_AI_MAX_COST_USD: "0.000001",
      OPERATOR_TEST_EVIDENCE: evidence,
    };
    const output = await cli(
      directory,
      [
        "--command",
        "run",
        "--job",
        job.id,
        "--concurrency",
        "8",
        "--batch-size",
        "32",
      ],
      env,
      preload,
    );
    const result = output.find((row) => row.event === "run");
    assert.equal(result.generation.state, "completed");
    assert.equal(result.coverage.indexed, 256);
    const calls = (await readFile(evidence, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 8);
    assert.equal(Math.max(...calls.map((call) => call.active)), 8);
    assert(calls.every((call) => call.count === 32));
    assert(
      calls.every(
        (call) =>
          JSON.stringify(call.provider.only) ===
            JSON.stringify(["deepinfra/us"]) &&
          call.provider.allow_fallbacks === false,
      ),
    );
    const ledger = new SqliteAssistanceBudgetStore(
      join(directory, "assistance-spending.sqlite"),
    );
    try {
      const snapshot = await ledger.load();
      assert(snapshot);
      assert(
        Math.abs(
          snapshot.entries.reduce((sum, entry) => sum + entry.settledUsd, 0) -
            0.000008,
        ) < 1e-12,
      );
    } finally {
      ledger.close();
    }
    const limited = await generation("Cost ceiling input", 32);
    const stopped = await cli(
      directory,
      ["--command", "run", "--job", limited.id, "--max-cost-usd", "0"],
      env,
      preload,
    );
    assert.equal(
      stopped.find((row) => row.event === "run").generation.error,
      "billing_operator_limit",
    );
    assert.equal(
      (await readFile(evidence, "utf8")).trim().split("\n").length,
      8,
    );
    const resumed = await cli(
      directory,
      ["--command", "run", "--job", limited.id, "--max-cost-usd", "10"],
      { ...env, OPERATOR_TEST_GATE: "1" },
      preload,
    );
    assert.equal(
      resumed.find((row) => row.event === "run").generation.state,
      "completed",
    );
    assert.equal(
      resumed.find((row) => row.event === "run").coverage.indexed,
      32,
    );
    const resumedCalls = (await readFile(evidence, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(resumedCalls.length, 10);
    assert.equal(resumedCalls.at(-1).count, 32);
  }));

test("bulk retry walks all pages and keeps the store ownership checks", async () =>
  fixture(async ({ directory, vectors, profile, view }) => {
    const job = await vectors.create(
      { snapshot: hash(9993), view, profile: profileId(profile), eligible: 72 },
      profile,
    );
    const documents = Array.from({ length: 72 }, (_, i) => {
      const input = utf8(`Retry input ${i}`);
      return {
        event: hash(i + 50000, "jve1:"),
        envelope: hash(i + 60000),
        body: hash(i + 70000),
        word: hash(i + 80000, "jvw1:"),
        language: "en",
        extraction_version: semanticProjectionVersion(),
        input,
        input_hash: inputHash(input),
        error: null,
      };
    });
    await vectors.stage(job.id, null, {
      documents,
      next: documents.at(-1)!.event,
      done: true,
    });
    await vectors.start(job.id);
    const failed: Awaited<ReturnType<SqliteVectorStore["batches"]>> = [];
    for (let i = 0; i < 70; i++) {
      const batch = (await vectors.claim(job.id, undefined, {
        batchSize: 1,
        batchBytes: 4096,
      }))!;
      if (i % 2) await vectors.sent(batch.id, `embedding:index:retry-${i}`);
      await vectors.fail(batch.id, "fixture_failure");
      failed.push(batch);
    }
    // Leave two active intents. Bulk selection must leave these alone.
    const prepared = (await vectors.claim(job.id, undefined, {
      batchSize: 1,
      batchBytes: 4096,
    }))!;
    const sent = (await vectors.claim(job.id, undefined, {
      batchSize: 1,
      batchBytes: 4096,
    }))!;
    await vectors.sent(sent.id, "embedding:index:still-sent");
    await vectors.pause(job.id);
    await vectors.retry(failed[0].id);
    await vectors.start(job.id);
    const replacement = (await vectors.claim(job.id))!;
    assert.equal(replacement.previous, failed[0].id);
    await vectors.fail(replacement.id, "fixture_failure");
    await vectors.pause(job.id);

    const other = await vectors.create(
      { snapshot: hash(9994), view, profile: profileId(profile), eligible: 1 },
      profile,
    );
    await vectors.stage(other.id, null, {
      documents: [documents[0]],
      next: documents[0].event,
      done: true,
    });
    await vectors.start(other.id);
    const otherBatch = (await vectors.claim(other.id))!;
    await vectors.fail(otherBatch.id, "fixture_failure");
    await vectors.pause(other.id);

    const output = await cli(directory, [
      "--command",
      "retry",
      "--job",
      job.id,
      "--all",
    ]);
    assert.deepEqual(
      output.find((row) => row.event === "retry"),
      {
        event: "retry",
        job: job.id,
        selected: 70,
        skipped: 1,
      },
    );
    const secondPage = await vectors.batches(
      job.id,
      output.at(-1).batches_next,
    );
    assert(secondPage.length > 0);
    const late = secondPage.find(
      (batch) =>
        ["failed", "ambiguous"].includes(batch.state) &&
        batch.id !== failed[0].id,
    )!;
    assert(late);
    await cli(directory, [
      "--command",
      "retry",
      "--job",
      job.id,
      "--batch",
      late.id,
    ]);
    await assert.rejects(
      cli(directory, [
        "--command",
        "retry",
        "--job",
        job.id,
        "--batch",
        failed[0].id,
      ]),
      (failure: any) =>
        failure.stdout.includes("A later attempt already owns these inputs."),
    );
    const repeated = await cli(directory, [
      "--command",
      "retry",
      "--job",
      job.id,
      "--all",
    ]);
    assert.equal(repeated.find((row) => row.event === "retry").selected, 70);
    await vectors.start(job.id);
    const selected = [];
    for (;;) {
      const batch = await vectors.claim(job.id);
      if (!batch) break;
      selected.push(batch.previous);
      await vectors.fail(batch.id, "fixture_failure");
    }
    assert.equal(selected.length, 70);
    assert.equal(new Set(selected).size, 70);
    assert(!selected.includes(failed[0].id));
    assert(!selected.includes(prepared.id));
    assert(!selected.includes(sent.id));
    await vectors.start(other.id);
    assert.equal(await vectors.claim(other.id), null);
  }));

test("bulk retry skips batches whose records were all removed and resume finishes the rest", async () =>
  fixture(async ({ directory, vectors, profile, view }) => {
    const job = await vectors.create(
      { snapshot: hash(9996), view, profile: profileId(profile), eligible: 4 },
      profile,
    );
    const documents = Array.from({ length: 4 }, (_, i) => {
      const input = utf8(`Removed batch input ${i}`);
      return {
        event: hash(i + 55000, "jve1:"),
        envelope: hash(i + 65000),
        body: hash(i + 75000),
        word: hash(i + 85000, "jvw1:"),
        language: "en",
        extraction_version: semanticProjectionVersion(),
        input,
        input_hash: inputHash(input),
        error: null,
      };
    });
    await vectors.stage(job.id, null, {
      documents,
      next: documents.at(-1)!.event,
      done: true,
    });
    await vectors.start(job.id);
    const failedEmpty = (await vectors.claim(job.id, undefined, {
      batchSize: 1,
      batchBytes: 4096,
    }))!;
    await vectors.fail(failedEmpty.id, "fixture_failure");
    const ambiguousEmpty = (await vectors.claim(job.id, undefined, {
      batchSize: 1,
      batchBytes: 4096,
    }))!;
    await vectors.sent(ambiguousEmpty.id, "embedding:index:removed-ambiguous");
    await vectors.fail(ambiguousEmpty.id, "fixture_failure");
    const kept = (await vectors.claim(job.id, undefined, {
      batchSize: 1,
      batchBytes: 4096,
    }))!;
    await vectors.fail(kept.id, "fixture_failure");
    // Leave one sent batch interrupted so recover turns it into an empty ambiguous batch too.
    const interruptedEmpty = (await vectors.claim(job.id, undefined, {
      batchSize: 1,
      batchBytes: 4096,
    }))!;
    await vectors.sent(interruptedEmpty.id, "embedding:index:removed-sent");

    const removedEvents = [
      ...failedEmpty.inputs,
      ...ambiguousEmpty.inputs,
      ...interruptedEmpty.inputs,
    ].map(
      (input) => documents.find((doc) => doc.input_hash === input)!.event,
    );
    vectors.removeRecords(removedEvents);
    await cli(directory, ["--command", "recover", "--job", job.id]);

    const retried = await cli(directory, [
      "--command",
      "retry",
      "--job",
      job.id,
      "--all",
    ]);
    assert.deepEqual(
      retried.find((row) => row.event === "retry"),
      {
        event: "retry",
        job: job.id,
        selected: 1,
        skipped: 3,
      },
    );
    await assert.rejects(
      cli(directory, [
        "--command",
        "retry",
        "--job",
        job.id,
        "--batch",
        failedEmpty.id,
      ]),
      (failure: any) =>
        failure.stdout.includes("This batch has no remaining inputs to retry."),
    );

    const key = join(directory, "resume-key.txt");
    const evidence = join(directory, "resume-calls.jsonl");
    const preload = join(directory, "resume-provider.mjs");
    await writeFile(key, "disposable-resume-key", { mode: 0o600 });
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';
globalThis.fetch=async(url,init)=>{if(String(url)!=='https://openrouter.ai/api/v1/embeddings')throw new Error('Unexpected network request');
const body=JSON.parse(init.body); appendFileSync(process.env.RESUME_EVIDENCE,JSON.stringify(body.input)+'\\n');
return Response.json({model:'qwen/qwen3-embedding-8b',data:body.input.map((_,index)=>({index,embedding:Array.from({length:4096},(_,i)=>i?0:1)})),usage:{prompt_tokens:1,total_tokens:1,cost:0.000001}});};`,
    );
    const env = {
      JVC_AI_ENABLED: "enabled",
      JVC_AI_KEY_FILE: key,
      RESUME_EVIDENCE: evidence,
    };
    const resumed = await cli(
      directory,
      ["--command", "run", "--job", job.id],
      env,
      preload,
    );
    const run = resumed.find((row) => row.event === "run");
    assert.equal(run.generation.state, "completed");
    assert.deepEqual(run.coverage, {
      eligible: 1,
      indexed: 1,
      failed: 0,
      pending: 0,
    });
    const calls = (await readFile(evidence, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // One probe call for the stored profile references, plus one batch for the kept input.
    assert.equal(calls.at(-1).length, 1);

    // Resuming when the only saved retry batch lost all its records finishes with no provider call.
    const solo = await vectors.create(
      { snapshot: hash(9997), view, profile: profileId(profile), eligible: 1 },
      profile,
    );
    await vectors.stage(solo.id, null, {
      documents: [documents[0]],
      next: documents[0].event,
      done: true,
    });
    await vectors.start(solo.id);
    const soloBatch = (await vectors.claim(solo.id))!;
    await vectors.fail(soloBatch.id, "fixture_failure");
    await vectors.pause(solo.id);
    await vectors.retry(soloBatch.id);
    vectors.removeRecords([documents[0].event]);
    const callsBefore = calls.length;
    const soloRun = await cli(
      directory,
      ["--command", "run", "--job", solo.id],
      env,
      preload,
    );
    assert.equal(
      soloRun.find((row) => row.event === "run").generation.state,
      "completed",
    );
    assert.equal(
      (await readFile(evidence, "utf8")).trim().split("\n").length,
      callsBefore,
    );
  }));

test("bulk retry rejects missing, conflicting, and misplaced selectors", async () =>
  fixture(async ({ directory, vectors, profile, view }) => {
    const job = await vectors.create(
      { snapshot: hash(9995), view, profile: profileId(profile), eligible: 0 },
      profile,
    );
    for (const selectors of [[], ["--all", "--batch", "unused"]]) {
      await assert.rejects(
        cli(directory, ["--command", "retry", "--job", job.id, ...selectors]),
        (failure: any) =>
          failure.stdout.includes("Use either --batch ID or --all with retry."),
      );
    }
    await assert.rejects(
      cli(directory, ["--command", "status", "--job", job.id, "--all"]),
      (failure: any) => failure.stdout.includes("Use --all only with retry."),
    );
    await vectors.stage(job.id, null, {
      documents: [],
      next: null,
      done: true,
    });
    await vectors.start(job.id);
    await assert.rejects(
      cli(directory, ["--command", "retry", "--job", job.id, "--all"]),
      (failure: any) => failure.stdout.includes("Pause the generation"),
    );
    await vectors.pause(job.id);
    const output = await cli(directory, [
      "--command",
      "retry",
      "--job",
      job.id,
      "--all",
    ]);
    assert.deepEqual(
      output.find((row) => row.event === "retry"),
      {
        event: "retry",
        job: job.id,
        selected: 0,
        skipped: 0,
      },
    );
  }));

test("status lists every saved generation in its job scope with a separate cursor", async () =>
  fixture(async ({ directory, vectors, profile, view }) => {
    const context = {
      snapshot: hash(10001),
      view,
      profile: profileId(profile),
      eligible: 0,
    };
    const anchor = await vectors.create({ ...context, eligible: 2 }, profile);
    const documents = Array.from({ length: 2 }, (_, i) => {
      const input = utf8(`Generation status input ${i}`);
      return {
        event: hash(i + 11000, "jve1:"),
        envelope: hash(i + 12000),
        body: hash(i + 13000),
        word: hash(i + 14000, "jvw1:"),
        language: "en",
        extraction_version: semanticProjectionVersion(),
        input,
        input_hash: inputHash(input),
        error: null,
      };
    });
    await vectors.stage(anchor.id, null, {
      documents,
      next: documents.at(-1)!.event,
      done: true,
    });
    await vectors.start(anchor.id);
    for (let i = 0; i < 2; i++) {
      const batch = (await vectors.claim(anchor.id, undefined, {
        batchSize: 1,
        batchBytes: 4096,
      }))!;
      await vectors.fail(batch.id, "fixture_failure");
    }
    await vectors.pause(anchor.id);
    const ids = [
      anchor.id,
      ...(await vectors.generations(context.profile, view))
        .filter((row) => row.id !== anchor.id)
        .map((row) => row.id),
    ];
    let retired = "";
    let orphan = "";
    for (let i = 0; i < 64; i++) {
      const generation = await vectors.create(
        { ...context, snapshot: hash(15000 + i) },
        profile,
      );
      ids.push(generation.id);
      if (i < 2) await vectors.setBackgroundGeneration(generation.id);
      if (i === 0) orphan = generation.id;
      if (i >= 2) {
        await vectors.retire(generation.id);
        if (i === 2) retired = generation.id;
      }
    }
    const otherView = await vectors.create(
      { ...context, view: hash(16000, "jve1:") },
      profile,
    );
    const different = createQwenProfile("25".repeat(16));
    const otherProfile = await vectors.create(
      { ...context, profile: profileId(different) },
      different,
    );
    const expected = ids.sort();
    const first = (
      await cli(directory, ["--command", "status", "--job", anchor.id])
    ).at(-1);
    assert.equal(first.generations.length, 64);
    assert.deepEqual(
      first.generations.map((row: any) => row.id),
      expected.slice(0, 64),
    );
    assert.equal(first.generations_next, expected[63]);
    const second = (
      await cli(directory, [
        "--command",
        "status",
        "--job",
        anchor.id,
        "--generations-after",
        first.generations_next,
      ])
    ).at(-1);
    assert.deepEqual(
      second.generations.map((row: any) => row.id),
      expected.slice(64),
    );
    assert.equal(second.generations_next, null);
    const rows = [...first.generations, ...second.generations];
    assert.equal(rows.find((row: any) => row.id === retired).state, "retired");
    assert(rows.some((row: any) => row.id === orphan));
    assert(
      !rows.some((row: any) =>
        [otherView.id, otherProfile.id].includes(row.id),
      ),
    );
    assert.deepEqual(
      second.batches,
      first.batches,
      "The generation cursor must not change the batch page",
    );
    const batchPage = (
      await cli(directory, [
        "--command",
        "status",
        "--job",
        anchor.id,
        "--after",
        first.batches[0].id,
      ])
    ).at(-1);
    assert.deepEqual(batchPage.generations, first.generations);
    assert.deepEqual(
      batchPage.batches.map((row: any) => row.id),
      [first.batches[1].id],
    );
    const small = await vectors.generations(context.profile, view, null, 3);
    assert.deepEqual(
      small.map((row) => row.id),
      expected.slice(0, 3),
    );
    assert.deepEqual(
      (
        await vectors.generations(context.profile, view, small.at(-1)!.id, 3)
      ).map((row) => row.id),
      expected.slice(3, 6),
    );
    assert.deepEqual(
      await vectors.generations(context.profile, view, expected.at(-1)!),
      [],
    );
    for (const limit of [0, 65, 1.5])
      await assert.rejects(
        vectors.generations(context.profile, view, null, limit),
        /one through 64 rows/,
      );
    await assert.rejects(
      cli(directory, [
        "--command",
        "prepare",
        "--generations-after",
        anchor.id,
      ]),
      (failure: any) =>
        failure.stdout.includes("Use --generations-after only with status."),
    );
    for (const args of [
      ["--generations-after"],
      ["--generations-after", anchor.id, "--generations-after", anchor.id],
    ])
      await assert.rejects(
        cli(directory, ["--command", "status", "--job", anchor.id, ...args]),
      );
  }));

for (const result of [
  "healthy",
  "drift",
  "model-mismatch",
  "rate-limit",
  "nebius",
] as const) {
  test(`operator probes its request route before document writes: ${result}`, async () =>
    fixture(async ({ directory, vectors, service, view, profile }) => {
      const third = createEvent(
        seed,
        [view],
        "d".repeat(32),
        {
          kind: "definition.publish",
          word: wordId(word),
          language: "en",
          parents: [],
          origin: "native",
        },
        definitionBody("A new definition needs a new vector."),
      );
      await service.admitMany([utf8(JSON.stringify(third))]);
      const prepared = await cli(
        directory,
        ["--command", "prepare", "--profile", profileId(profile)],
        { JVC_VIEW: view },
      );
      const job = prepared.at(-1).generation;
      assert.equal((await vectors.coverage(job.id)).pending, 1);
      const key = join(directory, "probe-key.txt");
      const evidence = join(directory, "probe-calls.jsonl");
      const preload = join(directory, "probe-provider.mjs");
      await writeFile(key, "disposable-probe-key", { mode: 0o600 });
      await writeFile(
        preload,
        `import {appendFileSync} from 'node:fs'; let sends=0;
      globalThis.fetch=async(url,init)=>{
        if(String(url)!=='https://openrouter.ai/api/v1/embeddings')throw new Error('Unexpected network request');
        const body=JSON.parse(init.body);
        appendFileSync(process.env.PROBE_EVIDENCE,JSON.stringify(body)+'\\n');
        if(process.env.PROBE_RESULT==='rate-limit' && sends++===0)return new Response('',{status:429,headers:{'retry-after':'0'}});
        return Response.json({model:process.env.PROBE_RESULT==='model-mismatch'?'unknown-model':'Qwen/Qwen3-Embedding-8B',data:body.input.map((_,index)=>({index,embedding:Array.from({length:4096},(_,i)=>i===(process.env.PROBE_RESULT==='drift'?1:0)?1:0)})),usage:{prompt_tokens:1,total_tokens:1,cost:0.00000001}});
      };`,
      );
      const env = {
        JVC_AI_ENABLED: "enabled",
        JVC_AI_KEY_FILE: key,
        PROBE_EVIDENCE: evidence,
        PROBE_RESULT: result,
      };
      const args = ["--command", "run", "--job", job.id];
      const succeeds = result !== "drift" && result !== "model-mismatch";
      if (result === "nebius") args.push("--route", "nebius");
      if (succeeds) {
        const output = await cli(directory, args, env, preload);
        assert.equal(
          output.find((row) => row.event === "run").generation.state,
          "completed",
        );
      } else
        await assert.rejects(
          cli(directory, args, env, preload),
          (failure: any) =>
            failure.stdout.includes(
              result === "drift"
                ? "semantic_model_drift"
                : "embedding_model_mismatch",
            ),
        );
      const calls = (await readFile(evidence, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(
        calls.length,
        result === "rate-limit" ? 3 : succeeds ? 2 : 1,
      );
      if (succeeds) {
        assert.equal(calls[0].input.length, 2);
        assert.equal(calls.at(-1).input.length, 1);
        assert.equal(
          (await vectors.batches(job.id))[0].route,
          result === "nebius" ? "nebius" : "siliconflow/fp8",
        );
      } else {
        assert.equal((await vectors.batches(job.id)).length, 0);
        assert.equal(
          await vectors.compatibility(profileId(profile)),
          result === "drift"
            ? "semantic_model_drift"
            : "embedding_model_mismatch",
        );
      }
      assert(
        calls.every(
          (call) =>
            JSON.stringify(call.provider.only) ===
              JSON.stringify([
                result === "nebius" ? "nebius" : "siliconflow/fp8",
              ]) &&
            JSON.stringify(call.provider.order) ===
              JSON.stringify([
                result === "nebius" ? "nebius" : "siliconflow/fp8",
              ]) &&
            call.provider.allow_fallbacks === false,
        ),
      );
      if (result === "healthy") {
        const now = Date.now();
        await vectors.defer(profileId(profile), now + 60000, now, "nebius");
        await vectors.defer(
          profileId(profile),
          now + 120000,
          now,
          "siliconflow/fp8",
        );
        const status = await cli(directory, [
          "--command",
          "status",
          "--job",
          job.id,
          "--route",
          "nebius",
        ]);
        assert.equal(status.at(-1).request_route, "nebius");
        assert.equal(status.at(-1).retry_after, now + 60000);
        const cleared = await cli(directory, [
          "--command",
          "clear-cooldown",
          "--job",
          job.id,
          "--route",
          "nebius",
        ]);
        assert.equal(cleared.at(-1).retry_after, null);
        assert.equal(
          await vectors.retryAfter(profileId(profile), "siliconflow/fp8"),
          now + 120000,
        );
      }
    }));
}

function guideArguments(line: string, job = "") {
  const tokens = line
    .trim()
    .split(/\s+/)
    .map((token) => token.replaceAll("$JVC_INDEX_JOB", job));
  assert.deepEqual(tokens.slice(0, 5), [
    "npx",
    "tsx",
    "apps/server/src/semantic-cli.ts",
    "--data",
    '"$JVC_DATA_DIR"',
  ]);
  return tokens.slice(5).map((token) => token.replaceAll('"', ""));
}

test("the operator guide lists every generation and retires the unused one", async () => {
  const guide = await readFile(
    fileURLToPath(new URL("../../../docs/operator.md", import.meta.url)),
    "utf8",
  );
  const section = guide.slice(
    guide.indexOf("## Meaning index limits"),
    guide.indexOf("## What AI help can cost"),
  );
  const commands = [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) =>
    match[1].trim(),
  );
  assert.equal(commands.length, 2);
  assert.deepEqual(guideArguments(commands[0]), ["--command", "status"]);
  const example = JSON.parse(section.match(/```json\n([\s\S]*?)```/)![1]);
  assert.equal(example.event, "generations");
  const keys = ["id", "state", "entries", "current", "previous", "built_by"];
  assert.equal(example.generations.length, 3);
  for (const row of example.generations)
    assert.deepEqual(Object.keys(row), keys);
  const sample = (current: boolean, previous: boolean, builtBy: string) =>
    example.generations.find(
      (row: { current: boolean; previous: boolean; built_by: string }) =>
        row.current === current &&
        row.previous === previous &&
        row.built_by === builtBy,
    );
  assert.equal(sample(true, false, "server").state, "completed");
  assert.equal(sample(true, false, "server").entries, 2);
  assert.equal(sample(false, true, "server").state, "completed");
  assert.equal(sample(false, true, "server").entries, 1);
  assert.equal(sample(false, false, "operator").state, "paused");
  assert.equal(sample(false, false, "operator").entries, 1);
  const base = process.env.JVC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, "operator-guide-"));
  const coordinator = new SqliteCoordinator(
    join(directory, "coordinator.sqlite"),
  );
  coordinator.close();
  const vectors = new SqliteVectorStore(
    join(directory, "semantic-vectors.sqlite"),
  );
  let open = true;
  const closeVectors = () => {
    if (!open) return;
    open = false;
    vectors.close();
  };
  const profile = createQwenProfile("19".repeat(16));
  const view = hash(2, "jve1:");
  let sequence = 0;
  const document = () => {
    sequence += 1;
    return {
      event: hash(sequence, "jve1:"),
      envelope: hash(sequence + 100),
      body: hash(sequence + 200),
      word: hash(sequence + 300, "jvw1:"),
      language: "en",
      extraction_version: semanticProjectionVersion(),
      input: null,
      input_hash: null,
      error: "operator-guide",
    };
  };
  const make = async (eligible: number) => {
    const created = await vectors.create(
      {
        snapshot: hash(1000 + sequence + eligible),
        view,
        profile: profileId(profile),
        eligible,
      },
      profile,
    );
    const documents = Array.from({ length: eligible }, () => document());
    await vectors.stage(created.id, null, {
      documents,
      next: documents.at(-1)!.event,
      done: true,
    });
    return created.id;
  };
  try {
    const previous = await make(1);
    assert.equal(await vectors.publish(previous, null), true);
    await vectors.setBackgroundGeneration(previous);
    await vectors.start(previous);
    await vectors.finish(previous);
    const current = await make(2);
    assert.equal(await vectors.publish(current, previous), true);
    await vectors.setBackgroundGeneration(current);
    await vectors.start(current);
    await vectors.finish(current);
    await make(1);
    closeVectors();
    const listed = await cli(directory, guideArguments(commands[0]));
    const catalog = listed.at(-1);
    assert.equal(catalog.event, "generations");
    assert.equal(catalog.generations.length, 3);
    const live = (currentFlag: boolean, previousFlag: boolean, builtBy: string) =>
      catalog.generations.find(
        (row: { current: boolean; previous: boolean; built_by: string }) =>
          row.current === currentFlag &&
          row.previous === previousFlag &&
          row.built_by === builtBy,
      );
    const liveCurrent = live(true, false, "server");
    const livePrevious = live(false, true, "server");
    const unused = live(false, false, "operator");
    assert.equal(liveCurrent.entries, 2);
    assert.equal(liveCurrent.state, "completed");
    assert.equal(liveCurrent.id, current);
    assert.equal(livePrevious.entries, 1);
    assert.equal(livePrevious.state, "completed");
    assert.equal(livePrevious.id, previous);
    assert.equal(unused.entries, 1);
    assert.equal(unused.state, "paused");
    const one = await cli(directory, [
      "--command",
      "status",
      "--job",
      liveCurrent.id,
    ]);
    assert.equal(one.at(-1).event, "status");
    assert.equal(one.at(-1).generation.id, liveCurrent.id);
    assert.equal(typeof one.at(-1).current, "string");
    assert.equal(one.at(-1).current, liveCurrent.id);
    const retired = await cli(directory, guideArguments(commands[1], unused.id));
    assert.equal(retired.at(-1).event, "status");
    assert.equal(retired.at(-1).generation.id, unused.id);
    assert.equal(retired.at(-1).generation.state, "retired");
    const after = (await cli(directory, guideArguments(commands[0]))).at(-1);
    const row = (id: string) =>
      after.generations.find((item: { id: string }) => item.id === id);
    assert.equal(row(liveCurrent.id).state, "completed");
    assert.equal(row(liveCurrent.id).current, true);
    assert.equal(row(livePrevious.id).previous, true);
    assert.equal(row(livePrevious.id).state, "completed");
    assert.equal(row(unused.id).state, "retired");
    assert.equal(row(unused.id).current, false);
    assert.equal(row(unused.id).previous, false);
  } finally {
    closeVectors();
    await rm(directory, { recursive: true });
  }
});
