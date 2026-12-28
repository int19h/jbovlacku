import {
  STATE_EXPORT_VERSION,
  stateFrames,
} from "../../../packages/core/src/state-export.ts";
import { parentPort, workerData } from "node:worker_threads";
import { initializeCore } from "../../../packages/core/src/index.ts";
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
  const sendState = (id: number, allowDelta = false) => {
    const delta = allowDelta ? session!.state_delta() : "null";
    const kind = delta === "null" ? "state" : "delta";
    const bytes = encoder.encode(kind === "state" ? session!.state() : delta);
    port.postMessage(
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
    await initializeCore(workerData.wasm);
    // A refusal is no error. Memory then grows on demand.
    reserve_memory(RESERVED_BYTES);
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
        case "rank":
          result = JSON.parse(
            value.groups !== undefined
              ? session!.rank_groups(
                  value.word,
                  value.reviewers,
                  encoder.encode(JSON.stringify(value.groups)),
                )
              : value.reviewers === undefined
                ? session!.rank(value.word)
                : session!.rank_with_reviewers(value.word, value.reviewers),
          );
          break;
        case "rankingBase":
          result = session!.ranking_base();
          break;
        case "rankingInputs": {
          const word = typeof value === "string" ? value : value.word;
          const groups = typeof value === "string" ? undefined : value.groups;
          result = JSON.parse(
            groups !== undefined
              ? session!.ranking_inputs_with_groups(
                  word,
                  encoder.encode(JSON.stringify(groups)),
                )
              : session!.ranking_inputs(word),
          );
          break;
        }
        case "resultCheckpoint":
        case "checkpoint": {
          const bytes =
            operation === "resultCheckpoint"
              ? session!.result_checkpoint(value)
              : session!.checkpoint(value);
          port.postMessage({ id, value: bytes }, [bytes.buffer as ArrayBuffer]);
          return;
        }
        default:
          throw new Error("Unknown evaluation operation.");
      }
      port.postMessage({ id, value: result });
    } catch (error) {
      const terminal = error instanceof WebAssembly.RuntimeError;
      faulted = terminal;
      port.postMessage({ id, error: String(error), terminal });
      // A trap can leave Rust borrows and allocations unfinished. Never reuse it.
      if (terminal) port.close();
    }
  });
}
if (workerData?.entry === "default") await serveEvaluationWorker();
