/**
 * What every page says about delivery. These functions are pure. The delivery
 * engine supplies the facts of each recipient, and a page draws the result.
 *
 * Three facts of a recipient stay apart: the last outcome, the work of this
 * tab for it, and what keeps an automatic attempt from it. So a running
 * lookup never hides a refusal, and a hold never looks like work.
 */
import { clockTime, describe, inDuration } from "../lib/format.ts";
import type { Envelope } from "../model/types.ts";
import {
  dependentIds,
  ownGraph,
  requiresLifecycleDelivery,
} from "./outbox-graph.ts";
import {
  labelIndex,
  resolvedLabel,
  type OutboxItem,
  type OutboxLabel,
  type PeerDelivery,
} from "./store.ts";

/** The last known result for one recipient. The work never changes it. */
export type Outcome =
  | "delivered"
  | "accepted, not saved"
  | "refused"
  | "refused, not saved"
  | "result not saved"
  | "send started"
  | "verifying"
  | "unknown"
  | "missing body"
  | "never sent"
  | "no address";
/** A phase of an attempt, or a turn of a user's action that is still to come. */
export type Work = "lookup" | "mark" | "send" | "turn";
/** The next request for a recipient. */
export type NextRequest = "receipt" | "send";
/** What keeps an automatic attempt away, apart from the work of this tab. */
export type Obstacle =
  | { kind: "save"; at: number }
  /** `at` is infinite until an unsaved result commits, or the time of a read. */
  | { kind: "earlier record"; at: number }
  | { kind: "no address" | "stopped" | "refused" | "connection" }
  | { kind: "wait"; at: number };
/** What the engine knows about one recipient beyond the saved row. */
export type PairFacts = {
  /** The outcome that still waits for its save. */
  unsaved?: PeerDelivery;
  /** The attempt that runs now. Its own send mark is no earlier try. */
  attempt?: string;
  work?: Work;
  obstacle?: Obstacle;
  /** Other work of this tab keeps automatic work away from the record. */
  held: boolean;
  /** A step failed in this tab, or the server asked for a wait. */
  waited: boolean;
  /** The next automatic request, and when it runs if nothing holds it. */
  next: { kind: NextRequest; at: number };
};
export type PairSummary = {
  peerId: string;
  label: string;
  outcome: Outcome;
  work?: Work;
  obstacle?: Obstacle;
  held: boolean;
  /** No step for the recipient failed before. The mark of a send is no failure. */
  untried: boolean;
  /** Nothing failed before, nothing is in the way, and the send is under way. */
  firstSend: boolean;
  /** The operation that the text names with a time. */
  next: { kind: NextRequest | "save"; at: number } | null;
  text: string;
};
/** The one summary of a record. Every page and announcement reads it. */
export type RecordSummary = {
  row: OutboxItem;
  pairs: PairSummary[];
  /** Every recipient has a saved acceptance. */
  delivered: boolean;
  /** Every recipient accepted, saved or not. */
  accepted: boolean;
  /** Some result still needs saving. */
  saving: boolean;
  /** Some outcome is not known. */
  unconfirmed: boolean;
  /** This tab works on some unfinished recipient. */
  working: boolean;
  /** The record belongs in the header count and in the Not delivered list. */
  listed: boolean;
};

/** The label of a recipient from the record's saved address. */
export function recipientLabel(item: OutboxItem, peerId: string): string {
  return (
    item.recipients?.[peerId]?.label ??
    `recipient "${peerId}" without a saved address`
  );
}

function outcomeOf(peer: PeerDelivery, facts: PairFacts): Outcome {
  const { unsaved } = facts;
  if (peer.state === "accepted") return "delivered";
  if ((unsaved ?? peer).failure === "unresolved") return "no address";
  if (unsaved)
    return unsaved.state === "accepted"
      ? "accepted, not saved"
      : unsaved.state === "refused"
        ? "refused, not saved"
        : "result not saved";
  if (peer.verifyReceipt) return "verifying";
  if (peer.state === "missing-body") return "missing body";
  if (peer.state !== "queued") return peer.state;
  return peer.sendStarted !== undefined && peer.sendAttempt !== facts.attempt
    ? "send started"
    : "never sent";
}
const isUntried = (peer: PeerDelivery, facts: PairFacts, outcome: Outcome) =>
  ["never sent", "send started"].includes(outcome) &&
  peer.attempts === 0 &&
  peer.failure === null &&
  !facts.waited;

