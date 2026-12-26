import { BROWSER_HEADERS } from "./security.ts";
import {
  acceptedHostNames,
  headerString,
  ifNoneMatchMatches,
  isHealthProbe,
  parseAllowedHosts,
  parseConfiguredOrigins,
  parseHostHeader,
  parseOptionalConfiguredOrigin,
  parseRequestTarget,
  proxyDiagnosticHeaders,
  requestUrlBase,
  staticEtag,
} from "./host.ts";
import { semanticVectorLimits, SqliteVectorStore } from "./semantic.ts";
import { NodeVectorScanner } from "./semantic-scanner.ts";
import {
  nodeAssistance,
  SqliteAssistanceBudgetStore,
  trustedProxyAddresses,
} from "./assistance.ts";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { FileCheckpointStore } from "./checkpoint.ts";
import { NodePatternScanner } from "./pattern-search.ts";
import { NodeEvaluationRuntime } from "./evaluation.ts";
import { shutdownHost } from "./shutdown.ts";
import { sendResponseBody } from "./response.ts";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { resolve, join, extname } from "node:path";
import {
  initializeCore,
  coreCheckpointVersion,
} from "../../../packages/core/src/index.ts";
import { DictionaryService } from "../../../packages/service/src/service.ts";
import { lockDataDirectory } from "../../../packages/importer/src/load-lock.ts";
import {
  checkLoadedView,
  readLoadedView,
  stateTraversalLimit,
} from "../../../packages/importer/src/load-config.ts";
import {
  canonicalPeerAddress,
  DEFAULT_SOURCE_URL,
  isAbortError,
  isPublicHttpsUrl,
  nodeClientNetwork,
  nodeAssistanceIdentityAvailable,
  isEmbeddingRoute,
} from "../../../packages/service/src/inference.ts";
import { qwenRequestRoute } from "../../../packages/service/src/semantic/profile.ts";
import {
  durableDirectory,
  FileObjectStore,
  FilePartStore,
  SqliteCoordinator,
} from "./storage.ts";
const directory = resolve(process.env.JVC_DATA_DIR ?? "data/node");
const publicOrigin = parseOptionalConfiguredOrigin(
  "JVC_PUBLIC_ORIGIN",
  process.env.JVC_PUBLIC_ORIGIN,
);
const corsOrigins = parseConfiguredOrigins(
  "JVC_CORS_ORIGINS",
  process.env.JVC_CORS_ORIGINS,
);
const allowedHosts = parseAllowedHosts(process.env.JVC_ALLOWED_HOSTS);
const acceptedHosts = acceptedHostNames(publicOrigin, allowedHosts);
const acceptedHostSet = new Set(acceptedHosts);
const proxyDiagnosticEnabled = process.env.JVC_PROXY_DIAGNOSTIC === "enabled";
const trustedProxies = trustedProxyAddresses(
  process.env.JVC_TRUSTED_PROXY_ADDRESSES ?? "",
);
const clientIpHeader = (
  process.env.JVC_CLIENT_IP_HEADER ?? "x-real-ip"
).toLowerCase();
if (!/^[a-z0-9-]+$/.test(clientIpHeader))
  throw new Error("Invalid JVC_CLIENT_IP_HEADER.");
const policyUrl =
  process.env.JVC_POLICY_URL ??
  "https://example.invalid/jbovlacku-prototype-policy";
if (!isPublicHttpsUrl(policyUrl))
  throw new Error(
    "JVC_POLICY_URL must be an absolute HTTPS URL without credentials.",
  );
const sourceUrl = process.env.JVC_SOURCE_URL ?? DEFAULT_SOURCE_URL;
if (!isPublicHttpsUrl(sourceUrl))
  throw new Error(
    "JVC_SOURCE_URL must be an absolute HTTPS URL without credentials.",
  );
