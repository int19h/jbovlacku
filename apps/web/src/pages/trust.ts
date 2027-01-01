/** Trust: the active view, public decisions, private overrides, and the site view detail. */
import { onePress } from "../lib/double-press.ts";
import { el, p, link, text, button, describe, disclosure } from "../lib/dom.ts";
import { fractionText, plural } from "../lib/format.ts";
import {
  navigate,
  routes,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App, TrustView } from "../app/context.ts";
import { getManifest, getPreferredView, loadRecord } from "../data/api.ts";
import { loadSiteView } from "../data/view.ts";
import { eventId, type TrustScope, type ViewBody } from "../model/types.ts";
import { identityLink } from "../components/attribution.ts";
import {
  savedDate,
  savedIdentityLink,
  savedName,
} from "../components/saved-name.ts";
import { scopeKey, undoTrust, type TrustRow } from "../data/history.ts";
import { onDisconnect } from "../lib/lifetime.ts";
import { actsOn, clear, redraw } from "../lib/redraw.ts";
import { renderRichText } from "../model/richtext.ts";
import { describeScope } from "../components/trustpanel.ts";
import { scopeError } from "../data/scope.ts";
import { describeProfile } from "../model/profiles.ts";
import type { BlockedEntry, PrivateTrust } from "../data/store.ts";

export { loadSiteView };
export async function trustPage(
  _route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  context.title("Trust");
  main.className = "";
  const heading = el("h1", { class: "page", text: "Trust", tabindex: "-1" });
  main.append(
    heading,
    p("Whose judgments order the definitions you see.", "muted"),
  );
  const prefs = app.session.preferences;
  const seg = el("div", {
    class: "seg",
    role: "radiogroup",
    "aria-label": "Active view",
  });
  let modeRequest = 0;
  for (const [value, label] of [
    ["personal", "Mine: site view + my choices"],
    ["site", "Site view only"],
  ] as const) {
    const input = el("input", { type: "radio", name: "view-mode", value });
    input.checked = prefs.viewMode === value;
    const wrapper = el(
      "label",
      { class: input.checked ? "on" : "" },
      input,
      text(label),
    );
    input.addEventListener("change", async () => {
      const request = ++modeRequest;
      try {
        await app.session.setPreferences({ viewMode: value });
      } catch {}
      if (!context.live() || request !== modeRequest) return;
      const saved = app.session.preferences.viewMode;
      for (const radio of seg.querySelectorAll("input"))
        radio.checked = radio.value === saved;
      for (const l of seg.querySelectorAll("label"))
        l.classList.toggle("on", l.querySelector("input")!.checked);
    });
    seg.append(wrapper);
  }
  main.append(
    el(
      "fieldset",
      { style: "border:0;margin:14px 0 0;padding:0" },
      el("legend", { class: "sr", text: "Active view" }),
      seg,
    ),
  );
  // The reader's rules. Only this part of the page is drawn again, so the
  // reader keeps the rest of the page as it is.
  const rules = el("div");
  let shown: TrustView | null = null;
  let draws = 0;
  // One read of the public choices and one load of the view serve the page.
  // Each can send requests, so Remove of a private row and the Make public
  // preview do not start another one. That request would reveal that a private
  // row exists.
  let read = app.own.trust({ ask: true });
  let view: ReturnType<typeof loadSiteView> | undefined;
  const loadView = () => (view ??= loadSiteView(
    context.signal, context.restoringHistory ? undefined : context.update?.manifest,
  ));
  /** The loaded view, or why the page does not have the view in use. */
  const viewInUse = async (): ReturnType<typeof loadSiteView> => {
    const view: Awaited<ReturnType<typeof loadSiteView>> =
      await loadView().catch((error) => ({
        id: "",
        body: null,
        error: describe(error),
      }));
    // Another tab can choose another view at any time, also during the load.
    const changed =
      view.id && (getPreferredView() ?? view.selected) !== view.id;
    if (view.body && !changed) return view;
    const failure = view.error ?? "The site view body is unavailable.";
    return {
      id: view.id,
      body: null,
      error: changed
        ? "You chose another signed view after this page opened. Open the Trust page again to read the rule."
        : `${failure.replace(/[^.]$/, "$&.")} Open the Trust page again to retry.`,
    };
  };
  const draw = async () => {
    const current = ++draws;
    const own = await read;
    const nodes = await ruleLists(app, own, {
      shown: () => shown,
      update: () => void draw(),
      makePublic: (...choice) => makePublic(app, context, viewInUse, ...choice),
    });
    if (!context.live() || current !== draws) return;
    shown = own;
    redraw(rules, nodes, undefined, () => context.live() && current === draws, heading);
  };
  const readAgain = () => {
    if (shown && shown.history.identity !== app.session.identity)
      clear(rules, rules.querySelectorAll(".public-rule, button"));
    read = app.own.trust({ ask: true });
    void draw();
  };
  main.append(explanation(), rules);
  onDisconnect(
    rules,
    app.own.subscribe(({ privateOnly }) => privateOnly ? void draw() : readAgain()),
    context.signal,
  );
  await draw();
  if (!context.live()) return;
  await siteView(app, context, loadView());
}
/** What a private row makes public, with the person as the row shows them. */
type PrivateChoice = [
  person: Node,
  subject: string,
  scope: TrustScope,
  value: "heed" | "shun",
];
/**
 * The notices and the lists of the reader's public and private rules. A row
 * that a later draw keeps acts on the view that `shown` returns.
 */
