/**
 * The judgment control: Endorse arrow, net score, Oppose arrow, and a
 * keyboard-accessible breakdown. Pressed state reflects known own judgments only.
 */
import { el, icon, sr, button, append, p, describe, text } from "../lib/dom.ts";
import {
  fractionText,
  intervalIsExact,
  scoreHeadline,
  plural,
} from "../lib/format.ts";
import type { App } from "../app/context.ts";
import type {
  Envelope,
  JudgmentValue,
  ScoreRecord,
  Calculation,
  ReviewerDetail,
} from "../model/types.ts";
import {
  deriveRegisters,
  matchesRegister,
  type RegisterState,
} from "../data/history.ts";
import type { OutboxItem } from "../data/store.ts";
import { deliveryAccepted, isActive } from "../data/delivery.ts";
import { getEnvelope, getWord } from "../data/api.ts";
import { identityLink } from "./attribution.ts";
import { onDisconnect } from "../lib/lifetime.ts";
import { describeProfile } from "../model/profiles.ts";
import { influenceText, routeNote } from "../model/reviewers.ts";

export interface JudgmentTarget {
  /** Definition event ID or rafsi pair ID. */
  id: string;
  /** Word ID for cache refresh. */
  word: string | null;
  /** Short description for the unlock prompt, such as "Endorsing cukta". */
  describe: (value: JudgmentValue) => string;
  /** Known spelling of the target definition, saved in the local label when signing. */
  spelling?: string;
}
export interface JudgmentOptions {
  score: ScoreRecord | null | undefined;
  /** Unavailable means the server could not compute the score. */
  unavailable: boolean;
  /** True when the score comes from the local personal calculation. */
  personal?: boolean;
  /** Why no score is shown in the personal view, when the local calculation has none. */
  reason?: string;
  /** Deprecated or other status, when known. */
  status?: string;
  calculation?: Calculation | null;
  /** Large control for the word page. */
  large?: boolean;
  /** The render scope, for a control built before it joins the document. */
  signal?: AbortSignal;
  /** Called after a judgment is signed and the first delivery attempt finished. */
  onChange?: () => void;
}
function ownValue(
  app: App,
  id: string,
  pending: OutboxItem[],
): Promise<{
  state: RegisterState<JudgmentValue>;
  pending: OutboxItem | null;
}> {
  return app.own.registers().then((registers) => {
    // A register that the authenticated history does not name is a known
    // absence only when that history is complete. History saved in this
    // browser alone never proves completeness against the server.
    const found = registers?.judgments.get(id);
    // An older record can still need delivery after a later judgment succeeds.
    const pendingItem =
      found?.known && !found.conflicted
        ? pending.find(
            (item) => found.events.includes(item.id) && isActive(item),
          )
        : undefined;
    return {
      state: found
        ? found
        : registers?.complete
          ? { known: true, value: null, conflicted: false, events: [] }
          : { known: false },
      pending: pendingItem ?? null,
    };
  });
}
/**
 * Targets with a judgment action in flight. A control for such a target
 * keeps Endorse and Oppose disabled until the action finishes, whether it
 * is the control that started the action or a later one for the same
 * target.
 */
const busy = new Set<string>();
const busyListeners = new Set<() => void>();
function setBusy(target: string, value: boolean) {
  if (value) busy.add(target);
  else busy.delete(target);
  for (const listener of busyListeners) listener();
}
const resultListeners = new Set<
  (target: string, value: JudgmentValue, item: OutboxItem) => void
>();
function showJudgmentResult(
  target: string,
  value: JudgmentValue,
  item: OutboxItem,
) {
  for (const listener of [...resultListeners]) listener(target, value, item);
}

type JudgmentChoice =
  | { arrow: "bless" | "curse"; value: JudgmentValue }
  | { value: JudgmentValue; events: string[] };

