/**
 * Rafsi lookup and the standalone claim flow. `/rafsi/<spelling>` lists the
 * known assignments of a rafsi across words from this server's version 2
 * search package. `/claim/<word>` signs a claim with its pair blessing.
 */
import {
  authorSpelling,
  rafsiPairId,
  wordId as deriveWordId,
} from "../../../../packages/core/src/browser.ts";
import { el, p, text, link, button, field, describe } from "../lib/dom.ts";
import { nullOnSpellingRefusal } from "../lib/core-error.ts";
import { cc0Notice } from "../components/cc0-notice.ts";
import { signedAddressList } from "../components/signed-addresses.ts";
import {
  rafsiClaim,
  rafsiProblem,
  recordProblem,
} from "../model/record-check.ts";
import { expandFocus } from "../app/focus.ts";
import {
  navigate,
  navigationCount,
  routes,
  type RenderContext,
  type Route,
} from "../app/router.ts";
import type { App } from "../app/context.ts";
import {
  downloadPackage,
  isV2,
  type CachedPackage,
  type PackageDownloadOptions,
} from "../data/search.ts";
import {
  INVALID_PACKAGE_MESSAGE,
  PackageValidationError,
  savedPackage,
  savedRafsiClaims,
  requirePackageListShapes,
  requireSavedEntriesList,
  savedRowReader,
  savedSpellingChecks,
} from "../data/saved-package.ts";
import { forgetWord, getPreferredView, getWord, loadRecord } from "../data/api.ts";
import { createApproval } from "../lib/approval.ts";
import { previewAgain, signingTurn } from "../app/signing-turn.ts";
import { needsKey } from "../components/needs-key.ts";
import type { PackageEntryV2, RafsiBody } from "../model/types.ts";
import { identityLink } from "../components/attribution.ts";
import {
  PERSONAL_NOT_READY_REASON,
  offerRankingRetry,
  inactivePair,
  viewScores,
  wantsRankingInputs,
} from "../components/localview.ts";
import { scoreSlot } from "../components/judgment.ts";
import { pairTarget } from "../components/choice-description.ts";
import { uncountedClaims } from "../components/cutoff.ts";
import { renderRichText } from "../model/richtext.ts";
import { editorLoadError } from "../components/editor-load-error.ts";
import {
  comparePatternSpelling,
  patternKey,
} from "../../../../packages/search/src/pattern.ts";
import {
  SEARCH_QUERY_LENGTH_LIMIT,
  SearchQueryTooLongError,
} from "../../../../packages/search/src/index.ts";
import { searchPackage, takeRafsiRows } from "../data/package-search.ts";

