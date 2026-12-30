import { LENSISKU_NOTICE } from "../../../../../packages/core/src/lensisku-rights.ts";
import {
  importCitation, importRightsMessage, importsWithNotice, isLensiskuNotice,
} from "../../model/import-rights.ts";
import { kindLabel } from "../../model/types.ts";
import { detectWord } from "../../model/typed-headword.ts";
/**
 * Step 5: preview, known conflicts, the publication panel, and the signed
 * group. One immutable group comes from each reviewed revision. Conflict
 * lookups only inform the author and label their coverage. Once the group is
 * saved, the page binds to that group and offers delivery controls instead of
 * a second publication.
 */
import { authorSpelling } from "../../../../../packages/core/src/browser.ts";
import { signedAddressList } from "../../components/signed-addresses.ts";
import { createApproval, type ApprovalFacts } from "../../lib/approval.ts";
import { countNodes, renderRichText } from "../../model/richtext.ts";
import {
  el,
  inlineProse,
  p,
  text,
  link,
  button,
  describe,
  checkbox,
} from "../../lib/dom.ts";
import { fingerprintText, shortIdentity, shownValue } from "../../lib/format.ts";
import { actsOn, redraw } from "../../lib/redraw.ts";
import {
  navigate,
  navigationCount,
  routes,
  type RenderContext,
  type Route,
} from "../../app/router.ts";
import type { App } from "../../app/context.ts";
import { holdAttempt } from "../../app/signing-turn.ts";
import { draftToBody, type PreparedRafsiClaim } from "../../model/draft.ts";
import { cc0Notice } from "../../components/cc0-notice.ts";
import { uncounted } from "../../components/cutoff.ts";
import { INVALID_PACKAGE_MESSAGE } from "../../data/saved-package.ts";
import {
  savedInventory,
  savedPackages,
  inventoryCoverage,
  conflictReviewKey,
  currentRootConflicts,
  currentCompoundConflicts,
  isZeiCompound,
  lujvoConflictKey,
  rootConflictKey,
} from "../../model/builders.ts";
import { definitionBlock } from "../../components/definition.ts";
import { identityProfile, profileName } from "../../components/attribution.ts";
import { getWord, loadDefinition, selfPeer } from "../../data/api.ts";
import {
  PublicationConflictError,
  UnreadableDraftError,
  type OutboxItem,
  type PublicationRecord,
} from "../../data/store.ts";
import {
  announce,
  groupSummary,
  isDelivered,
} from "../../data/delivery-summary.ts";
import type { GroupItem, SignedGroup } from "../../app/actions.ts";
import type { Envelope, Formation } from "../../model/types.ts";
import {
  DRAFT_KEY,
  DraftOpenError,
  rowPath,
  DraftSaver,
  exportDraft,
  loadDraft,
  stepBar,
} from "./common.ts";

