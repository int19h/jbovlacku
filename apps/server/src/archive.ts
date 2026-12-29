import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import {
  canonicalize,
  contentHash,
  prepareAdmission,
  prepareSelection,
  utf8,
} from "../../../packages/core/src/index.ts";
import {
  stateTraversalLimit,
  type LoadedView,
} from "../../../packages/importer/src/load-config.ts";
import {
  parseSpendingRecord,
  type AssistanceBudgetSnapshot,
} from "../../../packages/service/src/assistance.ts";
import type { StoredEvent } from "../../../packages/service/src/storage.ts";
import {
  isSubmissionAction,
  parseSubmissionMember,
  type SubmissionMember,
} from "../../../packages/service/src/submissions.ts";
import { parseLocalPolicy } from "./policy.ts";

/**
 * A backup is gzip text with one JSON value on each line: a head, the records
 * by ID, the import selections by hash, and an end with the digests.
 */
export const ARCHIVE_FORMAT = "jbovlacku-backup";
export const ARCHIVE_VERSION = 1;

export interface ArchiveHead {
  format: string;
  version: number;
  captured_at: string;
  /** The text of the file, or null without it, and the two host settings. */
  view: {
    loaded: string | null;
    override: string | null;
    override_limit: string | null;
  };
  policy: string | null;
  spending: AssistanceBudgetSnapshot | null;
  submissions: SubmissionMember;
}
/** `body` is a text once, true for a text that came before, null if missing. */
export interface ArchiveRecord {
  position: number;
  envelope: string;
  body: string | true | null;
}

