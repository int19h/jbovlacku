/**
 * The version 2 overlay that local ranking gives to the shared core, and the
 * canonical digests of an overlay and of the site view's null overlay.
 */
import {
  canonicalize,
  contentHash,
  utf8,
} from "../../../../packages/core/src/browser.ts";
import type { Overlay } from "./store.ts";
import type { TrustScope } from "../model/types.ts";

/** What the effective overlay needs from the session: the current identity, or null when anonymous. */
export interface OverlayContext {
  identity: string | null;
  /** Accepted continuity from this calculation snapshot only. */
  actors?: Record<string, string>;
}
/**
 * The effective input of one personal calculation: a version 2 overlay. It
 * has the six version 1 fields and `public_shun_issuer`. The core resolves
 * that issuer's effective public shuns into personal blocks, with scope,
 * continuity, clear, and conflict rules, so this client derives none.
 * Saved private preferences stay version 1. Nothing here is stored.
 */
export interface EffectiveOverlay extends Omit<Overlay, "version"> {
  version: 2;
  public_shun_issuer: string | null;
}
/** The digest of canonical JSON null: the overlay digest of the site view. */
export const nullOverlayDigest = () => contentHash(utf8("null"));
function sortedUnique<T>(items: T[], key: (item: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) byKey.set(key(item), item);
  return [...byKey.values()]
    .map((item) => ({ item, bytes: canonicalize(utf8(JSON.stringify(item))) }))
    .sort((a, b) => (a.bytes < b.bytes ? -1 : a.bytes > b.bytes ? 1 : 0))
    .map((entry) => entry.item);
}
/**
 * The overlay as the core expects it for a personal calculation. The current
 * identity becomes a root with q=1 only when its snapshot continuity group has
 * no view allocation or private root change. It is the `public_shun_issuer`
 * whose effective public shuns the core turns into personal blocks. An anonymous session names no issuer. Private
 * blocks are copied as saved. No public shun is derived here.
 */
export function effectiveOverlay(
  overlay: Overlay,
  baseView: string,
  context: OverlayContext,
  viewRoots: string[],
): EffectiveOverlay {
  const rootChanges = overlay.root_changes.map((r) => ({
    identity: r.identity,
    q: r.q,
  }));
  const { identity } = context;
  const actor = (key: string) => context.actors?.[key] ?? key;
  if (
    identity &&
    !viewRoots.some((root) => actor(root) === actor(identity)) &&
    !rootChanges.some((r) => actor(r.identity) === actor(identity))
  )
    rootChanges.push({ identity, q: { numerator: 1, denominator: 1 } });
  const blocked = overlay.blocked.map((entry) => ({
    identity: entry.identity,
    scope: entry.scope,
  }));
  const scopeKey = (scope: TrustScope) =>
    `${scope.kind}|${scope.word}|${scope.language}`;
  return {
    version: 2,
    public_shun_issuer: /^ed25519:/.test(identity ?? "") ? identity : null,
    base_view: baseView,
    root_changes: sortedUnique(rootChanges, (r) => r.identity),
    trust: sortedUnique(
      overlay.trust
        .filter(
          (rule) =>
            /^ed25519:/.test(rule.issuer) &&
            identity !== null &&
            actor(rule.issuer) === actor(identity),
        )
        .map((rule) => ({
          issuer: rule.issuer,
          subject: rule.subject,
          scope: rule.scope,
          value: rule.value,
          weight: rule.value === "heed" ? rule.weight : null,
        })),
      (rule) => `${rule.issuer}|${rule.subject}|${scopeKey(rule.scope)}`,
    ),
    blocked: sortedUnique(
      blocked,
      (entry) => `${entry.identity}|${scopeKey(entry.scope)}`,
    ),
    work: overlay.work,
  };
}
export function overlayDigest(
  overlay: Overlay | EffectiveOverlay | null,
): string {
  return contentHash(utf8(canonicalize(utf8(JSON.stringify(overlay)))));
}
