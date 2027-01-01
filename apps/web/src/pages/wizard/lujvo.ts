import { onePress } from "../../lib/double-press.ts";
import { richField } from "../../components/rich-field.ts";
import { packageWordEntries } from "../../data/search.ts";
import { normalizeAcuteDisplay } from "../../../../../packages/morphology/src/accents.ts";
import { kindLabel } from "../../model/types.ts";
import {
  detectWord,
  typedWord,
  prepareLujvoBuilder,
  reconcileLujvoRows,
  editLujvoRows,
  chooseLujvoAlternative,
  selectLujvoSource,
  selectLujvoCandidate,
  selectLujvoProfile,
  linkedSources,
  buildLujvoState,
  sourceOptions,
} from "../../model/typed-headword.ts";
import { currentDraft } from "../../model/assistance.ts";
import { assistanceAction } from "../../components/assistance.ts";
import { uncounted } from "../../components/cutoff.ts";
/**
 * Step 3A: the lujvo builder. Ordered component rows with rafsi choices and
 * locks, the scored candidates of the shared morphology core, recovered parts,
 * complete rafsi conflicts from the local package, and the preserved meaning.
 */
import {
  analyzeWord,
  authorSpelling,
  BuilderError,
  rafsiPairId,
  wordId,
  stripAcuteAccents,
  type LujvoCandidate,
  type LujvoResult,
  type MorphologyProfile,
} from "../../../../../packages/core/src/browser.ts";
import {
  el,
  inlineProse,
  p,
  text,
  button,
  link,
  field,
  icon,
  describe,
  type Field,
} from "../../lib/dom.ts";
import {
  navigate,
  routes,
  type RenderContext,
  type Route,
} from "../../app/router.ts";
import type { App } from "../../app/context.ts";
import { getWord } from "../../data/api.ts";
import type { Draft } from "../../model/draft.ts";
import type { CachedPackage, LocalHit } from "../../data/search.ts";
import {
  fitsComponentSpelling,
  fitsSavedComponent,
  INVALID_PACKAGE_MESSAGE,
  PACKAGE_RAFSI_LIMIT,
  rafsiPair,
  validPackageRafsi,
} from "../../data/saved-package.ts";
import {
  cappedHitEntries,
  distinctHitRafsi,
  searchPackage,
  summarizeHitEntries,
} from "../../data/package-search.ts";
import { keepTyped } from "../../model/typed-fields.ts";
import { plural } from "../../lib/format.ts";
import {
  savedInventory,
  savedPackages,
  componentId,
  compoundMetadata,
  inventoryCoverage,
  lujvoConflictKey,
  isZeiLujvoState,
  enterChoice,
  type LujvoComponentState,
  type ShownPartRow,
  type ShownPartSearch,
} from "../../model/builders.ts";
import {
  actionBar,
  confirmKindChange,
  DraftSaver,
  focusNamedRow,
  loadDraft,
  packageChangeNotice,
  stepBar,
} from "./common.ts";

