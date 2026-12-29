import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { createGzip } from "node:zlib";
import { refuseIncompleteRestore } from "../../../packages/importer/src/load-lock.ts";
import {
  orderedPrefetch,
  readRecordBytes,
} from "../../../packages/service/src/record-reads.ts";
import { canonicalStoredEnvelope } from "../../../packages/service/src/service.ts";
import type {
  StateMetadata,
  StoredEvent,
} from "../../../packages/service/src/storage.ts";
import {
  SUBMISSION_EXPORT_SQL,
  submissionMember,
  type SubmissionRow,
} from "../../../packages/service/src/submissions.ts";
import {
  ARCHIVE_FORMAT,
  ARCHIVE_VERSION,
  archiveLine,
  Inventory,
  readArchive,
  type ArchiveHead,
  type ArchiveRecord,
} from "./archive.ts";
import { parseLocalPolicy, POLICY_FILE } from "./policy.ts";
import { FileObjectStore, syncDirectory } from "./storage.ts";

const VIEW_FILE = "loaded-view.json";

export function refuseExisting(path: string, advice: string) {
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw new Error(`The path ${path} exists. ${advice}`);
}

/** The file as text, or null if there is no such file. */
async function optionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Run one read-only transaction. It sees every commit up to its start. */
function readDatabase<T>(path: string, read: (all: (sql: string) => any[]) => T) {
  const database = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    database.exec("BEGIN");
    return read((sql) => database.prepare(sql).all());
  } finally {
    database.close();
  }
}

/**
 * Copy the rows of one moment out of a data directory, also beside a running
 * server. The transaction ends before any object file is read.
 */
export async function captureStore(
  directory: string,
  env: Record<string, string | undefined> = {},
) {
  const policy = await optionalText(join(directory, POLICY_FILE));
  const loaded = await optionalText(join(directory, VIEW_FILE));
  const cut = readDatabase(join(directory, "coordinator.sqlite"), (all) => ({
    // The first statement fixes the moment.
    metadata: JSON.parse(
      all("SELECT state FROM metadata WHERE id=1")[0].state,
    ) as StateMetadata,
    captured_at: new Date().toISOString(),
    events: all("SELECT id,value FROM events ORDER BY id") as {
      id: string;
      value: string;
    }[],
    receipts: new Map<string, number>(
      all("SELECT position,id FROM receipts").map((r) => [r.id, r.position]),
    ),
    selections: all("SELECT hash FROM selections ORDER BY hash").map(
      (row): string => row.hash,
    ),
    submissions: all(SUBMISSION_EXPORT_SQL) as SubmissionRow[],
  }));
  const spending = join(directory, "assistance-spending.sqlite");
  const ledger = existsSync(spending)
    ? readDatabase(
        spending,
        (all) => all("SELECT snapshot FROM assistance_budget WHERE id=1")[0],
      )
    : undefined;
  const head: ArchiveHead = {
    format: ARCHIVE_FORMAT,
    version: ARCHIVE_VERSION,
    captured_at: cut.captured_at,
    view: {
      loaded,
      override: env.JVC_VIEW ?? null,
      override_limit: env.JVC_STATE_TRAVERSAL_LIMIT ?? null,
    },
    policy,
    spending: ledger ? JSON.parse(ledger.snapshot) : null,
    submissions: submissionMember(cut.submissions),
  };
  return { ...cut, head };
}
type Capture = Awaited<ReturnType<typeof captureStore>>;

/** Read the records one by one, in archive order, and feed the inventory. */
async function* captureRecords(
  directory: string,
  capture: Capture,
  inventory: Inventory,
): AsyncGenerator<ArchiveRecord | { selection: string }> {
  const objects = new FileObjectStore(join(directory, "objects"));
  const { policy } = capture.head;
  const refused = policy === null ? null : parseLocalPolicy(policy).refusedBodies;
  for await (const { value: row, result } of orderedPrefetch(
    capture.events,
    async ({ value }) => {
      const event = JSON.parse(value) as StoredEvent;
      return {
        event,
        ...(await readRecordBytes(objects, event.envelope_hash, event.body_hash)),
      };
    },
  )) {
    const { event, body } = result;
    const hash = event.body_hash;
    if (hash !== null && refused?.has(hash))
      throw new Error(
        `The local policy refuses the body ${hash}, but the directory still holds it. Restart the server, then run the backup again.`,
      );
    const envelope = canonicalStoredEnvelope(row.id, event);
    if (
      !result.envelope ||
      body.status === "rejected" ||
      (hash !== null && !body.value)
    )
      throw new Error(`A stored file of the record ${row.id} is missing.`);
    if (
      Buffer.from(result.envelope).toString() !== envelope ||
      capture.receipts.get(row.id) !== event.position ||
      (hash !== null && hash !== event.header.content?.hash)
    )
      throw new Error(`The stored rows of the record ${row.id} do not agree.`);
    const shared = hash !== null && inventory.bodies.has(hash);
    if (hash !== null) inventory.bodies.add(hash);
    inventory.event(row.id, envelope);
    yield {
      position: event.position,
      envelope,
      body: shared || (body.value && Buffer.from(body.value).toString()),
    };
  }
  for (const hash of capture.selections) {
    const bytes = await objects.get(hash);
    if (!bytes) throw new Error(`The import selection ${hash} is missing.`);
    inventory.selections.push(hash);
    yield { selection: Buffer.from(bytes).toString() };
  }
}

async function* archiveLines(directory: string, capture: Capture) {
  const digest = createHash("sha256");
  const inventory = new Inventory();
  const line = (value: unknown) => {
    const text = archiveLine(value);
    digest.update(text);
    return text;
  };
  yield line(capture.head);
  for await (const value of captureRecords(directory, capture, inventory))
    yield line(value);
  yield archiveLine({
    ...inventory.finish(),
    accepted: capture.metadata.snapshot,
    digest: digest.digest("hex"),
  });
}

/** Steps where a test can stop or change something. */
export type StepHook = (step: string) => void | Promise<void>;

/** Save a data directory to a new archive file. A server can keep running. */
export async function createBackup(
  directory: string,
  archive: string,
  env: Record<string, string | undefined> = {},
  onStep: StepHook = () => {},
) {
  const partial = `${archive}.partial`;
  refuseExisting(archive, "Name a new archive file.");
  refuseExisting(
    partial,
    "An earlier backup left it. If no backup runs, you can delete it.",
  );
  await refuseIncompleteRestore(directory);
  const capture = await captureStore(directory, env);
  await onStep("captured");
  const file = await open(partial, "wx", 0o600);
  try {
    await pipeline(
      Readable.from(archiveLines(directory, capture)),
      createGzip({ level: 1 }),
      file.createWriteStream({ flush: true }),
    );
    const content = await readArchive(partial);
    await onStep("validated");
    if (
      (await optionalText(join(directory, POLICY_FILE))) !== capture.head.policy ||
      (await optionalText(join(directory, VIEW_FILE))) !== capture.head.view.loaded
    )
      throw new Error(
        "The local policy or the loaded view changed during the backup. Run the backup again.",
      );
    await rename(partial, archive);
    await syncDirectory(dirname(resolve(archive)));
    return content;
  } catch (error) {
    await unlink(partial).catch(() => {});
    throw error;
  }
}
