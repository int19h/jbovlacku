import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  coreCheckpointVersion,
  initializeCore,
} from "../../../packages/core/src/index.ts";
import {
  checkLoadedView,
  readLoadedView,
  stateTraversalLimit,
} from "../../../packages/importer/src/load-config.ts";
import { lockDataDirectory } from "../../../packages/importer/src/load-lock.ts";
import { eventLoopTurn } from "../../../packages/service/src/event-loop.ts";
import { MAX_RATE_SETTING } from "../../../packages/service/src/write-gate.ts";
import {
  DEFAULT_SOURCE_URL,
  isEmbeddingRoute,
  isPublicHttpsUrl,
  nodeAssistanceIdentityAvailable,
  providerConfig,
  type EmbeddingRoute,
} from "../../../packages/service/src/inference.ts";
import { qwenRequestRoute } from "../../../packages/service/src/semantic/profile.ts";
import { UnsupportedVectorStoreError } from "../../../packages/service/src/semantic/sql-vector-store.ts";
import { DictionaryService } from "../../../packages/service/src/service.ts";
import {
  nodeAssistance,
  SqliteAssistanceBudgetStore,
  trustedProxyAddresses,
} from "./assistance.ts";
import { FileCheckpointStore } from "./checkpoint.ts";
import { NodeEvaluationRuntime } from "./evaluation.ts";
import {
  acceptedHostNames,
  parseAllowedHosts,
  parseConfiguredOrigins,
  parseOptionalConfiguredOrigin,
} from "./host.ts";
import {
  createLifecycleServer,
  type LifecycleService,
  type ServerLifecycleState,
} from "./lifecycle.ts";
import { NodePatternScanner } from "./pattern-search.ts";
import { POLICY_FILE, watchLocalPolicy, type PolicyHost } from "./policy.ts";
import { semanticVectorLimits, SqliteVectorStore } from "./semantic.ts";
import { NodeVectorScanner } from "./semantic-scanner.ts";
import { shutdownHost } from "./shutdown.ts";
import { removeRefusedBodies } from "./withheld.ts";
import {
  durableDirectory,
  FileObjectStore,
  FilePartStore,
  SqliteCoordinator,
} from "./storage.ts";

const startupStartedAt = performance.now();
let lifecycleState: () => ServerLifecycleState = () => "starting";
let closeReadyService: (() => Promise<void>) | undefined;
const handleSignal = () => {
  if (lifecycleState() === "starting" || !closeReadyService) {
    process.exit(0);
  }
  void closeReadyService().then(
    () => process.exit(0),
    (error) => {
      console.error(String(error));
      process.exit(1);
    },
  );
};
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, handleSignal);

// Step 1: Read and validate settings before locking or listening.
const directory = resolve(process.env.JVC_DATA_DIR ?? "data/node");
const assets = resolve(process.env.JVC_ASSETS_DIR ?? "apps/web/dist");
const listenHost = process.env.HOST ?? "127.0.0.1";
const listenPort = Number(process.env.PORT ?? 8789);
if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535)
  throw new Error("PORT must be an integer from 0 through 65535.");
const snapshotLimit = Number(process.env.JVC_SNAPSHOT_LIMIT ?? 16);
if (!Number.isInteger(snapshotLimit) || snapshotLimit < 1 || snapshotLimit > 64)
  throw new Error(
    "Snapshot retention limit must be an integer from 1 through 64.",
  );
if (process.env.JVC_STATE_TRAVERSAL_LIMIT !== undefined)
  stateTraversalLimit(process.env.JVC_STATE_TRAVERSAL_LIMIT);
