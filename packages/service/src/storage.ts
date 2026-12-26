import type {
  StoredVerifiedRecord,
  VerifiedRecordBinding,
} from "./verified-records.ts";
import type { Header } from "../../core/src/index.ts";
import type {
  SemanticRecordBinding,
  StoredSemanticRecord,
} from "./semantic/storage.ts";
export interface ObjectStore {
  get(hash: string): Promise<Uint8Array | null>;
  put(hash: string, bytes: Uint8Array): Promise<void>;
}
export interface PartStore {
  get(hash: string): Promise<Uint8Array | null>;
  put(hash: string, bytes: Uint8Array): Promise<void>;
  delete(hash: string): Promise<void>;
  list(): Promise<string[]>;
  size?(hash: string): Promise<number | null>;
}
export class MemoryPartStore implements PartStore {
  private parts = new Map<string, Uint8Array>();
  async get(hash: string): Promise<Uint8Array | null> {
    const bytes = this.parts.get(hash);
    return bytes ? bytes.slice() : null;
  }
  async put(hash: string, bytes: Uint8Array): Promise<void> {
    this.parts.set(hash, bytes.slice());
  }
  async delete(hash: string): Promise<void> {
    this.parts.delete(hash);
  }
  async list(): Promise<string[]> {
    return [...this.parts.keys()].sort();
  }
  async size(hash: string): Promise<number | null> {
    return this.parts.get(hash)?.byteLength ?? null;
  }
}
export interface StoredEvent {
  envelope_hash: string;
  body_hash: string | null;
  header: Header;
  signature: number[];
  position: number;
}
export interface State {
  revision: number;
  position: number;
  snapshot: string | null;
  events: Record<string, StoredEvent>;
  selections: string[];
  snapshots: string[];
  journal: { position: number; id: string }[];
  materialized_position: number;
  materialized_snapshot: string | null;
}
export type StateMetadata = Pick<
  State,
  | "revision"
  | "position"
  | "snapshot"
  | "materialized_position"
  | "materialized_snapshot"
>;
export const emptyState = (): State => ({
  revision: 0,
  position: 0,
  snapshot: null,
  events: {},
  selections: [],
  snapshots: [],
  journal: [],
  materialized_position: 0,
  materialized_snapshot: null,
});
export interface Coordinator {
  getSemanticRecord?(
    binding: SemanticRecordBinding,
  ): Promise<StoredSemanticRecord | null>;
  saveSemanticRecords?(records: StoredSemanticRecord[]): Promise<void>;
  getVerifiedRecord?(
    binding: VerifiedRecordBinding,
  ): Promise<StoredVerifiedRecord | null>;
  saveVerifiedRecords?(records: StoredVerifiedRecord[]): Promise<void>;
  stageVerifiedRecords?(
    stage: string,
    records: StoredVerifiedRecord[],
    semanticRecords?: StoredSemanticRecord[],
  ): Promise<void>;
  discardVerifiedRecordStage?(stage: string): Promise<void>;
  load(): Promise<State>;
  loadMetadata?(): Promise<StateMetadata>;
  getEvent?(id: string): Promise<StoredEvent | null>;
  hasSelection?(hash: string): Promise<boolean>;
  markMaterialized?(snapshot: string, position: number): Promise<boolean>;
  getSnapshot(id: string): Promise<Snapshot | null>;
  /** The retained snapshot's coordinator revision also orders late-body admissions. */
  getSnapshotRevision(id: string): Promise<number | null>;
  /** The host retains at most one private checkpoint base outside public expiry. */
  getCheckpointSnapshot?(id: string): Promise<Snapshot | null>;
  compareAndSwap(
    revision: number,
    state: State,
    snapshot?: Snapshot,
    changedIds?: string[],
    verifiedRecords?: StoredVerifiedRecord[],
    verifiedStage?: string,
    semanticRecords?: StoredSemanticRecord[],
  ): Promise<boolean>;
}
export interface Snapshot {
  snapshot: string;
  logical_inventory: string;
  manifest: FormatManifest;
  events: Record<string, Omit<StoredEvent, "position">>;
  bodies: string[];
  import_selections: string[];
}
export interface FormatManifest {
  version: 1;
  events: { count: number; hash: string };
  bodies: { count: number; hash: string };
  import_selections: { count: number; hash: string };
}