/** The last known result, in one or two sentences. */
function outcomeText(peer: PeerDelivery, facts: PairFacts, outcome: Outcome) {
  const known = facts.unsaved ?? peer;
  switch (outcome) {
    case "delivered":
      return "Delivered.";
    case "accepted, not saved":
      return "The server accepted this record. This browser still needs to save the receipt.";
    case "refused, not saved":
      return `${known.error ?? "The server refused this record."} This browser still needs to save that answer.`;
    case "result not saved":
      return "The latest delivery result is not saved yet. This browser saves it before it contacts the server again.";
    case "send started":
      return "Delivery is unconfirmed. A send started, and the browser asks for the receipt before it sends again.";
    case "verifying":
      return "Delivery is unconfirmed. Receipt verification is pending.";
    case "unknown": {
      const cause =
        known.failure === "offline"
          ? "No connection to the server."
          : known.failure === "timeout"
            ? "The server did not answer."
            : (known.error ?? "The outcome is unknown.");
      return `${cause} The client asks whether the record arrived before it sends the same bytes again.`;
    }
    case "missing body":
      return (
        known.error ??
        "The server stored the signed header without its body. The complete record will be sent again."
      );
    case "refused":
      return known.error ?? "The server refused this record.";
    case "never sent":
      return known.attempts ? "Waiting to send again." : "Waiting to send.";
    case "no address":
      return `${known.error ?? "The recipient is not configured in this browser."} The signed bytes are kept here.${facts.unsaved ? " This browser still needs to save this result." : ""} This browser cannot send it. Export is the only path: save the record as a file and submit it with another client, then stop retrying here.`;
  }
}
const WORK_TEXT: Record<Work, string> = {
  send: "A send started. Its outcome is not confirmed yet.",
  lookup: "Checking whether the server already has this record.",
  mark: "Delivery is in progress.",
  turn: "Waiting for its turn in this delivery.",
};
const NEXT_TEXT = {
  save: "Next save attempt",
  receipt: "Next receipt check",
  send: "Next try",
};
const STOPPED = "Automatic delivery is stopped.";

