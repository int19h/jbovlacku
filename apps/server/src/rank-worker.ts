import { parentPort, workerData } from "node:worker_threads";
import { initSync, PersonalRanker } from "../../../packages/core/generated/jvc_runtime.js";

const port = parentPort!;
initSync({ module: workerData.wasm });
const ranker = new PersonalRanker(workerData.base);
port.on("message", ({ id, value: { word, inputs, reviewers } }) => {
  try {
    const result = ranker.rank(word, inputs, undefined, reviewers);
    if (Buffer.byteLength(result) > 4 * 1024 * 1024)
      throw new Error("The ranking exceeds the reply limit.");
    port.postMessage({ id, value: JSON.parse(result) });
  } catch (error) {
    const terminal = error instanceof WebAssembly.RuntimeError;
    port.postMessage({ id, error: String(error), terminal });
    if (terminal) port.close();
  }
});
port.postMessage({ id: 0 });
