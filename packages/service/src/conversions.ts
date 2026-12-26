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
  conversionSpelling,
  type MorphologyProfile,
} from "../../morphology/src/index.ts";
import type { MaterializedPackages } from "./packages.ts";
import type { Snapshot } from "./storage.ts";

export const CONVERSION_MORPHOLOGY_PROFILE: MorphologyProfile = "extended-v4";
export const MAX_CONVERSION_GROUPS = 16;

export interface WordObject {
  language: "jbo";
  spelling: string;
}

export interface VirtualReference {
  id: string;
  descriptor: VirtualDescriptor;
  base_body: string;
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

const cachedRafsiClaims = new WeakMap<
  MaterializedPackages,
  ReadonlyMap<string, readonly [string, string][]>
>();

const cachedWordsByEvent = new WeakMap<
  MaterializedPackages,
  ReadonlyMap<string, WordObject>
>();

/** Reverse rafsi claim index built once per materialized snapshot. */
export function rafsiClaimIndex(
  packages: MaterializedPackages,
): ReadonlyMap<string, readonly [string, string][]> {
  let index = cachedRafsiClaims.get(packages);
  if (!index) {
    const built = new Map<string, [string, string][]>();
    for (const [word, claims] of Object.entries(
      packages.searchRafsiClaims ?? {},
    )) {
      for (const [claimId, rafsi] of claims) {
        if (rafsi === null) continue;
        let entries = built.get(rafsi);
        if (!entries) {
          entries = [];
          built.set(rafsi, entries);
        }
        entries.push([word, claimId]);
      }
    }
    index = built;
    cachedRafsiClaims.set(packages, index);
  }
  return index;
}

/** Stored headword lookup by definition event ID, built once per snapshot. */
export function definitionWordsByEvent(
  packages: MaterializedPackages,
): ReadonlyMap<string, WordObject> {
  let map = cachedWordsByEvent.get(packages);
  if (!map) {
    const built = new Map<string, WordObject>();
    for (const entry of packages.entries) built.set(entry.event, entry.word);
    map = built;
    cachedWordsByEvent.set(packages, map);
  }
  return map;
}

/** Word ID for a valid Lojban spelling, or null when invalid. */
export function checkedLojbanWordId(spelling: string): string | null {
  if (!validWordIdSpellings([spelling])) return null;
  try {
    return wordId({ language: "jbo", spelling });
  } catch {
    return null;
  }
}

const CAUSAL_MISSING_BODY_EXCLUSIONS = new Set([
  "own_history_pending",
  "outside_retained_history",
  "cutoff_pending",
  "incomplete_group",
  "invalid_action",
]);

/** Mirrors `Evaluation::base_has_missing_body` in `jvc-state`. */
export function baseHasMissingBody(
  evaluation: Evaluation,
  publication: Publication,
): boolean {
  if (publication.content_available) return false;
  const receipt = evaluation.receipts[publication.id];
  if (!receipt) return false;
  if (receipt.interpretation === "effective")
    return receipt.body !== "invalid" && !receipt.body.startsWith("invalid:");
  if (receipt.interpretation === "unavailable")
    return (
      receipt.body === "missing" &&
      !receipt.reasons.some((reason) =>
        CAUSAL_MISSING_BODY_EXCLUSIONS.has(reason),
      )
    );
  return false;
}

export function candidateBaseWords(
  spelling: string,
  packages: MaterializedPackages,
  evaluation: Evaluation,
): { conversion: Conversion; baseWordIds: ReadonlySet<string> } | null {
  const parsed = conversionSpelling(
    CONVERSION_MORPHOLOGY_PROFILE,
    stripAcuteAccents(spelling),
  );
  if (!parsed) return null;
  const baseWordIds = new Set<string>();
  if (parsed.form === "phrase") {
    const match = /^[^\t\n\r ]+[\t\n\r ]+([\s\S]+)$/.exec(spelling);
    if (match) {
      const exactId = checkedLojbanWordId(match[1]);
      if (exactId) baseWordIds.add(exactId);
    }
    for (const base of parsed.bases) {
      const id = checkedLojbanWordId(base);
      if (id) baseWordIds.add(id);
    }
  } else if (parsed.rafsi !== null) {
    for (const [baseWordId, claimId] of rafsiClaimIndex(packages).get(
      parsed.rafsi,
    ) ?? []) {
      const claim = evaluation.publications[claimId];
      if (
        claim?.eligible === "eligible" &&
        evaluation.receipts[claimId]?.interpretation === "effective"
      )
        baseWordIds.add(baseWordId);
    }
  } else {
    for (const base of parsed.bases) {
      const id = checkedLojbanWordId(base);
      if (id) baseWordIds.add(id);
    }
  }
  return { conversion: parsed.conversion, baseWordIds };
}

export function collectWordPublicationsAndVirtuals(
  wordIdValue: string,
  spelling: string,
  snapshot: Snapshot,
  evaluation: Evaluation,
  packages: MaterializedPackages,
): {
  publications: Publication[];
  groups: ConversionGroup[];
  virtuals: VirtualReference[];
  virtualStatuses: VirtualStatus[];
} {
  const candidate = candidateBaseWords(spelling, packages, evaluation);
  const wantBases =
    candidate && candidate.baseWordIds.size > 0
      ? candidate.baseWordIds
      : null;
  const publications: Publication[] = [];
  const baseDefinitions = wantBases ? new Map<string, Publication[]>() : null;

  for (const publication of Object.values(evaluation.publications)) {
    if (publication.eligible === "not_selected") continue;
    if (
      publication.word === wordIdValue &&
      (publication.kind !== "definition.publish" ||
        evaluation.receipts[publication.id]?.interpretation === "effective")
    )
      publications.push(publication);
    if (
      baseDefinitions &&
      publication.kind === "definition.publish" &&
      wantBases!.has(publication.word)
    ) {
      let list = baseDefinitions.get(publication.word);
      if (!list) {
        list = [];
        baseDefinitions.set(publication.word, list);
      }
      list.push(publication);
    }
  }

  const groups: ConversionGroup[] = [];
  const virtualPairs: { reference: VirtualReference; status: VirtualStatus }[] =
    [];

  if (baseDefinitions && candidate) {
    const conversion = candidate.conversion;
    const wordsByEvent = definitionWordsByEvent(packages);
    for (const baseWordId of [...baseDefinitions.keys()].sort()) {
      if (groups.length >= MAX_CONVERSION_GROUPS) break;
      const defs = baseDefinitions
        .get(baseWordId)!
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const convertible = defs.find(
        (p) =>
          p.content_available &&
          evaluation.receipts[p.id]?.interpretation === "effective" &&
          p.conversions.includes(conversion),
      );
      if (!convertible) continue;
      const storedBaseWord = wordsByEvent.get(convertible.id);
      if (!storedBaseWord) continue;
      const contextWord = wordId({
        language: "jbo",
        spelling: `${conversion} ${storedBaseWord.spelling}`,
      });
      groups.push({
        base_word: baseWordId,
        conversion,
        context_word: contextWord,
      });

      for (const def of defs) {
        const headerHash = snapshot.events[def.id]?.header.content?.hash;
        if (!headerHash) continue;
        if (def.content_available) {
          if (
            evaluation.receipts[def.id]?.interpretation !== "effective" ||
            !def.conversions.includes(conversion)
          )
            continue;
          const baseWord = wordsByEvent.get(def.id);
          if (!baseWord) continue;
          const descriptor: VirtualDescriptor = {
            base: def.id,
            conversion,
            rule: "place-conversion-v1",
          };
          const id = virtualDefinitionId(descriptor);
          const eligibility: VirtualStatus["eligibility"] =
            def.eligible === "eligible" && def.status === "active"
              ? "eligible"
              : def.eligible === "eligible" && def.status === "deprecated"
                ? "inactive"
                : "unavailable";
          virtualPairs.push({
            reference: {
              id,
              descriptor,
              base_body: headerHash,
              word: {
                language: "jbo",
                spelling: `${conversion} ${baseWord.spelling}`,
              },
              base_word: baseWord,
            },
            status: {
              id,
              base: def.id,
              eligibility,
              base_status: evaluation.publication_statuses[def.id] ?? null,
              reasons: [...def.reasons].sort(),
            },
          });
        } else if (baseHasMissingBody(evaluation, def)) {
          const descriptor: VirtualDescriptor = {
            base: def.id,
            conversion,
            rule: "place-conversion-v1",
          };
          const id = virtualDefinitionId(descriptor);
          const reasons = [
            ...new Set([...def.reasons, "body_unavailable"]),
          ].sort();
          virtualPairs.push({
            reference: {
              id,
              descriptor,
              base_body: headerHash,
              word: null,
              base_word: null,
            },
            status: {
              id,
              base: def.id,
              eligibility: "unavailable",
              base_status: evaluation.publication_statuses[def.id] ?? null,
              reasons,
            },
          });
        }
      }
    }
  }

  virtualPairs.sort((a, b) =>
    a.reference.id < b.reference.id
      ? -1
      : a.reference.id > b.reference.id
        ? 1
        : 0,
  );

  return {
    publications,
    groups,
    virtuals: virtualPairs.map((pair) => pair.reference),
    virtualStatuses: virtualPairs.map((pair) => pair.status),
  };
}