function summarizePair(
  row: OutboxItem,
  peerId: string,
  facts: PairFacts,
  now: number,
): PairSummary {
  const peer = row.peers[peerId];
  const { work, obstacle, held } = facts;
  const outcome = outcomeOf(peer, facts);
  const untried = isUntried(peer, facts, outcome);
  let next: PairSummary["next"] = null;
  const timed = (operation: NonNullable<PairSummary["next"]>) => {
    next = operation;
    return `${NEXT_TEXT[operation.kind]} ${inDuration(operation.at - now)}.`;
  };
  /** What happens now or next. The first match wins. */
  const step = () => {
    if (work) return WORK_TEXT[work];
    if (obstacle?.kind === "save")
      return `${row.stopped ? `${STOPPED} ` : ""}${timed(obstacle)}`;
    if (obstacle?.kind === "earlier record")
      return obstacle.at === Infinity
        ? "This record waits until this browser saves a delivery result of an earlier record of the same group."
        : "This record waits until this browser can read an earlier record of the same group again.";
    if (obstacle?.kind === "no address") return "";
    if (obstacle?.kind === "stopped") return STOPPED;
    if (obstacle?.kind === "refused")
      return "Retries are paused until you try again.";
    if (obstacle?.kind === "connection") return "Waiting for a connection.";
    if (held && !obstacle)
      return "Delivery of this record continues after the delivery that runs now.";
    return timed(facts.next);
  };
  const then = outcome === "delivered" ? "" : step();
  // For a record that was never sent, the work alone tells its state. The
  // mark of a running send replaces every other earlier outcome too.
  const alone =
    work === "send" ||
    (outcome === "never sent" &&
      (work !== undefined || obstacle?.kind === "connection"));
  return {
    peerId,
    label: recipientLabel(row, peerId),
    outcome,
    ...(work ? { work } : {}),
    ...(obstacle ? { obstacle } : {}),
    held,
    next,
    text: [alone ? "" : outcomeText(peer, facts, outcome), then]
      .filter(Boolean)
      .join(" "),
    untried,
    firstSend:
      untried &&
      outcome === "never sent" &&
      !obstacle &&
      (work !== undefined || !held),
  };
}
export function summarize(
  row: OutboxItem,
  facts: Record<string, PairFacts>,
  now: number,
): RecordSummary {
  const pairs = Object.keys(row.peers).map((peerId) =>
    summarizePair(row, peerId, facts[peerId], now),
  );
  const unfinished = pairs.filter(({ outcome }) => outcome !== "delivered");
  const delivered = pairs.length > 0 && !unfinished.length;
  return {
    row,
    pairs,
    delivered,
    accepted:
      pairs.length > 0 &&
      unfinished.every(({ outcome }) => outcome === "accepted, not saved"),
    saving: unfinished.some(({ obstacle }) => obstacle?.kind === "save"),
    unconfirmed: unfinished.some(({ outcome }) =>
      ["send started", "verifying", "unknown"].includes(outcome),
    ),
    working: unfinished.some(({ work }) => work !== undefined),
    // A record without recipients has no send, so it is listed.
    listed:
      !delivered &&
      !(unfinished.length && unfinished.every(({ firstSend }) => firstSend)),
  };
}

/** The header marker shows how many records the Not delivered list holds. */
export function headerModel(records: RecordSummary[]): number {
  return records.filter(({ listed }) => listed).length;
}

/**
 * The line under the judgment arrows about the unfinished records among the
 * heads of the judgment. A record that needs only a send is "not delivered
 * yet". Any other state names the Not delivered page. A record that every
 * recipient accepted needs no line, also while its receipt is not saved yet.
 */
export function judgmentLabel(heads: RecordSummary[]): string {
  const waiting = heads.filter(({ accepted }) => !accepted);
  const lines = waiting.map(({ row, pairs, unconfirmed }) => {
    const { value } = JSON.parse(row.transport).envelope.header.action;
    const judgment =
      value === "bless"
        ? "endorsement"
        : value === "curse"
          ? "opposition"
          : "clear";
    const has = (...outcomes: Outcome[]) =>
      pairs.some(({ outcome }) => outcomes.includes(outcome));
    const state = row.stopped
      ? "stopped"
      : has("refused", "refused, not saved")
        ? "refused"
        : has("no address")
          ? "not possible"
          : unconfirmed || has("result not saved")
            ? "not confirmed"
            : undefined;
    return state
      ? `Delivery of your ${judgment} is ${state}. See Not delivered.`
      : `Your ${judgment} is not delivered yet.`;
  });
  // Several heads can have the same choice and the same state.
  return [...new Set(lines)].join(" ");
}

export type GroupStatus =
  | "unavailable"
  | "missing"
  | "in progress"
  | "saving"
  | "unconfirmed"
  | "not delivered"
  | "delivered";
const HEADLINES: Record<GroupStatus, string> = {
  unavailable: "Saved. Delivery state unavailable.",
  missing: "Saved. Some records are missing here.",
  "in progress": "Saved. Sending.",
  saving: "Saved. A delivery result still needs saving.",
  unconfirmed: "Saved. Outcome unconfirmed.",
  "not delivered": "Saved. Not delivered yet.",
  delivered: "Published.",
};
/**
 * One saved publication. A page names the records that it expects, and says
 * whether its own Try now runs. Only that action and a first delivery are
 * progress. An automatic attempt after a failure changes only the lines, so
 * the page keeps the outcome that the reader knows, and its controls.
 */
