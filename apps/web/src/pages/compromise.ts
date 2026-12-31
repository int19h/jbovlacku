/**
 * Compromise notice: the holder chooses the last trusted causal frontier of
 * one key's own history. The preview names the retained and excluded records.
 * Missing history blocks a confident preview. An empty frontier disables all
 * old-key authority and needs explicit approval.
 */
import { onePress } from "../lib/double-press.ts";
import {
  el,
  p,
  text,
  button,
  link,
  field,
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
  shortEvent,
} from "../lib/format.ts";
import {
  navigate,
  replaceQuery,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App } from "../app/context.ts";
import { loadRecord } from "../data/api.ts";
import { unlockKey } from "../data/keys.ts";
import { requireSigningRoom, type OwnHistory } from "../data/history.ts";
import {
  causalOrder,
  readLifecycleHistory,
  cutoffPreview,
  LifecycleConflictError,
  outboxItem,
  queueCompromise,
  signWith,
} from "../data/lifecycle.ts";
import { configuredPeers, lifecycleProgress, saveAndDeliver } from "./handover.ts";
import {
  describeTransport,
  labelIndex,
  type KeyBackup,
  type OutboxItem,
} from "../data/store.ts";
import {
  identityId,
  type Envelope,
  type Transport,
} from "../model/types.ts";
import { isRichText, richTextToText } from "../model/richtext.ts";

const MISSING_HISTORY =
  'This browser has not finished loading this key\'s history. Clear "Sign from history saved in this browser only" on Your key and connect.';

function spellingOf(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const spelling = (body as { word?: { spelling?: string } }).word?.spelling;
  return typeof spelling === "string" && spelling ? spelling : null;
}
function plainOf(body: unknown, kind: string): string | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Record<string, unknown>;
  const rich =
    kind === "definition.publish"
      ? record.text
      : kind === "rafsi.publish"
        ? record.rationale
        : kind === "identity.profile"
          ? record.bio
          : null;
  if (!isRichText(rich)) return null;
  const plain = richTextToText(rich).replace(/\s+/g, " ").trim();
  return plain || null;
}
function clip(plain: string): string {
  return plain.length > 60 ? `${plain.slice(0, 60)}…` : plain;
}
const TARGET_TEXT = new Set(["judgment.set", "status.set", "import.status"]);
const EXPLAINED = new Set(["judgment.set", "status.set", "import.status", "report.set", "trust.set"]);
function noteOf(body: unknown, kind: string): string {
  return EXPLAINED.has(kind) ? plainOf(body, "definition.publish") ?? "" : "";
}
function headerText(envelope: Envelope): string {
  const action = envelope.header.action;
  const lines = [`Action ${action.kind}`];
  for (const [key, value] of Object.entries(action)) {
    if (key === "kind") continue;
    lines.push(
      `${key} ${typeof value === "string" ? value : JSON.stringify(value)}`,
    );
  }
  return lines.join(" ");
}
/** The format limit for the `safe` list of a compromise notice. */
const SAFE_LIMIT = 64;
const WITHDRAWN =
  "Nothing was signed. Review your choices and press Sign again.";
const HISTORY = "The history changed. Review it and approve again.";
const CONFLICT = "Nothing was saved or sent. Reload and review again.";
const SAVE_FAILED = "Could not save. Nothing was sent.";
const SELECTED = "The selected key changed. Reload this page.";

