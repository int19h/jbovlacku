/**
 * The judgment control: Endorse arrow, net score, Oppose arrow, and a
 * keyboard-accessible breakdown. Pressed state reflects known own judgments only.
 */
import { onePress } from "../lib/double-press.ts";
import { el, icon, button, p, describe, text } from "../lib/dom.ts";
import {
  fractionText,
  intervalIsExact,
  scoreHeadline,
  plural,
} from "../lib/format.ts";
import type { App, OwnChange } from "../app/context.ts";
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
  unknownRegister,
  type RegisterState,
} from "../data/history.ts";
import { ownEvidence, type OutboxItem } from "../data/store.ts";
import { announce, judgmentLabel } from "../data/delivery-summary.ts";
import { RANKING_OMITTED } from "./localview.ts";
import { convertDefinition, virtualDefinitionId } from "../../../../packages/core/src/browser.ts";
import type { DefinitionBlockOptions, ConvertedContent } from "./definition.ts";
import { getEnvelope, getWord, loadDefinition } from "../data/api.ts";
import { identityLink } from "./attribution.ts";
import { savedIdentityLink, savedNames } from "./saved-name.ts";
import { onDisconnect } from "../lib/lifetime.ts";
import { actsOn, clear, redraw } from "../lib/redraw.ts";
import { describeProfile } from "../model/profiles.ts";
import { influenceText, routeNote } from "../model/reviewers.ts";
import {
  judgmentChoice,
  type ChoiceTarget,
} from "./choice-description.ts";

export interface JudgmentTarget {
  converted?: DefinitionBlockOptions["converted"];
  /** Definition, place conversion or rafsi pair ID. */
  id: string;
  /** Word ID for cache refresh. */
  word: string | null;
  /** The facts that name the target to a reader in the signing dialogs. */
  choice: ChoiceTarget;
  /** Known spelling of the target definition, saved in the local label when signing. */
  spelling?: string;
}
export interface JudgmentOptions {
  conversionSpelling?: string;
  score: ScoreRecord | null | undefined;
  /** Unavailable means the server could not compute the score. */
  unavailable: boolean;
  /** True when the score comes from the local personal ranking. */
  personal?: boolean;
  /** Why this view has no score. */
  reason?: string;
  /** Deprecated or other status, when known. */
  status?: string;
  noRank?: string;
  calculation?: Calculation | null;
  view?: string;
  /** Large control for the word page. */
  large?: boolean;
  /** The render scope, for a control built before it joins the document. */
  signal?: AbortSignal;
  /** Called after a judgment is signed and the first delivery attempt finished. */
  onChange?: () => void;
}
async function ownValue(
  app: App,
  id: string,
): Promise<RegisterState<JudgmentValue>> {
  const registers = await app.own.registers();
  // A register that the authenticated history does not name is a known
  // absence only when that history is complete. History saved in this
  // browser alone never proves completeness against the server.
  return (
    registers?.judgments.get(id) ??
    (registers?.complete
      ? { known: true, value: null, conflicted: false, events: [] }
      : unknownRegister)
  );
}
/**
 * Targets with a judgment action in flight. A control for such a target
 * keeps Endorse and Oppose disabled until the action finishes, whether it
 * is the control that started the action or a later one for the same
 * target.
 */
const announcedWaits = new WeakMap<OwnChange, Set<string>>();
const busy = new Set<string>();
const busyListeners = new Set<() => void>();
function setBusy(target: string, value: boolean) {
  if (value) busy.add(target);
  else busy.delete(target);
  for (const listener of busyListeners) listener();
}

type JudgmentChoice =
  | { arrow: "bless" | "curse"; value: JudgmentValue }
  | { value: JudgmentValue; events: string[] };

