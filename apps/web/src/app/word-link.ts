import { virtualDefinitionId, wordId, type VirtualDescriptor } from "../../../../packages/core/src/browser.ts";

/**
 * Path of a word. A browser drops "." and ".." as dot segments, and the word
 * page treats an id-shaped path as a word id, so those spellings use their
 * own word id. Every other spelling stays in the path as given.
 */
export function wordLink(spelling: string, language?: string): string {
  const key =
    spelling === "." ||
    spelling === ".." ||
    /^jvw1:[0-9a-f]{64}$/.test(spelling)
      ? wordId({ language: "jbo", spelling })
      : spelling;
  return `/word/${encodeURIComponent(key)}${language ? `?lang=${encodeURIComponent(language)}` : ""}`;
}

export const virtualLink = (descriptor: VirtualDescriptor, id = virtualDefinitionId(descriptor)) =>
  `/virtual-definition/${encodeURIComponent(id)}?${new URLSearchParams({ ...descriptor })}`;

/** The signed subject is separate from the event that records the vote. */
export function judgmentSubject(action: Record<string, unknown>) {
  const target = String(action.target);
  if (!target.startsWith("jvv1:")) return {
    subject: target,
    href: `/${target.startsWith("jve1:") ? "definition" : "rafsi-pair"}/${encodeURIComponent(target)}`,
  };
  const descriptor = action.virtual as VirtualDescriptor;
  try {
    if (virtualDefinitionId(descriptor) === target)
      return { subject: `${descriptor.conversion} conversion of ${descriptor.base}`, href: virtualLink(descriptor, target), descriptor };
  } catch { /* Activity can include invalid actions. */ }
  return { subject: `${target} Conversion link unavailable.`, href: "" };
}
