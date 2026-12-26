/** Checks on values thrown by the shared core. */

/** The reason in a thrown value, for the end of a sentence. The core throws JSON with a message. */
export function coreErrorText(error: unknown): string {
  let reason = error instanceof Error ? error.message : String(error);
  try {
    const { message } = JSON.parse(reason) as { message?: unknown };
    if (typeof message === "string") reason = message;
  } catch {
    // The value already holds plain text.
  }
  return reason.replace(/\.$/u, "");
}

/**
 * True when a thrown value is the core's spelling refusal: a string that
 * parses to an object whose `code` is `"spelling"`. Anything else — another
 * core error, an `Error`, a runtime crash — is not a spelling refusal.
 */
export function isSpellingRefusal(error: unknown): boolean {
  if (typeof error !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(error);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      (parsed as { code?: unknown }).code === "spelling"
    );
  } catch {
    return false;
  }
}

/**
 * Runs a core lookup. A spelling refusal becomes null. Every other thrown
 * value is rethrown, so real failures keep their own reporting.
 */
export function nullOnSpellingRefusal<T>(lookup: () => T): T | null {
  try {
    return lookup();
  } catch (error) {
    if (isSpellingRefusal(error)) return null;
    throw error;
  }
}
