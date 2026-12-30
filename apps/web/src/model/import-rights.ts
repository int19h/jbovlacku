import { LENSISKU_LICENSE, LENSISKU_NOTICE, LENSISKU_ORIGIN } from "../../../../packages/core/src/lensisku-rights.ts";
import type { DefinitionBody, SourceReference } from "./types.ts";

export const sameSourceReference = (a: SourceReference, b: SourceReference) =>
  a.label === b.label && a.url === b.url && a.event === b.event && a.locator === b.locator;

export const isLensiskuNotice = (source: SourceReference) =>
  sameSourceReference(source, LENSISKU_NOTICE);

export const hasExactNotice = (sources: SourceReference[]) =>
  sources.filter(isLensiskuNotice).length === 1;

export function importsWithNotice(body: DefinitionBody | null, origin: unknown): boolean {
  return origin === "import" && body?.legacy?.source === LENSISKU_ORIGIN &&
    (body.legacy.extraction === "lensisku-detail-fidelity-v1" ||
      body.legacy.extraction === "lensisku-sql-fidelity-v3") &&
    (body.legacy.record as { kind?: string } | undefined)?.kind === "definition" &&
    body.license.expression === LENSISKU_LICENSE && body.license.url === LENSISKU_NOTICE.url &&
    hasExactNotice(body.sources);
}

export const importRightsMessage = (verified: boolean) => verified
  ? "The importer cites Lensisku’s public-domain notice. Your CC0 release covers only your own text."
  : "The rights to the imported text are unknown. Your CC0 release covers only your own text.";

export const importCitation = (event: string): SourceReference => ({
  label: "Imported publication revised by this definition",
  url: null,
  event,
  locator: null,
});
