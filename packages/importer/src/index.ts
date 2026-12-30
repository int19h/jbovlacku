import { canonicalize, utf8 } from "../../core/src/index.ts";
import type { Comparison, Lexical } from "./decision.ts";

export type { Lexical } from "./decision.ts";
export interface Carrier {
  envelope: {
    id: string;
    header: {
      issuer: string;
      previous: string[];
      content: { hash: string; bytes: number } | null;
      action: Record<string, unknown>;
    };
    signature: string;
  };
  body: Record<string, any>;
}
interface Version {
  lexical: Lexical;
  comparison: Comparison;
  digest: string;
  carrier: Carrier;
}
interface Entry {
  selected: string;
  baseline: Lexical;
  versions: Version[];
  observations: {
    snapshot: string;
    lexical_digest: string;
    coverage: string[];
    publication: string;
    disposition: string;
    extraction?: string;
    source_values: { valsiid: unknown; time: unknown };
    original: unknown;
  }[];
}
export interface Journal {
  format: "jbovlacku-import-journal-v1";
  source: string;
  importer: string;
  head: string | null;
  entries: Record<string, Entry>;
  views: Carrier[];
  rafsi_claims?: Carrier[];
  /** Last durable run read by this proposal. It prevents stale writes. */
  ledger_run?: number;
}
export type Roots = { identity: string; q: { numerator: number; denominator: number } }[];

export const canonical = (value: unknown): string =>
  canonicalize(utf8(JSON.stringify(value)));
