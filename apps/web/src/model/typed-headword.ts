import {
  fitsComponentSpelling,
  fitsSavedComponent,
  PACKAGE_RAFSI_LIMIT,
  PackageValidationError,
  rafsiPair,
  validPackageRafsi,
} from "../data/saved-package.ts";
/**
 * Production transitions for headword and builder state.
 * See docs/typed-headword-state.md for fields, events, and invariants.
 */
import {
  analyzeWord,
  authorSpelling,
  buildLujvo,
  morphologyProfile,
  rafsiPairId,
  wordId,
  stripAcuteAccents,
  type LujvoCandidate,
  type LujvoResult,
  type LujvoRequest,
  type MorphologyProfile,
  type RecoveredPart,
} from "../../../../packages/core/src/browser.ts";
import type { CachedPackage } from "../data/search.ts";
import type {
  Compound,
  Formation,
  LexicalKind,
  PackageEntry,
  PackageEntryV2,
} from "./types.ts";
import type { Draft } from "./draft.ts";
import {
  componentId,
  compoundMetadata,
  newLujvoState,
  manualFormation,
  syncFormationSources,
  normalizeLujvoEvidence,
  rememberLujvoEvidence,
  isZeiLujvoState,
  isZeiCompound,
  type LujvoComponentState,
  type LujvoState,
} from "./builders.ts";

import { detectWord, supportsJoins } from "./word-form.ts";
export { detectWord } from "./word-form.ts";

export const typedWord = (spelling: string) => authorSpelling(spelling);
/** Keep authored fields and flag evidence and annotations after a spelling edit. */
export function changeTypedWord(draft: Draft, spelling: string) {
  const previousSpelling = typedWord(draft.spelling);
  const changed = typedWord(draft.spelling) !== typedWord(spelling);
  const state = draft.lujvo;
  if (changed && state?.typedOrigin) state.ordinarySpelling = "";
  if (
    draft.lujvo?.components.length &&
    !draft.lujvo.typedOrigin &&
    draft.lujvo.ordinarySpelling === undefined
  )
    draft.lujvo.ordinarySpelling = typedWord(draft.spelling);
  draft.spelling = spelling;
  draft.typedSpelling = typedWord(spelling) || null;
  if (!changed) return;
  draft.publishAcknowledged = [];
  if (state?.typed || state?.typedOrigin) {
    leaveTypedMode(
      state,
      !!state.typedOrigin ||
        (typedWord(state.typed ?? "") === previousSpelling &&
          !!matchingJoinedReading(state, previousSpelling)),
    );
    state.acknowledged = [];
  }
  if (
    draft.compound ||
    draft.formation ||
    draft.places.length ||
    draft.glosses.length
  )
    draft.review = [...new Set([...draft.review, "spelling"])];
}

/** New word advances the current draft. It does not replace its content. */
export function continueWithWord(draft: Draft) {
  if (typedWord(draft.spelling))
    draft.typedSpelling = typedWord(draft.spelling);
  draft.step = Math.max(draft.step, 2) as Draft["step"];
}

/** Apply a type choice after the caller confirms any evidence loss. */
export function selectWordKind(draft: Draft, kind: LexicalKind | null) {
  if (
    draft.kind !== kind &&
    ((kind !== "lujvo" && draft.compound) ||
      (kind !== "gismu" && draft.formation))
  ) {
    if (kind !== "lujvo") draft.compound = null;
    if (kind !== "gismu") {
      draft.formation = null;
      for (const row of draft.gismu?.rows ?? []) delete row.sourceReview;
    }
    if (!draft.compound && !draft.formation) draft.evidenceForm = null;
  }
  draft.kind = kind;
  delete draft.autoDetectedKind;
  draft.review = draft.review.filter((field) => field !== "word type");
}

/** Apply explicit evidence removal without discarding builder inputs. */
export function clearWordEvidence(draft: Draft) {
  if (draft.lujvo) reconcileLujvoRows(draft.lujvo);
  draft.compound = null;
  draft.formation = null;
  draft.evidenceForm = null;
  draft.publishAcknowledged = [];
}

function rowParts(state: LujvoState) {
  return state.components.map((component) => ({
    id: component.id,
    rafsi: component.locked,
  }));
}

