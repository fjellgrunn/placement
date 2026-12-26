import type { Pool, PoolClient } from "pg";
import type { Integrity, Packed, Segment } from "./format.js";
import { check } from "./format.js";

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

export async function transaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw e;
  } finally {
    client.release(discard);
  }
}

/** Apply only as the migration owner, separate from normal reads and writes. */
export async function install(pool: Pool): Promise<void> {
  await transaction(pool, async (client) => {
    await client.query(`
   SELECT pg_catalog.pg_advisory_xact_lock(2059155502,1);
   CREATE SCHEMA IF NOT EXISTS fjell_placement_v1;

   CREATE TABLE IF NOT EXISTS fjell_placement_v1.archives(
    transfer uuid PRIMARY KEY,
    space text COLLATE "C" NOT NULL,
    revision integer NOT NULL CHECK (revision>0),
    digest text NOT NULL,
    bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 16777216),
    seconds integer NOT NULL CHECK (seconds BETWEEN 1 AND 31536000),
    version text,
    etag text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    verified_at timestamptz,
    retain_until timestamptz,
    closed_at timestamptz,
    UNIQUE(transfer,space,revision,digest,bytes)
   );

   CREATE TABLE IF NOT EXISTS fjell_placement_v1.scopes(
    space text COLLATE "C" PRIMARY KEY,
    model text NOT NULL,
    revision integer NOT NULL CHECK (revision>0),
    generation uuid NOT NULL,
    phase text NOT NULL CHECK (phase IN ('sql','copying','copied','verified','cold','archived')),
    transfer uuid,
    digest text NOT NULL,
    bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 16777216),
    backup bytea,
    CHECK ((phase='sql')=(transfer IS NULL)),
    CHECK ((phase='archived')=(backup IS NOT NULL)),
    UNIQUE(space,revision),
    FOREIGN KEY(transfer,space,revision,digest,bytes)
     REFERENCES fjell_placement_v1.archives(transfer,space,revision,digest,bytes)
   );

   CREATE TABLE IF NOT EXISTS fjell_placement_v1.items(
    space text COLLATE "C" NOT NULL,
    revision integer NOT NULL,
    address text COLLATE "C" NOT NULL,
    hot text,
    tombstone boolean NOT NULL,
    segments jsonb NOT NULL,
    PRIMARY KEY(space,revision,address),
    FOREIGN KEY(space,revision) REFERENCES fjell_placement_v1.scopes(space,revision)
   );

   CREATE TABLE IF NOT EXISTS fjell_placement_v1.projections(
    space text COLLATE "C" NOT NULL,
    revision integer NOT NULL,
    address text COLLATE "C" NOT NULL,
    name text COLLATE "C" NOT NULL CHECK (name<>''),
    payload text NOT NULL CHECK (octet_length(payload)<=65536),
    PRIMARY KEY(space,revision,address,name),
    FOREIGN KEY(space,revision,address) REFERENCES fjell_placement_v1.items(space,revision,address) ON DELETE CASCADE
   );
  `);
  });
}

export const columns = `s.space,s.model,s.revision,s.generation,s.phase,s.digest,s.bytes,s.transfer,
 a.version,a.etag,a.retain_until,clock_timestamp()>=a.retain_until AS can_reclaim`;
export const tables = `fjell_placement_v1.scopes s LEFT JOIN fjell_placement_v1.archives a ON a.transfer=s.transfer`;

export async function head(
  db: Pool | PoolClient,
  space: string,
  model: string,
  lock = false,
): Promise<Head> {
  const {
    rows: [row],
  } = await db.query<Head>(
    `SELECT ${columns} FROM ${tables}
  WHERE s.space=$1 ${lock ? "FOR UPDATE OF s" : ""}`,
    [space],
  );
  check(row, "MISSING");
  check(row.model === model, "DOMAIN");
  return row;
}
export function statusOf(row: Head): Status {
  return {
    revision: row.revision,
    generation: row.generation,
    phase: row.phase,
    retainedUntil: row.retain_until?.toISOString() ?? null,
  };
}
export function fence(current: Head, expected: Pick<Status, "phase" | "generation" | "revision">) {
  check(
    current.generation === expected.generation &&
      current.phase === expected.phase &&
      current.revision === expected.revision,
    "CONFLICT",
  );
}

export async function insertItems(
  client: PoolClient,
  space: string,
  revision: number,
  packed: Packed,
) {
  await client.query(
    `
  INSERT INTO fjell_placement_v1.items(space,revision,address,hot,tombstone,segments)
  SELECT $1,$2,address,hot,tombstone,segments
  FROM jsonb_to_recordset($3::jsonb) AS rows(address text,hot text,tombstone boolean,segments jsonb)`,
    [space, revision, JSON.stringify(packed.rows)],
  );
}

export async function closeArchive(client: PoolClient, row: Head) {
  if (row.transfer !== null) {
    await client.query(
      `UPDATE fjell_placement_v1.archives SET closed_at=clock_timestamp() WHERE transfer=$1`,
      [row.transfer],
    );
  }
}
