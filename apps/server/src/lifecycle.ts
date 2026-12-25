import { createServer, type Server } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { nodeClientNetwork } from "../../../packages/service/src/inference.ts";
import { sendResponseBody } from "./response.ts";
import { BROWSER_HEADERS } from "./security.ts";

export type ServerLifecycleState = "starting" | "ready" | "stopping";

export interface LifecycleService {
  fetch(request: Request, network?: string): Promise<Response>;
}

export interface LifecycleServerOptions<
  T extends LifecycleService = LifecycleService,
> {
  assetsDir: string;
  clientIpHeader: string;
  trustedProxies: string[];
  publicOrigin?: string;
  corsOrigins: string[];
  servicePromise: Promise<T>;
  startedAtMs?: number;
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
  const activeRequests = new Set<Promise<void>>();
  let currentState: ServerLifecycleState = "starting";
  const getState = (): ServerLifecycleState => currentState;
  let readyService: T | undefined;
  let stopAcceptingPromise: Promise<void> | undefined;

  const server = createServer((incoming, outgoing) => {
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
      try {
        const url = new URL(
          incoming.url ?? "/",
          `http://${incoming.headers.host ?? "localhost"}`,
        );
        if (!url.pathname.startsWith("/api/")) {
          for (const [name, value] of Object.entries(BROWSER_HEADERS))
            outgoing.setHeader(name, value);
          let path = resolve(assets, `.${decodeURIComponent(url.pathname)}`);
          if (!path.startsWith(assets + "/") && path !== assets) {
            outgoing.writeHead(403);
            outgoing.end();
            return;
          }
          try {
            if ((await stat(path)).isDirectory())
              path = join(path, "index.html");
          } catch {
            path = join(assets, "index.html");
          }
          try {
            const bytes = await readFile(path);
            outgoing.writeHead(200, {
              "content-type": MIME[extname(path)] ?? "application/octet-stream",
            });
            outgoing.end(bytes);
          } catch {
            outgoing.writeHead(404);
            outgoing.end("Browser assets are not built.");
          }
          return;
        }

        if (currentState === "starting" || !readyService) {
          const origin =
            typeof incoming.headers.origin === "string"
              ? incoming.headers.origin
              : undefined;
          const corsHeaders: Record<string, string> =
            origin && options.corsOrigins.includes(origin)
              ? {
                  "access-control-allow-origin": origin,
                  vary: "Origin",
                }
              : {};
          if (
            incoming.method === "GET" &&
            url.pathname === "/api/health/live"
          ) {
            incoming.resume();
            if (
              origin &&
              origin !== url.origin &&
              origin !== options.publicOrigin &&
              !options.corsOrigins.includes(origin)
            ) {
              outgoing.writeHead(403, {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
              });
              outgoing.end(ORIGIN_BODY);
              return;
            }
            outgoing.writeHead(200, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              ...corsHeaders,
            });
            outgoing.end('{"status":"live"}');
            return;
          }
          const hasBody =
            incoming.method !== "GET" && incoming.method !== "HEAD";
          if (hasBody) incoming.pause();
          else incoming.resume();
          outgoing.writeHead(503, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "retry-after": "5",
            ...corsHeaders,
            ...(hasBody ? { connection: "close" } : {}),
          });
          outgoing.end(STARTING_BODY, () => {
            if (hasBody) incoming.destroy();
          });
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
        };
        const cancellation = new AbortController();
        init.signal = cancellation.signal;
        outgoing.once("close", () => {
          if (!outgoing.writableFinished) cancellation.abort();
        });
        let abandoned = false;
        if (incoming.method !== "GET" && incoming.method !== "HEAD") {
          const source = (
            Readable.toWeb(incoming, {
              strategy: { highWaterMark: 65536, size: (chunk) => chunk.length },
            }) as ReadableStream<Uint8Array>
          ).getReader();
          init.body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              const value = await source.read();
              if (abandoned) return;
              if (value.done) controller.close();
              else controller.enqueue(value.value);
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
          nodeClientNetwork(
            incoming.socket.remoteAddress ?? "",
            headers.get(options.clientIpHeader),
            options.trustedProxies,
          ),
        );
        if (abandoned || getState() === "stopping")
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

  const stopAccepting = (): Promise<void> => {
    currentState = "stopping";
    return (stopAcceptingPromise ??= (async () => {
      if (!server.listening) return;
      const closed = new Promise<void>((resolveClose) =>
        server.close(() => resolveClose()),
      );
      server.closeIdleConnections?.();
      await closed;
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
    state: () => currentState,
    settled,
    listen,
    stopAccepting,
    closeConnections,
  };
}