/** Checks the choice against the history used for the signature. */
async function signJudgment(
  app: App,
  target: JudgmentTarget,
  options: JudgmentOptions,
  choice: JudgmentChoice,
) {
  if (busy.has(target.id)) return;
  const identity = app.session.identity;
  const canUseChoice = () =>
    !busy.has(target.id) && (!identity || identity === app.session.identity);
  await app.session.requireUnlocked(target.describe(choice.value), async () => {
    if (!canUseChoice() || !(await app.session.firstSignatureDisclosure()))
      return;
    if (!canUseChoice()) return;
    setBusy(target.id, true);
    const { value } = choice;
    try {
      const results = await app.signer.publish([
        {
          action: { kind: "judgment.set", target: target.id, value },
          body: null,
          label: target.spelling ? { subject: target.spelling } : undefined,
          checkHistory(history) {
            if (!history.complete)
              throw new Error(
                "Your judgment is unknown here. Nothing was signed.",
              );
            const current = deriveRegisters(history, target.id).judgments.get(
              target.id,
            );
            if ("arrow" in choice) {
              if (!history.snapshot && !current?.known)
                throw new Error(
                  "Your judgment is unknown here. Nothing was signed.",
                );
              const now =
                current?.known && current.value === choice.arrow
                  ? "clear"
                  : choice.arrow;
              if (now !== value)
                throw new Error(
                  "Your judgment changed. Nothing was signed. Check the arrows and try again.",
                );
            } else {
              if (!matchesRegister(current, choice.events))
                throw new Error("Your judgment changed. Nothing was signed.");
            }
          },
        },
      ]);
      showJudgmentResult(target.id, value, results[0]);
      app.announce(
        deliveryAccepted(results)
          ? value === "clear"
            ? "arrow" in choice
              ? "Your judgment is cleared."
              : "Your judgment is cleared. The earlier public record stays in history."
            : value === "bless"
              ? "Your endorsement is published."
              : "Your opposition is published."
          : "Your judgment is signed and saved here. Delivery is not finished. See Not delivered.",
      );
      options.onChange?.();
    } catch (error) {
      app.announce(describe(error));
    } finally {
      setBusy(target.id, false);
    }
  });
}
const controls = new WeakMap<HTMLElement, (options: JudgmentOptions) => void>();
const detailsPainters = new WeakMap<HTMLDetailsElement, () => void>();
/**
 * Shows a new score in an existing control. The buttons, the reader's
 * focus, and any action in flight stay as they are.
 */
