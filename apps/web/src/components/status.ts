/**
 * The status of a native definition on its full card: what the snapshot says to
 * everyone, and Retire and Restore for the author. The two answers stay apart.
 * The word answer gives the public status. The author's own signed records
 * only guard the next signature, and no public label ever follows them.
 */
import { button, describe, disclosure, el, link, p, text } from "../lib/dom.ts";
import { onePress } from "../lib/double-press.ts";
import { onDisconnect } from "../lib/lifetime.ts";
import { actsOn, redraw } from "../lib/redraw.ts";
import type { App, OwnChange } from "../app/context.ts";
import { navigate, routes, type RenderContext } from "../app/router.ts";
import {
  forgetWord,
  getIdentity,
  getReceipt,
  getWord,
  localPeer,
  MaterializationPendingError,
  viewPending,
  type LoadedRecord,
  getManifest,
  RequestError,
} from "../data/api.ts";
import { savedPeer, type DeliveryNews } from "../data/delivery.ts";
import { announce } from "../data/delivery-summary.ts";
import {
  keyChain,
  snapshotExpired,
  statusChoices,
  type OwnHistory,
  type StatusChoice,
  type StatusValue,
} from "../data/history.ts";
import type { OutboxItem } from "../data/store.ts";
import {
  identityId,
  type DefinitionBody,
  type PublicationStatus,
  type WordResponse,
} from "../model/types.ts";
import { confirmSheet } from "./confirm-sheet.ts";
import { wantsRankingInputs } from "./localview.ts";
import {
  choiceDetail,
  choiceSpeech,
  definitionTarget,
  type ChoiceDescription,
} from "./choice-description.ts";

const CHOICES = {
  deprecated: {
    verb: "Retire",
    doing: "Retiring",
    requested: "You signed a request to retire this definition.",
    title: "Retire this definition?",
    effect:
      "Readers still see this definition below the others, marked Retired. Search hides it unless readers include retired results. Its votes stop counting.",
  },
  active: {
    verb: "Restore",
    doing: "Restoring",
    requested: "You signed a request to restore this definition.",
    title: "Restore this definition?",
    effect: "Its votes can count again.",
  },
};
const CHANGED =
  "The status or key history changed. Refresh the status and choose again.";
const REFUSED = `This attempt signed nothing. ${CHANGED}`;
const SENDING = "Sending your status record…";

type Definition = LoadedRecord<DefinitionBody>;
const statusOf = (word: WordResponse | null, id: string) =>
  word?.statuses.find((status) => status.event === id);

/**
 * What retiring this definition does to the word's rafsi, from the whole
 * word's statuses and assignments in this snapshot and view, across languages.
 * Null when another active definition or no eligible pair keeps the rafsi as
 * they are. Incomplete evidence gives the uncertain sentence.
 */
function rafsiWarning(word: WordResponse, id: string): string | null {
  const active = word.statuses.filter((status) => status.state === "active");
  if (active.some((status) => status.event !== id)) return null;
  if (!word.assignments.length) return null;
  // Every pair already inactive: retiring changes nothing for the rafsi.
  if (word.assignments.every((assignment) => assignment.status === "inactive"))
    return null;
  const incomplete =
    word.assignments.some((assignment) => assignment.status === "unknown") ||
    word.statuses.some(
      (status) => status.state !== "active" && status.state !== "deprecated",
    );
  if (incomplete)
    return "If this is the last active definition, its rafsi may become inactive.";
  const eligible = word.assignments.some(
    (assignment) => assignment.status === "eligible",
  );
  const lastActive = active.length === 1 && active[0].event === id;
  if (eligible && lastActive)
    return "Retiring the last active definition also makes the word's rafsi inactive.";
  return null;
}

/** What the snapshot says to every reader, apart from the byline. */
function publicText(status: PublicationStatus | undefined): string[] {
  if (!status || status.state === "unavailable")
    return ["The status is unavailable in this view."];
  if (status.state === "uncertain")
    return [
      status.reasons.includes("contested_status_authority")
        ? "The key handover is in dispute. This definition is left out of the ranking."
        : "This server lacks the key history it needs to decide the status. This definition is left out of the ranking.",
    ];
  return [
    status.state === "conflicted" &&
      "The status records disagree. This definition is left out of the ranking until the author chooses a status.",
    status.authority === "none" &&
      "No key can change this status in this view.",
    status.authority === "uncertain" &&
      "Control of this definition is in dispute.",
  ].filter((line) => line !== false);
}

