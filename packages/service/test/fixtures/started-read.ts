/** Repeats a read while the server starts, and returns its first other answer. */
export async function startedRead(
  read: () => Promise<Response>,
): Promise<Response> {
  const deadline = performance.now() + 60_000;
  for (;;) {
    const response = await read();
    if (
      response.status !== 503 ||
      (await response.clone().json()).code !== "starting"
    )
      return response;
    if (performance.now() >= deadline)
      throw new Error("The server did not finish its first evaluation.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
