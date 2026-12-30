import { sourceDate } from "../lib/source-date.ts";
export { sourceDate } from "../lib/source-date.ts";
/**
 * Author attribution. Native authors link to their signing identity. Imported
 * authors link to source evidence without impersonating a signing identity.
 */
import { el, link, text } from "../lib/dom.ts";
import { fingerprintText, shortIdentity } from "../lib/format.ts";
import { actsOn } from "../lib/redraw.ts";
import type {
  DefinitionBody,
  Envelope,
  IdentityResponse,
} from "../model/types.ts";
import {
  getIdentity,
  getPreferredView,
  keyChangePending,
  onKeyChange,
} from "../data/api.ts";

const profileCache = new Map<string, { response: IdentityResponse }>();
const profileRequests = new Map<string, Promise<IdentityResponse>>();
const profileVersions = new Map<string, symbol>();
onKeyChange(() => {
  profileCache.clear();
  profileRequests.clear();
  // An answer still on its way finds no version and stays out of the cache.
  profileVersions.clear();
});
/** Reads a profile after any required materialization wait at the call site. */
export async function identityProfile(
  identity: string,
  options: { fresh?: boolean; signal?: AbortSignal } = {},
): Promise<IdentityResponse> {
  options.signal?.throwIfAborted();
  if (options.fresh) forgetProfile(identity);
  const cached = keyChangePending() ? null : profileCache.get(identity);
  if (cached) return cached.response;
  // A page owns its cancellation signal. Do not borrow another reader's request.
  if (!options.signal) {
    const existing = profileRequests.get(identity);
    if (existing) return existing;
  }
  let version = profileVersions.get(identity);
  if (!version) profileVersions.set(identity, (version = Symbol()));
  // Cache freshness does not start another receipt wait in getIdentity.
  const pending = getIdentity(identity, { signal: options.signal }).then(
    (response) => {
      options.signal?.throwIfAborted();
      if (profileVersions.get(identity) === version) {
        const entry = { response };
        profileCache.set(identity, entry);
        setTimeout(() => {
          if (profileCache.get(identity) === entry)
            profileCache.delete(identity);
        }, 60000);
      }
      return response;
    },
  );
  if (!options.signal) {
    profileRequests.set(identity, pending);
    const clear = () => {
      if (profileRequests.get(identity) === pending)
        profileRequests.delete(identity);
    };
    void pending.then(clear, clear);
  }
  return pending;
}
/** Invalidates cached and in-flight profiles from before a known change. */
export function forgetProfile(identity: string) {
  profileVersions.set(identity, Symbol());
  profileCache.delete(identity);
  profileRequests.delete(identity);
}
const pinnedReads = new Map<
  string,
  { read: Promise<IdentityResponse>; owner?: AbortSignal }
>();
/**
 * One read per author, snapshot and view. A page joins its own read, and the
 * next page joins the read of a page that is gone, so the number of reads does
 * not depend on how far a page got before the reader left. A live page keeps
 * its own read: a reader does not borrow another's. A caller without a page
 * reads for itself. A failed read leaves the cache, so a retry asks.
 */
export function pinnedIdentity(
  identity: string,
  snapshot: string,
  view?: string,
  owner?: AbortSignal,
): Promise<IdentityResponse> {
  const key = `${identity}|${snapshot}|${view ?? getPreferredView() ?? ""}`;
  const entry = pinnedReads.get(key);
  if (entry && owner && (entry.owner === owner || entry.owner?.aborted))
    return entry.read;
  const read = getIdentity(identity, { snapshot, view });
  pinnedReads.set(key, { read, owner });
  const clear = () => {
    if (pinnedReads.get(key)?.read === read) pinnedReads.delete(key);
  };
  void read.then(() => setTimeout(clear, 60000), clear);
  return read;
}
/** The display name of a known, unconflicted profile, or null. */
export function profileName(response: IdentityResponse | null): string | null {
  if (!response || response.profile.state !== "known") return null;
  const body = response.profile.claims[0]?.body;
  return body && typeof body.name === "string" && body.name.trim()
    ? body.name
    : null;
}

