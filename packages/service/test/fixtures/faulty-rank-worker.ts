import { PersonalRanker } from "../../../core/generated/jvc_runtime.js";

PersonalRanker.prototype.rank = (word) => {
  if (word === "large") return " ".repeat(4 * 1024 * 1024) + "{}";
  if (word === "trap") throw new WebAssembly.RuntimeError("unreachable");
  return '{"ok":true}';
};
await import("../../../../apps/server/src/rank-worker.ts");
