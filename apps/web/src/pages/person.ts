import { labelIndex, type OutboxItem } from "../data/store.ts";
import { judgmentSubject } from "../app/word-link.ts";
import { onePress } from "../lib/double-press.ts";
import {
  hasVisibleText,
  richHasContent,
  richHasVisibleText,
} from "../model/rich-values.ts";
import { editorLoadError } from "../components/editor-load-error.ts";
import { cc0Notice } from "../components/cc0-notice.ts";
import { confirmSheet } from "../components/confirm-sheet.ts";
import { needsKey } from "../components/needs-key.ts";
/** Public identity: fingerprint, profile when known, trust actions, and this server's evidence. */
import {
  append,
  el,
  p,
  link,
  text,
  button,
  describe,
  field,
  checkbox,
  inlineProse,
} from "../lib/dom.ts";
import { fingerprintText, plural, shortIdentity } from "../lib/format.ts";
import { expandFocus } from "../app/focus.ts";
import { onDisconnect } from "../lib/lifetime.ts";
import { redraw } from "../lib/redraw.ts";
import { getActivity, getIdentity, getPreferredView, loadRecord } from "../data/api.ts";
import { cutoffNote } from "../components/cutoff.ts";
import {
  identityProfile,
  profileName,
  identityLink,
  forgetProfile,
} from "../components/attribution.ts";
import { countNodes, renderRichText } from "../model/richtext.ts";
import {
  ADDRESS_RULE,
  signedAddress,
  signedAddresses,
} from "../model/address.ts";
import { recordProblem } from "../model/record-check.ts";
import {
  showSignedAddress,
  signedAddressList,
} from "../components/signed-addresses.ts";
import { authorText } from "../../../../packages/core/src/browser.ts";
import { createApproval } from "../lib/approval.ts";
import { previewAgain, signingTurn } from "../app/signing-turn.ts";
import {
  newDraw,
  routes,
  setLeaveQuestion,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App } from "../app/context.ts";
import {
  identityId,
  type ProfileBody,
  type IdentityResponse,
} from "../model/types.ts";
import { describeScope, trustPanel } from "../components/trustpanel.ts";
import { loadSiteView } from "./trust.ts";

