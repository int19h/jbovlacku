import { parentPort, workerData } from "node:worker_threads";
import { initializeCore } from "../../../core/src/index.ts";
import { serveEvaluationWorker } from "../../../../apps/server/src/evaluation-worker.ts";

/** The real worker, with the Wasm page count added to each of its messages. */
const { memory } = (await initializeCore(workerData.wasm)) as {
  memory: WebAssembly.Memory;
};
const pages = () => memory.buffer.byteLength / 65536;
const initialPages = pages();
const port = parentPort!;
const post = port.postMessage.bind(port);
port.postMessage = (message, transfer) =>
  post({ ...message, initialPages, pages: pages() }, transfer);
await serveEvaluationWorker(workerData.forceGrowth ? () => memory.grow(1) : undefined);
