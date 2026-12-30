/**
 * Planned handover: a fresh successor key, its backup and backup test, the
 * old key's complete known history from every configured peer, a preview of
 * the consequences, approval of the successor fingerprint, and both
 * signatures persisted in one transaction before upload. The frontier is
 * refreshed before signing, and a changed preview needs renewed approval.
 * Retries use the stored events.
 */
import {
  el,
  p,
  text,
  button,
  link,
  field,
  download,
  describe,
  checkbox,
  focusIfBody,
  noticeAction,
} from "../lib/dom.ts";
import { createApproval, type ApprovalFacts } from "../lib/approval.ts";
import {
  couldNotCheck,
  fingerprintText,
  isAbort,
  keyLabel,
  shortIdentity,
} from "../lib/format.ts";
import { redraw } from "../lib/redraw.ts";
import { navigate, routes, type RenderContext, type Route } from "../app/router.ts";
import type { App } from "../app/context.ts";
import { createKey, parseBackup, unlockKey } from "../data/keys.ts";
import { historyPeer, type OwnHistory } from "../data/history.ts";
import {
  readLifecycleHistory,
  LifecycleConflictError,
  outboxItem,
  queueHandover,
  queueRecoveryAcceptance,
  signWith,
  type HandoverRecord,
  type PeerKnowledge,
} from "../data/lifecycle.ts";
import { handoverModel, noticeModel } from "../data/delivery-summary.ts";
import type { Envelope } from "../model/types.ts";
import type { KeyBackup, OutboxItem, SavedRecipient } from "../data/store.ts";
import type { Peer } from "../data/api.ts";

/** The configured peers as saved addresses and request peers. */
export function configuredPeers(app: App): {
  recipients: Record<string, SavedRecipient>;
  peers: Peer[];
} {
  const recipients: Record<string, SavedRecipient> = {};
  const peers: Peer[] = [];
  for (const configured of app.session.preferences.peers) {
    const url = new URL(configured.base, location.origin);
    recipients[configured.id] = {
      origin: url.origin,
      base: url.pathname.replace(/\/$/, ""),
      label: configured.label === "this server" ? url.host : configured.label,
    };
    peers.push({
      id: configured.id,
      base: `${url.origin}${url.pathname.replace(/\/$/, "")}`,
      label: recipients[configured.id].label,
    });
  }
  return { recipients, peers };
}

/** Everything the preview depends on. A changed digest needs renewed approval. */
interface Gathered {
  history: OwnHistory;
  knowledge: PeerKnowledge[];
  heads: string[];
  fetched: number;
  /** The heads stored in this browser when the preview was made. The write compares them again. */
  storedHeads: string[];
  existingTransfer: { id: string; successor: string; peer: string } | null;
  compromised: string | null;
  transfer: Envelope | null;
  acceptances: { id: string; peer: string; href?: string; external: boolean }[];
  retryRecovery?: boolean;
  recoveryBlocked: string | null;
  /** Why the ordinary handover is blocked, or null. */
  blocked: string | null;
  digest: string;
  successorRevision?: string | null;
}
/** A peer whose scan stopped early, answered against the API contract, or listed claims it could not prove. */
function scanIncomplete(k: PeerKnowledge): boolean {
  return k.outcome === "partial";
}
/** A peer that could not be reached at all. */
function unanswered(k: PeerKnowledge): boolean {
  return k.outcome === "unreachable";
}
const WITHDRAWN =
  "Nothing was signed. Review your choices and press Sign again.";
const HISTORY = "The history changed. Review it and approve again.";
const SELECTED = "The selected key changed. Return to Your key.";
const CONFLICT = "Nothing was saved or sent. Reload and review again.";
const SAVE_FAILED = "Could not save. Nothing was sent.";
const RECOVERY_CHANGED =
  "The acceptance search changed. Review the new result before recovery.";