export async function personPage(
  route: Route,
  page: RenderContext,
  app: App,
  fresh = false,
  focusResult = false,
) {
  page.hasUnsavedChanges = undefined;
  const context = newDraw(page);
  const { main } = context;
  const choice = getPreferredView();
  const refresh = (focus = true) => {
    page.closeReadNotice?.();
    page.update = undefined;
    void personPage(route, page, app, true, focus);
  };
  main.className = "";
  const identity = route.segments[1] ?? "";
  if (!identityId(identity)) {
    context.title("Identity");
    main.append(
      el("h1", { class: "page", text: "Identity unavailable" }),
      p("This link does not name an identity key.", "notice"),
    );
    return;
  }
  const isSelf = app.session.identity === identity;
  context.title(shortIdentity(identity));
  let pending: HTMLElement | undefined;
  let unconfirmable = false;
  const showPending = (value: string) => {
    if (!context.live()) return;
    if (!pending) {
      pending = el("p", { class: "notice", role: "status" });
      main.append(pending);
    }
    pending.textContent = value;
  };
  let response: IdentityResponse | null;
  try {
    const restored =
      (await app.session.isLocalKey(identity)) &&
      (await app.delivery.restorePendingProfileReceipts(identity, {
        signal: context.signal,
        invalidate: () => forgetProfile(identity),
        checking: () => showPending("Checking the profile on this server."),
        pending: () =>
          showPending("This server stored your profile. Its view is updating."),
        unconfirmable: () => {
          unconfirmable = true;
        },
      }));
    if (!context.live()) return;
    response = context.update
      ? await getIdentity(identity, { snapshot: context.update.manifest.snapshot, view: choice, signal: context.signal })
      : await identityProfile(identity, { fresh: fresh || restored, view: choice, signal: context.signal });
  } catch (error) {
    if (!context.live()) return;
    pending?.remove();
    const failure = el("p", {
      class: "notice",
      role: "status",
      tabindex: "-1",
      text: describe(error),
    });
    main.append(
      el("h1", { class: "page", text: shortIdentity(identity) }),
      failure,
    );
    if (!context.viewRefused?.())
      main.append(button("Refresh the profile", () => refresh(), { class: "btn" }));
    if (focusResult) context.focus(failure);
    return;
  }
  if (!context.live()) return;
  pending?.remove();
  const name = profileName(response);
  context.title(name ?? shortIdentity(identity));
  main.append(
    el(
      "h1",
      { style: "font-size:32px;letter-spacing:-0.02em;font-weight:680" },
      el("bdi", { text: name ?? shortIdentity(identity) }),
    ),
    el("p", {
      class: "fingerprint",
      style: "margin-top:4px",
      text: fingerprintText(identity),
    }),
  );
  if (unconfirmable)
    main.append(
      el("p", {
        class: "notice",
        role: "status",
        text: "A saved profile edit cannot be confirmed here.",
      }),
    );
  if (focusResult) {
    const heading = main.querySelector<HTMLElement>("h1")!;
    heading.tabIndex = -1;
    context.focus(heading);
  }
  if (!response)
    main.append(
      p(
        "This server did not answer the identity request. The profile and activity cannot be shown right now.",
        "notice",
      ),
    );
  else {
    const profile = response.profile;
    // The server bounds the claim list and its bodies. The page states the
    // returned count and the known total, and names omitted bodies apart.
    const known = profile.claims_count ?? profile.claims.length;
    if (profile.claims_complete === false && known > profile.claims.length)
      main.append(
        p(
          `This response holds ${profile.claims.length} of ${known} concurrent profile claims. The IDs of the other ${known - profile.claims.length} are not in this response.`,
          "notice",
        ),
      );
    const omitted = profile.claims.filter(
      (c) => !c.body && c.body_status === "omitted",
    ).length;
    if (omitted)
      main.append(
        p(
          `This response omitted ${omitted} claim ${omitted === 1 ? "body" : "bodies"} for size. Open those claim records to read them.`,
          "notice",
        ),
      );
    const bodyNote = (claim: { body_status?: string; body: unknown }) =>
      claim.body
        ? null
        : claim.body_status === "omitted"
          ? "body omitted by this response for size; open the record"
          : claim.body_status === "missing"
            ? "body absent from this snapshot"
            : claim.body_status === "withheld"
              ? "this server withholds the body"
              : claim.body_status === "invalid"
                ? "body failed validation"
                : "body unavailable on this server";
    if (profile.state === "none")
      main.append(
        p(
          "This server shows no profile for this key.",
          "small",
        ),
      );
    else if (profile.state === "unavailable")
      main.append(
        p(
          profile.claims[0]?.body_status === "omitted"
            ? "The newest profile claim's body was omitted by this response for size, so no earlier profile is shown as current. Open the claim record to read it."
            : "The newest profile claim's body is unavailable on this server, so no earlier profile is shown as current.",
          "notice",
        ),
      );
    else if (profile.state === "conflicted") {
      main.append(
        p(
          `This key has ${known} concurrent profile claims. ${profile.claims.length === known ? (known === 2 ? "Both are shown." : "All are shown.") : `${profile.claims.length} of them are shown.`} None is selected as current.`,
          "notice",
        ),
      );
      for (const claim of profile.claims)
        main.append(
          el(
            "div",
            { class: "card small", style: "margin-top:8px" },
            el(
              "p",
              {},
              el("bdi", {
                text: claim.body?.name ?? bodyNote(claim) ?? "unavailable",
              }),
            ),
            claim.body
              ? renderRichText(claim.body.bio, { placeHref: null })
              : null,
            el(
              "p",
              { class: "meta" },
              link(claim.event, routes.definition(claim.event), {
                class: "fingerprint touch-link",
              }),
            ),
          ),
        );
    } else {
      const body = profile.claims[0]?.body;
      if (body) {
        const line = el("p", { style: "margin-top:12px" });
        if (body.bio.length)
          line.append(
            renderRichText(body.bio, { placeHref: null, paragraph: "span" }),
          );
        for (const url of body.links)
          line.append(
            text(line.childElementCount ? " · " : ""),
            link(url, url, {
              class: "touch-link",
              rel: "noopener noreferrer",
              target: "_blank",
            }),
          );
        main.append(line);
      } else if (profile.claims[0]) {
        main.append(p(bodyNote(profile.claims[0]) ?? "", "notice"));
      }
    }
    if (response.actor !== identity)
      main.append(
        el(
          "p",
          { class: "small" },
          inlineProse(
            "The actor link belongs to this identity continuity sentence.",
            text("This key belongs to the continuity group of "),
            identityLink(response.actor),
            text("."),
          ),
        ),
      );
    if (response.successor)
      main.append(
        el(
          "p",
          { class: "small identity-meta" },
          text("Known successor: "),
          identityLink(response.successor),
          text(". Ordinary actions from this key are retired."),
        ),
      );
    if (response.compromised)
      main.append(
        p(
          "This key has a compromise notice. Records outside the history that the notice keeps do not count.",
          "notice",
        ),
      );
    if (response.suspended)
      main.append(
        p(
          "This identity is suspended in the selected view because part of its history is missing.",
          "notice",
        ),
      );
    const c = response.counts;
    const parts = [
      plural(c.definitions, "definition"),
      plural(c.judgments, "judgment"),
    ];
    if (c.rafsi) parts.push(plural(c.rafsi, "rafsi claim"));
    if (c.trust) parts.push(plural(c.trust, "trust choice"));
    if (c.reports) parts.push(plural(c.reports, "report record"));
    main.append(p(parts.join(" · "), "meta"));
  }
  if (isSelf) {
    main.append(
      el(
        "p",
        { class: "small" },
        text("This is your key. "),
        link("Manage it", routes.localIdentity, { class: "touch-link" }),
      ),
    );
    const current =
      response?.profile.state === "known"
        ? (response.profile.claims[0]?.body ?? null)
        : null;
    try {
      const editor = await profileEditor(app, identity, current, page, () => {
        if (context.live()) refresh(false);
      });
      if (!context.live()) return;
      main.append(editor);
      // The key page links here with #edit. Focus the connected first field.
      const firstField = editor.querySelector<HTMLInputElement>("input");
      if (
        !fresh && !page.samePage &&
        location.hash === "#edit" &&
        firstField &&
        context.focus(firstField)
      )
        editor.scrollIntoView();
    } catch (error) {
      if (!context.live()) return;
      main.append(editorLoadError(error, false, context));
    }
  }
  const view = await loadSiteView(context.signal, { snapshot: response.snapshot }, response.view).catch(() => null);
  if (!context.live()) return;
  if (view?.body) {
    const root = view.body.roots.find((r) => r.identity === identity);
    if (root)
      main.append(
        p(
          `Root of the view used on this page with allocation ${root.q.numerator}/${root.q.denominator}.`,
          "meta",
        ),
      );
    if (view.body.account_witnesses.includes(identity))
      main.append(p("Account witness in this view.", "meta"));
    if (view.body.excluded.some((e) => e.identity === identity))
      main.append(
        p(
          "Excluded by the site view publisher. An exclusion is a moderation choice, not a protocol verdict.",
          "notice",
        ),
      );
  }
  // Your choices about this identity. The page draws them again after a public
  // choice is saved and after an action in its trust panel ends.
  const choices = el("div");
  main.append(choices);
  let draws = 0;
  const drawChoices = async () => {
    const draw = ++draws;
    const line = await ownChoices(app, identity, response);
    if (context.live() && draw === draws)
      redraw(choices, line ? [line] : []);
  };
  onDisconnect(
    choices,
    app.own.subscribe(() => void drawChoices()),
    context.signal,
  );
  await drawChoices();
  if (!context.live()) return;
  if (!isSelf) {
    const actions = el("div", { class: "actions", style: "margin-top:20px" });
    const slot = el("div");
    const open = (mode: "trust" | "ignore") => () => {
      const panel = trustPanel(app, {
        subject: identity,
        name,
        mode,
        watchChanges: (hasChanges) => { page.hasUnsavedChanges = hasChanges; },
        onDone: () => {
          if (!context.live()) return;
          redraw(slot, [], () => {
            trustButton.setAttribute("aria-expanded", "false");
            ignoreButton.setAttribute("aria-expanded", "false");
            page.hasUnsavedChanges = undefined;
          }, () => context.live() && panel.parentElement === slot,
          mode === "trust" ? trustButton : ignoreButton);
          void drawChoices();
        },
      });
      slot.replaceChildren(panel);
      trustButton.setAttribute("aria-expanded", String(mode === "trust"));
      ignoreButton.setAttribute("aria-expanded", String(mode === "ignore"));
    };
    const trustButton = button("Trust their judgments", open("trust"), {
      class: "btn",
      "aria-expanded": "false",
    });
    const ignoreButton = button("Ignore their judgments", open("ignore"), {
      class: "btn btn-quiet",
      "aria-expanded": "false",
    });
    let openingReport = false;
    const reportError = el("div", { "aria-live": "polite" });
    const report = button(
      "Report abuse",
      async () => {
        if (openingReport) return;
        // Nobody writes a report that then has to survive the creation of a key.
        if (!app.session.backup) await app.session.refreshKey();
        if (!app.session.backup) {
          reportError.replaceChildren(
            needsKey(
              "You need a key to sign a report.",
              "After you create or import a key, go back to this page to write your report.",
            ),
          );
          return;
        }
        openingReport = true;
        report.disabled = true;
        reportError.replaceChildren();
        try {
          await reportDialog(app, context, identity, name, report);
        } catch (error) {
          if (context.live() && report.isConnected)
            reportError.append(editorLoadError(error, false, context));
        } finally {
          openingReport = false;
          report.disabled = !app.session.storageAvailable;
        }
      },
      {
        class: "btn btn-quiet",
        style: "margin-left:auto",
      },
    );
    if (!app.session.storageAvailable)
      for (const control of [trustButton, ignoreButton, report]) {
        control.disabled = true;
        control.title =
          "Browser storage is unavailable, so trust choices and reports cannot be signed or kept.";
      }
    actions.append(trustButton, ignoreButton, report);
    main.append(actions, reportError, slot);
  }
  main.append(el("h2", { class: "section", text: "Recent" }));
  const list = el("ol", { "aria-label": "Recent activity" });
  const more = el("p", { class: "pagination-end", style: "margin-top:6px" });
  main.append(list, more);
  let after: string | null = null;
  let loading = false;
  const depth = context.update?.rows ?? 0;
  const loadMore = async (control?: EventTarget | null) => {
    if (loading || !context.live()) return;
    loading = true;
    const moveFocus = control ? expandFocus(control, more, context.focus) : null;
    const firstNew = list.childElementCount;
    more.querySelector("button")?.setAttribute("disabled", "");
    try {
      const page = await getActivity(identity, after, {
        signal: context.signal,
        limit: 20,
        // The records come from the snapshot and view of the state above.
        snapshot: response?.snapshot,
        view: response?.view,
      });
      if (!context.live()) return;
      const labels = identity === app.session.identity ? labelIndex(await app.store.list<OutboxItem>("outbox").catch(() => [])) : new Map<string, string>();
      if (!context.live()) return;
      for (const item of page.items) list.append(activityRow(item, identity, labels));
      after = page.next;
      const added = list.childElementCount > firstNew;
      more.replaceChildren();
      if (!list.childElementCount)
        more.append(
          p("No signed records from this key are retained on this server.", "small"),
        );
      if (after)
        more.append(
          button("More activity", (event) => void loadMore(event.currentTarget), {
            class: "btn btn-quiet", disabled: !control && list.childElementCount < depth,
          }),
        );
      else if (list.childElementCount)
        more.append(el("p", {
          class: "meta", tabindex: "-1",
          text: `${moveFocus && !added ? "No more activity. " : ""}Order follows event IDs, not time. Signed records carry no creation date.`,
        }));
      moveFocus?.((added ? (list.children[firstNew] as HTMLElement) : null) ?? more.querySelector<HTMLElement>("button, [tabindex='-1']"), !added && !after);
    } catch (error) {
      if (!context.live()) return;
      const notice = p(`Activity is unavailable: ${describe(error)}`, "notice");
      if (context.viewRefused?.()) {
        more.replaceChildren(notice);
        after = null;
        return;
      }
      const retry = button("Try again", (event) => void loadMore(event.currentTarget));
      more.replaceChildren(notice, retry);
      moveFocus?.(retry);
    } finally {
      loading = false;
    }
  };
  await loadMore();
  while (after && list.childElementCount < depth) {
    const prior: string = after;
    await loadMore();
    if (!context.live() || after === prior) break;
  }
  more.querySelector("button")?.removeAttribute("disabled");
}
/** The reader's own public and private choices about an identity, or null. */
async function ownChoices(
  app: App,
  identity: string,
  response: IdentityResponse | null,
): Promise<HTMLElement | null> {
  const overlay = await app.store.overlay().catch(() => null);
  const trust = await app.own.trust({
    hints: response
      ? [identity, response.successor]
          .filter((key) => key !== null)
          .map((key) => [key, response.actor] as const)
      : [],
  });
  // A public rule for another key of this person is a choice about them too.
  const person = response?.actor ?? trust?.actors.get(identity);
  const own = (trust?.rows ?? []).filter(
    (row) =>
      (row.value === "heed" || row.value === "shun") &&
      (row.person === person ||
        row.heads.some((head) => head.subject === identity)),
  );
  const privateRules = (overlay?.trust ?? []).filter(
    (r) => r.subject === identity && r.value !== "clear",
  );
  // A private rule is the reader's own when its issuer is the reader's key
  // or a key that the ranking inputs connect to it by a handover. Other
  // saved rules do not apply.
  const continuity = app.ranker?.continuity ?? null;
  const actor = (key: string) => continuity?.actors[key] ?? key;
  const reader = app.session.identity;
  const ownRule = (issuer: string) =>
    Boolean(
      reader &&
      /^ed25519:[0-9a-f]{64}$/.test(issuer) &&
      actor(issuer) === actor(reader),
    );
  const blocks = (overlay?.blocked ?? []).filter(
    (b) => b.identity === identity,
  );
  if (!own.length && !privateRules.length && !blocks.length) return null;
  const parts: string[] = [];
  for (const row of own)
    parts.push(
      `${row.value === "heed" ? "Trusted" : "Ignored"} publicly for ${describeScope(row.scope)}`,
    );
  const others: string[] = [];
  const noIssuer: string[] = [];
  for (const rule of privateRules)
    (ownRule(rule.issuer)
      ? parts
      : /^ed25519:[0-9a-f]{64}$/.test(rule.issuer)
        ? others
        : noIssuer
    ).push(
      `${rule.value === "heed" ? "Trusted" : "Ignored"} privately for ${describeScope(rule.scope)}`,
    );
  for (const block of blocks)
    parts.push(`Ignored privately for ${describeScope(block.scope)}`);
  const sentences: string[] = [];
  if (parts.length) sentences.push(`Your choices: ${parts.join("; ")}.`);
  if (others.length)
    sentences.push(
      `Private rules saved under another key: ${others.join("; ")}. They apply only when you have a key and the ranking inputs connect it to that key.`,
    );
  if (noIssuer.length)
    sentences.push(
      `Private rules with no valid issuer: ${noIssuer.join("; ")}. They do not apply. Remove them on the Trust page.`,
    );
  const status = el("p", { class: "small" });
  status.append(
    text(`${sentences.join(" ")} `),
    link("Manage on the Trust page", routes.trust, { class: "touch-link" }),
  );
  return status;
}
function activityRow(
  item: import("../model/types.ts").ActivityItem,
  issuer: string,
  labels: Map<string, string>,
): HTMLElement {
  const li = el("li", { class: "row", style: "padding:8px 0", tabindex: "-1", "data-key": item.id });
  const action = item.action;
  const node = el("span", { class: "t" });
  const kind = action.kind;
  if (kind === "definition.publish")
    node.append(
      text(
        (action.parents as string[])?.length
          ? "Revised a definition: "
          : "Added a definition: ",
      ),
      link(item.id, routes.definition(item.id), { class: "fingerprint" }),
    );
  else if (kind === "rafsi.publish")
    node.append(
      text("Claimed a rafsi: "),
      link(item.id, routes.definition(item.id), { class: "fingerprint" }),
    );
  else if (kind === "judgment.set") {
    const value = String(action.value);
    const target = String(action.target);
    const { subject, href, descriptor } = judgmentSubject(action);
    const name = target.startsWith("jvr1:") ? labels.get(item.id) ?? subject : subject;
    const targetLink = href ? link(name, href, { class: "fingerprint" }) : text(name);
    if (descriptor || target.startsWith("jve1:"))
      void loadRecord(descriptor?.base ?? target)
        .then((record) => {
          const spelling = (record.body as { word?: { spelling?: string } } | null)?.word?.spelling;
          // The row may have left the page while the record loaded.
          if (spelling && targetLink.isConnected) targetLink.textContent = descriptor
            ? `${descriptor.conversion} ${spelling} (place conversion)` : spelling;
        })
        .catch(() => {});
    node.append(
      text(
        value === "bless"
          ? "Endorsed "
          : value === "curse"
            ? "Opposed "
            : "Cleared a judgment on ",
      ),
      targetLink,
    );
  } else if (kind === "trust.set") {
    const value = String(action.value);
    node.append(
      text(
        value === "heed"
          ? "Trusts "
          : value === "shun"
            ? "Ignores "
            : "Cleared trust for ",
      ),
      identityLink(String(action.subject)),
      text(" publicly"),
    );
  } else if (kind === "identity.profile")
    node.append(text("Updated the public profile"));
  else if (
    kind === "report.set" &&
    (action.value === "report" || action.value === "clear")
  )
    node.append(
      text(
        action.value === "report"
          ? "Reported "
          : "Withdrew the report about ",
      ),
      identityLink(String(action.subject)),
      text(` for ${String(action.category)}`),
    );
  else
    node.append(
      ...(kind === "report.set"
        ? [link("Report record", routes.definition(item.id))]
        : [
            text(`${kind} `),
            link(item.id, routes.definition(item.id), {
              class: "fingerprint",
            }),
          ]),
    );
  if (item.interpretation !== "effective")
    node.append(text(` · ${item.interpretation}`, "meta"));
  li.append(node);
  if (item.seen)
    li.append(
      el("span", {
        class: "meta",
        title: `Receipt position ${item.seen} on this server`,
        text: `Receipt position ${item.seen.split(".").at(-1)} on ${item.seen.slice(0, item.seen.lastIndexOf(".")) || location.host}`,
      }),
    );
  append(
    li,
    cutoffNote({
      action,
      issuer,
      reasons: item.reasons,
      body: item.body_status,
      ignoredSafe: item.ignored_safe,
    }),
  );
  return li;
}
/** Names the parts of a biography that the plain text editor cannot keep. */

