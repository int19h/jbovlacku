import {
  stripAcuteAccents,
  validWordIdSpellings,
  virtualDefinitionId,
  wordId,
  type Conversion,
  type ConversionGroup,
  type Evaluation,
  type Publication,
  type PublicationStatus,
  type VirtualDescriptor,
} from "../../core/src/index.ts";
import {
  conversionSpelling, conversionBases as baseSpellings,
  type MorphologyProfile,
} from "../../morphology/src/index.ts";
import type { MaterializedPackages } from "./packages.ts";
import type { Snapshot } from "./storage.ts";
import { publicationsByWord, selectedPublication } from "./word-publications.ts";

export const CONVERSION_MORPHOLOGY_PROFILE: MorphologyProfile = "extended-v4";
const MAX_CONVERSION_GROUPS = 16;

export interface WordObject {
  language: "jbo";
  spelling: string;
}
export interface VirtualReference {
  id: string;
  descriptor: VirtualDescriptor;
  base_body: string;
  /** Null, like `base_word`, only if the snapshot has no body for the base. */
  word: WordObject | null;
  base_word: WordObject | null;
}
export interface VirtualStatus {
  id: string;
  base: string;
  eligibility: "eligible" | "inactive" | "unavailable";
  base_status: PublicationStatus | null;
  reasons: string[];
}
export interface VirtualTarget {
  reference: VirtualReference;
  status: VirtualStatus;
}

/** The word ID of a Lojban spelling, or null if the spelling is invalid. */
export const lojbanWordId = (spelling: string): string | null =>
  validWordIdSpellings([spelling])
    ? wordId({ language: "jbo", spelling })
    : null;

const byId = <T>([a]: [string, T], [b]: [string, T]) =>
  a < b ? -1 : a > b ? 1 : 0;

/** For each snapshot, the rafsi claims as [word ID, claim ID] by spelling. */
const claimsByRafsi = new WeakMap<
  MaterializedPackages,
  Map<string, [string, string][]>
>();
function rafsiClaims(packages: MaterializedPackages, rafsi: string) {
  let index = claimsByRafsi.get(packages);
  if (!index) {
    index = new Map();
    for (const [word, claims] of Object.entries(
      packages.searchRafsiClaims ?? {},
    ))
      for (const [claim, spelling] of claims) {
        if (spelling === null) continue;
        const list = index.get(spelling);
        if (list) list.push([word, claim]);
        else index.set(spelling, [[word, claim]]);
      }
    claimsByRafsi.set(packages, index);
  }
  return index.get(rafsi) ?? [];
}

/** The words that a converted spelling can have as its base. */
function baseCandidates(
  spelling: string,
  evaluation: Evaluation,
  packages: MaterializedPackages,
): { conversion: Conversion; words: Set<string | null> } | null {
  // A single word of plain letters can only start with a conversion rafsi.
  // Leave punctuation, accents and phrases to the full parser.
  if (/^[a-z]+$/i.test(spelling) && !/^(sel|ter|vel|xel)/i.test(spelling)) return null;
  const parsed = conversionSpelling(
    CONVERSION_MORPHOLOGY_PROFILE,
    stripAcuteAccents(spelling),
  );
  if (!parsed) return null;
  if (parsed.rafsi !== null)
    return {
      conversion: parsed.conversion,
      words: new Set(
        rafsiClaims(packages, parsed.rafsi)
          .filter(
            ([, claim]) =>
              evaluation.publications[claim]?.eligible === "eligible",
          )
          .map(([word]) => word),
      ),
    };
  return {
    conversion: parsed.conversion,
    words: new Set(baseSpellings(parsed, spelling).map(lojbanWordId)),
  };
}

/** The same codes as `EXCLUDED_HISTORY` in `jvc-state`. */
export const EXCLUDED_HISTORY: ReadonlySet<string> = new Set([
  "own_history_pending",
  "outside_retained_history",
  "cutoff_pending",
  "incomplete_group",
  "invalid_action",
]);
/** The same targets as `Evaluation::virtual_candidate` in `jvc-state`. */
function hasVirtual(
  evaluation: Evaluation,
  publication: Publication,
  conversion: Conversion,
): boolean {
  const receipt = evaluation.receipts[publication.id];
  if (publication.content_available)
    return (
      receipt?.interpretation === "effective" &&
      publication.conversions.includes(conversion)
    );
  return (
    receipt?.interpretation === "unavailable" &&
    receipt.body === "missing" &&
    !receipt.reasons.some((reason) => EXCLUDED_HISTORY.has(reason))
  );
}

