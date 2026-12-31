import { analyzeWord } from "./index.ts";
import { bondProfile, type Part } from "./lujvo.ts";
import { asciiLower, normalizeWord, trimWord } from "./phonotactics.ts";
import { gismuShape, isShortRafsiForm } from "./rafsi.ts";
import type { MorphologyProfile, RecoveredPart } from "./types.ts";
import { ZEI_JOIN } from "./zei.ts";

export type Conversion = "se" | "te" | "ve" | "xe";
export interface ConversionSpelling {
  conversion: Conversion;
  form: "phrase" | "lujvo";
  /** Base spellings to look up, in the profile's normalized letters, the most exact first. */
  bases: string[];
  /** For a phrase: the kind of the base under the profile. For a lujvo: null. */
  base_kind: "gismu" | "lujvo" | "fuhivla" | "cmavo" | null;
  /** A short rafsi that names the base. Then `bases` is empty and the caller resolves it. */
  rafsi: string | null;
}

const PROFILES: readonly MorphologyProfile[] = [
  "cll",
  "extended",
  "extended-v2",
  "extended-v4",
];

const PHRASE_CONVERSIONS: Readonly<Record<string, Conversion>> = {
  se: "se",
  te: "te",
  ve: "ve",
  xe: "xe",
};

const LUJVO_CONVERSIONS: Readonly<Record<string, Conversion>> = {
  sel: "se",
  ter: "te",
  vel: "ve",
  xel: "xe",
};

function isZeiReading(reading: readonly RecoveredPart[]): boolean {
  return reading.some((part) => part.join_before === ZEI_JOIN);
}

function sameTexts(
  reading: readonly RecoveredPart[],
  expected: readonly string[],
): boolean {
  return (
    reading.length === expected.length &&
    reading.every((part, index) => part.text === expected[index])
  );
}

function normalizePrefix(
  profile: MorphologyProfile,
  rawPrefix: string,
): Conversion | null {
  if (rawPrefix.normalize("NFD").includes("\u0301")) return null;
  let normalized: string | null;
  if (profile === "extended-v4") {
    if (/[^A-Za-z',’.]/.test(rawPrefix)) return null;
    normalized = asciiLower(rawPrefix)
      .replaceAll("’", "'")
      .replaceAll("h", "'")
      .replaceAll(",", "")
      .replace(/^\./, "");
  } else {
    normalized = normalizeWord(rawPrefix);
  }
  return normalized !== null && Object.hasOwn(PHRASE_CONVERSIONS, normalized)
    ? PHRASE_CONVERSIONS[normalized]
    : null;
}

export function conversionSpelling(
  profile: MorphologyProfile,
  spelling: string,
): ConversionSpelling | null {
  try {
    if (typeof spelling !== "string" || !PROFILES.includes(profile))
      return null;
    const trimmed = trimWord(spelling);
    if (!trimmed) return null;
    // A single word of plain letters can only start with a conversion rafsi.
    // Leave punctuation, accents and phrases to the full parser.
    if (/^[a-z]+$/i.test(trimmed) && !/^(sel|ter|vel|xel)/i.test(trimmed)) return null;

    const phraseMatch = /^([^\t\n\r ]+)[\t\n\r ]+([\s\S]+)$/.exec(trimmed);
    if (phraseMatch !== null) {
      const conversion = normalizePrefix(profile, phraseMatch[1]);
      if (conversion === null) return null;
      const rest = analyzeWord(profile, phraseMatch[2]);
      if (
        rest.normalized === null ||
        (rest.kind !== "gismu" &&
          rest.kind !== "lujvo" &&
          rest.kind !== "fuhivla" &&
          rest.kind !== "cmavo")
      )
        return null;
      if (
        rest.kind === "lujvo" &&
        rest.readings[0] !== undefined &&
        isZeiReading(rest.readings[0])
      ) {
        if (/^bu(?:[.\t\n\r ]+bu)*$/.test(rest.readings[0][0].text))
          return null;
        if (
          profile === "extended-v4" &&
          analyzeWord(profile, trimmed).kind === "lujvo"
        )
          return null;
      }
      return {
        conversion,
        form: "phrase",
        bases: [rest.normalized],
        base_kind: rest.kind,
        rafsi: null,
      };
    }

    const analysis = analyzeWord(profile, trimmed);
    if (
      analysis.kind !== "lujvo" ||
      analysis.normalized === null ||
      analysis.readings.length === 0
    )
      return null;
    const reading = analysis.readings[0];
    if (reading.length < 2 || isZeiReading(reading)) return null;
    const first = reading[0];
    if (first.kind !== "rafsi" || !Object.hasOwn(LUJVO_CONVERSIONS, first.text))
      return null;
    const conversion = LUJVO_CONVERSIONS[first.text];

    if (reading.length === 2) {
      const second = reading[1];
      if (gismuShape(second.text) !== null || second.kind === "core") {
        return {
          conversion,
          form: "lujvo",
          bases: [second.text],
          base_kind: null,
          rafsi: null,
        };
      }
      if (isShortRafsiForm(second.text)) {
        return {
          conversion,
          form: "lujvo",
          bases: [],
          base_kind: null,
          rafsi: second.text,
        };
      }
      return null;
    }

    const second = reading[1];
    if (
      second.kind === "rafsi" &&
      Object.hasOwn(LUJVO_CONVERSIONS, second.text)
    )
      return null;

    const restParts = reading.slice(1);
    const expectedTexts = restParts.map((part) => part.text);
    const prefixLength = first.text.length + (second.join_before?.length ?? 0);
    const tailCandidate = analysis.normalized.slice(prefixLength);
    const bonded = bondProfile(
      profile,
      restParts.map(
        (part): Part => ({
          text: part.text,
          kind: part.kind,
        }),
      ),
    );
    const rebuiltCandidate = bonded === null ? null : bonded.join("");

    const bases: string[] = [];
    for (const candidate of [tailCandidate, rebuiltCandidate]) {
      if (!candidate || bases.includes(candidate)) continue;
      const parsed = analyzeWord(profile, candidate);
      if (
        parsed.kind === "lujvo" &&
        parsed.normalized !== null &&
        parsed.readings[0] !== undefined &&
        !isZeiReading(parsed.readings[0]) &&
        sameTexts(parsed.readings[0], expectedTexts) &&
        !bases.includes(parsed.normalized)
      ) {
        bases.push(parsed.normalized);
      }
    }
    if (bases.length === 0) return null;
    return {
      conversion,
      form: "lujvo",
      bases,
      base_kind: null,
      rafsi: null,
    };
  } catch {
    return null;
  }
}

/** Spellings to look up when the conversion names its base without a short rafsi. */
export function conversionBases(parsed: ConversionSpelling, spelling: string) {
  const bases = [...parsed.bases];
  // `bases` has normalized letters. `Vecnu`, `vecnu.` and `vecnu` are three
  // words, so the exact rest of a phrase is a candidate too.
  if (parsed.form === "phrase")
    bases.push(spelling.replace(/^[^\t\n\r ]+[\t\n\r ]+/, ""));
  return bases;
}
