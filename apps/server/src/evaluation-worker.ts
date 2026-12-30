import {
  STATE_EXPORT_VERSION,
  stateFrames,
} from "../../../packages/core/src/state-export.ts";
import { parentPort, threadId, workerData } from "node:worker_threads";
import { contentHash, initializeCore } from "../../../packages/core/src/index.ts";
import {
  EvaluationSession,
  EvaluationSessionBuilder,
  reserve_memory,
} from "../../../packages/core/generated/jvc_runtime.js";
import { encodeEvaluationRequest } from "../../../packages/core/src/evaluation-request.ts";

/**
 * Wasm memory otherwise grows in steps of 64 KiB, and each step can start a full
 * JavaScript collection. Untouched pages use no real memory. See docs/development.md.
 */
export const RESERVED_BYTES = 1152 * 1024 * 1024;

/** The optional hook belongs to fixture workers. Production supplies none. */
export async function serveEvaluationWorker(beforeFinish?: () => void) {
  const port = parentPort!;
  let builder: EvaluationSessionBuilder | undefined;
  let session: EvaluationSession | undefined;
  let faulted = false;
  const encoder = new TextEncoder();
  let memory: WebAssembly.Memory;
  let reservedBytes = 0;
  const send = (message: unknown, transfer?: ArrayBuffer[]) => {
    const bytes = memory.buffer.byteLength;
    if (reservedBytes && bytes > reservedBytes) {
      console.warn(JSON.stringify({
        event: "evaluation_memory_grew",
        worker: threadId,
        reserved_bytes: reservedBytes,
        bytes,
      }));
      reservedBytes = 0;
    }
    port.postMessage(message, transfer);
  };
  const sendState = (id: number, allowDelta = false) => {
    const delta = allowDelta ? session!.state_delta() : "null";
    const kind = delta === "null" ? "state" : "delta";
    const bytes = encoder.encode(kind === "state" ? session!.state() : delta);
    send(
      {
        id,
        value: {
          kind,
          bytes,
          // The host reads the state in parts. This thread finds where to cut.
          frames: kind === "state" ? stateFrames(bytes) : [],
          state_export_version: STATE_EXPORT_VERSION,
        },
      },
      [bytes.buffer],
    );
  };
  try {
    ({ memory } = await initializeCore(workerData.wasm));
    // A refusal is no error. Memory then grows on demand.
    if (reserve_memory(RESERVED_BYTES)) reservedBytes = memory.buffer.byteLength;
    port.postMessage({ id: 0 });
  } catch (error) {
    port.postMessage({ id: 0, error: String(error) });
    return;
  }
  port.on("message", ({ id, operation, value }) => {
    if (faulted) return;
    try {
      let result: unknown;
      switch (operation) {
        case "create":
          builder = new EvaluationSessionBuilder(
            encodeEvaluationRequest(value),
          );
          break;
        case "restore":
          session = value.records
            ? EvaluationSession.restore_host_result_checkpoint(
                value.bytes,
                value.binding,
                encoder.encode("[" + value.records.join(",") + "]"),
              )
            : EvaluationSession.restore_host_checkpoint(
                value.bytes,
                value.binding,
              );
          sendState(id);
          return;
        case "fork":
          {
            const base = EvaluationSession.restore_host_checkpoint(
              value.bytes,
              value.binding,
            );
            try {
              builder = base.fork(encodeEvaluationRequest(value.options));
              result = base.state_identity();
            } catch (error) {
              if (!(error instanceof WebAssembly.RuntimeError)) base.free();
              throw error;
            }
            base.free();
          }
          break;
        case "addHostVerified":
          result = JSON.parse(
            builder!.add_host_verified_record(encoder.encode(value)),
          );
          break;
        case "add":
          result = JSON.parse(builder!.add_record(value.envelope, value.body));
          break;
        case "remove":
          builder!.remove_record(value);
          break;
        case "finish":
          beforeFinish?.();
          session = builder!.finish();
          builder = undefined;
          sendState(id, true);
          return;
        case "state":
          sendState(id);
          return;
        case "rankingBase":
        case "rankingInputs": {
          const base = operation === "rankingBase";
          const text = base
            ? session!.ranking_base()
            : value.groups !== undefined
              ? session!.ranking_inputs_with_groups(
                  value.word,
                  encoder.encode(JSON.stringify(value.groups)),
                )
              : session!.ranking_inputs(value.word);
          // Even when the base cannot travel, personal inputs still name it.
          if (base && Buffer.byteLength(text) > 16 * 1024 * 1024) {
            result = { id: contentHash(encoder.encode(text)), text: null };
            break;
          }
          if (!base && Buffer.byteLength(text) > 4 * 1024 * 1024)
            throw new Error("The ranking inputs exceed the transfer limit.");
          const bytes = encoder.encode(text);
          send({ id, value: bytes }, [bytes.buffer]);
          return;
        }
        case "resultCheckpoint":
        case "checkpoint": {
          const bytes =
            operation === "resultCheckpoint"
              ? session!.result_checkpoint(value)
              : session!.checkpoint(value);
          send({ id, value: bytes }, [bytes.buffer as ArrayBuffer]);
          return;
        }
        default:
          throw new Error("Unknown evaluation operation.");
      }
      send({ id, value: result });
    } catch (error) {
      const terminal = error instanceof WebAssembly.RuntimeError;
      faulted = terminal;
      send({ id, error: String(error), terminal });
      // A trap can leave Rust borrows and allocations unfinished. Never reuse it.
      if (terminal) port.close();
    }
  });
}
if (workerData?.entry === "default") await serveEvaluationWorker();