/** The format limits of an identity profile. */
const PROFILE_LIMITS = { name: 80, links: 8, nodes: 8192 };
/**
 * The public profile editor for the local key. A profile is a public signed
 * claim. The editor shows the format limits, checks every field before the
 * preview, and signs only from the preview.
 */
async function profileEditor(
  app: App,
  identity: string,
  current: ProfileBody | null,
  context: RenderContext,
  onSigned: () => void,
): Promise<HTMLElement> {
  const { richField } = await import("../components/rich-field.ts");
  const section = el("section", {
    id: "edit",
    class: "card",
    style: "margin-top:16px",
    "aria-labelledby": "edit-h",
  });
  section.append(
    el("h2", {
      id: "edit-h",
      class: "section",
      style: "margin-top:0",
      text: "Edit public profile",
    }),
    p(
      "A profile is a public signed claim from your key. Readers of every server that keeps your records see it. Earlier claims stay in history.",
      "small",
    ),
  );
  if (!app.session.storageAvailable) {
    section.append(
      p(
        "Browser storage is unavailable, so a profile cannot be signed or kept.",
        "notice",
      ),
    );
    return section;
  }
  const form = el("form");
  const name = field("Name", {
    value: current?.name ?? "",
    hint: `At most ${PROFILE_LIMITS.name} characters. Shown with your fingerprint, never instead of it.`,
    autocomplete: "off",
  });
  const bio = richField("Biography", {
    value: current?.bio ?? [],
    local: false,
    rows: 4,
    hint: "Use the controls to insert links and code. Enter starts a new paragraph.",
  });
  const originalBio = current?.bio ?? [];
  const links = field("Links", {
    multiline: true,
    rows: 3,
    value: (current?.links ?? []).join("\n"),
    hint: `One HTTPS address per line, at most ${PROFILE_LIMITS.links}.`,
  });
  const profileText = () => JSON.stringify([name.input.value, links.input.value, bio.input.value]);
  const initialText = profileText();
  let wasSaved = false;
  context.hasUnsavedChanges = () => section.isConnected && !approval.saved() && (wasSaved || profileText() !== initialText);
  showSignedAddress(links.input, (typed) =>
    typed
      .split("\n")
      .map((line) => signedAddress(line) ?? line)
      .join("\n"),
  );
  const problems = el("ul", {
    class: "notice small",
    style: "margin:8px 0;padding-left:20px",
    "aria-live": "polite",
  });
  problems.hidden = true;
  const previewBox = el("div", { "aria-live": "polite" });
  const submit = el("button", {
    type: "submit",
    class: "btn",
    text: "Preview the signed claim",
  });
  form.append(
    name.wrapper,
    bio.wrapper,
    links.wrapper,
    problems,
    el("div", { class: "actions" }, submit),
  );
  const approval = createApproval(() => app.session.identity);
  const changed = el("p", {
    class: "notice",
    text: "Changed. Preview again.",
  });
  changed.hidden = true;
  section.append(form, changed, previewBox);
  // Any edit ends the preview, including one that restores the old text.
  const dropPreview = () => {
    const showing = previewBox.childElementCount > 0 || !changed.hidden;
    approval.advance();
    approval.cancel();
    previewBox.replaceChildren();
    section.inert = false;
    changed.hidden = !showing;
  };
  form.addEventListener("input", dropPreview);
  /** Builds the body, or lists every problem. */
  const build = (): { body: ProfileBody | null; errors: string[] } => {
    const errors: string[] = [];
    const nameValue = authorText(name.input.value);
    if (nameValue && !hasVisibleText(nameValue))
      errors.push("Enter a visible name or leave the name empty.");
    if ([...nameValue].length > PROFILE_LIMITS.name)
      errors.push(
        `The name has ${[...nameValue].length} characters. The limit is ${PROFILE_LIMITS.name}.`,
      );
    const biography = bio.input.value;
    const unchangedBio =
      JSON.stringify(biography) === JSON.stringify(originalBio);
    const bioRich = unchangedBio || richHasContent(biography) ? biography : [];
    const nodes = countNodes(bioRich);
    if (nodes > PROFILE_LIMITS.nodes)
      errors.push(
        `The biography has ${nodes} text parts. The limit is ${PROFILE_LIMITS.nodes}.`,
      );
    const linkValues = links.input.value
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (linkValues.length > PROFILE_LIMITS.links)
      errors.push(
        `There are ${linkValues.length} links. The limit is ${PROFILE_LIMITS.links}.`,
      );
    for (const value of linkValues)
      if (signedAddress(value) === null)
        errors.push(
          `"${value}" is not an absolute HTTPS address. ${ADDRESS_RULE}`,
        );
    if (errors.length) return { body: null, errors };
    const body = {
      name: nameValue,
      bio: signedAddresses(bioRich),
      links: linkValues.map((value) => signedAddress(value)!),
    };
    const problem = recordProblem(
      { kind: "identity.profile" },
      body,
      "biography",
    );
    return problem ? { body: null, errors: [problem] } : { body, errors };
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!previewAgain(app, approval)) return;
    changed.hidden = true;
    previewBox.replaceChildren();
    const { body, errors } = build();
    problems.replaceChildren(...errors.map((e) => el("li", { text: e })));
    problems.hidden = !errors.length;
    if (!body) return;
    // Another tab can hand the key over while this form is open.
    const key = app.session.identity ?? identity;
    const preview = el("div", {
      class: "card",
      style: "margin-top:12px",
      role: "region",
      "aria-label": "Profile preview",
    });
    const line = el("p", { style: "margin-top:8px" });
    if (body.bio.length)
      line.append(
        renderRichText(body.bio, { placeHref: null, paragraph: "span" }),
      );
    for (const url of body.links)
      line.append(
        text(line.childElementCount ? " · " : ""),
        link(url, url, {
          class: "touch-link",
          rel: "noopener noreferrer",
          target: "_blank",
        }),
      );
    preview.append(
      el("h3", { class: "section", style: "margin-top:0", text: "Preview" }),
      el(
        "p",
        {},
        el(
          "strong",
          {},
          el("bdi", { text: body.name || shortIdentity(key) }),
        ),
        text(` · ${fingerprintText(key)}`, "fingerprint"),
      ),
      line,
      signedAddressList(body.bio) ?? "",
      p(
        "This is a public signed claim with retained history. Signing replaces your current profile for readers. It does not remove earlier claims. The name never establishes authority. The fingerprint does.",
        "meta",
      ),
      cc0Notice(),
    );
    const sign = button(
      "Sign and publish the profile",
      async () => {
        await signingTurn({
          app,
          approval,
          facts: () => ({
            live: section.isConnected,
            ready: true,
            approved: preview.isConnected,
            key,
          }),
          outdated() {
            dropPreview();
            submit.focus();
          },
          inert: section,
          button: sign,
          description: "Publishing your profile",
          records: [{ action: { kind: "identity.profile" }, body }],
          success: "The profile is signed and published.",
          saved:
            "The profile is signed and saved here. Delivery is not finished. See Not delivered.",
          committed: () => { wasSaved = true; forgetProfile(key); },
          after: () => {
            if (section.isConnected) onSigned();
          },
        });
      },
      { ...onePress, class: "btn btn-primary" },
    );
    preview.append(el("div", { class: "actions" }, sign));
    previewBox.append(preview);
  });
  return section;
}
async function reportDialog(
  app: App,
  context: RenderContext,
  subject: string,
  name: string | null,
  opener: HTMLElement,
) {
  const { richField } = await import("../components/rich-field.ts");
  if (!context.live() || !opener.isConnected) return;
  const dialog = el("dialog", {
    class: "sheet",
    "aria-labelledby": "report-title",
    "aria-describedby": "report-person",
  });
  const categories = [
    ["key-compromise", "Key compromise"],
    ["fabricated-identities", "Fabricated identities"],
    ["spam-flooding", "Spam flooding"],
    ["impersonation", "Impersonation"],
    ["other", "Other"],
  ];
  const form = el("form", { method: "dialog" });
  const category = el("select", {
    class: "field",
    id: "report-category",
    required: "true",
  });
  for (const [value, label] of categories)
    category.append(el("option", { value, text: label }));
  const reason = richField("Explanation", { value: [], local: false, rows: 4 });
  const reasonError = el("p", {
    id: "report-reason-error",
    class: "notice",
    role: "alert",
    text: "Write an explanation before the preview. A report needs one.",
  });
  reasonError.hidden = true;
  // While the alert shows, the field's description includes it, so a
  // screen reader also hears the reason on the field.
  const reasonHint = reason.input.getAttribute("aria-describedby");
  const describeReason = (withError: boolean) => {
    const ids = [reasonHint, withError ? reasonError.id : null].filter(Boolean);
    if (ids.length)
      reason.input.setAttribute("aria-describedby", ids.join(" "));
    else reason.input.removeAttribute("aria-describedby");
  };
  const submit = el("button", {
    type: "submit",
    class: "btn btn-primary",
    text: "Preview the public report",
  });
  // The editor and the preview share the dialog. Only one of them shows.
  const title = el("h2", { id: "report-title" });
  const editing = el("div");
  const previewing = el("div");
  const problem = el("p", { class: "notice", role: "alert" });
  const say = (message: string) => {
    problem.textContent = message;
    problem.hidden = !message;
  };
  const approval = createApproval(() => app.session.identity);
  const show = (preview: HTMLElement[] = []) => {
    approval.advance();
    approval.cancel();
    say("");
    previewing.replaceChildren(...preview);
    previewing.hidden = !preview.length;
    editing.hidden = !previewing.hidden;
    title.textContent = previewing.hidden
      ? "Report identity abuse"
      : "Preview the public report";
  };
  const done = new AbortController();
  const { signal } = done;
  const close = () => {
    done.abort();
    setLeaveQuestion(null);
    dialog.close();
  };
  context.signal.addEventListener("abort", close, { signal });
  const hasText = () => richHasContent(reason.input.value);
  let asking: Promise<boolean> | undefined;
  /** Ends an attempt, and asks before a text goes away. */
  const mayGo = async () => {
    // A signature can be on its way into this browser. Its save then answers.
    if (!approval.frozen()) approval.cancel();
    if (!hasText()) return true;
    asking ??= confirmSheet(done, {
      title: "Discard this report?",
      lines: ["Nothing was signed. The text is only in this window."],
      confirm: "Discard report",
      cancel: "Keep editing",
      fallbackFocus: opener,
    }).finally(() => (asking = undefined));
    return (await asking) || signal.aborted;
  };
  setLeaveQuestion(mayGo);
  window.addEventListener(
    "beforeunload",
    (event) => {
      if (!hasText()) return;
      event.preventDefault();
      event.returnValue = "";
    },
    { signal },
  );
  const leave = async () => {
    if (!approval.frozen() && (await mayGo())) close();
  };
  const cancelButton = () =>
    button("Cancel", leave, { class: "btn btn-quiet" });
  editing.append(
    p(
      "A report is a public signed allegation about a key. Linguistic disagreement is not abuse. Use Oppose on the definition instead.",
      "small",
    ),
    el(
      "div",
      { class: "field-group" },
      el("label", {
        for: "report-category",
        class: "field-label",
        text: "Category",
      }),
      category,
    ),
    reason.wrapper,
    reasonError,
    el("div", { class: "actions" }, submit, cancelButton()),
  );
  const person = el(
    "p",
    { id: "report-person", class: "small" },
    text("About "),
    el("bdi", { text: name ?? shortIdentity(subject) }),
    text(` · ${fingerprintText(subject)}`, "fingerprint"),
  );
  form.append(title, person, editing, previewing, problem);
  show();
  reason.input.addEventListener("input", () => {
    if (reasonError.hidden || !richHasVisibleText(reason.input.value)) return;
    reasonError.hidden = true;
    reason.input.removeAttribute("aria-invalid");
    describeReason(false);
  });
  const edit = () => {
    show();
    reason.input.focus();
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    say("");
    const explanation = reason.input.value;
    if (!richHasVisibleText(explanation)) {
      // The preview needs an explanation. Say so beside the field.
      reasonError.hidden = false;
      reason.input.setAttribute("aria-invalid", "true");
      describeReason(true);
      reason.input.focus();
      return;
    }
    const action = {
      kind: "report.set",
      subject,
      category: category.value,
      value: "report",
    };
    const body = { text: signedAddresses(explanation) };
    const refused = recordProblem(action, body, "explanation");
    if (refused) {
      say(refused);
      return;
    }
    const key = app.session.identity;
    const preview = el(
      "div",
      { class: "stack small", style: "margin-top:12px" },
      p(
        `Public report about ${fingerprintText(subject)}: ${categories.find(([v]) => v === category.value)?.[1]}.`,
      ),
      renderRichText(body.text, { placeHref: null }),
      signedAddressList(body) ?? "",
      p(
        "Signed with your key. It does not ban anyone. It stays in history after a later clear.",
      ),
      cc0Notice(),
    );
    const sign = button(
      "Sign and publish the report",
      () => {
        say("");
        return signingTurn({
          app,
          approval,
          facts: () => ({
            live: dialog.open,
            ready: true,
            approved: !previewing.hidden,
            key,
          }),
          outdated: edit,
          inert: dialog,
          button: sign,
          description: `Reporting ${shortIdentity(subject)}`,
          records: [{ action, body }],
          success: "The report is signed and published as an allegation.",
          saved:
            "The report is signed and saved here as an allegation. Delivery is not finished. See Not delivered.",
          tell: (message, failed) =>
            say(failed ? `Report not saved. Try again. ${message}` : message),
          committed: close,
        });
      },
      { ...onePress, class: "btn btn-warn" },
    );
    show([
      preview,
      el(
        "div",
        { class: "actions", style: "margin-top:12px" },
        sign,
        button("Edit report", edit, { class: "btn" }),
        cancelButton(),
      ),
    ]);
    sign.focus();
  });
  dialog.addEventListener("cancel", (event) => {
    if (!event.cancelable) return;
    event.preventDefault();
    void leave();
  });
  dialog.addEventListener("close", () => {
    // After several Escape presses in a row, a browser closes the dialog
    // without a cancel event that a page can stop.
    if (!signal.aborted) {
      dialog.showModal();
      void leave();
      return;
    }
    dialog.remove();
    opener.focus();
  });
  dialog.append(form);
  document.body.append(dialog);
  dialog.showModal();
}
