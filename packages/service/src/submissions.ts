/** One local fact that a qualifying event first arrived through the public write route. */
export interface SubmissionFact {
  event: string;
  admitted_at: number;
  server: string;
}

/** Native definitions and rafsi claims qualify. The kind is derived again at read time. */
export function isSubmissionAction(
  header: { action?: Record<string, unknown> },
  actionValid: boolean,
): boolean {
  const action = header.action;
  if (!actionValid || action?.origin !== "native") return false;
  if (action.kind === "rafsi.publish") return true;
  return action.kind === "definition.publish" && Array.isArray(action.parents);
}
