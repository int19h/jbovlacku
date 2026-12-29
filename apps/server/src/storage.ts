import { sqliteConnection } from "../../../packages/service/src/sqlite.ts";
import {
  mkdir,
  open,
  readdir,
  readFile,
  link,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  checkpointBindingKey,
  parseCheckpointBinding,
  type CheckpointBinding,
} from "../../../packages/service/src/checkpoint.ts";
import { SqlRowsCoordinator } from "../../../packages/service/src/sql-coordinator.ts";
import { DatabaseSync } from "node:sqlite";
import {
  type ObjectStore,
  type PartStore,
  type Coordinator,
} from "../../../packages/service/src/storage.ts";
export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
export async function durableDirectory(
  path: string,
  sync = syncDirectory,
): Promise<void> {
  const firstCreated = await mkdir(path, { recursive: true });
  if (firstCreated === undefined) return;
  let current = path;
  for (;;) {
    await sync(dirname(current));
    if (current === firstCreated) break;
    current = dirname(current);
  }
}
export class FileObjectStore implements ObjectStore {
  constructor(
    private directory: string,
    private onIo?: (operation: "read" | "write" | "sync") => void,
  ) {}
  private path(hash: string) {
    if (!/^(snapshot2?:sha256:|sha256:)[a-f0-9]{64}$/.test(hash))
      throw new Error("Invalid object key.");
    return join(this.directory, hash.replaceAll(":", "-"));
  }
  async get(hash: string): Promise<Uint8Array | null> {
    try {
      const path = this.path(hash);
      this.onIo?.("read");
      return await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  /** Delete objects, also those that are already gone. */
  async delete(hashes: Iterable<string>): Promise<void> {
    await durableDirectory(this.directory);
    for (const hash of hashes) await rm(this.path(hash), { force: true });
    await syncDirectory(this.directory);
  }
  async put(hash: string, bytes: Uint8Array): Promise<void> {
    await durableDirectory(this.directory);
    const path = this.path(hash);
    // The content hash names the object. Its file data was synced before
    // it was linked, but a writer that crashed after the link and before
    // its directory sync leaves the directory entry without a durability
    // guarantee. Sync the directory before skipping the write, so a
    // later commit never references an entry the next power loss can
    // remove. A different object under the same name stays a collision.
    try {
      await stat(path);
      this.onIo?.("read");
      const old = await readFile(path);
      if (!Buffer.from(bytes).equals(old))
        throw new Error("Object hash collision.");
      await syncDirectory(this.directory);
      this.onIo?.("sync");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temporary = join(this.directory, `.pending-${randomUUID()}`);
    const file = await open(temporary, "wx", 0o600);
    try {
      this.onIo?.("write");
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      try {
        await link(temporary, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        this.onIo?.("read");
        const old = await readFile(path);
        if (!Buffer.from(bytes).equals(old))
          throw new Error("Object hash collision.");
      }
    } finally {
      await file.close();
      await unlink(temporary);
    }
    await syncDirectory(this.directory);
    this.onIo?.("sync");
  }
}
export class FilePartStore implements PartStore {
  constructor(
    private directory: string,
    private onIo?: (operation: "read" | "write" | "sync" | "delete") => void,
  ) {}
  private path(hash: string) {
    if (!/^sha256:[a-f0-9]{64}$/.test(hash))
      throw new Error("Invalid part key.");
    return join(this.directory, hash.replaceAll(":", "-"));
  }
  async get(hash: string): Promise<Uint8Array | null> {
    try {
      const path = this.path(hash);
      this.onIo?.("read");
      return await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async size(hash: string): Promise<number | null> {
    try {
      return (await stat(this.path(hash))).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  async put(hash: string, bytes: Uint8Array): Promise<void> {
    await durableDirectory(this.directory);
    const path = this.path(hash);
    try {
      await stat(path);
      this.onIo?.("read");
      const old = await readFile(path);
      if (!Buffer.from(bytes).equals(old))
        throw new Error("Part hash collision.");
      await syncDirectory(this.directory);
      this.onIo?.("sync");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temporary = join(this.directory, `.pending-${randomUUID()}`);
    const file = await open(temporary, "wx", 0o600);
    try {
      this.onIo?.("write");
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      try {
        await link(temporary, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        this.onIo?.("read");
        const old = await readFile(path);
        if (!Buffer.from(bytes).equals(old))
          throw new Error("Part hash collision.");
      }
    } finally {
      await file.close();
      await unlink(temporary);
    }
    await syncDirectory(this.directory);
    this.onIo?.("sync");
  }
  async delete(hash: string): Promise<void> {
    try {
      const path = this.path(hash);
      this.onIo?.("delete");
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async list(): Promise<string[]> {
    try {
      const names = await readdir(this.directory);
      return names
        .filter((name) => /^sha256-[a-f0-9]{64}$/.test(name))
        .map((name) => `sha256:${name.slice(7)}`)
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
}
export interface CheckpointPin {
  binding: string;
  hash: string;
  file: string;
}
export class SqliteCoordinator extends SqlRowsCoordinator {
  private database: DatabaseSync;
  private closed = false;
  constructor(path: string, retainedSnapshots = 16) {
    const database = new DatabaseSync(path);
    database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    super(sqliteConnection(database), retainedSnapshots);
    this.database = database;
    database.exec(
      "CREATE TABLE IF NOT EXISTS evaluation_checkpoint_pin (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL, hash TEXT NOT NULL, file TEXT NOT NULL)",
    );
    const pinned = this.checkpointPin();
    const binding = pinned ? parseCheckpointBinding(pinned.binding) : null;
    if (binding) {
      database.exec("BEGIN IMMEDIATE");
      try {
        this.retainCheckpointSnapshot(binding.snapshot);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        database.close();
        throw error;
      }
    }
  }
  checkpointPin(): CheckpointPin | null {
    const row = this.database
      .prepare(
        "SELECT binding,hash,file FROM evaluation_checkpoint_pin WHERE id=1",
      )
      .get();
    return row
      ? {
          binding: String(row.binding),
          hash: String(row.hash),
          file: String(row.file),
        }
      : null;
  }
  pinCheckpoint(binding: CheckpointBinding, pin: CheckpointPin): boolean {
    if (checkpointBindingKey(binding) !== pin.binding) return false;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const metadata = JSON.parse(
        String(
          this.database.prepare("SELECT state FROM metadata WHERE id=1").get()!
            .state,
        ),
      );
      if (
        metadata.materialized_snapshot !== binding.snapshot ||
        metadata.materialized_position !== binding.position
      ) {
        this.database.exec("ROLLBACK");
        return false;
      }
      if (!this.retainCheckpointSnapshot(binding.snapshot)) {
        this.database.exec("ROLLBACK");
        return false;
      }
      this.database
        .prepare(
          "INSERT INTO evaluation_checkpoint_pin VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET binding=excluded.binding,hash=excluded.hash,file=excluded.file",
        )
        .run(pin.binding, pin.hash, pin.file);
      this.database.exec("COMMIT");
      return true;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }
  close() {
    if (this.closed) return;
    this.database.close();
    this.closed = true;
  }
}