export async function handoverPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  const { session } = app;
  context.title("Move to a new key");
  main.className = "";
  main.append(el("h1", { class: "page", text: "Move to a new key" }));
  if (!session.storageAvailable || !session.backup) {
    main.append(
      noticeAction(
        "Create or restore your key first. A handover needs the old key in this browser.",
        link("Your key", "/identity", { class: "btn" }),
      ),
    );
    return;
  }
  const old = session.backup;
  const requested = route.params.getAll("key");
  if (
    requested.length > 1 ||
    (requested.length === 1 && requested[0] !== old.identity)
  ) {
    main.append(
      noticeAction(SELECTED, link("Your key", "/identity", { class: "btn" })),
    );
    return;
  }
  let existing: HandoverRecord | null = null;
  let retiredElsewhere: HandoverRecord | null = null;
  let knownTransferId: string | null = null;
  let compromised = false;
  try {
    const storedSelected = await app.store.get<KeyBackup>("keys", "selected");
    if (storedSelected?.identity !== old.identity) {
      if (!context.live()) return;
      main.append(
        noticeAction(SELECTED, link("Your key", "/identity", { class: "btn" })),
      );
      return;
    }
    existing =
      (await app.store.get<HandoverRecord>(
        "keys",
        `handover:${old.identity}`,
      )) ?? null;
    retiredElsewhere =
      (await app.store.get<HandoverRecord>(
        "keys",
        `handover-of:${old.identity}`,
      )) ?? null;
    const facts = await session.keyFacts(old.identity);
    knownTransferId = facts.transferKnown;
    compromised = facts.compromised;
  } catch {
    if (!context.live()) return;
    main.append(
      noticeAction(
        "Could not check this key.",
        button("Try again", () => location.reload(), { class: "btn" }),
      ),
    );
    return;
  }
  if (!context.live()) return;
  if (existing) {
    main.append(
      p(
        "This key already signed a handover. The stored events are reused for retries. No new signature is offered.",
        "small",
      ),
    );
    renderExisting(main, app, existing, "Handover status", context.signal);
    return;
  }
  if (compromised) {
    main.append(
      p(
        "A theft notice exists for this key. This page offers no handover.",
        "notice",
      ),
    );
    return;
  }
  const recoveryOnly = Boolean(knownTransferId);
  if (retiredElsewhere)
    main.append(
      p(
        `This key is the successor of ${shortIdentity(retiredElsewhere.old)}. A second handover would retire it in turn.`,
        "meta",
      ),
    );
  if (!recoveryOnly)
    main.append(
      el(
        "div",
        { class: "stack small", style: "margin:8px 0 16px" },
        p(
          "The old key signs a transfer naming the new key and then retires. Ordinary actions from the old key stop. The new key signs an acceptance as its first and only first event.",
        ),
        p(
          "Every branch that this browser or a configured peer reports is fetched, verified, and included, so known work keeps its authority. Conflicting transfers suspend automatic continuity. Old-key actions that nobody here has seen lose ordinary authority after the transfer. There is no grace period and no undo.",
        ),
      ),
    );
  // Step 1: the successor key.
  const step1 = el("section", { "aria-labelledby": "s1" });
  step1.append(
    el("h2", {
      id: "s1",
      class: "section",
      text: "1. Create and back up the new key",
    }),
  );
  let successor: { backup: KeyBackup; key: CryptoKey } | null = null;
  let successorTested = false;
  let testingBackup = false;
  const handoverApproval = createApproval(() => session.identity);
  const recoveryApproval = createApproval(() => session.identity);
  const acknowledgments = { fingerprint: false, retire: false, unseen: false };
  const resetApprovals = () => {
    acknowledgments.fingerprint = false;
    acknowledgments.retire = false;
    acknowledgments.unseen = false;
    handoverApproval.advance();
  };
  const keyBox = el("div");
  step1.append(keyBox);
  main.append(step1);
  // Step 2: known history.
  const step2 = el("section", { "aria-labelledby": "s2" });
  step2.append(
    el("h2", {
      id: "s2",
      class: "section",
      text: "2. Known history of the old key",
    }),
  );
  const historyBox = el("div", {
    class: "stack",
    "aria-live": "polite",
    role: "region",
    "aria-label": "Known history",
  });
  const checkHistory = lifecycleProgress(context.signal, step2);
  step2.append(historyBox);
  main.append(step2);
  // Step 3: approval and signatures.
  const step3 = el("section", { "aria-labelledby": "s3" });
  step3.append(
    el("h2", { id: "s3", class: "section", text: "3. Approve and sign" }),
  );
  const approveBox = el("div", { class: "stack" });
  step3.append(approveBox);
  main.append(step3);
  let gathered: Gathered | null = null;
  let gatherFailure: string | null = null;
  const lostSight = () =>
    Boolean(
      knownTransferId &&
        knownTransferId !== "conflicting-transfers" &&
        gathered &&
        gathered.existingTransfer?.id !== knownTransferId,
    );
  const limitToRecovery = () => {
    const found = Boolean(gathered?.existingTransfer) && !lostSight();
    const only = recoveryOnly || found;
    step1.hidden = only;
    step3.hidden = only;
  };
  if (recoveryOnly) limitToRecovery();
  const handoverFacts = (): ApprovalFacts => ({
    live: context.live(),
    ready: Boolean(
      successor &&
        successorTested &&
        !testingBackup &&
        gathered &&
        !gatherFailure &&
        !gathered.blocked &&
        !gathered.existingTransfer &&
        !gathered.compromised,
    ),
    approved:
      acknowledgments.fingerprint &&
      acknowledgments.retire &&
      acknowledgments.unseen,
    key: old.identity,
  });
  const renderKey = () => {
    keyBox.replaceChildren();
    if (!successor) {
      const form = el("form", { class: "card", "aria-label": "New key" });
      const pass = field("New passphrase for the new key", {
        type: "password",
        autocomplete: "new-password",
        required: true,
        hint: "At least 12 characters. It protects the new key's backup.",
      });
      const repeat = field("Repeat passphrase", {
        type: "password",
        autocomplete: "new-password",
        required: true,
      });
      const error = el("p", { class: "notice", role: "alert" });
      error.hidden = true;
      const submit = el("button", {
        type: "submit",
        class: "btn btn-primary",
        text: "Create the new key",
      });
      form.append(
        pass.wrapper,
        repeat.wrapper,
        error,
        el("div", { class: "actions" }, submit),
      );
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (Array.from(pass.input.value).length < 12) {
          error.textContent = "Use at least 12 characters.";
          error.hidden = false;
          return;
        }
        if (pass.input.value !== repeat.input.value) {
          error.textContent = "The passphrases differ.";
          error.hidden = false;
          return;
        }
        submit.disabled = true;
        try {
          successor = await createKey(pass.input.value);
          pass.input.value = "";
          repeat.input.value = "";
          renderKey();
          renderApprove();
          focusIfBody(keyBox);
        } catch (failure) {
          error.textContent = describe(failure);
          error.hidden = false;
          submit.disabled = false;
          if (document.activeElement === document.body)
            submit.focus({ preventScroll: true });
        }
      });
      keyBox.append(form);
      return;
    }
    const card = el("div", {
      class: "card stack",
      role: "region",
      "aria-label": "New key",
    });
    card.append(
      p("New key fingerprint", "meta"),
      el("p", {
        class: "fingerprint",
        text: fingerprintText(successor.backup.identity),
      }),
      p(
        "Download the encrypted backup, then test it below. The handover cannot be signed before the test passes. The new key is not installed until both signatures are saved.",
        "small",
      ),
      button(
        "Download the new key's backup",
        () =>
          download(
            `jbovlacku-key-backup-${successor!.backup.identity.slice(8, 16)}.json`,
            JSON.stringify(successor!.backup, null, 2),
          ),
        { class: "btn" },
      ),
    );
    const test = el("form", {
      style: "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end",
      "aria-label": "Backup test",
    });
    const file = field("Backup file", { type: "file", wrapperClass: "" });
    const pass = field("Its passphrase", {
      type: "password",
      autocomplete: "off",
      wrapperClass: "",
    });
    const submit = el("button", {
      type: "submit",
      class: "btn",
      text: "Test the backup",
    });
    const outcome = el("p", {
      class: "small",
      role: "status",
      style: "flex-basis:100%;margin:0",
    });
    test.append(file.wrapper, pass.wrapper, submit, outcome);
    test.addEventListener("submit", async (event) => {
      event.preventDefault();
      const chosen = (file.input as HTMLInputElement).files?.[0];
      if (!chosen) {
        outcome.textContent = "Choose the downloaded backup file.";
        return;
      }
      submit.disabled = true;
      testingBackup = true;
      successorTested = false;
      resetApprovals();
      if (handoverApproval.cancel()) app.announce(WITHDRAWN);
      renderApprove();
      try {
        const imported = parseBackup(await chosen.text());
        if (imported.identity !== successor!.backup.identity)
          throw new Error("This file belongs to another key.");
        await unlockKey(imported, pass.input.value);
        successorTested = true;
        outcome.textContent = "The backup opens and recovers the new key.";
        pass.input.value = "";
      } catch (failure) {
        successorTested = false;
        outcome.textContent = `The backup test failed: ${describe(failure)}`;
      } finally {
        testingBackup = false;
        submit.disabled = false;
        resetApprovals();
        if (context.live()) renderApprove();
        if (submit.isConnected && document.activeElement === document.body)
          submit.focus({ preventScroll: true });
      }
    });
    card.append(test);
    keyBox.append(card);
  };
  const checkFailure = (error: unknown) => {
    const message = couldNotCheck(error);
    if (error instanceof HistoryCheckStopped) {
      gatherFailure = message;
      renderHistory();
      renderApprove();
    } else app.announce(message);
  };
  const gather = () => checkHistory(async (signal, progress): Promise<Gathered> => {
    const offline = app.offlineSigning.value;
    const peers = offline ? [] : configuredPeers(app).peers;
    const { history, knowledge, fetched, stopped, evidence } = await readLifecycleHistory(
      app.store, old.identity, peers, !offline, signal, progress,
    );
    if (stopped?.outcome === "unreachable") throw new Error(stopped.status + ".");
    let existingTransfer: Gathered["existingTransfer"] = null;
    let compromised: string | null = null;
    let blocked = stopped
      ? `${stopped.peer.label}: ${stopped.status}. The ordinary handover needs a complete scan of every configured peer.`
      : null;
    if (!history.complete)
      blocked ??=
        'This browser has not finished loading this key\'s history. Clear "Sign from history saved in this browser only" on Your key, and try again with a connection. The ordinary handover needs the complete known history.';
    // Lifecycle state comes from the complete authenticated union, including fetched branches.
    for (const envelope of history.events.values()) {
      if (history.invalidActions?.has(envelope.id)) continue;
      if (envelope.header.action.kind === "identity.transfer")
        existingTransfer = {
          id: envelope.id,
          successor: String(envelope.header.action.successor),
          peer: evidence(envelope.id).label,
        };
      if (envelope.header.action.kind === "identity.compromise")
        compromised = evidence(envelope.id).label;
    }
    const transferIds = [...history.events.values()]
      .filter((event) => !history.invalidActions?.has(event.id) && event.header.action.kind === "identity.transfer");
    let transfer: Envelope | null = null;
    let recoveryBlocked: string | null = null;
    const acceptances: Gathered["acceptances"] = [];
    let successorRevision: string | null | undefined;
    let retryRecovery = false;
    if (existingTransfer) {
      // A discovered transfer retires ordinary signing even if its acceptance is lost.
      const db = await app.store.database;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("keys", "readwrite");
        const keys = tx.objectStore("keys");
        const request = keys.get(`transfer-known:${old.identity}`);
        request.onsuccess = () =>
          keys.put(
            transferIds.length !== 1 ||
              (request.result && request.result !== existingTransfer!.id)
              ? "conflicting-transfers"
              : existingTransfer!.id,
            `transfer-known:${old.identity}`,
          );
        tx.oncomplete = () => resolve();
        tx.onabort = () =>
          reject(
            tx.error ??
              new Error("Local storage did not save the transfer state."),
          );
        tx.onerror = () => {};
      });
      const successor = await readLifecycleHistory(
        app.store, existingTransfer.successor, peers, !offline, signal, progress,
      );
      const successorHistory = successor.history;
      const failed = stopped ?? successor.stopped ??
        [...knowledge, ...successor.knowledge].find((peer) => unanswered(peer));
      retryRecovery = !!failed;
      const cause = failed && `${failed.peer.label}: ${failed.status}`;
      if (!peers.length || cause)
        recoveryBlocked = `${cause ? cause + ". " : ""}Recovery needs a complete answer from every configured peer. An unanswered or incomplete peer blocks it.`;
      if (transferIds.length !== 1) {
        retryRecovery = false;
        recoveryBlocked =
          "Conflicting transfers block recovery. No acceptance can be signed here.";
      }
      if (blocked || compromised)
        recoveryBlocked ??=
          "The old key's history or compromise state blocks recovery.";
      transfer = history.events.get(existingTransfer.id) ?? null;
      if (
        !transfer ||
        history.invalidActions?.has(transfer.id) ||
        transfer.id !== existingTransfer.id ||
        transfer.header.issuer !== old.identity ||
        transfer.header.action.kind !== "identity.transfer" ||
        transfer.header.action.successor !== existingTransfer.successor
      )
        recoveryBlocked ??=
          "The transfer is absent from the complete authenticated history. Recovery is blocked.";
      successorRevision = successorHistory.revision;
      for (const event of successorHistory.events.values())
        if (
          !successorHistory.invalidActions?.has(event.id) &&
          event.header.action.kind === "identity.accept" &&
          event.header.action.transfer === existingTransfer.id
        ) {
          const { label, source } = successor.evidence(event.id);
          const external = !!source && historyPeer(source) !== historyPeer();
          const href = source && (external ? `${source.base}/events/${encodeURIComponent(event.id)}` : routes.definition(event.id));
          acceptances.push({ id: event.id, peer: label, href, external });
        }
      if (
        !successorHistory.complete ||
        successorHistory.events.size
      )
        recoveryBlocked ??=
          "The successor already has history or an acceptance. Reuse its signed records. Recovery cannot sign another first event.";
      if (acceptances.length)
        recoveryBlocked =
          "An acceptance already exists. Use the new key's backup. If you changed keys on another device, open the new backup in a fresh browser profile. Keep this profile. Your drafts and unsent records stay here.";
    }
    const heads = [...history.frontier].sort();
    const digest = JSON.stringify({
      heads,
      transfer: existingTransfer?.id,
      compromised: !!compromised,
      blocked,
      recoveryBlocked,
      acceptances: acceptances.map(({ id }) => id),
      peers: knowledge.map((k) => [k.peer.id, k.outcome, k.status, k.heads]),
    });
    return {
      history,
      knowledge,
      heads,
      fetched,
      storedHeads: history.storedHeads,
      existingTransfer,
      compromised,
      blocked,
      transfer,
      acceptances,
      recoveryBlocked,
      digest,
      successorRevision,
      retryRecovery,
    };
  });
  const renderHistory = () => {
    historyBox.replaceChildren();
    if (gatherFailure) {
      historyBox.append(
        p(gatherFailure, "notice"),
        button("Retry", () => void loadHistory(), { class: "btn" }),
      );
      return;
    }
    if (!gathered) {
      historyBox.append(
        p(
          recoveryOnly
            ? "Checking for an acceptance…"
            : "Searching this browser and every configured peer for the old key's heads and lifecycle events…",
          "small",
        ),
      );
      return;
    }
    if (lostSight()) {
      historyBox.append(
        p("Could not verify the transfer.", "notice"),
        button("Try again", () => location.reload(), { class: "btn" }),
      );
      limitToRecovery();
      return;
    }
    const g = gathered;
    if (g.history.complete && !g.blocked) {
      historyBox.append(
        p(
          `${g.heads.length === 1 ? "One known head" : `${g.heads.length} known heads`} over ${g.history.events.size} verified record${g.history.events.size === 1 ? "" : "s"}${g.fetched ? `, ${g.fetched} new to this browser` : ""}. The transfer follows every known head, so all of this work keeps its authority.`,
          "small",
        ),
      );
      if (g.heads.length > 1)
        historyBox.append(
          p(
            "More than one head means separate device branches. Every branch is included. Opposite judgments in different branches stay conflicted until a later event resolves them.",
            "small",
          ),
        );
    }
    const list = el("ul", { class: "small" });
    for (const k of g.knowledge) {
      const item = el("li");
      if (k.outcome === "complete") {
        item.append(
          text(
            `${k.peer.label}: ${k.heads.length === 0 ? "no own events" : k.heads.length === 1 ? "one head" : `${k.heads.length} heads`}, scan complete.`,
          ),
        );
        if (k.transfers.length)
          item.append(
            text(
              ` It holds a transfer by this key to ${k.transfers.map((t) => shortIdentity(t.successor)).join(", ")}.`,
              "warn",
            ),
          );
        if (k.compromises.length)
          item.append(
            text(" It holds a compromise notice by this key.", "warn"),
          );
      } else if (scanIncomplete(k)) {
        item.append(text(`${k.peer.label}: ${k.status}.`, "warn"));
      } else {
        item.append(
          text(
            `${k.peer.label}: did not answer (${k.status}). Its unseen old-key actions, if any, lose ordinary authority after the transfer.`,
          ),
        );
      }
      list.append(item);
    }
    historyBox.append(list);
    if (g.blocked) historyBox.append(p(g.blocked, "notice"));
    if (!g.compromised && !g.acceptances.length && (g.existingTransfer ? g.retryRecovery : g.blocked))
      historyBox.append(button("Retry", () => void loadHistory(), { class: "btn" }));
    if (g.compromised)
      historyBox.append(
        p(
          `A compromise notice by this key exists on ${g.compromised}. A transfer after a compromise never restores inherited continuity. This page offers no handover.`,
          "notice",
        ),
      );
    if (g.existingTransfer)
      historyBox.append(
        p(
          `A transfer by this key already exists on ${g.existingTransfer.peer} (${g.existingTransfer.id.slice(0, 20)}…, to ${shortIdentity(g.existingTransfer.successor)}). A second transfer would freeze continuity. This page offers no new transfer. The acceptance search below names any authenticated result. Use the successor backup only for the recovery flow below.`,
          "notice",
        ),
      );
    limitToRecovery();
  };
  const renderRecovery = () => {
    const g = gathered;
    if (lostSight() || !g?.existingTransfer) return;
    const box = el("section", {
      class: "card stack",
      "aria-label": "Acceptance recovery",
    });
    historyBox.append(box);
    box.append(
      el("h3", { text: "Acceptance search" }),
      p(`Transfer ${g.existingTransfer.id}`, "fingerprint"),
    );
    for (const found of g.acceptances)
      box.append(
        el(
          "p",
          { class: "small" },
          text(`${found.peer}: authenticated acceptance `),
          found.href ? link(found.id, found.href, { class: "touch-link", ...(found.external && { target: "_blank", rel: "noopener" }) }) : text(found.id),
        ),
      );
    if (g.recoveryBlocked) {
      box.append(p(g.recoveryBlocked, "notice"));
      return;
    }
    box.append(
      p(
        "Every configured peer answered. No acceptance for this transfer was found. Negative answers do not prove global absence.",
        "small",
      ),
    );
    const form = el("form", { class: "stack", "aria-label": "Recover a lost acceptance" });
    const file = field("Successor backup file", {
      type: "file",
      required: true,
    });
    const pass = field("Successor backup passphrase", {
      type: "password",
      autocomplete: "off",
      required: true,
    });
    let fingerprint = false;
    let hidden = false;
    const submit = el("button", {
      type: "submit",
      class: "btn btn-primary",
      text: "Sign one recovery acceptance",
    });
    const recoveryFacts = (): ApprovalFacts => ({
      live: context.live(),
      ready: Boolean(file.input.files?.length),
      approved: fingerprint && hidden,
      key: old.identity,
    });
    const refresh = () => {
      if (recoveryApproval.frozen()) return;
      if (recoveryApproval.idle())
        submit.textContent = "Sign one recovery acceptance";
      const enabled =
        recoveryApproval.holds(recoveryFacts()) && recoveryApproval.idle();
      if (document.activeElement === submit && !enabled) return;
      submit.disabled = !enabled;
    };
    const changedApproval = (apply: (value: boolean) => void, value: boolean) => {
      if (recoveryApproval.frozen()) return;
      apply(value);
      recoveryApproval.advance();
      if (recoveryApproval.cancel()) app.announce(WITHDRAWN);
      refresh();
    };
    const clearRecovery = () => {
      fingerprint = false;
      hidden = false;
      for (const box of form.querySelectorAll<HTMLInputElement>(
        "input[type=checkbox]",
      ))
        box.checked = false;
      recoveryApproval.advance();
      if (recoveryApproval.cancel()) app.announce(WITHDRAWN);
      refresh();
    };
    file.input.addEventListener("change", () => {
      if (recoveryApproval.frozen()) return;
      clearRecovery();
    });
    form.append(
      file.wrapper,
      pass.wrapper,
      p(
        `From ${fingerprintText(old.identity)} to ${fingerprintText(g.existingTransfer.successor)}`,
      ),
      checkbox(
        `I checked the successor fingerprint ${fingerprintText(g.existingTransfer.successor)}.`,
        false,
        (v) => changedApproval((value) => (fingerprint = value), v),
      ),
      checkbox(
        "I understand that an undiscovered acceptance can later freeze continuity. This signs one new acceptance, not a safe retry. No new transfer is signed, and the old key stays retired.",
        false,
        (v) => changedApproval((value) => (hidden = value), v),
      ),
      submit,
    );
    box.append(form);
    refresh();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const attempt = recoveryApproval.begin(recoveryFacts());
      if (!attempt) return;
      const chosen = file.input.files?.[0];
      if (!chosen) {
        recoveryApproval.end(attempt);
        return;
      }
      const copy = {
        transferId: g.existingTransfer!.id,
        successor: g.existingTransfer!.successor,
        digest: g.digest,
        file: chosen,
        offline: app.offlineSigning.value,
        recipients: JSON.stringify(configuredPeers(app).recipients),
      };
      submit.textContent = "Checking the known history…";
      let signing = false;
      let navigated = false;
      let returnFocus = false;
      try {
        if (chosen.size > 16384) throw new Error("The backup exceeds 16 KiB.");
        const backup = parseBackup(await copy.file.text());
        if (!context.live() || !recoveryApproval.owns(attempt)) return;
        if (backup.identity !== copy.successor)
          throw new Error(
            "This backup does not recover the transfer's successor key.",
          );
        const key = await unlockKey(backup, pass.input.value);
        if (!context.live() || !recoveryApproval.owns(attempt)) return;
        let fresh: Gathered;
        returnFocus = document.activeElement === submit;
        submit.disabled = true;
        try {
          fresh = await gather();
        } catch (error) {
          if (!context.live() || isAbort(error)) return;
          if (!recoveryApproval.owns(attempt)) return;
          checkFailure(error);
          return;
        }
        if (!context.live() || !recoveryApproval.owns(attempt)) return;
        if (
          fresh.digest !== copy.digest ||
          fresh.recoveryBlocked ||
          !fresh.transfer ||
          fresh.transfer.id !== copy.transferId ||
          app.offlineSigning.value !== copy.offline ||
          JSON.stringify(configuredPeers(app).recipients) !== copy.recipients
        ) {
          gathered = fresh;
          recoveryApproval.end(attempt);
          renderHistory();
          renderRecovery();
          focusIfBody(historyBox);
          app.announce(RECOVERY_CHANGED);
          return;
        }
        const selected = await app.store.get<KeyBackup>("keys", "selected");
        if (!context.live() || !recoveryApproval.owns(attempt)) return;
        if (selected?.identity !== old.identity) {
          recoveryApproval.end(attempt);
          app.announce(SELECTED);
          refresh();
          return;
        }
        await app.store.requireOwnRevision(old.identity, fresh.history.revision);
        await app.store.requireOwnRevision(copy.successor, fresh.successorRevision);
        if (!recoveryApproval.freeze(recoveryFacts(), attempt)) {
          if (context.live() && recoveryApproval.owns(attempt)) {
            recoveryApproval.end(attempt);
            app.announce(WITHDRAWN);
          }
          return;
        }
        signing = true;
        pass.input.value = "";
        submit.textContent = "Signing…";
        for (const node of form.querySelectorAll("input, button")) {
          if (node === submit) continue;
          if (node === document.activeElement)
            submit.focus({ preventScroll: true });
          (node as HTMLInputElement).disabled = true;
        }
        const recipients = JSON.parse(copy.recipients) as Record<
          string,
          SavedRecipient
        >;
        const transport = await signWith(key, copy.successor, [], {
          kind: "identity.accept",
          transfer: copy.transferId,
        });
        const transfer = fresh.transfer;
        const accept = outboxItem(
          transport,
          crypto.randomUUID(),
          0,
          recipients,
        );
        await saveAndDeliver(
          app,
          [transfer.id, accept.id],
          () =>
            queueRecoveryAcceptance(
              app.store, transfer, accept, old, backup,
              fresh.history.revision, fresh.successorRevision,
            ),
          () => session.adoptSuccessor(backup, key),
        );
        if (!context.live()) return;
        navigated = true;
        navigate("/identity");
        app.announce(switched(old.identity, backup.identity));
      } catch (error) {
        if (!context.live() || isAbort(error)) return;
        if (!recoveryApproval.owns(attempt)) return;
        app.announce(
          signing
            ? error instanceof LifecycleConflictError
              ? CONFLICT
              : SAVE_FAILED
            : describe(error),
        );
      } finally {
        recoveryApproval.end(attempt);
        if (submit.isConnected && context.live() && !navigated && recoveryApproval.idle()) {
          refresh();
          if (
            returnFocus &&
            !submit.disabled &&
            document.activeElement === document.body
          )
            submit.focus({ preventScroll: true });
        }
      }
    });
  };
  const renderApprove = () => {
    approveBox.replaceChildren();
    if (!successor) {
      approveBox.append(p("Create the new key first.", "meta"));
      return;
    }
    if (!successorTested) {
      approveBox.append(p("Test the new key's backup first.", "meta"));
      return;
    }
    if (!gathered || gatherFailure) {
      approveBox.append(
        p("The old key's history is not established yet.", "meta"),
      );
      return;
    }
    const g = gathered;
    if (g.blocked || g.existingTransfer || g.compromised) {
      approveBox.append(
        p(
          "The old key's state blocks the handover. See above. Nothing is signed.",
          "meta",
        ),
      );
      return;
    }
    const down = g.knowledge.filter(unanswered);
    const changedBox = (
      apply: (value: boolean) => void,
      value: boolean,
    ) => {
      if (handoverApproval.frozen()) return;
      apply(value);
      handoverApproval.advance();
      if (handoverApproval.cancel()) app.announce(WITHDRAWN);
      refresh();
    };
    approveBox.append(
      p(
        `From ${fingerprintText(old.identity)} to ${fingerprintText(successor.backup.identity)}`,
      ),
      checkbox(
        `I checked the new key fingerprint ${fingerprintText(successor.backup.identity)}.`,
        acknowledgments.fingerprint,
        (v) => changedBox((value) => (acknowledgments.fingerprint = value), v),
      ),
      checkbox(
        "I understand that the old key retires now, that there is no undo, and that an old-key holder can still disrupt references that rely on the old key.",
        acknowledgments.retire,
        (v) => changedBox((value) => (acknowledgments.retire = value), v),
      ),
      checkbox(
        `I understand that old-key actions unseen by this browser and the answering peers${down.length ? `, and anything held only by ${down.map((k) => k.peer.label).join(", ")}, which did not answer,` : ""} lose ordinary authority, and that a conflicting transfer suspends continuity.`,
        acknowledgments.unseen,
        (v) => changedBox((value) => (acknowledgments.unseen = value), v),
      ),
    );
    const sign = button("Sign the handover", () => void signHandover(sign), {
      class: "btn btn-primary",
    });
    function refresh() {
      if (handoverApproval.frozen()) return;
      if (handoverApproval.idle()) sign.textContent = "Sign the handover";
      const enabled =
        handoverApproval.holds(handoverFacts()) && handoverApproval.idle();
      if (document.activeElement === sign && !enabled) return;
      sign.disabled = !enabled;
    }
    refresh();
    approveBox.append(
      el(
        "div",
        { class: "actions" },
        sign,
        link("Cancel", "/identity", { class: "btn btn-quiet" }),
      ),
    );
    approveBox.append(
      p(
        "The known history is checked again right before signing. If it changed, the preview updates and needs your approval again. Both events are saved in this browser together with the new key before anything is sent. Upload can be partial. Your key shows delivery for each record.",
        "meta",
      ),
    );
  };
  const sameHandover = (
    copy: {
      successor: string;
      digest: string;
      storedHeads: string;
      offline: boolean;
      recipients: string;
    },
    fresh: Gathered,
  ) =>
    fresh.digest === copy.digest &&
    [...fresh.storedHeads].sort().join(" ") === copy.storedHeads &&
    app.offlineSigning.value === copy.offline &&
    JSON.stringify(configuredPeers(app).recipients) === copy.recipients &&
    successor?.backup.identity === copy.successor &&
    successorTested &&
    !testingBackup;
  const storedHandoverStop = async (
    identity: string,
    expectedHeads: string,
  ): Promise<string | null> => {
    const selected = await app.store.get<KeyBackup>("keys", "selected");
    if (selected?.identity !== identity || session.backup?.identity !== identity)
      return SELECTED;
    const [facts, storedHeads] = await Promise.all([
      session.keyFacts(identity),
      app.store.get<string[]>("heads", identity),
    ]);
    if (facts.handover || facts.compromised || facts.transferKnown)
      return HISTORY;
    if ([...(storedHeads ?? [])].sort().join(" ") !== expectedHeads) return HISTORY;
    return null;
  };
  const signHandover = async (sign: HTMLButtonElement) => {
    const attempt = handoverApproval.begin(handoverFacts());
    if (!attempt || !successor || !gathered) return;
    const copy = {
      old: old.identity,
      successor: successor.backup.identity,
      digest: gathered.digest,
      storedHeads: [...gathered.storedHeads].sort().join(" "),
      heads: [...gathered.heads].sort(),
      offline: app.offlineSigning.value,
      recipients: JSON.stringify(configuredPeers(app).recipients),
    };
    const successorKey = successor.key;
    const successorBackup = successor.backup;
    sign.textContent = "Checking the known history…";
    let ran = false;
    let signing = false;
    let navigated = false;
    let returnFocus = false;
    const showChanged = (fresh: Gathered | null, message: string) => {
      if (fresh) {
        gathered = fresh;
        gatherFailure = null;
      }
      resetApprovals();
      handoverApproval.end(attempt);
      if (!context.live()) return;
      renderHistory();
      renderRecovery();
      renderApprove();
      focusIfBody(approveBox, historyBox, keyBox);
      app.announce(message);
    };
    try {
      const run = async () => {
        ran = true;
        if (!context.live() || !handoverApproval.owns(attempt)) return;
        returnFocus = document.activeElement === sign;
        sign.disabled = true;
        let fresh: Gathered;
        try {
          fresh = await gather();
        } catch (error) {
          if (!context.live() || isAbort(error)) return;
          if (!handoverApproval.owns(attempt)) return;
          checkFailure(error);
          return;
        }
        if (!context.live() || !handoverApproval.owns(attempt)) return;
        if (!sameHandover(copy, fresh)) {
          showChanged(fresh, HISTORY);
          return;
        }
        let stop: string | null;
        try {
          stop = await storedHandoverStop(copy.old, copy.storedHeads);
        } catch (error) {
          if (!context.live() || isAbort(error)) return;
          if (!handoverApproval.owns(attempt)) return;
          app.announce(couldNotCheck(error));
          return;
        }
        if (!context.live() || !handoverApproval.owns(attempt)) return;
        if (stop) {
          showChanged(null, stop);
          return;
        }
        if (!session.unlocked || !session.workingKey) {
          handoverApproval.end(attempt);
          if (context.live()) app.announce(WITHDRAWN);
          return;
        }
        if (session.backup?.identity !== copy.old) {
          showChanged(null, SELECTED);
          return;
        }
        await app.store.requireOwnRevision(copy.old, fresh.history.revision);
        await app.store.requireOwnRevision(copy.successor);
        if (!handoverApproval.freeze(handoverFacts(), attempt)) {
          if (context.live() && handoverApproval.owns(attempt)) {
            handoverApproval.end(attempt);
            app.announce(WITHDRAWN);
          }
          return;
        }
        signing = true;
        sign.textContent = "Signing…";
        for (const node of approveBox.querySelectorAll("input, button")) {
          if (node === sign) continue;
          if (node === document.activeElement)
            sign.focus({ preventScroll: true });
          (node as HTMLInputElement).disabled = true;
        }
        for (const node of approveBox.querySelectorAll("a")) {
          node.addEventListener("click", (event) => event.preventDefault());
          node.tabIndex = -1;
        }
        const recipients = JSON.parse(copy.recipients) as Record<
          string,
          SavedRecipient
        >;
        const transfer = await signWith(session.workingKey, copy.old, copy.heads, {
          kind: "identity.transfer",
          successor: copy.successor,
        });
        // A newer tab can take over while the first signature is in progress.
        await app.store.database;
        const accept = await signWith(successorKey, copy.successor, [], {
          kind: "identity.accept",
          transfer: transfer.envelope.id,
        });
        const group = crypto.randomUUID();
        await saveAndDeliver(
          app,
          [transfer.envelope.id, accept.envelope.id],
          () =>
            queueHandover(app.store, {
              transfer: outboxItem(transfer, group, 0, recipients),
              accept: outboxItem(accept, group, 1, recipients),
              successor: successorBackup,
              old,
              successorTested,
              expectedHeads: copy.storedHeads.split(" ").filter(Boolean),
              expectedRevision: fresh.history.revision,
            }),
          () => session.adoptSuccessor(successorBackup, successorKey),
        );
        if (!context.live()) return;
        navigated = true;
        navigate("/identity");
        app.announce(switched(copy.old, copy.successor));
      };
      await session.requireUnlocked("The handover", run, {
        key: copy.old,
        refused: () => showChanged(null, SELECTED),
      });
      if (!ran && context.live() && handoverApproval.owns(attempt)) {
        handoverApproval.end(attempt);
        app.announce(WITHDRAWN);
      }
    } catch (error) {
      if (!context.live() || isAbort(error)) return;
      if (!signing) {
        if (handoverApproval.owns(attempt)) app.announce(describe(error));
        return;
      }
      app.announce(
        error instanceof LifecycleConflictError ? CONFLICT : SAVE_FAILED,
      );
    } finally {
      handoverApproval.end(attempt);
      if (
        sign.isConnected &&
        context.live() &&
        !navigated &&
        handoverApproval.idle()
      ) {
        sign.textContent = "Sign the handover";
        const enabled = handoverApproval.holds(handoverFacts());
        if (document.activeElement !== sign || enabled) sign.disabled = !enabled;
        if (
          returnFocus &&
          !sign.disabled &&
          document.activeElement === document.body
        )
          sign.focus({ preventScroll: true });
      }
    }
  };
  async function loadHistory() {
    const active = document.activeElement;
    const retrying = active instanceof HTMLElement && historyBox.contains(active);
    gatherFailure = null;
    gathered = null;
    renderHistory();
    renderRecovery();
    renderApprove();
    try {
      gathered = await gather();
    } catch (error) {
      if (!context.live()) return;
      gatherFailure = couldNotCheck(error);
    }
    if (!context.live()) return;
    renderHistory();
    renderRecovery();
    renderApprove();
    if (retrying) focusIfBody(historyBox, approveBox, keyBox);
  }
  renderKey();
  await loadHistory();
}
export class HistoryCheckStopped extends Error {}

