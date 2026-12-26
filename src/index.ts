import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Key, Projection, Snapshot } from "@fjell/schema";
import type { Pool, PoolClient } from "pg";
import {
  closeArchive,
  fence,
  type Head,
  head,
  insertItems,
  type Phase,
  type Status,
  statusOf,
  transaction,
} from "./db.js";
import { check, expand, Format, type Segment, slice, verified } from "./format.js";
import type { Objects, Pin } from "./objects.js";
import { type Options, objectRef, type Read, Reader } from "./reader.js";

export type { Key, Projection, Snapshot } from "@fjell/schema";
export { install, type Phase, type Status } from "./db.js";
export {
  type Failure,
  MAX_ARCHIVE_BYTES,
  MAX_CACHE_BYTES,
  MAX_CACHE_ENTRIES,
  MAX_ITEMS,
  PlacementError,
} from "./format.js";
export { type Objects, type Pin, S3Objects, type Span } from "./objects.js";
export type { Options, Read } from "./reader.js";

/** A single bounded, revisioned, host-authorized snapshot. PostgreSQL owns writes. */
export class PostgresPlacement {
  readonly #pool: Pool;
  readonly #objects: Objects;
  readonly #format: Format;
  readonly #reader: Reader;
  readonly #space: string;
  constructor(pool: Pool, objects: Objects, profile: unknown, options: Options) {
    this.#pool = pool;
    this.#objects = objects;
    this.#format = new Format(profile, options.scope);
    this.#space = this.#format.codec.space;
    this.#reader = new Reader(pool, objects, this.#format, { ...options });
  }

  #head(client?: PoolClient) {
    return head(client ?? this.#pool, this.#space, this.#format.fingerprint, !!client);
  }

