/**
 * Writes one line for each step of a server start, and sends the stop signal
 * to its own process inside the step that JVC_TEST_STOP_STEP names.
 */
import { appendFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
import { DictionaryService } from "../../../../packages/service/src/service.ts";
import { FileCheckpointStore } from "../../src/checkpoint.ts";
import { NodeEvaluationRuntime } from "../../src/evaluation.ts";
import { FilePartStore, SqliteCoordinator } from "../../src/storage.ts";

const log = process.env.JVC_TEST_STEP_LOG;
if (isMainThread && log) {
  const stopStep = Number(process.env.JVC_TEST_STOP_STEP ?? 0);
  let step = 0;
  const take = (name: string) => {
    step++;
    appendFileSync(log, `${step} ${name}\n`);
    if (step === stopStep) {
      process.kill(process.pid, "SIGTERM");
      // The step holds the main thread while the signal arrives.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  };
  type Methods = Record<string, (...args: unknown[]) => any>;
  const record = (
    prototype: object,
    names: string[],
    wrap = (name: string, original: Methods[string]): Methods[string] =>
      function (this: unknown, ...args) {
        take(name);
        return original.apply(this, args);
      },
  ) => {
    const methods = prototype as Methods;
    for (const name of names) {
      const original = methods[name];
      if (typeof original !== "function")
        throw new Error(`The step ${name} does not exist.`);
      methods[name] = wrap(name, original);
    }
  };
  record(SqliteCoordinator.prototype, [
    "ensureDerivedFormat",
    "discardAbandonedVerifiedRecordStages",
    "load",
    "getSnapshot",
    "getCheckpointSnapshot",
    "saveVerifiedRecords",
    "compareAndSwap",
  ]);
  record(FilePartStore.prototype, ["list", "put", "delete"]);
  record(FileCheckpointStore.prototype, ["load", "save"]);
  record(NodeEvaluationRuntime.prototype, ["create", "restore"]);
  record(DictionaryService.prototype, [
    "stageSnapshot",
    "queueMaterialization",
    "startSemanticIndexing",
  ]);
  // Each part of this work is a step.
  record(
    DictionaryService.prototype,
    ["buildKeptState"],
    (name, original) =>
      function* (this: unknown, ...args) {
        const parts = original.apply(this, args);
        for (;;) {
          take(name);
          const part = parts.next();
          if (part.done) return part.value;
          yield;
        }
      },
  );
}
