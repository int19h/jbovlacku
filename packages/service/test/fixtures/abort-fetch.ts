/** Rejects with the signal reason when the request signal aborts, or at once when it is already aborted. */
export function rejectOnAbort(
  signal: AbortSignal | null | undefined,
  onAbort?: () => void,
): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (!signal) {
      reject(new Error("Expected an AbortSignal on the mocked request."));
      return;
    }
    const abort = () => {
      onAbort?.();
      reject(signal.reason);
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
