# Integrating @fjell/placement 0.1.0

Choose a bounded, versioned partition when a repeated historical view is
worth testing against the cost of full records. For a live mutable table with
outside writers, continue using its current adapter. See the
[limits and supported services](../README.md#scope-of-support).

Read the installed declarations and compare the immutable source pin with the
consumer lockfile. Keep `PostgresPlacement` behind a trusted server. Authenticate
first. Bind one host-approved tenant, policy and dataset per scope. Check
key ownership, permitted views and tombstones on every request. The public
application should receive only the authorized answer and logical revision.

Inject `S3Objects` with a private versioned bucket. Prepare a new isolated
database using `install` as a migration owner. Compare `get` and `view` at
an exact revision with SQL before the controller moves anything. Enable
`warm` only after measuring its write cost. `useCold: false` bypasses object
and projection reads if a canary must stop.

A useful review prompt follows.

> Given the same typed registration key and required revision, compare the
> roster before and after a verified move. Which SQL state prevents a stale
> warmer from saving old fields after correction? Demonstrate that failure
> with the isolated fixture. Report costs and the smallest safe rollback.

[API map](api.md) · [Verification](verify.md) · [Operator guide](../docs/operations.md)
