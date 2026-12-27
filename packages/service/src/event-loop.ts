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

/** Work in parts. It yields before each part, so that a caller can give a turn. */
export type Parts<T> = Generator<void, T, void>;

/** How many records one part covers. */
export const PART_SIZE = 1024;

export function runThrough<T>(work: Parts<T>): T {
  for (;;) {
    const part = work.next();
    if (part.done) return part.value;
  }
}

export async function runWithTurns<T>(work: Parts<T>): Promise<T> {
  for (;;) {
    const part = work.next();
    await eventLoopTurn();
    if (part.done) return part.value;
  }
}
