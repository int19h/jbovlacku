import { readFile, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { durableDirectory } from "./storage.ts";

function isSqliteBusy(error: unknown): boolean {
  const code = (error as { errcode?: number } | null)?.errcode;
  if (code === 5 || code === 6) return true;
  return /database is locked|database table is locked/i.test(String(error));
}

async function readLockOwner(
  ownerPath: string,
): Promise<{ role: string; pid: number } | null> {
  try {
    const parsed = JSON.parse(await readFile(ownerPath, "utf8")) as {
      role?: unknown;
      pid?: unknown;
    };
    if (typeof parsed?.role === "string" && typeof parsed?.pid === "number") {
      return { role: parsed.role, pid: parsed.pid };
    }
  } catch {}
  return null;
}

/** A restore works under this name and removes it with its last rename. */
export const INCOMPLETE_RESTORE = ".restore-incomplete";
export const RESTORE_ROLE = "restore";

export async function refuseIncompleteRestore(directory: string) {
  if (basename(await realpath(directory)).endsWith(INCOMPLETE_RESTORE))
    throw new Error(
      `The directory holds an incomplete restore: ${directory}. Delete it and restore again.`,
    );
}

/**
 * The Node server, offline loader, and operator commands share one exclusive
 * OS-level SQLite lock on `.node-data-lock.sqlite`. The kernel drops the lock
 * automatically when the holding process exits for any reason.
 */
export async function lockDataDirectory(directory: string, role: string) {
  await durableDirectory(directory);
  if (role !== RESTORE_ROLE) await refuseIncompleteRestore(directory);
  const lockPath = join(directory, ".node-data-lock.sqlite");
  const ownerPath = join(directory, ".node-data-lock.owner");
  const database = new DatabaseSync(lockPath);
  try {
    database.exec("PRAGMA busy_timeout = 0;");
    database.exec("PRAGMA journal_mode = DELETE;");
    database.exec("BEGIN EXCLUSIVE;");
  } catch (error) {
    try {
      database.close();
    } catch {}
    if (isSqliteBusy(error)) {
      const owner = await readLockOwner(ownerPath);
      if (owner) {
        throw new Error(
          `The data directory is in use by ${owner.role} (process ${owner.pid}). Stop that process first.`,
        );
      }
      throw new Error("The data directory is in use. Stop that process first.");
    }
    throw error;
  }

  try {
    const metadata = JSON.stringify({
      role,
      pid: process.pid,
      started: new Date().toISOString(),
    });
    await writeFile(ownerPath, metadata, { mode: 0o600 });
  } catch {}

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    database.close();
  };
}