const writeLimit = (name: string, fallback: number): number | null => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (raw === "off") return null;
  if (!/^[1-9][0-9]*$/.test(raw) || Number(raw) > MAX_RATE_SETTING)
    throw new Error(
      `${name} must be a positive integer up to ${MAX_RATE_SETTING}, or off.`,
    );
  return Number(raw);
};
const writeRates = {
  minute: writeLimit("JVC_WRITE_LIMIT_MINUTE", 30),
  day: writeLimit("JVC_WRITE_LIMIT_DAY", 500),
};
let storageQuotaBytes: number | undefined;
if (process.env.JVC_STORAGE_QUOTA_BYTES !== undefined) {
  const raw = process.env.JVC_STORAGE_QUOTA_BYTES;
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value))
    throw new Error(
      "JVC_STORAGE_QUOTA_BYTES must be a positive safe integer in bytes.",
    );
  storageQuotaBytes = value;
}
const trustedProxies = trustedProxyAddresses(
  process.env.JVC_TRUSTED_PROXY_ADDRESSES ?? "",
);
const clientIpHeader = (
  process.env.JVC_CLIENT_IP_HEADER ?? "x-real-ip"
).toLowerCase();
if (!/^[a-z0-9-]+$/.test(clientIpHeader))
  throw new Error("Invalid JVC_CLIENT_IP_HEADER.");
const publicOrigin = parseOptionalConfiguredOrigin(
  "JVC_PUBLIC_ORIGIN",
  process.env.JVC_PUBLIC_ORIGIN,
);
const corsOrigins = parseConfiguredOrigins(
  "JVC_CORS_ORIGINS",
  process.env.JVC_CORS_ORIGINS,
);
const acceptedHosts = acceptedHostNames(
  publicOrigin,
  parseAllowedHosts(process.env.JVC_ALLOWED_HOSTS),
);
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
  listenHost,
  publicOrigin,
  trustedProxies,
);
if (identityAvailable && String(process.env.JVC_AI_ENABLED) === "enabled") {
  if (!process.env.JVC_AI_KEY_FILE)
    throw new Error(
      "JVC_AI_KEY_FILE is required when AI assistance is enabled.",
    );
  providerConfig(
    process.env as Record<string, string | undefined>,
    async () => "",
  );
}
const semanticProfile = process.env.JVC_SEMANTIC_PROFILE;
const rawSemanticRoute = process.env.JVC_SEMANTIC_ROUTE;
if (rawSemanticRoute !== undefined && !isEmbeddingRoute(rawSemanticRoute))
  throw new Error(
    "JVC_SEMANTIC_ROUTE must be nebius, siliconflow/fp8, or deepinfra/us.",
  );
const semanticRoute: EmbeddingRoute | undefined = rawSemanticRoute;
if (semanticRoute !== undefined && !semanticProfile)
  throw new Error("JVC_SEMANTIC_ROUTE requires JVC_SEMANTIC_PROFILE.");
if (semanticProfile && !/^sha256:[a-f0-9]{64}$/.test(semanticProfile))
  throw new Error("JVC_SEMANTIC_PROFILE must name a complete profile hash.");
const vectorLimits = semanticProfile ? semanticVectorLimits() : undefined;

interface InitializedHost extends LifecycleService {
  service: DictionaryService;
  coordinator: SqliteCoordinator;
  assistanceBudget: SqliteAssistanceBudgetStore | undefined;
  evaluationRuntime: NodeEvaluationRuntime;
  vectors: SqliteVectorStore | undefined;
  scanner: NodeVectorScanner | undefined;
  patternScanner: NodePatternScanner;
  release: () => Promise<void>;
}

async function initializeService(
  release: () => Promise<void>,
  policy: PolicyHost,
): Promise<InitializedHost> {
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
      snapshotLimit,
    );
    await eventLoopTurn();
    // Rows of an older core version go before any other use of the directory.
    await coordinator.ensureDerivedFormat();
    await coordinator.discardAbandonedVerifiedRecordStages();
    const objects = new FileObjectStore(join(directory, "objects"));
    const parts = new FilePartStore(join(directory, "package-parts"));
    const loadedView = await readLoadedView(directory);
    await removeRefusedBodies(
      directory,
      coordinator,
      objects,
      policy.current().refusedBodies,
      [process.env.JVC_VIEW, loadedView?.view],
    );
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
    if (semanticProfile) {
      const path = join(directory, "semantic-vectors.sqlite");
      try {
        vectors = new SqliteVectorStore(path, vectorLimits);
      } catch (error) {
        if (error instanceof UnsupportedVectorStoreError) {
          console.warn(
            JSON.stringify({
              event: "semantic_index_unavailable",
              message: error.message,
            }),
          );
        } else throw error;
      }
      if (vectors) {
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
      writeRates,
      storageQuotaBytes,
      writePolicy: () => policy.current(),
      policyUrl,
      sourceUrl,
      publicOrigin,
      corsOrigins,
    });
    // Each turn lets the event loop handle a stop signal that arrived in a
    // long step.
    await eventLoopTurn();
    await service.initialize();
    await eventLoopTurn();
    if (process.env.JVC_SEMANTIC_INDEXING === "enabled")
      service.startSemanticIndexing();
    await eventLoopTurn();
    // A replacement during a long initialization applies before the first write.
    await policy.refresh();
    return {
      fetch: (request, network) => service.fetch(request, network),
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
    policy.close();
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

// A first start can leave a file or a schema without any accepted records.
function hasRecords(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='events'").get() &&
      db.prepare("SELECT 1 FROM events LIMIT 1").get();
  } finally {
    db.close();
  }
}

