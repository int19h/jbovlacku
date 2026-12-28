import type { TestContext } from "node:test";

/** Holds embedding request timeout timers during admission and starts each limit when fetch runs. */
export function startTimeoutOnFetch(t: TestContext, limitMs: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  type HeldTimer = {
    start: () => void;
    cancel: () => void;
  };
  const waiting: HeldTimer[] = [];
  const handles = new WeakMap<object, HeldTimer>();
  t.mock.method(globalThis, "setTimeout", ((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms === limitMs) {
      let timer: ReturnType<typeof realSetTimeout> | undefined;
      let canceled = false;
      const held: HeldTimer = {
        start() {
          if (!canceled && !timer)
            timer = realSetTimeout(() => callback(...args), limitMs);
        },
        cancel() {
          canceled = true;
          if (timer) realClearTimeout(timer);
        },
      };
      const token = {
        unref() {
          return this;
        },
        ref() {
          return this;
        },
      };
      handles.set(token, held);
      waiting.push(held);
      return token as unknown as ReturnType<typeof realSetTimeout>;
    }
    return realSetTimeout(callback, ms, ...args);
  }) as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((
    id?: ReturnType<typeof realSetTimeout>,
  ) => {
    const held =
      id && (typeof id === "object" || typeof id === "function")
        ? handles.get(id)
        : undefined;
    if (held) held.cancel();
    else realClearTimeout(id);
  }) as typeof clearTimeout);
  t.after(() => {
    for (const held of waiting) held.cancel();
  });
  return {
    realSetTimeout,
    begin() {
      while (waiting.length) waiting.shift()!.start();
    },
  };
}