/** Release restored boundaries only after their actual rows or rafsi change. */
export function reconcileLujvoRows(state: LujvoState) {
  normalizeLujvoEvidence(state);
  if (state.restoredSpelling && state.restoredProfile)
    rememberLujvoEvidence(state, state.restoredSpelling, state.restoredProfile);
  if (
    !state.typedOrigin &&
    state.restoredJoinParts &&
    ((state.restoredProfile !== undefined &&
      state.profile !== state.restoredProfile) ||
      state.components.length !== state.restoredJoinParts.length ||
      state.components.some(
        (component, index) =>
          component.id !== state.restoredJoinParts![index].id ||
          component.locked !== state.restoredJoinParts![index].rafsi,
      ))
  ) {
    state.restoredReleased = true;
    delete state.joins;
    delete state.restoredJoinParts;
    delete state.restoredSpelling;
    delete state.restoredProfile;
  }
}

/** A changed profile returns restored ordinary boundaries to automatic joins. */
export function selectLujvoProfile(
  state: LujvoState,
  profile: MorphologyProfile,
) {
  if (state.typedOrigin) return;
  if (state.profile !== profile) state.profileChosen = true;
  state.profile = profile;
  reconcileLujvoRows(state);
}

/** Apply a row control and release construction before the next save or build. */
export function editLujvoRows(
  state: LujvoState,
  edit: (rows: LujvoComponentState[]) => void,
) {
  edit(state.components);
  reconcileLujvoRows(state);
}

/** A source choice changes attribution while its exact part and row stay fixed. */
export function selectLujvoSource(
  state: LujvoState,
  index: number,
  source: LujvoComponentState | string,
): boolean {
  const row = state.components[index];
  if (typeof source !== "string") {
    const next = { ...source, id: row.id, locked: row.locked };
    if (!fitsSavedComponent(next)) return false;
    state.components[index] = next;
    return true;
  }
  const spelling = typedWord(source);
  if (spelling && !fitsComponentSpelling(spelling)) return false;
  Object.assign(row, {
    spelling,
    kind: detectWord(spelling).kind,
    definition: null,
    definitions: [],
    claims: [],
  });
  if (spelling) delete row.unresolvedSource;
  else row.unresolvedSource = "Link a source word if you know it.";
  return true;
}

/** Record a confirmed gismu choice and keep the previous component inputs. */
export function selectGismuSpelling(
  draft: Draft,
  spelling: string,
  formation: Formation,
  evidenceOnly = false,
) {
  const typed =
    evidenceOnly && draft.spelling === spelling ? draft.typedSpelling : null;
  draft.compound = null;
  draft.formation = null;
  changeTypedWord(draft, spelling);
  draft.typedSpelling = typed;
  draft.formation = formation;
  draft.evidenceForm = spelling;
}

/** Form accepts changed source inputs as manual evidence without old scores. */
export function useManualForm(draft: Draft) {
  if (
    draft.kind === "gismu" &&
    draft.gismu &&
    (!draft.formation || syncFormationSources(draft))
  ) {
    draft.formation = manualFormation(draft.gismu.rows, draft.gismu.reason);
    if (draft.formation) draft.evidenceForm = draft.spelling;
  }
  draft.step = Math.max(draft.step, 4) as Draft["step"];
}

function matchingJoinedReading(state: LujvoState, spelling: string) {
  if (!spelling) return undefined;
  const analysis = detectWord(spelling, state.profile);
  return analysis.readings.find(
    (parts) =>
      parts.length === state.components.length &&
      parts.every(
        (part, index) => part.text === state.components[index].locked,
      ) &&
      state.joins?.length === parts.length - 1 &&
      state.joins.every(
        (join, index) => join === (parts[index + 1].join_before ?? ""),
      ),
  );
}

function leaveTypedMode(state: LujvoState, keepJoins: boolean) {
  const spelling = state.typed;
  delete state.typedOrigin;
  delete state.typed;
  delete state.typedReading;
  delete state.readingIndex;
  state.selected = null;
  if (keepJoins && state.joins) {
    state.restoredJoinParts = rowParts(state);
    state.restoredSpelling = spelling;
    state.restoredProfile = state.profile;
    if (spelling) rememberLujvoEvidence(state, spelling, state.profile);
  } else {
    delete state.joins;
    delete state.restoredJoinParts;
    delete state.restoredSpelling;
    delete state.restoredProfile;
  }
}

