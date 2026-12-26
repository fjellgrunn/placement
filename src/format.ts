import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  type Domain,
  domain,
  type Key,
  key,
  type Projection,
  project,
  type Snapshot,
} from "@fjell/schema";
import { StoreCodec } from "@fjell/store-codec";

export type Failure =
  | "CONFLICT"
  | "MISSING"
  | "DUPLICATE"
  | "LIMIT"
  | "CORRUPT"
  | "UNAVAILABLE"
  | "RETENTION"
  | "PHASE"
  | "DOMAIN"
  | "VIEW"
  | "UNSUPPORTED"
  | "TOMBSTONE";

export class PlacementError extends Error {
  constructor(readonly code: Failure) {
    super(code);
    this.name = "PlacementError";
  }
}
export function check(ok: unknown, code: Failure = "CORRUPT"): asserts ok {
  if (!ok) throw new PlacementError(code);
}

export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const MAX_ITEMS = 4096;
export const MAX_CACHE_BYTES = 65_536;
export const MAX_CACHE_ENTRIES = 256;

export type Segment = { start: number; length: number; hash: string };
type Entry = {
  address: string;
  tombstone: boolean;
  hot: string;
  segments: Record<string, Segment>;
};
export type Integrity = { bytes: number; digest: string };
export type Packed = Integrity & { body: Buffer; rows: Entry[] };

export function hash(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
        .map(([name, item]) => [name, ordered(item)]),
    );
  }
  return value;
}

export function verified(data: Buffer, expected: Integrity): Buffer {
  check(data.length === expected.bytes && hash(data) === expected.digest);
  return data;
}
export function expand(backup: Buffer, expected: Integrity): Buffer {
  try {
    return verified(gunzipSync(backup, { maxOutputLength: MAX_ARCHIVE_BYTES }), expected);
  } catch {
    throw new PlacementError("CORRUPT");
  }
}

export function slice(data: Buffer, segment: Segment): Buffer {
  return verified(data.subarray(segment.start, segment.start + segment.length), {
    bytes: segment.length,
    digest: segment.hash,
  });
}

export class Format {
  readonly codec: StoreCodec;
  readonly model: Domain;
  readonly fingerprint: string;

  constructor(profile: unknown, scope: string) {
    this.model = domain(profile);
    this.codec = new StoreCodec(this.model, scope);
    this.fingerprint = hash(JSON.stringify(ordered(this.model)));
    for (const kind of Object.values(this.model.items))
      check(Object.keys(kind.views).length <= 32, "LIMIT");
  }

  address(id: Key) {
    return hash(this.codec.address(id));
  }

  #views(kind: string) {
    const definition = this.model.items[kind];
    check(definition, "DOMAIN");
    return definition.views;
  }

  request(id: Key, view?: string) {
    const validated = key(this.model, id);
    if (view !== undefined)
      check(typeof view === "string" && Object.hasOwn(this.#views(validated.kt), view), "VIEW");
    return validated;
  }

  // Ordered by opaque typed address, never by the host's locale/collation.
  // Every line is independently readable. StoreCodec supplies canonical full rows.
  pack(items: unknown, revision: number): Packed {
    check(Array.isArray(items) && items.length > 0 && items.length <= MAX_ITEMS, "LIMIT");
    check(Number.isSafeInteger(revision) && revision > 0 && revision <= 2_147_483_647, "LIMIT");
    const chunks: Buffer[] = [];
    let bytes = 0;
    const append = (line: string): Segment => {
      const b = Buffer.from(line, "utf8");
      const segment = { start: bytes, length: b.length, hash: hash(b) };
      bytes += b.length + 1;
      check(bytes <= MAX_ARCHIVE_BYTES, "LIMIT");
      chunks.push(b, Buffer.from("\n"));
      return segment;
    };
    append(
      JSON.stringify({
        format: "fjell.placement/1",
        space: this.codec.space,
        model: this.fingerprint,
        revision,
        count: items.length,
      }),
    );
    const sorted = this.codec
      .snapshot(items)
      .map((row) => ({ row, address: this.address(row.key) }))
      .sort((a, b) => (a.address < b.address ? -1 : 1));
    const rows = sorted.map(({ row, address }) => {
      const hot = this.codec.pack(row).body;
      const segments: Record<string, Segment> = { "": append(hot) };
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

  full(body: string, id: Key, view?: string): Snapshot | Projection {
    const item = this.codec.unpack(body, id);
    check(item.events.deleted.at === null);
    return view === undefined ? item : project(this.model, item, view);
  }

  // The digest was committed by the authoritative PostgreSQL transaction.
  decode(data: Buffer, segment: Segment, id: Key, view?: string): Snapshot | Projection {
    verified(data, { bytes: segment.length, digest: segment.hash });
    if (view === undefined) return this.full(data.toString("utf8"), id);
    const projection: Projection = JSON.parse(data.toString("utf8"));
    check(
      projection.format === "fjell.view/1" &&
        projection.view === view &&
        this.address(projection.key) === this.address(id),
    );
    return projection;
  }
}
