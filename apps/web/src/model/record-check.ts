/** The shared core checks a new record before its first signature. */
import {
  canonicalize,
  contentHash,
  identityFromSeed,
  inspectBody,
  omitDefinitionDefaults,
  rafsiPairId,
  signHeader,
  stripAcuteAccents,
  utf8,
  validateAction,
  validClaimRafsi,
} from "../../../../packages/core/src/browser.ts";
import { coreErrorText } from "../lib/core-error.ts";
import { ADDRESS_RULE, refusedAddresses, signedAddresses } from "./address.ts";
import type { RafsiBody, RichText } from "./types.ts";

/** A Unicode regex matches lone surrogates without matching valid pairs. */
export function invalidUnicode(value: unknown): boolean {
  if (typeof value === "string") return /[\ud800-\udfff]/u.test(value);
  if (value && typeof value === "object")
    return Object.values(value).some(invalidUnicode);
  return false;
}
export interface RecordCheck {
  action: boolean;
  /** The core's reason for a refused body, or null. */
  body: string | null;
}
/**
 * Check an action and its body exactly as admission does. A disposable key
 * signs a throwaway header, so no real key or history is involved.
 */
export function checkRecord(
  action: Record<string, unknown>,
  body: unknown,
): RecordCheck {
  const stored =
    action.kind === "definition.publish" ? omitDefinitionDefaults(body) : body;
  const canonical = utf8(canonicalize(utf8(JSON.stringify(stored))));
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const envelope = utf8(
    JSON.stringify(
      signHeader(seed, {
        version: 1,
        issuer: identityFromSeed(seed),
        previous: [],
        nonce: "0".repeat(32),
        action,
        content: { hash: contentHash(canonical), bytes: canonical.length },
      }),
    ),
  );
  const result = inspectBody(envelope, canonical);
  return {
    action: validateAction(envelope),
    body:
      result.availability === "valid"
        ? null
        : (result.reason ?? result.availability),
  };
}
/** A sentence for a form when the core refuses the record that it would sign. The field holds its rich text. */
export function recordProblem(
  action: Record<string, unknown>,
  body: unknown,
  field: string,
): string | null {
  if (invalidUnicode(body))
    return "The text contains an invalid Unicode character. Replace that character before publishing.";
  const [address] = refusedAddresses(body);
  if (address !== undefined)
    return `The ${field} links "${address}", which is not a valid address. ${ADDRESS_RULE}`;
  try {
    const check = checkRecord(action, body);
    if (check.body) return `The format rules reject the record: ${check.body}.`;
    return check.action ? null : "The format rules reject the action.";
  } catch (error) {
    return `The shared core could not check the record: ${coreErrorText(error)}.`;
  }
}
/** What makes a prepared rafsi unfit for a claim on this word, as the end of a sentence, or null. */
export function rafsiProblem(word: string, rafsi: string): string | null {
  if (stripAcuteAccents(rafsi) !== rafsi)
    return "requires a spelling without acute accents.";
  if (utf8(rafsi).length > 64) return "exceeds 64 bytes.";
  if (validClaimRafsi(rafsi)) return null;
  try {
    rafsiPairId(word, rafsi);
  } catch (error) {
    return `has an invalid spelling: ${coreErrorText(error)}.`;
  }
  return "has an invalid spelling.";
}
/** What makes a prepared abstractor unfit, as the end of a sentence, or null. The core rules decide. */
export function abstractorProblem(abstractor: string): string | null {
  if (stripAcuteAccents(abstractor) !== abstractor)
    return "requires a plain spelling without acute accents.";
  if (utf8(abstractor).length > 64) return "exceeds 64 bytes.";
  if (validClaimRafsi(abstractor)) return null;
  return "is not a strict spelling: nonempty NFC text without controls or edge whitespace.";
}
/** The action and body of one native rafsi claim. */
export function rafsiClaim(
  word: string,
  spelling: string,
  rafsi: string,
  rationale: RichText,
) {
  const body: RafsiBody = {
    word: { language: "jbo", spelling: stripAcuteAccents(spelling) },
    rafsi,
    rationale: signedAddresses(rationale),
    sources: [],
    legacy: null,
  };
  const action = {
    kind: "rafsi.publish",
    word,
    assignment: rafsiPairId(word, rafsi),
    origin: "native",
  };
  return { action, body };
}
