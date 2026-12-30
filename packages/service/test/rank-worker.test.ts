import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { NodeEvaluationRuntime } from "../../../apps/server/src/evaluation.ts";

const wasm = await readFile(new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url));
const options = { selected_view: "jve1:" + "0".repeat(64), import_selections: {} };

class Blocked extends EventEmitter {
  ids: number[] = [];
  stopped = false;
  postMessage({ id }: { id: number }) {
    this.ids.push(id);
    this.emit("started");
  }
  async terminate() {
    this.stopped = true;
    return 0;
  }
  reply(value: unknown, error?: string) {
    this.emit("message", { id: this.ids.at(-1), value, error, terminal: !!error });
  }
}

function blockedRuntime(workers: Blocked[], now: () => number) {
  return new NodeEvaluationRuntime(wasm, {
    now,
    rankWorkerFactory() {
      const worker = new Blocked();
      workers.push(worker);
      queueMicrotask(() => worker.emit("message", { id: 0 }));
      return worker as unknown as Worker;
    },
  });
}

test("ranking leaves evaluation free and keeps a detached result until replacement", async (t) => {
  const workers: Blocked[] = [];
  let now = 0;
  const runtime = blockedRuntime(workers, () => now);
  t.after(() => runtime.close());
  const session = await (await runtime.create(options)).finish();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tick = (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
  };
  const rank = (word: string, reviewers?: number, signal?: AbortSignal) =>
    Promise.resolve(session.rankWord(word, reviewers, undefined, signal));
  const first = rank("one");
  await session.checkpoint("ready");
  assert.equal(workers.length, 1);
  const worker = workers[0];
  if (!worker.ids.length) await once(worker, "started");
  const cancel = new AbortController();
  const left = assert.rejects(rank("one", undefined, cancel.signal));
  cancel.abort();
  await left;
  const queue = Array.from({ length: 7 }, (_, i) => assert.rejects(rank("q" + i)));
  await assert.rejects(rank("overflow"));
  tick(1000);
  await assert.rejects(first);
  await Promise.all(queue);
  assert.ok(await session.rankingInputs("one"));
  assert.ok(await session.rankingBase());
  const fork = await session.fork(options);
  const child = await fork.finish();
  assert.equal(worker.ids.length, 1);
  const joined = rank("one");
  worker.reply({ completed: 1 });
  assert.deepEqual(await joined, { completed: 1 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const replay = rank("one");
  await session.checkpoint("after join");
  assert.equal(worker.ids.length, 1);
  assert.deepEqual(await replay, { completed: 1 });
  const detail = rank("one", 3);
  const duplicate = rank("one", 3);
  await once(worker, "started");
  worker.reply({ completed: 2 });
  assert.deepEqual(await detail, await duplicate);
  assert.equal(worker.ids.length, 2);
  const expiry = assert.rejects(rank("slow"));
  await once(worker, "started");
  tick(60000);
  await expiry;
  assert.ok(worker.stopped);
  worker.reply({ stale: true });
  await assert.rejects(rank("slow"));
  tick(60000);
  const retry = assert.rejects(rank("slow"));
  await session.checkpoint("retry");
  const next = workers[1];
  if (!next.ids.length) await once(next, "started");
  next.reply(null, "trap");
  await retry;
  assert.ok(next.stopped);
  assert.ok(session.isAvailable?.());
  const pending = assert.rejects(Promise.resolve(child.rankWord("one")));
  await child.checkpoint("child");
  assert.equal(workers.length, 3);
  child.free();
  await pending;
  const last = assert.rejects(rank("last"));
  await session.checkpoint("last");
  runtime.stopRanking();
  await last;
  await session.checkpoint("shutdown");
  await runtime.close();
  assert.ok(workers.every((w) => w.stopped));
});

test("a late projection and a late reply cannot occupy the next slot", async (t) => {
  let now = 0;
  const threads: Blocked[] = [];
  const runtime = blockedRuntime(threads, () => now);
  t.after(() => runtime.close());
  const session = await (await runtime.create(options)).finish();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const inputs = await session.rankingInputs("late");
  let release!: (value: typeof inputs) => void;
  const gate = new Promise<typeof inputs>((resolve) => { release = resolve; });
  const preparing = assert.rejects(Promise.resolve(
    session.rankWord("late", undefined, undefined, undefined, gate),
  ));
  await session.checkpoint("during preparation");
  now = 60000;
  t.mock.timers.tick(now);
  await preparing;
  release(inputs);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(threads.length, 0);
  const word = "jvw1:" + "1".repeat(64);
  const groups = Array.from({ length: 16 }, (_, i) => ({
    base_word: "jvw1:" + i.toString(16).repeat(64),
    conversion: "se" as const,
    context_word: word,
  }));
  const pending = assert.rejects(Promise.resolve(session.rankWord(word, 1, groups)));
  await session.checkpoint("sixteen groups");
  const old = threads[0];
  if (!old.ids.length) await once(old, "started");
  // Let the message arrive before the host dispatches its overdue timer.
  now += 60000;
  old.reply({ stale: true });
  await pending;
  assert.equal(old.stopped, true);
  await assert.rejects(Promise.resolve(session.rankWord(word, 1, groups)));
  const next = session.rankWord(word, 1, [...groups].reverse());
  await session.checkpoint("reversed groups");
  const fresh = threads[1];
  if (!fresh.ids.length) await once(fresh, "started");
  old.reply({ stale: true });
  fresh.reply({ fresh: true });
  assert.deepEqual(await next, { fresh: true });
});

test("a large reply is dropped and a trapped rank worker alone is replaced", async (t) => {
  let starts = 0;
  const runtime = new NodeEvaluationRuntime(wasm, {
    now: () => 0,
    rankWorkerFactory(data) {
      starts++;
      return new Worker(new URL("./fixtures/faulty-rank-worker.ts", import.meta.url), {
        workerData: data,
        execArgv: ["--experimental-transform-types"],
      });
    },
  });
  t.after(() => runtime.close());
  const session = await (await runtime.create(options)).finish();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await assert.rejects(Promise.resolve(session.rankWord("large")));
  assert.deepEqual(await session.rankWord("ok"), { ok: true });
  assert.equal(starts, 1);
  await assert.rejects(Promise.resolve(session.rankWord("trap")));
  assert.ok(await session.checkpoint("after trap"));
  assert.deepEqual(await session.rankWord("ok"), { ok: true });
  assert.equal(starts, 2);
});

test("both evaluations share one slot until the old worker has exited", async (t) => {
  let now = 0;
  const workers: Blocked[] = [];
  const runtime = blockedRuntime(workers, () => now);
  const a = await (await runtime.create(options)).finish();
  const b = await (await runtime.create(options)).finish();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let exit!: () => void;
  const terminating = new Promise<void>((resolve) => { exit = resolve; });
  t.after(async () => { exit(); await runtime.close(); });
  const first = assert.rejects(Promise.resolve(a.rankWord("one")));
  await a.checkpoint("first");
  const old = workers[0];
  if (!old.ids.length) await once(old, "started");
  old.terminate = async () => { await terminating; return 0; };
  now = 59500;
  t.mock.timers.tick(now);
  await first;
  const second = b.rankWord("one");
  await b.checkpoint("second");
  assert.equal(workers.length, 1);
  now += 500;
  t.mock.timers.tick(500);
  await b.checkpoint("waiting for exit");
  assert.equal(workers.length, 1);
  exit();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await b.checkpoint("after exit");
  assert.equal(workers.length, 2);
  const fresh = workers[1];
  if (!fresh.ids.length) await once(fresh, "started");
  old.reply({ old: true });
  fresh.reply({ new: true });
  assert.deepEqual(await second, { new: true });
});
