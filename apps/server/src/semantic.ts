import { DatabaseSync } from "node:sqlite";
import { sqliteConnection } from "../../../packages/service/src/sqlite.ts";
import {
  SqlVectorStore,
  type VectorLimits,
} from "../../../packages/service/src/semantic/sql-vector-store.ts";
import type { AssistanceService } from "../../../packages/service/src/assistance.ts";
import { SqlQueryCache } from "../../../packages/service/src/semantic/query-cache.ts";

export function semanticVectorLimits(
  environment: Record<string, string | undefined> = process.env,
): VectorLimits {
  const limits: VectorLimits = {};
  for (const [name, key] of [
    ["JVC_SEMANTIC_STORE_ASSOCIATIONS", "associations"],
    ["JVC_SEMANTIC_STORE_VECTORS", "vectors"],
    ["JVC_SEMANTIC_STORE_BYTES", "bytes"],
  ] as const) {
    const value = environment[name];
    if (value === undefined) continue;
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error(`${name} must be a positive safe integer.`);
    limits[key] = Number(value);
  }
  return limits;
}

/** Settle paid work before closing the stores. */
export async function closeSemanticIndexHost(
  assistance: Pick<AssistanceService, "stopAssistance"> | undefined,
  budget: { close(): void } | undefined,
  vectors: { close(): void } | undefined,
  release: () => Promise<void>,
): Promise<void> {
  await assistance?.stopAssistance();
  budget?.close();
  vectors?.close();
  await release();
}

/** This database contains derived data only. Dictionary admission uses another connection. */
export class SqliteVectorStore extends SqlVectorStore {
  private database: DatabaseSync;
  readonly queryCache: SqlQueryCache;
  constructor(path: string, limits?: VectorLimits) {
    const database = new DatabaseSync(path);
    const connection = sqliteConnection(database, true);
    try {
      super(connection, limits);
      this.queryCache = new SqlQueryCache(connection);
      database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    } catch (error) {
      database.close();
      throw error;
    }
    this.database = database;
  }
  refusedRecords(bodies: ReadonlySet<string>) {
    this.database.exec("PRAGMA mmap_size=2147483648");
    return this.database.prepare(
      "SELECT DISTINCT event FROM semantic_associations WHERE body IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify([...bodies])).map((row) => String(row.event));
  }
  checkpoint(): void {
    this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  close(): void {
    this.database.close();
  }
}
