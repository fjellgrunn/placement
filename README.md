# Fjell Placement

`@fjell/placement` stores a complete, versioned set of Items in PostgreSQL and can copy it to a versioned S3-compatible bucket. PostgreSQL remains the only writer. The application can read selected fields from a verified byte range and cache that projection in SQL.

Use `PostgresPlacement.view` for a declared projection and `get` for the complete Item. Both reads accept a required revision. A revision mismatch returns `CONFLICT`. Moving the data or warming the cache preserves the logical revision.

[QuickStart](https://getfjell.com/example-adaptive.html#archive) · [Source 0.1.0](https://github.com/fjellgrunn/placement/tree/b46f31f3f8f1b339994b78342e67d82c2fd1424f) · [API](agent/api.md)

**Distribution** · TypeScript ESM source component, Apache-2.0. Install a reviewed,
immutable source archive. The version identifies this API and the lockfile. The
package is private to npm publishing. This repository uses source releases.

[Run the lab](docs/playbooks.md) · [Migration and rollback](docs/operations.md) ·
[Agent guide](AGENTS.md)

<a id="reproduce-a-cold-season"></a>

## Compare a range read with a full read

From a trusted checkout, use Node.js 22.14+ or 24, npm, Bash, curl and Docker
on Linux. Review the lockfile and [lab script](https://github.com/fjellgrunn/placement/blob/c2fd160f671718169098a72f0d89318432720d1e/tests/lab.sh) first.

```sh
npm ci
npm audit
npm run lint
npm test
npm run lab
npm pack --dry-run
```

The lab starts a disposable PostgreSQL database and SeaweedFS S3 service on
loopback. It runs the fault suite, checks coverage, runs the
[archive example](examples/demo.mjs) and stops its own containers.
No cloud account, host volume or deployed database is needed.

The [sample application](examples/demo.mjs) archives six Items. Record `0` contains 75,000 bytes of notes. After a one-second **test** retention period, it compacts the SQL data into a verified standby. It reads the same projection twice, fetches the full record and rolls back at revision 1.

| Operation | Object body bytes in the fixture |
| --- | ---: |
| Upload the snapshot and precomputed views | 77,746 |
| Verify, recheck at cutover and verify before reclamation | 233,238 |
| First projection read | 182 |
| Repeated projection read from SQL cache | 0 |
| Read the full record | 75,441 |

These numbers describe application payloads. Budget for headers, request
charges, version retention, SQL indexes, standby storage, WAL, CPU and locks.
For this one-off workload the transfer costs more than the first read saves.
Measure the actual workload before opting in.

<a id="put-the-boundary-behind-your-server"></a>

## Configure server-side reads

The server must authenticate, choose a permitted partition and check each key,
view, deletion policy and required revision. Keep the storage object and
administrative status private. Never accept a client-supplied scope as proof of
permission. Each trusted scope identifies one tenant, policy and snapshot
partition within a versioned Fjell domain.

```ts
import { PostgresPlacement, S3Objects } from "@fjell/placement";

// pool, client, bucket, domain and scope are trusted host configuration.
const store = new PostgresPlacement(pool, new S3Objects(client, bucket), domain, {
  scope,
  warm: true
});

// The same reads work before, during and after a move.
const roster = await store.view(authorizedKey, "roster", requiredRevision);
const details = await store.get(authorizedKey, requiredRevision);
```

Only the controller initiates placement. `install(pool)` applies the isolated
schema as the migration owner. `create(items)` validates the complete closed
snapshot. `replace(expectedRevision, items)` atomically publishes a correction.
Use complete typed keys and immediate-parent-first paths. Represent deletion
with an explicit tombstone. Moving, warming, evicting, reclaiming and rolling
back preserve the logical revision.

## Scope of support

| Capability | Current behavior |
| --- | --- |
| TypeScript | Point reads and declared Fjell named views on bounded, closed snapshots |
| PostgreSQL | Manifest, fences, corrections, hot rows, selective projection cache and compressed standby |
| Versioned S3 | Conditional creation, pinned readback and byte ranges exercised with SeaweedFS 4.59 |
| Python and Rust | The portable Item profile is shared. This release has no placement runtime in either language. |
| Other stores | No support claim for unversioned buckets, GCS, local files or untested S3 implementations |
| Query planning | Controller-driven movement only. No automatic policy, scans, pagination or historical revision API. |

A partition contains 1–4,096 Items with up to 32 declared views per kind.
The archive is at most 16 MiB including projections. Store Codec limits a
complete Item to 1 MiB. SQL caches at most 256 projections per scope, each at
most 64 KiB. Validate and size-bound inputs before parsing. A host with
larger datasets should choose independent, closed partitions or another store.

The fixture adapts the Apache-2.0
[Store Codec Cup example](https://github.com/fjellgrunn/store-codec/tree/858551a7573f922bf3655949b09a5143a7c49ddc/fixtures)
to a single season with an extra notes field.