/** Loads the version 2 package for a language, from cache or the server. */
async function packageFor(
  app: App,
  language: string,
  signal: AbortSignal,
  onVersion2Entry?: PackageDownloadOptions["onVersion2Entry"],
  coreReady?: Promise<boolean>,
  manifest?: PackageDownloadOptions["manifest"],
): Promise<{ pkg: CachedPackage; fresh: boolean } | null> {
  let fallback: CachedPackage | null = null;
  // The package state when this visit started. A package that the user
  // removed keeps a revision but no package, so a visit must not save it
  // again. A save or remove that commits during the download also wins.
  let expected: string | undefined;
  let removed = false;
  if (app.session.storageAvailable) {
    if (typeof app.store.packageState === "function") {
      const state = await app.store
        .packageState(language)
        .catch(() => ({ revision: undefined, present: true }));
      expected = state.revision;
      removed = expected !== undefined && !state.present;
    } else {
      expected = await app.store
        .packageRevisionOf(language)
        .catch(() => undefined);
      removed =
        expected !== undefined &&
        !(
          await app.store.keys("packages").catch(() => [] as string[])
        ).includes(language);
    }
  }
  if (signal.aborted) return null;
  // Prefer the server's current package so new claims appear. Fall back to the cache.
  try {
    const fresh = await downloadPackage(language, { signal, onVersion2Entry, manifest });
    fallback = fresh;
    if (fresh.version === 2) {
      if (app.session.storageAvailable && !removed)
        await app.store
          .put("packages", language, fresh, expected ?? null)
          .catch(() => {});
      return { pkg: fresh, fresh: true };
    }
  } catch {}
  if (signal.aborted) return null;
  if (!app.session.storageAvailable)
    return fallback && { pkg: fallback, fresh: true };
  // A storage failure counts as no saved package. An unusable saved
  // package raises PackageValidationError.
  const cached = savedPackage(
    await app.store.get("packages", language).catch(() => undefined),
    language,
  );
  if (cached) {
    if (cached.version === 2) return { pkg: cached, fresh: false };
    if (coreReady && !(await coreReady)) return null;
    requirePackageListShapes(cached);
    const readRow = savedRowReader(cached, language, undefined, true);
    const spellings = savedSpellingChecks();
    for (const row of cached.entries)
      spellings.add(readRow(row).word.spelling);
    spellings.finish();
  }
  return fallback && { pkg: fallback, fresh: true };
}
interface RafsiWord {
  spelling: string;
  language: string;
  rafsi: string;
}
type RafsiWords = RafsiWord[] & {
  pins: Map<string, string>;
  unavailable: boolean;
  limited: boolean;
  /** True when a saved package was unusable and was left out. */
  invalid: boolean;
};
/** Words whose retained claims use this rafsi spelling, from version 2 package rows. */
export async function wordsWithRafsi(
  app: App,
  rafsi: string,
  signal: AbortSignal,
  options: { literal?: boolean; manifest?: PackageDownloadOptions["manifest"] } = {},
): Promise<RafsiWords> {
  const languages = new Set<string>([
    app.session.preferences.definitionLanguage,
  ]);
  if (app.session.storageAvailable)
    for (const key of await app.store.keys("packages").catch(() => []))
      languages.add(key);
  const found = new Map<string, RafsiWord>();
  const identities = new Map<string, string>();
  const pins = new Map<string, string>();
  let available = false,
    limited = false,
    invalid = false;
  for (const language of languages) {
    // An unusable package of one language is left out, so the usable
    // packages of other languages still give their words, as on main when
    // a language has no package.
    let result;
    try {
      const pkg = (await packageFor(app, language, signal, undefined, undefined, options.manifest))?.pkg;
      if (!pkg || pkg.version !== 2 || (options.manifest && pkg.snapshot !== options.manifest.snapshot)) {
        limited = true;
        continue;
      }
      // Read the coverage flag only from rows that pass the package rule.
      requirePackageListShapes(pkg);
      const readRow = savedRowReader(pkg, language, undefined, true);
      const claims = savedRafsiClaims();
      const spellings = savedSpellingChecks();
      let incomplete = false;
      for (const row of pkg.entries) {
        const entry = readRow(row);
        if (isV2(entry) && entry.rafsi.length) claims.add(entry);
        else spellings.add(entry.word.spelling);
        if (isV2(entry) && entry.rafsi_complete === false) incomplete = true;
      }
      claims.finish();
      spellings.finish();
      result = await searchPackage(pkg, language, [rafsi], {
        rafsiOnly: true,
        patterns: !options.literal,
        limit: 1000,
        signal,
      });
      pins.set(language, pkg.snapshot);
      limited ||= incomplete;
    } catch (error) {
      if (!(error instanceof PackageValidationError)) throw error;
      invalid = true;
      limited = true;
      continue;
    }
    available = true;
    limited ||= result.totals[0] > 1000;
    for (const hit of result.hits[0])
      identities.set(hit.word.spelling, hit.word_id);
    // Rows stay capped at what the page renders: takeRafsiRows skips novel
    // spellings past the cap but keeps visiting, so later duplicates still
    // take the later language, as on main. The page sets limited only when
    // a row was actually left out. Exactly 1,000 rows across every language
    // show no notice, as on main. Later languages still run their own
    // package checks because the loop continues.
    if (takeRafsiRows(result.hits[0], language, found, 1000)) limited = true;
  }
  return Object.assign(
    [...found.values()].sort(
      (a, b) =>
        comparePatternSpelling(a.spelling, b.spelling) ||
        (identities.get(a.spelling)! < identities.get(b.spelling)!
          ? -1
          : identities.get(a.spelling)! > identities.get(b.spelling)!
            ? 1
            : 0) ||
        comparePatternSpelling(a.rafsi, b.rafsi) ||
        (a.rafsi < b.rafsi ? -1 : a.rafsi > b.rafsi ? 1 : 0),
    ),
    { unavailable: !available, limited, invalid, pins },
  );
}
/** One word's card for a rafsi: the pair status, the judgment control, and the retained claims. */
async function pairCard(
  app: App,
  context: RenderContext,
  w: { spelling: string; language: string },
  rafsi: string,
  personal: boolean,
  choice: string | null,
  snapshot?: string,
  stopOnError = false,
): Promise<HTMLElement> {
  const id = deriveWordId({ language: "jbo", spelling: w.spelling });
  const pair = rafsiPairId(id, rafsi);
  const card = el("section", {
    class: "definition",
    "aria-label": `${rafsi} for ${w.spelling}`,
    "data-key": pair,
  });
  card.append(
    el(
      "p",
      { class: "prose" },
      link(w.spelling, routes.word(w.spelling, w.language), {
        lang: "jbo",
        class: "touch-link",
      }),
      text(` with rafsi ${rafsi}`, "meta"),
    ),
  );
  try {
    const word = await getWord(id, {
      snapshot,
      view: choice,
      signal: context.signal,
      inputs: personal,
    });
    if (!context.live()) return card;
    const assignment = word.assignments.find((a) => a.id === pair);
    const noRank = !assignment ? "No claim in the selected view."
      : assignment.status === "inactive" ? inactivePair : undefined;
    const eligible = Boolean(assignment && assignment.status === "eligible");
    const byline = el("div", { class: "byline" });
    byline.append(
      text(
        assignment
          ? `${assignment.status === "eligible" ? "Eligible pair" : assignment.status === "inactive" ? "Inactive pair" : "Pair status unknown"} · ${assignment.claims.length} claim${assignment.claims.length === 1 ? "" : "s"}`
          : "No claim in the selected view",
        "meta",
      ),
      el("span", { class: "spacer" }),
    );
    const target = {
      id: pair,
      word: id,
      choice: pairTarget(rafsi, w.spelling, pair),
    };
    if (personal && !noRank) {
      const live = { reason: PERSONAL_NOT_READY_REASON as string | undefined };
      const slot = scoreSlot(
        app,
        target,
        {
          score: null,
          unavailable: true,
          personal: true,
          get reason() {
            return live.reason;
          },
          calculation: null,
          large: true,
          // The card joins the document after the claim records load.
          signal: context.signal,
        },
        byline,
        true,
      );
      const rank = () => void viewScores(app, id, word, {
        personal: true,
        signal: context.signal,
      }).then(
        (view) => {
          if (!context.live()) return;
          const score = view.scores.find((s) => s.target === pair) ?? null;
          live.reason = view.reason ?? undefined;
          offerRankingRetry(card, view, () => {
            live.reason = PERSONAL_NOT_READY_REASON;
            slot.update({ score: null, unavailable: true, calculation: null });
            rank();
          });
          slot.update({
            score,
            unavailable:
              !eligible ||
              view.calculation === null ||
              view.unavailable_scores.includes(pair) ||
              !score,
            calculation: view.calculation,
          });
        },
      );
      rank();
    } else {
      const view = await viewScores(app, id, word, { personal: false });
      if (!context.live()) return card;
      const score = view.scores.find((s) => s.target === pair) ?? null;
      const reason = noRank ? undefined : view.reason ?? undefined;
      if (reason) card.append(p(reason, "small"));
      scoreSlot(
        app,
        target,
        {
          score,
          unavailable:
            !eligible ||
            view.calculation === null ||
            view.unavailable_scores.includes(pair) ||
            !score,
          personal,
          noRank,
          reason,
          calculation: view.calculation,
          view: word.view,
          large: true,
          // The card joins the document after the claim records load.
          signal: context.signal,
        },
        byline,
        false,
      );
    }
    card.append(byline);
    for (const claim of assignment?.claims ?? []) {
      if (!context.live()) return card;
      try {
        const record = await loadRecord<RafsiBody>(claim, word.snapshot, {
          signal: context.signal,
        });
        if (!context.live()) return card;
        const row = el("div", {
          class: "small claim-source",
          style: "margin-top:8px",
        });
        row.append(
          text("Claimed by "),
          identityLink(record.envelope.header.issuer),
          text(" · "),
          link("record", routes.definition(claim)),
        );
        if (record.body?.rationale.length)
          row.append(
            renderRichText(record.body.rationale, { placeHref: null }),
          );
        card.append(row);
      } catch {}
    }
    card.append(...(await uncountedClaims(word, pair)));
  } catch (error) {
    const message = `Could not load ${w.spelling}: ${describe(error)}`;
    if (stopOnError) throw new Error(message);
    const retry = button("Try again", async (event) => {
      const moveFocus = expandFocus(event.currentTarget, card, context.focus);
      retry.disabled = true;
      const next = await pairCard(app, context, w, rafsi, personal, choice, snapshot);
      if (!context.live()) return;
      card.replaceWith(next);
      moveFocus(next.querySelector(".rafsi-retry") ?? next.querySelector("a"));
    }, { class: "btn rafsi-retry" });
    card.append(p(message, "notice"), retry);
  }
  return card;
}
export async function rafsiPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  main.className = "surface-word";
  const personal = wantsRankingInputs(app);
  const choice = getPreferredView();
  // The cap is decided on the raw spelling before anything normalizes it:
  // normalization can shrink the input (padded patterns) or expand it.
  const raw = route.segments[1] ?? "";
  if (raw.length > SEARCH_QUERY_LENGTH_LIMIT) {
    main.append(p(describe(new SearchQueryTooLongError()), "notice"));
    return;
  }
  const rafsi = raw.normalize("NFC");
  context.title(`Rafsi ${rafsi}`);
  main.append(
    el(
      "div",
      { class: "word-head" },
      el("h1", { lang: "jbo" }, el("span", { class: "rafsi", text: rafsi })),
      text("rafsi", "meta"),
    ),
  );
  if (!rafsi) {
    main.append(p("This link names no rafsi.", "notice"));
    return;
  }
  const manifest = context.update?.manifest;
  let words: RafsiWords;
  try {
    // The raw spelling goes to the search: the engine normalizes it
    // internally, so the result matches a pre-normalized input exactly.
    words = await wordsWithRafsi(app, raw, context.signal, { manifest });
  } catch (error) {
    if (context.live()) main.append(p(describe(error), "notice"));
    return;
  }
  if (!context.live()) return;
  if (words.invalid) main.append(p(INVALID_PACKAGE_MESSAGE, "notice"));
  if (words.unavailable) {
    main.append(
      p(
        "Rafsi lookup needs a usable version 2 search package. Rafsi coverage is unknown.",
        "notice",
      ),
    );
    return;
  }
  if (words.limited)
    main.append(
      p(
        "Rafsi coverage is limited. Packages list at most 64 rafsi per word. This page shows at most 1,000 matching pairs. Refine the pattern for more specific results.",
        "notice",
      ),
    );
  if (!words.length) {
    main.append(
      p(
        `No retained claim assigns ${rafsi} to a word in the packages checked for this lookup. Coverage is limited to the retained claim bodies in those packages.`,
        "small",
      ),
    );
    return;
  }
  const relation = el("p", { class: "muted", style: "margin-top:6px" });
  words.forEach((w, i) => {
    if (i) relation.append(text(" · "));
    relation.append(
      text(`${w.rafsi} ← `),
      link(w.spelling, routes.word(w.spelling, w.language), {
        lang: "jbo",
        class: "touch-link",
      }),
    );
  });
  main.append(relation);
  const assignments = new Map<
    string,
    { claimants: Set<string>; raw: Set<string> }
  >();
  for (const word of words) {
    const key = patternKey(word.rafsi);
    const group = assignments.get(key) ?? {
      claimants: new Set<string>(),
      raw: new Set<string>(),
    };
    group.claimants.add(
      deriveWordId({ language: "jbo", spelling: word.spelling }),
    );
    group.raw.add(word.rafsi);
    assignments.set(key, group);
  }
  for (const [spelling, { claimants, raw }] of assignments)
    if (claimants.size > 1)
      main.append(
        p(
          `${words.limited ? "At least " : ""}${claimants.size} words claim ${spelling}. The assignment is unresolved until the selected view prefers one.${raw.size > 1 ? " Stored spellings: " + [...raw].sort().join(", ") + "." : ""}`,
          "notice",
        ),
      );
  const cards = el("div");
  const moreLine = el("p", { class: "meta pagination-end" });
  let shown = 0;
  let loading = false;
  const render = async (limit: number, control?: EventTarget | null) => {
    if (loading || !context.live()) return;
    loading = true;
    const moveFocus = control ? expandFocus(control, moreLine, context.focus) : null;
    if (control instanceof HTMLButtonElement) control.disabled = true;
    const firstNew = cards.childElementCount;
    try {
      while (shown < Math.min(limit, words.length)) {
        if (!context.live()) return;
        const word = words[shown];
        const card = await pairCard(app, context, word, word.rafsi, personal, choice, words.pins.get(word.language), Boolean(control));
        if (!context.live()) return;
        cards.append(card);
        shown++;
      }
      moreLine.replaceChildren();
      if (shown < words.length) {
        const more = button("Show all", (event) => void render(words.length, event.currentTarget), {
          class: "btn btn-quiet",
        });
        moreLine.append(text(`${words.length - shown} more… `), more);
      }
      moveFocus?.(cards.children[firstNew]?.querySelector<HTMLElement>("a,button") ?? null);
    } catch (error) {
      if (!context.live()) return;
      const notice = el("p", { class: "notice", tabindex: "-1", text: describe(error) });
      const retry = button("Try again", (event) => void render(limit, event.currentTarget));
      moreLine.replaceChildren(notice, retry);
      moveFocus?.(retry);
    } finally {
      loading = false;
    }
  };
  main.append(cards, moreLine);
  await render(Math.max(20, context.update?.rows ?? 0));
  if (!context.live()) return;
  main.append(
    p(
      "A rafsi is not reserved by the first server that receives a claim. Judgments on a pair apply across all its publishers.",
      "meta",
    ),
  );
}
/** The standalone claim flow for one word. */
export async function claimPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  main.className = "";
  const spelling = authorSpelling(route.segments[1] ?? "");
  context.title(`Claim a rafsi for ${spelling}`);
  main.append(
    el("h1", { class: "page", text: "Assign a rafsi" }),
    el(
      "p",
      { class: "muted", style: "margin-top:6px" },
      text("for "),
      link(spelling, routes.word(spelling), {
        lang: "jbo",
        class: "touch-link",
      }),
    ),
  );
  // Only the core's spelling refusal names no word. Any other failure
  // from the core is rethrown and reported as itself.
  const id = spelling
    ? nullOnSpellingRefusal(() => deriveWordId({ language: "jbo", spelling }))
    : null;
  if (id === null) {
    main.append(p("This link names no word.", "notice"));
    return;
  }
  // Nobody writes a text here that then has to survive the creation of a key.
  if (!app.session.storageAvailable) {
    main.append(
      p(
        "Browser storage is unavailable, so a rafsi claim cannot be signed or kept.",
        "notice",
      ),
    );
    return;
  }
  if (!app.session.backup) await app.session.refreshKey();
  if (!context.live()) return;
  if (!app.session.backup) {
    main.append(
      needsKey(
        "You need a key to sign a rafsi claim.",
        "After you create or import a key, go back to this word to write your claim.",
      ),
    );
    return;
  }
  const form = el("form", { class: "card", style: "margin-top:16px" });
  const rafsi = field("Rafsi spelling", {
    lang: "jbo",
    spellcheck: false,
    required: true,
    hint: "NFC spelling, at most 64 bytes. Syntax analysis is an attributed tool result, not an admission rule.",
  });
  const editor = await import("../components/rich-field.ts").catch((error) => {
    if (context.live()) main.append(editorLoadError(error));
    return null;
  });
  if (!editor) return;
  const { richField } = editor;
  if (!context.live()) return;
  const rationale = richField("Rationale", {
    value: [],
    local: false,
    multiline: true,
    rows: 3,
    hint: "Optional. Why this assignment.",
  });
  const competition = el("div", {
    "aria-live": "polite",
    style: "margin:8px 0",
  });
  const submit = el("button", {
    type: "submit",
    class: "btn btn-primary",
    text: "Check claims and preview",
  });
  form.append(
    rafsi.wrapper,
    rationale.wrapper,
    competition,
    el(
      "div",
      { class: "actions" },
      submit,
      link("Cancel", routes.word(spelling), { class: "btn btn-quiet" }),
    ),
  );
  main.append(form);
  const previewBox = el("div");
  const approval = createApproval(() => app.session.identity);
  let generation = 0;
  const changed = el("p", {
    class: "notice",
    text: "Changed. Preview again.",
  });
  changed.hidden = true;
  main.append(changed, previewBox);
  // Any edit ends the lookup and the preview, including one that restores the old spelling.
  const dropPreview = () => {
    const showing =
      previewBox.childElementCount > 0 ||
      competition.childElementCount > 0 ||
      !changed.hidden;
    generation += 1;
    approval.advance();
    approval.cancel();
    previewBox.replaceChildren();
    competition.replaceChildren();
    form.inert = false;
    submit.disabled = false;
    changed.hidden = !showing;
  };
  form.addEventListener("input", dropPreview);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const seen = generation;
    if (!previewAgain(app, approval)) return;
    changed.hidden = true;
    previewBox.replaceChildren();
    const value = authorSpelling(rafsi.input.value);
    if (!value) return;
    const refused = rafsiProblem(id, value);
    if (refused) {
      app.announce(`The rafsi ${refused}`);
      return;
    }
    const claim = rafsiClaim(id, spelling, value, rationale.input.value);
    const problem = recordProblem(claim.action, claim.body, "rationale");
    if (problem) {
      app.announce(problem);
      return;
    }
    if (seen !== generation) return;
    submit.disabled = true;
    competition.replaceChildren(p("Checking retained claims…", "meta"));
    try {
      const lookup = await wordsWithRafsi(app, value, context.signal, {
        literal: true,
      });
      const others = lookup.filter(
        (w) => deriveWordId({ language: "jbo", spelling: w.spelling }) !== id,
      );
      if (seen !== generation || !context.live()) return;
      competition.replaceChildren();
      if (lookup.invalid)
        competition.append(p(INVALID_PACKAGE_MESSAGE, "notice"));
      if (others.length) {
        const note = el("div", { class: "notice" });
        note.append(text(`Conflict: ${value} is already claimed for `));
        others.forEach((w, i) => {
          if (i) note.append(text(", "));
          note.append(
            link(w.spelling, routes.word(w.spelling, w.language), {
              lang: "jbo",
              class: "touch-link",
            }),
          );
        });
        note.append(
          text(
            ". A conflict is permitted. Readers see both claims, and a judgment applies to each pair separately.",
          ),
        );
        competition.append(note);
      } else if (lookup.unavailable)
        competition.append(
          p(
            "Rafsi conflict lookup is unavailable without a usable version 2 search package. Review the claim with that coverage limit.",
            "notice",
          ),
        );
      else
        competition.append(
          p(
            `No retained claim of ${value} for another word in the packages checked for this lookup. Coverage is limited to the retained claim bodies in those packages.`,
            "small",
          ),
        );
      const pair = claim.action.assignment;
      const key = app.session.identity;
      const preview = el("div", { class: "card", style: "margin-top:12px" });
      preview.append(
        el("h2", { class: "section", style: "margin-top:0", text: "Preview" }),
        el(
          "p",
          { class: "small" },
          text(`Claim ${value} for `),
          link(spelling, routes.word(spelling), {
            lang: "jbo",
            class: "touch-link",
          }),
          text(`. Pair ${pair}`, "fingerprint"),
        ),
        renderRichText(claim.body.rationale, { placeHref: null }),
        signedAddressList(claim.body) ?? "",
        p(
          "Publishing signs the claim and a separate blessing of this word and rafsi pair. One judgment applies to the pair across all its publishers. A claim does not reserve the rafsi.",
          "meta",
        ),
        cc0Notice(),
      );
      const go = button(
        "Sign and publish the claim",
        async () => {
          await signingTurn({
            app,
            approval,
            facts: () => ({
              live: form.isConnected,
              ready: true,
              approved: preview.isConnected,
              key,
            }),
            outdated() {
              dropPreview();
              submit.focus();
            },
            inert: form,
            button: go,
            description: `Claiming ${value} for ${spelling} and endorsing that pair`,
            records: [
              { ...claim },
              {
                action: { kind: "judgment.set", target: pair, value: "bless" },
                body: null,
              },
            ],
            success: `Published the claim ${value} for ${spelling} with your endorsement.`,
            saved:
              "The claim is signed and saved here. Delivery is not finished. See Not delivered.",
            committed: () => {
              if (typeof claim.action.word === "string")
                forgetWord(claim.action.word);
            },
            // The word page opens only if the reader did not go elsewhere.
            after: (_result, navigationBefore) => {
              if (navigationCount() === navigationBefore)
                navigate(`${routes.word(spelling)}?fresh=1`);
            },
          });
        },
        { class: "btn btn-primary" },
      );
      preview.append(el("div", { class: "actions" }, go));
      previewBox.append(preview);
    } catch (error) {
      if (seen !== generation || !context.live()) return;
      competition.replaceChildren(p(describe(error), "notice"));
    } finally {
      if (seen === generation) submit.disabled = false;
    }
  });
}

