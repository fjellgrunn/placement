import type { Pool, PoolClient } from "pg";
import type { Integrity, Packed, Segment } from "./format.js";
export type Phase = "sql" | "copying" | "copied" | "verified" | "cold" | "archived";
export interface Status {
    readonly phase: Phase;
    readonly revision: number;
    readonly generation: string;
    readonly retainedUntil: string | null;
}
export interface Head extends Integrity {
    space: string;
    model: string;
    revision: number;
    generation: string;
    phase: Phase;
    transfer: string | null;
    version: string | null;
    etag: string | null;
    retain_until: Date | null;
    can_reclaim: boolean | null;
}
export interface Lookup extends Head {
    address: string | null;
    tombstone: boolean | null;
    segment: Segment | null;
    hot: string | null;
    cached: string | null;
    full_hash: string | null;
}
export declare function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T>;
/** Apply only as the migration owner, separate from normal reads and writes. */
export declare function install(pool: Pool): Promise<void>;
export declare const columns = "s.space,s.model,s.revision,s.generation,s.phase,s.digest,s.bytes,s.transfer,\n a.version,a.etag,a.retain_until,clock_timestamp()>=a.retain_until AS can_reclaim";
export declare const tables = "fjell_placement_v1.scopes s LEFT JOIN fjell_placement_v1.archives a ON a.transfer=s.transfer";
export declare function head(db: Pool | PoolClient, space: string, model: string, lock?: boolean): Promise<Head>;
export declare function statusOf(row: Head): Status;
export declare function fence(current: Head, expected: Pick<Status, "phase" | "generation" | "revision">): void;
export declare function insertItems(client: PoolClient, space: string, revision: number, packed: Packed): Promise<void>;
export declare function closeArchive(client: PoolClient, row: Head): Promise<void>;
