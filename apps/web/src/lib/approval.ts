/**
 * One check for a live preview.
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
  /** The key that the preview or the approval was made for. */
  key: string | undefined;
}

export interface ApprovalAttempt {
  readonly revision: number;
}

export interface Approval {
  /** A change of the form. A box that returns to its old value is still a change. */
  advance(): void;
  /**
   * True when the facts allow a signature.
   * With an attempt, that attempt must still be the current one at its revision,
   * and its key must still be the one that signs.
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
  /** This attempt is signed and saved. Only a change allows another signature. */
  save(attempt: ApprovalAttempt): void;
  /** True while the form still holds what it signed and saved last. */
  saved(): boolean;
  /** The same check as the signature. A second call for this attempt stays frozen. */
  freeze(facts: ApprovalFacts, attempt: ApprovalAttempt): boolean;
  /** True after freeze until end or cancel of that attempt. */
  frozen(): boolean;
}

/** `signer` names the key that signs now. An approval never passes to another key. */
export function createApproval(signer: () => string | undefined): Approval {
  let revision = 0;
  let current: ApprovalAttempt | null = null;
  let held: ApprovalAttempt | null = null;
  let done: number | null = null;
  const owns = (attempt: ApprovalAttempt) =>
    current === attempt && attempt.revision === revision;
  const holds = (facts: ApprovalFacts, attempt?: ApprovalAttempt) => {
    if (!facts.live || !facts.ready || !facts.approved) return false;
    return attempt ? owns(attempt) && facts.key === signer() : true;
  };
  return {
    advance() {
      revision += 1;
    },
    holds,
    owns,
    idle: () => current === null,
    begin(facts) {
      if (current || done === revision || !holds(facts)) return null;
      const attempt = { revision };
      current = attempt;
      return attempt;
    },
    end(attempt) {
      if (current === attempt) current = null;
      if (held === attempt) held = null;
    },
    cancel() {
      if (!current) return false;
      held = null;
      current = null;
      return true;
    },
    save(attempt) {
      done = attempt.revision;
    },
    saved: () => done === revision,
    freeze(facts, attempt) {
      if (!holds(facts, attempt)) return false;
      held = attempt;
      return true;
    },
    frozen: () => held === current && current !== null && owns(current),
  };
}
