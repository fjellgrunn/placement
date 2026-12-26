import type { Key, Projection, Snapshot } from "@fjell/schema";
import type { Pool } from "pg";
import { type Head } from "./db.js";
import { type Format } from "./format.js";
import type { Objects, Pin } from "./objects.js";
export interface Options {
    /** Trusted, host-authorized domain partition. Never use an untrusted URL label here. */
    readonly scope: string;
    /** SQL projection caching requires an explicit opt in. */
    readonly warm?: boolean;
    /** False bypasses object reads and cached projections. */
    readonly useCold?: boolean;
    readonly onEvent?: (event: {
        kind: "sql" | "hit" | "range" | "fallback" | "bypass";
        bytes: number;
    }) => void;
}
export interface Read<T> {
    readonly revision: number;
    readonly value: T | null;
}
export declare function objectRef(row: Head): {
    id: string;
    pin: Pin;
};
export declare class Reader {
    #private;
    private pool;
    private objects;
    private format;
    private options;
    constructor(pool: Pool, objects: Objects, format: Format, options: Options);
    evict(): Promise<void>;
    read(request: Key, view?: string, required?: number): Promise<Read<Snapshot | Projection>>;
}
