# Migration, recovery and rollback

## Prepare an isolated canary

1. Pin the reviewed source revision, record build and lockfile digests, and run
   `npm run lab`. The lab creates only synthetic data. Review
   [the capability matrix](../README.md#scope-of-support) before using another backend.
2. Choose a **sealed** closed snapshot and an explicit PostgreSQL write
   authority. If another service still writes directly into its old tables,
   keep this path disabled. This component does not mirror or coordinate
   outside writers. Preserve original records and existing backups.
3. Use trusted server configuration for a domain and unique scope matching
   tenant, partition and permissions. The scope label accepts 1–64 ASCII
   letters, digits, hyphens and underscores, beginning with a letter or digit.
   Never authorize by label, cursor or physical location. A complete Item and
   each view require separate authorization. When visibility changes, stop
   using the prior scope and enforce the new policy before any lookup.
4. Configure TLS, encryption at rest, private network access, driver timeouts,
   PostgreSQL backups, a versioned object bucket and an operator-managed
   object retention policy. Preserve all versions needed for reads and
   rollback. The client needs bucket versioning status, conditional Put,
   Head, Get and GetObjectVersion. Deny deletion. The lab's plaintext
   loopback endpoint and synthetic credentials are for disposable tests.
5. Inspect `install` in the matching source. Run it once as a migration owner
   in a dedicated database with trusted schema ownership, default PostgreSQL
   type parsers and UTF-8. It creates `fjell_placement_v1` tables under a
   transaction advisory lock. Keep DDL rights away from runtime roles. Reject
   unknown previous layouts. A repeated install only ensures existence.
   Direct writes outside this adapter bypass its fences.
6. Use a read-only role with SELECT for ordinary reads and `warm: false`.
   Warming additionally requires row locks on scopes and projection writes.
   Limit the placement and correction role to the four component tables.
   Controllers require the same primary database. Reads against a lagging
   replica can violate the required revision.
7. Create a single canary with `await store.create(completeItems)`. Compare
   all authorized keys, versions, tombstones, view fields and business totals
   against the pinned source. Reject a partial snapshot. Keep the old serving
   path available until the rollback rehearsal passes.

## Move with explicit approval

Choose a retention window of 1–31,536,000 seconds before starting. The
database clock starts the window at cutover. The example uses seven days.
A controller must retain the expected status of its own operation and stop
on any stale ticket. A lock spans only the database transition, never S3 I/O.

```ts
const local = await store.status();
const copying = await store.begin(local, { retentionSeconds: 604800 });
const copied = await store.step(copying);
const verified = await store.step(copied);
// After checking operator policy and health, activate the cold route.
const cold = await store.step(verified);
```

| Durable phase | Read source | Next controller action |
| --- | --- | --- |
| `sql` | Full SQL rows | `begin` reserves a unique transfer and retention policy. |
| `copying` | Full SQL rows | `step` conditionally creates an object and records version and ETag. |
| `copied` | Full SQL rows | `step` compares a complete pinned readback with PostgreSQL. |
| `verified` | Full SQL rows | `step` rechecks the object digest and atomically switches the route. |
| `cold` | Verified ranges and optional SQL projections | Retain all SQL bodies. Reclaim only by a separate approved call. |
| `archived` | Verified ranges and optional SQL projections | Keep the compressed, verified SQL standby for offline fallback and rollback. |

Every transition rotates a generation UUID. PostgreSQL locks the current
scope row and checks phase, revision and generation before committing.
A business correction may succeed during movement. It retires the transfer,
atomically replaces the full snapshot, invalidates projections and switches
to SQL with a new logical revision. A stale controller or warmer fails with
`CONFLICT`. Never retry a rejected edit with a fresh revision automatically.
Reconcile the user's edit against the corrected Item first.

`replace` accepts a complete successor containing every prior identity.
Set `events.deleted.at` on retained rows to delete them logically. Reads hide
that Item while preserving referential closure. The host decides whether a
parent deletion must hide descendants or whether restoration is permitted.
Revision numbers begin at 1 and stop at 2,147,483,647. A requested revision
must match exactly. There is no read of prior revisions.

## Measure and abort

Measure baseline and canary answer equality, denied reads, p50/p95/p99,
error rate, CPU, PostgreSQL locks and WAL, versioned storage growth, range
egress and the three complete readbacks. Include controller and fallback
costs. The synchronous bounded codec and gzip operations consume event-loop
time. Use isolated workers and explicit request budgets for the controller.
A large standby fallback decompresses the whole bundle for one lookup.

Set latency, lock-wait, storage and egress budgets before the canary. Abort on
any parity, revision or visibility mismatch, unexpected SQL fallback, integrity
failure, unsupported conditional behavior or budget violation. Stop further
controllers and remove the route from service if authority is in doubt.
With verified SQL data, construct a reader with `useCold: false` to bypass
both object reads and projection hits immediately. Never send driver errors,
status, typed addresses, object keys, credentials or complete records to clients.
The optional `onEvent` observer receives only a read kind and a byte count.
Throwing or rejecting in the observer cannot interrupt a successful read.
A fallback or bypass reports zero measured object payload, which does not
estimate the cost of a failed request or the SQL standby.

## After a restart

Inspect `await store.status()` in the same authorized scope. Match it to the
durable controller handoff. Resume only the same approved operation, using
the next action in the table. A lost commit acknowledgement may mean progress
already occurred. A stale ticket yields `CONFLICT` and cannot repeat a move.
After an interrupted Put, the next copy uses `If-None-Match: *` again. An
occupied key yields a pin through Head. Verification must still prove byte
equality. A mismatched object cannot activate.

A corrupt or lost projection is a miss. A damaged object, stale ETag, missing
version, wrong range or unavailable service triggers a same-generation SQL
fallback. SQL standby damage fails closed if the object is also unavailable.
Preserve the surviving copy, investigate and restore from independently
verified backups. Never promote a damaged standby.

## Reclaim and reverse separately

After retention and another health review, `await store.reclaim(cold)` reads
the complete pinned object, compares it to the authority, compresses it and
verifies the stored SQL standby in the same transaction that clears per-Item
SQL bodies. This trade retains a full recovery copy in PostgreSQL. It cannot
guarantee physical disk savings. Object versions, abandoned transfer records
and storage charges persist. No deletion or garbage collection is implemented.

To revert any active move, stop competing controllers, confirm the expected
ticket and restore the verified SQL snapshot. The controller needs no S3
access for this operation.

```ts
const active = await store.status();
// Confirm this generation is the operator-approved move to cancel.
if (active.phase !== "sql") {
  const restored = await store.rollback(active);
  if (restored.revision !== active.revision) throw new Error("Revision changed");
}
```

The transaction revalidates every row, clears projections and verifies SQL
readback before commit. Repeat the canary's full parity checks. A concurrent
correction wins over a stale rollback. Keep the new SQL revision and reconcile
manually. Roll back the application version only after verifying the original
read path can serve that exact revision. No rollback transfers write authority,
drops schemas or deletes object versions.