/** A prepared rafsi claim with the competing claims known locally. */
interface RequestedClaim extends PreparedRafsiClaim {
  competitors: { word: string; spelling: string }[];
}
export async function publishPage(
  _route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  context.title("Add a word: Publish");
  main.className = "surface-publish";
  const readFailure = () => {
    if (!context.live()) return;
    main.replaceChildren(
      el("h1", { class: "page", text: "Publish" }),
      p(
        "The browser could not read your saved work for this page, and nothing was changed.",
        "notice",
      ),
      button(
        "Retry reading",
        async () => {
          if (!context.live()) return;
          main.replaceChildren();
          await publishPage(_route, context, app);
          if (context.live() && document.activeElement === document.body) {
            const heading = main.querySelector("h1");
            if (heading) {
              heading.tabIndex = -1;
              heading.focus();
            }
          }
        },
        { class: "btn" },
      ),
    );
  };
  let draft;
  try {
    draft = await loadDraft(app, { signal: context.signal });
  } catch (error) {
    if (
      (error instanceof DraftOpenError &&
        error.reason instanceof UnreadableDraftError) ||
      new URLSearchParams(location.search).has("resume")
    )
      throw error;
    readFailure();
    return;
  }
  if (!context.live()) return;
  if (!draft) {
    // The commit removed the reviewed draft. A reload or a later failure lands here and finds the saved group.
    let last;
    try {
      last = app.session.storageAvailable
        ? await app.store.get<PublicationRecord>("drafts", "published:last")
        : undefined;
    } catch {
      readFailure();
      return;
    }
    if (!context.live()) return;
    if (!last) {
      navigate("/new/meaning", { replace: true });
      return;
    }
    main.append(
      el("h1", { class: "page", text: "Saved publication" }),
      p(
        "The reviewed draft was published and removed. This page reads its saved records and delivery state from this browser.",
        "small",
      ),
    );
    const outcome = el("div");
    main.append(outcome);
    savedPublicationView(app, outcome, context)(last.ids);
    return;
  }
  const saver = new DraftSaver(app, draft);
  main.append(stepBar(draft, 5));
  // A revision that another tab already committed shows its group, never a second Publish.
  let published;
  try {
    published = await app.store.get<PublicationRecord>(
      "drafts",
      `published:${draft.revision}`,
    );
  } catch {
    readFailure();
    return;
  }
  if (!context.live()) return;
  const parentId = draft.parents[0];
  const parent = parentId
    ? await loadDefinition(parentId, undefined, { signal: context.signal }).catch(() => null)
    : null;
  if (!context.live()) return;
  if (parentId && (!parent?.body || parent.envelope.header.action.kind !== "definition.publish")) {
    main.append(
      p("The signed parent could not be read. This revision waits until the parent is available.", "notice"),
      link("Try again", "/new/publish?review=1"),
    );
    return;
  }
  const parentOrigin = parent?.envelope.header.action.origin;
  const imported = parentOrigin === "import";
  const verifiedNotice = importsWithNotice(parent?.body ?? null, parentOrigin);
  const previewBody = () => {
    const rows = draft.sources.map((source, i) => ({ source, n: i + 1 }))
      .filter(({ source }) => !parent || !isLensiskuNotice(source));
    if (imported && !rows.some(({ source }) => source.event === parentId))
      rows.unshift({ source: importCitation(parentId), n: 0 });
    if (verifiedNotice) rows.push({ source: { ...LENSISKU_NOTICE }, n: 0 });
    const built = draftToBody({ ...draft, sources: rows.map((r) => r.source) });
    for (const pr of built.problems) {
      const n = pr.row && rows[Number(/^Source (\d+) label$/.exec(pr.row)?.[1]) - 1]?.n;
      if (n) Object.assign(pr, { row: `Source ${n} label`, message: `Complete source ${n} or remove it.` });
    }
    return built;
  };
  let { body, problems, wordId, claims: prepared } = previewBody();
  let blocking = problems.filter((pr) => pr.blocking);
  // The prepared claims come from the reviewed draft alone. No lookup removes
  // one, and a duplicate pair is already a blocking problem at its field.
  const claims: RequestedClaim[] = prepared.map((claim) => ({
    ...claim,
    competitors: [],
  }));
  const publishApproval = createApproval(() => app.session.identity);
  let reviewedGroup: GroupItem[] = [];
  let acknowledged = false;
  let rootAcknowledged = false;
  let componentsAcknowledged = false;
  let identity: string | undefined;
  const publishFacts = (): ApprovalFacts => ({
    live: context.live(),
    ready: Boolean(body && wordId && !blocking.length && app.session.identity),
    approved: acknowledged && rootAcknowledged && componentsAcknowledged,
    key: identity,
  });
  /** The immutable group of this reviewed revision: definition, its
   * endorsement, every prepared claim, and each pair endorsement. */
  const buildGroup = (): GroupItem[] => {
    if (!body || !wordId) return [];
    const group: GroupItem[] = [
      {
        action: {
          kind: "definition.publish",
          word: wordId,
          language: body.language,
          parents: [...draft.parents].sort(),
          origin: "native",
        },
        body,
      },
      {
        action: { kind: "judgment.set", target: "", value: "bless" },
        body: null,
        dependsOn: (ids) => ({ target: ids[0] }),
      },
    ];
    for (const claim of claims) {
      group.push({ action: claim.action, body: claim.body });
      group.push({
        action: { kind: "judgment.set", target: claim.pair, value: "bless" },
        body: null,
      });
    }
    return group;
  };
  const columns = el("div", { class: "two-col" });
  const left = el("section", {
    "aria-labelledby": "prev-h",
    class: "main-col",
    style: "flex:999 1 460px",
  });
  left.append(el("h1", { id: "prev-h", class: "sr", text: "Preview" }));
  const preview = el("div");
  const problemList = el("div", { style: "margin-top:10px" });
  left.append(preview, problemList);
  const refreshPreview = () => {
    ({ body, problems, wordId } = previewBody());
    blocking = problems.filter((pr) => pr.blocking);
    // One immutable group per reviewed revision. A change makes a new preview.
    reviewedGroup = buildGroup();
    publishApproval.advance();
    preview.replaceChildren();
    if (body) {
      const envelope: Envelope = {
        id: "jve1:" + "0".repeat(64),
        header: {
          version: 1,
          issuer: app.session.identity ?? "ed25519:" + "0".repeat(64),
          previous: [],
          nonce: "0".repeat(32),
          action: {
            kind: "definition.publish",
            word: wordId ?? "",
            language: body.language,
            parents: draft.parents,
            origin: "native",
          },
          content: null,
        },
        signature: "",
      };
      const card = el("div", { class: "card preview-card" });
      card.append(
        el(
          "div",
          {
            style:
              "display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 12px",
          },
          el("p", {
            class: "builder-form",
            lang: "jbo",
            text: body.word.spelling,
          }),
          text(
            `${kindLabel(body.classification.kind)}${body.classification.selmaho.length ? ` ${body.classification.selmaho.map(shownValue).join(", ")}` : ""} · ${body.language}`,
            "meta",
          ),
        ),
        definitionBlock(
          app,
          { envelope, body, rawBody: null, bodyError: null },
          {
            score: null,
            unavailable: true,
            preview: true,
            placeAnchorPrefix: "preview-place-",
          },
        ),
      );
      if (!app.session.identity) {
        const heading = card.querySelector("h2.sr");
        if (heading) heading.textContent = "Definition by your key";
        for (const anchor of card.querySelectorAll("a.identity-link"))
          anchor.replaceWith(document.createTextNode("your key"));
      }
      for (const parent of draft.parents)
        card.append(
          el(
            "p",
            { class: "meta" },
            text("Revises "),
            link(parent, routes.definition(parent), {
              class: "fingerprint touch-link",
            }),
            text(`. License: ${body.license.expression}, ${body.license.url}.`),
          ),
        );
      if (claims.length) {
        const claimsBox = el("section", {
          class: "preview-claims",
          "aria-label": "Rafsi claims",
          style: "margin-top:12px",
        });
        claimsBox.append(
          el("h3", { class: "section", style: "margin:0 0 6px", text: "Rafsi claims" }),
        );
        for (const claim of claims) {
          const row = el("div", {
            class: "small",
            style: "margin-bottom:8px",
          });
          row.append(
            el(
              "p",
              { style: "margin:0" },
              el("i", { lang: "jbo", text: claim.rafsi }),
              text(" of "),
              el("bdi", { lang: "jbo", text: claim.body.word.spelling }),
            ),
          );
          row.append(
            countNodes(claim.rationale)
              ? renderRichText(claim.rationale, {
                  language: body.language,
                  placeHref: null,
                })
              : p("No reason given", "meta"),
          );
          row.append(p("You also endorse this pair.", "meta"));
          claimsBox.append(row);
        }
        card.append(claimsBox);
      }
      const addresses = signedAddressList([
        { ...body, license: null },
        claims.map((claim) => claim.body),
      ]);
      if (addresses) card.append(addresses);
      preview.append(card);
    } else
      preview.append(
        p(
          "The draft cannot be previewed until its problems are fixed.",
          "notice",
        ),
      );
    problemList.replaceChildren();
    if (problems.length) {
      const ul = el("ul", {
        class: "small",
        style: "padding-left:1.2em;list-style:disc",
      });
      for (const problem of problems) {
        const item = el("li", {
          class: problem.blocking ? "" : "meta",
          text: `${problem.blocking ? "" : "Warning: "}${problem.message}`,
        });
        if (problem.row)
          item.append(
            " ",
            link(`Go to ${problem.row}`, rowPath(problem.row), {
              class: "touch-link",
            }),
          );
        ul.append(item);
      }
      problemList.append(ul);
    }
    problemList.append(
      el(
        "p",
        { class: "small", style: "margin-top:6px" },
        link("Edit", draft.parents.length ? "/new/editor" : "/new/places", {
          class: "touch-link",
        }),
        text(" returns to the retained draft."),
      ),
    );
  };
  // Known conflicts: the local package's claim inventory across every word, and this server's definitions.
  const conflicts = el("div", {
    class: "small",
    style: "margin-top:10px",
    role: "region",
    "aria-label": "Known conflicts",
  });
  left.append(conflicts);
  const { inventory, invalid: packageInvalid } = savedInventory(
    await savedPackages(app.store),
  );
  if (!context.live()) return;
  if (packageInvalid) conflicts.append(p(INVALID_PACKAGE_MESSAGE, "notice"));
  for (const claim of claims)
    for (const known of inventory.claims)
      if (known.rafsi === claim.rafsi && known.word !== wordId)
        claim.competitors.push({ word: known.word, spelling: known.spelling });
  const collisions = claims.filter((c) => c.competitors.length);
  if (claims.length) {
    const coverage = inventoryCoverage(inventory);
    conflicts.append(
      p(
        `Rafsi claims: ${claims.map((c) => c.rafsi).join(", ")}. ${coverage}`,
        "meta",
      ),
    );
    for (const claim of collisions) {
      const line = el("p", { class: "warn" });
      line.append(
        inlineProse(
          "The competing word links belong to this rafsi claim sentence.",
          text(`${claim.rafsi} is also claimed by `),
          ...claim.competitors.flatMap((competitor, index) => [
            text(index ? ", " : ""),
            link(competitor.spelling, routes.word(competitor.spelling), {
              lang: "jbo",
            }),
          ]),
          text(". Readers judge each pair separately."),
        ),
      );
      conflicts.append(line);
    }
  }
  const existingLine = el("p", { class: "meta" });
  conflicts.append(existingLine);
  // The source rows affect scores, not the root conflict rules.
  let foundRoots: ReturnType<typeof currentRootConflicts> = [];
  let newRoots: typeof foundRoots = [];
  const formationMatchesForm =
    draft.evidenceForm === body?.word.spelling &&
    (!draft.formation?.generated ||
      draft.formation.generated ===
        detectWord(body?.word.spelling ?? "").normalized);
  // Only a recorded run for this form shows which conflicts are new since then.
  const recordedRun =
    formationMatchesForm &&
    draft.formation?.method === "algorithmic" &&
    draft.formation.candidates.length > 0;
  const rootLine = el("p", { class: "meta" });
  conflicts.append(rootLine);
  if (draft.kind === "gismu" && body) {
    if (!inventory.snapshot)
      rootLine.textContent =
        "Root conflict coverage is unknown because there is no usable local package.";
    else
      try {
        foundRoots = currentRootConflicts(body.word.spelling, inventory);
        const recorded = formationMatchesForm
          ? (draft.formation?.conflicts ?? [])
          : [];
        newRoots = foundRoots.filter(
          (c) =>
            !recorded.some(
              (known) =>
                known.word === c.word &&
                known.rule === c.rule &&
                known.snapshot === inventory.snapshot,
            ),
        );
        const coverage = recordedRun
          ? "Root conflicts were checked again against the local package"
          : "Root conflicts in the local package";
        rootLine.textContent = `${coverage} of snapshot ${inventory.snapshot.slice(7, 19)}…. ${
          foundRoots.length
            ? `${foundRoots.length} known ${foundRoots.length === 1 ? "conflict" : "conflicts"}.${recordedRun ? ` ${newRoots.length} new since the recorded run.` : ""}`
            : "No root conflict."
        }`;
        for (const c of foundRoots) {
          const line = el("p", { class: "warn" });
          line.append(
            inlineProse(
              "The word link belongs to this root conflict sentence.",
              text(
                `${recordedRun ? (newRoots.includes(c) ? "New since the recorded run: " : "Acknowledged in the recorded evidence: ") : ""}${c.rule} conflict with `,
              ),
              link(c.spelling, routes.word(c.spelling), { lang: "jbo" }),
              text("."),
            ),
          );
          conflicts.append(line);
        }
      } catch (error) {
        rootLine.textContent = `Root conflict coverage is unknown. ${describe(error)}`;
      }
  }
  const componentConflicts = draft.compound
    ? currentCompoundConflicts(draft.compound, inventory)
    : [];
  if (draft.compound) {
    conflicts.append(
      p(
        isZeiCompound(draft.compound)
          ? "Zei links whole component words. No rafsi assignment applies."
          : `Component rafsi: ${inventoryCoverage(inventory)}${componentConflicts.length || !inventory.snapshot || !inventory.hasClaims ? "" : " No competing claim is known in that coverage."}`,
        "meta",
      ),
    );
    for (const c of componentConflicts) {
      conflicts.append(
        el(
          "p",
          { class: "warn" },
          inlineProse(
            "The word link belongs to this component rafsi conflict sentence.",
            text(`${c.rafsi} is also claimed by `),
            link(c.spelling, routes.word(c.spelling), { lang: "jbo" }),
            text("."),
          ),
        ),
      );
    }
  }
  // Any package change during review needs a new preview before signing.
  const inventoryVersion = (value: typeof inventory) =>
    JSON.stringify([
      value.snapshot,
      value.gismu,
      value.claims,
      value.complete,
      value.hasClaims,
      value.incompleteWords,
    ]);
  const reviewedInventory = inventoryVersion(inventory);
  if (wordId) {
    try {
      const existing = await getWord(wordId, { signal: context.signal });
      if (!context.live()) return;
      if (existing.definitions.length && !draft.parents.length)
        existingLine.append(
          text(
            `${existing.definitions.length} definition${existing.definitions.length === 1 ? "" : "s"} of ${body?.word.spelling} already exist${existing.definitions.length === 1 ? "s" : ""} in the selected view. Yours is added as an alternative. `,
          ),
          link("Open the word", routes.word(body!.word.spelling), {
            class: "touch-link",
          }),
        );
      else if (!existing.definitions.length)
        existingLine.append(
          text(
            `The server lists no definition of this word in this view.${uncounted(existing)}`,
          ),
        );
    } catch (error) {
      if (!context.live()) return;
      existingLine.append(
        text(
          `The server did not report existing definitions: ${describe(error)}. Existing-definition coverage is unknown. Publication does not depend on it.`,
        ),
      );
    }
  }
  // Publication panel.
  const aside = el("aside", {
    "aria-labelledby": "pub-h",
    class: "side-col",
    style: "flex:1 1 300px",
  });
  const panel = el("div", { class: "card" });
  if (!app.session.identity) await app.session.refreshKey();
  identity = app.session.identity;
  // The reviews of another key are not the reviews of this one.
  const reviewer = draft.publishReviewer;
  const reviewed = !reviewer || !identity || reviewer === identity;
  if (!reviewed) {
    draft.publishAcknowledged = [];
    if (draft.gismu) draft.gismu.acknowledged = [];
    if (draft.lujvo) draft.lujvo.acknowledged = [];
    draft.publishReviewer = identity;
    saver.touch();
  }
  let name: string | null = null;
  if (identity)
    name = profileName(
      await identityProfile(identity, { signal: context.signal }).catch(
        () => null,
      ),
    );
  if (!context.live()) return;
  panel.append(
    el("h2", {
      id: "pub-h",
      class: "section",
      style: "margin:0 0 4px",
      text: identity
        ? `Publish as ${name ?? shortIdentity(identity)}`
        : "Publish",
    }),
  );
  if (identity) panel.append(p(fingerprintText(identity), "fingerprint"));
  panel.append(
    p(
      "Signed with your key, with your endorsement. Each configured server receives a public copy. This client cannot promise what each server stores.",
      "meta",
    ),
    cc0Notice(),
  );
  if (imported) panel.append(p(importRightsMessage(verifiedNotice), "meta"));
  if (!identity)
    panel.append(
      el(
        "p",
        { class: "notice", style: "margin-top:12px" },
        text("Publishing needs your key. "),
        link("Create or import a key", routes.localIdentity, {
          class: "touch-link",
        }),
      ),
    );
  else if (!(await app.session.backupTested())) {
    if (!context.live()) return;
    panel.append(
      el(
        "p",
        { class: "notice", style: "margin-top:12px" },
        link("Test your key backup", routes.localIdentity),
        text(
          ". It is untested. You can publish now and test it later. Losing this key without a backup makes this identity unusable.",
        ),
      ),
    );
  }
  // Acknowledgments stay in the private draft, bound to the exact conflict group.
  const reviewedSpelling =
    body?.word.spelling ?? authorSpelling(draft.spelling);
  const rootReview = conflictReviewKey(
    reviewedSpelling,
    inventory.snapshot,
    "publish-roots",
    foundRoots.map((c) => `${c.word}|${c.rule}`),
  );
  rootAcknowledged =
    !foundRoots.length ||
    draft.publishAcknowledged.includes(rootReview) ||
    foundRoots.every(
      (c) =>
        reviewed &&
        draft.evidenceForm === reviewedSpelling &&
        ((formationMatchesForm &&
          draft.formation?.conflicts.some(
            (known) =>
              known.word === c.word &&
              known.rule === c.rule &&
              known.snapshot === inventory.snapshot,
          )) ||
          draft.gismu?.acknowledged.includes(
            rootConflictKey(reviewedSpelling, c, inventory.snapshot),
          )),
    );
  const claimReview = conflictReviewKey(
    reviewedSpelling,
    inventory.snapshot,
    "publish-claims",
    collisions.flatMap((c) =>
      c.competitors.map((other) => `${c.rafsi}|${other.word}`),
    ),
  );
  acknowledged =
    !collisions.length || draft.publishAcknowledged.includes(claimReview);
  const componentReview = conflictReviewKey(
    reviewedSpelling,
    inventory.snapshot,
    "publish-components",
    componentConflicts.map((c) => `${c.rafsi}|${c.pair}`),
  );
  componentsAcknowledged =
    !componentConflicts.length ||
    draft.publishAcknowledged.includes(componentReview) ||
    componentConflicts.every((c) =>
      draft.lujvo?.acknowledged.includes(
        lujvoConflictKey(
          reviewedSpelling,
          c,
          componentConflicts,
          inventory.snapshot,
        ),
      ),
    );
  const keepReview = (key: string, value: boolean) => {
    draft.publishReviewer = identity;
    draft.publishAcknowledged = value
      ? [...new Set([...draft.publishAcknowledged, key])]
      : draft.publishAcknowledged.filter((known) => known !== key);
    saver.touch();
  };
  const recordRoots = (value: boolean) => {
    if (!inventory.snapshot || !foundRoots.length) return false;
    if (!value && draft.gismu) draft.gismu.acknowledged = [];
    // Removing a current review keeps the conflicts of another historical form.
    if (
      !value &&
      draft.formation?.generated &&
      draft.formation.generated !== reviewedSpelling
    )
      return false;
    const before = JSON.stringify(draft.formation);
    if (!draft.formation) return false;
    if (value) {
      for (const c of foundRoots)
        if (
          !draft.formation.conflicts.some(
            (known) =>
              known.word === c.word &&
              known.rule === c.rule &&
              known.snapshot === inventory.snapshot,
          )
        )
          draft.formation.conflicts.push({
            word: c.word,
            rule: c.rule as Formation["conflicts"][number]["rule"],
            snapshot: inventory.snapshot,
          });
    } else {
      draft.formation.conflicts = draft.formation.conflicts.filter(
        (known) =>
          !foundRoots.some(
            (c) =>
              c.word === known.word &&
              c.rule === known.rule &&
              known.snapshot === inventory.snapshot,
          ),
      );
    }
    return before !== JSON.stringify(draft.formation);
  };
  // Apply the signed formation acknowledgment before the first preview, so the
  // reviewed group already carries it. The press signs this group, not a rebuild.
  if (recordRoots(rootAcknowledged)) saver.touch();
  refreshPreview();
  if (foundRoots.length) {
    const state = recordedRun && newRoots.length ? "new" : "known";
    const collision =
      foundRoots.length === 1
        ? `a ${state} root conflict`
        : `${state} root conflicts`;
    panel.append(
      el(
        "div",
        { class: "notice", style: "margin-top:12px" },
        checkbox(
          `I publish ${body?.word.spelling ?? "this form"} although the local package shows ${collision} with ${foundRoots.map((c) => c.spelling).join(", ")}.`,
          rootAcknowledged,
          (value) => {
            rootAcknowledged = value;
            recordRoots(value);
            keepReview(rootReview, value);
            refreshPreview();
            refreshPublish();
          },
        ),
        p(
          draft.formation
            ? "This acknowledgment enters the signed formation evidence. It keeps the formation method already in the draft."
            : "This acknowledgment stays in your private draft. It adds no signed formation evidence.",
          "small",
        ),
      ),
    );
  }
  if (componentConflicts.length)
    panel.append(
      el(
        "div",
        { class: "notice", style: "margin-top:12px" },
        checkbox(
          `I keep ${body?.word.spelling ?? "this form"} although other words claim its component rafsi ${[...new Set(componentConflicts.map((c) => c.rafsi))].join(", ")}.`,
          componentsAcknowledged,
          (value) => {
            componentsAcknowledged = value;
            if (!value && draft.lujvo) draft.lujvo.acknowledged = [];
            keepReview(componentReview, value);
            publishApproval.advance();
            refreshPublish();
          },
        ),
      ),
    );
  if (collisions.length)
    panel.append(
      el(
        "div",
        { class: "notice", style: "margin-top:12px" },
        checkbox(
          `I keep the ${collisions.length === 1 ? "claim" : "claims"} ${collisions.map((c) => c.rafsi).join(", ")} although other words claim the same rafsi.`,
          acknowledged,
          (value) => {
            acknowledged = value;
            keepReview(claimReview, value);
            publishApproval.advance();
            refreshPublish();
          },
        ),
      ),
    );
  const recipients = app.session.preferences.peers;
  const outcome = el("div");
  let saved = false;
  let bar: HTMLElement | null = null;
  /**
   * The page now belongs to a committed group. The publish controls go away and
   * its saver stops. A page that the author opened since then keeps its own.
   */
  const bindSaved = () => {
    saved = true;
    saver.detach();
    refreshPublish();
    publish.remove();
    bar?.remove();
  };
  const refreshPublish = () => {
    publish.disabled =
      saved || !publishApproval.holds(publishFacts()) || !publishApproval.idle();
  };
  const renderSaved = savedPublicationView(app, outcome, context);
  const publish = button(
    "Publish",
    async () => {
      const attempt = publishApproval.begin(publishFacts());
      if (!attempt || !body || !wordId || saved) return;
      publish.disabled = true;
      const spelling = body.word.spelling;
      const language = body.language;
      // The immutable group of this reviewed revision. Nothing rebuilds it.
      const group = reviewedGroup;
      const navigationBefore = navigationCount();
      const ended = () =>
        new Error(
          context.live()
            ? "The preview changed. Review it again before publishing."
            : "You left the page. Nothing was signed.",
        );
      const requireAttempt = () => {
        if (!publishApproval.holds(publishFacts(), attempt)) throw ended();
      };
      try {
        await app.session.requireUnlocked(
          `Publishing ${spelling}`,
          async () => {
            requireAttempt();
            if (
              !(await app.session.firstSignatureDisclosure(
                claims.length
                  ? `Publishing signs your definition of ${spelling}, your endorsement of it, ${claims.length} rafsi claim${claims.length === 1 ? "" : "s"} (${claims.map((claim) => claim.rafsi).join(", ")}), and ${claims.length === 1 ? "an endorsement of that rafsi assignment" : "an endorsement of each rafsi assignment"}.`
                  : `Publishing signs your definition of ${spelling} and your endorsement of it.`,
              ))
            )
              return;
            requireAttempt();
            const latestInventory = savedInventory(
              await savedPackages(app.store),
            ).inventory;
            requireAttempt();
            if (reviewedInventory !== inventoryVersion(latestInventory)) {
              publishApproval.advance();
              outcome.replaceChildren(
                p(
                  "The local package changed during review. Review its current conflicts before publishing.",
                  "notice",
                ),
                link("Review updated conflicts", "/new/publish?review=1", {
                  class: "touch-link",
                }),
              );
              return;
            }
            if (!(await saver.flush())) return;
            // The signer reads the history next. An approval taken back or a
            // page left in that time ends the attempt before any signature.
            const confirm = () => {
              const held = holdAttempt(
                { approval: publishApproval, facts: publishFacts, inert: main },
                attempt,
                navigationBefore,
              );
              if (!held) throw ended();
            };
            // Commit the whole reviewed group with the draft revision it
            // publishes. The same transaction removes the reviewed draft. From
            // here on the page belongs to that group, whatever fails later.
            let signed: SignedGroup;
            try {
              signed = await app.signer.sign(
                [{ ...group[0], confirm }, ...group.slice(1)],
                undefined,
                { draftKey: DRAFT_KEY, revision: draft.revision },
              );
            } catch (error) {
              if (error instanceof PublicationConflictError) {
                if (error.kind === "already-published" && error.record) {
                  bindSaved();
                  renderSaved(error.record.ids);
                  app.announce(error.message);
                  return;
                }
                if (error.kind === "newer-draft") {
                  // This page's copy is stale. It never saves again, so the
                  // newer draft loads intact. Export still works from the copy.
                  saver.detach();
                  outcome.replaceChildren(
                    el(
                      "p",
                      { class: "notice" },
                      text(`${error.message} `),
                      link("Review the newer draft", "/new/publish", {
                        class: "touch-link",
                      }),
                    ),
                  );
                  app.announce(error.message);
                  return;
                }
              }
              throw error;
            } finally {
              main.inert = false;
            }
            try {
              bindSaved();
              // The action starts first, so the first paint shows its progress.
              const delivery = app.delivery.deliverGroup(
                signed.ids,
                signed.action,
              );
              renderSaved(signed.ids, signed.items);
              const { members } = await delivery;
              if (!context.live()) return;
              const [{ record: definition }] = members;
              if (
                typeof definition === "object" &&
                definition.pairs.some(({ outcome }) => outcome === "delivered")
              ) {
                navigate(`${routes.word(spelling, language)}&fresh=1`);
                const unfinished = members.filter(
                  (member) => !isDelivered(member),
                );
                app.announce(
                  unfinished.length
                    ? `Published ${spelling}. ${unfinished.length} signed record${unfinished.length === 1 ? " has" : "s have"} unfinished delivery. See Not delivered.`
                    : `Published ${spelling} with your endorsement${claims.length ? ` and ${claims.length} rafsi claim${claims.length === 1 ? "" : "s"}` : ""}.`,
                );
              } else
                app.announce(
                  "The records are signed and saved here. Delivery is not finished. See Not delivered.",
                );
            } finally {
              signed.action.release();
            }
          },
          {
            key: identity,
            async refused(message) {
              // The page names the old key and holds its reviews, so it opens
              // again. The draft and the message stay.
              draft.publishReviewer = identity;
              saver.touch();
              if (identity === app.session.identity || !(await saver.flush()))
                throw new Error(message);
              if (!context.live()) return;
              app.announce(message);
              app.session.preserveStatusOnce = true;
              navigate(location.pathname + location.search, { replace: true });
            },
          },
        );
      } catch (error) {
        if (saved) {
          // The group is committed. A later failure never reports it unsaved.
          app.announce(
            `The group is saved. A later step failed: ${describe(error)}`,
          );
          outcome.append(
            p(
              `A step after saving failed: ${describe(error)}. The saved records keep their delivery path above.`,
              "notice",
            ),
          );
        } else {
          // Nothing was saved. Publication stays available.
          app.announce(describe(error));
          outcome.replaceChildren(p(describe(error), "notice"));
        }
      } finally {
        publishApproval.end(attempt);
        refreshPublish();
      }
    },
    {
      class: "btn btn-primary",
      style:
        "margin-top:14px;width:100%;--target-min-height:48px;font-size:17px",
    },
  );
  if (blocking.length)
    panel.append(
      p(
        `${blocking.length} problem${blocking.length === 1 ? "" : "s"} block signing. See the list under the preview.`,
        "notice",
      ),
    );
  panel.append(publish, outcome);
  panel.append(
    p(
      `Goes to ${recipients.map((peer) => (peer.id === "self" ? location.host || selfPeer.label : peer.label)).join(", ")}. If a server cannot be reached, the record is kept here and sent later.`,
      "meta",
    ),
  );
  const records = 2 + claims.length * 2;
  panel.append(
    p(
      `${records} signed records: the definition, your endorsement${claims.length ? `, ${claims.length} rafsi claim${claims.length === 1 ? "" : "s"}, and their pair endorsements` : ""}. All are saved in this browser before anything is sent.`,
      "meta",
    ),
  );
  aside.append(panel);
  columns.append(left, aside);
  main.append(columns);
  bar = el("div", { class: "action-bar" });
  bar.append(
    el(
      "div",
      { class: "actions" },
      link("Back", draft.parents.length ? "/new/editor" : "/new/places", {
        class: "btn btn-quiet",
      }),
      saver.indicator,
      button("Export draft", () => exportDraft(saver.draft), {
        class: "btn btn-quiet",
        style: "font-size:14px",
      }),
    ),
  );
  main.append(bar);
  refreshPublish();
  if (published) {
    bindSaved();
    renderSaved(published.ids);
  }
}
/** Keeps every saved-group path current until its route closes. */
function savedPublicationView(
  app: App,
  outcome: HTMLElement,
  context: RenderContext,
) {
  const box = el("div", {
    style: "margin-top:12px",
    role: "region",
    "aria-label": "Saved publication",
  });
  const status = el("p", { "aria-live": "polite", "aria-atomic": "true" });
  const content = el("div");
  const readFailure = el("div", { hidden: true });
  box.append(status, content, readFailure);
  // A later-step failure note belongs to outcome and survives group updates.
  let bound = false;
  let unsubscribe: (() => void) | undefined;
  let currentItems: OutboxItem[] | undefined;
  let ids: string[] = [];
  let previous = "";
  let readFailed = false;
  let retrying = false;
  const live = () => context.live() && !context.signal.aborted;
  const summarized = () =>
    groupSummary(
      (currentItems ?? []).map((item) => app.delivery.summary(item)),
      ids,
      retrying,
    );
  const paint = () => {
    if (!live()) return;
    const items = currentItems ?? [];
    const state = summarized();
    const headline = readFailed
      ? "Saved publication could not be read."
      : !currentItems
        ? "Reading saved publication."
        : !items.length
          ? "Saved records are unavailable."
          : state.headline;
    const signature = JSON.stringify({
      headline,
      explanation: state.explanation,
      lines: state.lines,
      failed: state.failed,
      open: items[0]?.id,
      retrying,
      readFailed,
    });
    if (signature === previous) return;
    previous = signature;
    const failed = readFailed;
    const disabled = retrying || failed;
    const again = actsOn(
      button("Try now", retry, { class: "btn", "data-saved-action": "retry" }),
      ids,
    );
    const focused = document.activeElement as HTMLButtonElement | null;
    const inside = content.contains(focused) || focused === readAgain;
    const nodes = currentItems
      ? savedGroup(items, state, state.failed || retrying ? again : null)
      : [];
    // The lines around a pressed control can move it too, so they change
    // together with the content.
    redraw(content, nodes, () => {
      if (status.textContent !== headline) status.textContent = headline;
      box.className =
        state.status === "in progress" && !failed
          ? "saved-publication-progress"
          : "notice";
      readFailure.hidden = !failed;
      const controls = content.querySelectorAll<HTMLButtonElement>(
        "[data-saved-action]",
      );
      for (const node of controls)
        if (node.dataset.savedAction === "retry") node.disabled = disabled;
      const now = document.activeElement;
      if (
        inside &&
        (now === document.body || now === focused) &&
        (!focused!.isConnected ||
          focused!.disabled ||
          (focused === readAgain && !failed))
      )
        [...controls].find((node) => !node.disabled)?.focus();
    });
  };
  const retry = async () => {
    if (retrying || readFailed || !currentItems || !live()) return;
    retrying = true;
    try {
      // The action starts first, so this paint shows its progress.
      const delivery = app.delivery.deliverGroup(ids);
      paint();
      const outcome = announce.groupRetry(await delivery);
      if (outcome) app.announce(outcome);
    } finally {
      retrying = false;
      paint();
    }
  };
  const readAgain = button("Retry reading", () => app.delivery.invalidate(), {
    class: "btn",
    "data-saved-action": "read",
  });
  readFailure.append(
    p(
      "The browser could not read these saved records. They were not changed. Try reading them again.",
    ),
    readAgain,
  );
  context.signal.addEventListener("abort", () => unsubscribe?.(), {
    once: true,
  });
  /** Shows the group. A group that this page just signed brings its rows. */
  return (savedIds: string[], initial?: OutboxItem[]) => {
    if (!box.parentNode) {
      if (bound) outcome.append(box);
      else outcome.replaceChildren(box);
    }
    bound = true;
    unsubscribe?.();
    ids = savedIds;
    currentItems = initial;
    readFailed = false;
    paint();
    if (!live()) return;
    unsubscribe = app.delivery.watch((rows, unreadable) => {
      const known = ids.flatMap((id) => rows.filter((row) => row.id === id));
      // A list that this browser could not read does not show that a record
      // is gone. The last known records stay.
      if (!unreadable || known.length >= (currentItems ?? ids).length)
        currentItems = known;
      readFailed = unreadable;
      paint();
    }, initial);
  };
}

/** The saved group has ordinary text and actions outside the short live status. */
function savedGroup(
  items: OutboxItem[],
  state: ReturnType<typeof groupSummary>,
  retry: HTMLElement | null,
): Node[] {
  const definition = items[0];
  if (!definition)
    return [p("These saved records are no longer available in this browser.")];
  const explanation = p(state.explanation);
  if (state.failed)
    explanation.append(
      text(" "),
      link("See Not delivered", routes.outbox, { class: "touch-link" }),
    );
  const list = el("ul", { class: "small", style: "margin:8px 0 0" });
  for (const line of state.lines) list.append(el("li", { text: line }));
  const actions = el("div", { class: "actions", style: "margin-top:8px" });
  if (retry) actions.append(retry);
  actions.append(
    link("Open the record", routes.definition(definition.id), {
      class: "btn btn-quiet",
      "data-saved-action": "open",
    }),
  );
  return [
    explanation,
    list,
    actions,
    p(
      "This is a local preview of your signed record. It is not the server's public state until a receipt confirms it.",
      "meta",
    ),
  ];
}