export function groupSummary(
  records: RecordSummary[],
  expected: string[],
  trying = false,
) {
  const unfinished = records.filter(({ delivered }) => !delivered);
  const first = unfinished.every(({ pairs }) =>
    pairs.every(({ outcome, untried }) => outcome === "delivered" || untried),
  );
  const unconfirmed = unfinished.filter((record) => record.unconfirmed);
  // A saved ID whose row is gone is no evidence of delivery.
  const missing = expected.filter(
    (id) => !records.some(({ row }) => row.id === id),
  ).length;
  const status: GroupStatus = !records.length
    ? "unavailable"
    : missing
      ? "missing"
      : (trying || first) && unfinished.some(({ working }) => working)
        ? "in progress"
        : unfinished.some(({ saving }) => saving)
          ? "saving"
          : unconfirmed.length
            ? "unconfirmed"
            : unfinished.length
              ? "not delivered"
              : "delivered";
  const again =
    "Publishing again would create a second definition. Use the saved records to continue delivery.";
  const explanations: Record<GroupStatus, string> = {
    unavailable:
      "This browser could not find these signed records in its outbox. Open Not delivered to check them.",
    missing: `${missing} of ${expected.length} signed records of this publication are no longer in this browser's outbox. This page cannot confirm their delivery.`,
    "in progress": `All ${records.length} signed records are saved in this browser. Delivery is in progress.`,
    saving: `This browser could not save a delivery result yet. It keeps the exact signed bytes and keeps trying to save the result. ${again}`,
    unconfirmed: unconfirmed.every(({ row }) => row.stopped)
      ? `This browser keeps the exact signed bytes. Automatic delivery is stopped, so it does not check the receipt until you resume or try now. ${again}`
      : `This browser keeps the exact signed bytes and will check the receipt again when online. ${again}`,
    "not delivered": `${unfinished.length} of ${records.length} signed records have unfinished delivery. This browser keeps their exact bytes. ${again}`,
    delivered: `All ${records.length} signed records were accepted.`,
  };
  const labels = labelIndex(records.map(({ row }) => row));
  return {
    status,
    /** The page offers another try and the link to Not delivered. */
    failed: !["unavailable", "in progress", "delivered"].includes(status),
    headline: HEADLINES[status],
    explanation: explanations[status],
    lines: records.map(({ row, pairs }) => {
      const label = resolvedLabel(row, labels);
      return `${label.action} ${label.subject}: ${pairs.map(({ text }) => text).join(" ")}`;
    }),
  };
}

