import { checkOwnRecord, ownLoadKey, type LocalStore, type OwnLoad } from "../src/data/store.ts";
import type { Envelope } from "../src/model/types.ts";

/** Prepares a closed, authenticated history without making a server request. */
export async function seedOwn(store: LocalStore, identity: string, envelopes: Envelope[]) {
  const state = await store.get<OwnLoad>("keys", ownLoadKey(identity)) ?? {};
  const heads = await store.get<string[]>("heads", identity) ?? [];
  const ids = new Set([...heads, ...envelopes.map((event) => event.id)]);
  for (const event of [...await store.list<Envelope>("ownhistory"), ...envelopes])
    for (const parent of event.header.previous) ids.delete(parent);
  const frontier = [...ids].sort();
  await store.saveOwnLoad(identity, state, state.pending, envelopes.map((event) => checkOwnRecord(identity, event)), frontier, new AbortController().signal);
  return frontier;
}