/** Partial Undo cannot bind restored typed rows to a later edited headword. */
export function reconcileLujvoUndo(draft: Draft, original?: LujvoState | null) {
  const state = draft.lujvo;
  if (!state) return;
  if (
    state.typedOrigin &&
    (state.typed !== typedWord(draft.spelling) ||
      draft.typedSpelling !== state.typed ||
      state.profileChosen ||
      !exactTypedConstruction(state))
  ) {
    const keepJoins =
      exactTypedConstruction(state) &&
      !!matchingJoinedReading(state, state.typed ?? "");
    leaveTypedMode(state, keepJoins);
    if (original?.typedOrigin && original.typed)
      rememberLujvoEvidence(state, original.typed, original.profile, true);
    state.ordinarySpelling = "";
  }
  reconcileLujvoRows(state);
}

function matchingLockedReading(state: LujvoState, spelling: string) {
  if (!spelling) return undefined;
  const analysis = detectWord(spelling, state.profile);
  return analysis.readings.find(
    (parts) =>
      parts.length === state.components.length &&
      parts.every(
        (part, index) => part.text === state.components[index].locked,
      ),
  );
}

function signedComponent(
  component: Compound["components"][number],
  profile: MorphologyProfile,
  zei = false,
): LujvoComponentState {
  const locked =
    component.rafsi && fitsComponentSpelling(component.rafsi)
      ? component.rafsi
      : null;
  if (!fitsComponentSpelling(component.word.spelling)) {
    return {
      id: componentId(),
      spelling: "",
      kind: "other",
      definition: null,
      definitions: [],
      claims: [],
      locked,
      gloss: "",
      unresolvedSource: "Link a source word if you know it.",
    };
  }
  // The rafsi of a compound part has its own rule. A claim can name fewer strings.
  const pair = zei ? null : rafsiPair(wordId(component.word), component.rafsi);
  return {
    id: componentId(),
    spelling: component.word.spelling,
    kind: detectWord(component.word.spelling, profile).kind,
    definition: component.definition,
    claims: pair ? [{ rafsi: component.rafsi, pair }] : [],
    locked,
    gloss: "",
  };
}

/** An exact surviving part keeps the author's complete source choice. */
function retainSources(
  components: LujvoComponentState[],
  previous: LujvoComponentState[],
  compound: Compound | null,
  profile: MorphologyProfile,
  wholeWord = false,
) {
  const used = new Set<LujvoComponentState>();
  const linked = (row: LujvoComponentState) =>
    !!row.spelling.trim() && !row.unresolvedSource;
  const compatible = (row: LujvoComponentState, rafsi: string | null) => {
    if (!linked(row) || row.locked !== null || !rafsi) return false;
    const analysis = analyzeWord(profile, row.spelling);
    return (
      analysis.kind !== "unknown" &&
      (row.claims.some((claim) => claim.rafsi === rafsi) ||
        analysis.normalized === rafsi ||
        (analysis.kind === "gismu" &&
          analysis.normalized?.slice(0, 4) === rafsi))
    );
  };
  return components.map((component, index) => {
    const same = previous[index];
    const remaining = previous.filter((row) => !used.has(row));
    const exact = remaining.filter(
      (row) =>
        row.locked === component.locked &&
        (!wholeWord ||
          detectWord(row.spelling, profile).normalized === component.locked),
    );
    const authoredExact = exact.filter(linked);
    const fallback = remaining.filter(
      (row) => !wholeWord && compatible(row, component.locked),
    );
    const atPosition = same && !used.has(same) ? same : undefined;
    const old =
      atPosition && authoredExact.includes(atPosition)
        ? atPosition
        : authoredExact.length === 1
          ? authoredExact[0]
          : atPosition && fallback.includes(atPosition)
            ? atPosition
            : fallback.length === 1
              ? fallback[0]
              : atPosition && exact.includes(atPosition)
                ? atPosition
                : exact.length === 1
                  ? exact[0]
                  : undefined;
    if (old) used.add(old);
    if (old && linked(old))
      return wholeWord
        ? { ...old, claims: [] }
        : old.locked === component.locked
          ? old
          : { ...old, locked: component.locked };
    const signed = compound?.components[index];
    if (signed?.rafsi === component.locked)
      return {
        ...signedComponent(
          signed,
          profile,
          !!compound && isZeiCompound(compound),
        ),
        ...(old ? { id: old.id } : {}),
      };
    if (authoredExact.length > 1 || fallback.length > 1)
      return {
        ...component,
        ...(old ? { id: old.id } : {}),
        spelling: "",
        kind: "other",
        definition: null,
        definitions: [],
        gloss: "",
        claims: [],
        unresolvedSource: "Choose a source word.",
      };
    return { ...component, ...(old ? { id: old.id } : {}) };
  });
}

