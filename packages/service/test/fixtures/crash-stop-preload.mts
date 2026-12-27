import { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { DictionaryService } from "../../src/service.ts";
import { SqlRowsCoordinator } from "../../src/sql-coordinator.ts";

const stopPoint = process.env.JVC_CRASH_STOP_POINT;
const targetId = process.env.JVC_CRASH_TARGET_EVENT_ID;

if (isMainThread && stopPoint && targetId) {
  let inTargetCommit = false;
  const origCas = SqlRowsCoordinator.prototype.compareAndSwap;
  SqlRowsCoordinator.prototype.compareAndSwap = async function (
    revision,
    state,
    snapshot,
    changedIds,
    verifiedRecords,
    verifiedStage,
    semanticRecords,
  ) {
    const matches = Boolean(changedIds?.includes(targetId));
    if (matches && stopPoint === "after_object_files") {
      process.kill(process.pid, "SIGKILL");
    }
    inTargetCommit = matches && stopPoint === "during_commit";
    try {
      const committed = await origCas.call(
        this,
        revision,
        state,
        snapshot,
        changedIds,
        verifiedRecords,
        verifiedStage,
        semanticRecords,
      );
      if (committed && matches && stopPoint === "after_commit_before_201") {
        process.kill(process.pid, "SIGKILL");
      }
      return committed;
    } finally {
      inTargetCommit = false;
    }
  };
  const origApply = SqlRowsCoordinator.prototype.applyAdmission;
  SqlRowsCoordinator.prototype.applyAdmission = async function (
    revision,
    metadata,
    changedEvents,
    appendedJournal,
    snapshot,
    verifiedRecords,
    semanticRecords,
  ) {
    const matches = Object.hasOwn(changedEvents, targetId);
    if (matches && stopPoint === "after_object_files") {
      process.kill(process.pid, "SIGKILL");
    }
    inTargetCommit = matches && stopPoint === "during_commit";
    try {
      const committed = await origApply.call(
        this,
        revision,
        metadata,
        changedEvents,
        appendedJournal,
        snapshot,
        verifiedRecords,
        semanticRecords,
      );
      if (committed && matches && stopPoint === "after_commit_before_201") {
        process.kill(process.pid, "SIGKILL");
      }
      return committed;
    } finally {
      inTargetCommit = false;
    }
  };

  if (stopPoint === "during_commit") {
    const origExec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql: string) {
      if (inTargetCommit && sql.trim().toUpperCase() === "COMMIT") {
        process.kill(process.pid, "SIGKILL");
      }
      return origExec.call(this, sql);
    };
  }

  if (stopPoint === "after_201") {
    const proto = DictionaryService.prototype as unknown as {
      queueMaterialization: (snapshot: {
        events?: { has?: (id: string) => boolean };
      }) => void;
    };
    const origQueue = proto.queueMaterialization;
    proto.queueMaterialization = function (snapshot) {
      if (snapshot?.events?.has?.(targetId)) return;
      return origQueue.call(this, snapshot);
    };
  }
}
