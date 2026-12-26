# Public surface of @fjell/placement 0.1.0

Import the package root. The links below identify the implementation used
for the reference checks. Resolve the actual consumer's declaration files
before changing an integration.

* [PostgresPlacement](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/src/index.ts#L34)
  owns one scoped snapshot. `create` and `replace` publish complete snapshots.
  `get` reads a complete Item. `view` reads a declared projection. Each returns
  `{revision, value}`. A missing Item or tombstone yields a null value.
  A missing partition raises `MISSING`. An exact revision mismatch raises
  `CONFLICT`.
* [install](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/src/db.ts#L58)
  creates the versioned schema. `status` supplies a scoped controller ticket.
  `begin`, `step`, `reclaim` and `rollback` each require the prior ticket.
  `evict` removes only that scope's projection entries.
* [S3Objects](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/src/objects.ts#L41)
  implements `Objects` for a versioned bucket. An alternate implementation must
  preserve conditional creation, immutable version pins, exact read lengths
  and range semantics.
* [PlacementError](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/src/format.ts)
  has a bounded code. Input validation may also raise Fjell Schema or Store
  Codec errors. Database failures remain driver errors. Sanitize diagnostics
  at the host boundary.

Inspect [the roster comparison](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/tests/integration.test.mjs#L27),
[restart checks](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/tests/integration.test.mjs#L168)
and [correction race](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/tests/integration.test.mjs#L266).