/**
 * One virtual definition under the base-state table of `docs/format.md`.
 * `baseWord` is the word of the base's own body, or null without a body.
 */
export function virtualTarget(
  snapshot: Snapshot,
  evaluation: Evaluation,
  publication: Publication,
  conversion: Conversion,
  baseWord: WordObject | null,
): VirtualTarget {
  const base = publication.id;
  const descriptor: VirtualDescriptor = {
    base,
    conversion,
    rule: "place-conversion-v1",
  };
  const id = virtualDefinitionId(descriptor);
  const receipt = evaluation.receipts[base];
  const effective = receipt?.interpretation === "effective";
  const settled = effective && publication.eligible === "eligible";
  return {
    reference: {
      id,
      descriptor,
      // The snapshot's own body hash is null for a missing body.
      base_body: snapshot.events.get(base)!.header.content!.hash,
      word: baseWord && {
        language: "jbo",
        spelling: `${conversion} ${baseWord.spelling}`,
      },
      base_word: baseWord,
    },
    status: {
      id,
      base,
      eligibility:
        settled && publication.status === "active"
          ? "eligible"
          : settled && publication.status === "deprecated"
            ? "inactive"
            : "unavailable",
      base_status: evaluation.publication_statuses[base] ?? null,
      reasons: [
        ...new Set([
          ...publication.reasons,
          ...(effective ? [] : (receipt?.reasons ?? [])),
          // The evaluation has no reason of its own for these two states.
          ...(publication.eligible === "not_selected" ? ["not_selected"] : []),
          ...(publication.status === "conflicted" ? ["conflicted"] : []),
        ]),
      ].sort(),
    },
  };
}

/**
 * Three questions about a rafsi claim, each with its own answer. They differ in
 * rare cases, so no one of them stands in for another.
 */
/** Does the claim count at all? An effective receipt; an excluded claim does not. */
export function claimCounts(evaluation: Evaluation, id: string): boolean {
  return evaluation.receipts[id]?.interpretation === "effective";
}
/** Is this rafsi in use now, so that a preview shows it? It counts and is not
 * retired: neither the claim nor all definitions of its word are withdrawn. */
export function rafsiInUse(evaluation: Evaluation, id: string): boolean {
  return (
    claimCounts(evaluation, id) &&
    evaluation.publications[id]?.eligible !== "inactive"
  );
}
/** Is evidence missing, so that the list of rafsi is incomplete? A claim that is
 * not excluded and whose body is not here. */
export function claimEvidenceMissing(evaluation: Evaluation, id: string): boolean {
  const receipt = evaluation.receipts[id];
  return (
    !!receipt &&
    !receipt.reasons.includes("outside_retained_history") &&
    receipt.body !== "valid"
  );
}

const wordIndexes = new WeakMap<MaterializedPackages, Map<string, WordObject>>();
export function wordsByEvent(packages: MaterializedPackages) {
  let words = wordIndexes.get(packages);
  if (!words) {
    words = new Map(packages.entries.map(entry => [entry.event, entry.word]));
    wordIndexes.set(packages, words);
  }
  return words;
}

function conversionBases(spelling: string | null, evaluation: Evaluation, packages: MaterializedPackages) {
  const candidates =
    spelling === null ? null : baseCandidates(spelling, evaluation, packages);
  const index = publicationsByWord(evaluation.publications);
  const selected = (word: string | null) =>
    (index.get(word ?? "") ?? []).filter(selectedPublication);
  // A word whose definitions all lack their bodies gives no group.
  const kept = [...(candidates?.words ?? [])]
    .map((word): [string, Publication[]] => [
      word ?? "",
      selected(word).filter(
        (publication) =>
          publication.kind === "definition.publish" &&
          hasVirtual(evaluation, publication, candidates!.conversion),
      ),
    ])
    .filter(([, list]) => list.some((base) => base.content_available))
    .sort(byId)
    .slice(0, MAX_CONVERSION_GROUPS);
  return { candidates, kept };
}

