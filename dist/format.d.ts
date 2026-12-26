import { type Domain, type Key, type Projection, type Snapshot } from "@fjell/schema";
import { StoreCodec } from "@fjell/store-codec";
export type Failure = "CONFLICT" | "MISSING" | "DUPLICATE" | "LIMIT" | "CORRUPT" | "UNAVAILABLE" | "RETENTION" | "PHASE" | "DOMAIN" | "VIEW" | "UNSUPPORTED" | "TOMBSTONE";
export declare class PlacementError extends Error {
    readonly code: Failure;
    constructor(code: Failure);
}
export declare function check(ok: unknown, code?: Failure): asserts ok;
export declare const MAX_ARCHIVE_BYTES: number;
export declare const MAX_ITEMS = 4096;
export declare const MAX_CACHE_BYTES = 65536;
export declare const MAX_CACHE_ENTRIES = 256;
export type Segment = {
    start: number;
    length: number;
    hash: string;
};
type Entry = {
    address: string;
    tombstone: boolean;
    hot: string;
    segments: Record<string, Segment>;
};
export type Integrity = {
    bytes: number;
    digest: string;
};
export type Packed = Integrity & {
    body: Buffer;
    rows: Entry[];
};
export declare function hash(data: string | Uint8Array): string;
export declare function verified(data: Buffer, expected: Integrity): Buffer;
export declare function expand(backup: Buffer, expected: Integrity): Buffer;
export declare function slice(data: Buffer, segment: Segment): Buffer;
export declare class Format {
    #private;
    readonly codec: StoreCodec;
    readonly model: Domain;
    readonly fingerprint: string;
    constructor(profile: unknown, scope: string);
    address(id: Key): string;
    request(id: Key, view?: string): Key;
    pack(items: unknown, revision: number): Packed;
    full(body: string, id: Key, view?: string): Snapshot | Projection;
    decode(data: Buffer, segment: Segment, id: Key, view?: string): Snapshot | Projection;
}
export {};
