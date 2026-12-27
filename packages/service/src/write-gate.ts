/** The local write policy that the host reads from the data directory. */
export interface WritePolicy {
  writes: "open" | "stopped";
  refusedKeys: ReadonlySet<string>;
}

export const OPEN_WRITE_POLICY: WritePolicy = {
  writes: "open",
  refusedKeys: new Set(),
};

/** One active admission and this many waiting places, across the write routes. */
const WAITING_PLACES = 64;

/**
 * The single place for HTTP dictionary writes. It stands before the object
 * writes, so a refused request stores nothing. Reading an upload and waiting
 * for evaluation happen outside it.
 */
export class WriteQueue {
  private active = false;
  private waiters: ((release: () => void) => void)[] = [];

  /** A release function, or null when the waiting places are full. */
  enter(): Promise<(() => void) | null> {
    if (!this.active) {
      this.active = true;
      return Promise.resolve(this.release());
    }
    if (this.waiters.length >= WAITING_PLACES) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private release(): () => void {
    return () => {
      const next = this.waiters.shift();
      if (next) next(this.release());
      else this.active = false;
    };
  }
}
