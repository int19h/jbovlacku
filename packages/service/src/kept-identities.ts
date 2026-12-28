import type { Evaluation } from "../../core/src/state-export.ts";
import type { Parts } from "./event-loop.ts";

/** The part of an evaluation that the identity answer reads. */
export interface IdentityFields {
  available: boolean;
  key_actor: Evaluation["lifecycle"]["key_actor"];
  successor: Evaluation["lifecycle"]["successor"];
  suspended: Evaluation["lifecycle"]["suspended"];
  retired: string[];
  compromised: string[];
  /** Holds at least the profile register of each actor, as `ACTOR|profile`. */
  registers: Record<string, { heads: string[]; conflicted: boolean }>;
}

export function identityFields(evaluation: Evaluation): IdentityFields {
  const { key_actor, successor, suspended, retired, compromised } =
    evaluation.lifecycle;
  return {
    available: evaluation.available,
    key_actor,
    successor,
    suspended,
    retired,
    compromised,
    registers: evaluation.registers as IdentityFields["registers"],
  };
}

/** The same fields with profile registers only, so that no other state stays. */
function* profileFields(evaluation: Evaluation): Parts<IdentityFields> {
  const fields = identityFields(evaluation);
  const registers: IdentityFields["registers"] = {};
  for (const key in fields.registers) {
    yield;
    if (key.endsWith("|profile")) registers[key] = fields.registers[key];
  }
  return { ...fields, registers };
}

/** Three writes at a normal rhythm fit in the half minute that a page is read. */
const KEPT_SNAPSHOTS = 4;

/**
 * The identity fields of the last published snapshots under the configured view.
 * An open page asks for its own snapshot, whose evaluation is often gone by then.
 */
export class KeptIdentities {
  private kept = new Map<string, IdentityFields>();
  get(snapshot: string, view: string): IdentityFields | undefined {
    return this.kept.get(snapshot + "|" + view);
  }
  /** The work of one entry. Its result stores the entry when the snapshot is current. */
  *prepare(
    snapshot: string,
    view: string,
    evaluation: Evaluation,
  ): Parts<() => void> {
    const key = snapshot + "|" + view;
    // Another publication of the same snapshot does not push an older one out.
    if (this.kept.has(key)) return () => {};
    const fields = yield* profileFields(evaluation);
    return () => {
      this.kept.set(key, fields);
      if (this.kept.size > KEPT_SNAPSHOTS)
        this.kept.delete(this.kept.keys().next().value!);
    };
  }
}
