import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  canonicalPeerAddress,
  isAbortError,
  nodeClientNetwork,
} from "../../../packages/service/src/inference.ts";
import {
  headerString,
  ifNoneMatchMatches,
  isHealthProbe,
  parseHostHeader,
  parseRequestTarget,
  pathnameHasEncodedSlash,
  proxyDiagnosticHeaders,
  requestUrlBase,
  staticEtag,
} from "./host.ts";
import { sendResponseBody } from "./response.ts";
import { BROWSER_HEADERS } from "./security.ts";

export type ServerLifecycleState = "starting" | "ready" | "stopping";

export interface LifecycleService {
  service?: { stopAssistance(): Promise<void> };
  fetch(request: Request, network?: string): Promise<Response>;
}

export interface LifecycleServerOptions<
  T extends LifecycleService = LifecycleService,
> {
  assetsDir: string;
  /** The host names that the server answers for. The `listening` line shows them. */
  acceptedHosts: readonly string[];
  clientIpHeader: string;
  trustedProxies: string[];
  proxyDiagnostic?: boolean;
  publicOrigin?: string;
  corsOrigins: string[];
  servicePromise: Promise<T>;
  startedAtMs?: number;
  /** Elapsed-time source for the hourly proxy warning. */
  now?: () => number;
  /** Time to receive complete headers. The contract is 15 s. */
  headersTimeoutMs?: number;
  /** Time to receive the whole request, from its start. The contract is 60 s. */
  requestTimeoutMs?: number;
  onStartupFailed?: (error: unknown) => void;
  log?: (line: string) => void;
  logError?: (line: string) => void;
}

export type LifecycleOutcome<T> =
  | { status: "ready"; service: T }
  | { status: "failed"; error: unknown };

export interface LifecycleServer<
  T extends LifecycleService = LifecycleService,
> {
  server: Server;
  activeRequests: Set<Promise<void>>;
  state(): ServerLifecycleState;
  settled: Promise<LifecycleOutcome<T>>;
  listen(port: number, host: string, dataDirectory?: string): Promise<number>;
  stopAccepting(): Promise<void>;
  closeConnections(): void;
}

