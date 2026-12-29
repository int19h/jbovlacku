import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  INCOMPLETE_RESTORE,
  lockDataDirectory,
  RESTORE_ROLE,
} from "../../../packages/importer/src/load-lock.ts";
import { commitOffline } from "../../../packages/importer/src/load.ts";
import {
  checkLoadedView,
  writeLoadedView,
} from "../../../packages/importer/src/load-config.ts";
import { utf8 } from "../../../packages/core/src/index.ts";
import { emptyState } from "../../../packages/service/src/storage.ts";
import { readArchive } from "./archive.ts";
import { SqliteAssistanceBudgetStore } from "./assistance.ts";
import { captureStore, refuseExisting, type StepHook } from "./capture.ts";
import { parseLocalPolicy, POLICY_FILE } from "./policy.ts";
import {
  FileObjectStore,
  SqliteCoordinator,
  syncDirectory,
} from "./storage.ts";

/** The archived policy, when the operator supplied a newer one. */
export const ARCHIVED_POLICY_FILE = "local-policy.archived.json";
/** The operator guide has the same list. */
export const NOT_RESTORED = [
  "the server name and the other host settings",
  "write limits and the storage quota",
  "budgets for AI help",
  "provider keys",
  "the meaning search index",
];

/** What a newer supplied policy changes against the archived one. */
function comparePolicies(archived: string | null, supplied: string | null) {
  const open = '{"version":1,"writes":"open","refused_keys":[]}';
  const lost = (from: ReadonlySet<string>, to: ReadonlySet<string>) =>
    [...from].filter((subject) => !to.has(subject)).length;
  const before = parseLocalPolicy(archived ?? open);
  const after = parseLocalPolicy(supplied ?? archived ?? open);
  return {
    archived_writes: before.writes,
    writes: after.writes,
    archive_only_refused_keys: lost(before.refusedKeys, after.refusedKeys),
    archive_only_refused_bodies: lost(
      before.refusedBodies,
      after.refusedBodies,
    ),
  };
}

/** Build a new data directory from an archive. No server can run on it yet. */
export async function restoreArchive(
  archive: string,
  destination: string,
  policyPath?: string,
  onStep: StepHook = () => {},
) {
  const target = resolve(destination);
  if (target.endsWith(INCOMPLETE_RESTORE))
    throw new Error(
      `The path ${target} ends in ${INCOMPLETE_RESTORE}. No server accepts that name. Name another directory.`,
    );
  const tree = target + INCOMPLETE_RESTORE;
  refuseExisting(target, "Name a new directory.");
  refuseExisting(
    tree,
    "An earlier restore left it. If no restore runs, you can delete it.",
  );
  const supplied =
    policyPath === undefined ? null : await readFile(policyPath, "utf8");
  // A backup never holds a body that its own policy refuses.
  const refused =
    supplied === null ? null : parseLocalPolicy(supplied).refusedBodies;
  let withheld = 0;
  await mkdir(tree, { mode: 0o700 });
  await syncDirectory(dirname(tree));
  const release = await lockDataDirectory(tree, RESTORE_ROLE);
  let coordinator: SqliteCoordinator | undefined;
  try {
    await onStep("created");
    const objects = new FileObjectStore(join(tree, "objects"));
    const next = emptyState();
    const content = await readArchive(archive, {
      async event(id, event, { envelope, body }, view) {
        // A shared body has the same hash in each record, so no order matters.
        if (event.body_hash !== null && refused?.has(event.body_hash)) {
          if (view)
            throw new Error(
              `The supplied policy refuses the body of the selected view ${id}.`,
            );
          event = { ...event, body_hash: null };
          withheld++;
        }
        await objects.put(event.envelope_hash, utf8(envelope));
        if (event.body_hash !== null && typeof body === "string")
          await objects.put(event.body_hash, utf8(body));
        next.events[id] = event;
        next.journal.push({ position: event.position, id });
      },
      async selection(hash, text) {
        await objects.put(hash, utf8(text));
        next.selections.push(hash);
      },
    });
    await onStep("objects");
    next.journal.sort((left, right) => left.position - right.position);
    next.position = next.journal.length;
    next.revision = 1;
    coordinator = new SqliteCoordinator(join(tree, "coordinator.sqlite"));
    await coordinator.ensureDerivedFormat();
    await commitOffline(
      coordinator,
      objects,
      0,
      next,
      Object.keys(next.events),
    );
    await coordinator.restoreSubmissions(content.submissions);
    if (content.view.loaded) {
      await checkLoadedView(content.view.loaded, coordinator, objects);
      await writeLoadedView(tree, content.view.loaded);
    }
    coordinator.close();
    await onStep("committed");
    if (content.spending) {
      const spending = new SqliteAssistanceBudgetStore(
        join(tree, "assistance-spending.sqlite"),
      );
      await spending.save(content.spending);
      spending.close();
    }
    const write = (name: string, text: string) =>
      writeFile(join(tree, name), text, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    const installed = supplied ?? content.policy;
    if (installed !== null) await write(POLICY_FILE, installed);
    if (supplied !== null && content.policy !== null)
      await write(ARCHIVED_POLICY_FILE, content.policy);
    // Read the new rows as a backup does, and compare them with the archive.
    // The commit already read each object file back.
    const copy = await captureStore(tree);
    if (
      copy.events.length !== next.journal.length ||
      copy.events.some((r) => r.value !== JSON.stringify(next.events[r.id])) ||
      copy.receipts.size !== next.journal.length ||
      next.journal.some((r) => copy.receipts.get(r.id) !== r.position) ||
      copy.selections.join() !== next.selections.join() ||
      copy.head.submissions.digest !== content.submissions.digest
    )
      throw new Error("The new directory differs from the archive.");
    // Every file is on the disk before its directory, and the directory before
    // the name that a server accepts.
    await syncDirectory(tree);
    await onStep("synced");
    refuseExisting(target, "Name a new directory.");
    await rename(tree, target);
    await syncDirectory(dirname(target));
    return {
      content,
      withheld,
      policy: comparePolicies(content.policy, supplied),
    };
  } catch (error) {
    throw new Error(
      `${(error as Error).message} The incomplete directory ${tree} remains. No server accepts it. You can delete it.`,
      { cause: error },
    );
  } finally {
    coordinator?.close();
    await release();
  }
}
