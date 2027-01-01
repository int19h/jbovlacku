import { allowRedraw } from "../components/readretry.ts";
/** Your key: the local identity, backup test, lock state, and key lifecycle entry points. */
import { onePress } from "../lib/double-press.ts";
import {
  el,
  p,
  link,
  text,
  button,
  field,
  describe,
  focusIfBody,
  icon,
  switchControl,
  download,
  disclosure,
  checkbox,
} from "../lib/dom.ts";
import { fingerprintText, shortIdentity } from "../lib/format.ts";
import { redraw, watchPresses } from "../lib/redraw.ts";
import {
  navigate,
  newDraw,
  routes,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App } from "../app/context.ts";
import { renderExisting, renderNotice } from "./handover.ts";
import type { HandoverRecord } from "../data/lifecycle.ts";
import {
  identityProfile,
  profileName,
  forgetProfile,
} from "../components/attribution.ts";

function showKeyError(app: App, alert: HTMLElement, error: unknown) {
  alert.textContent = describe(error);
  alert.hidden = false;
  app.announce(alert.textContent, alert.checkVisibility({ visibilityProperty: true }) ? "off" : "polite");
}

/**
 * Tracks focus until key work settles. Focus follows a control that goes
 * away. It also follows a disabled submit unless the reader moves on.
 */
function trackSubmitFocus(): {
  shouldRestore: (...removed: HTMLElement[]) => boolean;
  dispose: () => void;
} {
  const element = document.activeElement;
  let interacted = false;
  let removed = false;
  const mark = (event: Event) => {
    if (!(event instanceof KeyboardEvent) || event.key === "Tab") interacted = true;
  };
  window.addEventListener("pointerdown", mark, true);
  window.addEventListener("keydown", mark, true);
  const dispose = () => {
    if (removed) return;
    removed = true;
    window.removeEventListener("pointerdown", mark, true);
    window.removeEventListener("keydown", mark, true);
  };
  return {
    dispose,
    shouldRestore(...removed) {
      dispose();
      const active = document.activeElement;
      return (
        removed.some((area) => area.contains(active)) ||
        (active === element && element !== document.body) ||
        (active === document.body && !interacted)
      );
    },
  };
}

