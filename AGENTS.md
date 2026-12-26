# Using @fjell/placement 0.1.0 with an agent

Use this component for a sealed or versioned PostgreSQL snapshot with a
versioned S3 read path, selective named views and an offline SQL rollback.
A small, frequently edited table can stay in SQL.

Read [FJELL_AGENT.json](FJELL_AGENT.json) and the [API map](agent/api.md)
beside this file. Match the consumer's immutable archive and lockfile. The
distribution is source-only. Use the public exports from `@fjell/placement`.

**First check** · Write registration zero into an isolated season, capture the
roster at revision 1, move cold and request the same roster twice. Expect a
small range and a cache hit. Then ask for the complete registration and verify
the omitted notes. Change the snapshot while a second move is in flight and
check that the original controller cannot commit its stale ticket.

The host authenticates, chooses a permitted scope and authorizes every key
and view. A checked digest cannot grant access. Keep customer records, scope,
status, storage keys, bucket names and credentials out of reports.

[Integration](agent/use.md) · [Checks](agent/verify.md) ·
[Playbook](agent/SKILL.md) · [Recovery](docs/operations.md)

## Working in the source repository

1. Review [the lab](docs/playbooks.md), [migration](docs/operations.md) and
   lockfile. Use isolated synthetic services. No guide grants operator rights.
2. Add a failure case before changing a guarantee. Keep typed keys,
   immediate-parent-first owner paths, selection order, visibility and
   logical revisions stable. A change to archive bytes requires a new format,
   compatible reader and rehearsed rollback.
3. Run `npm ci`, `npm audit`, `npm run lint`, `npm test`, `npm run lab` and
   `npm pack --dry-run`. Check that the rebuilt `dist` matches the commit.
   The lab requires a local Docker engine. Report unavailable services.
4. Record exact revisions and test outcomes. Keep source archive, local npm
   tarball, registry publication and any live rollout distinct.
