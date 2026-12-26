// The readers of delivery state without their pages. Each one draws through
// the summary module, as the header, the Not delivered page, the saved
// publication box and the handover page do.
import type { OutboxItem } from "../../src/data/store.ts";
import type { Envelope } from "../../src/model/types.ts";
import {
  groupSummary,
  handoverModel,
  headerModel,
  outboxModel,
} from "../../src/data/delivery-summary.ts";
import type { Rig } from "./delivery-rig.ts";

type Engine = Rig["engine"];
/** What every reader shows for the same rows at one moment. */
export function drawAll(
  engine: Engine,
  rows: OutboxItem[],
  own: Envelope[] | null = null,
  /** The records that each saved publication expects. */
  expected: ReadonlyMap<string, string[]> = new Map(),
) {
  const records = rows.map((row) => engine.summary(row));
  const of = (ids: string[]) =>
    ids.flatMap((id) => records.filter(({ row }) => row.id === id));
  return {
    records,
    count: headerModel(records),
    outbox: outboxModel(records, own),
    groups: new Map(
      [...expected].map(([group, ids]) => [group, groupSummary(of(ids), ids)]),
    ),
    // Each group with two records stands for a handover too.
    handovers: new Map(
      [...expected]
        .filter(([, ids]) => ids.length > 1)
        .map(([group, [transfer, accept]]) => [
          group,
          handoverModel(of([transfer])[0], of([accept])[0]),
        ]),
    ),
  };
}
export type Drawing = ReturnType<typeof drawAll>;
