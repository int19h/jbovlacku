/** Typed web addresses. The signed form follows the ASCII grammar of the core. */
import { isHttpsAddress, utf8 } from "../../../../packages/core/src/browser.ts";

/** Every other character and every `%` without two hex digits needs an escape. */
const OUTSIDE = /%(?![0-9A-Fa-f]{2})|[^A-Za-z0-9\-._~!$&'()*+,;=:@/?%]/gu;
const escape = (part: string) =>
  part.replace(OUTSIDE, (character) =>
    Array.from(
      utf8(character),
      (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    ).join(""),
  );

/** Remove only characters that URL parsing ignores before reading the address. */
export const urlTarget = (value: string) =>
  value
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/gu, "")
    .replace(/[\t\n\r]/gu, "");
/**
 * The address to sign for typed text, or null if there is none. Text that the
 * core accepts stays as typed. The browser URL parser reads the rest, and each
 * character outside the grammar becomes its UTF-8 percent escape. Credentials
 * are refused, not removed. The caller shows the result.
 *
 * Edge White_Space is trimmed before conversion, so a pasted U+00A0 or U+0085
 * disappears. U+FEFF is not White_Space and stays. A valid address keeps its
 * exact text, so a typed `%C2%A0` stays. The URL text is never composed.
 */
export function signedAddress(typed: string): string | null {
  if (isHttpsAddress(typed)) return typed;
  const text = urlTarget(typed).replace(
    /^\p{White_Space}+|\p{White_Space}+$/gu,
    "",
  );
  if (isHttpsAddress(text)) return text;
  const authority = /^https:[/\\]*([^/\\?#]*)/i.exec(text)?.[1];
  if (authority === undefined || authority.includes("@")) return null;
  if (/\p{Cs}/u.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const rest = url.href.slice(url.origin.length);
  const hash = rest.includes("#") ? rest.indexOf("#") : rest.length;
  const address =
    url.origin +
    escape(rest.slice(0, hash)) +
    rest.slice(hash, hash + 1) +
    escape(rest.slice(hash + 1));
  return isHttpsAddress(address) ? address : null;
}

export const ADDRESS_RULE =
  "It must start with https:// and name a host. It cannot hold a user name or password.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
/** A copy of a body or rich text with each link and source address in its signed form. */
export function signedAddresses<T>(value: T): T {
  if (Array.isArray(value)) return value.map(signedAddresses) as T;
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "url" && typeof entry === "string"
        ? (signedAddress(entry) ?? entry)
        : signedAddresses(entry),
    ]),
  ) as T;
}
/** Each distinct link, source, identifier, and type tag address of a body, in order. */
export function webAddresses(value: unknown): string[] {
  const found = new Set<string>();
  const visit = (entry: unknown) => {
    if (Array.isArray(entry)) entry.forEach(visit);
    else if (isRecord(entry))
      for (const [key, field] of Object.entries(entry)) {
        if (
          typeof field === "string" &&
          (key === "url" || (key === "id" && /^https:/i.test(field)))
        )
          found.add(field);
        else if (key === "tags" && Array.isArray(field))
          for (const tag of field) {
            if (typeof tag === "string" && /^https:/i.test(tag)) found.add(tag);
          }
        else visit(field);
      }
  };
  visit(value);
  return [...found];
}
/** The addresses that have no signed form. */
export const refusedAddresses = (value: unknown): string[] =>
  webAddresses(value).filter((address) => signedAddress(address) === null);
