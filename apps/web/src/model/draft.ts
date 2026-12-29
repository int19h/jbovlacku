import { numberMeaningParts } from "../../../../packages/core/src/place-assistance.ts";
import { editedRich, richHasContent, richValue } from "./rich-values.ts";
import { circledPlace } from "./place-glyphs.ts";
import {
  keepTyped,
  numberAdvice,
  type NumberKey,
  type TypedFields,
} from "./typed-fields.ts";
/**
 * The local definition draft. The wizard and the full editor edit the same
 * draft. Nothing here signs or sends. The draft keeps the original meaning
 * apart from the editable definition prose and preserves every structured field.
 */
import {
  authorSpelling,
  canonicalize,
  compareUtf8,
  interpretDefinition,
  isHttpsAddress,
  isLanguageTag as language,
  rafsiPairId,
  stripAcuteAccents,
  utf8,
  wordId,
} from "../../../../packages/core/src/browser.ts";
import {
  ADDRESS_RULE,
  refusedAddresses,
  signedAddress,
  signedAddresses,
  urlTarget,
} from "./address.ts";
import {
  abstractorProblem,
  checkRecord,
  invalidUnicode,
  rafsiClaim,
  rafsiProblem,
  recordProblem,
} from "./record-check.ts";
import {
  CIRCLED,
  countNodes,
  referencedPlaces,
  richTextToText,
  textToRichText,
} from "./richtext.ts";
import { wordFormFeedback, detectWord } from "./word-form.ts";
import { coreErrorText } from "../lib/core-error.ts";
import { placeGlyph } from "../lib/format.ts";
import { cloneAssistance } from "./assistance.ts";
import {
  syncFormationSources,
  normalizeLujvoEvidence,
  formationSourcesFromRows,
  sameFormationSources,
} from "./builders.ts";
import {
  lexicalKinds,
  type Arity,
  type Compound,
  type Default,
  type DefinitionBody,
  type Example,
  type Formation,
  type FormationSource,
  type Gloss,
  type LexicalKind,
  type Operand,
  type Place,
  type RafsiBody,
  type RichNode,
  type RichText,
  type SourceReference,
  type TypeHint,
  type TypeAlternative,
} from "./types.ts";

export const CC0_LICENSE = {
  expression: "CC0-1.0",
  url: "https://creativecommons.org/publicdomain/zero/1.0/",
  attribution: "",
} as const;
/** The source-rights reference that a revision of imported Lensisku text copies. */
export const LENSISKU_RIGHTS_REFERENCE: SourceReference = {
  label:
    "All content is public domain. By submitting content, you agree to place it in the public domain to the fullest extent allowed by local law.",
  url: "https://github.com/lojban/lensisku/blob/d5a12821ed1e8c24ede711b63625b0782d2f6ae8/frontend/src/locales/en.json#L362",
  event: null,
  locator: "footer.publicDomainNotice",
};
/** Shortcut choices for "Kind of thing". They are not a closed schema. */
export type KindChoice =
  | "unspecified"
  | "object"
  | "event"
  | "property"
  | "number"
  | "custom";
export const kindChoices: { value: KindChoice; label: string }[] = [
  { value: "unspecified", label: "unspecified" },
  { value: "object", label: "anything (referent)" },
  { value: "event", label: "event" },
  { value: "property", label: "property" },
  { value: "number", label: "number" },
  { value: "custom", label: "custom…" },
];
export function hintForChoice(choice: KindChoice): TypeHint | null {
  switch (choice) {
    case "object":
      return {
        alternatives: [
          { tags: ["referent"], abstractor: null, relation_arity: null },
        ],
        note: [],
      };
    case "event":
      return {
        alternatives: [
          { tags: ["event"], abstractor: "nu", relation_arity: null },
        ],
        note: [],
      };
    case "property":
      return {
        alternatives: [
          {
            tags: ["relation"],
            abstractor: "ka",
            relation_arity: { mode: "fixed", count: 1 },
          },
        ],
        note: [],
      };
    case "number":
      return {
        alternatives: [
          { tags: ["number"], abstractor: null, relation_arity: null },
        ],
        note: [],
      };
    default:
      return null;
  }
}
export function choiceForHint(hint: TypeHint | null): KindChoice {
  if (!hint) return "unspecified";
  for (const choice of ["object", "event", "property", "number"] as const)
    if (
      canonicalize(utf8(JSON.stringify(hintForChoice(choice)))) ===
      canonicalize(utf8(JSON.stringify(hint)))
    )
      return choice;
  return "custom";
}
export interface DraftDerivation extends TypedFields {
  word: string;
  definition: string | null;
  /** The source place number. Null until the author enters one. */
  place: number | null;
  explanation: RichText;
}
export interface DraftGloss {
  language: string;
  text: string;
  /** Null for no sense. An empty string comes only from a signed parent. */
  sense: string | null;
  /** An inherited row whose main field is empty. Kept exact until edited or removed. */
  fromParent?: true;
}
export interface DraftDefault {
  kind: "conventional" | "suggested";
  format: "lojban" | "prose";
  language: string;
  text: string;
  condition: RichText;
  explanation: RichText;
  /** An inherited row whose main field is empty. Kept exact until edited or removed. */
  fromParent?: true;
}
/**
 * Rich text fields of the draft hold the exact rich text value. The editor
 * shows each value in its text form and parses the text back only when the
 * author edits that field, so an untouched value never changes.
 */
export interface DraftPlace extends TypedFields {
  index: number;
  description: RichText;
  /** Every gloss keeps its own language and sense. */
  glosses: DraftGloss[];
  kind: KindChoice;
  /** Full type hint when kind is custom. The format allows one hint per place. */
  hint: TypeHint | null;
  /** The parent's exact hint, for a warning about retained annotations only. */
  parentHint?: TypeHint | null;
  /** Every derivation of this place, in order. */
  derivations: DraftDerivation[];
  defaults: DraftDefault[];
  constraints: RichText[];
  constraintIds?: string[];
  /** IDs of the empty constraints of the parent. An edit removes the ID. */
  parentConstraints?: string[];
}
export interface DraftExample {
  language: string;
  text: string;
  translation: RichText;
  notes: RichText;
  /** An inherited row whose main field is empty. Kept exact until edited or removed. */
  fromParent?: true;
}
/** A source row of the draft. The private flag never enters a signed body. */
export interface DraftSource extends SourceReference {
  /** An inherited row whose label is empty. Kept exact until edited or removed. */
  fromParent?: true;
}
import {
  normalizeSourceRow,
  sourceRowKey,
  type GismuState,
  type LujvoState,
} from "./builders.ts";
export interface DraftRafsiClaim {
  rafsi: string;
  rationale: string | RichText;
}
/**
 * One rafsi claim prepared for the reviewed group, with the actual word. The
 * review and the signature use this exact action and body; nothing rebuilds it
 * after unlock. `row` is the claim number the author sees in the editor.
 */
export interface PreparedRafsiClaim {
  row: number;
  rafsi: string;
  pair: string;
  rationale: RichText;
  action: ReturnType<typeof rafsiClaim>["action"];
  body: RafsiBody;
}
export interface DraftOperand extends TypedFields {
  id: string;
  category: string;
  description: RichText;
  minimum: number;
  maximum: number | null;
}
export type FrameMode = "none" | "fixed" | "variadic" | "context";
interface LiteralModeSnapshot {
  literal: RichText;
  structured: RichText;
  /** Earlier visible values that an undo can restore after renumbering. */
  previousLiterals?: RichText[];
}
/** Private source evidence survives draft reload and export, but never enters a signed body. */
export interface DraftFormationSource extends FormationSource {
  stem?: string | null;
  ipa?: string | null;
}
export interface DraftFormation extends Omit<Formation, "sources"> {
  sources: DraftFormationSource[];
}
export interface Draft extends TypedFields {
  /** A display copy of the independent saved index. Older drafts keep this for migration. */
  savedDrafts?: { key: string; label: string }[];
  /** The ordinary revision notice waits until the editor first shows it. */
  revisionNotice?: string[];
  /**
   * The revision of a draft that the app wrote by itself, for a link or Add a word.
   * Another request can replace the draft only while this is its present revision.
   * A save that does not renew it, and the first edit, end that for good.
   */
  untouched?: string;
  /** Private suggestions, logs, and undo records. These fields never enter a signed body. */
  ai?: import("./assistance.ts").AssistanceData;
  version: 2;
  id: string;
  /** Changes with every save. A publication commits one exact revision. */
  revision: string;
  createdAt: number;
  updatedAt: number;
  step: 1 | 2 | 3 | 4 | 5;
  /** Original meaning from step 1, kept apart from the editable prose. */
  meaning: string;
  /** Prevent automatic filling after the author edits or clears the definition. */
  definitionInitialized?: boolean;
  language: string;
  spelling: string;
  /** The exact spelling last entered by the author. */
  typedSpelling?: string | null;
  detectionFor?: string;
  /** An automatic preselection that the author has not accepted yet. */
  autoDetectedKind?: LexicalKind;
  kind: LexicalKind | null;
  selmaho: string[];
  /** Attributed morphology notes from the manual Form step. */
  formNotes: string | RichText;
  /** The definition. Structured mode reads typed circled numerals as place references. */
  text: RichText;
  structured: boolean;
  frameMode: FrameMode;
  /** True only after an explicit zero-place choice or a copy of that frame. */
  fixedZeroApproved: boolean;
  /** The frame role of the format. Revise keeps the parent's role. */
  frameRole: "predicate" | "constructed-predicate";
  variadicMinimum: number;
  places: DraftPlace[];
  tail: {
    description: RichText;
    kind: KindChoice;
    hint: TypeHint | null;
    parentHint?: TypeHint | null;
  } | null;
  frameConstraints: RichText[];
  /** Like the constraint fields of a place, for `frameConstraints`. */
  constraintIds?: string[];
  parentConstraints?: string[];
  glosses: DraftGloss[];
  notes: RichText;
  examples: DraftExample[];
  etymologyText: RichText;
  formation: DraftFormation | null;
  /** Empty source rows copied from authenticated history remain authored evidence. */
  retainedFormationSources?: number[];
  /** Explicit null pronunciations copied from signed history without builder state. */
  retainedWordIpaNullSources?: number[];
  compound: Compound | null;
  /** The spelling that the formation or compound evidence describes. */
  evidenceForm: string | null;
  sources: DraftSource[];
  labels: string[];
  operands: DraftOperand[];
  parents: string[];
  /** Set when the draft revises an imported publication. */
  revisedImport: { event: string; source: string } | null;
  rafsiClaims: DraftRafsiClaim[];
  /** Lujvo builder state, when the author opened the builder. */
  lujvo: LujvoState | null;
  /** Gismu generator state, when the author opened the generator. */
  gismu: GismuState | null;
  /** Publish reviews bound to the spelling, package snapshot, and known conflict group. */
  publishAcknowledged: string[];
  /** The key that was selected when the author gave these reviews. */
  publishReviewer?: string;
  /** Fields marked for review after a type or language change. */
  review: string[];
  /** Whether the author approved the current place numbering. */
  numberingApproved: boolean;
  /** Hides the place-count note for this local draft only. */
  placeCountNoteHidden?: boolean;
  /** Draft-only values for unchanged fields during a literal-mode cycle. */
  literalModeRestore?: Record<string, LiteralModeSnapshot>;
}
/** A rich field given as editor text or as rich text. */
type RichInput = string | RichText;
/** The draft shape that `newDraft` accepts: rich fields as text or rich text. */
export type DraftInput = Partial<
  Omit<
    Draft,
    | "text"
    | "notes"
    | "etymologyText"
    | "frameConstraints"
    | "tail"
    | "places"
    | "examples"
    | "operands"
  >
