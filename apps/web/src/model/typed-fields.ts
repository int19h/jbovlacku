/**
 * Texts that an author typed in a field and that are not its value. They stay
 * beside the value in the draft, so nothing replaces them in silence.
 */
interface NumberRule {
  minimum: number;
  maximum: number;
  /** What an empty field means. Without it the field needs a number. */
  empty?: number | null;
  /** Another check asks for the number of an empty field. */
  required?: true;
}
const rules = {
  placeNumber: { minimum: 1, maximum: 65535 },
  placeMinimum: { minimum: 0, maximum: 256 },
  sourcePlace: { minimum: 1, maximum: 65535, empty: null, required: true },
  arityCount: { minimum: 0, maximum: 65535 },
  operandMinimum: { minimum: 0, maximum: 65535 },
  operandMaximum: { minimum: 0, maximum: 65535, empty: null },
  weightNumerator: { minimum: 0, maximum: 1_000_000_000, empty: null },
  weightDenominator: { minimum: 1, maximum: 1_000_000_000, empty: 1 },
} satisfies Record<string, NumberRule>;
export type NumberKey = keyof typeof rules;
/** A typed text and the label of its field. */
export interface TypedText {
  text: string;
  label: string;
}
export interface TypedFields {
  typed?: Partial<Record<NumberKey | "rafsi" | "source", TypedText>>;
}
/** The value of a number field, or undefined when the text is not a valid one. */
export function readNumber(
  key: NumberKey,
  text: string,
): number | null | undefined {
  const rule: NumberRule = rules[key];
  const typed = text.trim();
  if (!typed) return rule.empty;
  const value = /^\d+$/.test(typed) ? Number(typed) : NaN;
  return value >= rule.minimum && value <= rule.maximum ? value : undefined;
}
/** What is wrong with the text of a number field, or null. */
export function numberAdvice(
  key: NumberKey,
  { text, label }: TypedText,
): string | null {
  if (readNumber(key, text) !== undefined) return null;
  const rule: NumberRule = rules[key];
  return `${label}: enter a whole number from ${rule.minimum.toLocaleString("en")} to ${rule.maximum.toLocaleString("en")}${rule.empty === undefined || rule.required ? "" : ", or leave the field empty"}.`;
}
/** Keeps the typed text of a field, or drops it when the field has its value. */
export function keepTyped(
  owner: TypedFields,
  key: keyof NonNullable<TypedFields["typed"]>,
  kept?: TypedText,
) {
  const typed = { ...owner.typed };
  if (kept) typed[key] = kept;
  else delete typed[key];
  if (Object.keys(typed).length) owner.typed = typed;
  else delete owner.typed;
}
