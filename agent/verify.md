# Verifying @fjell/placement 0.1.0

Read the [reference suite](https://github.com/fjellgrunn/placement/blob/9a1b16fadf88e634aa13f7457fe53b54cb6046d5/tests/integration.test.mjs)
and compare its SHA-256 with [the contract](../FJELL_AGENT.json).
Use the matching checkout, or verify that later changes preserve the
behavior under test. A package installation can omit source tests.

```sh
npm ci
npm audit
npm run lint
npm test
npm run lab
git diff --exit-code -- dist
npm pack --dry-run
```

The [isolated lab](../docs/playbooks.md) exercises a PostgreSQL primary and
versioned SeaweedFS on loopback. Check that the complete registration and
declared roster retain the same logical revision and JSON representation.
The fixture must record 182 bytes on the first projection read, zero object
bytes on the next and 75,441 on full detail. Verify retained SQL recovery
with object access unavailable.

In a clean consumer, run the [packaged example](../examples/demo.mjs) using the
documented synthetic lab environment. Delay an object read, correct the
snapshot and release the delayed response. Expect `CONFLICT`. Confirm the
new SQL revision and check that the old cached fields cannot reappear.

Report versions, checksums, exact commands, byte costs, any skips or
failures, deployment limits and rollback evidence. Source checks alone
cannot certify the consumer's authorization policy.