> & {
  text?: RichInput;
  notes?: RichInput;
  etymologyText?: RichInput;
  frameConstraints?: RichInput[];
  tail?: {
    description: RichInput;
    kind: KindChoice;
    hint: TypeHint | null;
    parentHint?: TypeHint | null;
  } | null;
  places?: PlaceInput[];
  examples?: (Omit<DraftExample, "translation" | "notes"> & {
    translation?: RichInput;
    notes?: RichInput;
  })[];
  operands?: (Omit<DraftOperand, "description"> & {
    description?: RichInput;
  })[];
};
export type PlaceInput = Omit<
  DraftPlace,
  "description" | "constraints" | "defaults" | "derivations"
> & {
  description?: RichInput;
  constraints?: RichInput[];
  defaults?: (Omit<DraftDefault, "condition" | "explanation"> & {
    condition?: RichInput;
    explanation?: RichInput;
  })[];
  derivations?: (Omit<DraftDerivation, "explanation"> & {
    explanation?: RichInput;
  })[];
};
/** Rich input to rich text. Text is read in the given mode. */
export function rich(
  value: RichInput | undefined,
  structured: boolean,
  local = true,
): RichText {
  if (value === undefined) return [];
  if (typeof value === "string")
    return editorToRichText(value, structured, local);
  return value;
}
function richPlace(place: PlaceInput, structured: boolean): DraftPlace {
  return {
    ...place,
    description: rich(place.description, structured),
    constraints: (place.constraints ?? []).map((c) => rich(c, structured)),
    defaults: (place.defaults ?? []).map((d) => ({
      ...d,
      condition: rich(d.condition, structured),
      explanation: rich(d.explanation, structured),
    })),
    derivations: (place.derivations ?? []).map((d) => ({
      ...d,
      explanation: rich(d.explanation, structured, false),
    })),
  };
}
export function newDraft(patch: DraftInput = {}): Draft {
  const now = Date.now();
  const structured = patch.structured ?? true;
  return {
    version: 2,
    id: "current",
    revision: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    step: 1,
    meaning: "",
    language: "en",
    spelling: "",
    kind: null,
    selmaho: [],
    formNotes: "",
    structured,
    frameMode: "none",
    fixedZeroApproved: false,
    frameRole: "predicate",
    variadicMinimum: 0,
    formation: null,
    compound: null,
    evidenceForm: null,
    sources: [],
    labels: [],
    parents: [],
    revisedImport: null,
    rafsiClaims: [],
    lujvo: null,
    gismu: null,
    publishAcknowledged: [],
    review: [],
    numberingApproved: false,
    ...patch,
    glosses: (patch.glosses ?? []).map((g) => ({
      ...g,
      language: g.language || patch.language || "en",
    })),
    text: rich(patch.text, structured),
    notes: rich(patch.notes, structured),
    etymologyText: rich(patch.etymologyText, structured, false),
    frameConstraints: (patch.frameConstraints ?? []).map((c) =>
      rich(c, structured),
    ),
    tail: patch.tail
      ? { ...patch.tail, description: rich(patch.tail.description, structured) }
      : null,
    places: (patch.places ?? []).map((pl) => ({
      ...richPlace(pl, structured),
      glosses: pl.glosses.map((g) => ({
        ...g,
        language: g.language || patch.language || "en",
      })),
    })),
    examples: (patch.examples ?? []).map((e) => ({
      ...e,
      translation: rich(e.translation, structured, false),
      notes: rich(e.notes, structured, false),
    })),
    operands: (patch.operands ?? []).map((o) => ({
      ...o,
      description: rich(o.description, structured),
    })),
  };
}
export function newPlace(index: number): DraftPlace {
  return {
    index,
    description: [],
    glosses: [],
    kind: "unspecified",
    hint: null,
    derivations: [],
    defaults: [],
    constraints: [],
  };
}
function assertFiniteDraftNumbers(value: unknown) {
  const pending = [value];
  const seen = new Set<object>();
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === "number" && !Number.isFinite(next))
      throw new Error("A draft number must be finite.");
    if (next && typeof next === "object" && !seen.has(next)) {
      seen.add(next);
      pending.push(...Object.values(next));
    }
  }
}
/** Keep invalid draft values editable when the strict core parser refuses them. */
export function interpretDraftDefinition<T>(body: unknown): T {
  try {
    assertFiniteDraftNumbers(body);
    return interpretDefinition<T>(body);
  } catch {
    return structuredClone(body) as T;
  }
}
export type DraftAlternative = TypeHint["alternatives"][number] & TypedFields;
/**
 * Fills fields that an older draft of this prototype lacks. Nothing is
 * dropped: the old single gloss and the old single derivation become
 * one-item lists.
 */
export function normalizeDraft(stored: Draft): Draft {
  const old = stored as unknown as DraftInput & {
    places: (PlaceInput & { gloss?: string; from?: DraftDerivation | null })[];
    original?: unknown;
  };
  const structured = old.structured ?? true;
  const nested = interpretDraftDefinition<DefinitionBody>({
    etymology: {
      formation: old.formation === undefined ? null : old.formation,
      compound: old.compound === undefined ? null : old.compound,
    },
    sources: old.sources === undefined ? [] : old.sources,
    frame: {
      places: (old.places ?? []).map((place) => ({
        type_hints: place.hint ? [place.hint] : [],
      })),
      tail: old.tail
        ? { type_hints: old.tail.hint ? [old.tail.hint] : [] }
        : null,
    },
  });
  const places: PlaceInput[] = (old.places ?? []).map((place, index) => {
    const { gloss, from, ...rest } = place as PlaceInput & {
      gloss?: string;
      from?: DraftDerivation | null;
    };
    return {
      ...rest,
      hint: nested.frame!.places[index].type_hints[0] ?? null,
      glosses:
        place.glosses?.map((gloss) => ({
          ...gloss,
          sense: gloss.sense ?? null,
        })) ??
        (gloss?.trim()
          ? [{ language: old.language ?? "en", text: gloss.trim(), sense: null }]
          : []),
      derivations:
        place.derivations?.map((derivation) => ({
          ...derivation,
          definition: derivation.definition ?? null,
        })) ?? (from ? [{ ...from, explanation: from.explanation ?? "" }] : []),
    };
  });
  const { original, ...rest } = old;
  void original;
  const gismu = old.gismu
    ? { ...old.gismu, rows: old.gismu.rows.map(normalizeSourceRow) }
    : null;
  // Give old undo snapshots the same row identities as the current draft.
  const ai = old.ai ? cloneAssistance(old.ai) : undefined;
  const sourceValue = (row: import("./builders.ts").GismuRowState) => {
    const { id, ...value } = normalizeSourceRow(row);
    void id;
    return JSON.stringify(
      Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
  };
  const matchingSource = (row: import("./builders.ts").GismuRowState) => {
    const languageRows =
      gismu?.rows.filter((current) => current.language === row.language) ?? [];
    const exact = languageRows.filter(
      (current) => sourceValue(current) === sourceValue(row),
    );
    return exact.length === 1
      ? exact[0]
      : languageRows.length === 1
        ? languageRows[0]
        : undefined;
  };
  for (const record of ai?.records ?? []) {
    const legacy = /^source-(\d+)-(.+)$/.exec(record.key);
    let migratedRow: import("./builders.ts").GismuRowState | undefined;
    if (legacy) {
      const snapshot = record.after?.gismu?.rows[Number(legacy[1])];
      migratedRow = matchingSource(
        snapshot ?? {
          language: legacy[2],
          name: "",
          word: "",
          input: "",
          weight: null,
        },
      );
      if (migratedRow) record.key = sourceRowKey(migratedRow);
    }
    for (const snapshot of [record.before, record.after]) {
      if (snapshot?.lujvo) normalizeLujvoEvidence(snapshot.lujvo);
      if (!snapshot?.gismu) continue;
      snapshot.gismu.rows = snapshot.gismu.rows.map((row, index) => {
        const current =
          legacy && index === Number(legacy[1])
            ? migratedRow
            : matchingSource(row);
        return normalizeSourceRow({
          ...row,
          id: row.id ?? current?.id,
        });
      });
    }
  }
  const draft = newDraft({
    ...rest,
    formation: nested.etymology.formation,
    compound: nested.etymology.compound,
    sources: nested.sources,
    glosses:
      old.glosses?.map((gloss) => ({ ...gloss, sense: gloss.sense ?? null })) ??
      [],
    operands:
      old.operands?.map((operand) => ({
        ...operand,
        maximum: operand.maximum ?? null,
      })) ?? [],
    tail: old.tail
      ? { ...old.tail, hint: nested.frame!.tail!.type_hints[0] ?? null }
      : null,
    gismu,
    ...(ai ? { ai } : {}),
    places,
    frameRole: old.frameRole ?? "predicate",
    evidenceForm:
      old.evidenceForm ??
      (old.formation || old.compound ? (old.spelling ?? "") : null),
  });
  if (draft.formation) draft.formation = { ...draft.formation };
  if (draft.lujvo) normalizeLujvoEvidence(draft.lujvo);
  syncFormationSources(draft);
  return draft;
}
/** Renumbers places 1 through N in their current order. */
export function renumber(places: DraftPlace[]): DraftPlace[] {
  return places.map((place, i) => ({ ...place, index: i + 1 }));
}
/** Why a place does not have the number that the author typed for it, or null. */
export function placeNumberAdvice(
  draft: Draft,
  place: DraftPlace,
): string | null {
  const typed = place.typed?.placeNumber;
  if (!typed) return null;
  const wrong = numberAdvice("placeNumber", typed);
  const taken =
    !wrong &&
    draft.places.find((p) => p !== place && p.index === Number(typed.text));
  return taken
    ? `Place ${taken.index} is already declared (${editorText(taken.description, draft.structured).trim() || "without a description"}). Give that place another number first.`
    : wrong || null;
}
/**
 * Gives each place of a context frame the number that the author typed for it,
 * when that number is valid and free. References follow their place.
 */
export function applyPlaceNumbers(draft: Draft): boolean {
  let moved = false;
  for (;;) {
    const place =
      draft.frameMode === "context" &&
      draft.places.find(
        (p) => p.typed?.placeNumber && !placeNumberAdvice(draft, p),
      );
    if (!place) break;
    const previous = place.index;
    place.index = Number(place.typed!.placeNumber!.text);
    keepTyped(place, "placeNumber");
    rewriteReferences(draft, (n) => (n === previous ? place.index : n));
    draft.places.sort((a, b) => a.index - b.index);
    if (place.index !== previous) draft.numberingApproved = false;
    moved = true;
  }
  return moved;
}
/** The fields that hold a typed text that is not their value. */
function typedProblems(draft: Draft): DraftProblem[] {
  // Only these two arities have a count.
  const alternatives = (hint?: TypeHint | null) =>
    ((hint?.alternatives ?? []) as DraftAlternative[]).filter(
      ({ relation_arity: arity }) => arity && arity.mode !== "context",
    );
  const owners: Record<string, TypedFields[]> = {
    operands: draft.operands,
    places:
      draft.frameMode === "none"
        ? []
        : draft.places.flatMap((place) => [
            place,
            ...place.derivations,
            ...alternatives(place.hint),
          ]),
    tail:
      draft.frameMode === "variadic"
        ? [draft, ...alternatives(draft.tail?.hint)]
        : [],
    formation: draft.kind === "gismu" ? (draft.gismu?.rows ?? []) : [],
    etymology: draft.kind === "lujvo" ? (draft.lujvo?.components ?? []) : [],
  };
  return Object.entries(owners).flatMap(([field, list]) =>
    list.flatMap((owner) =>
      Object.entries(owner.typed ?? {}).flatMap(([key, typed]) => {
        const blocking = field !== "etymology";
        // Only a context frame takes a typed place number.
        const message =
          key === "placeNumber"
            ? draft.frameMode === "context" &&
              placeNumberAdvice(draft, owner as DraftPlace)
            : blocking
              ? numberAdvice(key as NumberKey, typed)
              : typed.text.trim() &&
                `“${typed.text.trim()}” in “${typed.label}” is not in use yet.`;
        return message ? [{ field, row: typed.label, message, blocking }] : [];
      }),
    ),
  );
}
/** The highest place number used by the proposed numbering in any part. */
export function placeholderCount(meaning: string): number {
  return numberPlaceholders(meaning).count;
}
export interface NumberingPart {
  /** This part in the structured editor's text form, without its separator. */
  text: string;
  /** The distinct place numbers used in this part, in numeric order. */
  places: number[];
}
/** Proposes numbering within each semicolon part. The author approves it. */
export function numberPlaceholders(meaning: string): {
  text: string;
  count: number;
  parts: NumberingPart[];
} {
  const parts: NumberingPart[] = numberMeaningParts(meaning).map((part) => ({
    text: part.segments
      .map((segment) =>
        segment.place === undefined
          ? escapeLiteral(segment.text)
          : segment.text,
      )
      .join(""),
    places: part.places,
  }));
  return {
    text: parts.map((part) => part.text).join(";"),
    count: parts.reduce(
      (highest, part) => Math.max(highest, part.places.at(-1) ?? 0),
      0,
    ),
    parts,
  };
}
/** Counts declared predicate places, with one place for a repeating tail. */
export function declaredPlaceCount(
  draft: Pick<Draft, "frameMode" | "places" | "tail">,
): number {
  if (draft.frameMode === "none") return 0;
  return (
    draft.places.length +
    (draft.frameMode === "variadic" && draft.tail !== null ? 1 : 0)
  );
}
/** The search field of the lujvo builder. */
export const ADD_PART = "Add a part";
export interface DraftProblem {
  field: string;
  message: string;
  /** Repeated invalid nodes share one displayed problem but retain their count. */
  occurrences?: number;
  /** The exact rich field that a place-reference conversion can change. */
  richFieldKey?: string;
  /** The exact label of the control of an unfinished row, so a page can lead to it. */
  row?: string;
  /** Problems that block signing. Warnings do not. */
  blocking: boolean;
}
function referenceAdvice(spelling: string): string | null {
  try {
    return detectWord(spelling.toLowerCase()).kind === "unknown"
      ? "This reference spelling does not match a recognized Lojban word form. You can still publish it."
      : null;
  } catch {
    return "The reference spelling could not be checked. You can still publish it.";
  }
}
const lojbanWord = /^[a-z',.]+(?: [a-z',.]+)*$/u;
/**
 * Structured editing uses place and operand references, links, and code.
 * Code and links stay within one paragraph. Unmatched delimiters stay literal.
 */
