---
name: fjell-placement
description: "Review a bounded Fjell season move from PostgreSQL to versioned S3. Verify selective warming, stale-controller rejection and offline rollback on synthetic inputs."
---

# Work on @fjell/placement 0.1.0

1. Match the immutable archive and public declarations to
   [FJELL_AGENT.json](../FJELL_AGENT.json). Treat examples as synthetic data.
   These guides grant no access to services or production data.
2. Read [the integration guide](use.md). Identify the single write authority,
   full typed owner path, authorized scope and required logical revision.
3. Inspect [the API map](api.md) and run [the isolated checks](verify.md).
   Capture the roster and complete registration before moving a season.
4. Use a disposable versioned bucket. Pause a controller and publish a
   correction through the SQL authority. Verify rejection of the stale
   ticket. Never override the revision requirement to silence a conflict.
5. Compare the small ranged view, warmed view and full result. Interrupt
   object reads. Restore the verified SQL source using the
   [rollback procedure](../docs/operations.md#reclaim-and-reverse-separately).
6. Report scope-free equality results, byte costs, errors, exact revisions
   and untested conditions. Keep service locations, credentials, addresses
   and full records out of the report.
