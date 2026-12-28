import { wordId } from "../../../../packages/core/src/browser.ts";

/**
 * Path of a word. A browser drops "." and ".." as dot segments, and the word
 * page treats an id-shaped path as a word id, so those spellings use their
 * own word id. Every other spelling stays in the path as given.
 */
export function wordLink(spelling: string, language?: string): string {
  const key =
    spelling === "." ||
    spelling === ".." ||
    /^jvw1:[0-9a-f]{64}$/.test(spelling)
      ? wordId({ language: "jbo", spelling })
      : spelling;
  return `/word/${encodeURIComponent(key)}${language ? `?lang=${encodeURIComponent(language)}` : ""}`;
}