const PARAGRAPH_BREAK = String.raw`(?:\r\n|\r(?!\n)|(?<!\r)\n)\s*(?:\r\n|\r(?!\n)|(?<!\r)\n)`;
const CODE_CONTENT = String.raw`(?!${PARAGRAPH_BREAK})(?:\\[^\r\n]|\\(?=[\r\n])|[^\x60\\])`;
const LINK_TARGET = String.raw`(?!${PARAGRAPH_BREAK})(?:\\[^\r\n]|\\(?=[\r\n])|[^\\\]|])`;
const LINK_LABEL = String.raw`(?!${PARAGRAPH_BREAK})(?:\\[^\r\n]|\\(?=[\r\n])|[^\\\]])`;
const TOKEN = new RegExp(
  String.raw`\\([\\\x60[{①-⑳㉑-㉟㊱-㊿])|([①-⑳㉑-㉟㊱-㊿])|\{place (\d{1,5})\}|\{operand ([a-z][a-z0-9_-]{0,31})\}|\x60((?:${CODE_CONTENT})*)\x60|\[\[((?:${LINK_TARGET})+)(?:\|((?:${LINK_LABEL})*))?\]\]`,
  "gu",
);
const unescape = (value: string, code = false) =>
  value.replace(code ? /\\([\\`])/gu : /\\([\\\]|`])/gu, "$1");
/** Use the existing URL syntax for a stored address without its two slashes. */
function editorUrl(value: string): string {
  if (/^https?:\/\//iu.test(value)) return value;
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}
/** Import legacy markup text. Line endings and plain whitespace normalize. */
export function editorToRichText(
  source: string,
  structured: boolean,
  local = true,
): RichText {
  source = source.replace(/\r\n?/gu, "\n");
  if (!structured) return textToRichText(source, false);
  const paragraphs: RichText = [];
  let nodes: RichNode[] = [];
  let pending = "";
  const flush = () => {
    if (pending) nodes.push(pending);
    pending = "";
  };
  const finishParagraph = () => {
    pending = pending.trimEnd();
    flush();
    if (nodes.length) paragraphs.push(nodes);
    nodes = [];
  };
  const tokens = new RegExp(`${TOKEN.source}|(${PARAGRAPH_BREAK})`, "gu");
  let index = 0;
  for (const match of source.matchAll(tokens)) {
    pending += source.slice(index, match.index);
    index = match.index! + match[0].length;
    const [
      ,
      escaped,
      circled,
      placeNumber,
      operand,
      code,
      target,
      label,
      paragraphBreak,
    ] = match;
    if (paragraphBreak !== undefined) {
      finishParagraph();
      continue;
    }
    if (escaped !== undefined) {
      pending += escaped;
      continue;
    }
    if (!local && (circled || placeNumber || operand)) {
      pending += match[0];
      continue;
    }
    flush();
    if (circled) nodes.push(circledPlace(circled)!);
    else if (placeNumber) nodes.push(Number(placeNumber));
    else if (operand) nodes.push({ operand });
    else if (code !== undefined) nodes.push({ code: unescape(code, true) });
    else {
      const raw = unescape(target);
      const url = urlTarget(raw);
      if (/^https?:\/\//iu.test(url.trim()))
        nodes.push({ url, label: label === undefined ? url : unescape(label) });
      else {
        const spelling = authorSpelling(raw);
        nodes.push({
          word: { language: "jbo", spelling },
          label: label === undefined ? spelling : unescape(label),
        });
      }
    }
  }
  pending += source.slice(index);
  finishParagraph();
  return paragraphs;
}
/** Escape syntax characters and literal place or operand tokens. */
function escapeLiteral(value: string): string {
  return value.replace(
    /[\\`[①-⑳㉑-㉟㊱-㊿]|\{(?=(?:place \d{1,5}|operand [a-z][a-z0-9_-]{0,31})\})/gu,
    (c) => `\\${c}`,
  );
}
const escapeInside = (value: string) => value.replace(/[\\\]|`]/gu, "\\$&");
/** Keep code and labels in one paragraph without changing their node type. */
const inlineBreaks = (value: string) =>
  value
    .replace(/\r\n?/gu, "\n")
    .replace(new RegExp(PARAGRAPH_BREAK, "gu"), "\n");
/** Project stored nodes into legacy markup for compatibility displays. */
export function richTextToEditor(value: RichText): string {
  return value
    .map((paragraph) => {
      const merged: RichNode[] = [];
      for (const node of paragraph) {
        const last = merged.length - 1;
        if (typeof node === "string" && typeof merged[last] === "string")
          merged[last] = (merged[last] as string) + node;
        else merged.push(node);
      }
      return merged
        .map((node) => {
          if (typeof node === "string") return escapeLiteral(node);
          if (typeof node === "number")
            return node <= 50 ? placeGlyph(node) : `{place ${node}}`;
          if ("word" in node)
            return node.label === node.word.spelling
              ? `[[${escapeInside(node.word.spelling)}]]`
              : `[[${escapeInside(node.word.spelling)}|${escapeInside(inlineBreaks(node.label))}]]`;
          if ("url" in node) {
            const target = urlTarget(node.url);
            const address = editorUrl(target);
            return node.label === node.url && address === target
              ? `[[${escapeInside(address)}]]`
              : `[[${escapeInside(address)}|${escapeInside(inlineBreaks(node.label))}]]`;
          }
          if ("code" in node)
            return `\`${inlineBreaks(node.code).replace(/[\\`]/gu, "\\$&")}\``;
          if ("operand" in node) return `{operand ${node.operand}}`;
          return "";
        })
        .join("");
    })
    .join("\n\n");
}
/** The literal text form of one place number. */
const literalPlace = (index: number) =>
  index <= 50 ? `\\${placeGlyph(index)}` : `\\{place ${index}}`;
/** The reference form of one place number. */
const referencePlace = (index: number) =>
  index <= 50 ? placeGlyph(index) : `{place ${index}}`;
