import { columns, fence, head, tables, transaction } from "./db.js";
import { check, expand, hash, MAX_CACHE_BYTES, MAX_CACHE_ENTRIES, slice, } from "./format.js";
export function objectRef(row) {
    check(row.transfer && row.etag && row.version);
    return { id: row.transfer, pin: { etag: row.etag, version: row.version } };
}
export class Reader {
    pool;
    objects;
    format;
    options;
    constructor(pool, objects, format, options) {
        this.pool = pool;
        this.objects = objects;
        this.format = format;
        this.options = options;
    }
    #event(kind, bytes) {
        try {
            const callback = this.options.onEvent;
            if (callback)
                void Promise.resolve(callback({ kind, bytes })).catch(() => undefined);
        }
        catch {
            /* Telemetry cannot determine the answer. */
        }
    }
    async #local(row, id, view) {
        const { rows: [local], } = await this.pool.query(`
   SELECT i.hot,s.backup FROM fjell_placement_v1.scopes s
    JOIN fjell_placement_v1.items i USING(space,revision)
   WHERE s.space=$1 AND s.generation=$2 AND i.address=$3`, [row.space, row.generation, row.address]);
        check(local, "CONFLICT");
        check(row.segment);
        if (local.backup) {
            return this.format.decode(slice(expand(local.backup, row), row.segment), row.segment, id, view);
        }
        check(local.hot && hash(local.hot) === row.full_hash);
        return this.format.full(local.hot, id, view);
    }
    async #warm(row, view, data) {
        await transaction(this.pool, async (client) => {
            // Serialize with corrections and other warmers. The FK is a second guard
            // against installing a stale slice under another logical revision.
            fence(await head(client, row.space, row.model, true), row);
            await client.query(`
    INSERT INTO fjell_placement_v1.projections(space,revision,address,name,payload)
    SELECT $1,$2,$3,$4,$5
    WHERE (SELECT count(*) FROM fjell_placement_v1.projections WHERE space=$1)<$6
       OR EXISTS (SELECT 1 FROM fjell_placement_v1.projections
                  WHERE space=$1 AND revision=$2 AND address=$3 AND name=$4)
    ON CONFLICT (space,revision,address,name) DO UPDATE SET payload=excluded.payload`, [row.space, row.revision, row.address, view, data.toString("utf8"), MAX_CACHE_ENTRIES]);
        });
    }
    async evict() {
        await transaction(this.pool, async (client) => {
            const row = await head(client, this.format.codec.space, this.format.fingerprint, true);
            await client.query(`DELETE FROM fjell_placement_v1.projections WHERE space=$1`, [row.space]);
        });
    }
    async read(request, view, required) {
        const id = this.format.request(request, view);
        const space = this.format.codec.space;
        const { rows: [row], } = await this.pool.query(`
   SELECT ${columns},i.address,i.tombstone,i.segments->$3::text AS segment,
    i.segments->''->>'hash' AS full_hash,
    CASE WHEN s.phase NOT IN ('cold','archived') THEN i.hot END AS hot,
    p.payload AS cached
   FROM ${tables}
   LEFT JOIN fjell_placement_v1.items i ON i.space=s.space AND i.revision=s.revision AND i.address=$2
   LEFT JOIN fjell_placement_v1.projections p
    ON $4::boolean AND p.space=i.space AND p.address=i.address AND p.revision=i.revision AND p.name=$3
   WHERE s.space=$1`, [
            space,
            this.format.address(id),
            view ?? "",
            this.options.warm === true && this.options.useCold !== false,
        ]);
        check(row, "MISSING");
        check(row.model === this.format.fingerprint, "DOMAIN");
        const { revision, segment } = row;
        check(required === undefined || required === revision, "CONFLICT");
        if (row.address === null || row.tombstone)
            return { revision, value: null };
        check(segment);
        if (row.phase !== "cold" && row.phase !== "archived") {
            check(row.hot && hash(row.hot) === row.full_hash);
            const value = this.format.full(row.hot, id, view);
            this.#event("sql", Buffer.byteLength(row.hot));
            return { revision, value };
        }
        if (this.options.useCold === false) {
            const value = await this.#local(row, id, view);
            this.#event("bypass", 0);
            return { revision, value };
        }
        if (row.cached !== null && hash(row.cached) === segment.hash) {
            const value = this.format.decode(Buffer.from(row.cached), segment, id, view);
            this.#event("hit", segment.length);
            return { revision, value };
        }
        let value, data;
        try {
            const { id: key, pin } = objectRef(row);
            data = await this.objects.read(key, pin, row.bytes, {
                start: segment.start,
                length: segment.length,
            });
            value = this.format.decode(data, segment, id, view);
        }
        catch {
            // Never use a bad or unpinned response. Fall back only to this generation.
            const fallback = await this.#local(row, id, view);
            this.#event("fallback", 0);
            return { revision, value: fallback };
        }
        if (view !== undefined && this.options.warm === true && data.length <= MAX_CACHE_BYTES) {
            await this.#warm(row, view, data);
        }
        else {
            fence(await head(this.pool, space, row.model), row);
        }
        this.#event("range", data.length);
        return { revision, value };
    }
}
