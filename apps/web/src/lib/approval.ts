/**
 * One revision for a live preview.
 * The same check enables the button, accepts the submit, and allows the signature.
 * It does not know what the preview describes.
 */

export interface ApprovalFacts {
  /** The page that showed the preview is still the current page. */
  live: boolean;
  /** The preview can be signed. A failed test or a missing read is not ready. */
  ready: boolean;
  /** Every required approval for this preview is checked. */
  approved: boolean;
}

export interface ApprovalAttempt {
  readonly id: number;
  readonly revision: number;
}

export interface Approval {
  revision(): number;
  /** A change of the form. A box that returns to its old value is still a change. */
  advance(): void;
  /**
   * True when the facts allow a signature.
   * With an attempt, that attempt must still be the current one at its revision.
   */
  holds(facts: ApprovalFacts, attempt?: ApprovalAttempt): boolean;
  /** True when that attempt is still the current one at its revision. */
  owns(attempt: ApprovalAttempt): boolean;
  /** True when no attempt is in progress. The button requires this. */
  idle(): boolean;
  /** Starts an attempt when the form is idle and the facts hold. */
  begin(facts: ApprovalFacts): ApprovalAttempt | null;
  /** Ends this attempt. A newer attempt stays current. */
  end(attempt: ApprovalAttempt): void;
  /** Ends the current attempt. Returns false when there was none. */
  cancel(): boolean;
}

export function createApproval(): Approval {
  let revision = 0;
  let nextId = 1;
  let current: ApprovalAttempt | null = null;
  const owns = (attempt: ApprovalAttempt) =>
    current === attempt && attempt.revision === revision;
  return {
    revision: () => revision,
    advance() {
      revision += 1;
    },
    holds(facts, attempt) {
      if (!facts.live || !facts.ready || !facts.approved) return false;
      return attempt ? owns(attempt) : true;
    },
    owns,
    idle: () => current === null,
    begin(facts) {
      if (current || !facts.live || !facts.ready || !facts.approved) return null;
      const attempt = { id: nextId++, revision };
      current = attempt;
      return attempt;
    },
    end(attempt) {
      if (current === attempt) current = null;
    },
    cancel() {
      if (!current) return false;
      current = null;
      return true;
    },
  };
}