/**
 * Maps place numbers in editor text, for removal, moves, and index edits.
 * The text is read with the token syntax, so a circled character inside
 * code, a link target, a link label, or an escape is not a reference and
 * stays as it is. A mapped reference keeps its referent.
 */
export function remapPlaces(
  text: string,
  map: (index: number) => number | "literal",
): string {
  return text.replace(TOKEN, (whole, _escaped, circled, placeNumber) => {
    if (!circled && !placeNumber) return whole;
    const index = circled
      ? circledPlace(circled as string)!
      : Number(placeNumber);
    const target = map(index);
    return target === "literal" ? literalPlace(index) : referencePlace(target);
  });
}
/**
 * Turns every place reference in editor text into a literal circled
 * character. The visible text stays the same, and nothing refers to a place.
 */
export function literalize(text: string): string {
  return remapPlaces(text, () => "literal");
}
/** One rich text field of the draft that can hold a place reference, with a label. */
export interface ReferenceField {
  label: string;
  key: string;
  get: () => RichText;
  set: (value: RichText) => void;
}
const transientRichIds = new WeakMap<object, Record<string, string>>();
const transientConstraintIds = new WeakMap<object, string[]>();
function transientIds<T>(
  cache: WeakMap<object, T>,
  owner: object,
  create: () => T,
): T {
  let ids = cache.get(owner);
  if (!ids) cache.set(owner, (ids = create()));
  return ids;
}
function richFieldKey(owner: object, property: string, persist = true): string {
  const metadata = owner as { richFieldIds?: Record<string, string> };
  const transient = transientIds<Record<string, string>>(
    transientRichIds,
    owner,
    () => ({}),
  );
  const key =
    metadata.richFieldIds?.[property] ??
    (transient[property] ??= crypto.randomUUID());
  if (!persist) return key;
  metadata.richFieldIds ??= {};
  return (metadata.richFieldIds[property] = key);
}
function constraintKey(owner: object, index: number, persist = true): string {
  const metadata = owner as { constraintIds?: string[] };
  const transient = transientIds(transientConstraintIds, owner, () => []);
  const key =
    metadata.constraintIds?.[index] ??
    (transient[index] ??= crypto.randomUUID());
  if (!persist) return key;
  metadata.constraintIds ??= [];
  return (metadata.constraintIds[index] = key);
}
/**
 * Rich fields with stable draft-only identities. Nonlocal fields are included
 * only for conversion of invalid saved references into literal text.
 */
export function referenceFields(
  draft: Draft,
  includeNonlocal = false,
): ReferenceField[] {
  const fields: ReferenceField[] = [
    {
      label: "the definition",
      key: richFieldKey(draft, "text"),
      get: () => draft.text,
      set: (v) => (draft.text = v),
    },
    {
      label: "the notes",
      key: richFieldKey(draft, "notes"),
      get: () => draft.notes,
      set: (v) => (draft.notes = v),
    },
  ];
  for (const place of draft.places) {
    fields.push({
      label: `the description of place ${place.index}`,
      key: richFieldKey(place, "description"),
      get: () => place.description,
      set: (v) => (place.description = v),
    });
    if (place.kind === "custom" && place.hint)
      fields.push({
        label: `the type note of place ${place.index}`,
        key: richFieldKey(place, "hintNote"),
        get: () => place.hint!.note,
        set: (v) => (place.hint!.note = v),
      });
    place.constraints.forEach((_, i) =>
      fields.push({
        label: `constraint ${i + 1} of place ${place.index}`,
        key: constraintKey(place, i),
        get: () => place.constraints[i],
        set: (v) => (place.constraints[i] = v),
      }),
    );
    place.defaults.forEach((d, i) =>
      fields.push(
        {
          label: `the condition of default ${i + 1} of place ${place.index}`,
          key: richFieldKey(d, "condition"),
          get: () => d.condition,
          set: (v) => (d.condition = v),
        },
        {
          label: `the explanation of default ${i + 1} of place ${place.index}`,
          key: richFieldKey(d, "explanation"),
          get: () => d.explanation,
          set: (v) => (d.explanation = v),
        },
      ),
    );
  }
  if (draft.tail) {
    fields.push({
      label: "the description of the repeated places",
      key: richFieldKey(draft.tail, "description"),
      get: () => draft.tail!.description,
      set: (v) => (draft.tail!.description = v),
    });
    if (draft.tail.kind === "custom" && draft.tail.hint)
      fields.push({
        label: "the type note of the repeated places",
        key: richFieldKey(draft.tail, "hintNote"),
        get: () => draft.tail!.hint!.note,
        set: (v) => (draft.tail!.hint!.note = v),
      });
  }
  draft.frameConstraints.forEach((_, i) =>
    fields.push({
      label: `frame constraint ${i + 1}`,
      key: constraintKey(draft, i),
      get: () => draft.frameConstraints[i],
      set: (v) => (draft.frameConstraints[i] = v),
    }),
  );
  draft.operands.forEach((o) =>
    fields.push({
      label: `the description of operand ${o.id || "without ID"}`,
      key: richFieldKey(o, "description"),
      get: () => o.description,
      set: (v) => (o.description = v),
    }),
  );
  if (includeNonlocal) {
    fields.push({
      label: "the etymology",
      key: richFieldKey(draft, "etymologyText"),
      get: () => draft.etymologyText,
      set: (v) => (draft.etymologyText = v),
    });
    draft.examples.forEach((example, i) =>
      fields.push(
        {
          label: `the translation of example ${i + 1}`,
          key: richFieldKey(example, "translation"),
          get: () => example.translation,
          set: (v) => (example.translation = v),
        },
        {
          label: `the notes of example ${i + 1}`,
          key: richFieldKey(example, "notes"),
          get: () => example.notes,
          set: (v) => (example.notes = v),
        },
      ),
    );
    draft.places.forEach((place) =>
      place.derivations.forEach((derivation, i) =>
        fields.push({
          label: `the explanation of derivation ${i + 1} of place ${place.index}`,
          key: richFieldKey(derivation, "explanation"),
          get: () => derivation.explanation,
          set: (v) => (derivation.explanation = v),
        }),
      ),
    );
  }
  return fields;
}
/**
 * Maps the place nodes of rich text. Every other node stays exactly as it
 * is. A node mapped to "literal" becomes the circled character as text, and
 * adjacent text joins into one node.
 */
export function remapRich(
  value: RichText,
  map: (index: number) => number | "literal",
): RichText {
  let changed = false;
  const mapped = value.map((paragraph) => {
    const out: RichNode[] = [];
    for (const node of paragraph) {
      let next: RichNode = node;
      if (typeof node === "number") {
        const target = map(node);
        if (target !== node) changed = true;
        // The literal text form of a place: the circled character, or the
        // explicit notation above 50, which the editor escapes as `\{place N}`.
        next =
          target === "literal"
            ? node <= 50
              ? placeGlyph(node)
              : `{place ${node}}`
            : target;
      }
      const last = out[out.length - 1];
      if (typeof next === "string" && typeof last === "string")
        out[out.length - 1] = last + next;
      else out.push(next);
    }
    return out;
  });
  return changed ? mapped : value;
}
/** The fields that refer to a place, by label. */
export function fieldsReferencing(draft: Draft, index: number): string[] {
  return referenceFields(draft)
    .filter((f) => referencedPlaces(f.get()).has(index))
    .map((f) => f.label);
}
/** Rewrites place references in every field, or in the selected field keys. */
export function rewriteReferences(
  draft: Draft,
  map: (index: number) => number | "literal",
  includeNonlocal = false,
  fieldKeys?: readonly string[],
) {
  for (const f of referenceFields(draft, includeNonlocal)) {
    if (fieldKeys && !fieldKeys.includes(f.key)) continue;
    const value = f.get();
    const saved = draft.literalModeRestore?.[f.key];
    const unchanged =
      !draft.structured && saved && matchesLiteral(value, saved);
    if (!draft.structured && saved) {
      const previousLiteral = saved.literal;
      const mapped = remapRich(saved.structured, map);
      saved.structured =
        mapped === saved.structured
          ? mapped
          : editedRich(mapped, saved.structured);
      saved.literal = remapRich(saved.structured, () => "literal");
      if (
        !unchanged &&
        !sameRich(previousLiteral, saved.literal) &&
        !saved.previousLiterals?.some((literal) =>
          sameRich(literal, previousLiteral),
        )
      ) {
        saved.previousLiterals ??= [];
        saved.previousLiterals.push(structuredClone(previousLiteral));
      }
      if (unchanged) f.set(structuredClone(saved.literal));
    }
    if (!unchanged && referencedPlaces(value).size) {
      const mapped = remapRich(value, map);
      if (mapped !== value) f.set(editedRich(mapped, value));
    }
  }
}
const sameRich = (a: RichText, b: RichText) =>
  JSON.stringify(a) === JSON.stringify(b);
function matchesLiteral(
  value: RichText,
  snapshot: LiteralModeSnapshot,
): boolean {
  return (
    sameRich(value, snapshot.literal) ||
    Boolean(
      snapshot.previousLiterals?.some((literal) => sameRich(value, literal)),
    )
  );
}
/** Return a legacy text view for imports and compatibility displays. */
export function editorText(value: RichText, structured: boolean): string {
  return structured ? richTextToEditor(value) : richTextToText(value);
}
/** The fields whose place references literal mode turns into circled characters. */
export function literalLoss(draft: Draft): string[] {
  return referenceFields(draft, true)
    .filter((f) => referencedPlaces(f.get()).size > 0)
    .map((f) => f.label);
}
/**
 * Reads the place notation inside text nodes as place references: circled
 * numerals, and `{place N}` above 50. Every other node stays.
 */
function structureStrings(value: RichText): RichText {
  return value.map((paragraph) =>
    paragraph.flatMap((node): RichNode[] => {
      if (typeof node !== "string") return [node];
      const out: RichNode[] = [];
      let index = 0;
      const pattern = /([①-⑳㉑-㉟㊱-㊿])|\{place (\d{1,5})\}/gu;
      for (const match of node.matchAll(pattern)) {
        const place = match[1] ? circledPlace(match[1])! : Number(match[2]);
        if (place < 1 || place > 65535) continue;
        if (match.index! > index) out.push(node.slice(index, match.index));
        out.push(place);
        index = match.index! + match[0].length;
      }
      if (index < node.length) out.push(node.slice(index));
      return out;
    }),
  );
}
/**
 * Literal mode turns place nodes into text in every rich field. An unchanged
 * local field keeps its exact value when structured mode returns. Edited
 * literal fields read circled characters as references. Nonlocal fields keep
 * their literal characters. Draft-only snapshots never enter the body.
 */