/** Keeps the progress and Stop control with the check that owns them. */
export function lifecycleProgress(page: AbortSignal, parent: HTMLElement) {
  let active: AbortController | undefined;
  const status = el("p", { role: "status" });
  const stop = button("Stop", () => active?.abort(new HistoryCheckStopped("You stopped the history check.")), { class: "btn" });
  const box = el("div", { class: "stack" }, status, stop);
  box.hidden = true;
  parent.append(box);
  return async <T>(run: (signal: AbortSignal, progress: (peer: Peer, saved: number) => void) => Promise<T>) => {
    active?.abort();
    const check = active = new AbortController();
    box.hidden = false;
    status.textContent = "Checking the key's history…";
    try {
      return await run(AbortSignal.any([page, check.signal]), (peer, saved) => {
        if (active === check) status.textContent = `Checking ${peer.label}. Saved ${saved} ${saved === 1 ? "record" : "records"}.`;
      });
    } finally {
      if (active === check) {
        active = undefined;
        box.hidden = true;
      }
    }
  };
}

/**
 * Saves lifecycle records and gives each one its first explicit delivery turn.
 * The turn exists before the records do, so no automatic turn comes first.
 */
export async function saveAndDeliver(
  app: App,
  ids: string[],
  save: () => Promise<OutboxItem[]>,
  adopt?: () => void,
) {
  const action = app.delivery.holdAutomatic(ids);
  try {
    const rows = await save();
    action.saved(rows);
    adopt?.();
    app.own.invalidate();
    void app.delivery.deliverGroup(ids, action).finally(action.release);
  } catch (error) {
    action.release();
    throw error;
  }
}