async function ruleLists(
  app: App,
  own: TrustView | null,
  {
    shown,
    update,
    makePublic,
  }: {
    shown: () => TrustView | null;
    update: () => void;
    makePublic: (...choice: PrivateChoice) => void;
  },
): Promise<Node[]> {
  const nodes: Node[] = [];
  const overlay = await app.store.overlay().catch(() => null);
  const continuity = app.ranker?.continuity ?? null;
  const actor = (key: string) => continuity?.actors[key] ?? key;
  if (continuity && overlay?.trust.some((rule) => rule.value !== "clear"))
    nodes.push(
      p(
        `Private rule labels use the ranking inputs of snapshot ${continuity.snapshot} and view ${continuity.view}.`,
        "meta",
      ),
    );
  if (own && !own.complete)
    nodes.push(
      p(
        own.history.complete
          ? "This list comes from the history saved in this browser. The server did not confirm it."
          : "Your history was not read completely. Some of your public choices can be missing from this list.",
        "notice",
      ),
    );
  if (
    overlay?.blocked.length ||
    overlay?.trust.some((rule) => rule.value !== "clear")
  )
    nodes.push(
      p(
        "A private row shows the name that this browser saved with your choice, or the fingerprint when it saved none. The browser does not ask the server for the current name, because that request reveals your choice. Open the person's page to see the current name.",
        "meta",
      ),
    );
  const trusted: Node[] = [];
  const ignored: Node[] = [];
  const conflicted: Node[] = [];
  const inactive: Node[] = [];
  // The public rows of a view that is on screen stay, with their names. So a
  // draw after Remove of a private row does not ask for the names again.
  const onScreen = own === shown();
  const undoPublic = (drawn: TrustRow, subjects: string[]) => {
    const undo = button(
      "Undo",
      async () => {
        const identity = shown()?.history.identity;
        if (undo.hasAttribute("aria-disabled")) return;
        undo.setAttribute("aria-disabled", "true");
        try {
          await app.session.requireUnlocked(
            `Clearing public trust for ${subjects.map((subject) => subject.slice(8, 16)).join(" and ")}`,
            async () => {
              if (!(await app.session.firstSignatureDisclosure())) return;
              if (identity !== app.session.identity) return;
              const view = shown()!;
              const row = view.rows.find(
                (row) => headIds(row).join() === headIds(drawn).join(),
              );
              const result = await app.signer.publish(
                undoTrust(row ?? drawn, view),
              );
              const { publicClearOutcome } =
                await import("../components/trustpanel.ts");
              app.announce(publicClearOutcome(result));
            },
            { key: identity },
          );
        } catch (error) {
          app.announce(describe(error));
        } finally {
          undo.removeAttribute("aria-disabled");
        }
      },
      { ...onePress, class: "btn btn-quiet" },
    );
    return actsOn(undo, headIds(drawn));
  };
  for (const row of own?.rows ?? []) {
    if (row.value === "clear") continue;
    // The reader signed these keys. More than one is possible in a conflict.
    const subjects = [...new Set(row.heads.map((head) => head.subject))];
    const values = row.heads.map((head) => head.value);
    const people = subjects.flatMap((subject, index) => [
      ...(index ? [text(", ")] : []),
      identityLink(subject, null, { resolve: !onScreen, keepName: onScreen }),
    ]);
    const state = row.conflicted
      ? ` · your devices disagree. Values: ${values.join(", ")}. ${values.includes("shun") ? "Under simple-routes-shun-v1, a conflict that contains shun refuses this issuer route. " : ""}State the value again to resolve it.`
      : "";
    const node = actsOn(el("div", { class: "row public-rule" }), [
      "public",
      row.person,
      scopeKey(row.scope),
    ]);
    node.append(
      el("span", { class: "k", text: row.conflicted ? "conflict" : "public" }),
      el(
        "span",
        { class: "t" },
        el(
          "span",
          {},
          ...people,
          text(` ${describeScope(row.scope)}${state}`, "meta"),
        ),
      ),
      undoPublic(row, subjects),
    );
    (row.conflicted
      ? conflicted
      : row.value === "heed"
        ? trusted
        : ignored
    ).push(node);
  }
  for (const rule of overlay?.trust ?? []) {
    if (rule.value === "clear") continue;
    const invalid = scopeError(rule.scope);
    const sameActor = Boolean(
      app.session.identity &&
      actor(rule.issuer) === actor(app.session.identity),
    );
    const ineffective =
      !/^ed25519:[0-9a-f]{64}$/.test(rule.issuer) || !sameActor;
    const effect = ineffective
      ? !/^ed25519:[0-9a-f]{64}$/.test(rule.issuer)
        ? "This rule has no valid issuer. Remove it or save a rule with your current key."
        : continuity
          ? "This rule does not apply. The ranking inputs of that snapshot do not connect its issuer to your key."
          : "This browser holds no ranking inputs now. This rule applies only when the inputs connect its issuer to your key. Open a word in the personal view to see it."
      : "";
    const row = actsOn(el("div", { class: "row" }), [
      "private",
      rule.issuer,
      rule.subject,
      scopeKey(rule.scope),
    ]);
    const { person, saved } = privatePerson(app, rule.subject, rule);
    row.append(
      el("span", { class: "k", text: invalid ? "invalid" : "private" }),
      el(
        "span",
        { class: "t" },
        el(
          "span",
          {},
          person,
          text(
            `${saved} ${describeScope(rule.scope)}${rule.weight ? ` · weight ${fractionText(rule.weight)}` : ""}${invalid ? ` · Invalid saved scope. ${invalid} Remove this rule to repair the personal view.` : effect ? ` · ${effect}` : ""}`,
            "meta",
          ),
        ),
      ),
      button(
        "Make public",
        () =>
          makePublic(
            person.cloneNode(true),
            rule.subject,
            rule.scope,
            rule.value === "heed" ? "heed" : "shun",
          ),
        { ...onePress, class: "btn btn-quiet" },
      ),
      button(
        "Remove",
        async () => {
          try {
            await app.store.updateOverlay((current) => {
              current.trust = current.trust.filter(
                (r) =>
                  !(
                    r.issuer === rule.issuer &&
                    r.subject === rule.subject &&
                    scopeKey(r.scope) === scopeKey(rule.scope)
                  ),
              );
            });
            update();
          } catch (error) {
            app.announce(describe(error));
          }
        },
        { class: "btn btn-quiet" },
      ),
    );
    buttonsActOn(row, rule);
    (invalid || ineffective
      ? inactive
      : rule.value === "heed"
        ? trusted
        : ignored
    ).push(row);
  }
  for (const blocked of overlay?.blocked ?? []) {
    const row = actsOn(el("div", { class: "row" }), [
      "block",
      blocked.identity,
      scopeKey(blocked.scope),
    ]);
    const { person, saved } = privatePerson(app, blocked.identity, blocked);
    row.append(
      el("span", { class: "k", text: "private" }),
      el(
        "span",
        { class: "t" },
        el(
          "span",
          {},
          person,
          text(
            `${saved} ${describeScope(blocked.scope)} · also blocks trust that passes through them`,
            "meta",
          ),
        ),
        blocked.reason ? el("small", { text: blocked.reason }) : null,
      ),
      button(
        "Make public",
        () =>
          makePublic(
            person.cloneNode(true),
            blocked.identity,
            blocked.scope,
            "shun",
          ),
        { ...onePress, class: "btn btn-quiet" },
      ),
      button(
        "Remove",
        async () => {
          try {
            await app.store.updateOverlay((current) => {
              current.blocked = current.blocked.filter(
                (b) =>
                  !(
                    b.identity === blocked.identity &&
                    scopeKey(b.scope) === scopeKey(blocked.scope)
                  ),
              );
            });
            update();
          } catch (error) {
            app.announce(describe(error));
          }
        },
        { class: "btn btn-quiet" },
      ),
    );
    buttonsActOn(row, blocked);
    const invalid = scopeError(blocked.scope);
    if (invalid)
      row.append(
        p(
          `Invalid saved scope. ${invalid} Remove this block to repair the personal view.`,
          "notice",
        ),
      );
    (invalid ? inactive : ignored).push(row);
  }
  /** The text of an empty list. Only a confirmed read proves that it is empty. */
  const nobody = (confirmed: string) =>
    !app.session.identity || own?.complete
      ? confirmed
      : own?.history.complete
        ? "Nobody in the history saved in this browser."
        : "Your public choices are unknown because your history could not be read.";
  if (!trusted.length)
    trusted.push(
      app.session.identity
        ? p(
            nobody(
              "Nobody yet. Open an identity page and choose Trust their judgments.",
            ),
            "small",
          )
        : el(
            "p",
            { class: "notice" },
            text("Private trust needs a key. "),
            link("Create or restore your key", routes.localIdentity),
          ),
    );
  if (!ignored.length) ignored.push(p(nobody("Nobody."), "small"));
  const heading = (title: string) =>
    el("h2", { class: "section", text: title });
  // The rows are siblings of the headings, so a row can change its section
  // and stay in the document.
  nodes.push(
    heading("People I trust"),
    ...trusted,
    heading("People I ignore"),
    ...ignored,
    p(
      "Public choices are signed and stay in history after you undo them. Ignoring someone is not an accusation.",
      "meta",
    ),
  );
  if (conflicted.length)
    nodes.push(heading("Conflicting public choices"), ...conflicted);
  if (inactive.length)
    nodes.push(heading("Private rules that need attention"), ...inactive);
  return nodes;
}
const headIds = (row: TrustRow) => row.heads.map((head) => head.id);
/**
 * The person of a private row, and the text after the name. The link means its
 * address only, so a new saved name changes the text of the same link.
 */
