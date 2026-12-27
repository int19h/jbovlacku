/** Wait until `ready` is true. The time limit only stops a hang. */
export async function waitFor(
  ready: () => boolean | Promise<boolean>,
  what: string,
  limitMs = 15_000,
): Promise<void> {
  const start = performance.now();
  for (;;) {
    if (await ready()) return;
    if (performance.now() - start >= limitMs)
      throw new Error(`Timed out after ${limitMs} ms. ${what}`);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}
