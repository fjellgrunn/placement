import type { Key, Projection, Snapshot } from "@fjell/schema";
import type { Pool } from "pg";
import { type Status } from "./db.js";
import type { Objects } from "./objects.js";
import { type Options, type Read } from "./reader.js";
export type { Key, Projection, Snapshot } from "@fjell/schema";
export { install, type Phase, type Status } from "./db.js";
export { type Failure, MAX_ARCHIVE_BYTES, MAX_CACHE_BYTES, MAX_CACHE_ENTRIES, MAX_ITEMS, PlacementError, } from "./format.js";
export { type Objects, type Pin, S3Objects, type Span } from "./objects.js";
export type { Options, Read } from "./reader.js";
/** A single bounded, revisioned, host-authorized snapshot. PostgreSQL owns writes. */
export declare class PostgresPlacement {
    #private;
    constructor(pool: Pool, objects: Objects, profile: unknown, options: Options);
    status(): Promise<Status>;
    get(key: Key, requiredRevision?: number): Promise<Read<Snapshot>>;
    view(key: Key, name: string, requiredRevision?: number): Promise<Read<Projection>>;
    evict(): Promise<void>;
    create(items: unknown): Promise<Status>;
    /** Complete snapshot CAS. Retain every prior identity, including tombstones. */
    replace(expectedRevision: number, items: unknown): Promise<Status>;
    begin(expected: Status, policy: {
        retentionSeconds: number;
    }): Promise<Status>;
    /** Exactly one recoverable transition. No PostgreSQL transaction spans network I/O to S3. */
    step(expected: Status): Promise<Status>;
    /** Explicitly reclaim per-item SQL bodies only after the retention window.
     * Keep a separately verified compressed standby. No S3 deletion is supported. */
    reclaim(expected: Status): Promise<Status>;
    /** Cancel an unfinished transfer or restore an entire verified SQL snapshot offline. */
    rollback(expected: Status): Promise<Status>;
}