export function updateJudgmentControl(
  control: HTMLElement,
  options: JudgmentOptions,
) {
  controls.get(control)?.(options);
}
export function judgmentControl(
  app: App,
  target: JudgmentTarget,
  options: JudgmentOptions,
): HTMLElement {
  const wrapper = el("div", {
    class: "judgment-wrap",
    style: "display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap",
  });
  const group = el("div", {
    class: "judgment",
    role: "group",
    "aria-label": "Your judgment",
  });
  const endorse = el(
    "button",
    { type: "button", "aria-label": "Endorse" },
    icon("up", "", options.large ? 22 : 20),
  );
  const oppose = el(
    "button",
    { type: "button", "aria-label": "Oppose" },
    icon("down", "", options.large ? 22 : 20),
  );
  const score = el("span", { role: "img" });
  const paint = (current: JudgmentOptions) => {
    const headline = scoreHeadline(current.unavailable ? null : current.score);
    score.className = `score${headline.unavailable ? " unavailable" : ""}`;
    score.title = headline.title;
    score.setAttribute("aria-label", headline.label);
    score.textContent = headline.text;
    if (current.personal && !headline.unavailable) {
      score.title = `${headline.title} In your personal view.`;
      score.setAttribute(
        "aria-label",
        `${headline.label}, in your personal view`,
      );
    }
    if (current.personal && headline.unavailable) {
      score.title = `Score unavailable in the personal view. ${current.reason ?? "No numeric score is assumed."}`;
      score.setAttribute(
        "aria-label",
        "Score unavailable in the personal view",
      );
    }
    if (current.status === "deprecated") {
      score.title = "Deprecated. Its judgments are inactive.";
      score.setAttribute(
        "aria-label",
        "Deprecated definition. Judgments are inactive.",
      );
    }
  };
  paint(options);
  controls.set(wrapper, paint);
  // Disabled while storage is unavailable, and while a judgment action for
  // this target is in flight anywhere on the page.
  const syncDisabled = () => {
    endorse.disabled = oppose.disabled =
      !app.session.storageAvailable || busy.has(target.id);
  };
  syncDisabled();
  if (!app.session.storageAvailable) {
    // Nothing can be signed or kept without browser storage.
    endorse.title = oppose.title =
      "Browser storage is unavailable, so judgments cannot be signed or kept.";
  }
  group.append(endorse, score, oppose);
  const ownNote = el("span", { class: "meta own-judgment" });
  wrapper.append(group, ownNote);
  let displayed: RegisterState<JudgmentValue> = { known: false };
  const paintOwn = (
    state: RegisterState<JudgmentValue>,
    pending: OutboxItem | null,
    branches?: HTMLElement,
  ) => {
    displayed = state;
    for (const node of [endorse, oppose]) {
      node.removeAttribute("aria-pressed");
      node.classList.remove("pending");
      node.removeAttribute("aria-describedby");
    }
    ownNote.textContent = "";
    if (pending) {
      const value = JSON.parse(pending.transport).envelope.header.action.value;
      const node =
        value === "bless" ? endorse : value === "curse" ? oppose : null;
      node?.classList.add("pending");
      ownNote.textContent =
        value === "clear"
          ? "Your clear is not delivered yet"
          : `Your ${value === "bless" ? "endorsement" : "opposition"} is not delivered yet`;
    }
    if (!state.known) {
      ownNote.textContent = app.session.identity
        ? "Your judgment is unknown here"
        : "";
    } else if (state.conflicted) {
      ownNote.append(text("Your judgment conflicts between devices. "));
      if (branches) ownNote.append(branches);
    } else {
      endorse.setAttribute("aria-pressed", String(state.value === "bless"));
      oppose.setAttribute("aria-pressed", String(state.value === "curse"));
    }
  };
  let reads = 0;
  let released = false;
  const applyOwn = async () => {
    const read = ++reads;
    const identity = app.session.identity;
    const current = () =>
      !released && read === reads && identity === app.session.identity;
    try {
      const items = await app.delivery.items();
      if (!current()) return;
      const { state, pending } = await ownValue(app, target.id, items);
      if (!current()) return;
      const branches =
        !pending && state.known && state.conflicted
          ? await conflictBranches(app, state.events)
          : undefined;
      if (current()) paintOwn(state, pending, branches);
    } catch (error) {
      if (current()) ownNote.textContent = describe(error);
    }
  };
  const onResult = (id: string, value: JudgmentValue, item: OutboxItem) => {
    if (id !== target.id || item.identity !== app.session.identity) return;
    ++reads;
    paintOwn(
      { known: true, conflicted: false, value, events: [item.id] },
      isActive(item) ? item : null,
    );
  };
  const unsubscribe = app.own.subscribe(() => void applyOwn());
  busyListeners.add(syncDisabled);
  resultListeners.add(onResult);
  onDisconnect(
    wrapper,
    () => {
      released = true;
      unsubscribe();
      busyListeners.delete(syncDisabled);
      resultListeners.delete(onResult);
    },
    options.signal,
  );
  void applyOwn();
  const act = (arrow: "bless" | "curse") => () =>
    signJudgment(app, target, options, {
      arrow,
      value: displayed.known && displayed.value === arrow ? "clear" : arrow,
    });
  endorse.addEventListener("click", act("bless"));
  oppose.addEventListener("click", act("curse"));
  return wrapper;
}
/**
 * A judgment control and its score details, placed in a parent. The score
 * details can wait, for a render whose scores are not known yet. An update
 * shows new scores in the same control and adds the details, or relabels
 * closed details in place; open details stay as the reader has them.
 */