  async status(): Promise<Status> {
    return statusOf(await this.#head());
  }

  get(key: Key, requiredRevision?: number): Promise<Read<Snapshot>> {
    return this.#reader.read(key, undefined, requiredRevision) as Promise<Read<Snapshot>>;
  }

  async view(key: Key, name: string, requiredRevision?: number): Promise<Read<Projection>> {
    check(typeof name === "string", "VIEW");
    return this.#reader.read(key, name, requiredRevision) as Promise<Read<Projection>>;
  }

  evict(): Promise<void> {
    return this.#reader.evict();
  }

  async create(items: unknown): Promise<Status> {
    const packed = this.#format.pack(items, 1);
    return transaction(this.#pool, async (client) => {
      const result = await client.query(
        `
    INSERT INTO fjell_placement_v1.scopes(space,model,revision,generation,phase,digest,bytes)
    VALUES($1,$2,1,$3,'sql',$4,$5) ON CONFLICT DO NOTHING`,
        [this.#space, this.#format.fingerprint, randomUUID(), packed.digest, packed.bytes],
      );
      check(result.rowCount === 1, "DUPLICATE");
      await insertItems(client, this.#space, 1, packed);
      return statusOf(await this.#head(client));
    });
  }

  /** Complete snapshot CAS. Retain every prior identity, including tombstones. */
  async replace(expectedRevision: number, items: unknown): Promise<Status> {
    const revision = expectedRevision + 1;
    const packed = this.#format.pack(items, revision);
    return transaction(this.#pool, async (client) => {
      const row = await this.#head(client);
      check(row.revision === expectedRevision, "CONFLICT");
      const old = await client.query<{ address: string }>(
        `SELECT address FROM fjell_placement_v1.items WHERE space=$1`,
        [this.#space],
      );
      const identities = new Set(packed.rows.map((entry) => entry.address));
      check(
        old.rows.every((entry) => identities.has(entry.address)),
        "TOMBSTONE",
      );
      await closeArchive(client, row);
      await client.query(`DELETE FROM fjell_placement_v1.items WHERE space=$1`, [this.#space]);
      await client.query(
        `UPDATE fjell_placement_v1.scopes
    SET generation=$2,phase='sql',revision=$3,digest=$4,bytes=$5,backup=NULL,transfer=NULL WHERE space=$1`,
        [this.#space, randomUUID(), revision, packed.digest, packed.bytes],
      );
      await insertItems(client, this.#space, revision, packed);
      return statusOf(await this.#head(client));
    });
  }

  async begin(expected: Status, policy: { retentionSeconds: number }): Promise<Status> {
    const { retentionSeconds: seconds } = policy;
    check(Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 31_536_000, "RETENTION");
    const ticket = { ...expected };
    return transaction(this.#pool, async (client) => {
      const row = await this.#head(client);
      fence(row, ticket);
      check(row.phase === "sql", "PHASE");
      const id = randomUUID();
      await client.query(
        `INSERT INTO fjell_placement_v1.archives(transfer,space,revision,digest,bytes,seconds)
    VALUES($1,$2,$3,$4,$5,$6)`,
        [id, row.space, row.revision, row.digest, row.bytes, seconds],
      );
      await client.query(
        `UPDATE fjell_placement_v1.scopes SET transfer=$2,generation=$3,phase='copying' WHERE space=$1`,
        [row.space, id, randomUUID()],
      );
      return statusOf(await this.#head(client));
    });
  }

  async #source(row: Head, client?: PoolClient) {
    const db = client ?? this.#pool;
    const { rows } = await db.query<{ hot: string | null; segment: Segment }>(
      `
   SELECT i.hot,i.segments->'' AS segment FROM fjell_placement_v1.items i
   JOIN fjell_placement_v1.scopes s USING(space,revision)
   WHERE i.space=$1 AND s.generation=$2`,
      [row.space, row.generation],
    );
    check(rows.length, "CONFLICT");
    let bundle: Buffer | undefined;
    if (row.phase === "archived") {
      const {
        rows: [original],
      } = await db.query<{ backup: Buffer }>(
        `
    SELECT backup FROM fjell_placement_v1.scopes WHERE space=$1 AND generation=$2`,
        [row.space, row.generation],
      );
      check(original);
      bundle = expand(original.backup, row);
    }
    const items = rows.map((entry) => {
      const body = bundle ? slice(bundle, entry.segment).toString("utf8") : entry.hot;
      check(body);
      return this.#format.codec.unpack(body);
    });
    const packed = this.#format.pack(items, row.revision);
    verified(packed.body, row);
    return packed;
  }

  async #readback(row: Head) {
    const { id, pin } = objectRef(row);
    return verified(await this.#objects.read(id, pin, row.bytes), row);
  }

  /** Exactly one recoverable transition. No PostgreSQL transaction spans network I/O to S3. */
  async step(expected: Status): Promise<Status> {
    const ticket = { ...expected };
    const row = await this.#head();
    fence(row, ticket);
    let next: Phase;
    let pin: Pin | undefined;
    switch (row.phase) {
      case "copying": {
        check(row.transfer);
        const source = await this.#source(row);
        pin = await this.#objects.create(row.transfer, source.body);
        check(pin.version && pin.version !== "null" && pin.etag, "UNSUPPORTED");
        next = "copied";
        break;
      }
      case "copied": {
        const source = await this.#source(row);
        check((await this.#readback(row)).equals(source.body));
        next = "verified";
        break;
      }
      case "verified":
        await this.#readback(row);
        next = "cold";
        break;
      default:
        check(false, "PHASE");
    }
    return transaction(this.#pool, async (client) => {
      fence(await this.#head(client), row);
      if (pin) {
        await client.query(
          `UPDATE fjell_placement_v1.archives SET version=$2,etag=$3 WHERE transfer=$1`,
          [row.transfer, pin.version, pin.etag],
        );
      } else if (next === "verified") {
        await client.query(
          `UPDATE fjell_placement_v1.archives SET verified_at=clock_timestamp() WHERE transfer=$1`,
          [row.transfer],
        );
      } else {
        await client.query(
          `UPDATE fjell_placement_v1.archives SET retain_until=clock_timestamp()+seconds*interval '1 second'
     WHERE transfer=$1`,
          [row.transfer],
        );
      }
      await client.query(
        `UPDATE fjell_placement_v1.scopes SET generation=$2,phase=$3 WHERE space=$1`,
        [row.space, randomUUID(), next],
      );
      return statusOf(await this.#head(client));
    });
  }

  /** Explicitly reclaim per-item SQL bodies only after the retention window.
   * Keep a separately verified compressed standby. No S3 deletion is supported. */
  async reclaim(expected: Status): Promise<Status> {
    const ticket = { ...expected };
    const row = await this.#head();
    fence(row, ticket);
    check(row.phase === "cold", "PHASE");
    check(row.can_reclaim, "RETENTION");
    const source = await this.#source(row);
    const archived = await this.#readback(row);
    check(archived.equals(source.body));
    const backup = gzipSync(archived);
    check(expand(backup, row).equals(archived));
    return transaction(this.#pool, async (client) => {
      const current = await this.#head(client);
      fence(current, row);
      check(current.can_reclaim, "RETENTION");
      const {
        rows: [stored],
      } = await client.query<{ backup: Buffer }>(
        `UPDATE fjell_placement_v1.scopes SET generation=$2,phase='archived',backup=$3
         WHERE space=$1 RETURNING backup`,
        [row.space, randomUUID(), backup],
      );
      check(stored);
      check(expand(stored.backup, row).equals(archived));
      await client.query(`UPDATE fjell_placement_v1.items SET hot=NULL WHERE space=$1`, [
        row.space,
      ]);
      return statusOf(await this.#head(client));
    });
  }

  /** Cancel an unfinished transfer or restore an entire verified SQL snapshot offline. */
  async rollback(expected: Status): Promise<Status> {
    const ticket = { ...expected };
    return transaction(this.#pool, async (client) => {
      const row = await this.#head(client);
      fence(row, ticket);
      check(row.phase !== "sql", "PHASE");
      const source = await this.#source(row, client);
      await closeArchive(client, row);
      await client.query(`DELETE FROM fjell_placement_v1.items WHERE space=$1`, [row.space]);
      await insertItems(client, row.space, row.revision, source);
      await client.query(
        `UPDATE fjell_placement_v1.scopes SET generation=$2,phase='sql',transfer=NULL,backup=NULL WHERE space=$1`,
        [row.space, randomUUID()],
      );
      const restored = await this.#head(client);
      await this.#source(restored, client);
      return statusOf(restored);
    });
  }
}