function exactTypedConstruction(state: LujvoState): boolean {
  try {
    const candidates = buildLujvoState(state).candidates;
    return (
      candidates.length === 1 &&
      candidates[0].spelling === state.typed &&
      candidates[0].tokens.join("") === state.typed
    );
  } catch {
    return false;
  }
}

/** Reconcile a builder visit. No browser, storage, or provider work occurs here. */
export function prepareLujvoBuilder(
  draft: Draft,
  cached: CachedPackage | null,
) {
  let state = (draft.lujvo ??= newLujvoState());
  reconcileLujvoRows(state);
  const spelling = typedWord(draft.spelling);
  if (
    draft.compound &&
    draft.evidenceForm === spelling &&
    isZeiCompound(draft.compound) &&
    !state.components.length
  )
    draft.typedSpelling = spelling;
  const typedIdentity =
    !!draft.typedSpelling && typedWord(draft.typedSpelling) === spelling;
  const legacyTypedRows = !!state.typed && !state.typedOrigin;
  const legacyTypedIdentity =
    legacyTypedRows && typedWord(state.typed ?? "") === spelling;
  const retainedCompound =
    draft.compound && draft.evidenceForm === spelling ? draft.compound : null;
  if (legacyTypedIdentity && retainedCompound && !state.profileChosen)
    state.profile = morphologyProfile(retainedCompound.morphology);
  if (
    !state.typedOrigin &&
    state.components.length &&
    state.ordinarySpelling === undefined
  )
    state.ordinarySpelling = typedWord(state.typed ?? draft.spelling);
  if (
    (state.typed || state.typedOrigin) &&
    (!state.typedOrigin || !typedIdentity || state.typed !== spelling)
  )
    leaveTypedMode(
      state,
      state.typedOrigin
        ? !!matchingJoinedReading(state, state.typed ?? "")
        : legacyTypedIdentity && !!matchingJoinedReading(state, spelling),
    );

  if (retainedCompound) {
    const signedProfile = morphologyProfile(retainedCompound.morphology);
    rememberLujvoEvidence(state, spelling, signedProfile, true);
    // Empty rows request a complete new restoration, including signed boundaries.
    const empty = !state.components.length;
    if (empty) {
      delete state.restoredReleased;
      delete state.profileChosen;
      state.ordinarySpelling = spelling;
    }
    const profile =
      state.profileChosen && !state.typedOrigin ? state.profile : signedProfile;
    if (!state.typedOrigin && state.ordinarySpelling !== "")
      state.ordinarySpelling = spelling;
    const hydrate =
      !state.components.length ||
      (profile === "extended-v2" &&
        typedIdentity &&
        (state.typedOrigin || legacyTypedRows) &&
        (state.components.length !== retainedCompound.components.length ||
          state.components.some((component, index) => {
            const signed = retainedCompound.components[index];
            return (
              typedWord(component.spelling) !==
                typedWord(signed.word.spelling) ||
              (component.locked !== null && component.locked !== signed.rafsi)
            );
          })));
    state.profile = profile;
    reconcileLujvoRows(state);
    if (hydrate)
      state.components = retainSources(
        retainedCompound.components.map((component) =>
          signedComponent(component, profile, isZeiCompound(retainedCompound)),
        ),
        state.components,
        retainedCompound,
        profile,
        isZeiCompound(retainedCompound),
      );
    const retainedLocks =
      state.components.length === retainedCompound.components.length &&
      state.components.every(
        (component, index) =>
          component.locked === retainedCompound.components[index].rafsi,
      );
    if (state.typedOrigin && (!typedIdentity || !retainedLocks))
      leaveTypedMode(state, false);
    if (
      supportsJoins(profile) &&
      retainedLocks &&
      !state.restoredReleased &&
      (hydrate || state.typedOrigin || legacyTypedIdentity)
    ) {
      const parts = detectWord(spelling, profile).readings.find(
        (parts) =>
          parts.length === state.components.length &&
          parts.every(
            (part, index) => part.text === state.components[index].locked,
          ),
      );
      if (parts)
        state.joins = parts.slice(1).map((part) => part.join_before ?? "");
    }
    if (
      isZeiCompound(retainedCompound) &&
      retainedLocks &&
      isZeiLujvoState(state)
    ) {
      state.typedOrigin = true;
      state.typed = spelling;
      draft.typedSpelling = spelling;
    }
  }
  // An ordinary profile choice never changes the word's retained analysis evidence.
  const savedProfile = state.restoredEvidenceHistory?.find(
    (entry) => entry.spelling === spelling,
  )?.profile;
  const analysisProfile = retainedCompound
    ? morphologyProfile(retainedCompound.morphology)
    : (savedProfile ?? "extended-v4");
  const analysis = typedIdentity ? detectWord(spelling, analysisProfile) : null;
  if (
    (!retainedCompound || state.ordinarySpelling === "") &&
    state.ordinarySpelling !== spelling &&
    analysis?.kind === "lujvo" &&
    state.typed !== spelling
  ) {
    const next = typedLujvoState(
      spelling,
      analysis.readings[0],
      cached,
      analysisProfile,
    );
    next.unaddedPart = state.unaddedPart;
    if (state.restoredEvidenceHistory)
      next.restoredEvidenceHistory = structuredClone(
        state.restoredEvidenceHistory,
      );
    next.components = retainSources(
      next.components,
      state.components,
      retainedCompound,
      next.profile,
      isZeiLujvoState(next),
    );
    if (exactTypedConstruction(next)) state = draft.lujvo = next;
    else {
      // Historical analyzers can accept joins their constructor cannot produce.
      // Keep ordinary controls available so the author can choose another profile.
      state.components = next.components;
      if (!state.profileChosen) state.profile = analysisProfile;
      // Missing dictionary sources can become available on the next visit.
      state.ordinarySpelling = linkedSources(next) ? spelling : "";
      state.restoredReleased = true;
      delete state.joins;
      delete state.restoredJoinParts;
      delete state.restoredSpelling;
      delete state.restoredProfile;
    }
  }
  if (state.typedOrigin && !exactTypedConstruction(state)) {
    leaveTypedMode(state, false);
    state.ordinarySpelling = spelling;
    state.restoredReleased = true;
  }
  if (
    !state.typedOrigin &&
    !state.restoredReleased &&
    (state.joins || (!supportsJoins(state.profile) && !state.profileChosen))
  ) {
    const matches = supportsJoins(state.profile)
      ? matchingJoinedReading
      : matchingLockedReading;
    const associated = [spelling, state.ordinarySpelling ?? ""].find((word) =>
      matches(state, word),
    );
    if (state.joins || associated) {
      state.restoredJoinParts ??= rowParts(state);
      state.restoredProfile ??= state.profile;
      if (!state.restoredSpelling && associated)
        state.restoredSpelling = associated;
      if (state.restoredSpelling)
        rememberLujvoEvidence(state, state.restoredSpelling, state.profile);
    }
  }
  if (isZeiLujvoState(state)) {
    for (const component of state.components) {
      component.claims = [];
      const known = sourceOptions(
        { text: component.locked ?? "", kind: "core", join_before: null },
        cached,
        true,
      ).find(
        (source) =>
          wordId({ language: "jbo", spelling: source.spelling }) ===
          wordId({ language: "jbo", spelling: component.spelling }),
      );
      if (known) component.definitions = known.definitions;
    }
  }
  return state;
}