export interface ScoreSlot {
  update(
    patch: Pick<JudgmentOptions, "score" | "unavailable" | "calculation">,
  ): void;
}
export function scoreSlot(
  app: App,
  target: JudgmentTarget,
  options: JudgmentOptions,
  parent: HTMLElement,
  deferDetails = false,
): ScoreSlot {
  const control = judgmentControl(app, target, options);
  parent.append(control);
  let details: HTMLDetailsElement | null = deferDetails
    ? null
    : scoreDetails(app, target, options);
  if (details) parent.append(details);
  return {
    update(patch) {
      options.score = patch.score;
      options.unavailable = patch.unavailable;
      options.calculation = patch.calculation;
      updateJudgmentControl(control, options);
      // Open details stay as the reader has them. Closed details keep their
      // node, so a focused summary keeps focus; only the label changes, and
      // the next opening draws the new score.
      if (details) {
        if (!details.open) detailsPainters.get(details)?.();
        return;
      }
      details = scoreDetails(app, target, options);
      control.after(details);
    },
  };
}
/** The explanation of an unavailable personal score, for one reason. */
export function personalReasonText(reason: string | undefined): string {
  return `Your personal view applies private choices from this browser. ${reason ?? "The local calculation has no score for this item."} No numeric score is assumed. The site view scores are available after switching the view on the Trust page.`;
}
/** The reviewer disclosure. It states the aggregate evidence that the server supplies. */
export function scoreDetails(
  app: App,
  target: JudgmentTarget,
  options: JudgmentOptions,
): HTMLDetailsElement {
  // The summary and the body read the options when they are drawn, so an
  // update can change a closed disclosure without rebuilding it.
  const current = () => (options.unavailable ? null : options.score);
  const summaryLabel = el("span");
  const paintSummary = () => {
    const score = current();
    summaryLabel.textContent =
      score && score.direct_reviewers > 0
        ? plural(score.direct_reviewers, "reviewer")
        : "Score details";
  };
  paintSummary();
  const details = el("details", { class: "judgment-details" });
  detailsPainters.set(details, paintSummary);
  const summary = el("summary", {}, summaryLabel, icon("chevron", "chev", 14));
  const body = el("div", { class: "body", style: "padding:4px 0 8px" });
  details.append(summary, body);
  details.addEventListener("toggle", async () => {
    paintSummary();
    if (!details.open) return;
    const score = current();
    body.replaceChildren();
    // The container joins the page before the history read, so its
    // subscriptions end when the body is redrawn or the page goes.
    const ownActions = el("div", { class: "small" });
    body.append(ownActions);
    renderOwnActions(app, target, options, ownActions);
    if (options.personal && !score) {
      const reason = p(personalReasonText(options.reason), "small");
      // A page that follows the calculation status updates this text in
      // place while the disclosure stays open.
      reason.dataset.personalReason = "";
      body.append(
        reason,
        el(
          "p",
          { class: "meta" },
          el("a", { href: "/trust", text: "Open the Trust page" }),
        ),
      );
      return;
    }
    if (!score) {
      body.append(
        p(
          "Unavailable. The server could not compute this score. No numeric score is assumed.",
          "small",
        ),
      );
      if (options.calculation === null)
        body.append(
          p("Ranking for this word is unavailable in this snapshot.", "meta"),
        );
      else if (
        options.calculation &&
        !describeProfile(options.calculation.algorithm).known
      )
        body.append(
          p(
            `Calculation ${options.calculation.algorithm}. ${describeProfile(options.calculation.algorithm).shunRule} Scores from it are not shown.`,
            "meta",
          ),
        );
      return;
    }
    const exact = scoreHeadline(score).exact;
    const dl = el("dl", { class: "kv" });
    const row = (k: string, v: string) =>
      dl.append(el("div", {}, el("dt", { text: k }), el("dd", { text: v })));
    row(
      "Support",
      exact
        ? fractionText(score.support[0])
        : `${fractionText(score.support[0])} to ${fractionText(score.support[1])}`,
    );
    row(
      "Opposition",
      exact
        ? fractionText(score.opposition[0])
        : `${fractionText(score.opposition[0])} to ${fractionText(score.opposition[1])}`,
    );
    row(
      "Net",
      exact
        ? fractionText(score.net[0])
        : `${fractionText(score.net[0])} to ${fractionText(score.net[1])}`,
    );
    row("Direct reviewers", String(score.direct_reviewers));
    row(
      "Calculation",
      exact ? "Exact" : "Bounded. Order unresolved where intervals overlap.",
    );
    body.append(dl);
    if (score.direct_reviewers === 0)
      body.append(p("No judgments yet.", "small"));
    else if (target.word) {
      const slot = el(
        "div",
        { "aria-live": "polite" },
        p("Loading reviewers…", "meta"),
      );
      body.append(slot);
      void (async () => {
        try {
          const detailed = score.reviewers
            ? score
            : (
                await getWord(target.word!, {
                  reviewers: true,
                  snapshot: options.calculation?.inventory,
                })
              ).scores.find((s) => s.target === target.id);
          slot.replaceChildren();
          if (!detailed?.reviewers) {
            slot.append(
              p(
                score.direct_reviewers === 0
                  ? "No judgments yet."
                  : "This server does not supply reviewer details.",
                "meta",
              ),
            );
            return;
          }
          // A blocked reviewer with a judgment stays listed with no influence.
          // The result names the reason for the block when it has one.
          const reviewers = detailed.reviewers;
          const table = el("table", { class: "small" });
          table.append(
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                el("th", { scope: "col", text: "Reviewer" }),
                el("th", { scope: "col", text: "Route in your view" }),
                el("th", { scope: "col", class: "right", text: "Influence" }),
              ),
            ),
          );
          const tbody = el("tbody");
          // The reader's own key is named "you", not by its fingerprint.
          const self = app.session.identity;
          const person = (identity: string, start = false) =>
            identityLink(
              identity,
              identity === self ? (start ? "You" : "you") : undefined,
            );
          for (const reviewer of reviewers) {
            const route: string[] = [];
            if (reviewer.root)
              route.push(`root of the view (q=${fractionText(reviewer.root)})`);
            if (reviewer.incoming.length)
              route.push(
                `trusted by ${reviewer.incoming.length === 1 ? "" : `${reviewer.incoming_count} identities, including `}`,
              );
            const routeCell = el("td", { class: "meta" });
            if (reviewer.root) routeCell.append(text(route[0]));
            if (reviewer.incoming.length) {
              if (reviewer.root) routeCell.append(text("; "));
              routeCell.append(
                text(
                  reviewer.incoming_count === 1
                    ? "trusted by "
                    : `trusted by ${reviewer.incoming_count} identities, including `,
                ),
              );
              reviewer.incoming.forEach((from, i) => {
                if (i) routeCell.append(text(", "));
                routeCell.append(person(from));
              });
              if (!reviewer.incoming_complete)
                routeCell.append(
                  text(
                    `. The server lists ${reviewer.incoming.length} of ${reviewer.incoming_count} incoming identities.`,
                  ),
                );
            }
            if (!reviewer.root && !reviewer.incoming.length)
              routeCell.append(text(routeNote(reviewer)));
            if (reviewer.multiple_routes)
              routeCell.append(text(" · several routes contribute", "meta"));
            const weight = reviewer.weight
              ? intervalIsExact(reviewer.weight)
                ? fractionText(reviewer.weight[0])
                : `${fractionText(reviewer.weight[0])} to ${fractionText(reviewer.weight[1])}`
              : influenceText(reviewer);
            tbody.append(
              el(
                "tr",
                {},
                el(
                  "td",
                  {},
                  person(reviewer.identity, true),
                  text(
                    reviewer.identity === self
                      ? reviewer.verdict === "bless"
                        ? " endorse"
                        : " oppose"
                      : reviewer.verdict === "bless"
                        ? " endorses"
                        : " opposes",
                    "meta",
                  ),
                ),
                routeCell,
                el("td", {
                  class: "right num",
                  text: `${reviewer.verdict === "curse" ? "−" : "+"}${weight}`,
                }),
              ),
            );
          }
          table.append(tbody);
          slot.append(
            el(
              "div",
              {
                class: "table-scroll",
                tabindex: "0",
                role: "region",
                "aria-label": "Reviewers",
              },
              table,
            ),
          );
          if (detailed?.reviewers && !detailed.reviewers_complete)
            slot.append(
              p(
                `Only the first ${detailed.reviewers.length} of ${detailed.direct_reviewers} reviewers are listed.`,
                "meta",
              ),
            );
          const you = app.session.identity;
          if (you && !reviewers.some((r) => r.identity === you))
            slot.append(p("You: not in this view yet.", "meta"));
          slot.append(
            p(
              "Incoming trust lists public declarations. It does not show which routes delivered weight, and route shares are not shown: the bounded calculation certifies totals, not per-route amounts. A reviewer with weight 0 still counts as a reviewer.",
              "meta",
            ),
          );
        } catch (error) {
          slot.replaceChildren(
            p(`Reviewer details are unavailable: ${describe(error)}`, "meta"),
          );
        }
      })();
    }
    body.append(
      el(
        "p",
        { class: "meta" },
        options.personal
          ? "The score adds the weight of each reviewer in your personal view, calculated in this browser from the downloaded records. "
          : "The score adds the weight of each reviewer in the site view. ",
        el("a", { href: "/trust", text: "Trust page" }),
        ".",
      ),
    );
    if (options.calculation) {
      const c = options.calculation;
      const profile = describeProfile(c.algorithm);
      body.append(
        p(
          `Calculation ${c.algorithm}. Work ${c.completed} of ${c.budget}. ${c.exact ? "Every graph completed exactly." : "Some graphs stopped at the budget."}`,
          "meta",
        ),
        p(
          profile.known
            ? `${profile.shunRule}${c.exact ? "" : ` ${profile.upperCaveat}`}`
            : `${profile.shunRule} Scores from it are not shown.`,
          "meta",
        ),
      );
      if (c.incomplete_identities.length)
        body.append(
          p(
            `${plural(c.incomplete_identities.length, "identity", "identities")} with incomplete history.`,
            "meta",
          ),
        );
    }
  });
  append(details);
  void sr;
  return details;
}

