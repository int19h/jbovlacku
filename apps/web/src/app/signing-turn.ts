import { announce, type ActionResult } from "../data/delivery-summary.ts";
import { describe } from "../lib/dom.ts";
import type {
  Approval,
  ApprovalAttempt,
  ApprovalFacts,
} from "../lib/approval.ts";
import type { ChoiceDescription } from "../components/choice-description.ts";
import type { GroupItem } from "./actions.ts";
import type { App } from "./context.ts";
import { navigationCount } from "./router.ts";

export interface SigningTurn {
  app: App;
  approval: Approval;
  generation: () => number;
  facts: () => ApprovalFacts;
  /** The form or section frozen from the final check through the local commit. */
  inert: HTMLElement;
  button: HTMLButtonElement;
  description: string | ChoiceDescription;
  /** The first record carries the confirm; the rest ride along. */
  records: GroupItem[];
  success: string;
  saved: string;
  forget?: () => void;
  after?: (result: ActionResult, navigationBefore: number) => void;
}

/**
 * The last check of an attempt, in the `confirm` of the first record. It holds
 * the attempt and turns the page off, or returns false. Then nothing is signed.
 */
export function holdAttempt(
  t: Pick<SigningTurn, "approval" | "facts" | "inert">,
  attempt: ApprovalAttempt,
  navigationBefore: number,
): boolean {
  // Any navigation after the turn began ends it, including leaving the key
  // page while a resumed claim reads its history.
  if (navigationCount() !== navigationBefore) return false;
  if (!t.approval.freeze(t.facts(), attempt)) return false;
  t.inert.inert = true;
  return true;
}

/**
 * The signing turn shared by the profile editor and the rafsi claim form.
 * An edit, Cancel, leaving the page, going back or a newer attempt ends the
 * attempt, and nothing of an ended attempt is signed at any step. The one
 * exception: a person sent away to create a key, who did not cancel, returns
 * to sign this same reviewed copy. A run that begins on a detached page is that
 * continuation; a run that begins on a live page and later detaches is a departure.
 */
export async function signingTurn(t: SigningTurn): Promise<void> {
  const started = t.approval.begin(t.facts());
  if (!started) return;
  const seen = t.generation();
  t.button.disabled = true;
  let runStartedLive = false;
  let navigationBefore = 0;
  const stale = () => seen !== t.generation() || !t.approval.owns(started);
  const review = () => {
    const resumed =
      !runStartedLive &&
      !t.facts().live &&
      navigationCount() === navigationBefore;
    if (stale() || (!resumed && !holdAttempt(t, started, navigationBefore)))
      throw new Error("Review the changes before signing.");
  };
  const finish = () => {
    t.inert.inert = false;
    t.approval.end(started);
    if (seen === t.generation() && t.button.isConnected)
      t.button.disabled = false;
  };
  const run = async () => {
    runStartedLive = t.facts().live;
    navigationBefore = navigationCount();
    try {
      if (stale()) {
        t.app.announce("Review the changes before signing.");
        return;
      }
      if (!(await t.app.session.firstSignatureDisclosure())) return;
      if (stale()) {
        t.app.announce("Review the changes before signing.");
        return;
      }
      const items = t.records.map((record, index) =>
        index === 0 ? { ...record, confirm: review } : record,
      );
      const signed = await t.app.signer.sign(items);
      t.inert.inert = false;
      t.forget?.();
      try {
        const result = await t.app.delivery.deliverGroup(
          signed.ids,
          signed.action,
        );
        if (seen !== t.generation()) return;
        t.after?.(result, navigationBefore);
        t.app.announce(announce.signed(result, t.success, t.saved));
      } finally {
        signed.action.release();
      }
    } catch (error) {
      t.inert.inert = false;
      const replaced =
        seen !== t.generation() &&
        !t.approval.owns(started) &&
        !t.approval.idle();
      if (!replaced) t.app.announce(describe(error));
    } finally {
      finish();
    }
  };
  try {
    await t.app.session.requireUnlocked(t.description, run);
  } finally {
    // A missing key resumes this same run later. Ending it here would drop the
    // reviewed copy before that signature.
    if (t.app.session.pending?.run !== run) finish();
  }
}
