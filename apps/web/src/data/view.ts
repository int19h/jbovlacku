/** The signed view in use: the server's selected view, or the one the reader chose. */
import { describe } from "../lib/dom.ts";
import { getManifest, getWord, getPreferredView, loadRecord } from "./api.ts";
import type { Manifest, ViewBody } from "../model/types.ts";
/** Loads the selected public view event of this server. */
export async function loadSiteView(signal?: AbortSignal, pinned?: Pick<Manifest, "snapshot" | "view" | "served_views">, choice?: string | null): Promise<{
  id: string;
  body: ViewBody | null;
  error: string | null;
  issuer?: string;
  /** The server's own selected view, which can differ from the loaded one. */
  selected?: string;
}> {
  const manifest = pinned ?? await getManifest({ signal });
  let view = (choice !== undefined ? choice : getPreferredView()) ?? manifest.view;
  if (view === undefined)
    view = (
      await getWord("jvw1:" + "0".repeat(64), {
        snapshot: manifest.snapshot,
        signal,
      }).catch(() => null)
    )?.view;
  if (!view || view === "jve1:" + "0".repeat(64))
    return {
      id: "",
      body: null,
      error: "The server did not report its selected view.",
    };
  if (manifest.served_views && !manifest.served_views.includes(view))
    return {
      id: view,
      body: null,
      error: "This server does not offer that view.",
      selected: manifest.view,
    };
  try {
    const record = await loadRecord<ViewBody>(view, manifest.snapshot, {
      signal,
    });
    return {
      id: view,
      body: record.body,
      error: record.bodyError,
      issuer: record.envelope.header.issuer,
      selected: manifest.view,
    };
  } catch (error) {
    return {
      id: view,
      body: null,
      error: describe(error),
      selected: manifest.view,
    };
  }
}
