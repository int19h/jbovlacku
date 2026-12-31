import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { initializeCore } from "../../core/src/index.ts";
import { captureDetails } from "./capture.ts";
import { reportFailure } from "./import-command.ts";

async function main() {
  const { values } = parseArgs({ options: {
    output: { type: "string" },
    journal: { type: "string" },
    "pause-ms": { type: "string", default: "1000" },
    "refresh-id": { type: "string", multiple: true },
  } });
  if (!values.output || !values.journal) throw new Error("The capture requires --output and --journal directories.");
  const pauseMs = Number(values["pause-ms"]);
  const refreshIds = (values["refresh-id"] ?? []).map(Number);
  if (!Number.isSafeInteger(pauseMs) || pauseMs < 1 || pauseMs > 2_147_483_647)
    throw new Error("--pause-ms must be a whole number from 1 to 2147483647.");
  if (refreshIds.some((id) => !Number.isSafeInteger(id) || id < 1))
    throw new Error("--refresh-id must be a positive safe integer.");
  await initializeCore(await readFile(new URL("../../core/generated/jvc_runtime_bg.wasm", import.meta.url)));
  const manifest = await captureDetails({
    output: resolve(values.output), journal: resolve(values.journal), pauseMs, refreshIds,
    progress: (message) => process.stderr.write(message + "\n"),
  });
  process.stdout.write(manifest + "\n");
}
main().catch(reportFailure);