function privatePerson(
  app: App,
  identity: string,
  entry: PrivateTrust | BlockedEntry,
) {
  const self = app.session.identity ?? null;
  const name = identity === self ? null : savedName(entry);
  return {
    person: savedIdentityLink(identity, self, name),
    saved: name ? ` name saved ${savedDate(name)} ·` : "",
  };
}
/**
 * A private row is about a person and a scope. Its buttons act on everything
 * in the saved `choice` except the name.
 */
function buttonsActOn(row: Element, choice: PrivateTrust | BlockedEntry) {
  const { saved_name: _, ...meaning } = choice;
  for (const node of row.querySelectorAll("button"))
    actsOn(node, [node.textContent, meaning]);
}
/** The signed view in use, with its roots, settings and history. */
async function siteView(
  app: App,
  context: RenderContext,
  loaded: ReturnType<typeof loadSiteView>,
) {
  const { main } = context;
  const prefs = app.session.preferences;
  // Site view.
  main.append(el("h2", { class: "section", text: "Site view" }));
  const view = await loaded;
  if (!context.live()) return;
  main.append(viewChooser(app, view.id, Boolean(view.body), context));
  if (!view.body) {
    main.append(
      p(view.error ?? "The site view body is unavailable.", "notice"),
    );
    if (view.id) main.append(p(`View event ${view.id}`, "fingerprint"));
    if (view.selected) main.append(p(`Server's selected view: ${view.selected}`, "fingerprint"));
    return;
  }
  const body = view.body;
  if (view.issuer) {
    const publisher = identityLink(view.issuer);
    publisher.classList.add("touch-link");
    main.append(el("p", { class: "small" }, text("Published by "), publisher));
  }
  const profile = describeProfile(body.calculation);
  main.append(
    p(
      `${body.name}. ${prefs.view ? "Chosen by you by its event ID." : "Selected by this server."} Trust starts from these roots and spreads to the people they trust.`,
      "small",
    ),
    p(
      profile.known
        ? `Calculation profile ${body.calculation}: ${profile.shunRule}`
        : `Calculation profile ${body.calculation}: ${profile.shunRule} Scores under this view are unavailable in this client.`,
      "small",
    ),
  );
  if (body.description.length)
    main.append(
      renderRichText(body.description, { placeHref: null, className: "small" }),
    );
  const roots = el("p", { class: "trust-roots" });
  if (!body.roots.length)
    roots.append(
      text(
        "No roots. Every score in this view is zero until the operator configures roots.",
        "small",
      ),
    );
  body.roots.forEach((root, index) => {
    if (index) roots.append(text(" · "));
    roots.append(
      identityLink(root.identity),
      text(` q=${fractionText(root.q)}`, "meta"),
    );
  });
  main.append(roots);
  main.append(
    disclosure("Settings and history", () => {
      const dl = el("dl", { class: "kv" });
      const row = (k: string, v: Node | string) =>
        dl.append(
          el(
            "div",
            {},
            el("dt", { text: k }),
            el("dd", {}, typeof v === "string" ? text(v) : v),
          ),
        );
      row(
        "Outward allowance (H)",
        `${fractionText(body.H)} · an outward multiplier, not a route depth limit`,
      );
      row("Passed on (alpha)", fractionText(body.alpha));
      row("Rafsi threshold", fractionText(body.rafsi_threshold));
      row("Work budget", String(body.work));
      row("Calculation", body.calculation);
      row(
        "Excluded",
        body.excluded.length
          ? el(
              "span",
              {},
              ...(body.excluded
                .flatMap((e, i) => [
                  i ? text(", ") : null,
                  identityLink(e.identity),
                  text(
                    ` (${plural(e.evidence.length, "evidence record")})`,
                    "meta",
                  ),
                ])
                .filter(Boolean) as Node[]),
            )
          : "none",
      );
      row(
        "Imports and selections",
        body.import_sets.length
          ? body.import_sets
              .map(
                (s) =>
                  `${s.source} by ${s.importer.slice(0, 16)}… selection ${s.selection.slice(0, 19)}…`,
              )
              .join("; ")
          : "none",
      );
      row("Account authority", body.account_authority ? "on" : "off");
      row(
        "Witnesses",
        body.account_witnesses.length
          ? el(
              "span",
              {},
              ...(body.account_witnesses
                .flatMap((w, i) => [i ? text(", ") : null, identityLink(w)])
                .filter(Boolean) as Node[]),
            )
          : "none",
      );
      row(
        "View event",
        link(view.id, routes.definition(view.id), {
          class: "fingerprint touch-link",
        }),
      );
      return [
        dl,
        p(
          "H and alpha are initial values for real-use tuning. Full transitivity remains part of the calculation.",
          "meta",
        ),
        p(
          "You can choose a signed view that this server offers by its exact event ID. That choice pins that version. Browsing the earlier versions of a view and following the later changes of another view need a view history endpoint that this server does not expose yet.",
          "meta",
        ),
      ];
    }),
  );
}
/** The closed explanation of the two views. */
function explanation() {
  return disclosure("How the two views work", () => [
    p(
      "The site view shows this server's scores for the signed view below. The personal view asks this server for the public ranking inputs of each word that you open. It ranks the word in this browser with your private choices. The server learns that you use the personal view. It never receives a private choice. It adds your identity as a root with allocation 1 only if its continuity group has no allocation or private root change. A zero allocation or removal also prevents that addition.",
      "small",
    ),
    p(
      "The personal view applies your own effective public shuns as local blocks, as the format specifies: the core resolves their scopes and identity continuity in the calculation's snapshot, so a narrower public heed or a public clear can lift such a block. A private Trust rule does not cancel that block. A private Ignore stays until you remove it, also after a public clear.",
      "small",
    ),
    p(
      "When the local ranking has no result, pages show unavailable scores and never show site scores in their place.",
      "small",
    ),
    p(
      "A private Ignore or a personal block removes that person and every route through them in your view only. A public shun is a signed declaration. Its effect on routes follows the calculation profile of the signed view, shown below, and it does not remove every influence of that person in every reader's view.",
      "small",
    ),
  ]);
}

