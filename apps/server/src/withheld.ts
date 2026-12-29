import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { SqliteVectorStore } from "./semantic.ts";
import {
  syncDirectory,
  type FileObjectStore,
  type SqliteCoordinator,
} from "./storage.ts";

/**
 * Remove the refused bodies from a data directory before the service opens it.
 * The references in the accepted rows go after every derived copy, so a start
 * that stops in the middle leaves them, and the next start does it all again.
 * The object files go last. Each start with rules looks for them.
 */
export async function removeRefusedBodies(
  directory: string,
  coordinator: SqliteCoordinator,
  objects: FileObjectStore,
  refused: ReadonlySet<string>,
  views: readonly (string | undefined)[],
) {
  if (!refused.size) return;
  const { events } = await coordinator.load();
  for (const view of views)
    if (view && refused.has(events[view]?.header.content?.hash ?? ""))
      throw new Error(
        `The local policy refuses the body of the selected view ${view}. Nothing was removed. Select another view, or take the rule out.`,
      );
  const ids = Object.keys(events).filter((id) =>
    refused.has(events[id].body_hash ?? ""),
  );
  if (ids.length) {
    for (const name of ["package-parts", "evaluation-cache"])
      await rm(join(directory, name), { recursive: true, force: true });
    await syncDirectory(directory);
    // Also an index that this server does not use now.
    const path = join(directory, "semantic-vectors.sqlite");
    if (existsSync(path)) {
      const index = new SqliteVectorStore(path);
      try {
        index.removeRecords(ids);
        index.checkpoint();
      } finally {
        index.close();
      }
    }
    coordinator.removeBodies(ids);
  }
  await objects.delete(refused);
  if (ids.length)
    console.log(
      JSON.stringify({ event: "bodies_withheld", records: ids.length }),
    );
}