function originLabel(origin: string): string | null {
  switch (origin) {
    case "stem":
      return "stem, before another part";
    case "final":
      return "whole gismu, last part";
    case "core":
      return "whole word, extended profile";
    default:
      return null;
  }
}
export async function lujvoPage(
  route: Route,
  context: RenderContext,
  app: App,
) {
  const { main } = context;
  context.title("Add a word: Build the lujvo");
  main.className = "surface-wizard";
  const draft = await loadDraft(app, { signal: context.signal });
  if (!context.live()) return;
  if (!draft) {
    navigate("/new/meaning", { replace: true });
    return;
  }
  const saver = new DraftSaver(app, draft);
  // Changes made while opening the builder are saved like any other edit.
  if (!saver.autosave(() => confirmKindChange(draft, "lujvo"))) {
    navigate("/new/type", { replace: true });
    return;
  }
  const notice = packageChangeNotice(app, context, saver);
  const saved = await savedPackages(app.store);
  if (!context.live()) return;
  // An unusable saved package shows its message, and the builder goes on
  // with the best usable package or none, so parts can be added as entered.
  // The inventory walks every row of the chosen package through the core,
  // so the source lookups below read only words that the core accepts.
  const {
    selected,
    inventory,
    invalid: packageInvalid,
  } = savedInventory(saved);
  const knownClaimPairs = new Set(inventory.claims.map((claim) => claim.pair));
  const cached = selected?.pkg ?? null;
  let restoredInvalid = false;
  for (const row of draft.lujvo?.components ?? []) {
    if (fitsSavedComponent(row)) continue;
    restoredInvalid = true;
    const locked =
      row.locked && fitsComponentSpelling(row.locked) ? row.locked : null;
    Object.assign(row, {
      spelling: "",
      kind: "other",
      definition: null,
      definitions: [],
      gloss: "",
      claims: [],
      locked,
      unresolvedSource: "Link a source word if you know it.",
    });
  }
  let state;
  try {
    state = saver.autosave(() => prepareLujvoBuilder(draft, cached));
  } catch (error) {
    main.append(p(String(error), "notice"));
    return;
  }
  const zei = isZeiLujvoState(state);
  const fixedParts = !!state.typed || zei;
  const builderCurrent = () => {
    const morphology =
      result?.morphology ??
      analyzeWord(state.profile, state.components[0]?.spelling ?? "broda")
        .morphology;
    const scoring = result?.scoring ?? {
      id: `https://github.com/int19h/jbovlacku/blob/main/docs/morphology.md#${state.profile === "cll" ? "cll" : "extended"}-lujvo-scoring`,
      version: "1",
    };
    return {
      ...currentDraft(draft),
      spelling: chosenCandidate()?.spelling ?? draft.spelling,
      compound: !linkedSources(state)
        ? null
        : result && chosenCandidate()
          ? compoundMetadata(result, chosenCandidate()!, state.components, "")
          : state.components.length
            ? {
                components: state.components.map((c) => ({
                  word: { language: "jbo" as const, spelling: c.spelling },
                  definition: c.definition,
                  rafsi: c.locked ?? "",
                })),
                morphology,
                scoring,
                score: null,
                notes: [],
              }
            : null,
    };
  };
  main.append(stepBar(draft, 3), notice);
  const columns = el("div", { class: "two-col" });
  const section = el("section", { "aria-labelledby": "h1", class: "main-col" });
  section.append(
    el("h1", { id: "h1", class: "page", text: "Build the lujvo" }),
  );
  if (packageInvalid) section.append(p(INVALID_PACKAGE_MESSAGE, "notice"));
  if (restoredInvalid)
    section.append(
      p("A saved source exceeded the builder limits. Choose the source again.", "notice"),
    );
  section.append(
    el(
      "p",
      { class: "muted", style: "margin:6px 0 16px" },
      text("for "),
      el("bdi", { text: draft.meaning || "(no meaning yet)" }),
    ),
  );
  if (fixedParts) {
    section.append(
      p(
        zei
          ? `These words form ${state.typed ?? state.restoredSpelling} with zei. Choose exact source definitions when known. The words and joins stay fixed.`
          : `Link the source words of ${state.typed}. Its rafsi and joins stay fixed. Fill every source to save compound metadata, or continue without it.`,
        "small",
      ),
    );
  }
  if (state.profile === "extended-v2")
    section.append(p("Saved morphology: extended version 2.", "meta"));
  if (state.profile === "extended")
    section.append(p("Saved morphology: extended version 3.", "meta"));
  // Profile.
  const profileGroup = el("div", {
    class: "seg",
    role: "radiogroup",
    "aria-label": "Morphology profile",
  });
  for (const [value, label] of [
    ...(state.profile === "extended-v2"
      ? [["extended-v2", "Extended version 2 (saved record)"]]
      : []),
    ["cll", "CLL rules"],
    ...(state.profile === "extended"
      ? [["extended", "Extended version 3 (saved record)"]]
      : []),
    ["extended-v4", "Extended: whole-word parts"],
  ] as const) {
    const input = el("input", { type: "radio", name: "profile", value });
    input.checked = state.profile === value;
    input.disabled = fixedParts;
    const wrapper = el(
      "label",
      { class: input.checked ? "on" : "" },
      input,
      text(label),
    );
    input.addEventListener("change", () => {
      selectLujvoProfile(state, value as MorphologyProfile);
      for (const l of profileGroup.querySelectorAll("label"))
        l.classList.toggle("on", l.querySelector("input")!.checked);
      saver.touch();
      rebuild();
    });
    profileGroup.append(wrapper);
  }
  section.append(el("div", { style: "margin-bottom:6px" }, profileGroup));
  if (!zei)
    section.append(
      p(
        "CLL rules use short rafsi, gismu stems, and whole gismu in the last position, with the joins of CLL 4.11 and the scores of CLL 4.12. The extended profile also joins whole brivla with 'y, y, or y' and gives a shape outside the CLL table rank zero. That extension is audited jbotci behavior, not CLL text.",
        "meta",
      ),
    );
  if (fixedParts) profileGroup.closest("div")!.hidden = true;
  // Component rows.
  const list = el("ol", {
    class: "parts",
    "aria-label": "Components",
    style:
      "list-style:none;margin:12px 0 0;padding:0;display:flex;flex-direction:column;gap:10px",
  });
  section.append(list);
  const addRow = el("div", {
    style:
      "display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;margin-top:12px",
  });
  const addField = field("Add a part", {
    placeholder: "word or recognized fu'ivla",
    spellcheck: false,
    lang: "jbo",
    labelClass: "sr",
    wrapperClass: "",
  });
  addField.input.style.flex = "1 1 200px";
  addField.input.value = state.unaddedPart ?? "";
  const setPart = (value: string) => {
    addField.input.value = value;
    if (value.trim()) state.unaddedPart = value;
    else delete state.unaddedPart;
  };
  const addResults = el("ul", {
    class: "similar",
    style: "list-style:none;margin:6px 0 0;padding:0",
    "aria-label": "Matching words",
  });
  addRow.append(addField.wrapper);
  section.append(addRow, addResults);
  // A text from before the parts were fixed stays until the author removes it.
  if (fixedParts) addRow.hidden = !addField.input.value;
  addResults.hidden = fixedParts;
  if (!cached && !fixedParts) {
    section.append(
      el(
        "p",
        { class: "meta" },
        text(
          packageInvalid
            ? "The saved search package is invalid, so word search is unavailable here. Download another package in "
            : "No usable local package is available for word search here. Download one in ",
        ),
        link("Settings", routes.preferences),
        text(", or add a form as entered."),
      ),
    );
  }
  if (!fixedParts)
    section.append(
      assistanceAction(app, draft, saver, context, {
        key: "components",
        label: "Suggest components",
        operation: "lujvo",
        profile: "components",
        current: builderCurrent,
      }),
      assistanceAction(app, draft, saver, context, {
        key: "lujvo",
        label: "Suggest a lujvo",
        operation: "lujvo",
        current: builderCurrent,
      }),
    );
  // Result card and alternatives.
  const resultCard = el("div", {
    class: "card",
    style: "margin-top:20px",
    "aria-live": "polite",
    role: "region",
    "aria-label": "Result",
  });
  const alternatives = el("div", { style: "margin-top:16px" });
  section.append(resultCard, alternatives);
  // Right column.
  const aside = el("aside", {
    class: "side-col",
    style: "display:flex;flex-direction:column;gap:14px",
  });
  const definitionField = richField("Current definition", {
    main: true,
    multiline: true,
    rows: 4,
    value: draft.text,
    structured: () => draft.structured,
    places: () =>
      draft.frameMode === "none"
        ? []
        : draft.places.map((place) => place.index),
    operands: () => draft.operands.map((operand) => operand.id),
    lang: draft.language,
  });
  definitionField.input.addEventListener("input", () => {
    draft.text = definitionField.input.value;
    draft.definitionInitialized = true;
    draft.numberingApproved = false;
    saver.touch();
  });
  aside.append(
    el(
      "div",
      { class: "card" },
      el("h2", { class: "section", style: "margin-top:0", text: "Definition" }),
      definitionField.wrapper,
      p(
        "Your own words stay until you change them. A new form never rewrites them.",
        "meta",
      ),
    ),
    el(
      "div",
      { class: "card" },
      p("Preserved meaning", "meta"),
      el(
        "p",
        { style: "margin-top:4px" },
        el("bdi", { text: draft.meaning || "(no meaning yet)" }),
      ),
      assistanceAction(app, draft, saver, context, {
        key: "definition",
        label: "Draft definition for this form",
        operation: "definition",
        current: builderCurrent,
      }),
    ),
  );
  columns.append(section, aside);
  main.append(columns);
  // Search for parts.
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let partSearch = 0;
  let shown: ShownPartSearch | null = null;
  const queryIdentityOf = (raw: string): string | null => {
    try {
      return wordId({
        language: "jbo",
        spelling: authorSpelling(raw),
      });
    } catch {
      return null;
    }
  };
  const renderSearch = async () => {
    const request = ++partSearch;
    addResults.replaceChildren();
    shown = null;
    const query = addField.input.value.trim();
    if (!query) return;
    const current = () =>
      context.live() &&
      request === partSearch &&
      addField.input.value.trim() === query;
    let hits: LocalHit[] = [];
    let answered = false;
    let failed = false;
    try {
      if (selected) {
        hits = (
          await searchPackage(selected.pkg, selected.language, [query], {
            limit: 6,
            signal: context.signal,
          })
        ).hits[0];
        answered = true;
      }
    } catch (error) {
      failed = true;
      if (current())
        addResults.append(el("li", { class: "notice", text: describe(error) }));
    }
    if (!current()) return;
    const rows: ShownPartRow[] = [];
    for (const hit of hits) {
      const fittingEntry =
        hit.fittingEntry !== undefined
          ? hit.fittingEntry
          : (hit.entries.find((row) =>
              fitsComponentSpelling(row.word.spelling),
            ) ?? null);
      const entry = fittingEntry ?? hit.entries[0];
      const displaySpelling = fittingEntry
        ? fittingEntry.word.spelling
        : hit.word.spelling;
      const fits = Boolean(fittingEntry);
      const kind =
        (entry.classification as { kind?: string } | null)?.kind ?? "other";
      // The request bounds hits, not the entries inside each hit: one word
      // can carry entries for the whole package, so the display reads at
      // most HIT_CONTENT_LIMIT entries per hit and names how many more the
      // hit carries. Real words keep far fewer, so their rows are unchanged.
      const shownEntries = cappedHitEntries(hit);
      const displayRafsi = distinctHitRafsi(shownEntries);
      const hidden = hit.entries.length - shownEntries.length;
      // The action needs the whole set, as on main: one synchronous step,
      // so concurrent Adds keep their click order and the component
      // survives immediate navigation. Nothing is silently truncated.
      const pushPart = () => {
        const id = hit.word_id;
        const claims = distinctHitRafsi(hit.entries);
        if (
          claims.length > PACKAGE_RAFSI_LIMIT ||
          !claims.every(validPackageRafsi)
        ) {
          addResults.replaceChildren(
            el("li", { class: "notice", text: INVALID_PACKAGE_MESSAGE }),
          );
          shown = null;
          return;
        }
        editLujvoRows(state, (componentRows) =>
          componentRows.push({
            id: componentId(),
            spelling: displaySpelling,
            kind,
            // A specific definition is recorded only when the author chooses one below.
            definition: null,
            definitions: summarizeHitEntries(hit.entries),
            gloss: entry.glosses[0]?.text ?? "",
            claims: claims.map((r) => ({
              rafsi: r,
              pair: rafsiPairId(id, r),
            })),
            locked: null,
          }),
        );
        setPart("");
        addField.input.focus();
        addResults.replaceChildren();
        shown = null;
        saver.touch();
        renderRows();
        rebuild();
      };
      rows.push({
        wordId: hit.word_id,
        add: fits ? pushPart : null,
        entered: false,
      });
      const item = el("li", { class: "similar-item" });
      item.append(
        el("span", { class: "hw", lang: "jbo", text: displaySpelling }),
        text(` ${kindLabel(kind)}`, "meta"),
        text(
          ` · ${
            entry.glosses
              .map((g) => g.text)
              .join(", ") || entry.plain_text.slice(0, 60)
          }`,
          "meta",
        ),
        displayRafsi.length
          ? text(` · rafsi ${displayRafsi.join(", ")}`, "meta")
          : text(" · no listed rafsi", "meta"),
        ...(hidden > 0
          ? [
              text(
                ` · also: ${plural(hidden, "other matching definition")}`,
                "meta",
              ),
            ]
          : []),
        fits
          ? button("Add", pushPart, {
              class: "btn btn-quiet",
              "aria-label": `Add ${displaySpelling}`,
            })
          : p("This spelling exceeds the builder limit of 128 bytes.", "meta"),
      );
      addResults.append(item);
    }
    // A recognized form without a dictionary entry.
    const analysis = analyzeWord(state.profile, query);
    const enteredSpelling = analysis.normalized
      ? stripAcuteAccents(query) !== query && analysis.kind === "cmevla"
        ? normalizeAcuteDisplay(query)
        : analysis.normalized
      : null;
    const enteredIdentity = enteredSpelling
      ? queryIdentityOf(enteredSpelling)
      : null;
    const enteredHit =
      enteredIdentity !== null
        ? hits.find((h) => h.word_id === enteredIdentity)
        : undefined;
    const hasEnteredHit = Boolean(enteredHit);
    const hasUsableEnteredHit = Boolean(
      enteredHit &&
        (enteredHit.fittingEntry !== undefined
          ? enteredHit.fittingEntry
          : enteredHit.entries.find((row) =>
              fitsComponentSpelling(row.word.spelling),
            )),
    );
    if (
      enteredSpelling &&
      enteredIdentity &&
      (stripAcuteAccents(query) === query || analysis.kind !== "unknown") &&
      !hasUsableEnteredHit &&
      (!hasEnteredHit || fitsComponentSpelling(enteredSpelling))
    ) {
      const item = el("li", { class: "similar-item" });
      const kind =
        analysis.kind === "fuhivla"
          ? "fuhivla"
          : analysis.kind === "gismu"
            ? "gismu"
            : analysis.kind === "lujvo"
              ? "lujvo"
              : analysis.kind === "cmavo"
                ? "cmavo"
                : analysis.kind === "cmevla"
                  ? "cmevla"
                  : "other";
      if (!fitsComponentSpelling(enteredSpelling)) {
        addResults.append(
          p("This spelling exceeds the builder limit of 128 bytes.", "notice"),
        );
        shown = { query, failed, rows };
        return;
      }
      const lookup =
        !answered || !selected
          ? "local dictionary lookup is unavailable"
          : hasEnteredHit
            ? "listed spelling exceeds the 128-byte builder limit"
            : packageWordEntries(
                  selected.pkg,
                  selected.language,
                  enteredIdentity,
                ).length
              ? "no exact match in these results"
              : "not in the local package";
      const addEntered = () => {
        editLujvoRows(state, (componentRows) =>
          componentRows.push({
            id: componentId(),
            spelling: enteredSpelling,
            kind,
            definition: null,
            gloss: "",
            claims: [],
            locked: null,
          }),
        );
        setPart("");
        addField.input.focus();
        addResults.replaceChildren();
        shown = null;
        saver.touch();
        renderRows();
        rebuild();
      };
      rows.push({
        wordId: null,
        add: addEntered,
        entered: true,
      });
      item.append(
        el("span", { class: "hw", lang: "jbo", text: enteredSpelling }),
        text(` ${kindLabel(kind)}, ${lookup}`, "meta"),
        analysis.diagnostics.length
          ? text(` · ${analysis.diagnostics[0]}`, "meta")
          : text(""),
        button("Add as entered", addEntered, {
          class: "btn btn-quiet",
          "aria-label": `Add ${enteredSpelling} as entered`,
        }),
      );
      addResults.append(item);
    }
    shown = { query, failed, rows };
  };
  addField.input.addEventListener("input", () => {
    setPart(addField.input.value);
    saver.touch();
    partSearch++;
    shown = null;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      void renderSearch();
    }, 200);
  });
  addField.input.addEventListener("keydown", async (event) => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229)
      return;
    event.preventDefault();
    if (event.repeat) return;
    const query = addField.input.value.trim();
    if (!query) return;
    let seen = true;
    if (searchTimer !== undefined || !shown || shown.query !== query) {
      seen = false;
      clearTimeout(searchTimer);
      searchTimer = undefined;
      const expected = partSearch + 1;
      await renderSearch();
      if (
        !context.live() ||
        expected !== partSearch ||
        addField.input.value.trim() !== query ||
        !shown ||
        shown.query !== query
      )
        return;
    }
    const decision = enterChoice(shown, queryIdentityOf(query), seen);
    if (decision.kind === "add") decision.row.add!();
    else if (decision.kind === "ambiguous")
      app.announce("Several words match. Choose one from the list.");
  });
  let result: LujvoResult | null = null;
  let failure: string | null = null;
  const chosenCandidate = (): LujvoCandidate | null => {
    if (!result?.candidates.length) return null;
    if (state.typed)
      return (
        result.candidates.find(
          (candidate) => candidate.spelling === state.typed,
        ) ?? null
      );
    return state.selected
      ? (result.candidates.find((c) => c.spelling === state.selected) ?? null)
      : result.candidates[0];
  };
  const conflictKeys = (candidate: LujvoCandidate) =>
    candidate.conflicts.map((c) =>
      lujvoConflictKey(
        candidate.spelling,
        c,
        candidate.conflicts,
        inventory.snapshot,
      ),
    );
  let unfinished: HTMLInputElement[] = [];
  /** The field acts when the author leaves it. Until then the draft keeps its text. */
  const keepUntilLeft = (
    { input, label }: Field<HTMLInputElement>,
    component: LujvoComponentState,
    key: "source" | "rafsi",
  ) => {
    const kept = component.typed?.[key];
    if (kept) {
      kept.label = label.textContent;
      input.value = kept.text;
      unfinished.push(input);
    }
    input.addEventListener("input", () => {
      const typed = { text: input.value, label: label.textContent };
      keepTyped(component, key, typed);
      saver.touch();
    });
  };
  const renderRows = () => {
    unfinished = [];
    list.replaceChildren();
    state.components.forEach((component, index) => {
      const row = result?.rows.find((r) => r.id === component.id);
      const item = el("li", {
        class: "card part",
        style:
          "position:relative;padding:14px 16px;display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center",
      });
      if (fixedParts) {
        const part = {
          text: component.locked ?? "",
          kind: "rafsi" as const,
          join_before: index ? (state.joins?.[index - 1] ?? "") : null,
        };
        const options = sourceOptions(part, cached, zei);
        item.append(
          el("strong", { lang: "jbo", text: component.locked ?? "" }),
          p(
            `Exact join before this part: ${index ? JSON.stringify(state.joins?.[index - 1] ?? "") : "none"}.`,
            "meta",
          ),
        );
        if (zei)
          item.append(
            link(
              component.spelling,
              routes.word(component.spelling),
              { lang: "jbo" },
            ),
          );
        if (!zei && options.length) {
          const source = field(`Source word for part ${index + 1}`, {
            options: [
              { value: "", label: "Choose a source word" },
              ...options.map((choice) => ({
                value: choice.spelling,
                label: `${choice.spelling} ${choice.gloss}`,
              })),
            ],
            value: component.unresolvedSource ? "" : component.spelling,
          });
          source.input.addEventListener("change", () => {
            const choice = options.find(
              (choice) => choice.spelling === source.input.value,
            );
            if (!choice || !selectLujvoSource(state, index, choice)) return;
            saver.touch();
            rebuild();
          });
          item.append(source.wrapper);
        }
        if (!zei) {
          const source = field(`Other source word for part ${index + 1}`, {
            value: options.some(
              (option) => option.spelling === component.spelling,
            )
              ? ""
              : component.spelling,
            lang: "jbo",
            spellcheck: false,
          });
          keepUntilLeft(source, component, "source");
          const sourceNotice = p("", "notice");
          sourceNotice.hidden = true;
          source.input.addEventListener("change", () => {
            if (!selectLujvoSource(state, index, source.input.value)) {
              sourceNotice.textContent =
                "This spelling exceeds the builder limit of 128 bytes.";
              sourceNotice.hidden = false;
              return;
            }
            sourceNotice.textContent = "";
            sourceNotice.hidden = true;
            keepTyped(state.components[index], "source");
            saver.touch();
            rebuild();
          });
          item.append(source.wrapper, sourceNotice);
          if (!options.length && !component.spelling)
            item.append(
              p(
                "No source word is linked. Enter one to record its attribution, or continue without compound metadata. The rafsi stays fixed.",
                "meta",
              ),
            );
        }
        if (component.definitions?.length) {
          const definition = field(
            `Exact definition of ${component.spelling}`,
            {
              options: [
                { value: "", label: "no specific definition" },
                ...component.definitions.map((entry) => ({
                  value: entry.event,
                  label: entry.summary,
                })),
              ],
              value: component.definition ?? "",
            },
          );
          definition.input.addEventListener("change", () => {
            editLujvoRows(state, (rows) => {
              rows[index].definition = definition.input.value || null;
            });
            saver.touch();
            rebuild();
          });
          item.append(definition.wrapper);
        }
        list.append(item);
        return;
      }
      const moves = el("div", {
        style: "display:flex;flex-direction:column;gap:2px",
      });
      const move = (delta: number) => {
        const target = index + delta;
        if (target < 0 || target >= state.components.length) return;
        editLujvoRows(state, (rows) => {
          [rows[index], rows[target]] = [rows[target], rows[index]];
        });
        saver.touch();
        renderRows();
        rebuild();
      };
      moves.append(
        button(icon("up", "", 16), () => move(-1), {
          class: "btn btn-quiet btn-icon",
          "aria-label": `Move ${component.spelling} up`,
          disabled: index === 0 ? true : undefined,
        }),
        button(icon("down", "", 16), () => move(1), {
          class: "btn btn-quiet btn-icon",
          "aria-label": `Move ${component.spelling} down`,
          disabled: index === state.components.length - 1 ? true : undefined,
        }),
      );
      const name = el("span", {
        style: "flex:1 1 160px;min-width:0;padding-right:52px",
      });
      name.append(
        el("strong", {
          lang: "jbo",
          style: "font-size:18px",
          text: component.spelling,
        }),
        text(` ${kindLabel(component.kind)}`, "meta"),
      );
      if (component.gloss) name.append(text(` ${component.gloss}`, "meta"));
      if (component.definitions?.length) {
        // The exact source definition is the author's choice, never the package order.
        const pick = el("select", {
          class: "inline-select",
          "aria-label": `Exact definition of ${component.spelling}`,
          style: "max-width:100%",
        });
        pick.append(
          el("option", {
            value: "",
            text: "no specific definition",
            selected: !component.definition,
          }),
        );
        for (const definition of component.definitions)
          pick.append(
            el("option", {
              value: definition.event,
              text: `${definition.event.slice(5, 13)}… ${definition.summary}`,
              selected: component.definition === definition.event,
            }),
          );
        pick.addEventListener("change", () => {
          editLujvoRows(state, (rows) => {
            rows[index].definition = pick.value || null;
          });
          saver.touch();
          rebuild();
        });
        name.append(el("br"), pick);
      } else if (component.definition)
        name.append(text(" · exact definition chosen", "meta"));
      const chips = el("fieldset", {
        style:
          "border:0;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:8px;flex:1 1 100%",
      });
      chips.append(
        el("legend", { class: "sr", text: `Rafsi for ${component.spelling}` }),
      );
      const choiceChip = (
        value: string | null,
        label: string,
        title: string | null,
      ) => {
        const input = el("input", {
          type: "radio",
          name: `choice-${component.id}`,
          value: value ?? "",
        });
        input.checked = component.locked === value;
        const wrapper = el(
          "label",
          {
            class: `chip${input.checked ? " on" : ""}`,
            lang: value ? "jbo" : undefined,
          },
          input,
          text(label),
        );
        if (title) wrapper.title = title;
        input.addEventListener("change", () => {
          editLujvoRows(state, (rows) => {
            rows[index].locked = value;
          });
          saver.touch();
          renderRows();
          rebuild();
        });
        return wrapper;
      };
      chips.append(
        choiceChip(null, "automatic", "Let the lowest score choose the form."),
      );
      for (const choice of row?.choices ?? []) {
        const label = originLabel(choice.origin);
        const chip = choiceChip(choice.form, choice.form, label);
        if (label)
          chip.append(
            text(
              ` ${choice.origin === "stem" ? "stem" : choice.origin === "final" ? "last" : "whole"}`,
              "meta",
            ),
          );
        chips.append(chip);
      }
      if (
        component.locked &&
        row &&
        !row.choices.some((choice) => choice.form === component.locked)
      )
        chips.append(
          choiceChip(
            component.locked,
            component.locked,
            ["This lock is not among the choices.", ...row.diagnostics].join(
              " ",
            ),
          ),
        );
      const known = field("Other rafsi you know", {
        value: component.claims
          .filter((c) => !knownClaimPairs.has(c.pair))
          .map((c) => c.rafsi)
          .join(", "),
        placeholder: "comma separated",
        labelClass: "meta",
        wrapperClass: "",
        spellcheck: false,
        lang: "jbo",
      });
      known.input.style.width = "12rem";
      known.label.append(
        el("span", { class: "sr", text: ` for part ${index + 1}` }),
      );
      keepUntilLeft(known, component, "rafsi");
      const knownNotice = p("", "notice");
      knownNotice.hidden = true;
      knownNotice.style.flexBasis = "100%";
      knownNotice.style.margin = "0";
      known.input.addEventListener("change", () => {
        const packaged = component.claims.filter((c) =>
          knownClaimPairs.has(c.pair),
        );
        const entered = [
          ...new Set(
            known.input.value
              .split(",")
              .map((s) => authorSpelling(s).toLowerCase())
              .filter(Boolean),
          ),
        ];
        const extra = entered.filter(
          (r) => !packaged.some((c) => c.rafsi === r),
        );
        if (packaged.length + extra.length > PACKAGE_RAFSI_LIMIT) {
          knownNotice.textContent = `A part can list at most ${PACKAGE_RAFSI_LIMIT} rafsi.`;
          knownNotice.hidden = false;
          return;
        }
        const id = wordId({ language: "jbo", spelling: component.spelling });
        const typed = extra.flatMap((rafsi) => {
          const pair = rafsiPair(id, rafsi);
          return pair ? [{ rafsi, pair }] : [];
        });
        if (typed.length !== extra.length) {
          knownNotice.textContent =
            "Each rafsi must be a valid spelling of at most 64 bytes.";
          knownNotice.hidden = false;
          return;
        }
        knownNotice.textContent = "";
        knownNotice.hidden = true;
        editLujvoRows(state, (rows) => {
          rows[index].claims = [...packaged, ...typed];
          keepTyped(rows[index], "rafsi");
        });
        saver.touch();
        rebuild();
        renderRows();
      });
      const remove = button(
        icon("close", "", 18),
        () => {
          editLujvoRows(state, (rows) => {
            rows.splice(index, 1);
          });
          saver.touch();
          renderRows();
          rebuild();
        },
        {
          class: "btn btn-quiet btn-icon",
          "aria-label": `Remove ${component.spelling}`,
        },
      );
      remove.style.position = "absolute";
      remove.style.top = "14px";
      remove.style.right = "16px";
      item.append(moves, name, chips, known.wrapper, remove, knownNotice);
      if (row?.diagnostics.length)
        item.append(
          el("p", {
            class: "meta",
            style: "flex-basis:100%;margin:0",
            text: row.diagnostics.join(" "),
          }),
        );
      list.append(item);
    });
    if (!state.components.length)
      list.append(
        el("li", { class: "meta", text: "No parts yet. Add at least two." }),
      );
    // These fields went away while the author typed.
    for (const input of unfinished)
      if (input.isConnected) input.dispatchEvent(new Event("change"));
  };
  const renderAlternatives = (candidate: LujvoCandidate | null) => {
    // Alternatives.
    if (
      result &&
      result.candidates.length &&
      (!candidate || result.candidates.length > 1)
    ) {
      const table = el("table", { class: "small" });
      table.append(
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { scope: "col", text: "Form" }),
            el("th", { scope: "col", text: "Parts" }),
            el("th", { scope: "col", class: "right", text: "Score" }),
            el("th", { scope: "col", text: "" }),
          ),
        ),
      );
      const tbody = el("tbody");
      for (const other of result.candidates) {
        const row = el("tr", {
          style:
            other.spelling === candidate?.spelling
              ? "background:var(--accent-soft)"
              : undefined,
        });
        row.append(
          el("td", {
            lang: "jbo",
            style: "font-weight:650",
            text: other.spelling,
          }),
          el("td", { lang: "jbo", text: other.tokens.join(" + ") }),
          el("td", { class: "right num", text: String(other.score) }),
          el(
            "td",
            { class: "right" },
            other.spelling === candidate?.spelling
              ? el("span", { class: "meta", text: "chosen", tabindex: "-1" })
              : button(
                  "Use",
                  () => {
                    chooseLujvoAlternative(draft, other.spelling);
                    saver.touch();
                    renderResult();
                    const target = alternatives.querySelector<HTMLElement>('[tabindex="-1"]') ?? resultCard.querySelector<HTMLElement>(".builder-form");
                    if (target) { target.tabIndex = -1; target.focus(); }
                  },
                  {
                    class: "btn btn-quiet",
                    "aria-label": `Use ${other.spelling}`,
                  },
                ),
          ),
        );
        tbody.append(row);
      }
      table.append(tbody);
      alternatives.append(
        el("h2", { class: "section", text: "Other forms from these parts" }),
        el(
          "div",
          {
            class: "table-scroll",
            tabindex: "0",
            role: "region",
            "aria-label": "Other forms",
          },
          table,
        ),
      );
      if (result.candidates.length >= 64)
        alternatives.append(p("Only the first 64 forms are listed.", "meta"));
    }
  };
  const renderResult = () => {
    resultCard.replaceChildren();
    alternatives.replaceChildren();
    if (state.selected && !chosenCandidate())
      resultCard.append(
        p(
          `${state.selected} is no longer a candidate. Choose a current form before you continue.`,
          "notice",
        ),
      );
    if (failure) {
      refreshPrimary();
      resultCard.append(p(failure, "notice"));
      return;
    }
    if (!result) {
      resultCard.append(p("Add at least two parts to build a lujvo.", "small"));
      refreshPrimary();
      return;
    }
    for (const line of result.diagnostics) resultCard.append(p(line, "small"));
    const candidate = chosenCandidate();
    if (!candidate) {
      if (!result.candidates.length)
        resultCard.append(
          p("No valid lujvo comes from these parts and choices.", "small"),
        );
      for (const r of result.rejected.slice(0, 6))
        resultCard.append(p(`${r.spelling}: ${r.reason}`, "meta"));
      renderAlternatives(null);
      refreshPrimary();
      return;
    }
    const headline = el("div", {
      class: "hw builder-form",
      lang: "jbo",
      "aria-label": `Form ${candidate.spelling}`,
    });
    for (const token of candidate.tokens)
      headline.append(
        el("span", {
          style: candidate.parts.some((pt) => pt.form === token)
            ? "text-decoration:underline;text-underline-offset:6px;text-decoration-thickness:2px"
            : "opacity:.6",
          text: token,
        }),
      );
    resultCard.append(headline);
    const scoreLine = p(
      zei
        ? "Zei links these whole words. No rafsi or construction score applies."
        : `Construction score ${candidate.score} under ${state.profile === "cll" ? "CLL 4.12" : "the extended scorer"}. A lower score reads more easily. It says nothing about who endorses a rafsi.`,
      "meta",
    );
    scoreLine.style.marginTop = "10px";
    resultCard.append(
      scoreLine,
      p(
        zei
          ? `Component words: ${candidate.recovered.map((part) => part.text).join(" · ")}.`
          : `Recovered parts: ${candidate.recovered.map((r) => (r.join_before ? `${r.join_before} + ` : "") + r.text).join(" + ")}. The form reads as one word and gives back the intended sequence.`,
        "small",
      ),
    );
    // Whether the spelling is taken is separate from rafsi conflicts. The
    // local package answers for its snapshot, and the server for the current one.
    const availability = el("p", { class: "small", role: "status" });
    const candidateId = wordId({
      language: "jbo",
      spelling: authorSpelling(candidate.spelling),
    });
    const taken = selected
      ? packageWordEntries(selected.pkg, selected.language, candidateId)
          .length > 0
      : false;
    availability.textContent = cached
      ? taken
        ? `Taken: ${candidate.spelling} is defined in the local package of snapshot ${cached.snapshot.slice(7, 19)}….`
        : `Not in the local package of snapshot ${cached.snapshot.slice(7, 19)}…. The package covers retained definitions in its language only.`
      : "Availability is unknown because there is no usable local package.";
    resultCard.append(availability);
    const checked = candidate.spelling;
    if (!state.typed)
      void getWord(candidateId, {
        signal: context.signal,
      })
        .then((word) => {
          if (!context.live() || chosenCandidate()?.spelling !== checked)
            return;
          // The server can still hold a definition that its answer does not list.
          availability.textContent += word.definitions.length
            ? ` The server defines ${checked} in snapshot ${word.snapshot.slice(7, 19)}….`
            : ` The server lists no definition written for ${checked} in this view, snapshot ${word.snapshot.slice(7, 19)}….${uncounted(word)}`;
        })
        .catch((error: unknown) => {
          if (!context.live() || chosenCandidate()?.spelling !== checked)
            return;
          availability.textContent += ` Server availability is unknown: ${describe(error)}.`;
        });
    if (candidate.unlisted.length)
      resultCard.append(
        p(
          inventory.snapshot && inventory.hasClaims
            ? `Rafsi ${candidate.unlisted.join(", ")} are not listed in the local package of snapshot ${inventory.snapshot.slice(7, 19)}….`
            : `Local claim coverage is unknown for rafsi ${candidate.unlisted.join(", ")}.`,
          "small",
        ),
      );
    const coverage = inventoryCoverage(inventory);
    if (!zei) resultCard.append(p(coverage, "meta"));
    if (candidate.conflicts.length) {
      const box = el("div", {
        class: "notice",
        role: "group",
        "aria-label": "Competing rafsi claims",
      });
      box.append(
        p(
          "Competing claims for the selected rafsi. Every retained claim in the package is listed, whatever its standing. Acknowledge each one to keep this form, choose another form, or change the parts.",
          "small",
        ),
      );
      const displayedClaims = new Set<string>();
      for (const conflict of candidate.conflicts) {
        const key = lujvoConflictKey(
          candidate.spelling,
          conflict,
          candidate.conflicts,
          inventory.snapshot,
        );
        // Several parts can share one retained claim and acknowledgment.
        if (displayedClaims.has(key)) continue;
        displayedClaims.add(key);
        const box2 = el("input", {
          type: "checkbox",
          id: `ack-${key.replace(/[^a-z0-9]/gi, "")}`,
        });
        box2.checked = state.acknowledged.includes(key);
        box2.addEventListener("change", () => {
          state.acknowledged = box2.checked
            ? [...new Set([...state.acknowledged, key])]
            : state.acknowledged.filter((k) => k !== key);
          draft.publishReviewer = app.session.identity;
          saver.touch();
          refreshPrimary();
        });
        box.append(
          el(
            "label",
            { ...onePress, class: "check", for: box2.id },
            box2,
            inlineProse(
              "The claimant link is part of the rafsi acknowledgment sentence.",
              text(`${conflict.rafsi} is also claimed by `),
              link(
                conflict.spelling,
                routes.word(conflict.spelling),
                { lang: "jbo" },
              ),
              text(". I keep this form."),
            ),
          ),
        );
      }
      resultCard.append(box);
    }
    renderAlternatives(candidate);
    refreshPrimary();
  };
  const rebuild = () => {
    failure = null;
    result = null;
    reconcileLujvoRows(state);
    if (state.components.length >= 2) {
      try {
        result = buildLujvoState(state, {
          inventory: { snapshot: inventory.snapshot, claims: inventory.claims },
          limits: { choice_product: 20000, results: 64 },
        });
      } catch (error) {
        failure =
          error instanceof BuilderError
            ? `The builder stopped: ${error.message}`
            : describe(error);
      }
    }
    renderRows();
    renderResult();
  };
  let bar: HTMLElement;
  const unacknowledged = (candidate: LujvoCandidate) =>
    conflictKeys(candidate).filter((k) => !state.acknowledged.includes(k));
  const refreshPrimary = () => {
    const primary = bar?.querySelector<HTMLButtonElement>(".btn-primary");
    if (!primary) return;
    const candidate = chosenCandidate();
    primary.textContent = `Use ${candidate?.spelling ?? "this form"}`;
    primary.disabled =
      !candidate ||
      unacknowledged(candidate).length > 0 ||
      !linkedSources(state);
    primary.title =
      candidate && unacknowledged(candidate).length
        ? "Acknowledge every competing claim first, or choose another form."
        : "";
  };
  const useCandidate = async (withMetadata: boolean) => {
    const candidate = chosenCandidate();
    if (
      !candidate ||
      !result ||
      (withMetadata &&
        (unacknowledged(candidate).length || !linkedSources(state)))
    )
      return;
    if (
      draft.formation &&
      !confirm(
        "Use this lujvo and remove the previous generation evidence? The prose and annotations stay.",
      )
    )
      return;
    if (
      draft.typedSpelling &&
      typedWord(draft.spelling) !== candidate.spelling &&
      !confirm(
        `Replace the typed spelling "${draft.spelling}" with "${candidate.spelling}"?`,
      )
    )
      return;
    selectLujvoCandidate(draft, result, candidate, withMetadata);
    saver.touch();
    if (!(await saver.flush())) return;
    navigate("/new/places");
  };
  bar = actionBar(saver, {
    back: { label: "Back", href: "/new/type" },
    extra: [
      ...(state.typed
        ? [
            button(
              "Continue without compound metadata",
              () => useCandidate(false),
              { class: "btn btn-quiet" },
            ),
          ]
        : []),
      link("Type the spelling yourself", "/new/form?manual=1", {
        class: "btn btn-quiet",
      }),
    ],
    primary: {
      label: "Use this form",
      disabled: true,
      action: () => useCandidate(true),
    },
  });
  main.append(bar);
  rebuild();
  if (addField.input.value && !fixedParts) void renderSearch();
  await focusNamedRow(route, context);
}