export interface Attribution {
  node: HTMLElement;
  /** A date string with provenance, or null. */
  date: string | null;
}
/** Cached profile response for `identity`, when the cache is valid. */
function cachedProfile(identity: string): IdentityResponse | null {
  return keyChangePending()
    ? null
    : (profileCache.get(identity)?.response ?? null);
}
/** A link to an identity page. The title carries the fingerprint. Names use <bdi>. */
export function identityLink(
  identity: string,
  name?: string | null,
  options: { resolve?: boolean } = {},
): HTMLAnchorElement {
  const explicit = Boolean(name);
  const cached = explicit ? null : cachedProfile(identity);
  const known = explicit ? name! : profileName(cached);
  const label = el("bdi", { text: known ?? shortIdentity(identity) });
  const anchor = link(label, `/identity/${encodeURIComponent(identity)}`);
  anchor.title = fingerprintText(identity);
  anchor.className = "identity-link";
  if (!explicit) {
    actsOn(anchor, ["identity", identity], !cached);
    anchor.dataset.publicIdentity = identity;
    if (!cached && options.resolve !== false) {
      let version = profileVersions.get(identity);
      if (!version) profileVersions.set(identity, (version = Symbol()));
      void identityProfile(identity)
        .then((response) => {
          if (profileVersions.get(identity) !== version) return;
          const next = profileName(response) ?? shortIdentity(identity);
          const target = anchor.querySelector("bdi");
          if (target) target.textContent = next;
          if (typeof document !== "undefined")
            for (const live of document.querySelectorAll<HTMLAnchorElement>(
              "a.identity-link[data-public-identity]",
            )) {
              if (live.dataset.publicIdentity !== identity) continue;
              const bdi = live.querySelector("bdi");
              if (bdi) bdi.textContent = next;
            }
        })
        .catch(() => {});
    }
  }
  return anchor;
}
interface LegacyShape {
  source?: string;
  attribution?: {
    author?: string | null;
    editor?: string | null;
    author_account?: {
      origin?: string;
      account?: number;
      evidence?: { kind?: string; source?: { url?: string | null } };
    } | null;
    dates?: Record<string, string | null>;
  };
  record?: { kind?: string; id?: string | number };
  snapshot?: string;
  locator?: string;
}
/** Author line for a definition: imported source author with evidence, or the signing identity. */
export function attribution(
  envelope: Envelope,
  body: DefinitionBody | null,
  names?: Map<string, string>,
  options: { resolve?: boolean } = {},
): Attribution {
  const node = el("span", { class: "attribution" });
  const legacy = body?.legacy as LegacyShape | null;
  if (legacy) {
    const author =
      typeof legacy.attribution?.author === "string"
        ? legacy.attribution.author
        : null;
    const account = legacy.attribution?.author_account;
    if (author) {
      const label = el("bdi", { text: author });
      const evidenceUrl = account?.evidence?.source?.url;
      let external = false;
      if (typeof evidenceUrl === "string") {
        try {
          external = new URL(evidenceUrl).protocol === "https:";
        } catch {}
      }
      const anchor = link(
        label,
        external
          ? evidenceUrl!
          : `/definition/${encodeURIComponent(envelope.id)}#source-${envelope.id}`,
        external ? { rel: "noopener noreferrer", target: "_blank" } : {},
      );
      const weak = account?.evidence?.kind === "username-lookup";
      anchor.title = weak
        ? "Username lookup only. This evidence does not establish source authorship."
        : account
          ? `${legacy.source ?? "Imported"} account ${account.account} evidence`
          : `${legacy.source ?? "Imported"} source author, without account evidence`;
      if (!external)
        anchor.addEventListener("click", () => {
          const source = document.getElementById(`source-${envelope.id}`);
          if (source instanceof HTMLDetailsElement) source.open = true;
        });
      node.append(anchor);
    } else node.append(text(`${legacy.source ?? "Imported"} author unknown`));
    node.append(
      text(" · imported by "),
      identityLink(envelope.header.issuer, names?.get(envelope.header.issuer), {
        resolve: options.resolve,
      }),
    );
    return { node, date: sourceDate(body) };
  }
  node.append(
    identityLink(envelope.header.issuer, names?.get(envelope.header.issuer), {
      resolve: options.resolve,
    }),
  );
  return { node, date: null };
}
