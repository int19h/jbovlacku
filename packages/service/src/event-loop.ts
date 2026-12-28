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

/** A slice of sliced work holds the main thread for about this long. */
export const SLICE_MS = 8;

/**
 * The elapsed budget of one job after an accepted write. Every stage of the job
 * shares it, so many short stages cannot add up to a long hold. Work that spans
 * a turn needs immutable inputs, because reads and writes run in that turn.
 */
export class Slices {
  private end = performance.now() + SLICE_MS;
  /** `check` runs after each turn. It throws when the job has lost its purpose. */
  constructor(private check?: () => void) {}
  /** Gives the event loop a turn if the current slice is over. */
  async pause(): Promise<void> {
    if (!this.over()) return;
    await eventLoopTurn();
    this.check?.();
    this.end = performance.now() + SLICE_MS;
  }
  /** A promise costs more than the clock, so a loop asks this first. */
  over(): boolean {
    return performance.now() >= this.end;
  }
  async run<T>(work: Parts<T>): Promise<T> {
    for (;;) {
      const part = work.next();
      if (part.done) return part.value;
      if (this.over()) await this.pause();
    }
  }
}