export async function identityPage(
  route: Route,
  page: RenderContext,
  app: App,
  focusResult = false,
  focusAfterDraw = false,
  afterHeading?: () => void,
) {
  const context = newDraw(page);
  const { main } = context;
  const { session } = app;
  context.title("Your key");
  main.className = "";
  if (!session.storageAvailable) {
    main.append(
      el("h1", { class: "page", text: "Browser storage unavailable" }),
      p(
        "Restore browser storage access and reload before using keys, drafts, or delivery.",
        "notice",
      ),
    );
    return;
  }
  if (!afterHeading) await session.refreshKey();
  if (!context.live()) return;
  let unsubscribePage = () => {};
  let cancelProfile = () => {};
  const rerender = (restoreFocus = false, afterHeading?: () => void) => {
    unsubscribePage();
    cancelProfile();
    if (!context.live()) return afterHeading?.();
    void identityPage(route, page, app, false, restoreFocus || main.contains(document.activeElement), afterHeading);
  };
  if (!session.backup) {
    renderCreate(main, app, rerender);
    return;
  }
  const backup = session.backup;
  const head = el("div", { class: "word-head" });
  const nameNode = el("bdi", { text: shortIdentity(backup.identity) });
  watchPresses();
  const heading = el(
    "h1",
    { style: "font-size:32px;letter-spacing:-0.02em;font-weight:680" },
    nameNode,
  );
  head.append(
    heading,
    link("public page", routes.identity(backup.identity), { class: "small" }),
    link("Edit public profile", `${routes.identity(backup.identity)}#edit`, {
      class: "btn btn-quiet",
      style: "margin-left:auto;font-size:14px",
    }),
  );
  const profileNotice = el("div");
  main.append(
    head,
    el("p", {
      class: "fingerprint",
      style: "margin-top:4px",
      text: fingerprintText(backup.identity),
    }),
    profileNotice,
  );
  if (focusAfterDraw) {
    heading.tabIndex = -1;
    focusIfBody(heading);
  }
  afterHeading?.();
  let generation = 0;
  const loadProfile = async (force = false, focus = false) => {
    cancelProfile();
    const controller = new AbortController();
    cancelProfile = () => controller.abort();
    const signal = AbortSignal.any([context.signal, controller.signal]);
    const mine = ++generation;
    const live = () =>
      context.live() &&
      !signal.aborted &&
      mine === generation &&
      head.isConnected;
    profileNotice.replaceChildren();
    let message: HTMLElement | undefined;
    let unconfirmable = false;
    const show = (value: string, refresh = false) => {
      if (!live()) return;
      if (!message) {
        message = el("p", { class: "notice", role: "status", tabindex: "-1" });
        profileNotice.append(message);
      }
      message.textContent = value;
      profileNotice.querySelector("button")?.remove();
      if (refresh)
        profileNotice.append(
          button(
            "Refresh the profile",
            () => {
              void loadProfile(true, true);
            },
            { class: "btn" },
          ),
        );
    };
    try {
      const fresh = await app.delivery.restorePendingProfileReceipts(
        backup.identity,
        {
          signal,
          invalidate: () => forgetProfile(backup.identity),
          checking: () => show("Checking the profile on this server."),
          pending: () =>
            show("This server stored your profile. Its view is updating."),
          unconfirmable: () => {
            unconfirmable = true;
          },
        },
      );
      if (!live()) return;
      const response = await identityProfile(backup.identity, {
        fresh: force || fresh,
        signal,
      });
      if (!live()) return;
      const name = profileName(response) ?? shortIdentity(backup.identity);
      redraw(nameNode, [document.createTextNode(name)], undefined, live);
      if (unconfirmable) show("A saved profile edit cannot be confirmed here.");
      else profileNotice.replaceChildren();
      if (focus) {
        heading.tabIndex = -1;
        context.focus(heading);
      }
    } catch (error) {
      if (!live()) return;
      show(describe(error), !context.viewRefused?.());
      if (focus && message) context.focus(message);
    }
  };
  if (session.pending) {
    const resume = el("div", { class: "notice", style: "margin-top:16px" });
    resume.append(
      text(`${session.pending.description} is waiting for your key. `),
    );
    if (session.pending.choice?.detail)
      resume.append(session.pending.choice.detail());
    if (session.unlocked)
      resume.append(
        button(
          "Continue",
          async () => {
            try {
              await session.resumePending();
            } catch (error) {
              app.announce(describe(error));
            }
            rerender();
          },
          { ...onePress, class: "btn btn-primary" },
        ),
      );
    else resume.append(text("Unlock below to continue."));
    main.append(resume);
  }
  // Lifecycle state: a handover that produced or retired this key, and retired keys kept here.
  let handoverOf: HandoverRecord | null = null;
  let handoverFrom: HandoverRecord | null = null;
  let facts: Awaited<ReturnType<typeof session.keyFacts>> | null = null;
  let disabled: string | null = null;
  let keyCheckError = false;
  let retiredKeys: Awaited<ReturnType<typeof session.retiredBackups>> = [];
  try {
    handoverOf =
      (await app.store.get<HandoverRecord>(
        "keys",
        `handover-of:${backup.identity}`,
      )) ?? null;
    handoverFrom =
      (await app.store.get<HandoverRecord>(
        "keys",
        `handover:${backup.identity}`,
      )) ?? null;
    facts = await session.keyFacts(backup.identity);
    disabled = session.signingSentence(facts, backup.identity);
    retiredKeys = await session.retiredBackups();
  } catch {
    keyCheckError = true;
  }
  if (!context.live()) return;
  const lifecycle = el("div", { class: "stack", style: "margin-top:20px" });
  main.append(lifecycle);
  if (keyCheckError)
    lifecycle.append(
      p("Could not check this key.", "notice"),
      button("Try again", async () => { if (await allowRedraw(context)) location.reload(); }, { class: "btn" }),
    );
  if (disabled) lifecycle.append(p(disabled, "notice"));
  const seenTransfers = new Set<string>();
  const showHandover = (
    record: HandoverRecord | null,
    box: HTMLElement,
    label: string,
  ) => {
    if (!record || seenTransfers.has(record.transfer)) return;
    seenTransfers.add(record.transfer);
    renderExisting(box, app, record, label, context.signal);
  };
  showHandover(handoverOf, lifecycle, "Handover status");
  showHandover(handoverFrom, lifecycle, "Handover status");
  if (facts?.savedNotice)
    renderNotice(
      lifecycle,
      app,
      facts.savedNotice,
      `Notice status for ${shortIdentity(backup.identity)}`,
      context.signal,
    );
  const loaded = await Promise.all(
    retiredKeys.map(async (retired) => {
      const [outgoing, incoming, retiredFacts] = await Promise.all([
        app.store.get<HandoverRecord>("keys", `handover:${retired.identity}`),
        app.store.get<HandoverRecord>(
          "keys",
          `handover-of:${retired.identity}`,
        ),
        session.keyFacts(retired.identity),
      ]);
      return {
        identity: retired.identity,
        incoming: incoming ?? null,
        outgoing: outgoing ?? null,
        savedNotice: retiredFacts.savedNotice,
        learnedNotice: retiredFacts.learnedNotice,
      };
    }),
  );
  if (!context.live()) return;
  const retiredRows = loaded.map((retired) => {
    const row = el("div", { class: "stack" });
    row.append(
      el(
        "p",
        { class: "small" },
        text(
          `Retired key ${shortIdentity(retired.identity)} stays in this browser for archive access and compromise notices. Ordinary actions from it are disabled. `,
        ),
        link(
          "Report it stolen",
          `/identity/compromise?key=${encodeURIComponent(retired.identity)}`,
          {
            "aria-label": `Report it stolen ${fingerprintText(retired.identity)}`,
          },
        ),
      ),
    );
    lifecycle.append(row);
    showHandover(
      retired.incoming,
      row,
      `Delivery for ${shortIdentity(retired.identity)}`,
    );
    return { ...retired, row };
  });
  for (const retired of retiredRows) {
    showHandover(
      retired.outgoing,
      retired.row,
      `Delivery for ${shortIdentity(retired.identity)}`,
    );
    if (retired.savedNotice)
      renderNotice(
        retired.row,
        app,
        retired.savedNotice,
        `Notice status for ${shortIdentity(retired.identity)}`,
        context.signal,
      );
    else if (retired.learnedNotice)
      retired.row.append(
        p(
          `A theft notice exists for ${shortIdentity(retired.identity)}. Ordinary actions with ${shortIdentity(retired.identity)} are disabled.`,
          "small",
        ),
      );
  }
  const tested = await session.backupTested();
  if (!context.live()) return;
  if (!tested) {
    const banner = el("div", {
      class: "notice",
      style: "display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px",
      role: "region",
      "aria-label": "Backup test",
    });
    banner.append(
      el(
        "p",
        { style: "flex:1 1 260px" },
        el("strong", { text: "Test your backup." }),
        text(
          " If you lose this key, nobody can restore it. Open the backup file once to be sure that it unlocks this identity.",
        ),
      ),
      button("Test the backup", () => (testForm.hidden = false), {
        class: "btn btn-primary",
      }),
      button(
        "Download again",
        () =>
          download(
            `jbovlacku-key-backup-${backup.identity.slice(8, 16)}.json`,
            JSON.stringify(backup, null, 2),
          ),
        { class: "btn btn-quiet", style: "color:var(--warn)" },
      ),
    );
    lifecycle.append(banner);
    const focusHeading = () => {
      heading.tabIndex = -1;
      focusIfBody(heading);
    };
    const testForm = backupTestForm(app, banner, focusHeading, (restoreFocus) => {
      // A passing test replaces the banner with the passed note and
      // removes the test form. The rest of the page is not replaced.
      banner.replaceWith(
        p(
          "Your backup test passed in this browser. This does not prove that you still keep a durable copy.",
          "meta",
        ),
      );
      testForm.remove();
      if (restoreFocus) focusHeading();
    });
    testForm.hidden = true;
    lifecycle.append(testForm);
  } else
    lifecycle.append(
      p(
        "Your backup test passed in this browser. This does not prove that you still keep a durable copy.",
        "meta",
      ),
    );
  const rows = el("div", { style: "margin-top:24px" });
  // Lock state.
  const lockRow = el("div", { class: "row" });
  let unlockFocus: ReturnType<typeof trackSubmitFocus> | undefined;
  const renderLock = () => {
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && lockRow.contains(active);
    const restore = session.unlocked && unlockFocus?.shouldRestore(lockRow);
    lockRow.replaceChildren();
    lockRow.append(
      icon(session.unlocked ? "unlock" : "lock", "", 20),
      el(
        "span",
        { class: "t" },
        el("span", {
          class: "lock-state",
          tabindex: "-1",
          text: session.unlocked ? "Unlocked" : "Locked",
        }),
        el("small", {
          text: session.unlocked
            ? session.keepUnlocked
              ? "Stays unlocked until you lock it or close the tab."
              : "Locks after 15 minutes without a signing action, or when you close the tab."
            : "Unlock with your passphrase to sign.",
        }),
      ),
    );
    if (session.unlocked)
      lockRow.append(
        button(
          "Lock",
          () => {
            session.lock();
          },
          { class: "btn" },
        ),
      );
    else {
      const form = el("form", {
        style: "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end",
      });
      const pass = field("Passphrase", {
        type: "password",
        autocomplete: "current-password",
        required: true,
        wrapperClass: "",
      });
      pass.wrapper.style.flex = "1 1 200px";
      const submit = el("button", {
        ...onePress,
        type: "submit",
        class: "btn",
        text: "Unlock",
      });
      const unlockError = el("p", {
        class: "notice",
        role: "alert",
        style: "flex-basis:100%",
      });
      unlockError.hidden = true;
      form.append(pass.wrapper, submit, unlockError);
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const focus = trackSubmitFocus();
        unlockFocus = focus;
        submit.disabled = true;
        unlockError.hidden = true;
        try {
          await session.unlock(pass.input.value);
          app.announce("Your key is unlocked for this session.");
          if (!context.live()) return;
          pass.input.value = "";
          if (session.pending) {
            try {
              await session.resumePending();
            } catch (error) {
              app.announce(describe(error));
            }
          }
        } catch (error) {
          submit.disabled = false;
          if (context.live() && focus.shouldRestore())
            pass.input.focus({ preventScroll: true });
          showKeyError(app, unlockError, error);
        } finally {
          focus.dispose();
          if (unlockFocus === focus) unlockFocus = undefined;
        }
      });
      lockRow.append(form);
    }
    if (inside || restore)
      focusIfBody(lockRow.querySelector(".lock-state") as HTMLElement | null);
  };
  renderLock();
  let shownLock = `${session.unlocked}|${session.keepUnlocked}`;
  const unsubscribeLock = (unsubscribePage = session.subscribe(() => {
    const next = `${session.unlocked}|${session.keepUnlocked}`;
    if (!context.live() || next === shownLock) return;
    shownLock = next;
    renderLock();
    stayUnlocked.setAttribute("aria-checked", String(session.keepUnlocked));
    stayUnlocked.querySelector(".state")!.textContent = session.keepUnlocked
      ? "On"
      : "Off";
  }));
  context.signal.addEventListener("abort", unsubscribeLock, { once: true });
  const stayUnlocked = switchControl(
    "Stay unlocked this session",
    session.keepUnlocked,
    async (value) => {
      await session.setKeepUnlocked(value);
    },
  );
  rows.append(lockRow);
  rows.append(
    el(
      "div",
      { class: "row" },
      el(
        "span",
        { class: "t", style: "padding-left:36px" },
        text("Stay unlocked this session"),
      ),
      stayUnlocked,
    ),
  );
  rows.append(
    el(
      "div",
      { class: "row" },
      el(
        "span",
        { class: "t", style: "padding-left:36px" },
        text("Lensisku account"),
        el("small", {
          text: "Not linked. Linking lets you manage definitions imported from your account. This server has no account witness service, so linking is unavailable here.",
        }),
      ),
      el("span", { class: "meta", text: "Unavailable" }),
    ),
  );
  const importRow = el("div", { class: "row" });
  importRow.append(
    el(
      "span",
      { class: "t", style: "padding-left:36px" },
      text("Other key"),
      el("small", {
        text: "Open a backup from another device. Importing a different key is refused while this one is selected.",
      }),
    ),
    button(
      "Import",
      () => {
        importForm.hidden = !importForm.hidden;
      },
      { class: "btn" },
    ),
  );
  rows.append(importRow);
  const importForm = importBackupForm(app, rerender, "restore");
  importForm.hidden = true;
  rows.append(importForm);
  rows.append(
    el(
      "div",
      { class: "row" },
      el(
        "span",
        { class: "t", style: "padding-left:36px" },
        text("Move to a new key"),
        el("small", {
          text: "The old key signs the handover and then retires.",
        }),
      ),
      keyCheckError || facts?.compromised || handoverFrom
        ? el("span", { class: "meta", text: "Unavailable for this key" })
        : facts?.transferKnown
          ? link(
              "Check existing transfer",
              `/identity/transfer?key=${encodeURIComponent(backup.identity)}`,
              { class: "btn" },
            )
          : link(
              "Start",
              `/identity/transfer?key=${encodeURIComponent(backup.identity)}`,
              { class: "btn" },
            ),
    ),
    el(
      "div",
      { class: "row", style: "border-bottom:1px solid var(--line)" },
      el(
        "span",
        { class: "t", style: "padding-left:36px" },
        text("Key stolen?"),
        el("small", {
          text: "Publish a notice that cuts off everything after a point you choose.",
        }),
      ),
      link(
        "Report",
        `/identity/compromise?key=${encodeURIComponent(backup.identity)}`,
        {
          class: "btn btn-warn",
          "aria-label": `Report ${fingerprintText(backup.identity)}`,
        },
      ),
    ),
  );
  main.append(rows);
  main.append(
    el(
      "div",
      { class: "actions", style: "margin-top:16px" },
      button(
        "Download the encrypted backup",
        () =>
          download(
            `jbovlacku-key-backup-${backup.identity.slice(8, 16)}.json`,
            JSON.stringify(backup, null, 2),
          ),
        { class: "btn" },
      ),
    ),
    el(
      "p",
      { class: "meta" },
      text(
        "A key backup contains no drafts or undelivered records. Export those from ",
      ),
      link("Settings", routes.preferences),
      text(" and "),
      link("Not delivered", routes.outbox),
      text("."),
    ),
  );
  const offline = checkbox(
    "Sign from history saved in this browser only",
    app.offlineSigning.value,
    (value) => {
      app.offlineSigning.value = value;
      app.own.reset();
    },
  );
  main.append(
    disclosure("Offline signing", () => [
      offline,
      p(
        "A key made here can sign offline. A restored key needs a complete history read from its home server before it can sign. Other devices can have newer branches.",
        "meta",
      ),
    ]),
  );
  main.append(
    p(
      "This site supplies the code that uses your key. A compromised site can misuse it. Nothing here can reset or recover a key for you.",
      "meta",
    ),
  );
  if (!session.preferences.firstSignatureAcknowledged)
    main.append(
      p(
        "Judgments and public trust choices are signed public records. Undo adds a record. It does not erase the earlier public record.",
        "meta",
      ),
    );
  // Profile lookup does not delay any local key control.
  void loadProfile(false, focusResult);
}
function renderCreate(main: HTMLElement, app: App, rerender: (restoreFocus?: boolean, afterHeading?: () => void) => void) {
  const { session } = app;
  main.append(el("h1", { class: "page", text: "Your key" }));
  if (session.pending) {
    main.append(
      p(
        `${session.pending.description} will continue after you create or import a key.`,
        "notice",
      ),
    );
    if (session.pending.choice?.detail)
      main.append(session.pending.choice.detail());
  }
  main.append(
    el(
      "div",
      { class: "stack small", style: "margin:8px 0 16px" },
      p(
        "A key is one Ed25519 pair that this browser creates. The private key signs your publications and judgments. It never leaves this browser unencrypted.",
      ),
      p(
        "Lost your key? Import its backup below, or create a new identity. Nothing can recover a key without its backup, and no successor exists unless the old key signed a handover. Contacts can trust the new identity. That does not rewrite old signatures or hide the loss.",
      ),
    ),
  );
  if (!isSecureContext)
    main.append(
      p(
        "Key creation needs localhost or HTTPS. This address supports reading only.",
        "notice",
      ),
    );
  const form = el("form", {
    class: "card",
    style: "margin-top:16px",
    "aria-label": "Create a key",
  });
  form.append(
    el("h2", { class: "section", style: "margin-top:0", text: "Create a key" }),
  );
  const pass = field("New passphrase", {
    type: "password",
    autocomplete: "new-password",
    required: true,
    hint: "At least 12 characters. The passphrase encrypts the backup. Nobody can reset it.",
  });
  const repeat = field("Repeat passphrase", {
    type: "password",
    autocomplete: "new-password",
    required: true,
  });
  const reveal = button(
    "Reveal passphrases",
    () => {
      const type = pass.input.type === "password" ? "text" : "password";
      pass.input.type = type;
      repeat.input.type = type;
      reveal.textContent =
        type === "password" ? "Reveal passphrases" : "Hide passphrases";
    },
    { class: "btn btn-quiet" },
  );
  const submit = el("button", {
    ...onePress,
    type: "submit",
    class: "btn btn-primary",
    text: "Create a key",
  });
  submit.disabled = !isSecureContext;
  const createError = el("p", { class: "notice", role: "alert" });
  createError.hidden = true;
  form.append(
    pass.wrapper,
    repeat.wrapper,
    createError,
    el("div", { class: "actions" }, submit, reveal),
  );
  form.append(
    el(
      "div",
      { class: "stack small", style: "margin-top:14px" },
      p("Keep a backup. Losing this key can make this identity unusable."),
      p(
        "This website supplies the code that uses your key. A compromised website can misuse it.",
      ),
      p("After creation, download the encrypted backup and test it once."),
    ),
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    createError.hidden = true;
    if (Array.from(pass.input.value).length < 12) {
      createError.textContent = "Use at least 12 characters.";
      createError.hidden = false;
      app.announce(createError.textContent, "off");
      pass.input.focus();
      return;
    }
    if (pass.input.value !== repeat.input.value) {
      createError.textContent = "The passphrases do not match.";
      createError.hidden = false;
      app.announce(createError.textContent, "off");
      return;
    }
    const focus = trackSubmitFocus();
    submit.disabled = true;
    const identityBefore = session.identity;
    try {
      const created = await session.create(pass.input.value);
      pass.input.value = repeat.input.value = "";
      download(
        `jbovlacku-key-backup-${created.identity.slice(8, 16)}.json`,
        JSON.stringify(created, null, 2),
      );
      app.announce(
        "Your key is created and unlocked. The encrypted backup download started. Test it below.",
      );
      if (session.pending) {
        try {
          await session.resumePending();
        } catch (error) {
          app.announce(describe(error));
        }
      }
      rerender(focus.shouldRestore());
    } catch (error) {
      submit.disabled = false;
      if (session.identity !== identityBefore)
        return rerender(focus.shouldRestore(), () => showKeyError(app, createError, error));
      if (focus.shouldRestore()) pass.input.focus({ preventScroll: true });
      showKeyError(app, createError, error);
    }
  });
  main.append(form);
  const importForm = importBackupForm(app, rerender, "restore");
  main.append(importForm);
}
function importBackupForm(
  app: App,
  rerender: (restoreFocus?: boolean, afterHeading?: () => void) => void,
  mode: "restore",
): HTMLFormElement {
  const form = el("form", {
    class: "card stack",
    style: "margin-top:16px",
    "aria-label": "Import an encrypted backup",
  });
  form.append(
    el("h2", {
      class: "section",
      style: "margin-top:0",
      text: "Import an encrypted backup",
    }),
  );
  if (app.session.backup)
    form.append(
      p(
        "Only a backup of the identity selected in this browser can be opened here. Another identity is refused.",
        "meta",
      ),
    );
  form.append(
    p(
      "Importing a key into another web origin changes who supplies its signer code. Only import keys on origins you trust.",
      "meta",
    ),
  );
  const file = field("Backup file", { type: "file", required: true });
  file.input.accept = ".json,application/json";
  const pass = field("Backup passphrase", {
    type: "password",
    autocomplete: "current-password",
    required: true,
  });
  const reveal = button(
    "Reveal passphrase",
    () => {
      pass.input.type = pass.input.type === "password" ? "text" : "password";
      reveal.textContent =
        pass.input.type === "password" ? "Reveal passphrase" : "Hide passphrase";
    },
    { class: "btn btn-quiet" },
  );
  const submit = el("button", {
    ...onePress,
    type: "submit",
    class: "btn",
    text: "Open backup locally",
  });
  const importError = el("p", { class: "notice", role: "alert" });
  importError.hidden = true;
  form.append(
    file.wrapper,
    pass.wrapper,
    importError,
    el("div", { class: "actions" }, submit, reveal),
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    importError.hidden = true;
    const identityBefore = app.session.identity;
    const selected = file.input.files?.[0];
    if (!selected) {
      importError.textContent = "Select a backup file.";
      importError.hidden = false;
      app.announce(importError.textContent, "off");
      return;
    }
    const focus = trackSubmitFocus();
    submit.disabled = true;
    try {
      await app.session.importBackup(selected, pass.input.value);
      pass.input.value = "";
      app.announce("The backup opened locally. Keep the file in a safe place.");
      if (app.session.pending) {
        try {
          await app.session.resumePending();
        } catch (error) {
          app.announce(describe(error));
        }
      }
      rerender(focus.shouldRestore());
    } catch (error) {
      submit.disabled = false;
      // A rerender is only for a changed selected identity. Otherwise the
      // form, its alert and focus stay where the user left them.
      if (app.session.identity !== identityBefore)
        return rerender(focus.shouldRestore(), () => showKeyError(app, importError, error));
      if (focus.shouldRestore()) pass.input.focus({ preventScroll: true });
      showKeyError(app, importError, error);
    }
  });
  void mode;
  return form;
}
function backupTestForm(
  app: App,
  banner: HTMLElement,
  focusHeading: () => void,
  succeed: (restoreFocus: boolean) => void,
): HTMLFormElement {
  const form = el("form", {
    class: "card",
    "aria-label": "Test the backup",
  });
  form.append(
    el("h2", {
      class: "section",
      style: "margin-top:0",
      text: "Test the backup",
    }),
    p(
      "Select the downloaded file and enter its passphrase. The test decrypts the file here and compares the recovered identity. Nothing leaves the browser.",
      "small",
    ),
  );
  const file = field("Backup file", { type: "file", required: true });
  file.input.accept = ".json,application/json";
  const pass = field("Backup passphrase", {
    type: "password",
    autocomplete: "current-password",
    required: true,
  });
  const submit = el("button", {
    type: "submit",
    class: "btn btn-primary",
    text: "Run the test",
  });
  const skip = button(
    "Skip for now",
    () => {
      app.announce(
        "Without a tested backup, losing this browser's storage loses the key. The reminder stays until a test passes.",
      );
      const restore = form.contains(document.activeElement);
      form.hidden = true;
      if (restore) focusHeading();
    },
    { class: "btn btn-quiet" },
  );
  const testError = el("p", { class: "notice", role: "alert" });
  testError.hidden = true;
  form.append(
    file.wrapper,
    pass.wrapper,
    testError,
    el("div", { class: "actions" }, submit, skip),
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    testError.hidden = true;
    const selected = file.input.files?.[0];
    if (!selected) {
      testError.textContent = "Select a backup file.";
      testError.hidden = false;
      app.announce(testError.textContent, "off");
      return;
    }
    const focus = trackSubmitFocus();
    submit.disabled = true;
    try {
      await app.session.testBackup(selected, pass.input.value);
      pass.input.value = "";
      app.announce("The backup unlocked and matches this identity.");
      succeed(focus.shouldRestore(form, banner));
    } catch (error) {
      submit.disabled = false;
      if (focus.shouldRestore())
        pass.input.focus({ preventScroll: true });
      showKeyError(app, testError, error);
    }
  });
  return form;
}
void navigate;
