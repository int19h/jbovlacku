import { access, link, mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { openExistingLedger, journalFromLedger } from "./ledger.ts";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { canonicalize } from "../../core/src/index.ts";
import type { Journal } from "./index.ts";

/** Protocol-owned JSON crosses the same strict parser as signed records. */
export function parseProtocolJson<T>(bytes: Uint8Array): T {
  return JSON.parse(canonicalize(bytes)) as T;
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function durableDirectory(path: string): Promise<void> {
  const firstCreated = await mkdir(path, { recursive: true });
  if (firstCreated === undefined) return;
  let current = path;
  while (true) {
    await syncDirectory(dirname(current));
    if (current === firstCreated) break;
    current = dirname(current);
  }
}

export async function immutableFile(path: string, bytes: Uint8Array): Promise<void> {
  try {
    const existing = await readFile(path);
    if (!existing.equals(Buffer.from(bytes)))
      throw new Error(
        "The existing source archive bytes differ from the pinned artifact.",
      );
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${path}.${randomUUID()}.next`;
  try {
    await writeFile(temporary, bytes, { flag: "wx", flush: true });
    // A hard link installs the complete file and refuses an existing hash path.
    try {
      await link(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await readFile(path)).equals(Buffer.from(bytes)))
        throw new Error(
          "The concurrent source archive bytes differ from the pinned artifact.",
        );
    }
  } finally {
    await unlink(temporary).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function readJournal(output: string): Promise<Journal | undefined> {
  const db = openExistingLedger(output);
  if (db) {
    try {
      const source = db
        .prepare("SELECT value FROM state WHERE key='source'")
        .get()?.value as string;
      const importer = db
        .prepare("SELECT value FROM state WHERE key='importer'")
        .get()?.value as string;
      const result = journalFromLedger(db, source, importer);
      result.ledger_run = Number(
        db.prepare("SELECT value FROM state WHERE key='run'").get()?.value ?? 0,
      );
      return result;
    } finally {
      db.close();
    }
  }
  for (const name of [
    "carriers.jsonl",
    "selected-view.json",
    "proposal.json",
    "journal.sqlite-journal",
    "import-selection.json",
    "source-archive",
  ])
    if (await exists(join(output, name)))
      throw new Error(
        "The import journal is missing. Rebuild it from retained envelopes before another import.",
      );
  return undefined;
}