const MIME: Record<string, string> = {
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

const STARTING_BODY = JSON.stringify({
  code: "starting",
  message: "The server is starting. Try again soon.",
  event: null,
  field: null,
});

const ORIGIN_BODY = JSON.stringify({
  code: "origin",
  message: "Origin is not permitted.",
  event: null,
  field: null,
});

export function createLifecycleServer<
  T extends LifecycleService = LifecycleService,
>(options: LifecycleServerOptions<T>): LifecycleServer<T> {
  const assets = resolve(options.assetsDir);
  const startedAt = options.startedAtMs ?? performance.now();
  const log = options.log ?? ((line: string) => console.log(line));
  const logError = options.logError ?? ((line: string) => console.error(line));
  const acceptedHosts = new Set(options.acceptedHosts);
  const activeRequests = new Set<Promise<void>>();
  let proxyDiagnosticCount = 0;
  let lastClientAddressWarning: number | undefined;
  // Elapsed time, so a wall-clock step cannot hold or repeat the warning.
  const now = options.now ?? (() => performance.now());
  let currentState: ServerLifecycleState = "starting";
  const state = (): ServerLifecycleState => currentState;
  let readyService: T | undefined;
  let stopAcceptingPromise: Promise<void> | undefined;

  /** Answers an API request that passed the checks of host and target. */
  const answerWhileStarting = (
    incoming: IncomingMessage,
    outgoing: ServerResponse,
    url: URL,
  ): void => {
    const origin = incoming.headers.origin;
    const listed = origin !== undefined && options.corsOrigins.includes(origin);
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(listed
        ? {
            "access-control-allow-origin": origin,
            "access-control-expose-headers": "Retry-After",
            vary: "Origin",
          }
        : {}),
    };
    if (incoming.method === "GET" && url.pathname === "/api/health/live") {
      incoming.resume();
      const permitted =
        !origin ||
        listed ||
        origin === url.origin ||
        origin === options.publicOrigin;
      outgoing.writeHead(permitted ? 200 : 403, headers);
      outgoing.end(permitted ? '{"status":"live"}' : ORIGIN_BODY);
      return;
    }
    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
    if (hasBody) incoming.pause();
    else incoming.resume();
    outgoing.writeHead(503, {
      ...headers,
      "retry-after": "5",
      ...(hasBody ? { connection: "close" } : {}),
    });
    outgoing.end(STARTING_BODY, () => {
      if (hasBody) incoming.destroy();
    });
  };

  const server = createServer((incoming, outgoing) => {
    outgoing.setHeader("x-content-type-options", "nosniff");
    outgoing.once("finish", () => {
      if (currentState === "stopping") server.closeIdleConnections();
    });
    const handled = (async () => {
      if (currentState === "stopping") {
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
        if (!healthProbe && !acceptedHosts.has(parsedHost.hostname)) {
          incoming.resume();
          outgoing.writeHead(421, {
            "content-type": "text/plain; charset=utf-8",
          });
          outgoing.end("This server does not answer for this host name.");
          return;
        }
        const base = requestUrlBase(parsedHost, options.publicOrigin);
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
        const forwardedHeader = headerString(
          incoming.headers[options.clientIpHeader],
        );
        const clientNetwork = nodeClientNetwork(
          remoteAddress,
          forwardedHeader,
          options.trustedProxies,
        );
        if (
          !healthProbe &&
          options.proxyDiagnostic &&
          proxyDiagnosticCount < 5
        ) {
          proxyDiagnosticCount++;
          log(
            JSON.stringify({
              event: "proxy_diagnostic",
              peer: canonicalPeerAddress(remoteAddress),
              headers: proxyDiagnosticHeaders(
                incoming.headers,
                options.clientIpHeader,
              ),
              client_network: clientNetwork,
            }),
          );
        }
        if (
          !healthProbe &&
          options.trustedProxies.length > 0 &&
          clientNetwork === ""
        ) {
          // Once an hour while it happens, on the next qualifying request.
          const at = now();
          if (
            lastClientAddressWarning === undefined ||
            at - lastClientAddressWarning >= 3_600_000
          ) {
            lastClientAddressWarning = at;
            log(JSON.stringify({ event: "client_address_missing" }));
          }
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
          // An encoded slash never names a file. The answer is the app.
          const encodedSlash = pathnameHasEncodedSlash(url.pathname);
          let path = encodedSlash
            ? join(assets, "index.html")
            : resolve(assets, `.${decodedPathname}`);
          if (
            !encodedSlash &&
            !path.startsWith(assets + "/") &&
            path !== assets
          ) {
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
              outgoing.end(
                incoming.method === "HEAD" ? undefined : "Not found.",
              );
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
          const contentType = MIME[extname(path)] ?? "application/octet-stream";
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
        if (currentState === "starting" || !readyService) {
          answerWhileStarting(incoming, outgoing, url);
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
        const response = await readyService.fetch(
          new Request(url, init),
          clientNetwork,
        );
        if (abandoned || state() === "stopping")
          response.headers.set("connection", "close");
        outgoing.writeHead(
          response.status,
          Object.fromEntries(response.headers),
        );
        if (response.body) await sendResponseBody(response.body, outgoing);
        outgoing.end(() => {
          if (abandoned) incoming.destroy();
        });
      } catch (error) {
        if (isAbortError(cancellation.signal, error)) {
          outgoing.end();
          return;
        }
        logError(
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
        logError(String(error));
      },
    );
  });

  // Both timers cover receiving the request only. Node ends them at complete
  // receipt, so a slow answer never cancels an operation already in progress.
  // Node checks them on an interval, so it must be short enough to hold the
  // documented cutoffs within a second. The instance type omits that option.
  server.headersTimeout = options.headersTimeoutMs ?? 15_000;
  server.requestTimeout = options.requestTimeoutMs ?? 60_000;
  (
    server as unknown as { connectionsCheckingInterval: number }
  ).connectionsCheckingInterval = 1_000;

  const stopAccepting = (): Promise<void> => {
    currentState = "stopping";
    return (stopAcceptingPromise ??= (async () => {
      const assistanceStopped = readyService?.service?.stopAssistance();
      const closed = server.listening
        ? new Promise<void>((resolveClose) => server.close(() => resolveClose()))
        : undefined;
      server.closeIdleConnections?.();
      await Promise.all([closed, assistanceStopped]);
    })());
  };

  const closeConnections = () => {
    server.closeAllConnections?.();
  };

  const settled: Promise<LifecycleOutcome<T>> = options.servicePromise.then(
    (resolved) => {
      if (currentState === "starting") {
        readyService = resolved;
        currentState = "ready";
        log(
          JSON.stringify({
            event: "ready",
            startup_ms: Math.round(performance.now() - startedAt),
          }),
        );
      }
      return { status: "ready" as const, service: resolved };
    },
    async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      logError(JSON.stringify({ event: "startup_failed", message }));
      currentState = "stopping";
      closeConnections();
      await stopAccepting();
      options.onStartupFailed?.(error);
      return { status: "failed" as const, error };
    },
  );

  const listen = (
    port: number,
    host: string,
    dataDirectory?: string,
  ): Promise<number> =>
    new Promise<number>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        rejectListen(err);
      };
      server.once("error", onError);
      server.listen(port, host, () => {
        server.off?.("error", onError);
        const addr = server.address();
        log(
          JSON.stringify({
            event: "listening",
            address: addr,
            ...(dataDirectory !== undefined ? { data: dataDirectory } : {}),
            hosts: options.acceptedHosts,
          }),
        );
        const boundPort =
          typeof addr === "object" && addr !== null ? addr.port : port;
        resolveListen(boundPort);
      });
    });

  return {
    server,
    activeRequests,
    state,
    settled,
    listen,
    stopAccepting,
    closeConnections,
  };
}
