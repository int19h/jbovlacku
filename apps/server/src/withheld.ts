import { once } from "node:events";
import { existsSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { SqliteVectorStore } from "./semantic.ts";
import {
  syncDirectory,
  type FileObjectStore,
  type SqliteCoordinator,
} from "./storage.ts";

/**
 * Rewrite a database without its free space, which can hold older copies of a
 * deleted text. A worker does it, so the health checks keep their answers.
 */
async function rewriteDatabase(path: string) {
  const worker = new Worker(
    `const db = new (require("node:sqlite").DatabaseSync)(require("node:worker_threads").workerData);
     db.exec("VACUUM");
     const { busy } = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
     db.close();
     if (busy) throw new Error("Another process uses the database.");`,
    { eval: true, workerData: path },
  );
  try {
    await once(worker, "exit");
  } catch (error) {
    throw new Error(
      `The removal of the refused texts is not complete, because the server could not rewrite ${path}. Old copies can remain in it. The next start tries again. ${error}`,
    );
  }
}

/**
 * Delete the object files that no row names and that can hold a refused text:
 * uploads that a stop interrupted, and search parts of older versions. Such a
 * part names the body of each entry.
 */
async function removeUnusedCopies(
  folder: string,
  refused: ReadonlySet<string>,
  used: readonly (string | null)[],
) {
  const names = new Set(used.map((hash) => hash?.replace(":", "-")));
  for (const name of await readdir(folder)) {
    if (names.has(name)) continue;
    const path = join(folder, name);
    const bytes = await readFile(path);
    if (
      name.startsWith(".pending-") ||
      [...refused].some((hash) => bytes.includes(hash))
    )
      await rm(path);
  }
  await syncDirectory(folder);
}

/**
 * Remove the refused bodies from a data directory before the service opens it.
 * Keep accepted references until their derived copies are gone. A separate
 * vector copy has its own restart marker. Each start checks the objects last.
 */
export async function removeRefusedBodies(
  directory: string,
  coordinator: SqliteCoordinator,
  objects: FileObjectStore,
  refused: ReadonlySet<string>,
  views: readonly (string | undefined)[],
) {
  if (!refused.size) return;
  const { events, selections } = await coordinator.load();
  for (const view of views)
    if (view && refused.has(events[view]?.header.content?.hash ?? ""))
      throw new Error(
        `The local policy refuses the body of the selected view ${view}. Nothing was removed. Select another view, or take the rule out.`,
      );
  const used = new Set(selections);
  const ids: string[] = [];
  for (const [id, event] of Object.entries(events)) {
    used.add(event.envelope_hash);
    if (event.body_hash === null) continue;
    if (refused.has(event.body_hash)) ids.push(id);
    else used.add(event.body_hash);
  }
  // A separately restored index can still name bodies missing from the archive.
  const path = join(directory, "semantic-vectors.sqlite");
  if (existsSync(path)) {
    const pending = path + ".rewrite";
    const index = new SqliteVectorStore(path);
    try {
      const records = index.refusedRecords(refused);
      if (records.length) {
        // After deletion only this marker can tell a restart to clear free pages.
        await writeFile(pending, "", { flush: true });
        await syncDirectory(directory);
        index.removeRecords(records);
      }
    } finally {
      index.close();
    }
    if (ids.length || existsSync(pending)) {
      await rewriteDatabase(path);
      await rm(pending, { force: true });
    }
  }
  if (ids.length) {
    for (const name of ["package-parts", "evaluation-cache"])
      await rm(join(directory, name), { recursive: true, force: true });
    // An unused database of older versions, with the texts of all definitions.
    for (const end of ["", "-wal", "-shm"])
      await rm(join(directory, `indexes.sqlite${end}`), { force: true });
    await syncDirectory(directory);
    coordinator.removeBodyCopies(ids);
    await rewriteDatabase(join(directory, "coordinator.sqlite"));
    await removeUnusedCopies(join(directory, "objects"), refused, [
      ...used,
      ...refused,
    ]);
    coordinator.removeBodyReferences(ids);
  }
  await objects.delete([...refused].filter((hash) => !used.has(hash)));
  for (const hash of refused)
    if (used.has(hash))
      console.log(JSON.stringify({ event: "withheld_object_retained", hash }));
  if (ids.length)
    console.log(
      JSON.stringify({ event: "bodies_withheld", records: ids.length }),
    );
}