const CONTINUITY =
  "Whether trust and votes carry over depends on the history each server knows.";
const CHECKING = "Checking delivery…";

/** Names both keys. Two keys that share a short form use the grouped fingerprint. */
function switched(from: string, to: string): string {
  const names = [from, to];
  return `This browser switched from ${keyLabel(from, names)} to ${keyLabel(to, names)}.`;
}

function renderDeliveryCard(
  container: HTMLElement,
  app: App,
  label: string,
  readError: string,
  marker: "handover" | "notice",
  project: (
    rows: OutboxItem[],
    unreadable: boolean,
  ) => {
    headline: string;
    lines: string[];
    done: boolean;
    lead: string;
  } | null,
  extras: (done: boolean) => HTMLElement[],
  signal?: AbortSignal,
) {
  if (signal?.aborted) return;
  const box = el("div", {
    class: "card stack",
    role: "region",
    "aria-label": label,
  });
  container.append(box);
  const readWarning =
    marker === "handover"
      ? el("p", {
          class: "small notice",
          "data-handover-read-error": "",
          text: readError,
        })
      : el("p", {
          class: "small notice",
          "data-notice-read-error": "",
          text: readError,
        });
  const statusLine = el("p", {
    class: "small",
    style: "font-weight:650;margin:0",
    tabindex: "-1",
    text: CHECKING,
  });
  // Only the headline and a failed read are announced. The lines of each
  // record change with each step of each attempt.
  const live = el("div", { "aria-live": "polite" }, statusLine);
  box.append(live);
  let shown = "";
  const draw = (rows: OutboxItem[], unreadable: boolean) => {
    const drawLive = () =>
      redraw(live, unreadable ? [readWarning, statusLine] : [statusLine]);
    const state = project(rows, unreadable);
    // A list that this browser could not read does not show that a record is
    // gone. The last known state stays.
    if (!state) {
      redraw(box, [...box.childNodes], drawLive);
      shown = "";
      return;
    }
    const next = JSON.stringify([state, unreadable]);
    if (next === shown) return;
    shown = next;
    const nodes = [
      live,
      p(state.lead, "meta"),
      ...state.lines.map((line) => p(line, "meta")),
      ...extras(state.done),
    ];
    const active = document.activeElement;
    const inside = box.contains(active);
    redraw(box, nodes, () => {
      drawLive();
      if (statusLine.textContent !== state.headline)
        statusLine.textContent = state.headline;
      // The link leaves when delivery is finished.
      if (
        inside &&
        !active!.isConnected &&
        document.activeElement === document.body
      )
        statusLine.focus({ preventScroll: true });
    });
  };
  const unsubscribe = app.delivery.watch(draw);
  if (!signal) return;
  signal.addEventListener("abort", unsubscribe, { once: true });
  if (signal.aborted) unsubscribe();
}