async function makePublic(
  app: App,
  context: RenderContext,
  viewInUse: () => ReturnType<typeof loadSiteView>,
  ...[person, subject, scope, value]: PrivateChoice
) {
  const key = app.session.identity;
  const { confirmPublicTrust, previewProfile, publicTrustOutcome } =
    await import("../components/trustpanel.ts");
  // The preview explains a shun under the profile of the signed view in use,
  // or says why the page does not have that view.
  const view = await viewInUse();
  if (!context.live()) return;
  const ok = await confirmPublicTrust(
    app,
    subject,
    scope,
    value,
    previewProfile(view),
    person,
  );
  if (!ok) return;
  await app.session.requireUnlocked(
    `Publishing ${value === "heed" ? "trust" : "ignore"} for ${subject.slice(8, 16)}`,
    async () => {
      if (!(await app.session.firstSignatureDisclosure())) return;
      try {
        const result = await app.signer.publish([
          { action: { kind: "trust.set", subject, scope, value }, body: null },
        ]);
        app.announce(publicTrustOutcome(result));
      } catch (error) {
        app.announce(describe(error));
      }
    },
    { key },
  );
}

/**
 * The reader can choose a signed view that this server offers.
 */
function viewChooser(
  app: App,
  current: string,
  available: boolean,
  context: RenderContext,
) {
  const box = el("div", { class: "card small", style: "margin:8px 0 12px" });
  const prefs = app.session.preferences;
  box.append(
    el(
      "p",
      {},
      text(available ? "Signed view in use: " : "Chosen signed view: "),
      el("span", { class: "fingerprint", text: current || "unknown" }),
    ),
    p(
      prefs.view
        ? "You chose this view by its event ID. The server's own selected view stays available."
        : "This is the server's selected view. You can enter the ID of a signed view that this server offers.",
      "meta",
    ),
  );
  const input = el("input", {
    class: "field",
    "aria-label": "Signed view event ID",
    placeholder: "jve1:…",
    style: "width:100%;max-width:40rem;",
    spellcheck: "false",
  });
  context.hasUnsavedChanges = () => input.value !== "";
  const status = el("p", { class: "meta", role: "status" });
  let viewRequest = 0;
  const apply = async () => {
    const request = ++viewRequest;
    const id = input.value.trim();
    if (!eventId(id)) {
      status.textContent =
        "Enter a view event ID of the form jve1: followed by 64 hex characters.";
      return;
    }
    status.textContent = "Checking the view…";
    try {
      const manifest = await getManifest({ signal: context.signal });
      if (manifest.served_views && !manifest.served_views.includes(id))
        throw new Error(`This server does not offer view ${id}.`);
      const record = await loadRecord<ViewBody>(id, manifest.snapshot, {
        signal: context.signal,
        readSnapshot: null,
      });
      if (record.envelope.header.action.kind !== "view.publish")
        throw new Error("That record is not a signed view.");
      if (!record.body)
        throw new Error(record.bodyError ?? "The view body is unavailable.");
      const profile = describeProfile(record.body.calculation);
      if (!context.live() || request !== viewRequest) return;
      await app.session.setPreferences({ view: id });
      if (!context.live() || request !== viewRequest) return;
      status.textContent = `Using "${record.body.name}" with calculation profile ${record.body.calculation}.${profile.known ? "" : " This client does not know that profile, so scores stay unavailable."}`;
      navigate(routes.trust, { replace: true, state: {} });
    } catch (error) {
      if (!context.live() || request !== viewRequest) return;
      status.textContent = `That view cannot be used: ${describe(error)}`;
    }
  };
  const actions = el(
    "div",
    { class: "actions", style: "margin-top:6px" },
    button("Use this view", apply, { class: "btn" }),
  );
  if (prefs.view)
    actions.append(
      button(
        "Back to the server's view",
        async () => {
          const request = ++viewRequest;
          try {
            await app.session.setPreferences({ view: null });
          } catch {
            return;
          }
          if (context.live() && request === viewRequest)
            navigate(routes.trust, { replace: true, state: {} });
        },
        { class: "btn btn-quiet" },
      ),
    );
  box.append(input, actions, status);
  return box;
}
