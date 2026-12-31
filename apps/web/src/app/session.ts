/**
 * The local signing identity. The encrypted backup stays in storage. The
 * working key stays in memory and locks after 15 idle minutes unless the
 * session setting applies.
 */
import { onePress } from "../lib/double-press.ts";
import { notifyListener } from "../lib/notify.ts";
import { setPreferredView } from "../data/api.ts";
import {
  el,
  p,
  button,
  field,
  describe,
  link,
  append,
  inlineProse,
  text,
} from "../lib/dom.ts";
import { createKey, parseBackup, unlockKey } from "../data/keys.ts";
import { shortIdentity } from "../lib/format.ts";
import {
  IdentityConflictError,
  type KeyBackup,
  type LocalStore,
  type Preferences,
} from "../data/store.ts";
import { navigate, navigationCount, returnPath } from "./router.ts";
import { applyTheme } from "./theme.ts";
import type { ChoiceDescription } from "../components/choice-description.ts";

export const IDLE_LOCK_MS = 15 * 60 * 1000;
export const PREFERENCE_NAVIGATION_WAIT_MS = 2000;
export type SessionListener = (session: Session) => void;
export class Session {
  backup: KeyBackup | undefined;
  workingKey: CryptoKey | undefined;
  keepUnlocked = false;
  storageAvailable = true;
  /** Why the storage did not open. */
  storageError: unknown;
  preferences!: Preferences;
  private lockTimer: ReturnType<typeof setTimeout> | undefined;
  private unlockAttempt: AbortController | undefined;
  private listeners = new Set<SessionListener>();
  private preferenceChannel: BroadcastChannel | undefined;
  /**
   * Writes of this tab that are still running for each setting that the
   * session applies to the page. While one runs, that setting waits for it.
   */
  private appliedWrites = { theme: 0, view: 0 };
  private preferenceWrites = new Set<Promise<Preferences>>();
  private preferenceWait: Promise<void> | undefined;
  private preferenceWaitExpired = false;
  private preferenceStatusListeners = new Set<(message: string) => void>();
  /** Set by a resumed action that navigates: the next render keeps the status line. */
  preserveStatusOnce = false;
  /** Says a message in the status line. The shell sets it. */
  announce: (message: string) => void = () => {};
  /** Counts announcements in the status line. The shell advances it. */
  announcements = 0;
  /** A pending action to resume after the key is created or unlocked. */
  pending: {
    description: string;
    /** The target of the choice, when it names a record. */
    choice?: ChoiceDescription;
    run: () => Promise<void>;
    /**
     * The same-origin page the reader came from, so a resumed action that
     * chooses no page of its own returns there. Null keeps the reader where
     * the action leaves them.
     */
    returnTo: string | null;
  } | null = null;
  constructor(public store: LocalStore) {
    if (typeof BroadcastChannel !== "undefined") {
      this.preferenceChannel = new BroadcastChannel("jbovlacku-preferences");
      this.preferenceChannel.addEventListener(
        "message",
        () => void this.refreshPreferences(),
      );
    }
    window.addEventListener("pagehide", () => {
      this.lock();
    });
    window.addEventListener("beforeunload", (event) => {
      if (this.preferencesSaving) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
  }
  async load() {
    this.cancelUnlock();
    try {
      const state =
        typeof this.store.loadSessionState === "function"
          ? await this.store.loadSessionState()
          : {
              preferences: await this.store.preferences(),
              backup: await this.store.get<KeyBackup>("keys", "selected"),
            };
      this.preferences = state.preferences;
      setPreferredView(this.preferences.view);
      this.backup = state.backup;
    } catch (error) {
      this.storageAvailable = false;
      this.storageError = error;
      this.preferences = (await import("../data/store.ts")).defaultPreferences;
    }
  }
  subscribe(listener: SessionListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed() {
    for (const listener of this.listeners) notifyListener(listener, this);
  }
  /**
   * Reads the selected key again, because another tab can create, import or
   * hand over a key. The key of this tab stays unlocked if it is still selected.
   */
  async refreshKey() {
    if (!this.storageAvailable) return;
    const before = this.backup;
    const selected = await this.store
      .get<KeyBackup>("keys", "selected")
      .catch(() => before);
    if (
      this.backup !== before ||
      JSON.stringify(selected) === JSON.stringify(before)
    )
      return;
    this.backup = selected;
    if (selected?.identity === before?.identity) this.changed();
    else this.lock();
  }
  get unlocked() {
    return Boolean(this.backup && this.workingKey);
  }
  get identity() {
    return this.backup?.identity;
  }
  /** Records a signing action and restarts the idle timer. */
  touch() {
    clearTimeout(this.lockTimer);
    if (!this.keepUnlocked && this.workingKey)
      this.lockTimer = setTimeout(() => this.lock("idle"), IDLE_LOCK_MS);
  }
  lock(reason: "idle" | "user" = "user") {
    this.cancelUnlock();
    this.workingKey = undefined;
    this.keepUnlocked = false;
    clearTimeout(this.lockTimer);
    this.changed();
    void reason;
  }
  async setKeepUnlocked(value: boolean) {
    this.keepUnlocked = value;
    this.touch();
    this.changed();
  }
  async refreshPreferences() {
    if (!this.storageAvailable) return this.preferences;
    const preferences = await this.store.preferences();
    if (JSON.stringify(preferences) !== JSON.stringify(this.preferences)) {
      this.preferences = preferences;
      // Another tab changed the saved settings.
      this.applySaved(preferences);
      this.changed();
    }
    return this.preferences;
  }
  /**
   * Applies the saved theme and view, except a setting that a write of this
   * tab still changes. That write applies the saved value when it ends.
   */
  private applySaved(preferences: Preferences) {
    if (!this.appliedWrites.theme) applyTheme(preferences.theme);
    if (!this.appliedWrites.view) setPreferredView(preferences.view);
  }
  subscribePreferenceStatus(listener: (message: string) => void) {
    this.preferenceStatusListeners.add(listener);
    return () => this.preferenceStatusListeners.delete(listener);
  }
  private preferenceStatus(message: string) {
    for (const listener of this.preferenceStatusListeners) listener(message);
  }
  setPreferences(
    patch: Partial<Preferences>,
    // A true result means that the live caller showed the failure.
    onFailure?: (error: unknown) => boolean,
  ): Promise<Preferences> {
    const applied = (["theme", "view"] as const).filter((key) => key in patch);
    for (const key of applied) this.appliedWrites[key]++;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      for (const key of applied) this.appliedWrites[key]--;
    };
    const writing = Promise.resolve()
      .then(() => this.store.setPreferences(patch))
      .then((preferences) => {
        settle();
        this.preferences = preferences;
        this.preferenceChannel?.postMessage("changed");
        // Any finished write applies the saved values, including a theme
        // or view that another tab saved while this write ran.
        this.applySaved(preferences);
        this.changed();
        if (this.preferenceWaitExpired)
          this.preferenceStatus(
            "useAiAssistance" in patch
              ? "Assistance setting saved in this browser."
              : "Settings change saved in this browser.",
          );
        return preferences;
      })
      .catch((error: unknown) => {
        // A failed write restores the saved values that it held back.
        settle();
        this.applySaved(this.preferences);
        if (!onFailure?.(error))
          this.preferenceStatus(`Not saved: ${describe(error)}`);
        throw error;
      })
      .finally(() => {
        this.preferenceWrites.delete(writing);
        if (!this.preferencesSaving) {
          this.preferenceWait = undefined;
          this.preferenceWaitExpired = false;
        }
      });
    this.preferenceWrites.add(writing);
    // Ignored writes still report failures. Awaited writes keep their rejection.
    void writing.catch(() => {});
    return writing;
  }
  get preferencesSaving() {
    return this.preferenceWrites.size > 0;
  }
  /** Wait briefly for storage. A stalled write keeps running after navigation. */
  async waitForPreferences(): Promise<void> {
    if (!this.preferencesSaving) return;
    this.preferenceWait ??= this.waitForPreferenceWrites();
    await this.preferenceWait;
  }
  private async waitForPreferenceWrites(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"pending">((resolve) => {
      timer = setTimeout(
        () => resolve("pending"),
        PREFERENCE_NAVIGATION_WAIT_MS,
      );
    });
    try {
      while (this.preferencesSaving) {
        const result = await Promise.race([
          Promise.allSettled([...this.preferenceWrites]),
          deadline,
        ]);
        if (result === "pending") {
          this.preferenceWaitExpired = true;
          if (this.preferencesSaving)
            this.preferenceStatus(
              "Settings are still saving in this browser. You can keep using the app. Reloading now can lose this change.",
            );
          return;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
  async backupTested(): Promise<boolean> {
    if (!this.backup) return false;
    return Boolean(
      await this.store.get<boolean>("keys", `tested:${this.backup.identity}`),
    );
  }
  /** Switches to the successor key after a persisted handover. The old key stays stored as retired. */
  adoptSuccessor(backup: KeyBackup, key: CryptoKey) {
    this.cancelUnlock();
    this.backup = backup;
    this.workingKey = key;
    this.touch();
    this.changed();
  }
  /** Only current and retired keys can have local profile delivery evidence. */
  async isLocalKey(identity: string): Promise<boolean> {
    if (!this.storageAvailable) return false;
    if (this.identity === identity) return true;
    try {
      return (
        (await this.store.get<KeyBackup>("keys", `retired:${identity}`))
          ?.identity === identity
      );
    } catch {
      return false;
    }
  }
  /** Retired keys kept for archive access and compromise notices. */
  async retiredBackups(): Promise<KeyBackup[]> {
    if (!this.storageAvailable) return [];
    const ids = (await this.store.keys("keys")).filter((k) =>
      k.startsWith("retired:"),
    );
    const backups: KeyBackup[] = [];
    for (const id of ids) {
      const backup = await this.store.get<KeyBackup>("keys", id);
      if (backup && backup.identity !== this.backup?.identity)
        backups.push(backup);
    }
    return backups;
  }
  /**
   * Stored lifecycle facts for one key.
   * `transferKnown` is the saved transfer id, or "conflicting-transfers".
   */
  async keyFacts(identity: string): Promise<{
    compromised: boolean;
    handover: boolean;
    transferKnown: string | null;
    /** The outbox id of a notice this browser saved, when it has one. */
    savedNotice: string | null;
    /** The id of a notice learned from history, when this browser did not save it. */
    learnedNotice: string | null;
  }> {
    const [compromised, learned, handover, transfer] = await Promise.all([
      this.store.get("keys", `compromised:${identity}`),
      this.store.get("keys", `compromise-known:${identity}`),
      this.store.get("keys", `handover:${identity}`),
      this.store.get<string>("keys", `transfer-known:${identity}`),
    ]);
    const savedNotice = typeof compromised === "string" ? compromised : null;
    const learnedNotice = typeof learned === "string" ? learned : null;
    return {
      compromised: Boolean(compromised || learned),
      handover: Boolean(handover),
      transferKnown: typeof transfer === "string" ? transfer : null,
      savedNotice,
      learnedNotice,
    };
  }
  /** Why ordinary signing is disabled, from facts already read, or null. */
  signingSentence(
    facts: Awaited<ReturnType<Session["keyFacts"]>>,
    identity: string,
  ): string | null {
    const name = shortIdentity(identity);
    if (facts.learnedNotice && !facts.savedNotice)
      return `A theft notice exists for ${name}. Ordinary actions with ${name} are disabled.`;
    if (facts.compromised)
      return `Ordinary actions with ${name} are disabled.`;
    if (facts.handover || facts.transferKnown)
      return "This key signed a handover and is retired. Ordinary actions from it are disabled.";
    return null;
  }
  /** Why ordinary signing is disabled for an identity, or null. */
  async signingDisabled(identity: string): Promise<string | null> {
    return this.signingSentence(await this.keyFacts(identity), identity);
  }
  async markBackupTested() {
    if (!this.backup) return;
    await this.store.put("keys", `tested:${this.backup.identity}`, true);
    this.changed();
  }
  private async install(candidate: KeyBackup, mode: "create" | "restore") {
    try {
      await this.store.installIdentity(candidate, mode);
    } catch (error) {
      if (error instanceof IdentityConflictError) await this.refreshKey();
      throw error;
    }
  }
  async create(passphrase: string) {
    if (!this.storageAvailable)
      throw new Error(
        "Restore browser storage access and reload before creating a key.",
      );
    const created = await createKey(passphrase);
    await this.install(created.backup, "create");
    this.cancelUnlock();
    this.backup = created.backup;
    this.workingKey = created.key;
    this.touch();
    this.changed();
    return created.backup;
  }
  async importBackup(file: File, passphrase: string) {
    if (file.size > 16384) throw new Error("The backup exceeds 16 KiB.");
    const imported = parseBackup(await file.text());
    if (this.identity && imported.identity !== this.identity)
      throw new Error(
        "This backup is for a different key. This browser kept its key. If you changed keys on another device, open the new backup in a fresh browser profile. Keep this profile. Your drafts and unsent records stay here.",
      );
    const opened = await unlockKey(imported, passphrase);
    await this.install(imported, "restore");
    this.cancelUnlock();
    this.workingKey = opened;
    this.backup = imported;
    this.touch();
    this.changed();
    return imported;
  }
  /** Decrypts a backup file and compares the recovered identity. Does not replace the key. */
  async testBackup(file: File, passphrase: string) {
    if (!this.backup) throw new Error("There is no key to test.");
    if (file.size > 16384) throw new Error("The backup exceeds 16 KiB.");
    const imported = parseBackup(await file.text());
    if (imported.identity !== this.backup.identity)
      throw new Error(
        "This backup belongs to another identity. It does not recover the key in this browser.",
      );
    await unlockKey(imported, passphrase);
    await this.markBackupTested();
  }
  private cancelUnlock() {
    this.unlockAttempt?.abort();
    this.unlockAttempt = undefined;
  }
  async unlock(passphrase: string, signal?: AbortSignal) {
    if (!this.backup) throw new Error("There is no key in this browser.");
    this.cancelUnlock();
    const attempt = new AbortController();
    this.unlockAttempt = attempt;
    const backup = this.backup;
    const canceled = () =>
      attempt.signal.aborted || signal?.aborted || this.backup !== backup;
    try {
      // Unlock uses the key stored in this browser. No file is involved.
      const key = await unlockKey(backup, passphrase, true);
      if (canceled())
        throw new DOMException("The unlock was canceled.", "AbortError");
      this.workingKey = key;
      this.touch();
      this.changed();
    } catch (error) {
      if (canceled())
        throw new DOMException("The unlock was canceled.", "AbortError");
      throw error;
    } finally {
      if (this.unlockAttempt === attempt) this.unlockAttempt = undefined;
    }
  }
  /**
   * Makes sure that a working key is available, then runs the action.
   * Without a key, the action waits at /identity and resumes after creation or unlock.
   * The choice was made for `key`, by default the key at the press. No other key
   * signs it. Then `refused` shows the reason, by default in the status line.
   */
  async requireUnlocked(
    description: string | ChoiceDescription,
    run: () => Promise<void>,
    {
      key = this.identity,
      refused = this.announce,
    }: { key?: string; refused?: (message: string) => unknown } = {},
  ) {
    const choice: ChoiceDescription =
      typeof description === "string" ? { label: description } : description;
    const keyChanged = async () => {
      await this.refreshKey();
      if (!key || !this.identity || key === this.identity) return false;
      const now = shortIdentity(this.identity);
      await refused(
        `The key ${shortIdentity(key)} was handed over to ${now} in another tab. Nothing was signed. The next signature here is by ${now}.`,
      );
      return true;
    };
    const returnTo = returnPath(
      location.pathname + location.search + location.hash,
    );
    if (await keyChanged()) return;
    if (this.unlocked) {
      await run();
      return;
    }
    if (!this.storageAvailable) {
      await refused(
        "Browser storage is unavailable. Restore storage access and reload before signing.",
      );
      return;
    }
    if (!this.backup) {
      this.pending = {
        description: choice.label,
        choice,
        run,
        returnTo,
      };
      navigate("/identity");
      return;
    }
    const unlocked = await this.unlockDialog(choice);
    if (!unlocked && key === this.identity) return;
    if (!(await keyChanged()) && unlocked) await run();
  }
  /** Runs the pending action after a key is available. */
  async resumePending() {
    const pending = this.pending;
    if (!pending || !this.unlocked) return false;
    this.pending = null;
    const requests = navigationCount();
    const before = location.href;
    const announced = this.announcements;
    await pending.run();
    // A page that the reader opened meanwhile stays. Otherwise the reader
    // goes back to the page the action came from.
    if (navigationCount() !== requests || location.href !== before) return true;
    const target = pending.returnTo ? returnPath(pending.returnTo) : null;
    if (
      target &&
      target !== location.pathname + location.search + location.hash
    ) {
      // The action's own announcement (for example "published") must
      // survive this navigation, so the render it causes keeps the status
      // line. An action that announced nothing, or that the reader
      // declined, leaves only the key page's message, which does not
      // belong on the returned page, so the render clears it.
      this.preserveStatusOnce = this.announcements !== announced;
      navigate(target);
    }
    return true;
  }
  private unlockDialog(choice: ChoiceDescription): Promise<boolean> {
    const key = this.identity;
    return new Promise((resolve) => {
      const attempt = new AbortController();
      const opener = document.activeElement as HTMLElement | null;
      const origin = document.querySelector("main")?.firstElementChild;
      const originLive = () => !origin || origin.isConnected;
      const dialog = el("dialog", {
        ...onePress,
        class: "sheet",
        "aria-labelledby": "unlock-title",
      });
      const pass = field("Passphrase", {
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
      const cancel = button(
        "Cancel",
        () => {
          attempt.abort();
          dialog.close("cancel");
        },
        {
          class: "btn btn-quiet",
        },
      );
      append(
        form,
        el("h2", { id: "unlock-title", text: "Unlock your key" }),
        p(
          `${choice.label} needs your signature. Unlock the key stored in this browser.`,
          "small",
        ),
        ...(choice.detail ? [choice.detail()] : []),
        pass.wrapper,
        error,
        el("div", { class: "actions" }, submit, cancel),
      );
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        submit.disabled = true;
        try {
          if (key !== this.identity) return dialog.close("cancel");
          await this.unlock(pass.input.value, attempt.signal);
          pass.input.value = "";
          dialog.close("unlocked");
        } catch (failure) {
          if (
            attempt.signal.aborted ||
            (failure instanceof DOMException && failure.name === "AbortError")
          ) {
            dialog.close("cancel");
            return;
          }
          error.textContent = describe(failure);
          error.hidden = false;
          submit.disabled = false;
          pass.input.focus();
        }
      });
      dialog.addEventListener("cancel", () => attempt.abort());
      dialog.addEventListener("close", () => {
        attempt.abort();
        resolve(dialog.returnValue === "unlocked" && originLive());
        dialog.remove();
        if (originLive()) opener?.focus();
      });
      dialog.append(form);
      document.body.append(dialog);
      dialog.showModal();
      pass.input.focus();
    });
  }
  /** The one-time explanation before the first public signature. */
  async firstSignatureDisclosure(
    detail?: string | ChoiceDescription,
  ): Promise<boolean> {
    if (this.preferences.firstSignatureAcknowledged) return true;
    const choice = typeof detail === "object" ? detail : undefined;
    const detailText = typeof detail === "string" ? detail : undefined;
    return new Promise((resolve) => {
      const opener = document.activeElement as HTMLElement | null;
      const dialog = el("dialog", {
        ...onePress,
        class: "sheet",
        "aria-labelledby": "first-sign-title",
      });
      const origin = document.querySelector("main")?.firstElementChild;
      const originLive = () => !origin || origin.isConnected;
      const error = el("p", { class: "notice", role: "alert" });
      error.hidden = true;
      const current = () => dialog.isConnected && dialog.open;
      let saving = false;
      const proceed = button(
        choice?.confirm ?? "Continue",
        async () => {
          if (saving) return;
          saving = true;
          proceed.setAttribute("aria-disabled", "true");
          error.hidden = true;
          try {
            await this.setPreferences({ firstSignatureAcknowledged: true });
            if (!current()) return;
            dialog.close(
              originLive() && (!opener || opener.isConnected) ? "ok" : "cancel",
            );
          } catch (failure) {
            if (!current()) return;
            if (!originLive()) {
              dialog.close("cancel");
              return;
            }
            error.textContent = `Not saved: ${describe(failure)}`;
            error.hidden = false;
          } finally {
            saving = false;
            if (current()) proceed.setAttribute("aria-disabled", "false");
          }
        },
        { class: "btn btn-primary", "aria-disabled": "false" },
      );
      const cancel = button("Not now", () => dialog.close("cancel"), {
        class: "btn btn-quiet",
      });
      append(
        dialog,
        el("h2", {
          id: "first-sign-title",
          text: "Before your first public signature",
        }),
        el(
          "div",
          { class: "stack small" },
          p(
            "Judgments and public trust choices are signed public records. Other servers can copy them.",
          ),
          ...(choice
            ? [p(choice.label), ...(choice.detail ? [choice.detail()] : [])]
            : detailText
              ? [p(detailText)]
              : []),
          p("Undo adds a record. It does not erase the earlier public record."),
          p("Keep a backup. Losing this key can make this identity unusable."),
          p(
            "This website supplies the code that uses your key. A compromised website can misuse it.",
          ),
          el(
            "p",
            {},
            inlineProse(
              "The key page link belongs to this backup and lock instruction.",
              text("Your "),
              link("key page", "/identity"),
              text(" offers a backup test and lock controls."),
            ),
          ),
        ),
        error,
        el(
          "div",
          { class: "actions", style: "margin-top:14px" },
          proceed,
          cancel,
        ),
      );
      dialog.addEventListener("close", () => {
        resolve(dialog.returnValue === "ok");
        dialog.remove();
        if (originLive() && opener?.isConnected) opener.focus();
      });
      document.body.append(dialog);
      dialog.showModal();
      proceed.focus();
    });
  }
}