export function switchMode(draft: Draft, structured: boolean) {
  if (draft.structured === structured) return;
  if (!structured) {
    draft.literalModeRestore = {};
    for (const f of referenceFields(draft)) {
      const original = structuredClone(f.get());
      const literal = remapRich(original, () => "literal");
      draft.literalModeRestore[f.key!] = {
        structured: original,
        literal: structuredClone(literal),
      };
      f.set(literal);
    }
    for (const f of referenceFields(draft, true))
      if (referencedPlaces(f.get()).size)
        f.set(remapRich(f.get(), () => "literal"));
  } else {
    for (const f of referenceFields(draft)) {
      const saved = draft.literalModeRestore?.[f.key!];
      const current = f.get();
      const structuredValue = structureStrings(current);
      f.set(
        saved && matchesLiteral(current, saved)
          ? structuredClone(saved.structured)
          : sameRich(current, structuredValue)
            ? current
            : editedRich(structuredValue, current),
      );
    }
    delete draft.literalModeRestore;
  }
  draft.structured = structured;
  draft.numberingApproved = false;
}
/** A copy of the draft with every place reference as literal text. */
function literalView(draft: Draft): Draft {
  const { ai, ...fields } = draft;
  void ai;
  const copy = structuredClone(fields) as Draft;
  copy.structured = true;
  rewriteReferences(copy, () => "literal", true);
  copy.structured = false;
  return copy;
}

