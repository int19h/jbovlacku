/**
 * One description for a signing choice. The waiting page, the unlock prompt
 * and the first-signature notice all name the same target, so a person can
 * check which record they are about to sign. A definition shows its sentence;
 * a rafsi pair shows its spelling and word. The exact IDs stay under Details.
 */
import { disclosure, el, p } from "../lib/dom.ts";
import { languageName } from "../lib/format.ts";
import { plainText } from "../model/richtext.ts";
import type { DefinitionBody, JudgmentValue } from "../model/types.ts";

/** The facts that name one signing target to a reader. */
export interface ChoiceTarget {
  /** "cukta · English" for a definition, "cku for cukta" for a pair. */
  name: string;
  /** The definition sentence as plain text. Null for a pair. */
  sentence: string | null;
  publicJudgment?: () => string;
  /** True when a definition's text could not be read. */
  unavailable?: boolean;
  /** True when only a shortened preview is available, not the whole text. */
  shortened?: boolean;
  /** Exact identifiers, each with a label, shown under Details. */
  details: [string, string][];
}

export function definitionTarget(
  body: Pick<DefinitionBody, "word" | "language" | "text"> | null | undefined,
  id: string,
): ChoiceTarget {
  if (!body)
    return {
      name: "Definition",
      sentence: null,
      unavailable: true,
      details: [["Record", id]],
    };
  return {
    name: `${body.word.spelling} · ${languageName(body.language)}`,
    sentence: plainText(body.text).trim(),
    details: [["Record", id]],
  };
}

export function pairTarget(
  rafsi: string,
  spelling: string,
  pair: string,
): ChoiceTarget {
  return {
    name: `${rafsi} for ${spelling}`,
    sentence: null,
    details: [["Pair", pair]],
  };
}

/** Over 120 characters, the first 80 and the last 40, with the rest one press away.
 * Counts characters, not UTF-16 units, so a cut never splits a surrogate pair. */
function excerpt(sentence: string): { text: string; full: string | null } {
  const chars = [...sentence];
  if (chars.length <= 120) return { text: sentence, full: null };
  return {
    text: `${chars.slice(0, 80).join("")}…${chars.slice(-40).join("")}`,
    full: sentence,
  };
}

/** The sentence and the exact IDs of a target. The name stays with the label. */
export function choiceDetail(target: ChoiceTarget): HTMLElement {
  const box = el("div", { class: "stack small choice-detail" });
  if (target.publicJudgment) box.append(p(target.publicJudgment()));
  if (target.unavailable) {
    box.append(p("Definition text unavailable"));
    for (const [, value] of target.details)
      box.append(p(value, "meta fingerprint"));
    return box;
  }
  if (target.sentence !== null) {
    const short = excerpt(target.sentence);
    box.append(p(short.text));
    if (target.shortened)
      box.append(p("This row shows a shortened preview, not the whole text.", "meta"));
    else if (short.full !== null) {
      const full = short.full;
      box.append(disclosure("Full definition", () => p(full)));
    }
  }
  if (target.details.length)
    box.append(
      disclosure("Details", () =>
        el(
          "dl",
          { class: "kv", style: "grid-template-columns:1fr" },
          ...target.details.map(([name, value]) =>
            el("div", {}, el("dt", { text: name }), el("dd", { text: value })),
          ),
        ),
      ),
    );
  return box;
}

/** A spoken name for a control that acts on the target, distinct per record. */
export function choiceSpeech(target: ChoiceTarget): string {
  if (target.unavailable) return `${target.name}, definition text unavailable`;
  if (target.sentence === null) return target.name;
  return `${target.name}: ${excerpt(target.sentence).text}`;
}

/** A signing choice as the waiting page, the unlock prompt and the notice show it. */
export interface ChoiceDescription {
  /** The action and its target, one line. */
  label: string;
  /** The sentence and the exact IDs of the target. */
  detail?: () => HTMLElement;
  /** The label of the first-signature button for this choice. */
  confirm?: string;
}

export function judgmentChoice(
  target: ChoiceTarget,
  value: JudgmentValue,
): ChoiceDescription {
  const verb =
    value === "bless"
      ? "Endorsing"
      : value === "curse"
        ? "Opposing"
        : "Clearing my judgment on";
  const confirm =
    value === "bless"
      ? "Sign endorsement"
      : value === "curse"
        ? "Sign opposition"
        : "Clear judgment";
  return {
    label: target.publicJudgment
      ? `${value === "bless" ? "Endorse" : value === "curse" ? "Oppose" : "Clear my judgment on"} ${target.name}`
      : `${verb} ${target.name}`,
    detail: () => choiceDetail(target),
    confirm,
  };
}