/** The person that a key acts for, or null when the key can no longer act. */
type Actor = string | null;
const actors = new WeakMap<WordResponse, Map<string, Promise<Actor>>>();
/** Every card of a page shares one answer about the key, at the page's pin. */
function actorOf(identity: string, word: WordResponse): Promise<Actor> {
  let answers = actors.get(word);
  if (!answers) actors.set(word, (answers = new Map()));
  let answer = answers.get(identity);
  if (!answer) {
    const { snapshot, view } = word;
    answer = getIdentity(identity, { snapshot, view }).then((key) => {
      const flags = [key.retired, key.compromised, key.suspended];
      if (
        flags.some((flag) => typeof flag !== "boolean") ||
        !(key.successor === null || identityId(key.successor))
      )
        throw new Error("The server returned an invalid identity response.");
      return flags.includes(true) || key.successor ? null : key.actor;
    });
    answers.set(identity, answer);
  }
  return answer;
}

/** What the author signed for a definition, and what the author can sign. */
interface Decision {
  /** Everything that a confirmation relies on. The signer compares it again. */
  facts: string;
  heads: StatusChoice[];
  /** The own records go beyond the page snapshot. */
  ahead: boolean;
  /** The one value of these records, or null for none or a conflict. */
  value: StatusValue | null;
  offers: StatusValue[];
  problem?: "unconfirmed" | "changed";
}
/** `actor` is undefined when the home server gave no usable answer. */
function decide(
  { envelope }: Definition,
  status: PublicationStatus,
  history: OwnHistory,
  actor: Actor | undefined,
  word: WordResponse,
): Decision {
  const { id, header } = envelope;
  const native = header.issuer === history.identity;
  const chain = native ? [history.identity] : keyChain(history);
  const heads = statusChoices(history, id);
  const values = new Set(heads.map((head) => head.value));
  const covered = status.frontier.every((event) => {
    const action = history.events.get(event)?.header.action;
    return (
      action?.kind === "status.set" &&
      action.target === id &&
      !history.invalidActions?.has(event)
    );
  });
  const ahead =
    covered && heads.map((head) => head.id).join() !== status.frontier.join();
  const decision: Decision = {
    facts: JSON.stringify([
      chain,
      actor,
      status.authority,
      status.controller,
      status.state,
      status.frontier,
      heads,
      rafsiWarning(word, id),
    ]),
    heads,
    ahead,
    value: values.size === 1 ? heads[0].value : null,
    offers: [],
  };
  if (!controllable(status)) return decision;
  const proved =
    history.events.has(id) &&
    (native ? (history.currentComplete ?? history.complete) :
      history.complete && chain.includes(header.issuer) && chain.at(-1) === status.controller);
  if (actor !== undefined && actor !== status.controller) return decision;
  if (!proved || actor === undefined)
    return { ...decision, problem: "unconfirmed" };
  if (!covered) return { ...decision, problem: "changed" };
  if (values.size > 1) decision.offers = ["deprecated", "active"];
  else if (!ahead)
    decision.offers = [status.state === "active" ? "deprecated" : "active"];
  return decision;
}
const controllable = ({ authority, controller, state }: PublicationStatus) =>
  authority === "native" &&
  controller !== null &&
  ["active", "deprecated", "conflicted"].includes(state);

/** Pages whose snapshot had a record that the cached own history lacked. */
const readAgain = new WeakSet<WordResponse>();
/** Records whose acceptance already refreshed a page of this tab. */
const refreshed = new Set<string>();
/** The definition that keeps the focus through its own page refresh. */
let returning: string | null = null;

/**
 * The parts of a card: `notes` is the public status, `own` is the author's
 * saved choice with its delivery, and `actions` belongs beside Revise.
 */
