/** A page listener can fail after a change commits. Other listeners still get their turn. */
export function notifyListener<T extends unknown[]>(
  listener: (...args: T) => unknown,
  ...args: T
): void {
  try {
    void Promise.resolve(listener(...args)).catch(() => {});
  } catch {
    // A synchronous drawing error has the same effect as a rejected promise.
  }
}