/** A verified base at the original snapshot can outlive the card and its page. */
async function verifyConversion(
  target: JudgmentTarget,
  { descriptor, snapshot }: NonNullable<JudgmentTarget["converted"]>,
) {
  try {
    const base = await loadDefinition(descriptor.base, snapshot);
    if (base.body && base.envelope.header.action.kind === "definition.publish" &&
        virtualDefinitionId(descriptor) === target.id) {
      const content = convertDefinition<ConvertedContent>(base.body, descriptor.conversion);
      if (content.word.spelling === target.spelling) return;
    }
  } catch {
    // An unreadable base and a conversion the core rejects both stop signing.
  }
  throw new Error("We could not verify this conversion. Nothing was signed.");
}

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
  const { converted } = target;
  const virtual = converted?.descriptor;
  const desc = judgmentChoice(target.choice, choice.value);
  await app.session.requireUnlocked(desc, async () => {
    if (
      !canUseChoice() ||
      !(await app.session.firstSignatureDisclosure(desc))
    )
      return;
    if (!canUseChoice()) return;
    setBusy(target.id, true);
    const { value } = choice;
    try {
      const result = await app.signer.publish([
        {
          action: { kind: "judgment.set", target: target.id, value, ...(virtual && { virtual }) },
          body: null,
          label: target.spelling ? { subject: virtual ? `${target.spelling} (place conversion)` : target.spelling } : undefined,
          async checkHistory(history) {
            if (converted) await verifyConversion(target, converted);
            if (!history.complete)
              throw new Error(
                "Your judgment is unknown here. Nothing was signed.",
              );
            const current = deriveRegisters(history, target.id).judgments.get(
              target.id,
            );
            if ("arrow" in choice) {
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
      app.announce(
        announce.signed(
          result,
          value === "clear"
            ? "arrow" in choice
              ? "Your judgment is cleared."
              : "Your judgment is cleared. The earlier public record stays in history."
            : value === "bless"
              ? "Your endorsement is published."
              : "Your opposition is published.",
          "Your judgment is signed and saved here. Delivery is not finished. See Not delivered.",
        ),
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
    ...onePress,
    class: "judgment",
    role: "group",
    "aria-label": target.converted ? `Your judgment on ${target.spelling}` : "Your judgment",
    "aria-description": target.choice.publicJudgment?.(),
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
  const score = el("span", { role: "img", tabindex: "-1" });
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
    if (current.noRank) {
      score.title = current.noRank;
      score.setAttribute("aria-label", current.noRank);
    } else if (current.personal && headline.unavailable) {
      score.title = `Score unavailable in the personal view. ${current.reason ?? "No numeric score is assumed."}`;
      score.setAttribute(
        "aria-label",
        "Score unavailable in the personal view",
      );
    }
    if (!headline.unavailable && current.status === "deprecated") {
      score.title = "Retired. Its judgments do not count toward its score.";
      score.setAttribute(
        "aria-label",
        "Retired definition. Its judgments do not count toward its score.",
      );
    }
  };
  paint(options);
  controls.set(wrapper, paint);
  // True from the commit of a judgment for this target until a history read
  // that holds the record is on screen. A press before that would act on the
  // judgment that the record replaced.
  let outdated = false;
  // Disabled also while storage is unavailable, and while a judgment action
  // for this target is in flight anywhere on the page.
  const syncDisabled = () => {
    const active = document.activeElement;
    const disabled = outdated || !app.session.storageAvailable || busy.has(target.id);
    if (disabled && (active === endorse || active === oppose)) score.focus({ preventScroll: true });
    endorse.disabled = oppose.disabled = disabled;
  };
  syncDisabled();
  if (!app.session.storageAvailable) {
    // Nothing can be signed or kept without browser storage.
    endorse.title = oppose.title =
      "Browser storage is unavailable, so judgments cannot be signed or kept.";
  }
  group.append(endorse, score, oppose);
  const delivery = el("span");
  const ownNote = el("span");
  const waiting = el("span");
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  wrapper.append(
    group,
    el("span", { class: "meta own-judgment" }, delivery, text(" "), ownNote, waiting),
  );
  let displayed: RegisterState<JudgmentValue> = unknownRegister;
  let label = "";
  // The delivery of the shown judgment. Each delivery news draws this alone.
  const paintDelivery = () => {
    const { events, value } = displayed.known
      ? displayed
      : { events: [], value: null };
    const next = judgmentLabel(app.delivery.unfinished(events));
    endorse.classList.toggle("pending", !!next && value === "bless");
    oppose.classList.toggle("pending", !!next && value === "curse");
    if (next === label) return;
    label = next;
    redraw(delivery, [text(label)]);
  };
  const paintOwn = (
    state: RegisterState<JudgmentValue>,
    branches: HTMLElement | undefined,
  ) => {
    displayed = state;
    for (const node of [endorse, oppose]) node.removeAttribute("aria-pressed");
    paintDelivery();
    const note: Node[] = [];
    if (!state.known) {
      if (app.session.identity)
        note.push(text("Your judgment is unknown here"));
    } else if (state.conflicted) {
      note.push(text("Your judgment conflicts between devices. "));
      if (branches) note.push(branches);
    } else {
      endorse.setAttribute("aria-pressed", String(state.value === "bless"));
      oppose.setAttribute("aria-pressed", String(state.value === "curse"));
    }
    redraw(ownNote, note);
  };
  let reads = 0;
  let released = false;
  const applyOwn = async (change: OwnChange = {}) => {
    const { judged } = change;
    const read = ++reads;
    if (judged?.has(target.id)) {
      outdated = true;
      clearTimeout(waitTimer);
      redraw(ownNote, []);
      waitTimer = setTimeout(() => {
        waiting.textContent = "Updating your judgment…";
        const announced = announcedWaits.get(change) ?? new Set<string>();
        if (!announced.has(target.id)) { announced.add(target.id); announcedWaits.set(change, announced); app.announce("Updating your judgment…"); }
      }, 1000);
      syncDisabled();
    }
    const identity = app.session.identity;
    const current = () =>
      !released && read === reads && identity === app.session.identity;
    try {
      const state = await ownValue(app, target.id);
      if (!current()) return;
      const branches =
        state.known && state.conflicted
          ? await conflictBranches(app, state.events)
          : undefined;
      if (current()) paintOwn(state, branches);
    } catch (error) {
      if (current()) redraw(ownNote, [text(describe(error))]);
    }
    if (current()) {
      clearTimeout(waitTimer);
      waiting.textContent = "";
      outdated = false;
      syncDisabled();
    }
  };
  const unsubscribe = app.own.subscribe((change) => void applyOwn(change));
  const unfollow = app.delivery.follow(paintDelivery);
  busyListeners.add(syncDisabled);
  onDisconnect(
    wrapper,
    () => {
      released = true;
      clearTimeout(waitTimer);
      unsubscribe();
      unfollow();
      busyListeners.delete(syncDisabled);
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
 * Update the score without replacing the controls or the disclosure.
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
  detailsOnly = false,
): ScoreSlot {
  const control = detailsOnly ? null : judgmentControl(app, target, options);
  if (control) parent.append(control);
  let details = deferDetails && !options.noRank && control ? null : scoreDetails(app, target, options);
  if (details) parent.append(details);
  return {
    update(patch) {
      options.score = patch.score;
      options.unavailable = patch.unavailable;
      options.calculation = patch.calculation;
      if (control) updateJudgmentControl(control, options);
      if (details) detailsPainters.get(details)?.();
      else {
        details = scoreDetails(app, target, options);
        control!.after(details);
      }
    },
  };
}
/** The explanation of an unavailable personal score, for one reason. */
function personalReasonText(reason: string | undefined): string {
  return `Your personal view applies private choices from this browser. ${reason ?? "The local ranking has no score for this item."} No numeric score is assumed. You can switch to the site view on the Trust page.`;
}
/** The reviewer disclosure. It states the aggregate evidence of the calculation. */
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
  const summary = el("summary", {}, summaryLabel, icon("chevron", "chev", 14));
  const ownActions = el("div", { class: "small" });
  const body = el("div");
  details.append(summary, el("div", { class: "body", style: "padding:4px 0 8px" }, ownActions, body));
  const paint = () => {
    paintSummary();
    if (!details.open) return;
    const refocus = body.contains(document.activeElement);
    const score = current();
    body.replaceChildren();
    if (refocus) summary.focus({ preventScroll: true });
    if (!options.noRank && options.status === "deprecated" && !options.conversionSpelling)
      body.append(
        p(
          "This definition is retired. Its judgments stay on record but do not count toward its score.",
          "small retired-note",
        ),
      );
    if (options.noRank) {
      body.append(p(options.noRank, "small"));
      return;
    }
    if (!options.personal && !score && options.reason) {
      body.append(p(options.reason, "small"));
      return;
    }
    if (options.personal && !score) {
      body.append(
        p(personalReasonText(options.reason), "small"),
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
        p("Score unavailable. No numeric score is assumed.", "small"),
      );
      if (options.calculation === null)
        body.append(
          p("Ranking for this word is unavailable in this view.", "meta"),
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
    if (score.direct_reviewers === 0) {
      if (options.status !== "deprecated") body.append(p("No judgments yet.", "small"));
    } else if (target.word) {
      const slot = el(
        "div",
        { "aria-live": "polite" },
        p("Loading reviewers…", "meta"),
      );
      body.append(slot);
      void (async () => {
        try {
          let detailed: typeof score | undefined = score;
          if (!options.personal && !score.reviewers) {
            const word = await getWord(target.word!, {
              reviewers: true,
              spelling: options.conversionSpelling,
              snapshot: options.calculation?.inventory,
              view: options.view,
              signal: options.signal,
            });
            if (word.ranking_failure) {
              slot.replaceChildren(p(RANKING_OMITTED, "meta"));
              return;
            }
            detailed = word.scores.find((s) => s.target === target.id);
          }
          // The personal trust graph names people from private choices. A
          // request for their names would reveal those choices.
          const names = options.personal
            ? savedNames(await app.store.overlay().catch(() => null))
            : null;
          slot.replaceChildren();
          if (!detailed?.reviewers) {
            slot.append(
              p("Reviewer details are unavailable for this result.", "meta"),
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
          const continuity = options.personal
            ? (app.ranker?.continuity ?? null)
            : null;
          const actor = (key: string) => continuity?.actors[key] ?? key;
          const isReader = (identity: string) =>
            Boolean(self && actor(identity) === actor(self));
          const person = (identity: string, start = false) =>
            isReader(identity)
              ? identityLink(identity, start ? "You" : "you", { reader: true })
              : identityLink(identity);
          let savedShown = false;
          const truster = (identity: string) => {
            if (!names) return person(identity);
            if (isReader(identity))
              return savedIdentityLink(identity, identity, null);
            const saved = names.get(identity);
            if (saved) savedShown = true;
            return savedIdentityLink(identity, null, saved);
          };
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
                routeCell.append(truster(from));
              });
              if (!reviewer.incoming_complete)
                routeCell.append(
                  text(
                    `. Only ${reviewer.incoming.length} of ${reviewer.incoming_count} incoming identities are listed.`,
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
                    isReader(reviewer.identity)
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
          if (savedShown)
            slot.append(
              p(
                "In the “trusted by” lists, a name with a fingerprint in parentheses is a name that this browser saved with one of your private choices. It can be old.",
                "meta",
              ),
            );
          if (detailed?.reviewers && !detailed.reviewers_complete)
            slot.append(
              p(
                `Only the first ${detailed.reviewers.length} of ${detailed.direct_reviewers} reviewers are listed.`,
                "meta",
              ),
            );
          slot.append(
            p(
              "The “trusted by” lists come from the trust rules that this calculation uses. They do not show which routes delivered weight, and route shares are not shown: the bounded calculation certifies totals, not per-route amounts. A reviewer with weight 0 still counts as a reviewer.",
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
          ? "The score adds the weight of each reviewer in your personal view. This browser calculated it from this server's public ranking inputs and your private choices. "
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
  };
  detailsPainters.set(details, paint);
  details.addEventListener("toggle", paint);
  details.addEventListener("toggle", () => renderOwnActions(app, target, options, ownActions, summary), { once: true });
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
          (await app.store.ownPages(ownEvidence, id))[0] ??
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
  summary: HTMLElement,
) {
  let released = false;
  let reads = 0;
  const syncDisabled = () => {
    const active = document.activeElement;
    const disabled = !app.session.storageAvailable || busy.has(target.id);
    for (const node of slot.querySelectorAll("button")) {
      if (disabled && node === active) summary.focus({ preventScroll: true });
      node.disabled = disabled;
    }
  };
  const draw = async ({ judged }: OwnChange = {}) => {
    const read = ++reads;
    const identity = app.session.identity;
    const current = () =>
      !released && read === reads && identity === app.session.identity;
    // A record that this tab just saved replaces the heads that the drawn
    // actions name. The read that holds it draws the new actions.
    if (judged?.has(target.id)) {
      const hadFocus = slot.contains(document.activeElement);
      clear(slot);
      if (hadFocus && document.activeElement === document.body)
        summary.focus({ preventScroll: true });
    }
    const state = await ownValue(app, target.id);
    if (!current()) return;
    const nodes: Node[] = [];
    if (state.known && state.conflicted)
      nodes.push(
        p(
          target.choice.unavailable
            ? "Your judgment conflicts between devices. Clear it to resolve both records."
            : "Your judgment conflicts between devices. Choose Endorse, Oppose, or Clear to resolve both records.",
        ),
        await conflictBranches(app, state.events),
      );
    if (
      state.known &&
      (state.conflicted || (state.value && state.value !== "clear"))
    ) {
      // A card with no readable text offers only Clear, even for a conflict.
      const choices: [string, JudgmentValue][] =
        state.conflicted && !target.choice.unavailable
          ? [
              ["Endorse", "bless"],
              ["Oppose", "curse"],
              ["Clear my judgment", "clear"],
            ]
          : [["Clear my judgment", "clear"]];
      nodes.push(
        actsOn(
          el(
            "div",
            { ...onePress, class: "actions", style: "margin-top:8px" },
            ...choices.map(([label, value]) =>
              button(
                label,
                () => {
                  if (released || !slot.isConnected) return;
                  return signJudgment(app, target, options, {
                    value,
                    events: state.events,
                  });
                },
                { class: "btn btn-quiet" },
              ),
            ),
          ),
          state.events,
        ),
      );
    }
    if (!current()) return;
    redraw(slot, nodes, syncDisabled, current, summary);
  };
  const unsubscribe = app.own.subscribe((change) => void draw(change));
  busyListeners.add(syncDisabled);
  onDisconnect(
    slot,
    () => {
      released = true;
      unsubscribe();
      busyListeners.delete(syncDisabled);
    },
    options.signal,
  );
  void draw();
}
