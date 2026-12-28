import { announce, type ActionResult } from "../data/delivery-summary.ts";
import { describe } from "../lib/dom.ts";
import type {
  Approval,
  ApprovalAttempt,
  ApprovalFacts,
} from "../lib/approval.ts";
import type { GroupItem } from "./actions.ts";
import type { App } from "./context.ts";
import { navigationCount } from "./router.ts";

export interface SigningTurn {
  app: App;
  approval: Approval;
  facts: () => ApprovalFacts;
  /** The form, section or dialog frozen from the final check through the local commit. */
  inert: HTMLElement;
  button: HTMLButtonElement;
  description: string;
  /** The first record carries the confirm; the rest ride along. */
  records: GroupItem[];
  success: string;
  saved: string;
  /**
   * Shows why nothing was signed or saved. The status line by default. `failed`
   * says that the attempt was still the reader's when it stopped with an error.
   */
  tell?: (message: string, failed: boolean) => void;
  /** Takes the preview away, because it was made for another key. */
  outdated: () => void;
  /** Runs once, after the local commit and before the delivery. */
  committed?: () => void;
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
  // Any navigation after the press ends the attempt.
  if (navigationCount() !== navigationBefore) return false;
  if (!t.approval.freeze(t.facts(), attempt)) return false;
  t.inert.inert = true;
  return true;
}

/**
 * A new preview ends an attempt that is not saved. Returns false when this text
 * is saved. The attempt then stays, and shows the result of its delivery.
 */
export function previewAgain(app: App, approval: Approval): boolean {
  if (!approval.saved()) approval.cancel();
  else app.announce("This is signed and saved here. Change it to sign again.");
  return !approval.saved();
}

/**
 * The signing turn shared by the profile editor, the rafsi claim form and the
 * abuse report. An edit, Cancel, leaving the page, going back or a newer
 * attempt ends the attempt, and nothing of an ended attempt is signed at any
 * step. Whatever stops the attempt before the local commit, the text and its
 * preview stay on the page for another press.
 */
export async function signingTurn(t: SigningTurn): Promise<void> {
  const attempt = t.approval.begin(t.facts());
  if (!attempt) {
    if (t.approval.idle()) previewAgain(t.app, t.approval);
    return;
  }
  const navigationBefore = navigationCount();
  const tell = t.tell ?? ((message) => t.app.announce(message));
  const ended = () => new Error("Review the changes before signing.");
  const requireAttempt = () => {
    if (!t.approval.owns(attempt)) throw ended();
  };
  let agreed = false;
  t.button.disabled = true;
  try {
    const run = async () => {
      requireAttempt();
      if (!(await t.app.session.firstSignatureDisclosure(t.description)))
        return;
      agreed = true;
      requireAttempt();
      const confirm = () => {
        if (!holdAttempt(t, attempt, navigationBefore)) throw ended();
      };
      const signed = await t.app.signer.sign(
        t.records.map((record, index) =>
          index === 0 ? { ...record, confirm } : record,
        ),
      );
      t.approval.save(attempt);
      t.inert.inert = false;
      t.committed?.();
      try {
        const result = await t.app.delivery.deliverGroup(
          signed.ids,
          signed.action,
        );
        if (!t.approval.owns(attempt)) return;
        t.after?.(result, navigationBefore);
        t.app.announce(announce.signed(result, t.success, t.saved));
      } finally {
        signed.action.release();
      }
    };
    const { key } = t.facts();
    await t.app.session.requireUnlocked(t.description, run, {
      key,
      refused(message) {
        if (key !== t.app.session.identity) t.outdated();
        throw new Error(message);
      },
    });
    if (!agreed && t.approval.owns(attempt) && t.facts().live)
      tell("Nothing was signed.", false);
  } catch (error) {
    const owned = t.approval.owns(attempt);
    // The words of a newer attempt are not replaced. An attempt that ended
    // because the person left is not a failed save.
    if (owned || t.approval.idle())
      tell(describe(error), owned && navigationCount() === navigationBefore);
  } finally {
    t.approval.end(attempt);
    if (!t.approval.frozen()) t.inert.inert = false;
    t.button.disabled = false;
    // A disabled button lost the focus. A reader who moved on keeps theirs.
    if (document.activeElement === document.body) t.button.focus();
  }
}
