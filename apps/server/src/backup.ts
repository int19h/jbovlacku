import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { initializeCore } from "../../../packages/core/src/index.ts";
import { readArchive, type ArchiveContent } from "./archive.ts";
import { createBackup } from "./capture.ts";
import { NOT_RESTORED, restoreArchive } from "./restore.ts";

const USAGE = `Usage:
  JVC_DATA_DIR=DIRECTORY node backup.js ARCHIVE
  node backup.js --check ARCHIVE
  node backup.js restore ARCHIVE NEW_DIRECTORY [--policy FILE]`;

/** One line with public facts, to keep beside the archive. */
const report = (
  event: string,
  content: ArchiveContent,
  started: number,
  more: Record<string, unknown> = {},
) =>
  console.log(
    JSON.stringify({
      event,
      digest: content.digest,
      size: content.size,
      captured_at: content.captured_at,
      snapshot: content.snapshot,
      events: content.manifest.events.count,
      bodies: content.manifest.bodies.count,
      selections: content.manifest.import_selections.count,
      submissions: content.submissions.count,
      view: content.view.id,
      state_traversal_limit: content.view.state_traversal_limit,
      seconds: Math.round((performance.now() - started) / 100) / 10,
      ...more,
    }),
  );

async function run() {
  const started = performance.now();
  const { values, positionals } = parseArgs({
    options: { check: { type: "boolean" }, policy: { type: "string" } },
    allowPositionals: true,
  });
  const directory = process.env.JVC_DATA_DIR;
  const restore = positionals[0] === "restore" && !values.check;
  const [archive, target] = restore ? positionals.slice(1) : positionals;
  if (
    positionals.length !== (restore ? 3 : 1) ||
    (!restore && values.policy !== undefined) ||
    (!restore && !values.check && !directory)
  )
    throw new Error(USAGE);
  await initializeCore(
    await readFile(
      new URL(
        "../../../packages/core/generated/jvc_runtime_bg.wasm",
        import.meta.url,
      ),
    ),
  );
  if (restore) {
    const result = await restoreArchive(archive, target, values.policy);
    report("restore_complete", result.content, started, {
      directory: resolve(target),
      withheld: result.withheld,
      policy: result.policy,
      not_restored: NOT_RESTORED,
    });
  } else if (values.check)
    report("archive_valid", await readArchive(archive), started);
  else
    report(
      "backup_complete",
      await createBackup(directory!, archive, process.env),
      started,
    );
}

run().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