/** Links each known conflicting branch to its exact public record. */
async function conflictBranches(
  app: App,
  events: string[],
): Promise<HTMLElement> {
  const list = el("span");
  for (const [index, id] of events.entries()) {
    if (index) list.append(text(", "));
    let label = "Judgment value unavailable";
    try {
      const local = await app.store.get<OutboxItem>("outbox", id);
      const envelope = local
        ? (JSON.parse(local.transport).envelope as Envelope)
        : ((await app.store.get<Envelope>("ownhistory", id)) ??
          (await getEnvelope(id)));
      const value = envelope.header.action.value;
      label =
        value === "bless"
          ? "Endorsement"
          : value === "curse"
            ? "Opposition"
            : value === "clear"
              ? "Clear"
              : label;
    } catch {}
    list.append(
      el("a", {
        href: `/definition/${encodeURIComponent(id)}`,
        text: label,
        title: id,
      }),
    );
  }
  return list;
}
/**
 * Draws the reader's own actions for a target into `slot`, a container
 * that is already in the page. The subscriptions start before the first
 * history read and end when the container leaves the page.
 */
function renderOwnActions(
  app: App,
  target: JudgmentTarget,
  options: JudgmentOptions,
  slot: HTMLElement,
) {
  let released = false;
  let buttons: HTMLButtonElement[] = [];
  let reads = 0;
  let drawnBy = 0;
  const syncDisabled = () => {
    for (const node of buttons)
      node.disabled =
        drawnBy !== reads ||
        !app.session.storageAvailable ||
        busy.has(target.id);
  };
  const draw = async (result?: RegisterState<JudgmentValue>) => {
    const read = ++reads;
    const identity = app.session.identity;
    const current = () =>
      !released && read === reads && identity === app.session.identity;
    syncDisabled();
    const state =
      result ?? (await app.own.registers())?.judgments.get(target.id);
    if (!current()) return;
    const nodes: Node[] = [];
    const drawn: HTMLButtonElement[] = [];
    if (state?.known && state.conflicted)
      nodes.push(
        p(
          "Your judgment conflicts between devices. Choose Endorse, Oppose, or Clear to resolve both records.",
        ),
        await conflictBranches(app, state.events),
      );
    if (
      state?.known &&
      (state.conflicted || (state.value && state.value !== "clear"))
    ) {
      const choices: [string, JudgmentValue][] = state.conflicted
        ? [
            ["Endorse", "bless"],
            ["Oppose", "curse"],
            ["Clear my judgment", "clear"],
          ]
        : [["Clear my judgment", "clear"]];
      for (const [label, value] of choices)
        drawn.push(
          button(
            label,
            () => {
              if (!current() || !slot.isConnected) return;
              return signJudgment(app, target, options, {
                value,
                events: state.events,
              });
            },
            { class: "btn btn-quiet" },
          ),
        );
      nodes.push(
        el("div", { class: "actions", style: "margin-top:8px" }, ...drawn),
      );
    }
    if (!current()) return;
    drawnBy = read;
    buttons = drawn;
    syncDisabled();
    slot.replaceChildren(...nodes);
  };
  // As in the arrows, a finished action shows before the next history read.
  const onResult = (id: string, value: JudgmentValue, item: OutboxItem) => {
    if (id === target.id && item.identity === app.session.identity)
      void draw({ known: true, conflicted: false, value, events: [item.id] });
  };
  const unsubscribe = app.own.subscribe(() => void draw());
  busyListeners.add(syncDisabled);
  resultListeners.add(onResult);
  onDisconnect(
    slot,
    () => {
      released = true;
      unsubscribe();
      busyListeners.delete(syncDisabled);
      resultListeners.delete(onResult);
    },
    options.signal,
  );
  void draw();
}
