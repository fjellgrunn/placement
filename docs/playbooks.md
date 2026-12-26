# Local exercise and release checks

## Reproduce on disposable services

Run `npm ci && npm run lint && npm test && npm run lab` in the trusted source
checkout. The last command builds, runs the coverage suite and exercises the
example. It needs Docker access, Bash, curl, two available loopback ports and
the two digest-pinned images in [tests/lab.sh](https://github.com/fjellgrunn/placement/blob/c2fd160f671718169098a72f0d89318432720d1e/tests/lab.sh). The script
stops only its own disposable containers. Keep customer resources separate.

For existing disposable local services use these environment variables
with the user's own synthetic credentials and loopback port numbers.

```sh
export PLACEMENT_TEST_PG='postgres://postgres:synthetic@127.0.0.1:55432/placement'
export PLACEMENT_TEST_S3='http://127.0.0.1:59000'
npm run coverage
npm run example
```

The example and integration suite require an isolated `placement` database,
an S3 service accepting synthetic test credentials and versioning, and a
reserved `fjell-lab-placement` bucket. If absent, the lab creates the bucket
and enables versioning. Existing buckets must already support versioning.
Reusing one test bucket avoids allocating a new SeaweedFS collection on
every run. Each transfer has a distinct key. Test data persists on external
lab services. Use the Docker lab for automatic isolation.

## Prove the failure paths

* In the integration suite, compare the rendered roster bytes before and
  after movement. Reversing the declared projection order should break
  parity. The first historical read must fetch a range, the next must use SQL
  and the full read must recover the omitted notes.
* Kill the child process before and after each committed transition. A
  second process must either observe the preceding phase or resume from the
  committed phase. The ambiguous Put must reuse the original version.
* Replace a snapshot while a range is in flight. Check that the old reader
  cannot populate the new cache. Delay the controller at each external I/O
  point and confirm that a correction prevents its stale commit.
* Damage a test projection, replace an object's current version and interrupt
  object access. Check typed keys, complete details, fallback, rollback and
  retention. If both available copies fail verification, return an error.

## Evaluate a source candidate

Review `npm audit` and the source lockfile. The coverage tool's transitive
`test-exclude` dependencies are pinned to corrected `glob` and `minimatch`
releases. Recheck the dependency tree and full coverage when updating them.
The public entry is ESM. Rebuild and require a clean `git diff -- dist`.
Inspect `npm pack --dry-run` for compiled declarations, example, fixture,
guides and license. Test a clean consumer using the candidate's immutable
archive. For a tagged release verify its resolved Git SHA first.

```sh
revision=$(git rev-parse HEAD)
npm pack
# In a fresh consumer after the verified commit is available on GitHub
npm install --save-exact "https://codeload.github.com/fjellgrunn/placement/tar.gz/$revision"
node node_modules/@fjell/placement/examples/demo.mjs
```

The installed demo requires the same isolated environment above. Keep the
consumer lockfile. Record the exact revision, artifact integrity, service and
runtime versions, test results, measured bytes and remaining unsupported
capabilities. Registry publication is outside this source distribution.
