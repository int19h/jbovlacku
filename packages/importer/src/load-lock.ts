import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
    if (
      typeof parsed?.role === "string" &&
      parsed.role.trim().length > 0 &&
      !/[\r\n\0]/.test(parsed.role) &&
      typeof parsed?.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
    ) {
      return { role: parsed.role, pid: parsed.pid };
    }
  } catch {}
  return null;
}

/**
 * The Node server, offline loader, and operator commands share one exclusive
 * OS-level SQLite lock on `.node-data-lock.sqlite`. The kernel drops the lock
 * automatically when the holding process exits for any reason.
 */
export async function lockDataDirectory(directory: string, role: string) {
  await durableDirectory(directory);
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

  const tempOwnerPath = join(
    directory,
    `.node-data-lock.owner.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    const metadata = JSON.stringify({
      role,
      pid: process.pid,
      started: new Date().toISOString(),
    });
    await writeFile(tempOwnerPath, metadata, { mode: 0o600 });
    await rename(tempOwnerPath, ownerPath);
  } catch {
    await unlink(tempOwnerPath).catch(() => {});
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    database.close();
  };
}
