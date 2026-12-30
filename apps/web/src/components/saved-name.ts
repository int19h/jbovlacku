/**
 * Names in places where a request for a name reveals a private choice. The
 * browser saves the name with the choice, and shows that name or the
 * fingerprint. Nothing here reads a profile, so no code path sends a request.
 */
import { el, link, text } from "../lib/dom.ts";
import { fingerprintText, shortIdentity } from "../lib/format.ts";
import type { Overlay, SavedName } from "../data/store.ts";

/** The profile editor has the same limit. */
const LENGTH = 80;
/** The name on screen as a private choice keeps it. */
export function nameToSave(name: string | null): { saved_name?: SavedName } {
  const kept = [...(name ?? "").trim()].slice(0, LENGTH).join("");
  return kept
    ? { saved_name: { name: kept, at: new Date().toISOString() } }
    : {};
}
/** The saved name of a private choice, or null when it has no valid one. */
export function savedName(entry: { saved_name?: unknown }): SavedName | null {
  const saved = entry.saved_name as { name?: unknown; at?: unknown } | null;
  if (typeof saved?.name !== "string" || typeof saved.at !== "string")
    return null;
  const length = [...saved.name.trim()].length;
  return length && length <= LENGTH && !Number.isNaN(Date.parse(saved.at))
    ? { name: saved.name, at: saved.at }
    : null;
}
/** The newest saved name for each key that a private choice names. */
export function savedNames(overlay: Overlay | null): Map<string, SavedName> {
  const names = new Map<string, SavedName>();
  for (const [identity, entry] of [
    ...(overlay?.trust ?? []).map((rule) => [rule.subject, rule] as const),
    ...(overlay?.blocked ?? []).map(
      (block) => [block.identity, block] as const,
    ),
  ]) {
    const saved = savedName(entry);
    const other = names.get(identity);
    if (saved && !(other && Date.parse(other.at) >= Date.parse(saved.at)))
      names.set(identity, saved);
  }
  return names;
}
/** The local date of the save, as YYYY-MM-DD. */
export function savedDate({ at }: SavedName): string {
  const date = new Date(at);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}
/** A link to an identity page: "you", the saved name, or the fingerprint. */
export function savedIdentityLink(
  identity: string,
  self: string | null,
  saved: SavedName | null | undefined,
): HTMLAnchorElement {
  const short = shortIdentity(identity);
  const isSelf = identity === self;
  const anchor = link(
    el("bdi", { text: isSelf ? "you" : (saved?.name ?? short) }),
    `/identity/${encodeURIComponent(identity)}`,
    // Each link has the class, because a redraw can add a name to it later.
    {
      class: isSelf
        ? "identity-link saved-name reader-you"
        : "identity-link saved-name",
      title: fingerprintText(identity),
      ...(isSelf ? { "aria-label": "You, the current reader" } : {}),
    },
  );
  // A saved name never appears without the fingerprint. Each has a box of its
  // own, because a name can end with marks that turn the text after it around.
  if (!isSelf && saved) anchor.append(text(` (${short})`));
  return anchor;
}