const retryCopy =
  "Retries reuse the stored events and look the receipt up by event ID first. No replacement acceptance is ever signed automatically. Retry or resume delivery from Not delivered.";

function unfinishedLink(): HTMLElement {
  return el(
    "p",
    { class: "small" },
    link("Not delivered", "/outbox", { class: "touch-link" }),
  );
}

export function renderExisting(
  container: HTMLElement,
  app: App,
  record: HandoverRecord,
  label = "Handover status",
  signal?: AbortSignal,
) {
  renderDeliveryCard(
    container,
    app,
    label,
    "This browser could not read the handover records. The last known state stays below.",
    "handover",
    (rows, unreadable) => {
      const [transfer, accept] = [record.transfer, record.accept].map((id) => {
        const row = rows.find((row) => row.id === id);
        return row && app.delivery.summary(row);
      });
      if (unreadable && !(transfer && accept)) return null;
      const state = handoverModel(transfer, accept);
      return {
        headline: state.headline,
        lines: state.lines,
        done: state.complete,
        lead: `Old key ${shortIdentity(record.old)} → new key ${shortIdentity(record.successor)}. Transfer ${record.transfer.slice(0, 20)}…, acceptance ${record.accept.slice(0, 20)}….`,
      };
    },
    (done) => [
      p(CONTINUITY, "small"),
      ...(done ? [] : [p(retryCopy, "small"), unfinishedLink()]),
    ],
    signal,
  );
}

/** Delivery of one notice this browser saved. `id` is the outbox row. */
export function renderNotice(
  container: HTMLElement,
  app: App,
  id: string,
  label = "Notice status",
  signal?: AbortSignal,
) {
  renderDeliveryCard(
    container,
    app,
    label,
    "This browser could not read the notice record. The last known state stays below.",
    "notice",
    (rows, unreadable) => {
      const row = rows.find((item) => item.id === id);
      const summary = row ? app.delivery.summary(row) : undefined;
      if (unreadable && !summary) return null;
      const state = noticeModel(summary);
      return {
        headline: state.headline,
        lines: state.lines,
        done: Boolean(summary?.delivered),
        lead: `Notice ${id.slice(0, 20)}….`,
      };
    },
    (done) => (done ? [] : [unfinishedLink()]),
    signal,
  );
}