// Only words in the evaluation enter this index, through search hits.
const definitionCounts = new WeakMap<Evaluation, Map<string, number>>();

/** Count All without constructing the virtual targets or reading bodies. */
export function wordDefinitionCounter(evaluation: Evaluation, packages: MaterializedPackages) {
  const byWord = publicationsByWord(evaluation.publications);
  let counts = definitionCounts.get(evaluation);
  if (!counts) {
    counts = new Map();
    definitionCounts.set(evaluation, counts);
  }
  return (word: string, spelling: string): number => {
    let count = counts.get(word);
    if (count !== undefined) return count;
    const { kept } = conversionBases(spelling, evaluation, packages);
    count = (byWord.get(word) ?? []).filter(
      (publication) =>
        publication.kind === "definition.publish" &&
        selectedPublication(publication) &&
        evaluation.receipts[publication.id]?.interpretation === "effective",
    ).length;
    for (const [, list] of kept) count += list.length;
    counts.set(word, count);
    return count;
  };
}

/**
 * The selected publications of a word and, for a converted spelling, its
 * conversion groups and virtual definitions. It reads only the publications of
 * these words. Without a spelling, it does no morphology work.
 */
/** Records of one word that do not count now, sorted within each kind. */
export interface UncountedRecords {
  definitions: string[];
  rafsi: string[];
}
export function conversionEvents(
  spelling: string, evaluation: Evaluation, packages: MaterializedPackages,
) {
  const { kept: groups } = conversionBases(spelling, evaluation, packages);
  return new Set(groups.flatMap(([, list]) => list.map(base => base.id)));
}

export function collectWord(
  id: string,
  spelling: string | null,
  snapshot: Snapshot,
  evaluation: Evaluation,
  packages: MaterializedPackages,
): {
  publications: Publication[];
  /** The publications of this word that a transfer or compromise notice cuts off. */
  excluded: UncountedRecords;
  /** The publications of this word whose key has a cutoff that is not decided yet. */
  waiting: UncountedRecords;
  groups: ConversionGroup[];
  virtuals: VirtualTarget[];
} {
  const index = publicationsByWord(evaluation.publications);
  const selected = (word: string | null) =>
    (index.get(word ?? "") ?? []).filter(selectedPublication);
  // A definition and a rafsi claim count under the same condition: an
  // effective receipt. An excluded, inert or bodyless claim is left out.
  const publications = selected(id).filter(
    (publication) =>
      (publication.kind !== "definition.publish" &&
        publication.kind !== "rafsi.publish") ||
      evaluation.receipts[publication.id]?.interpretation === "effective",
  );
  // A publication with an invalid body never counts, so the cutoff is not why.
  // One with a missing body stays here, because its record can still be read.
  const withReason = (reason: string): UncountedRecords => {
    const ids = (kind: string) =>
      selected(id)
        .filter((publication) => {
          const receipt = evaluation.receipts[publication.id];
          return (
            publication.kind === kind &&
            !!receipt?.reasons.includes(reason) &&
            !receipt.body.startsWith("invalid")
          );
        })
        .map((publication) => publication.id)
        .sort();
    return {
      definitions: ids("definition.publish"),
      rafsi: ids("rafsi.publish"),
    };
  };
  // The evaluation never gives a record both reasons.
  const excluded = withReason("outside_retained_history");
  const waiting = withReason("cutoff_pending");
  const { candidates, kept } = conversionBases(spelling, evaluation, packages);
  if (!candidates || !kept.length)
    return { publications, excluded, waiting, groups: [], virtuals: [] };
  const { conversion } = candidates;
  const words = wordsByEvent(packages);
  return {
    publications,
    excluded,
    waiting,
    groups: kept.map(([word, list]) => {
      const stored = words.get(list.find((base) => base.content_available)!.id);
      return {
        base_word: word,
        conversion,
        context_word: wordId({
          language: "jbo",
          spelling: `${conversion} ${stored!.spelling}`,
        }),
      };
    }),
    virtuals: kept
      .flatMap(([, list]) => list)
      .map((base): [string, VirtualTarget] => {
        const target = virtualTarget(
          snapshot,
          evaluation,
          base,
          conversion,
          words.get(base.id) ?? null,
        );
        return [target.reference.id, target];
      })
      .sort(byId)
      .map(([, target]) => target),
  };
}
