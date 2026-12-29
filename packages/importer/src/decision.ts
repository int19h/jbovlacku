import { canonical, type Carrier } from "./index.ts";

const FIELDS = [
  "word",
  "language",
  "text",
  "notes",
  "etymology",
  "classification",
  "labels",
  "glosses",
  "place_keywords",
  "place_keyword_indices",
  "official_rafsi",
  "experimental_rafsi",
] as const;

export type Lexical = Record<
  (typeof FIELDS)[number],
  { known: unknown } | { unknown: true }
>;

export interface Comparison {
  lexical: Lexical;
  sqlKeywords?: {
    values: {
      place: number;
      word: string;
      meaning: string | null;
      language: string;
    }[];
    snapshot: string;
  };
}

export const coverage = (lexical: Lexical) =>
  FIELDS.filter((field) => "known" in lexical[field]);

export const ambiguousReturn =
  "The partial capture agrees with multiple prior revisions. Source reversion remains unresolved.";

type Candidate = { event: string; comparison: Comparison };
type Decision =
  | { kind: "publish" }
  | { kind: "ambiguous" }
  | { kind: "reused" | "reverted"; event: string; comparison: Comparison };

export function decidePublication(
  incoming: Comparison,
  selected: string | undefined,
  history: Candidate[],
): Decision {
  const matches = history.filter(({ comparison }) => {
    const compatible = FIELDS.every((field) => {
      const a = comparison.lexical[field];
      const b = incoming.lexical[field];
      return !("known" in a && "known" in b) || canonical(a) === canonical(b);
    });
    return compatible && (
      !comparison.sqlKeywords ||
      !incoming.sqlKeywords ||
      canonical(comparison.sqlKeywords.values) === canonical(incoming.sqlKeywords.values)
    );
  });
  // Only SQL can distinguish a full match from one with unknown keyword evidence.
  const exact = incoming.sqlKeywords
    ? matches.filter(({ comparison }) =>
        comparison.sqlKeywords && canonical(comparison.lexical) === canonical(incoming.lexical),
      )
    : [];
  const candidates = exact.length ? exact : matches;
  const match =
    candidates.find(({ event }) => event === selected) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (!match) return { kind: candidates.length ? "ambiguous" : "publish" };
  const prior = match.comparison;
  return {
    kind: match.event === selected ? "reused" : "reverted",
    event: match.event,
    comparison: {
      lexical: Object.fromEntries(FIELDS.map((field) => [
        field, "known" in incoming.lexical[field] ? incoming.lexical[field] : prior.lexical[field],
      ])) as Lexical,
      sqlKeywords: prior.sqlKeywords ?? incoming.sqlKeywords,
    },
  };
}

export function revisionParents(
  word: string,
  language: string,
  latestFirst: Iterable<Carrier>,
): string[] {
  for (const { envelope } of latestFirst)
    if (envelope.header.action.word === word && envelope.header.action.language === language)
      return [envelope.id];
  return [];
}
