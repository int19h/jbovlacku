import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { FileCheckpointStore } from "../../../../apps/server/src/checkpoint.ts";
import { NodeEvaluationRuntime } from "../../../../apps/server/src/evaluation.ts";
import {
  durableDirectory,
  FileObjectStore,
  SqliteCoordinator,
} from "../../../../apps/server/src/storage.ts";
import {
  coreCheckpointVersion,
  initializeCore,
} from "../../../core/src/index.ts";
import { DictionaryService } from "../../src/service.ts";
import "./crash-stop-preload.mts";

const directory = resolve(process.env.JVC_DATA_DIR!);
await durableDirectory(directory);
const coreBytes = await readFile(
  new URL("../../../core/generated/jvc_runtime_bg.wasm", import.meta.url),
);
await initializeCore(coreBytes);
const evaluationRuntime = new NodeEvaluationRuntime(coreBytes);
const coreVersion = `${createHash("sha256").update(coreBytes).digest("hex")}:${coreCheckpointVersion()}:service-checkpoint-v1`;
const coordinator = new SqliteCoordinator(join(directory, "coordinator.sqlite"));
await coordinator.discardAbandonedVerifiedRecordStages();
const objects = new FileObjectStore(join(directory, "objects"));
const checkpoints = new FileCheckpointStore(
  join(directory, "evaluation-cache"),
  coordinator,
);
const service = new DictionaryService(objects, coordinator, {
  serverId: process.env.JVC_SERVER_ID ?? "crash-recovery-test",
  policyUrl: "https://example.invalid/policy",
  checkpoints,
  coreVersion,
  asyncMaterialization: true,
  evaluationRuntime,
});
await service.initialize();

const server = createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(
      incoming.url ?? "/",
      `http://${incoming.headers.host ?? "127.0.0.1"}`,
    );
    const headers = new Headers();
    for (const [k, v] of Object.entries(incoming.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(",") : v);
    }
    const init: RequestInit & { duplex?: string } = {
      method: incoming.method,
      headers,
    };
    if (incoming.method !== "GET" && incoming.method !== "HEAD") {
      init.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      init.duplex = "half";
    }
    const response = await service.fetch(new Request(url, init));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    const bytes = new Uint8Array(await response.arrayBuffer());
    outgoing.end(bytes);
  } catch (error) {
    if (!outgoing.headersSent) outgoing.writeHead(503);
    outgoing.end(String(error));
  }
});

server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => {
  console.log(
    JSON.stringify({
      event: "listening",
      address: server.address(),
      data: directory,
    }),
  );
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    void (async () => {
      server.close();
      await service.flushMaterialization();
      await service.prepareEvaluationShutdown();
      await evaluationRuntime.close();
      coordinator.close();
      process.exit(0);
    })();
  });
}
