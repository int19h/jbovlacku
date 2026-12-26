/**
 * Gives the event loop one complete turn. A step that holds the main thread
 * delays a stop signal, and awaited work that needs no I/O continues without a
 * turn. The first callback can run before the loop polls for the signal, so
 * one `setImmediate` is not enough.
 */
export async function eventLoopTurn(): Promise<void> {
  for (let i = 0; i < 2; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
}