export async function compromisePage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  const { session } = app;
  context.title("Report a stolen key");
  main.className = "";
  main.append(el("h1", { class: "page", text: "Report a stolen key" }));
  if (!session.storageAvailable) {
    main.append(
      p(
        "Restore browser storage access and reload before signing a notice.",
        "notice",
      ),
    );
    return;
  }
  const candidates: KeyBackup[] = [];
  try {
    const storedSelected = await app.store.get<KeyBackup>("keys", "selected");
    if (!context.live()) return;
    if ((storedSelected?.identity ?? null) !== (session.backup?.identity ?? null)) {
      main.append(p(SELECTED, "notice"));
      return;
    }
    if (session.backup) candidates.push(session.backup);
    for (const retired of await session.retiredBackups())
      candidates.push(retired);
  } catch {
    if (!context.live()) return;
    main.append(
      noticeAction(
        "Could not read the keys.",
        button("Try again", () => location.reload(), { class: "btn" }),
      ),
    );
    return;
  }
  if (!context.live()) return;
  if (!candidates.length) {
    main.append(
      noticeAction(
        "There is no key in this browser. A notice needs the key it is about. Restore its backup first.",
        link("Your key", "/identity", { class: "btn" }),
      ),
    );
    return;
  }
  const known = new Set(candidates.map((candidate) => candidate.identity));
  const requested = route.params.getAll("key");
  const explicit =
    requested.length === 1 && identityId(requested[0]) && known.has(requested[0])
      ? requested[0]
      : "";
  const names = candidates.map((candidate) => candidate.identity);
  const compact = (identity: string) => keyLabel(identity, names);
  main.append(
    el(
      "div",
      { class: "stack small", style: "margin:8px 0 16px" },
      p(
        "A compromise notice keeps the records you choose and every earlier record that they follow. All other records of this key stay visible but lose their authority, also records on another branch that are not later. Definitions and rafsi claims that the notice does not keep lose their rank. The notice is terminal and cannot be cleared.",
      ),
      p(
        "The notice cannot prove which holder is legitimate. Another holder of the stolen key can publish another cutoff. This is not an abuse report about someone else's key.",
      ),
    ),
  );
  if (requested.length > 0 && !explicit)
    main.append(
      noticeAction(
        "This browser can't find that key. Choose a key or open its backup on Your key.",
        link("Your key", "/identity"),
      ),
    );
  const keyField = field("Which key", {
    options: [
      { value: "", label: "Choose a key" },
      ...candidates.map((c) => ({
        value: c.identity,
        label: `${compact(c.identity)}${c.identity === session.backup?.identity ? " (selected)" : " (retired)"}`,
      })),
    ],
    value: explicit,
  });
  main.append(keyField.wrapper);
  const historyBox = el("section", { "aria-labelledby": "h-history" });
  const historyTitle = el("h2", {
    id: "h-history",
    class: "section",
    text: "Choose the last trusted records",
  });
  historyBox.append(historyTitle);
  const listBox = el("div", { class: "stack", "aria-live": "polite" });
  const checkHistory = lifecycleProgress(context.signal, historyBox);
  historyBox.append(listBox);
  main.append(historyBox);
  const previewBox = el("section", { "aria-labelledby": "h-preview" });
  const previewTitle = el("h2", {
    id: "h-preview",
    class: "section",
  });
  const previewBody = el("div", { class: "stack", "aria-live": "polite" });
  previewBox.append(previewTitle, previewBody);
  const actionBox = el("div", { ...onePress, class: "actions", style: "margin-top:16px" });
  main.append(actionBox);
  let history: OwnHistory | null = null;
  /** The heads stored in this browser when the preview was made. The write compares them again. */
  let storedHeads: string[] = [];
  let failure: string | null = null;
  let previewDigest = "";
  let loadGeneration = 0;
  const safe = new Set<string>();
  let approveEmpty = false;
  let acknowledge = false;
  let retainedCount = 0;
  let lastPreview: { retained: string[]; excluded: string[] } | null = null;
  let transportIndex: Map<string, Transport> | null = null;
  let labels = new Map<string, string>();
  let indexedFor = "";
  const loadedText = new Map<string, string>();
  let rowMarks: { id: string; mark: HTMLElement }[] = [];
  let textChain: Promise<void> = Promise.resolve();
  let signButton: HTMLButtonElement | null = null;
  let formClosed = false;
  const noticeApproval = createApproval(() => keyField.input.value);
  const noticeFacts = (): ApprovalFacts => ({
    live: context.live(),
    ready: Boolean(history?.complete && !failure),
    approved: acknowledge && (retainedCount > 0 || approveEmpty),
    // A change of this field also ends the approval.
    key: keyField.input.value,
  });
  const localTransports = async (identity: string) => {
    if (transportIndex && indexedFor === identity) return transportIndex;
    const index = new Map<string, Transport>();
    const items = await app.store.list<OutboxItem>("outbox");
    labels = labelIndex(items);
    for (const item of items) {
      if (item.identity !== identity) continue;
      try {
        index.set(item.id, JSON.parse(item.transport) as Transport);
      } catch {
        // A damaged local row does not supply text. The header still lists the record.
      }
    }
    if (keyField.input.value === identity) {
      transportIndex = index;
      indexedFor = identity;
    }
    return index;
  };
  const paintMarks = () => {
    if (!lastPreview) return;
    const retained = new Set(lastPreview.retained);
    for (const row of rowMarks)
      row.mark.textContent = retained.has(row.id) ? "Kept" : "Excluded";
  };
  const renderList = async () => {
    const generation = loadGeneration;
    const identity = keyField.input.value;
    listBox.replaceChildren();
    rowMarks = [];
    if (failure) {
      listBox.append(
        p(failure, "notice"),
        button(
          "Retry",
          async () => {
            await load();
            focusIfBody(listBox, actionBox, keyField.input);
          },
          { class: "btn" },
        ),
      );
      return;
    }
    if (!history) {
      listBox.append(
        p(
          "Loading the key's own history from this browser and the server…",
          "small",
        ),
      );
      return;
    }
    if (!history.complete) listBox.append(p(MISSING_HISTORY, "notice"),
      p("Other records of this key may be missing from this list.", "small"));
    const index = await localTransports(identity);
    if (generation !== loadGeneration || !context.live() || !history) return;
    const words = new Map<string, string>();
    const localPlain = new Map<string, string>();
    for (const [id, transport] of index) {
      const spelling = spellingOf(transport.body);
      if (spelling) words.set(id, spelling);
      const plain = plainOf(transport.body, transport.envelope.header.action.kind);
      if (plain) localPlain.set(id, plain);
    }
    const { order } = causalOrder(history);
    if (!order.length) {
      if (!history.complete) return;
      listBox.append(
        p(
          "This key has no known records. An empty frontier is the only choice.",
          "small",
        ),
      );
    }
    const ul = el("ul", {
      class: "small",
      style:
        "list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:6px",
      "aria-label": "Own records in causal order",
    });
    const boxes: HTMLInputElement[] = [];
    /** The format allows at most SAFE_LIMIT named records. Unchecked boxes close at the limit. */
    const applyLimit = () => {
      const full = safe.size >= SAFE_LIMIT;
      for (const box of boxes) {
        box.disabled = full && !box.checked;
        box.title = box.disabled
          ? `At most ${SAFE_LIMIT} records can be named. Clear one to name another.`
          : "";
      }
      limitLine.textContent = `${safe.size} of ${SAFE_LIMIT} records named.${full ? " The limit is reached. Everything a named record follows is retained too, so name the latest record of each branch." : ""}`;
    };
    const limitLine = el("p", { class: "meta", "aria-live": "polite" });
    for (const envelope of order) {
      const transport = index.get(envelope.id) ?? { envelope, body: null };
      const action = history.invalidActions?.has(envelope.id) ? null : envelope.header.action;
      const described = action ? describeTransport(transport) : { action: "Record with an invalid action", subject: "" };
      const kind = action?.kind ?? "";
      const target =
        typeof action?.target === "string"
          ? action.target
          : "";
      const own =
        loadedText.get(envelope.id) ?? plainOf(transport.body, kind) ?? "";
      const row = {
        id: envelope.id,
        subject: "",
        action: described.action,
        excerpt: "",
        full:
          own ||
          (TARGET_TEXT.has(kind) && target.startsWith("jve1:")
            ? localPlain.get(target) ?? ""
            : ""),
        note: noteOf(transport.body, kind),
      };
      if (target.startsWith("jvr1:") && labels.get(envelope.id) !== target) row.subject = labels.get(envelope.id) ?? row.subject;
      if (target.startsWith("jve1:")) row.subject = words.get(target) ?? "";
      else if (described.subject.startsWith("ed25519:"))
        row.subject = compact(described.subject);
      else if (
        !described.subject.startsWith("jve1:") &&
        !described.subject.startsWith("jvw1:") &&
        !described.subject.startsWith("jvr1:")
      )
        row.subject = described.subject;
      if (row.full) {
        loadedText.set(envelope.id, row.full);
        row.excerpt = clip(row.full);
      }
      const input = el("input", {
        type: "checkbox",
        id: `safe-${envelope.id.slice(5, 21)}`,
      });
      input.checked = safe.has(envelope.id);
      input.addEventListener("change", () => {
        if (noticeApproval.frozen()) {
          input.checked = safe.has(envelope.id);
          return;
        }
        if (input.checked && safe.size >= SAFE_LIMIT) {
          input.checked = false;
          return;
        }
        if (input.checked) safe.add(envelope.id);
        else safe.delete(envelope.id);
        acknowledge = false;
        approveEmpty = false;
        noticeApproval.advance();
        if (noticeApproval.cancel()) app.announce(WITHDRAWN);
        applyLimit();
        renderPreview();
      });
      boxes.push(input);
      const mark = el("span", { text: history.complete ? "Excluded" : "" });
      const subjectNode = el("bdi", { text: row.subject });
      const restNode = el("span");
      const paintName = () => {
        subjectNode.textContent = row.subject;
        if (
          row.subject &&
          !row.subject.includes(" ") &&
          !row.subject.includes("…")
        )
          subjectNode.lang = "jbo";
        else subjectNode.removeAttribute("lang");
        const rest = [row.action, row.excerpt].filter(Boolean).join(" · ");
        restNode.textContent = row.subject && rest ? ` · ${rest}` : rest;
      };
      paintName();
      rowMarks.push({ id: envelope.id, mark });
      const detail = el("div");
      detail.hidden = true;
      const textLine = el("p", { class: "small" });
      const noteLine = el("p", { class: "small" });
      noteLine.hidden = true;
      detail.append(
        el("p", { class: "fingerprint", text: envelope.id }),
        el("p", { class: "small", text: headerText(envelope) }),
        textLine,
        noteLine,
      );
      const showLines = () => {
        textLine.textContent = row.full || "Text unavailable.";
        noteLine.textContent = row.note;
        noteLine.hidden = !row.note;
      };
      const show = button(
        "Show record",
        () => {
          detail.hidden = !detail.hidden;
          show.setAttribute("aria-expanded", detail.hidden ? "false" : "true");
          if (detail.hidden) return;
          const offline = app.offlineSigning.value;
          if (row.full || row.note || offline) showLines();
          if (offline || (row.full && (row.note || !EXPLAINED.has(kind)))) return;
          const shown = loadGeneration;
          textChain = textChain.then(async () => {
            if (
              shown !== loadGeneration ||
              !detail.isConnected ||
              detail.hidden ||
              app.offlineSigning.value
            )
              return;
            try {
              const loaded = await loadRecord(envelope.id);
              if (shown !== loadGeneration || !detail.isConnected) return;
              const named = describeTransport({
                envelope: loaded.envelope,
                body: loaded.body,
              });
              row.action = named.action;
              const spelling = spellingOf(loaded.body);
              if (spelling) row.subject = spelling;
              else if (
                !row.subject &&
                named.subject &&
                !/^(?:jve1:|jvw1:|jvr1:|ed25519:)/.test(named.subject)
              )
                row.subject = named.subject;
              if (!row.note) row.note = noteOf(loaded.body, kind);
              const own = plainOf(loaded.body, kind) ?? "";
              let targetPlain = "";
              if (
                target.startsWith("jve1:") &&
                (!row.subject || (TARGET_TEXT.has(kind) && !own))
              ) {
                const targetRecord = await loadRecord(target);
                if (shown !== loadGeneration || !detail.isConnected) return;
                const targetSpelling = spellingOf(targetRecord.body);
                if (targetSpelling && !row.subject) {
                  row.subject = targetSpelling;
                  words.set(target, targetSpelling);
                }
                targetPlain =
                  plainOf(
                    targetRecord.body,
                    targetRecord.envelope.header.action.kind,
                  ) ?? "";
                if (targetPlain) localPlain.set(target, targetPlain);
              }
              const full = own || targetPlain;
              if (full) {
                row.full = full;
                row.excerpt = clip(full);
                loadedText.set(envelope.id, full);
              }
              paintName();
              showLines();
            } catch {
              if (shown !== loadGeneration || !detail.isConnected) return;
              showLines();
            }
          });
        },
        { "aria-expanded": "false" },
      );
      ul.append(
        el(
          "li",
          { style: "overflow-wrap:anywhere" },
          el(
            "label",
            { ...onePress, class: "check", for: input.id },
            input,
            el(
              "span",
              {},
              mark,
              text(" "),
              subjectNode,
              restNode,
              text(" "),
              text(shortEvent(envelope.id), "meta"),
            ),
          ),
          show,
          detail,
        ),
      );
    }
    listBox.append(
      ul,
      limitLine,
      p(
        "Choose the last actions you trust on each branch. Earlier actions they follow count too. You can choose up to 64.",
        "meta",
      ),
    );
    applyLimit();
    paintMarks();
  };
  const renderPreview = () => {
    if (!history?.complete || failure) return resetPreview();
    actionBox.before(previewBox);
    previewBody.replaceChildren();
    const preview = cutoffPreview(history, [...safe]);
    lastPreview = preview;
    retainedCount = preview.retained.length;
    const named = fingerprintText(keyField.input.value);
    previewTitle.textContent = `Preview for ${named}`;
    paintMarks();
    if (app.offlineSigning.value)
      previewBody.append(
        p(
          "This offline preview uses only records saved in this browser. Configured peers were not searched. Unseen history can change the cutoff consequences.",
          "notice",
        ),
      );
    previewBody.append(
      p(
        `Kept ${preview.retained.length} · Excluded ${preview.excluded.length}`,
        "small",
      ),
    );
    if (retainedCount === 0)
      previewBody.append(
        p(
          "An empty frontier disables all old-key authority, including every judgment, trust choice, and status action of this key. Its definitions and rafsi claims lose their rank. A definition that still counts, for example one of an earlier key, becomes active again if only this key retired it.",
          "notice",
        ),
      );
    renderActions();
  };
  const renderActions = () => {
    actionBox.replaceChildren();
    if (!history?.complete || failure) return;
    const changedApproval = (apply: (value: boolean) => void, value: boolean) => {
      if (noticeApproval.frozen()) return;
      apply(value);
      noticeApproval.advance();
      if (noticeApproval.cancel()) app.announce(WITHDRAWN);
      const sign = signButton;
      if (!sign?.isConnected || !noticeApproval.idle()) return;
      sign.textContent = "Sign the notice";
      sign.disabled = !noticeApproval.holds(noticeFacts());
    };
    const approvals = el("div", { class: "stack", style: "flex-basis:100%" });
    approvals.append(
      p(
        "This notice stops any successor from inheriting trust and votes from this key, even after a handover.",
        "small",
      ),
      checkbox(
        `I'm reporting ${fingerprintText(keyField.input.value)} as stolen. I understand that I can't undo this notice.`,
        acknowledge,
        (v) => changedApproval((value) => (acknowledge = value), v),
      ),
    );
    if (retainedCount === 0)
      approvals.append(
        checkbox(
          "I approve disabling all authority of this key.",
          approveEmpty,
          (v) => changedApproval((value) => (approveEmpty = value), v),
        ),
      );
    const sign = button("Sign the notice", () => void signNotice(), {
      class: "btn btn-warn",
    });
    signButton = sign;
    sign.disabled = !(noticeApproval.holds(noticeFacts()) && noticeApproval.idle());
    actionBox.append(
      approvals,
      el(
        "div",
        { class: "actions" },
        sign,
        link("Cancel", "/identity", { class: "btn btn-quiet" }),
      ),
    );
  };
  const gather = (identity: string) => checkHistory(async (signal, progress) => {
    const offline = app.offlineSigning.value;
    const { peers } = configuredPeers(app);
    const { history: current, knowledge, stopped } = await readLifecycleHistory(
      app.store, identity, offline ? [] : peers, !offline, signal, progress,
    );
    const failed = stopped ?? knowledge.find((peer) => peer.outcome !== "complete");
    if (failed)
      throw new Error(`${failed.peer.label}: ${failed.status}. A compromise notice needs a complete scan of every configured peer.`);
    if (!current.complete && !offline) throw new Error(MISSING_HISTORY);
    const heads = current.storedHeads;
    return {
      history: current,
      heads,
      digest: JSON.stringify({
        identity,
        offline,
        peers,
        heads,
        events: [...current.events.keys()].sort(),
        frontier: current.frontier,
      }),
    };
  });
  const resetPreview = () => {
    lastPreview = null;
    retainedCount = 0;
    previewBox.remove();
    previewBody.replaceChildren();
    actionBox.replaceChildren();
  };
  const showSaved = (id: string) => {
    formClosed = true;
    history = null;
    failure = null;
    safe.clear();
    acknowledge = false;
    approveEmpty = false;
    noticeApproval.cancel();
    historyTitle.hidden = true;
    actionBox.hidden = true;
    signButton = null;
    resetPreview();
    listBox.replaceChildren(
      noticeAction(
        `This browser already saved a theft notice for ${compact(id)}.`,
        link("Your key", "/identity"),
      ),
    );
  };
  const load = async () => {
    const identity = keyField.input.value;
    if (!identity || !known.has(identity)) return;
    const generation = ++loadGeneration;
    const saved = await app.store.get("keys", `compromised:${identity}`);
    if (generation !== loadGeneration || !context.live()) return;
    if (typeof saved === "string") {
      showSaved(identity);
      return;
    }
    formClosed = false;
    historyTitle.hidden = false;
    actionBox.hidden = false;
    if (indexedFor !== identity) {
      transportIndex = null;
      indexedFor = "";
    }
    history = null;
    failure = null;
    safe.clear();
    approveEmpty = false;
    acknowledge = false;
    resetPreview();
    await renderList();
    if (generation !== loadGeneration || !context.live()) return;
    try {
      const current = await gather(identity);
      if (generation !== loadGeneration || !context.live()) return;
      history = current.history;
      storedHeads = current.heads;
      previewDigest = current.digest;
    } catch (error) {
      if (generation !== loadGeneration || !context.live()) return;
      failure = couldNotCheck(error);
    }
    if (generation !== loadGeneration || !context.live()) return;
    await renderList();
    if (generation !== loadGeneration || !context.live()) return;
    renderPreview();
  };
  keyField.input.addEventListener("change", () => {
    if (noticeApproval.frozen()) return;
    const params = new URLSearchParams(location.search);
    const value = keyField.input.value;
    if (value) params.set("key", value);
    else params.delete("key");
    replaceQuery(params);
    noticeApproval.advance();
    if (noticeApproval.cancel()) app.announce(WITHDRAWN);
    safe.clear();
    acknowledge = false;
    approveEmpty = false;
    listBox.replaceChildren();
    resetPreview();
    if (!value || !known.has(value)) {
      loadGeneration += 1;
      history = null;
      failure = null;
      transportIndex = null;
      indexedFor = "";
      return;
    }
    void load();
  });
  /** Unlocks the reported key. The passphrase stays masked and is not stored. */
  const unlockRetired = (backup: KeyBackup): Promise<CryptoKey | null> =>
    new Promise((resolve) => {
      const opener = document.activeElement as HTMLElement | null;
      const dialog = el("dialog", {
        ...onePress,
        class: "sheet",
        "aria-labelledby": "retired-unlock-title",
      });
      const pass = field(`Passphrase for ${compact(backup.identity)}`, {
        type: "password",
        autocomplete: "current-password",
        required: true,
      });
      const error = el("p", { class: "notice", role: "alert" });
      error.hidden = true;
      const form = el("form", { method: "dialog" });
      const submit = el("button", {
        type: "submit",
        class: "btn btn-primary",
        text: "Unlock",
      });
      const cancel = button("Cancel", () => dialog.close("cancel"), {
        class: "btn btn-quiet",
      });
      let key: CryptoKey | null = null;
      form.append(
        el("h2", {
          id: "retired-unlock-title",
          text: `Unlock ${compact(backup.identity)}`,
        }),
        p(
          "The notice needs that key's signature. The passphrase stays in this dialog and is not stored.",
          "small",
        ),
        pass.wrapper,
        error,
        el("div", { class: "actions" }, submit, cancel),
      );
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (document.activeElement === submit)
          pass.input.focus({ preventScroll: true });
        submit.disabled = true;
        try {
          // The backup is already stored in this browser. No file is involved.
          key = await unlockKey(backup, pass.input.value, true);
          pass.input.value = "";
          dialog.close("unlocked");
        } catch (failure) {
          error.textContent = describe(failure);
          error.hidden = false;
          submit.disabled = false;
          pass.input.focus();
        }
      });
      dialog.addEventListener("close", () => {
        pass.input.value = "";
        resolve(dialog.returnValue === "unlocked" ? key : null);
        dialog.remove();
        opener?.focus();
      });
      dialog.append(form);
      document.body.append(dialog);
      dialog.showModal();
      pass.input.focus();
    });
  const signNotice = async () => {
    const attempt = noticeApproval.begin(noticeFacts());
    if (!attempt || !history) return;
    const sign = signButton;
    const copy = {
      identity: keyField.input.value,
      digest: previewDigest,
      safe: [...safe].sort(),
      heads: [...storedHeads].sort(),
      frontier: [...history.frontier].sort(),
      generation: loadGeneration,
      offline: app.offlineSigning.value,
      recipients: JSON.stringify(configuredPeers(app).recipients),
    };
    if (sign) sign.textContent = "Checking the known history…";
    let signing = false;
    let navigated = false;
    let returnFocus = false;
    const showHistory = async (fresh: {
      history: OwnHistory;
      heads: string[];
      digest: string;
    }) => {
      history = fresh.history;
      storedHeads = fresh.heads;
      previewDigest = fresh.digest;
      safe.clear();
      acknowledge = false;
      approveEmpty = false;
      noticeApproval.advance();
      const shown = loadGeneration;
      noticeApproval.end(attempt);
      if (!context.live()) return;
      await renderList();
      if (!context.live() || shown !== loadGeneration) return;
      renderPreview();
      focusIfBody(listBox, actionBox, keyField.input);
      app.announce(HISTORY);
    };
    try {
      const backup = candidates.find((c) => c.identity === copy.identity);
      if (!backup) {
        app.announce(SELECTED);
        return;
      }
      let key: CryptoKey | undefined;
      if (session.backup?.identity === copy.identity && session.unlocked)
        key = session.workingKey;
      if (!key) key = (await unlockRetired(backup)) ?? undefined;
      if (!context.live()) return;
      if (!key) {
        if (noticeApproval.owns(attempt)) {
          noticeApproval.end(attempt);
          app.announce(WITHDRAWN);
        }
        return;
      }
      if (
        keyField.input.value !== copy.identity ||
        loadGeneration !== copy.generation
      ) {
        app.announce(HISTORY);
        return;
      }
      if (!noticeApproval.owns(attempt)) return;
      if (sign) {
        returnFocus = document.activeElement === sign;
        sign.disabled = true;
      }
      let fresh: Awaited<ReturnType<typeof gather>>;
      try {
        fresh = await gather(copy.identity);
      } catch (error) {
        if (!context.live() || isAbort(error)) return;
        if (!noticeApproval.owns(attempt)) return;
        app.announce(couldNotCheck(error));
        return;
      }
      if (!context.live() || !noticeApproval.owns(attempt)) return;
      const savedNotice = await app.store.get(
        "keys",
        `compromised:${copy.identity}`,
      );
      if (!context.live() || !noticeApproval.owns(attempt)) return;
      if (typeof savedNotice === "string") {
        showSaved(copy.identity);
        return;
      }
      const same =
        fresh.history.complete &&
        fresh.digest === copy.digest &&
        [...fresh.heads].sort().join(" ") === copy.heads.join(" ") &&
        keyField.input.value === copy.identity &&
        loadGeneration === copy.generation &&
        app.offlineSigning.value === copy.offline &&
        JSON.stringify(configuredPeers(app).recipients) === copy.recipients &&
        JSON.stringify([...safe].sort()) === JSON.stringify(copy.safe);
      if (!same) {
        await showHistory(fresh);
        return;
      }
      const selected = await app.store.get<KeyBackup>("keys", "selected");
      const retired = await app.store.get<KeyBackup>(
        "keys",
        `retired:${copy.identity}`,
      );
      const mark = await app.store.get("keys", `compromised:${copy.identity}`);
      const storedNow =
        (await app.store.get<string[]>("heads", copy.identity)) ?? [];
      if (!context.live() || !noticeApproval.owns(attempt)) return;
      if (typeof mark === "string") {
        showSaved(copy.identity);
        return;
      }
      if ([...storedNow].sort().join(" ") !== copy.heads.join(" ")) {
        await showHistory(fresh);
        return;
      }
      if (
        selected?.identity !== session.backup?.identity ||
        (selected?.identity !== copy.identity &&
          retired?.identity !== copy.identity)
      ) {
        app.announce(SELECTED);
        return;
      }
      requireSigningRoom(fresh.history);
      await app.store.requireOwnRevision(copy.identity, fresh.history.revision);
      if (!noticeApproval.freeze(noticeFacts(), attempt)) {
        if (context.live() && noticeApproval.owns(attempt)) {
          noticeApproval.end(attempt);
          app.announce(WITHDRAWN);
        }
        return;
      }
      signing = true;
      if (sign) sign.textContent = "Signing…";
      for (const node of main.querySelectorAll("input, button, select")) {
        if (node === sign) continue;
        if (node === document.activeElement && sign)
          sign.focus({ preventScroll: true });
        (node as HTMLInputElement).disabled = true;
      }
      const recipients = JSON.parse(copy.recipients) as ReturnType<
        typeof configuredPeers
      >["recipients"];
      const transport = await signWith(key, copy.identity, copy.frontier, {
        kind: "identity.compromise",
        safe: copy.safe,
      });
      const notice = outboxItem(transport, crypto.randomUUID(), 0, recipients);
      await saveAndDeliver(app, [notice.id], () =>
        queueCompromise(app.store, notice, copy.heads, fresh.history.revision),
      );
      if (!context.live()) return;
      navigated = true;
      navigate("/identity");
      const named = compact(copy.identity);
      app.announce(
        `This browser saved a theft notice for ${named}. Ordinary actions with ${named} are disabled.`,
      );
    } catch (error) {
      if (!context.live() || isAbort(error)) return;
      if (!signing) {
        if (noticeApproval.owns(attempt)) app.announce(describe(error));
        return;
      }
      app.announce(
        error instanceof LifecycleConflictError ? CONFLICT : SAVE_FAILED,
      );
    } finally {
      noticeApproval.end(attempt);
      if (!context.live() || navigated || formClosed || !noticeApproval.idle())
        return;
      if (signing || !sign?.isConnected) {
        renderActions();
        focusIfBody(listBox, actionBox, keyField.input);
      } else {
        sign.textContent = "Sign the notice";
        sign.disabled = !noticeApproval.holds(noticeFacts());
        if (
          returnFocus &&
          !sign.disabled &&
          document.activeElement === document.body
        )
          sign.focus({ preventScroll: true });
      }
    }
  };
  if (explicit) await load();
}
