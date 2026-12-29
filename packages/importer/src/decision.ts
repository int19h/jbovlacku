import { contentHash, inspectHostStoredBody, omitDefinitionDefaults, utf8 } from "../../core/src/index.ts";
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
  const match =
    matches.find(({ event }) => event === selected) ??
    (matches.length === 1 ? matches[0] : undefined);
  if (!match) return { kind: matches.length ? "ambiguous" : "publish" };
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

/** Check the unsigned draft with the same core schema used for signed bodies. */
export function checkDefinition(body: Carrier["body"], word: string, issuer: string): void {
  const bytes = utf8(canonical(omitDefinitionDefaults(body)));
  if (bytes.length > 256 * 1024)
    throw new Error("The retained definition and source history exceed the 256 KiB body limit.");
  const checked = inspectHostStoredBody({
    version: 1, issuer, previous: [], nonce: "0".repeat(32),
    action: { kind: "definition.publish", word, language: body.language, parents: [], origin: "import" },
    content: { hash: contentHash(bytes), bytes: bytes.length },
  }, bytes);
  if (checked.availability !== "valid")
    throw new Error(`Draft does not satisfy version 1 action and body rules. ${checked.reason}`);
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