/** Preview another ordinary candidate without replacing the headword or evidence. */
export function chooseLujvoAlternative(draft: Draft, spelling: string) {
  const state = draft.lujvo!;
  if (state.selected !== spelling) {
    state.acknowledged = [];
    draft.publishAcknowledged = [];
  }
  state.selected = spelling;
}

/** Record a confirmed form choice after the page checks conflicts and replacement. */
export function selectLujvoCandidate(
  draft: Draft,
  result: LujvoResult,
  candidate: LujvoCandidate,
  withMetadata: boolean,
) {
  const state = draft.lujvo!;
  if (
    !result.candidates.includes(candidate) ||
    morphologyProfile(result.morphology) !== state.profile ||
    candidate.parts.length !== state.components.length ||
    candidate.parts.some((part, index) => {
      const row = state.components[index];
      return (
        part.id !== row.id || (row.locked !== null && row.locked !== part.form)
      );
    })
  )
    throw new Error(
      "Rebuild the current components before choosing this form.",
    );
  const compound = withMetadata
    ? compoundMetadata(result, candidate, state.components, "")
    : null;
  draft.formation = null;
  if (draft.spelling !== candidate.spelling) draft.publishAcknowledged = [];
  draft.spelling = candidate.spelling;
  draft.typedSpelling = state.typedOrigin
    ? typedWord(candidate.spelling)
    : null;
  if (!state.typedOrigin) {
    delete state.typed;
    state.ordinarySpelling = typedWord(candidate.spelling);
  }
  draft.evidenceForm = withMetadata ? candidate.spelling : null;
  draft.compound = compound;
  state.selected = candidate.spelling;
  draft.step = Math.max(draft.step, 4) as Draft["step"];
}

