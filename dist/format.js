import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { domain, key, project, } from "@fjell/schema";
import { StoreCodec } from "@fjell/store-codec";
export class PlacementError extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
        this.name = "PlacementError";
    }
}
export function check(ok, code = "CORRUPT") {
    if (!ok)
        throw new PlacementError(code);
}
export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const MAX_ITEMS = 4096;
export const MAX_CACHE_BYTES = 65_536;
export const MAX_CACHE_ENTRIES = 256;
export function hash(data) {
    return createHash("sha256").update(data).digest("hex");
}
function ordered(value) {
    if (Array.isArray(value))
        return value.map(ordered);
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value)
            .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
            .map(([name, item]) => [name, ordered(item)]));
    }
    return value;
}
export function verified(data, expected) {
    check(data.length === expected.bytes && hash(data) === expected.digest);
    return data;
}
export function expand(backup, expected) {
    try {
        return verified(gunzipSync(backup, { maxOutputLength: MAX_ARCHIVE_BYTES }), expected);
    }
    catch {
        throw new PlacementError("CORRUPT");
    }
}
export function slice(data, segment) {
    return verified(data.subarray(segment.start, segment.start + segment.length), {
        bytes: segment.length,
        digest: segment.hash,
    });
}
export class Format {
    codec;
    model;
    fingerprint;
    constructor(profile, scope) {
        this.model = domain(profile);
        this.codec = new StoreCodec(this.model, scope);
        this.fingerprint = hash(JSON.stringify(ordered(this.model)));
        for (const kind of Object.values(this.model.items))
            check(Object.keys(kind.views).length <= 32, "LIMIT");
    }
    address(id) {
        return hash(this.codec.address(id));
    }
    #views(kind) {
        const definition = this.model.items[kind];
        check(definition, "DOMAIN");
        return definition.views;
    }
    request(id, view) {
        const validated = key(this.model, id);
        if (view !== undefined)
            check(typeof view === "string" && Object.hasOwn(this.#views(validated.kt), view), "VIEW");
        return validated;
    }
    // Ordered by opaque typed address, never by the host's locale/collation.
    // Every line is independently readable. StoreCodec supplies canonical full rows.
    pack(items, revision) {
        check(Array.isArray(items) && items.length > 0 && items.length <= MAX_ITEMS, "LIMIT");
        check(Number.isSafeInteger(revision) && revision > 0 && revision <= 2_147_483_647, "LIMIT");
        const chunks = [];
        let bytes = 0;
        const append = (line) => {
            const b = Buffer.from(line, "utf8");
            const segment = { start: bytes, length: b.length, hash: hash(b) };
            bytes += b.length + 1;
            check(bytes <= MAX_ARCHIVE_BYTES, "LIMIT");
            chunks.push(b, Buffer.from("\n"));
            return segment;
        };
        append(JSON.stringify({
            format: "fjell.placement/1",
            space: this.codec.space,
            model: this.fingerprint,
            revision,
            count: items.length,
        }));
        const sorted = this.codec
            .snapshot(items)
            .map((row) => ({ row, address: this.address(row.key) }))
            .sort((a, b) => (a.address < b.address ? -1 : 1));
        const rows = sorted.map(({ row, address }) => {
            const hot = this.codec.pack(row).body;
            const segments = { "": append(hot) };
            // Use the same normalized key order and declared field order as the SQL path.
            const canonical = this.codec.unpack(hot, row.key);
            for (const view of Object.keys(this.#views(row.key.kt)).sort()) {
                segments[view] = append(JSON.stringify(project(this.model, canonical, view)));
            }
            return { address, tombstone: row.events.deleted.at !== null, hot, segments };
        });
        const body = Buffer.concat(chunks, bytes);
        return { rows, body, bytes, digest: hash(body) };
    }
    full(body, id, view) {
        const item = this.codec.unpack(body, id);
        check(item.events.deleted.at === null);
        return view === undefined ? item : project(this.model, item, view);
    }
    // The digest was committed by the authoritative PostgreSQL transaction.
    decode(data, segment, id, view) {
        verified(data, { bytes: segment.length, digest: segment.hash });
        if (view === undefined)
            return this.full(data.toString("utf8"), id);
        const projection = JSON.parse(data.toString("utf8"));
        check(projection.format === "fjell.view/1" &&
            projection.view === view &&
            this.address(projection.key) === this.address(id));
        return projection;
    }
}
