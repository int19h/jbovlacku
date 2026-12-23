export type Route = (url: URL) => unknown;
/** Serves JSON routes through a mocked fetch. Unknown paths answer 404. */
export function serve(routes: Record<string, Route>, accepted = true) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(
      String(input instanceof Request ? input.url : input),
      location.origin,
    );
    const key = Object.keys(routes).find((prefix) =>
      url.pathname.startsWith(prefix),
    );
    if (!key)
      return new Response(
        JSON.stringify({ code: "missing", message: "No route." }),
        {
          status: 404,
          headers: { "content-type": "application/json" },
        },
      );
    const body = routes[key](url);
    if (body instanceof Response) return body;
    if (
      accepted &&
      url.searchParams.get("accepted") === "1" &&
      body &&
      typeof body === "object" &&
      "items" in body
    )
      (body as Record<string, unknown>).history = "accepted";
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}