const identityAvailable = nodeAssistanceIdentityAvailable(
  process.env.HOST ?? "127.0.0.1",
  publicOrigin,
  trustedProxies,
);
async function initializeService() {
  await durableDirectory(directory);
  const release = await lockDataDirectory(directory, "node-server");
  let coordinator: SqliteCoordinator | undefined;
  let assistanceBudget: SqliteAssistanceBudgetStore | undefined;
  let evaluationRuntime: NodeEvaluationRuntime | undefined;
  let vectors: SqliteVectorStore | undefined;
  let scanner: NodeVectorScanner | undefined;
  let patternScanner: NodePatternScanner | undefined;
  try {
    const coreBytes = await readFile(
      new URL(
        "../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    );
    await initializeCore(coreBytes);
    evaluationRuntime = new NodeEvaluationRuntime(coreBytes);
    patternScanner = new NodePatternScanner(coreBytes);
    const coreVersion = `${createHash("sha256").update(coreBytes).digest("hex")}:${coreCheckpointVersion()}:service-checkpoint-v1`;
    coordinator = new SqliteCoordinator(
      join(directory, "coordinator.sqlite"),
      Number(process.env.JVC_SNAPSHOT_LIMIT ?? 16),
    );
    await coordinator.discardAbandonedVerifiedRecordStages();
    const objects = new FileObjectStore(join(directory, "objects"));
    const parts = new FilePartStore(join(directory, "package-parts"));
    const loadedView = await readLoadedView(directory);
    if (loadedView) await checkLoadedView(loadedView, coordinator, objects);
    const traversal = stateTraversalLimit(
      process.env.JVC_STATE_TRAVERSAL_LIMIT ??
        loadedView?.state_traversal_limit,
    );
    assistanceBudget =
      identityAvailable && String(process.env.JVC_AI_ENABLED) === "enabled"
        ? new SqliteAssistanceBudgetStore(
            join(directory, "assistance-spending.sqlite"),
          )
        : undefined;
    const assistance = identityAvailable
      ? nodeAssistance(process.env, assistanceBudget)
      : {};
    const semanticProfile = process.env.JVC_SEMANTIC_PROFILE;
    const semanticRoute = process.env.JVC_SEMANTIC_ROUTE;
    if (semanticRoute !== undefined && !isEmbeddingRoute(semanticRoute))
      throw new Error(
        "JVC_SEMANTIC_ROUTE must be nebius, siliconflow/fp8, or deepinfra/us.",
      );
    if (semanticRoute !== undefined && !semanticProfile)
      throw new Error("JVC_SEMANTIC_ROUTE requires JVC_SEMANTIC_PROFILE.");
    if (semanticProfile && !/^sha256:[a-f0-9]{64}$/.test(semanticProfile))
      throw new Error(
        "JVC_SEMANTIC_PROFILE must name a complete profile hash.",
      );
    if (semanticProfile) {
      const path = join(directory, "semantic-vectors.sqlite");
      vectors = new SqliteVectorStore(path, semanticVectorLimits());
      if (
        semanticRoute !== undefined &&
        qwenRequestRoute(
          await vectors.storedProfile(semanticProfile),
          semanticRoute,
        ) === null
      )
        throw new Error(
          "JVC_SEMANTIC_ROUTE is incompatible with JVC_SEMANTIC_PROFILE.",
        );
      scanner = new NodeVectorScanner(path);
    }
    const service = new DictionaryService(objects, coordinator, {
      assistance,
      parts,
      patternScanner: patternScanner.scan,
      semantic:
        vectors && scanner && semanticProfile
          ? {
              profile: semanticProfile,
              route: semanticRoute,
              store: vectors,
              cache: vectors.queryCache,
              scanner,
            }
          : undefined,
      checkpoints: new FileCheckpointStore(
        join(directory, "evaluation-cache"),
        coordinator,
      ),
      coreVersion,
      asyncMaterialization: true,
      evaluationRuntime,
      reportSemanticStatus: (message) =>
        console.warn(
          JSON.stringify({ event: "semantic_index_status", message }),
        ),
      reportError:
        process.env.JVC_LOG_ERRORS === "enabled"
          ? (error) =>
              console.error(
                JSON.stringify({
                  event: "service_failure",
                  error: String(error),
                }),
              )
          : undefined,
      serverId: process.env.JVC_SERVER_ID ?? "local-node",
      selectedView: process.env.JVC_VIEW ?? loadedView?.view,
      stateLimits:
        traversal === undefined
          ? undefined
          : {
              traversal,
              claim_depth: 1024,
            },
      allowPrototypeBatch: process.env.JVC_PROTOTYPE_BATCH === "enabled",
      policyUrl,
      sourceUrl,
      publicOrigin,
      corsOrigins,
    });
    await service.initialize();
    if (process.env.JVC_SEMANTIC_INDEXING === "enabled")
      service.startSemanticIndexing();
    return {
      service,
      coordinator,
      assistanceBudget,
      evaluationRuntime,
      vectors,
      scanner,
      patternScanner,
      release,
    };
  } catch (error) {
    await scanner?.close();
    await patternScanner?.close();
    vectors?.close();
    await evaluationRuntime?.close();
    coordinator?.close();
    assistanceBudget?.close();
    await release();
    throw error;
  }
}
const {
  service,
  coordinator,
  assistanceBudget,
  evaluationRuntime,
  vectors,
  scanner,
  patternScanner,
  release,
} = await initializeService();
const assets = resolve(process.env.JVC_ASSETS_DIR ?? "apps/web/dist");
const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".js": "application/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};
const activeRequests = new Set<Promise<void>>();
let stopping = false;
let proxyDiagnosticCount = 0;
let loggedClientAddressMissing = false;
const server = createServer((incoming, outgoing) => {
  outgoing.setHeader("x-content-type-options", "nosniff");
  outgoing.once("finish", () => {
    if (stopping) server.closeIdleConnections();
  });
  const handled = (async () => {
    if (stopping) {
      incoming.resume();
      outgoing.writeHead(503, { connection: "close" });
      outgoing.end("The service is stopping.");
      return;
    }
    const cancellation = new AbortController();
    const abortRequest = () => {
      if (!outgoing.writableFinished) cancellation.abort();
    };
    incoming.once("aborted", abortRequest);
    incoming.once("error", abortRequest);
    outgoing.once("close", abortRequest);
    try {
      const parsedHost = parseHostHeader(incoming.headers.host);
      if (!parsedHost) {
        incoming.resume();
        outgoing.writeHead(400, {
          "content-type": "text/plain; charset=utf-8",
        });
        outgoing.end("Bad request.");
        return;
      }
      const healthProbe = isHealthProbe(incoming.method, incoming.url);
      if (!healthProbe && !acceptedHostSet.has(parsedHost.hostname)) {
        incoming.resume();
        outgoing.writeHead(421, {
          "content-type": "text/plain; charset=utf-8",
        });
        outgoing.end("This server does not answer for this host name.");
        return;
      }
      const base = requestUrlBase(parsedHost, publicOrigin);
      const target = parseRequestTarget(incoming.url, base);
      if (!target) {
        incoming.resume();
        outgoing.writeHead(400, {
          "content-type": "text/plain; charset=utf-8",
        });
        outgoing.end("Bad request.");
        return;
      }
      const remoteAddress = incoming.socket.remoteAddress ?? "";
      const forwardedHeader = headerString(incoming.headers[clientIpHeader]);
      const clientNetwork = nodeClientNetwork(
        remoteAddress,
        forwardedHeader,
        trustedProxies,
      );
      if (!healthProbe && proxyDiagnosticEnabled && proxyDiagnosticCount < 5) {
        proxyDiagnosticCount++;
        console.log(
          JSON.stringify({
            event: "proxy_diagnostic",
            peer: canonicalPeerAddress(remoteAddress),
            headers: proxyDiagnosticHeaders(incoming.headers, clientIpHeader),
            client_network: clientNetwork,
          }),
        );
      }
      if (
        !healthProbe &&
        trustedProxies.length > 0 &&
        clientNetwork === "" &&
        !loggedClientAddressMissing
      ) {
        loggedClientAddressMissing = true;
        console.log(JSON.stringify({ event: "client_address_missing" }));
      }
      const { url, decodedPathname } = target;
      if (!url.pathname.startsWith("/api/")) {
        for (const [name, value] of Object.entries(BROWSER_HEADERS))
          outgoing.setHeader(name, value);
        if (incoming.method !== "GET" && incoming.method !== "HEAD") {
          incoming.resume();
          outgoing.writeHead(405, { allow: "GET, HEAD" });
          outgoing.end();
          return;
        }
        let path = resolve(assets, `.${decodedPathname}`);
        if (!path.startsWith(assets + "/") && path !== assets) {
          outgoing.writeHead(403);
          outgoing.end();
          return;
        }
        const assetsSubdir = join(assets, "assets");
        const requestedHashedAsset =
          path === assetsSubdir || path.startsWith(assetsSubdir + "/");
        let fileStat: Awaited<ReturnType<typeof stat>>;
        try {
          const initial = await stat(path);
          if (initial.isDirectory()) {
            path = join(path, "index.html");
            fileStat = await stat(path);
          } else {
            fileStat = initial;
          }
        } catch {
          if (requestedHashedAsset) {
            outgoing.writeHead(404, {
              "content-type": "text/plain; charset=utf-8",
            });
            outgoing.end(incoming.method === "HEAD" ? undefined : "Not found.");
            return;
          }
          path = join(assets, "index.html");
          try {
            fileStat = await stat(path);
          } catch {
            outgoing.writeHead(404, {
              "content-type": "text/plain; charset=utf-8",
            });
            outgoing.end(
              incoming.method === "HEAD"
                ? undefined
                : "Browser assets are not built.",
            );
            return;
          }
        }
        const immutableAsset = path.startsWith(assetsSubdir + "/");
        let cacheHeaders: Record<string, string>;
        if (immutableAsset) {
          cacheHeaders = {
            "cache-control": "public, max-age=31536000, immutable",
          };
        } else {
          const etag = staticEtag(fileStat.size, fileStat.mtimeMs);
          cacheHeaders = { "cache-control": "no-cache", etag };
          if (
            ifNoneMatchMatches(
              headerString(incoming.headers["if-none-match"]),
              etag,
            )
          ) {
            outgoing.writeHead(304, cacheHeaders);
            outgoing.end();
            return;
          }
        }
        const contentType = mime[extname(path)] ?? "application/octet-stream";
        if (incoming.method === "HEAD") {
          outgoing.writeHead(200, {
            "content-type": contentType,
            ...cacheHeaders,
          });
          outgoing.end();
          return;
        }
        try {
          const bytes = await readFile(path);
          outgoing.writeHead(200, {
            "content-type": contentType,
            ...cacheHeaders,
          });
          outgoing.end(bytes);
        } catch {
          outgoing.writeHead(404, {
            "content-type": "text/plain; charset=utf-8",
          });
          outgoing.end("Not found.");
        }
        return;
      }
      if (incoming.method === "TRACE") {
        incoming.resume();
        outgoing.writeHead(405, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        outgoing.end(
          JSON.stringify({
            code: "method",
            message: "Method is not supported.",
            event: null,
            field: null,
          }),
        );
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (value !== undefined)
          headers.set(key, Array.isArray(value) ? value.join(",") : value);
      }
      const init: RequestInit & { duplex?: string } = {
        method: incoming.method,
        headers,
        signal: cancellation.signal,
      };
      let abandoned = false;
      if (incoming.method !== "GET" && incoming.method !== "HEAD") {
        const source = (
          Readable.toWeb(incoming, {
            strategy: { highWaterMark: 65536, size: (chunk) => chunk.length },
          }) as ReadableStream<Uint8Array>
        ).getReader();
        init.body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const value = await source.read();
              if (abandoned) return;
              if (value.done) controller.close();
              else controller.enqueue(value.value);
            } catch {
              cancellation.abort();
              throw cancellation.signal.reason;
            }
          },
          cancel() {
            abandoned = true;
            incoming.pause();
          },
        });
        init.duplex = "half";
      }
      const response = await service.fetch(
        new Request(url, init),
        clientNetwork,
      );
      if (abandoned || stopping) response.headers.set("connection", "close");
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await sendResponseBody(response.body, outgoing);
      outgoing.end(() => {
        if (abandoned) incoming.destroy();
      });
    } catch (error) {
      if (isAbortError(cancellation.signal, error)) {
        outgoing.end();
        return;
      }
      console.error(
        JSON.stringify({ code: "request_failed", message: String(error) }),
      );
      if (!outgoing.headersSent) outgoing.writeHead(503);
      outgoing.end();
    }
  })();
  activeRequests.add(handled);
  void handled.then(
    () => activeRequests.delete(handled),
    (error) => {
      activeRequests.delete(handled);
      console.error(String(error));
    },
  );
});
let closing: Promise<void> | undefined;
function closeService(): Promise<void> {
  return (closing ??= shutdownHost({
    activeRequests,
    stopAccepting: () => {
      stopping = true;
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      server.closeIdleConnections();
      return closed;
    },
    closeConnections: () => server.closeAllConnections(),
    flush: () => service.flushMaterialization(),
    prepareEvaluationShutdown: async () => {
      await service.stopSemanticIndexing();
      await service.prepareEvaluationShutdown();
    },
    stopEvaluation: () => evaluationRuntime.close(),
    closeStorage: async () => {
      await service.drainSemanticQueries();
      await scanner?.close();
      await patternScanner?.close();
      vectors?.close();
      try {
        coordinator.close();
      } finally {
        try {
          assistanceBudget?.close();
        } finally {
          await release();
        }
      }
    },
  }));
}
server.once("error", async (error) => {
  console.error(String(error));
  try {
    await closeService();
  } catch (failure) {
    console.error(String(failure));
  }
  process.exitCode = 1;
});
server.listen(
  Number(process.env.PORT ?? 8789),
  process.env.HOST ?? "127.0.0.1",
  () =>
    console.log(
      JSON.stringify({
        event: "listening",
        address: server.address(),
        data: directory,
        hosts: acceptedHosts,
      }),
    ),
);

for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, () => {
    void closeService().then(
      () => process.exit(0),
      (error) => {
        console.error(String(error));
        process.exit(1);
      },
    );
  });