/** Whether a stopped record can be discarded, or why it stays. */
export type DiscardState = "leaf" | "dependent" | "lifecycle" | "unavailable";
export type OutboxControl = "try" | "stop" | "resume" | "export" | "discard";
export type OutboxRow = {
  record: RecordSummary;
  label: OutboxLabel;
  lines: string[];
  controls: OutboxControl[];
  /** This tab works for the record now, so another try is not available. */
  busy: boolean;
  /** Only a stopped record has this state. */
  discard?: DiscardState;
};
const DISCARD_TEXT: Record<DiscardState, string> = {
  leaf: "This browser is still saving a delivery result. Discard is available after it is saved.",
  lifecycle:
    "This lifecycle record must be delivered. Resume it or save it as a file.",
  dependent:
    "Later records depend on this record. Resume it or save it as a file.",
  unavailable:
    "Local history is unavailable. Resume this record or save it as a file.",
};
/** The Not delivered page. `own` is null while the own history is unreadable. */
export function outboxModel(records: RecordSummary[], own: Envelope[] | null) {
  const items = records.map(({ row }) => row);
  const listed = records.filter((record) => record.listed);
  const labels = labelIndex(items);
  const dependents = new Map<string, Set<string> | null>();
  const discardState = (row: OutboxItem): DiscardState => {
    try {
      if (requiresLifecycleDelivery(row)) return "lifecycle";
      let known = dependents.get(row.identity);
      if (known === undefined) {
        known = null;
        dependents.set(row.identity, known);
        if (own) known = dependentIds(ownGraph(items, own, row.identity));
        dependents.set(row.identity, known);
      }
      return !known ? "unavailable" : known.has(row.id) ? "dependent" : "leaf";
    } catch {
      // An unreadable local record stays available for export.
      return "unavailable";
    }
  };
  const rows = listed.map((record): OutboxRow => {
    const { row, pairs } = record;
    const several = pairs.length > 1;
    const lines = pairs.map(({ peerId, label, text }) => {
      const last = row.peers[peerId].lastAttempt;
      return `${several ? `${label}: ` : ""}${last ? `Last try ${clockTime(new Date(last))}. ` : ""}${text}`;
    });
    const label = resolvedLabel(row, labels);
    const busy = pairs.some(({ work, held }) => work !== undefined || held);
    if (!row.stopped)
      return { record, label, lines, controls: ["try", "stop"], busy };
    const discard = discardState(row);
    const allowed = discard === "leaf" && !record.saving;
    return {
      record,
      label,
      lines: [...lines, "Stopped", ...(allowed ? [] : [DISCARD_TEXT[discard]])],
      controls: ["resume", "export", ...(allowed ? ["discard" as const] : [])],
      busy,
      discard,
    };
  });
  const waiting = listed.filter(({ row }) => !row.stopped);
  const pairs = waiting.flatMap(({ row, pairs }) =>
    pairs.map((pair) => ({ ...pair, failure: row.peers[pair.peerId].failure })),
  );
  const some = (...outcomes: Outcome[]) =>
    pairs.some(
      ({ outcome, obstacle }) =>
        obstacle?.kind !== "save" && outcomes.includes(outcome),
    );
  const reasons = [
    some("no address") &&
      "Some records have no saved recipient address. This browser cannot send them. Export them to use another client.",
    // The same condition as in the row. While this tab works for a recipient,
    // the paragraph does not ask for a try that already runs.
    pairs.some(
      ({ outcome, obstacle, work }) =>
        outcome === "refused" && obstacle?.kind === "refused" && !work,
    ) &&
      "A server refused some records. Sends to those recipients wait until you try again.",
    some("missing body") &&
      "A server stored a signed header without its required body.",
    listed.some(({ saving }) => saving) &&
      "This browser could not save some delivery results yet. It keeps trying to save them, also while a record is stopped, and contacts no server for those recipients until then.",
    some("unknown") &&
      `Some delivery outcomes are unknown. ${pairs.some(({ outcome, failure }) => outcome === "unknown" && failure === "offline") ? "No connection to the server was reported for some records. " : ""}The client asks for receipts before it sends the same bytes again.`,
    some("send started", "verifying") &&
      "Some delivery outcomes are unconfirmed. The browser asks for their receipts before it sends the same bytes again.",
    some("never sent") &&
      (pairs.some(({ obstacle }) => obstacle?.kind === "connection")
        ? "Some records wait for a connection."
        : "Some records wait for another attempt."),
    waiting.length > 0 &&
      "Waiting records stay in this browser. Eligible retries continue while the app is open. A closed browser does not deliver in the background.",
    listed.length > waiting.length &&
      "Stopped records stay in this browser. Automatic sends stay paused until you select Resume. A send you already requested can still start.",
  ];
  return {
    rows,
    reasons: reasons.filter(Boolean).join(" "),
    /**
     * The file protects signed work against the loss of browser data. So it
     * holds every record without a saved acceptance from every recipient,
     * also a record that the list does not show.
     */
    file: {
      items: records
        .filter(({ delivered }) => !delivered)
        .map(({ row }) => row),
      before:
        "Clearing browser data would lose every signed record that is not saved here as delivered. The file holds all of these records, also a record that this list does not show. ",
      after:
        " to send from another device. A closed browser does not deliver in the background.",
    },
    delivered: records
      .filter(({ delivered }) => delivered)
      .map(({ row }) => row),
  };
}