/** Every rich text field of the body, with its field name and whether place references are allowed. */
interface RichField {
  field: string;
  key: string;
  label: string;
  value: RichText;
  local: boolean;
}
/** Checks the nodes of one rich text field against the format rules. */
function richProblems(
  entry: RichField,
  operands: Set<string>,
  problems: DraftProblem[],
) {
  const seen = new Map<string, DraftProblem>();
  const report = (
    message: string,
    convertPlaceReference = false,
    blocking = true,
  ) => {
    const key = `${entry.field}:${message}`;
    const existing = seen.get(key);
    if (existing) {
      existing.occurrences = (existing.occurrences ?? 1) + 1;
      return;
    }
    const problem: DraftProblem = {
      field: entry.field,
      message,
      blocking,
      ...(convertPlaceReference ? { richFieldKey: entry.key } : {}),
    };
    seen.set(key, problem);
    problems.push(problem);
  };
  for (const paragraph of entry.value)
    for (const node of paragraph) {
      if (invalidUnicode(node)) {
        report(
          `${entry.label} contains an invalid Unicode character. Replace that character before publishing.`,
        );
        continue;
      }
      if (typeof node === "string") continue;
      if (typeof node === "number") {
        if (!entry.local)
          report(
            `${entry.label} cannot refer to a place. Convert the reference to literal text.`,
            true,
          );
        continue;
      }
      if ("operand" in node) {
        if (!entry.local) report(`${entry.label} cannot refer to an operand.`);
        else if (!operands.has(node.operand))
          report(
            `${entry.label} refers to the operand "${node.operand}", which is not declared.`,
          );
      } else if ("word" in node) {
        if (!node.word.spelling)
          report(`${entry.label} has a word link without a spelling.`);
        else {
          try {
            wordId(node.word);
            const advice = referenceAdvice(node.word.spelling);
            if (advice) report(`${entry.label}: ${advice}`, false, false);
          } catch {
            report(
              `${entry.label} has an invalid word link. Use a spelling of at most 256 UTF-8 bytes, without controls, edge spaces, or unassigned characters.`,
            );
          }
        }
      } else if ("url" in node && signedAddress(node.url) === null)
        report(
          `${entry.label} links "${node.url}", which is not a valid address. ${ADDRESS_RULE}`,
        );
    }
}
const KNOWN_TAGS = new Set([
  "referent",
  "agent",
  "event",
  "state",
  "process",
  "relation",
  "proposition",
  "number",
  "text",
  "set",
  "sequence",
]);
const RETIRED_TAGS = new Set(["entity", "mass", "tuple"]);
export function retiredTagMeaning(tag: string): string | null {
  if (tag === "entity") return "entity means referent.";
  if (tag === "tuple") return "tuple means sequence.";
  if (tag === "mass")
    return "mass is an opaque legacy annotation outside the current tag tree and has no current alias.";
  return null;
}
export function alternativeKey(alternative: TypeAlternative): string {
  const arity = alternative.relation_arity;
  return JSON.stringify([
    alternative.tags,
    alternative.abstractor,
    arity?.mode ?? null,
    arity && "count" in arity
      ? arity.count
      : arity && "minimum" in arity
        ? arity.minimum
        : null,
  ]);
}
/** Replace an alias only after the author asks. Keep every other annotation. */
export function replaceRetiredHintTag(hint: TypeHint, tag: string): TypeHint {
  const replacement =
    tag === "entity" ? "referent" : tag === "tuple" ? "sequence" : null;
  if (!replacement) throw new Error("The retired tag has no current alias.");
  const result = structuredClone(hint);
  const seen = new Set<string>();
  result.alternatives = result.alternatives
    .map((alternative) => ({
      ...alternative,
      tags: [
        ...new Set(
          alternative.tags.map((value) =>
            value === tag ? replacement : value,
          ),
        ),
      ].sort(compareUtf8),
    }))
    .filter((alternative) => {
      const key = alternativeKey(alternative);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return result;
}
/**
 * The tags to sign: each custom tag in its signed form, in UTF-8 order. The
 * address conversion runs first, so edge White_Space follows the address rule
 * and a typed `%C2%A0` stays. A standard tag keeps its typed spelling after a
 * plain trim. Empty lines supply no tag.
 */
export const signedTags = (tags: string[]): string[] =>
  [
    ...new Set(
      tags.map((tag) => signedAddress(tag) ?? tag.trim()).filter(Boolean),
    ),
  ].sort(compareUtf8);
/** Checks a custom type hint against the format rules and returns the cleaned hint. */
function hintProblems(
  hint: TypeHint,
  field: string,
  label: string,
  problems: DraftProblem[],
  parentHint?: TypeHint | null,
): TypeHint {
  // An alternative that still equals the parent's stays exact. Typed-input
  // cleanup runs only over a value the author changed or added.
  const parentByKey = new Map(
    (parentHint?.alternatives ?? []).map((a) => [alternativeKey(a), a]),
  );
  const alternatives = hint.alternatives.map((a) =>
    parentByKey.has(alternativeKey(a))
      ? {
          tags: [...a.tags],
          abstractor: a.abstractor,
          relation_arity: a.relation_arity,
        }
      : {
          tags: signedTags(a.tags),
          abstractor: a.abstractor ? authorSpelling(a.abstractor) || null : null,
          relation_arity: a.relation_arity,
        },
  );
  if (!alternatives.length)
    problems.push({
      field,
      message: "Add an alternative or remove this note.",
      blocking: true,
    });
  const seen = new Set<string>();
  for (const a of alternatives) {
    const key = alternativeKey(a);
    if (seen.has(key))
      problems.push({
        field,
        message: `${label} lists the same alternative twice.`,
        blocking: true,
      });
    seen.add(key);
    if (!a.tags.length && !a.abstractor && !a.relation_arity)
      problems.push({
        field,
        message: `${label} has an alternative with no tag, abstractor, or arity.`,
        blocking: true,
      });
    for (const tag of a.tags)
      if (RETIRED_TAGS.has(tag)) {
        const change =
          tag === "mass"
            ? "Choose a current tag or remove it before a new signature. A replacement changes its meaning."
            : `Use Replace ${tag} with ${tag === "entity" ? "referent" : "sequence"}, or remove it, before a new signature.`;
        const fromParent = parentHint?.alternatives.some(
          (original) => alternativeKey(original) === key,
        );
        problems.push({
          field,
          message: `${label} keeps the retired tag "${tag}". ${retiredTagMeaning(tag)} ${change}${fromParent ? " The original signed body stays valid." : ""}`,
          blocking: true,
        });
      } else if (!KNOWN_TAGS.has(tag) && !isHttpsAddress(tag))
        problems.push({
          field,
          message: `${label} uses the tag "${tag}". A tag is one of the named kinds or an HTTPS URL. ${ADDRESS_RULE}`,
          blocking: true,
        });
    if (a.abstractor) {
      const problem = abstractorProblem(a.abstractor);
      if (problem)
        problems.push({
          field,
          message: `${label} uses the abstractor "${a.abstractor}". It ${problem}`,
          blocking: true,
        });
      else if (!lojbanWord.test(stripAcuteAccents(a.abstractor)))
        problems.push({
          field,
          message: `${label} uses the abstractor "${a.abstractor}". An abstractor normally uses Lojban letters, apostrophes, periods, commas, and single spaces.`,
          blocking: false,
        });
    }
  }
  return { alternatives, note: hint.note };
}
type ConstraintOwner = Pick<DraftPlace, "constraintIds" | "parentConstraints">;
/** An untouched empty constraint of the parent. A new blank row signs nothing. */
export const isParentConstraint = (owner: ConstraintOwner, index: number) =>
  Boolean(owner.parentConstraints?.includes(owner.constraintIds?.[index] ?? ""));
/** The draft fields that mark the empty constraints of a parent. */
function parentConstraintIds(constraints: RichText[]): ConstraintOwner {
  if (constraints.every(countNodes)) return {};
  const constraintIds = constraints.map(() => crypto.randomUUID());
  return {
    constraintIds,
    parentConstraints: constraintIds.filter(
      (_, i) => !countNodes(constraints[i]),
    ),
  };
}
function buildFrame(draft: Draft, problems: DraftProblem[], rich: RichField[]) {
  if (draft.frameMode === "none") return null;
  const seen = new Set<number>();
  if (draft.places.length > 256)
    problems.push({
      field: "places",
      message: "A frame declares at most 256 places.",
      blocking: true,
    });
  const places: Place[] = draft.places.map((place) => {
    const field = `places.${place.index}`;
    const label = `Place ${place.index}`;
    if (seen.has(place.index))
      problems.push({
        field,
        message: `Place ${place.index} is declared twice.`,
        blocking: true,
      });
    seen.add(place.index);
    const hint =
      place.kind === "custom"
        ? place.hint
          ? hintProblems(
              place.hint,
              field,
              `${label}'s kind of thing`,
              problems,
              draft.parents.length ? place.parentHint : null,
            )
          : null
        : hintForChoice(place.kind);
    const description = place.description;
    rich.push({
      field,
      key: richFieldKey(place, "description", false),
      label: `${label}'s description`,
      value: description,
      local: true,
    });
    const hintNote = hint?.note ?? [];
    if (hint)
      rich.push({
        field,
        key: richFieldKey(place, "hintNote", false),
        label: `${label}'s type note`,
        value: hintNote,
        local: true,
      });
    const glosses: Gloss[] = [];
    for (const g of place.glosses) {
      if (!g.fromParent && !g.text.trim()) {
        if (g.sense?.trim())
          problems.push({
            field,
            row: `Add a gloss for place ${place.index}`,
            message: `Complete the gloss of place ${place.index} or remove it.`,
            blocking: true,
          });
        continue;
      }
      const tag = g.language.trim() || draft.language;
      if (!language(tag))
        problems.push({
          field,
          message: `${label}'s gloss "${g.text.trim()}" has the language "${tag}", which is not a lowercase BCP 47 tag.`,
          blocking: true,
        });
      glosses.push({
        language: tag,
        text: g.text,
        sense: g.sense,
      });
    }
    const defaults: Default[] = [];
    place.defaults.forEach((d, i) => {
      if (!d.fromParent && !d.text.trim()) {
        if (
          countNodes(d.condition) ||
          countNodes(d.explanation) ||
          d.kind !== "conventional" ||
          d.format !== "lojban"
        )
          problems.push({
            field,
            row: `Default value ${i + 1} for place ${place.index}`,
            message: `Complete default ${i + 1} of place ${place.index} or remove it.`,
            blocking: true,
          });
        return;
      }
      {
        const condition = d.condition;
        const explanation = d.explanation;
        rich.push(
          {
            field,
            key: richFieldKey(d, "condition", false),
            label: `${label}'s default ${i + 1} condition`,
            value: condition,
            local: true,
          },
          {
            field,
            key: richFieldKey(d, "explanation", false),
            label: `${label}'s default ${i + 1} explanation`,
            value: explanation,
            local: true,
          },
        );
        const prose = d.language.trim() || draft.language;
        if (d.format === "prose" && !language(prose))
          problems.push({
            field,
            message: `${label}'s default ${i + 1} has the language "${prose}", which is not a lowercase BCP 47 tag.`,
            blocking: true,
          });
        defaults.push({
          kind: d.kind,
          value:
            d.format === "lojban"
              ? { format: "lojban", text: d.text }
              : { format: "prose", language: prose, text: d.text },
          condition,
          explanation,
        });
      }
    });
    const constraints = place.constraints.flatMap((c, i) => {
      if (!countNodes(c) && !isParentConstraint(place, i)) return [];
      const value = c;
      rich.push({
        field,
        key: constraintKey(place, i, false),
        label: `${label}'s constraint ${i + 1}`,
        value,
        local: true,
      });
      return [value];
    });
    const derivation = place.derivations.flatMap((d, i) => {
        if (
          !d.word.trim() &&
          !d.definition &&
          d.place === null &&
          !countNodes(d.explanation)
        )
          return [];
        const word = authorSpelling(d.word);
        const which = `${label}'s derivation ${i + 1}`;
        if (!word)
          problems.push({
            field,
            row: `Source word of derivation ${i + 1} for place ${place.index}`,
            message: `${which} needs a source word.`,
            blocking: true,
          });
        else {
          try {
            wordId({ language: "jbo", spelling: word });
            const advice = referenceAdvice(word);
            if (advice)
              problems.push({
                field,
                message: `${which}: ${advice}`,
                blocking: false,
              });
          } catch {
            problems.push({
              field,
              message: `${which} has an invalid source word. Use a spelling of at most 256 UTF-8 bytes, without controls or edge spaces.`,
              blocking: true,
            });
          }
        }
        if (
          !d.typed &&
          (d.place === null ||
            !Number.isInteger(d.place) ||
            d.place < 1 ||
            d.place > 65535)
        )
          problems.push({
            field,
            row: `Source place of derivation ${i + 1} for place ${place.index}`,
            message: `${which} needs the source place number, from 1 to 65,535. A word alone does not name a place.`,
            blocking: true,
          });
        const definition = d.definition?.trim() || null;
        if (definition && !/^jve1:[0-9a-f]{64}$/.test(definition))
          problems.push({
            field,
            message: `${which} names the definition "${definition}", which is not an event ID.`,
            blocking: true,
          });
        const explanation = d.explanation;
        rich.push({
          field,
          key: richFieldKey(d, "explanation", false),
          label: `${which}'s explanation`,
          value: explanation,
          local: false,
        });
        if (
          d.place === null ||
          !Number.isInteger(d.place) ||
          d.place < 1 ||
          d.place > 65535
        )
          return [];
        return [
          {
            word: { language: "jbo" as const, spelling: word },
            definition,
            place: d.place,
            explanation,
          },
        ];
      });
    return {
      index: place.index,
      glosses,
      description,
      type_hints: hint ? [hint] : [],
      defaults,
      constraints,
      derivation,
    };
  });
  places.sort((a, b) => a.index - b.index);
  // Fixed and variable frames declare a contiguous prefix.
  if (draft.frameMode !== "context")
    places.forEach((place, i) => {
      if (place.index !== i + 1)
        problems.push({
          field: "places",
          message: `A frame declares places 1 through ${places.length} in order. Place ${place.index} is out of sequence.`,
          blocking: true,
        });
    });
  let arity: Arity;
  if (draft.frameMode === "fixed") {
    if (!places.length && !draft.fixedZeroApproved)
      problems.push({
        field: "places",
        message:
          "Make an explicit zero-place choice, or choose an unspecified place structure.",
        blocking: true,
      });
    arity = { mode: "fixed", count: places.length };
  } else if (draft.frameMode === "variadic") {
    arity = { mode: "variadic", minimum: draft.variadicMinimum };
    if (!draft.tail)
      problems.push({
        field: "tail",
        message: "A variable frame needs a description of the repeated places.",
        blocking: true,
      });
    if (draft.variadicMinimum > 256)
      problems.push({
        field: "places",
        message: "The minimum number of places is at most 256.",
        blocking: true,
      });
    if (draft.variadicMinimum > places.length)
      problems.push({
        field: "places",
        message: `The minimum of ${draft.variadicMinimum} places needs at least that many declared places.`,
        blocking: true,
      });
  } else arity = { mode: "context" };
  const tailHint = draft.tail
    ? draft.tail.kind === "custom"
      ? draft.tail.hint
        ? hintProblems(
            draft.tail.hint,
            "tail",
            "The repeated places' kind of thing",
            problems,
            draft.parents.length ? draft.tail.parentHint : null,
          )
        : null
      : hintForChoice(draft.tail.kind)
    : null;
  const tailDescription =
    draft.frameMode === "variadic" && draft.tail
      ? draft.tail.description
      : null;
  if (tailDescription)
    rich.push({
      field: "tail",
      key: richFieldKey(draft.tail!, "description", false),
      label: "The repeated places' description",
      value: tailDescription,
      local: true,
    });
  if (tailHint && draft.frameMode === "variadic")
    rich.push({
      field: "tail",
      key: richFieldKey(draft.tail!, "hintNote", false),
      label: "The repeated places' type note",
      value: tailHint.note,
      local: true,
    });
  const constraints = draft.frameConstraints.flatMap((c, i) => {
    if (!countNodes(c) && !isParentConstraint(draft, i)) return [];
    const value = c;
    rich.push({
      field: "frame",
      key: constraintKey(draft, i, false),
      label: `Frame constraint ${i + 1}`,
      value,
      local: true,
    });
    return [value];
  });
  return {
    role: draft.frameRole,
    arity,
    places,
    tail:
      tailDescription !== null
        ? {
            from: places.length + 1,
            description: tailDescription,
            type_hints: tailHint ? [tailHint] : [],
          }
        : null,
    constraints,
  };
}
/** The labels of the kinds of change that a type or form change needs reviewed. */
export const FORMATION_EVIDENCE = "formation evidence";
/**
 * Checks the finished body with the shared core, exactly as admission will.
 * The core's reason names the rule, not the field.
 */
export function coreProblems(
  body: DefinitionBody,
  id: string,
  parents: string[],
  origin: "native" | "import",
): DraftProblem[] {
  try {
    assertFiniteDraftNumbers(body);
    const check = checkRecord(
      {
        kind: "definition.publish",
        word: id,
        language: body.language,
        parents: [...parents].sort(),
        origin,
      },
      body,
    );
    const problems: DraftProblem[] = [];
    if (!check.action)
      problems.push({
        field: "body",
        message: "The format rules reject the action header for this word.",
        blocking: true,
      });
    if (check.body !== null)
      problems.push({
        field: "body",
        message: `The format rules reject the body: ${check.body}.`,
        blocking: true,
      });
    return problems;
  } catch (error) {
    return [
      {
        field: "body",
        message: invalidUnicode(body)
          ? "The definition contains an invalid Unicode character. Replace that character before publishing."
          : `The shared core could not check the body: ${coreErrorText(error)}.`,
        blocking: true,
      },
    ];
  }
}
/** Copy signed fields only, including when a stored draft contains private source evidence. */
export function signedFormation(
  formation: DraftFormation | null,
  keepEmptySources: boolean | number[] = false,
  keepNullPronunciations: number[] = [],
): Formation | null {
  if (!formation) return null;
  const sources: FormationSource[] = [];
  for (const [index, row] of formation.sources.entries()) {
    const source: FormationSource = {
      language: row.language,
      word: row.word,
      input: row.input,
      weight: row.weight,
      notes: row.notes,
    };
    const kept =
      keepEmptySources === true ||
      (Array.isArray(keepEmptySources) && keepEmptySources.includes(index));
    if (
      (row.word_ipa === null && keepNullPronunciations.includes(index)) ||
      row.word_ipa?.trim() ||
      (row.word_ipa && kept)
    )
      source.word_ipa = row.word_ipa;
    const hasSignedEvidence =
      source.word.trim() ||
      source.word_ipa?.trim() ||
      source.input !== null ||
      source.weight !== null ||
      countNodes(source.notes);
    if (hasSignedEvidence || kept) sources.push(source);
  }
  return { ...formation, sources };
}
/** Match exact projected evidence so filtered or reordered rows keep their own presence. */
export function retainedNullPronunciations(
  draft: Pick<Draft, "formation" | "gismu" | "retainedWordIpaNullSources">,
): number[] {
  if (!draft.formation) return [];
  if (!draft.gismu) return draft.retainedWordIpaNullSources ?? [];
  const originals = formationSourcesFromRows(draft.gismu.rows).filter(
    (source) => source.word_ipa === null,
  );
  return draft.formation.sources.flatMap((source, index) => {
    if (source.word_ipa !== null) return [];
    const originalIndex = originals.findIndex((original) =>
      sameFormationSources([source], [original]),
    );
    if (originalIndex === -1) return [];
    originals.splice(originalIndex, 1);
    return [index];
  });
}
/** Builds the signed body from the draft and lists every problem. */
export function draftToBody(input: Draft): {
  body: DefinitionBody | null;
  problems: DraftProblem[];
  wordId: string | null;
  claims: PreparedRafsiClaim[];
} {
  // Literal mode publishes no place references, whatever set the mode. A
  // reference that reached a field becomes the circled character as text.
  const view = input.structured ? input : literalView(input);
  const draft = {
    ...view,
    formation: view.formation ? { ...view.formation } : null,
  };
  // Pure reads and later editors use the same keys before metadata is saved.
  transientRichIds.set(
    draft,
    transientIds(transientRichIds, input, () => ({})),
  );
  transientConstraintIds.set(
    draft,
    transientIds(transientConstraintIds, input, () => []),
  );

  const problems: DraftProblem[] = [];
  if (syncFormationSources(draft))
    problems.push({
      field: "formation",
      message:
        "The source scoring inputs changed. Use the form again to refresh its scores, enter it without generation, or remove the evidence.",
      blocking: true,
    });
  for (const row of draft.formation ? (draft.gismu?.rows ?? []) : []) {
    if (row.sourceReview?.length)
      problems.push({
        field: "formation",
        message:
          "The source evidence needs review. Keep or clear each retained value for its new word.",
        blocking: true,
      });
  }
  const rich: RichField[] = [];
  const spelling = authorSpelling(draft.spelling);
  if (!spelling)
    problems.push({
      field: "spelling",
      message: "Enter the Lojban word.",
      blocking: true,
    });
  else if (!lojbanWord.test(stripAcuteAccents(spelling)))
    problems.push({
      field: "spelling",
      message:
        "Spelling uses Lojban letters, apostrophes, periods, commas, and single spaces.",
      blocking: false,
    });
  if (!draft.kind)
    problems.push({
      field: "kind",
      message: "Choose the word type.",
      blocking: true,
    });
  else if (!lexicalKinds.includes(draft.kind))
    problems.push({
      field: "kind",
      message: "The word type is not a permitted lexical kind.",
      blocking: true,
    });
  if (spelling && draft.kind && lexicalKinds.includes(draft.kind)) {
    const feedback = wordFormFeedback(draft);
    if (feedback.mismatch)
      problems.push({
        field: "kind",
        message: feedback.message,
        blocking: feedback.blocking,
      });
  }
  if (!language(draft.language))
    problems.push({
      field: "language",
      message:
        "The definition language needs a lowercase BCP 47 tag, such as en.",
      blocking: true,
    });
  const text = draft.text;
  rich.push({
    field: "text",
    key: richFieldKey(draft, "text", false),
    label: "The definition",
    value: text,
    local: true,
  });
  if (!richHasContent(draft.text))
    problems.push({
      field: "text",
      message: "Write the definition.",
      blocking: true,
    });
  const operandIds = new Set<string>();
  const operands: Operand[] = [];
  draft.operands.forEach((o, i) => {
      const id = o.id.trim();
      if (!id) {
        if (
          countNodes(o.description) ||
          o.category.trim() ||
          o.minimum !== 1 ||
          o.maximum !== 1
        )
          problems.push({
            field: "operands",
            row: `Operand ${i + 1} ID`,
            message: `Complete operand ${i + 1} or remove it.`,
            blocking: true,
          });
        return;
      }
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id))
        problems.push({
          field: "operands",
          message: `Operand ID "${id}" must match [a-z][a-z0-9_-]{0,31}.`,
          blocking: true,
        });
      if (operandIds.has(id))
        problems.push({
          field: "operands",
          message: `Operand ID "${id}" is used twice.`,
          blocking: true,
        });
      operandIds.add(id);
      if (o.maximum !== null && o.maximum < o.minimum)
        problems.push({
          field: "operands",
          message: `Operand "${id}" has a maximum below its minimum.`,
          blocking: true,
        });
      if (
        o.minimum < 0 ||
        o.minimum > 65535 ||
        (o.maximum !== null && o.maximum > 65535)
      )
        problems.push({
          field: "operands",
          message: `Operand "${id}" needs a cardinality from 0 to 65,535.`,
          blocking: true,
        });
      const description = o.description;
      rich.push({
        field: "operands",
        key: richFieldKey(o, "description", false),
        label: `Operand "${id}"'s description`,
        value: description,
        local: true,
      });
      operands.push({
        id,
        category: o.category,
        description,
        cardinality: { minimum: o.minimum, maximum: o.maximum },
      });
    });
  const frame = buildFrame(draft, problems, rich);
  const notes = draft.notes;
  rich.push({
    field: "notes",
    key: richFieldKey(draft, "notes", false),
    label: "The notes",
    value: notes,
    local: true,
  });
  const etymologyText = [...draft.etymologyText, ...richValue(draft.formNotes)];
  rich.push({
    field: "etymology",
    key: richFieldKey(draft, "etymologyText", false),
    label: "The etymology",
    value: etymologyText,
    local: false,
  });
  const examples: Example[] = [];
  draft.examples.forEach((e, i) => {
      if (!e.fromParent && !e.text.trim()) {
        if (
          countNodes(e.translation) ||
          countNodes(e.notes) ||
          (e.language.trim() || "jbo") !== "jbo"
        )
          problems.push({
            field: "examples",
            row: `Example ${i + 1}`,
            message: `Complete example ${i + 1} or remove it.`,
            blocking: true,
          });
        return;
      }
      const translation = e.translation;
      const exampleNotes = e.notes;
      rich.push(
        {
          field: "examples",
          key: richFieldKey(e, "translation", false),
          label: `Example ${i + 1}'s translation`,
          value: translation,
          local: false,
        },
        {
          field: "examples",
          key: richFieldKey(e, "notes", false),
          label: `Example ${i + 1}'s notes`,
          value: exampleNotes,
          local: false,
        },
      );
      const tag = e.language.trim() || "jbo";
      if (!language(tag))
        problems.push({
          field: "examples",
          message: `Example ${i + 1} has the language "${tag}", which is not a lowercase BCP 47 tag.`,
          blocking: true,
        });
      examples.push({
        language: tag,
        text: e.text,
        translation,
        notes: exampleNotes,
      });
    });
  // References in every local field need a declared place.
  const declared = new Set(frame?.places.map((p) => p.index) ?? []);
  const referenced = new Map<number, RichField[]>();
  for (const entry of rich) {
    richProblems(entry, operandIds, problems);
    if (entry.local)
      for (const n of referencedPlaces(entry.value))
        referenced.set(n, [...(referenced.get(n) ?? []), entry]);
  }
  for (const [n, entries] of [...referenced].sort((a, b) => a[0] - b[0])) {
    for (const entry of entries) {
      if (!declared.has(n))
        problems.push({
          field: entry.field,
          occurrences: entry.value.reduce(
            (count, paragraph) =>
              count + paragraph.filter((node) => node === n).length,
            0,
          ),
          richFieldKey: entry.key,
          message: frame
            ? `Place ${n} is referenced in ${entry.label.toLowerCase()} but not declared. Add the place, change the number, or convert it to literal text.`
            : `Place ${n} is referenced in ${entry.label.toLowerCase()} but the definition declares no places. Choose a place structure or convert the reference to literal text.`,
          blocking: true,
        });
      if (n > 65535)
        problems.push({
          field: entry.field,
          occurrences: entry.value.reduce(
            (count, paragraph) =>
              count + paragraph.filter((node) => node === n).length,
            0,
          ),
          richFieldKey: entry.key,
          message: `Place ${n} exceeds the limit of 65,535.`,
          blocking: true,
        });
    }
  }
  if (frame && draft.structured && referenced.size && !draft.numberingApproved)
    problems.push({
      field: "numbering",
      message: "Approve the place numbering before publishing.",
      blocking: true,
    });
  const nodeCount = rich.reduce(
    (sum, entry) => sum + countNodes(entry.value),
    0,
  );
  if (nodeCount > 8192)
    problems.push({
      field: "text",
      message: `The body has ${nodeCount.toLocaleString("en")} rich text nodes across every field. The limit is 8,192.`,
      blocking: true,
    });
  const sources: SourceReference[] = [];
  draft.sources.forEach((s, i) => {
    if (!s.fromParent && !s.label.trim()) {
      if (s.url || s.event || s.locator)
        problems.push({
          field: "sources",
          row: `Source ${i + 1} label`,
          message: `Complete source ${i + 1} or remove it.`,
          blocking: true,
        });
      return;
    }
    sources.push({
      label: s.label,
      url: s.url?.trim() ? s.url : null,
      event: s.event?.trim() ? s.event : null,
      locator: s.locator,
    });
  });
  for (const source of sources) {
    if (source.url && signedAddress(source.url) === null)
      problems.push({
        field: "sources",
        message: `Source link "${source.url}" is not a valid address. ${ADDRESS_RULE}`,
        blocking: true,
      });
    if (source.event && !/^jve1:[0-9a-f]{64}$/.test(source.event))
      problems.push({
        field: "sources",
        message: `Source record "${source.event}" is not an event ID.`,
        blocking: true,
      });
  }
  // Labels and selma'o keep their exact boundaries: commas, empty strings and
  // padding. The editor offers one value per row, so no join or split rewrites them.
  const labels = draft.labels;
  if (labels.length > 32)
    problems.push({
      field: "labels",
      message: "At most 32 labels are permitted.",
      blocking: true,
    });
  for (const label of labels)
    if (Array.from(label).length > 80)
      problems.push({
        field: "labels",
        message: `Label "${label.slice(0, 20)}…" exceeds 80 characters.`,
        blocking: true,
      });
  problems.push(...typedProblems(draft));
  if (draft.kind === "lujvo" && draft.lujvo?.unaddedPart)
    problems.push({
      field: "etymology",
      row: ADD_PART,
      message: `“${draft.lujvo.unaddedPart.trim()}” in “${ADD_PART}” is not a part of this word.`,
      blocking: false,
    });
  if (
    draft.frameMode === "none" &&
    draft.places.some((p) => countNodes(p.description) || p.glosses.length)
  )
    problems.push({
      field: "places",
      message:
        "Places are filled in but the structure is unspecified. Choose a structure or the places are not published.",
      blocking: false,
    });
  // Formation evidence describes one exact form. Another spelling needs new evidence.
  if (
    (draft.formation || draft.compound) &&
    draft.evidenceForm !== null &&
    draft.evidenceForm !== spelling
  )
    problems.push({
      field: "spelling",
      message: `The ${draft.compound ? "compound" : "generation"} evidence describes "${draft.evidenceForm}", not "${spelling}". Build the form again, or remove the evidence.`,
      blocking: true,
    });
  const formation = signedFormation(
    draft.formation,
    draft.gismu ? true : (draft.retainedFormationSources ?? false),
    retainedNullPronunciations(draft),
  );
  if (formation)
    formation.sources.forEach((row, i) => {
      if (!language(row.language))
        problems.push({
          field: "formation",
          message: `Source row ${i + 1} has the language "${row.language}", which is not a lowercase BCP 47 tag.`,
          blocking: true,
        });
      if (row.weight) {
        const n = Number(row.weight.numerator);
        const d = Number(row.weight.denominator);
        if (!(n >= 0 && n <= 1_000_000_000 && d >= 1 && d <= 1_000_000_000))
          problems.push({
            field: "formation",
            message: `Source row ${i + 1} has a weight outside 0 to 1,000,000,000 over 1 to 1,000,000,000.`,
            blocking: true,
          });
      }
    });
  for (const [field, label, evidence] of [
    ["formation", "The generation evidence", formation],
    ["etymology", "The compound evidence", draft.compound],
  ] as const)
    for (const address of refusedAddresses(evidence))
      problems.push({
        field,
        message: `${label} links "${address}", which is not a valid address. ${ADDRESS_RULE}`,
        blocking: true,
      });
  if (!draft.kind || !spelling)
    return { body: null, problems, wordId: null, claims: [] };
  const glosses: Gloss[] = [];
  for (const g of draft.glosses) {
    if (!g.fromParent && !g.text.trim()) {
      if (g.sense?.trim())
        problems.push({
          field: "glosses",
          row: "Add a gloss",
          message: "Complete the gloss or remove it.",
          blocking: true,
        });
      continue;
    }
    const tag = g.language.trim() || draft.language;
    if (!language(tag))
      problems.push({
        field: "glosses",
        message: `The gloss "${g.text.trim()}" has the language "${tag}", which is not a lowercase BCP 47 tag.`,
        blocking: true,
      });
    glosses.push({
      language: tag,
      text: g.text,
      sense: g.sense,
    });
  }
  const body: DefinitionBody = signedAddresses({
    word: { language: "jbo", spelling },
    language: draft.language,
    text,
    frame,
    operands,
    glosses,
    notes,
    etymology: {
      text: etymologyText,
      formation,
      compound: draft.compound,
    },
    examples,
    classification: {
      kind: draft.kind,
      selmaho: [...draft.selmaho],
    },
    labels,
    sources,
    license: { ...CC0_LICENSE },
    legacy: null,
  });
  let id: string | null = null;
  try {
    id = wordId(body.word);
  } catch (error) {
    problems.push({
      field: "spelling",
      message: invalidUnicode(spelling)
        ? "The spelling contains an invalid Unicode character. Replace that character before publishing."
        : `The spelling is not a valid word: ${coreErrorText(error)}.`,
      blocking: true,
    });
  }
  // The shared core has the final word, exactly as admission will.
  if (id && !problems.some((pr) => pr.blocking))
    problems.push(...coreProblems(body, id, draft.parents, "native"));
  // Prepare each claim with the actual word. A bad headword blocks the group.
  // The review and the signature use these exact bodies; nothing rebuilds them.
  const claims: PreparedRafsiClaim[] = [];
  // A bad headword blocks the group, but each claim still names its own
  // problems. The fallback word is for validation only when the headword is
  // invalid; no claim is prepared or signed with it. Prepared claims always
  // use the actual word.
  const claimWord = id ?? wordId({ language: "jbo", spelling: "a" });
  draft.rafsiClaims.forEach((claim, index) => {
    const label = `Rafsi claim ${index + 1}`;
    const refuse = (message: string) =>
      problems.push({
        field: "rafsi",
        row: `Rafsi ${index + 1}`,
        message,
        blocking: true,
      });
    const rafsi = authorSpelling(claim.rafsi);
    if (!rafsi) return refuse(`${label} needs a spelling.`);
    const refused = rafsiProblem(claimWord, rafsi);
    if (refused) return refuse(`${label} ${refused}`);
    const pair = rafsiPairId(claimWord, rafsi);
    const first = claims.find((c) => c.pair === pair);
    if (first)
      return refuse(
        `You already used ${rafsi} in claim ${first.row}. Change or remove this claim.`,
      );
    const known = problems.length;
    const rationale = richValue(claim.rationale);
    richProblems(
      {
        field: "rafsi",
        key: richFieldKey(claim, "rationale", false),
        label: `${label}'s rationale`,
        value: rationale,
        local: false,
      },
      new Set(),
      problems,
    );
    if (problems.slice(known).some((problem) => problem.blocking)) return;
    if (!id) return;
    const prepared = rafsiClaim(id, spelling, rafsi, rationale);
    const record = recordProblem(prepared.action, prepared.body, "rationale");
    if (record) return refuse(`${label}: ${record}`);
    claims.push({
      row: index + 1,
      rafsi,
      pair,
      rationale: prepared.body.rationale,
      action: prepared.action,
      body: prepared.body,
    });
  });
  return { body, problems, wordId: id, claims };
}
/**
 * Fills a draft from a published body, for Revise. Every field of the body
 * has an editor form, so nothing is dropped. The draft changes only what a
 * native revision must change: the parent link, the CC0 license, the native
 * origin, and the imported attribution.
 */
