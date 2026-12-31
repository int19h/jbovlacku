import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Worker } from "node:worker_threads";

test("a worker logs its first memory growth after reservation once", async () => {
  const wasm = await readFile(
    new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
  );
  const worker = new Worker(
    new URL("./fixtures/memory-evaluation-worker.ts", import.meta.url),
    {
      workerData: { wasm, entry: "test", forceGrowth: true },
      execArgv: [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
      ],
      stderr: true,
    },
  );
  let output = "";
  const workerId = worker.threadId;
  worker.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  const send = async (id: number, operation: string, value?: unknown) => {
    const answer = once(worker, "message");
    worker.postMessage({ id, operation, value });
    return (await answer)[0];
  };
  try {
    const [ready] = await once(worker, "message");
    assert.ok(ready.pages > ready.initialPages);
    for (const id of [1, 3]) {
      const created = await send(id, "create", {
        selected_view: "jve1:" + "0".repeat(64),
        import_selections: {},
      });
      assert.equal(created.error, undefined);
      const finished = await send(id + 1, "finish");
      assert.equal(finished.error, undefined);
      assert.ok(finished.pages > ready.pages);
    }
  } finally {
    await worker.terminate();
  }
  const lines = output
    .split("\n")
    .filter((line) => line.includes("evaluation_memory_grew"));
  assert.equal(lines.length, 1);
  const message = JSON.parse(lines[0]);
  assert.ok(message.bytes > message.reserved_bytes);
  assert.equal(message.worker, workerId);
});
