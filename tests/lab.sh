#!/usr/bin/env bash
# Start only disposable localhost containers. No host volumes or outside credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
pg_id=
s3_id=
cleanup() {
  if [[ -n "$s3_id" ]]; then docker stop --time 3 "$s3_id" >/dev/null; fi
  if [[ -n "$pg_id" ]]; then docker stop --time 3 "$pg_id" >/dev/null; fi
}
trap cleanup EXIT
pg_id=$(docker run --rm --detach --publish 127.0.0.1::5432 \
  --env POSTGRES_DB=placement --env POSTGRES_PASSWORD=synthetic \
  postgres@sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93)
s3_id=$(docker run --rm --detach --publish 127.0.0.1::8333 \
  chrislusf/seaweedfs@sha256:99e4fa17c0e5e449e75faa67957a6216b4c342f9c5ab868474c25d5f028c3aef \
  server -s3 -dir=/data)
pg_addr=$(docker port "$pg_id" 5432/tcp)
s3_addr=$(docker port "$s3_id" 8333/tcp)
export PLACEMENT_TEST_PG="postgres://postgres:synthetic@${pg_addr}/placement"
export PLACEMENT_TEST_S3="http://${s3_addr}"
export PLACEMENT_TEST_BUCKET=fjell-lab-placement
for attempt in {1..90}; do
  if docker exec "$pg_id" pg_isready -h 127.0.0.1 -U postgres -d placement >/dev/null && \
    curl --silent --fail --max-time 2 "$PLACEMENT_TEST_S3/" >/dev/null; then
    npm run coverage
    npm run example
    exit 0
  fi
  sleep 1
done
echo "PostgreSQL or SeaweedFS failed to start" >&2
exit 1