interface IndexedSourceRow {
  index: number;
  entry: CachedPackage["entries"][number];
}

interface PackageSourceIndex {
  byPlain: Map<string, IndexedSourceRow[]>;
  byGismuPrefix: Map<string, Set<string>>;
  byRafsi: Map<string, Set<string>>;
}

// Package entry lists are immutable; index stripped headwords, gismu prefixes,
// and listed rafsi once per list so multi-part reconstruction and re-renders
// never rescan the package.
const packageSourceIndexes = new WeakMap<
  readonly CachedPackage["entries"][number][],
  PackageSourceIndex
>();

function sourceIndexFor(
  entries: readonly CachedPackage["entries"][number][],
): PackageSourceIndex {
  let index = packageSourceIndexes.get(entries);
  if (index) return index;
  const byPlain = new Map<string, IndexedSourceRow[]>();
  const byGismuPrefix = new Map<string, Set<string>>();
  const byRafsi = new Map<string, Set<string>>();
  const addKey = (map: Map<string, Set<string>>, key: string, plain: string) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(plain);
  };
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const plain = stripAcuteAccents(entry.word.spelling);
    let list = byPlain.get(plain);
    if (!list) {
      list = [];
      byPlain.set(plain, list);
    }
    list.push({ index: i, entry });
    if (entry.classification.kind === "gismu")
      addKey(byGismuPrefix, plain.slice(0, 4), plain);
    if ("issuer" in entry) {
      for (const rafsi of (entry as PackageEntryV2).rafsi)
        addKey(byRafsi, rafsi, plain);
    }
  }
  index = { byPlain, byGismuPrefix, byRafsi };
  packageSourceIndexes.set(entries, index);
  return index;
}