/** One line. The line reader also splits at two characters that JSON permits. */
export const archiveLine = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16)}`,
  ) + "\n";

/** Names the check that failed. It never quotes content of the archive. */
export class ArchiveError extends Error {
  constructor(
    public check: string,
    line: number,
  ) {
    super(
      `The archive is damaged or has another version. The check "${check}" failed at line ${line}.`,
    );
  }
}

/** The dictionary digests that the server publishes, built from the content. */
export class Inventory {
  private envelopes = createHash("sha256");
  readonly events: string[] = [];
  readonly bodies = new Set<string>();
  readonly selections: string[] = [];
  event(id: string, envelope: string) {
    this.events.push(id);
    this.envelopes.update(`${envelope}\n`);
  }
  finish() {
    const bodies = [...this.bodies].sort();
    const { events, selections: import_selections } = this;
    const digest = (value: unknown) =>
      contentHash(utf8(canonicalize(utf8(JSON.stringify(value)))));
    const list = (values: string[]) => ({
      count: values.length,
      hash: digest(values),
    });
    const hash = `sha256:${this.envelopes.digest("hex")}`;
    const manifest = {
      version: 1,
      events: { count: events.length, hash },
      bodies: list(bodies),
      import_selections: list(import_selections),
    };
    return {
      manifest,
      snapshot: digest(manifest),
      logical_inventory: digest({ bodies, events, import_selections }),
    };
  }
}

/** Receives the checked dictionary while a restore reads the archive. */
export interface ArchiveVisitor {
  /** `view` is true for the record of the selected view. */
  event(
    id: string,
    event: StoredEvent,
    record: ArchiveRecord,
    view: boolean,
  ): Promise<void>;
  selection(hash: string, text: string): Promise<void>;
}

/**
 * Read a whole archive and check it. A new backup, the check command and a
 * restore all use this one reader.
 */
export async function readArchive(path: string, visitor?: ArchiveVisitor) {
  const file = createHash("sha256");
  let size = 0;
  const source = createReadStream(path).on("data", (chunk) => {
    file.update(chunk);
    size += chunk.length;
  });
  const text = pipeline(source, createGunzip(), () => {});
  let number = 0;
  // Every error of a check becomes its name, because the error of a parser can
  // quote private content.
  const verify = <T>(check: string, operation: () => T) => {
    try {
      const result = operation();
      if (result !== false) return result as Exclude<T, false>;
    } catch {}
    throw new ArchiveError(check, number);
  };
  const content = createHash("sha256");
  const inventory = new Inventory();
  const positions = new Set<number>();
  let head: ReturnType<typeof readHead> | undefined;
  let end: ReturnType<Inventory["finish"]> | undefined;
  const readHead = (value: ArchiveHead) => {
    verify(
      "format and version",
      () => value.format === ARCHIVE_FORMAT && value.version === ARCHIVE_VERSION,
    );
    const view = verify("view", () => {
      const { loaded, override, override_limit } = value.view;
      const file = loaded === null ? null : (JSON.parse(loaded) as LoadedView);
      const limit = override_limit ?? file?.state_traversal_limit;
      return {
        loaded: file,
        id: override ?? file?.view ?? null,
        state_traversal_limit: stateTraversalLimit(limit) ?? null,
      };
    });
    verify("local policy", () => {
      if (value.policy !== null) parseLocalPolicy(value.policy);
    });
    verify("AI spending", () => {
      if (value.spending !== null) parseSpendingRecord(value.spending);
    });
    const rows = verify("recent submissions", () =>
      parseSubmissionMember(value.submissions),
    );
    // A row leaves this set when its record comes, and none may stay.
    return { ...value, view, open: new Set(rows.map((row) => row.event)) };
  };
  const readRecord = async (record: ArchiveRecord) => {
    // This verifies the signature, the ID, and the hash and length of a body.
    const p = verify("signed record", () => {
      const body = record.body === true ? null : record.body;
      const value = prepareAdmission(
        utf8(`{"envelope":${record.envelope},"body":${body}}`),
      );
      return value.envelope === record.envelope && value.body === body && value;
    });
    positions.add(record.position);
    const hash = p.header.content?.hash ?? null;
    if (typeof record.body === "string") inventory.bodies.add(hash!);
    inventory.event(p.id, record.envelope);
    if (isSubmissionAction(p.header, p.action_valid)) head!.open.delete(p.id);
    if (p.id === head!.view.id)
      viewKept = record.body !== null && p.header.action?.kind === "view.publish";
    const event: StoredEvent = {
      envelope_hash: p.envelope_hash,
      body_hash: record.body === null ? null : hash,
      header: p.header,
      signature: p.signature_bytes,
      position: record.position,
    };
    await visitor?.event(p.id, event, record, p.id === head!.view.id);
  };
  let viewKept = false;
  try {
    for await (const line of createInterface({ input: text })) {
      number++;
      const value = verify("complete file", () => !end && (JSON.parse(line) ?? false));
      if (value.digest) {
        const { digest, accepted, ...recorded } = value;
        verify("content digest", () => digest === content.digest("hex"));
        const rebuilt = (end = inventory.finish());
        verify(
          "dictionary digests",
          () =>
            JSON.stringify(recorded) === JSON.stringify(rebuilt) &&
            (accepted === null || accepted === rebuilt.snapshot),
        );
        continue;
      }
      content.update(`${line}\n`);
      if (!head) head = readHead(value);
      else if (value.envelope) await readRecord(value);
      else {
        const { hash } = verify("import selection", () => {
          const selection = prepareSelection(utf8(value.selection));
          return selection.canonical === value.selection && selection;
        });
        inventory.selections.push(hash);
        await visitor?.selection(hash, value.selection);
      }
    }
  } catch (error) {
    if (!String((error as NodeJS.ErrnoException).code).startsWith("Z_"))
      throw error;
    throw new ArchiveError("complete file", number);
  } finally {
    text.destroy();
  }
  if (!head || !end) throw new ArchiveError("complete file", number);
  const { open, view, ...rest } = head;
  // Each number from 1 to the count of records stands exactly once.
  verify("admission order", () =>
    inventory.events.every((_, index) => positions.has(index + 1)),
  );
  verify("recent submissions", () => !open.size);
  verify("view", () => view.id === null || viewKept);
  return {
    ...rest,
    ...end,
    view,
    size,
    digest: `sha256:${file.digest("hex")}`,
  };
}
export type ArchiveContent = Awaited<ReturnType<typeof readArchive>>;