export function definitionStatus(
  app: App,
  article: HTMLElement,
  record: Definition,
  word: WordResponse | null,
  context: RenderContext,
) {
  const { id, header } = record.envelope;
  const wordKey = String(header.action.word);
  const status = statusOf(word, id);
  const notes = el(
    "div",
    { class: "definition-status small" },
    ...publicText(status).map((line) => p(line)),
  );
  const own = el("div", {
    class: "definition-status own-status small",
    ...onePress,
  });
  const actions = el("span", { class: "status-actions", ...onePress });
  const parts = { notes, own, actions };
  let decision: Decision | null = null;
  const branches = el("ul");
  const paintBranches = () =>
    redraw(
      branches,
      status!.frontier.map((event) =>
        choiceItem(
          decision?.heads.find((head) => head.id === event) ?? { id: event },
          routes.definition(event),
        ),
      ),
    );
  if (
    status?.frontier.length &&
    (status.state === "conflicted" ||
      status.state === "uncertain" ||
      status.authority === "uncertain")
  ) {
    paintBranches();
    notes.append(disclosure("Status records", () => branches));
  }
  if (returning === id) {
    returning = null;
    article.tabIndex = -1;
    // The page appends the card in the task that builds it.
    if (!context.again) queueMicrotask(() => context.focus(article));
  }
  if (!word || !status || !record.body) {
    own.dataset.ownRead = "";
    return parts;
  }

  // Each status button names its own definition, so two cards of one word differ.
  const spoken = choiceSpeech(definitionTarget(record.body, id));
  /** From the approval until the page shows the new choice. */
  let signing: StatusValue | null = null;
  /** The new record is saved. A history read that holds it still runs. */
  let saved = false;
  let refreshing = false;
  /** What the home server says about a choice that the page does not show. */
  let result: "pending" | "inert" | "unknown" | null = null;
  let message = "";
  let markup = "";
  let sent = "";

  const deliveryText = () => {
    if (saved) return SENDING;
    const waiting = app.delivery.unfinished(
      decision?.heads.map((head) => head.id) ?? [],
    );
    if (!waiting.length) return "";
    return waiting.some((summary) => summary.listed)
      ? "Delivery is incomplete."
      : SENDING;
  };
  const paint = () => {
    const nodes: HTMLElement[] = [];
    const line = (about: string, ...children: (Node | string)[]) =>
      nodes.push(actsOn(el("p", {}, ...children), about));
    const choice = saved ? signing : decision?.ahead ? decision.value : null;
    const disagree = !choice && decision?.ahead && decision.heads.length > 0;
    const delivery = deliveryText();
    // The page can show the choice while another server still lacks it.
    const open = delivery !== "" && delivery !== SENDING;
    const outbox = () => [
      `${delivery} See `,
      link("Not delivered", routes.outbox, { class: "touch-link" }),
      ".",
    ];
    if (choice) {
      const parts: (Node | string)[] = [CHOICES[choice].requested];
      if (open) parts.push(" ", ...outbox());
      else if (delivery) parts.push(` ${delivery}`);
      if (delivery !== SENDING && result)
        parts.push(
          result === "pending"
            ? " This server stored your record. Its view is still updating."
            : result === "inert"
              ? " This record has no effect in this view. "
              : " This view does not show the result yet.",
        );
      if (delivery !== SENDING && result === "inert")
        parts.push(
          ...decision!.heads.map((head) =>
            recordLink(head, routes.definition(head.id)),
          ),
        );
      line("choice", ...parts);
    } else if (disagree) {
      line("disagree", "Your saved status records disagree.");
      nodes.push(
        el(
          "ul",
          {},
          ...decision!.heads.map((head) =>
            choiceItem(
              head,
              app.delivery.unfinished([head.id]).length
                ? routes.outbox
                : routes.definition(head.id),
            ),
          ),
        ),
      );
    } else if (decision?.offers.length === 2)
      line("conflict", "Your devices disagree. Choose which status to keep.");
    if (open && !choice) line("delivery", ...outbox());
    if (decision?.problem === "unconfirmed" && !message)
      line(
        "problem",
        "Could not confirm which key controls this definition. Connect and refresh the status.",
      );
    if (decision?.problem === "changed" && !message) line("problem", CHANGED);
    if (message) line("message", message);
    if (choice || disagree || decision?.problem || message)
      nodes.push(
        actsOn(
          button("Refresh status", () => void refresh(), {
            class: "btn btn-quiet",
          }),
          "refresh",
        ),
      );
    const sync = () => {
      for (const node of own.querySelectorAll("button"))
        node.setAttribute("aria-disabled", String(refreshing));
      for (const node of actions.querySelectorAll("button"))
        node.disabled = signing !== null;
    };
    const buttons = (decision?.offers ?? []).map((value) =>
      actsOn(
        button(CHOICES[value].verb, () => void choose(value), {
          class: "btn btn-quiet",
          style: "font-size:14px",
          "aria-label": `${CHOICES[value].verb} ${spoken}`,
        }),
        value,
      ),
    );
    // Delivery news can come often. The same content stays as it is.
    const next = [...nodes, ...buttons].map((node) => node.outerHTML).join("");
    if (next !== markup) {
      markup = next;
      redraw(own, nodes, sync);
      redraw(actions, buttons, sync);
    }
    sync();
    // The home server can know more after each step of the delivery.
    if (choice && !saved && delivery !== sent) {
      sent = delivery;
      if (delivery !== SENDING) void readResult();
    }
  };

  let resultReads = 0;
  const readResult = async () => {
    const current = ++resultReads;
    const ids = decision!.heads
      .map((head) => head.id)
      .filter((event) => !status.frontier.includes(event));
    const receipts = await Promise.all(
      ids.map((event) =>
        getReceipt(event, { signal: context.signal, cache: "no-store" }).catch(
          () => null,
        ),
      ),
    );
    if (current !== resultReads || released) return;
    result = receipts.some((receipt) => receipt && viewPending(receipt))
      ? "pending"
      : receipts.every(
            (receipt) =>
              receipt?.snapshot === word.snapshot &&
              ["inert", "suspended"].includes(receipt.interpretation),
          )
        ? "inert"
        : "unknown";
    paint();
  };

  /** Reads the author's side. Null means that the card is not the author's. */
  const readDecision = async (): Promise<Decision | null> => {
    const identity = app.session.identity;
    if (!identity) return null;
    const history: OwnHistory = (await app.own.history(header.issuer !== identity)) ?? {
      identity,
      snapshot: null,
      frontier: [],
      storedHeads: [],
      events: new Map(),
      complete: false,
    };
    // Apart from the proved keys, only a key that accepted a handover which
    // this read could not follow can still turn out to control the definition.
    if (
      !keyChain(history).includes(header.issuer) &&
      (history.complete ||
        ![...history.events.values()].some(
          ({ id, header }) =>
            !history.invalidActions?.has(id) &&
            header.issuer === identity &&
            header.action.kind === "identity.accept",
        ))
    )
      return null;
    const actor =
      !controllable(status) || (await app.session.signingDisabled(identity))
        ? null
        : await actorOf(identity, word).catch(() => undefined);
    return decide(record, status, history, actor, word);
  };
  let reads = 0;
  let released = false;
  const read = async ({ restated }: OwnChange = {}) => {
    const current = ++reads;
    delete own.dataset.ownRead;
    const identity = app.session.identity;
    if (signing && restated?.has(id)) {
      saved = true;
      app.announce(`${CHOICES[signing].requested} ${SENDING}`);
      paint();
    }
    const next = await readDecision().catch(() => null);
    if (released || current !== reads || identity !== app.session.identity)
      return;
    if (next?.problem === "changed" && !readAgain.has(word)) {
      readAgain.add(word);
      app.own.invalidate();
      return;
    }
    decision = next;
    if (saved) {
      saved = false;
      signing = null;
    }
    result = null;
    sent = "none";
    if (branches.children.length) paintBranches();
    paint();
    // A card without a choice looks the same before and after this read.
    own.dataset.ownRead = "";
  };

  /** Reads the page and the own history again, then draws the whole page. */
  const refresh = async (automatic = false) => {
    if (refreshing) return;
    refreshing = true;
    message = "";
    paint();
    try {
      forgetWord(wordKey);
      await getWord(wordKey, {
        fresh: true,
        inputs: wantsRankingInputs(app),
        signal: context.signal,
      });
      if (!context.live()) return;
      app.own.invalidate();
      // The reader can already decide about something else in a dialog.
      if (automatic && document.querySelector("dialog[open]")) return;
      returning = id;
      app.session.preserveStatusOnce = true;
      navigate(location.pathname + location.search + location.hash, {
        replace: true,
      });
    } catch (error) {
      if (!context.live()) return;
      app.own.invalidate();
      // A saved choice says by itself that the view is still updating.
      if (!(error instanceof MaterializationPendingError && decision?.ahead)) {
        message = "Could not update the status. Try again.";
        app.announce(message);
      }
    } finally {
      refreshing = false;
      if (!released) paint();
    }
  };

  const choose = async (value: StatusValue) => {
    const approved = decision;
    const identity = app.session.identity;
    if (signing || !identity || !approved?.offers.includes(value)) return;
    const { verb, doing, title, effect, requested } = CHOICES[value];
    const { spelling } = record.body!.word;
    const target = definitionTarget(record.body, id);
    target.details.push(["Signing key", identity]);
    const warning = value === "deprecated" ? rafsiWarning(word, id) : null;
    const choice: ChoiceDescription = {
      label: `${doing} ${target.name}`,
      detail: () => choiceDetail(target),
    };
    article.tabIndex = -1;
    const accepted = await confirmSheet(context, {
      title,
      lines: [
        p(target.name),
        choiceDetail(target),
        effect,
        ...(warning ? [warning] : []),
        "Your choice is a public signed record. This signed record is permanent.",
        ...(approved.offers.length === 2
          ? [
              "This choice follows all the status records shown here.",
              el("ul", {}, ...approved.heads.map((head) => choiceItem(head))),
            ]
          : []),
        "If the connection fails, this browser can use saved history. It can miss changes from other devices.",
      ],
      confirm: verb,
      fallbackFocus: article,
    });
    if (!accepted) return;
    const requireApproval = () => {
      if (!context.live())
        throw new Error("You left the page. Nothing was signed.");
      if (identity !== app.session.identity) throw new Error(REFUSED);
    };
    try {
      requireApproval();
      const run = async () => {
        if (!(await app.session.firstSignatureDisclosure(choice)))
          return;
        requireApproval();
        signing = value;
        message = "";
        paint();
        const outcome = await app.signer.publish([
          {
            action: { kind: "status.set", target: id, value },
            body: null,
            label: { subject: spelling },
            currentAuthor: header.issuer,
            async checkHistory(history) {
              const now = await decideAt(history, identity).catch((error) => {
                throw snapshotExpired(error) ? new Error(REFUSED) : error;
              });
              requireApproval();
              if (now?.facts !== approved.facts || !now.offers.includes(value))
                throw new Error(REFUSED);
            },
          },
        ]);
        forgetWord(wordKey);
        app.announce(
          announce.signed(
            outcome,
            requested,
            `${requested} Delivery is incomplete. See Not delivered.`,
          ),
        );
      };
      await app.session.requireUnlocked(choice, run, {
        key: identity,
        refused(reason) {
          throw new Error(reason);
        },
      });
    } catch (error) {
      // After the save, only a history read that holds the record ends this.
      if (!saved) signing = null;
      message = describe(error);
      app.announce(message);
      if (!released) paint();
    }
  };
  /**
   * The decision on the history that supplies the new parents. Online, the
   * status and the key come from the last evaluated snapshot. Offline, or
   * while the server has no evaluation, the card already established them.
   */
  const decideAt = async (history: OwnHistory, identity: string) => {
    const at = history.snapshot
      ? await getManifest()
          .then(({ snapshot }) =>
            snapshot === word.snapshot
              ? word
              : getWord(wordKey, { snapshot, view: word.view }),
          )
          .catch((error) => {
            if (error instanceof RequestError && error.code === "starting")
              return word;
            throw error;
          })
      : word;
    const now = statusOf(at, id);
    return (
      now && decide(record, now, history, await actorOf(identity, at), at)
    );
  };

  /** Follows each delivery step, and the first acceptance by the home server. */
  const follow = (news: DeliveryNews) => {
    paint();
    if (news.kind !== "rows" || !(saved || decision?.ahead)) return;
    for (const item of news.items)
      if (setsStatus(item, id) && atHome(item) && !refreshed.has(item.id)) {
        refreshed.add(item.id);
        void refresh(true);
      }
  };
  const ends = [
    app.own.subscribe((change) => void read(change)),
    app.delivery.follow(follow),
  ];
  onDisconnect(
    own,
    () => {
      released = true;
      for (const end of ends) end();
    },
    context.signal,
  );
  void read();
  return parts;
}

const setsStatus = (item: OutboxItem, target: string) => {
  const { action } = JSON.parse(item.transport).envelope.header;
  return action.kind === "status.set" && action.target === target;
};
const atHome = (item: OutboxItem) =>
  Object.entries(item.peers).some(([peerId, { state }]) => {
    const peer = savedPeer(item, peerId);
    return state === "accepted" && peer !== null && localPeer(peer);
  });

type NamedRecord = { id: string; value?: StatusValue };
const recordName = ({ id, value }: NamedRecord) =>
  `${value ? `${CHOICES[value].verb} ` : ""}${id}`;
const recordLink = (record: NamedRecord, href: string) =>
  link(recordName(record), href, { class: "fingerprint touch-link" });
const choiceItem = (record: NamedRecord, href?: string) =>
  actsOn(
    el(
      "li",
      {},
      href ? recordLink(record, href) : text(recordName(record), "fingerprint"),
    ),
    record.id,
  );