/** A pair ID names a word and a rafsi, but the ID alone does not spell them. The local packages resolve it. */
async function resolvePair(
  app: App,
  pair: string,
  signal: AbortSignal,
  coreReady?: Promise<boolean>,
  manifest?: PackageDownloadOptions["manifest"],
): Promise<(RafsiWord & { snapshot: string }) | null> {
  const preferred = app.session.preferences.definitionLanguage;
  // An unusable package does not hide a usable package of another
  // language. Its error is raised only when no package names the pair.
  let invalid: PackageValidationError | null = null;
  async function pick(language: string) {
    try {
      let found: RafsiWord | undefined;
      const match = (entry: PackageEntryV2, id: string) => {
        if (found) return;
        for (const rafsi of entry.rafsi)
          if (rafsiPairId(id, rafsi) === pair) {
            found = { spelling: entry.word.spelling, language, rafsi };
            break;
          }
      };
      const loaded = await packageFor(app, language, signal, match, coreReady, manifest);
      if (coreReady && !(await coreReady)) return null;
      if (!loaded || loaded.pkg.version !== 2 || (manifest && loaded.pkg.snapshot !== manifest.snapshot)) return null;
      if (!loaded.fresh) {
        // A failed download can leave a candidate from a checked prefix.
        found = undefined;
        requireSavedEntriesList(loaded.pkg);
        const readRow = savedRowReader(loaded.pkg, language);
        const claims = savedRafsiClaims(match);
        const spellings = savedSpellingChecks();
        const entries = loaded.pkg.entries;
        for (let i = 0; i < entries.length; i++) {
          const entry = readRow(entries[i]) as PackageEntryV2;
          if (entry.rafsi.length) claims.add(entry);
          else spellings.add(entry.word.spelling);
        }
        claims.finish();
        spellings.finish();
      }
      return found ? { ...found, snapshot: loaded.pkg.snapshot } : null;
    } catch (error) {
      if (!(error instanceof PackageValidationError)) throw error;
      invalid ??= error;
      return null;
    }
  }
  const first = await pick(preferred);
  if (coreReady && !(await coreReady)) return null;
  if (first) return first;
  if (app.session.storageAvailable)
    for (const key of await app.store.keys("packages").catch(() => [])) {
      if (key === preferred) continue;
      const other = await pick(key);
      if (coreReady && !(await coreReady)) return null;
      if (other) return other;
    }
  if (invalid) throw invalid;
  return null;
}
/** `/rafsi-pair/<pair ID>`: the word and rafsi of one pair, with its judgment control. */
export async function rafsiPairPage(
  route: Route,
  context: RenderContext,
  app: App,
  coreReady?: Promise<boolean>,
) {
  const { main } = context;
  main.className = "surface-word";
  const personal = wantsRankingInputs(app);
  const choice = getPreferredView();
  const pair = (route.segments[1] ?? "").trim();
  if (!/^jvr1:[0-9a-f]{64}$/.test(pair)) {
    if (coreReady && !(await coreReady)) return;
    if (!context.live()) return;
    context.title("Rafsi pair");
    main.append(
      el("h1", { class: "page", text: "Rafsi pair unavailable" }),
      p("This link does not name a rafsi pair ID.", "notice"),
    );
    return;
  }
  context.title("Rafsi pair");
  const found = await resolvePair(app, pair, context.signal, coreReady, context.update?.manifest);
  if (coreReady && !(await coreReady)) return;
  if (!context.live()) return;
  if (!found) {
    main.append(
      el("h1", { class: "page", text: "Rafsi pair unavailable" }),
      p(
        "A pair ID names a word and a rafsi. Lookup did not resolve this pair, so its word and rafsi are unknown here.",
        "notice",
      ),
      el("p", { class: "fingerprint", text: pair }),
    );
    return;
  }
  context.title(`Rafsi ${found.rafsi} for ${found.spelling}`);
  main.append(
    el(
      "div",
      { class: "word-head" },
      el(
        "h1",
        { lang: "jbo" },
        el("span", { class: "rafsi", text: found.rafsi }),
      ),
      text("rafsi pair", "meta"),
    ),
    el(
      "p",
      { class: "muted", style: "margin-top:6px" },
      text(`${found.rafsi} ← `),
      link(found.spelling, routes.word(found.spelling, found.language), {
        lang: "jbo",
        class: "touch-link",
      }),
      text(" · "),
      link(`all words with ${found.rafsi}`, routes.rafsi(found.rafsi), {
        class: "touch-link",
      }),
    ),
  );
  const card = await pairCard(app, context, found, found.rafsi, personal, choice, found.snapshot);
  if (context.live())
    main.append(card, el("p", { class: "fingerprint", text: pair }));
}