/** Possible source words remain choices. Dictionary order grants no source authority. */
export function sourceOptions(
  part: RecoveredPart,
  cached: CachedPackage | null,
  wholeWord = false,
) {
  const entries = cached?.entries;
  if (!entries?.length) return [];
  const index = sourceIndexFor(entries);
  const matchedPlains = new Set<string>();
  if (index.byPlain.has(part.text)) matchedPlains.add(part.text);
  if (!wholeWord) {
    if (part.text.length === 4) {
      const prefixes = index.byGismuPrefix.get(part.text);
      if (prefixes) for (const plain of prefixes) matchedPlains.add(plain);
    }
    const rafsiMatches = index.byRafsi.get(part.text);
    if (rafsiMatches) for (const plain of rafsiMatches) matchedPlains.add(plain);
  }
  if (!matchedPlains.size) return [];
  // Each byPlain bucket is already in ascending package event order. Walk each
  // matched bucket directly instead of joining and sorting all matching rows on
  // every call, and group all rows that share a canonical word ID before
  // enforcing the 128-byte component spelling limit so an over-long alias does
  // not drop its claims when another alias of the same word fits.
  interface WordAccumulator {
    firstIndex: number;
    lastIndex: number;
    component: LujvoComponentState;
    buckets: IndexedSourceRow[][];
    extraRows?: IndexedSourceRow[];
  }
  const addRow = (
    component: LujvoComponentState,
    identity: string,
    entry: PackageEntry,
  ) => {
    const spelling = entry.word.spelling;
    if (
      !fitsComponentSpelling(component.spelling) &&
      fitsComponentSpelling(spelling)
    ) {
      component.spelling = spelling;
    }
    component.definitions!.push({
      event: entry.event,
      summary: entry.plain_text,
    });
    const listed =
      !wholeWord && "issuer" in entry ? (entry as PackageEntryV2).rafsi : [];
    for (const rafsi of listed)
      if (!component.claims.some((claim) => claim.rafsi === rafsi)) {
        if (
          component.claims.length === PACKAGE_RAFSI_LIMIT ||
          !validPackageRafsi(rafsi)
        )
          throw new PackageValidationError();
        component.claims.push({ rafsi, pair: rafsiPairId(identity, rafsi) });
      }
  };
  const words = new Map<string, WordAccumulator>();
  for (const plain of matchedPlains) {
    const rows = index.byPlain.get(plain);
    if (!rows) continue;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const entry = row.entry;
      const identity = wordId(entry.word);
      const existing = words.get(identity);
      if (!existing) {
        const component: LujvoComponentState = {
          id: componentId(),
          spelling: entry.word.spelling,
          kind: entry.classification.kind,
          definition: null,
          definitions: [],
          gloss: entry.glosses[0]?.text ?? "",
          locked: part.text,
          claims: [],
        };
        addRow(component, identity, entry);
        words.set(identity, {
          firstIndex: row.index,
          lastIndex: row.index,
          component,
          buckets: [rows],
        });
      } else if (!existing.extraRows && row.index > existing.lastIndex) {
        if (existing.buckets[existing.buckets.length - 1] !== rows)
          existing.buckets.push(rows);
        addRow(existing.component, identity, entry);
        existing.lastIndex = row.index;
      } else {
        if (!existing.extraRows) {
          existing.extraRows = existing.buckets.flatMap((bucket) =>
            bucket.filter(
              (candidate) => wordId(candidate.entry.word) === identity,
            ),
          );
        }
        existing.extraRows.push(row);
      }
    }
  }
  for (const [identity, acc] of words) {
    if (!acc.extraRows) continue;
    acc.extraRows.sort((a, b) => a.index - b.index);
    const first = acc.extraRows[0];
    const component: LujvoComponentState = {
      id: acc.component.id,
      spelling: first.entry.word.spelling,
      kind: first.entry.classification.kind,
      definition: null,
      definitions: [],
      gloss: first.entry.glosses[0]?.text ?? "",
      locked: part.text,
      claims: [],
    };
    for (const row of acc.extraRows) addRow(component, identity, row.entry);
    acc.firstIndex = first.index;
    acc.component = component;
  }
  return [...words.values()]
    .filter((acc) => fitsSavedComponent(acc.component))
    .sort(
      (a, b) =>
        a.component.spelling.localeCompare(b.component.spelling) ||
        a.firstIndex - b.firstIndex,
    )
    .map((acc) => acc.component);
}