export function draftFromBody(
  body: DefinitionBody,
  parentId: string,
  origin: "native" | "import",
  rawBody: unknown = body,
): Draft {
  const rawFormation = (rawBody as DefinitionBody | null)?.etymology?.formation;
  body = interpretDefinition<DefinitionBody>(body);
  const placeText = (place: Place): DraftPlace => {
    const hint = place.type_hints[0] ?? null;
    const choice = choiceForHint(hint);
    return {
      index: place.index,
      description: structuredClone(place.description),
      glosses: place.glosses.map((g) => ({
        language: g.language,
        text: g.text,
        sense: g.sense,
        ...(g.text.trim() ? {} : { fromParent: true as const }),
      })),
      kind: choice,
      hint: choice === "custom" ? hint : null,
      parentHint: hint ? structuredClone(hint) : null,
      derivations: place.derivation.map((d) => ({
        word: d.word.spelling,
        definition: d.definition,
        place: d.place,
        explanation: structuredClone(d.explanation),
      })),
      defaults: place.defaults.map((d) => ({
        kind: d.kind,
        format: d.value.format,
        language: d.value.format === "prose" ? d.value.language : "",
        text: d.value.text,
        condition: structuredClone(d.condition),
        explanation: structuredClone(d.explanation),
        ...(d.value.text.trim() ? {} : { fromParent: true as const }),
      })),
      constraints: place.constraints.map((c) => structuredClone(c)),
      ...parentConstraintIds(place.constraints),
    };
  };
  const frame = body.frame;
  const legacy = body.legacy as { source?: string } | null;
  const sources: DraftSource[] = body.sources.map((s) => ({
    ...s,
    ...(s.label.trim() ? {} : { fromParent: true as const }),
  }));
  let revisedImport: Draft["revisedImport"] = null;
  if (origin === "import") {
    // The parent link keeps the imported attribution. The revision cites the exact
    // imported publication and copies the source-rights reference once.
    revisedImport = { event: parentId, source: legacy?.source ?? "import" };
    sources.unshift({
      label: `Imported publication revised by this definition`,
      url: null,
      event: parentId,
      locator: null,
    });
    const rights = LENSISKU_RIGHTS_REFERENCE;
    if (
      legacy?.source?.includes("lensisku") &&
      !sources.some((s) => s.url === rights.url && s.locator === rights.locator)
    )
      sources.push({ ...rights });
  }
  const tailHint = frame?.tail?.type_hints[0] ?? null;
  const spelling = body.word.spelling;
  const draft = newDraft({
    step: 4,
    meaning: richTextToText(body.text),
    language: body.language,
    spelling,
    kind: body.classification.kind,
    selmaho: [...body.classification.selmaho],
    text: structuredClone(body.text),
    structured: true,
    frameMode: frame ? frame.arity.mode : "none",
    fixedZeroApproved: frame?.arity.mode === "fixed" && frame.arity.count === 0,
    frameRole: frame?.role ?? "predicate",
    variadicMinimum: frame?.arity.mode === "variadic" ? frame.arity.minimum : 0,
    places: frame ? frame.places.map(placeText) : [],
    tail: frame?.tail
      ? {
          description: structuredClone(frame.tail.description),
          kind: choiceForHint(tailHint),
          hint: choiceForHint(tailHint) === "custom" ? tailHint : null,
          parentHint: tailHint ? structuredClone(tailHint) : null,
        }
      : null,
    frameConstraints: frame?.constraints.map((c) => structuredClone(c)) ?? [],
    ...parentConstraintIds(frame?.constraints ?? []),
    glosses: body.glosses.map((g) => ({
      language: g.language,
      text: g.text,
      sense: g.sense,
      ...(g.text.trim() ? {} : { fromParent: true as const }),
    })),
    notes: structuredClone(body.notes),
    examples: body.examples.map((e) => ({
      language: e.language,
      text: e.text,
      translation: structuredClone(e.translation),
      notes: structuredClone(e.notes),
      ...(e.text.trim() ? {} : { fromParent: true as const }),
    })),
    etymologyText: structuredClone(body.etymology.text),
    formNotes: "",
    formation: body.etymology.formation,
    retainedFormationSources: body.etymology.formation?.sources.map(
      (_, index) => index,
    ),
    retainedWordIpaNullSources: rawFormation?.sources?.flatMap(
      (source, index) => (source.word_ipa === null ? [index] : []),
    ),
    compound: body.etymology.compound,
    evidenceForm:
      body.etymology.formation || body.etymology.compound ? spelling : null,
    sources,
    labels: [...body.labels],
    operands: body.operands.map((o) => ({
      id: o.id,
      category: o.category,
      description: structuredClone(o.description),
      minimum: o.cardinality.minimum,
      maximum: o.cardinality.maximum,
    })),
    parents: [parentId],
    revisedImport,
    numberingApproved: true,
  });
  return draft;
}
/** What a native revision changes in a parent body. Everything else is copied. */
export function revisionChanges(
  body: DefinitionBody,
  origin: "native" | "import",
): string[] {
  body = interpretDefinition<DefinitionBody>(body);
  const changes: string[] = [];
  if (
    body.license.expression !== CC0_LICENSE.expression ||
    body.license.attribution
  )
    changes.push(
      `the license, from ${body.license.expression || "none"} to CC0 1.0 without attribution text`,
    );
  else if (body.license.url !== CC0_LICENSE.url)
    changes.push(
      `the license address, from ${body.license.url ?? "none"} to ${CC0_LICENSE.url}`,
    );
  if (body.legacy)
    changes.push(
      "the imported legacy record, which a native revision does not carry",
    );
  if (origin === "import")
    changes.push(
      "the origin, from imported to native, with a source reference to the imported publication",
    );
  return changes;
}
/** Fields that no longer apply after a type change, for review before removal. */
export function formationFieldsFor(
  kind: LexicalKind | null,
  draft: Draft,
): string[] {
  const fields: string[] = [];
  if (kind !== "lujvo" && draft.compound) fields.push("compound evidence");
  if (kind !== "gismu" && draft.formation)
    fields.push("gismu generation evidence");
  return fields;
}
