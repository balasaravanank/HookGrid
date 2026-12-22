#!/usr/bin/env bash
# deletes delivered rows older than 30 days, in small batches. Dead rows are kept forever.
set -euo pipefail
PATH=$PATH:/snap/bin
cd "$(dirname "$0")/.."
TOTAL=0
while :; do
  N=$(docker compose ${COMPOSE_ARGS:-} exec -T db psql -U hookgrid -d hookgrid -tAc "
    with gone as (
      delete from deliveries where id in (
        select id from deliveries
        where status = 'delivered' and delivered_at < now() - interval '30 days'
        limit 1000
      ) returning 1
    ) select count(*) from gone" | tr -d ' \r')
  TOTAL=$((TOTAL + N))
  (( N < 1000 )) && break
  sleep 0.5
done
echo "$(date -u +%FT%TZ) retention deleted $TOTAL delivered rows"