// Step 2: Take the data directory lock.
const requireDictionary = publicOrigin && process.env.JVC_ALLOW_EMPTY !== "enabled";
const coordinatorPath = join(directory, "coordinator.sqlite");
function refuseEmpty(): never {
  throw new Error(
    `No dictionary records in ${directory}. Correct JVC_DATA_DIR or set JVC_ALLOW_EMPTY=enabled to start a new empty dictionary.`,
  );
}
if (requireDictionary && !existsSync(coordinatorPath)) refuseEmpty();
await durableDirectory(directory);
// SQLite reads this once, at the first open. A rewrite of a database then needs
// its space on the data disk and not in a small temporary folder.
process.env.SQLITE_TMPDIR ??= directory;
const release = await lockDataDirectory(directory, "node-server");

// Step 3: Listen and log the listening event before initializing the service.
let resolveHost!: (host: InitializedHost) => void;
let rejectHost!: (error: unknown) => void;
const hostPromise = new Promise<InitializedHost>((res, rej) => {
  resolveHost = res;
  rejectHost = rej;
});
const lifecycle = createLifecycleServer({
  assetsDir: assets,
  acceptedHosts,
  clientIpHeader,
  trustedProxies,
  proxyDiagnostic: process.env.JVC_PROXY_DIAGNOSTIC === "enabled",
  publicOrigin,
  corsOrigins,
  servicePromise: hostPromise,
  startedAtMs: startupStartedAt,
});
lifecycleState = () => lifecycle.state();

try {
  if (requireDictionary && !hasRecords(coordinatorPath)) refuseEmpty();
  await lifecycle.listen(listenPort, listenHost, directory);
} catch (error) {
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.off(signal, handleSignal);
  await release();
  throw error;
}

// Steps 4 & 5: Initialize the service and transition to ready or startup_failed.
// A bad first policy load keeps the process alive and unready until it is fixed.
const policy = watchLocalPolicy(join(directory, POLICY_FILE));
void (async () => {
  await policy.firstLoad();
  return initializeService(release, policy);
})().then(resolveHost, rejectHost);
const outcome = await lifecycle.settled;

if (outcome.status === "failed") {
  policy.close();
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.off(signal, handleSignal);
  process.exitCode = 1;
} else {
  const {
    service,
    coordinator,
    assistanceBudget,
    evaluationRuntime,
    vectors,
    scanner,
    patternScanner,
  } = outcome.service;
  let closing: Promise<void> | undefined;
  const closeService = (): Promise<void> =>
    (closing ??= shutdownHost({
      activeRequests: lifecycle.activeRequests,
      stopAccepting: () => {
        evaluationRuntime.stopRanking();
        return lifecycle.stopAccepting();
      },
      closeConnections: () => lifecycle.closeConnections(),
      flush: () => service.flushMaterialization(),
      prepareEvaluationShutdown: async () => {
        await service.stopSemanticIndexing();
        await service.prepareEvaluationShutdown();
      },
      stopEvaluation: () => evaluationRuntime.close(),
      closeStorage: async () => {
        policy.close();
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
  closeReadyService = closeService;
  lifecycle.server.once("error", async (error) => {
    console.error(String(error));
    try {
      await closeService();
    } catch (failure) {
      console.error(String(failure));
    }
    process.exitCode = 1;
  });
}
