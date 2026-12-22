#!/usr/bin/env bash
# deletes delivered rows older than 30 days, then events left with none, in small batches.
# Dead rows and their events are kept forever. An idempotency key is forgotten with its event.
set -euo pipefail
PATH=$PATH:/snap/bin
cd "$(dirname "$0")/.."
# purge SQL -> runs the delete until a batch comes back short, prints the total
purge() {
  local total=0 n
  while :; do
    n=$(docker compose ${COMPOSE_ARGS:-} exec -T db psql -U hookgrid -d hookgrid -tAc \
      "with gone as ($1 returning 1) select count(*) from gone" | tr -d ' \r')
    total=$((total + n))
    (( n < 1000 )) && break
    sleep 0.5
  done
  echo "$total"
}
ROWS=$(purge "delete from deliveries where id in (
  select id from deliveries where status = 'delivered' and delivered_at < now() - interval '30 days' limit 1000)")
EVENTS=$(purge "delete from events where id in (
  select id from events e where created_at < now() - interval '30 days'
  and not exists (select 1 from deliveries d where d.event_id = e.id) limit 1000)")
echo "$(date -u +%FT%TZ) retention deleted $ROWS delivered rows and $EVENTS events"