/** Both events of a handover. A record is absent when its row is gone. */
export function handoverModel(
  transfer: RecordSummary | undefined,
  accept: RecordSummary | undefined,
) {
  const word = (record: RecordSummary | undefined) => {
    if (!record) return "unavailable in this browser";
    if (record.accepted) return "accepted, saving the receipt";
    if (record.saving)
      return record.row.stopped
        ? "stopped, saving a delivery result"
        : "saving a delivery result";
    if (record.row.stopped) return "stopped";
    if (record.pairs.some(({ outcome }) => outcome === "refused"))
      return "refused";
    return record.unconfirmed ? "unconfirmed" : "waiting";
  };
  const line = (name: string, record: RecordSummary | undefined) =>
    record
      ? `${name}: ${record.pairs.map(({ label, text }) => `${label}: ${text}`).join(" ")}`
      : `${name}: not in this browser's outbox.`;
  const complete = Boolean(transfer?.delivered && accept?.delivered);
  return {
    complete,
    headline: complete
      ? "Handover complete. The new key is active, and the old key is retired."
      : transfer?.accepted && accept?.accepted
        ? "Both events were accepted. This browser still needs to save a receipt."
        : transfer?.delivered
          ? `Old key retired, acceptance ${word(accept)}.`
          : accept?.delivered
            ? `Acceptance delivered, transfer ${word(transfer)}.`
            : word(transfer) === "waiting" && word(accept) === "waiting"
              ? "Old key retired locally. Both events are waiting to upload."
              : `Old key retired locally. Transfer ${word(transfer)}, acceptance ${word(accept)}.`,
    lines: [line("Transfer", transfer), line("Acceptance", accept)],
  };
}

/** What an action established about one record that its caller named. */
export type MemberResult = {
  id: string;
  /**
   * "gone" needs a read or a transaction that found no row. "not read" means
   * that every read failed, so nothing is known.
   */
  record: RecordSummary | "gone" | "not read";
  /** A delivery result of the record still needs saving. */
  saving: boolean;
};
export type ActionResult = {
  members: MemberResult[];
  /** The first failure, with its record. The record can be delivered later. */
  error?: { id: string; error: unknown };
};
export const isDelivered = ({ record }: MemberResult) =>
  typeof record === "object" && record.delivered;

export const GONE = "This record is no longer in this browser's outbox.";
/** The announcement of an action, from its result alone. */
export const announce = {
  /** `published` needs a saved acceptance from every recipient of each record. */
  signed: ({ members }: ActionResult, published: string, saved: string) =>
    members.length > 0 && members.every(isDelivered) ? published : saved,
  tryNow({ members: [{ record }], error }: ActionResult): string {
    if (record === "gone") return GONE;
    if (record === "not read") return describe(error?.error);
    return record.delivered
      ? "Delivered."
      : record.accepted
        ? "The server accepted this record. This browser still needs to save the receipt."
        : record.saving
          ? "This browser still needs to save a delivery result. The row shows the next step."
          : record.unconfirmed
            ? "Delivery is unconfirmed. The row shows the next step."
            : "Still not delivered. The row shows the latest outcome.";
  },
  resume({ members: [{ record, saving }], error }: ActionResult): string {
    if (record === "gone") return GONE;
    // A failure after the commit of Resume is a delivery outcome.
    if (!error || (record !== "not read" && !record.row.stopped))
      return "Delivery resumed with the same signed bytes and recipients.";
    return saving
      ? "This browser still needs to save a delivery result. The row shows the latest state."
      : describe(error.error);
  },
  // A Stop that did not save leaves automatic delivery active. Say so.
  stop: ({ error }: ActionResult): string =>
    error
      ? `Stop did not take effect. ${describe(error.error)}`
      : "Stopped. The signed record and its receipts stay in this browser. Stop affects only this record. Records that depend on it keep their own state; use the controls on their rows. This does not retract a public record or cancel a request already in flight.",
  discard: ({ error }: ActionResult): string =>
    error
      ? describe(error.error)
      : "Discarded the local signed record and its receipts. Server copies stay public.",
  /** Undefined when the page of the saved publication says it all. */
  groupRetry: ({ members, error }: ActionResult): string | undefined =>
    members.some(({ saving }) => saving)
      ? "This browser still needs to save a delivery result. It keeps trying."
      : members.some(({ record }) => record === "not read")
        ? describe(error?.error)
        : undefined,
};