/** Hydrate exact rafsi and boundaries. A missing source stays explicitly unresolved. */
export function typedLujvoState(
  spelling: string,
  parts: RecoveredPart[],
  cached: CachedPackage | null,
  profile: MorphologyProfile = "extended-v4",
) {
  const zei =
    parts.length > 1 &&
    parts.slice(1).every((part) => part.join_before === " zei ");
  const displayed =
    zei && stripAcuteAccents(spelling) !== spelling
      ? buildLujvo({
          profile,
          components: parts.map((part, index) => ({
            id: String(index),
            spelling: part.text,
            kind: "other",
          })),
          joins: parts.slice(1).map(() => " zei "),
          spelling,
        }).candidates[0]?.tokens.filter((_, index) => index % 2 === 0)
      : undefined;
  return {
    ...newLujvoState(),
    profile,
    typedOrigin: true as const,
    typed: spelling,
    selected: spelling,
    joins: parts.slice(1).map((part) => part.join_before ?? ""),
    components: parts.map((part, index) => {
      const choices = sourceOptions(part, cached, zei);
      const display = displayed && authorSpelling(displayed[index] ?? "");
      if (choices.length === 1)
        return display &&
          fitsComponentSpelling(display) &&
          stripAcuteAccents(display) !== display &&
          stripAcuteAccents(display) === stripAcuteAccents(choices[0].spelling)
          ? { ...choices[0], spelling: display }
          : choices[0];
      const locked = fitsComponentSpelling(part.text) ? part.text : null;
      if (zei) {
        const zeiSpelling =
          display && fitsComponentSpelling(display)
            ? display
            : (locked ?? "");
        return {
          id: componentId(),
          spelling: zeiSpelling,
          kind: zeiSpelling ? detectWord(part.text, profile).kind : "other",
          definition: null,
          definitions: [],
          gloss: "",
          claims: [],
          locked,
          ...(zeiSpelling
            ? {}
            : { unresolvedSource: "Link a source word if you know it." }),
        };
      }
      return {
        id: componentId(),
        spelling: "",
        kind: "other",
        definition: null,
        gloss: "",
        claims: [],
        locked,
        unresolvedSource: choices.length
          ? "Choose a source word."
          : "Link a source word if you know it.",
      };
    }),
  };
}

/** Construct morphology from exact locks. Blank source fields create no attribution. */
export function typedLujvoRequest(state: import("./builders.ts").LujvoState) {
  return {
    profile: state.profile,
    components: state.components,
    joins: supportsJoins(state.profile) ? state.joins : undefined,
    spelling: supportsJoins(state.profile)
      ? state.typedOrigin
        ? state.typed
        : state.restoredSpelling
      : undefined,
  };
}
/** Keep exact presentation after older profiles validate the same normalized construction. */
const presentationLetter = (letter: string) => {
  if (letter === ",") return "";
  if (letter === "h" || letter === "H" || letter === "’") return "'";
  return /[A-Z]/.test(letter) ? letter.toLowerCase() : letter;
};

export function buildLujvoState(
  state: LujvoState,
  options: Pick<LujvoRequest, "inventory" | "limits"> = {},
): LujvoResult {
  const result = buildLujvo({ ...typedLujvoRequest(state), ...options });
  const spelling = state.typedOrigin ? state.typed : state.restoredSpelling;
  if (!spelling || supportsJoins(state.profile)) return result;
  const analysis = analyzeWord(state.profile, spelling);
  const exact = result.candidates.find(
    (candidate) =>
      analysis.kind === "lujvo" &&
      analysis.normalized === candidate.spelling &&
      candidate.tokens.join("") === candidate.spelling &&
      analysis.readings.some(
        (parts) =>
          parts.length === candidate.parts.length &&
          parts.length === candidate.recovered.length &&
          parts.every(
            (part, index) =>
              part.text === candidate.parts[index].form &&
              part.text === candidate.recovered[index].text &&
              (part.join_before ?? "") ===
                (candidate.recovered[index].join_before ?? ""),
          ),
      ),
  );
  if (
    !exact ||
    Array.from(spelling, presentationLetter).join("") !== exact.spelling
  )
    throw new Error(
      "The saved spelling does not match a construction under its morphology profile.",
    );
  let offset = 0;
  const tokens = exact.tokens.map((token, index) => {
    const start = offset;
    let normalized = "";
    while (offset < spelling.length && normalized.length < token.length) {
      const letter = spelling[offset++];
      normalized += presentationLetter(letter);
    }
    if (normalized !== token)
      throw new Error(
        "The saved spelling does not match its construction tokens.",
      );
    if (index === exact.tokens.length - 1) offset = spelling.length;
    return spelling.slice(start, offset);
  });
  if (tokens.join("") !== spelling)
    throw new Error(
      "The saved spelling does not match its construction tokens.",
    );
  return { ...result, candidates: [{ ...exact, spelling, tokens }] };
}

export function linkedSources(
  state: import("./builders.ts").LujvoState,
): boolean {
  return state.components.every(
    (component) =>
      !!component.spelling.trim() &&
      !component.unresolvedSource &&
      (!isZeiLujvoState(state) ||
        detectWord(component.spelling, state.profile).normalized ===
          component.locked),
  );
}
