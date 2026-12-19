#!/usr/bin/env bash
set -euo pipefail

API=${API:-http://127.0.0.1:8787}
INTERNAL_ENDPOINT=${INTERNAL_ENDPOINT:-http://receiver:9090/sink}
: "${RECEIVER_SECRET:?RECEIVER_SECRET not set}"
: "${API_KEY:?API_KEY not set}"

COMPOSE_ARGS=${COMPOSE_ARGS:-"-f compose.yaml -f compose.prod.yaml"}

COUNT=$(docker compose $COMPOSE_ARGS exec -T db \
  psql -U hookgrid -d hookgrid -tAc "select count(*) from endpoints" | tr -d ' \r')

if [[ "${COUNT:-0}" -eq 0 ]]; then
  curl -sf -XPOST "$API/endpoints" \
    -H "authorization: Bearer $API_KEY" \
    -H 'content-type: application/json' \
    -d "{\"url\":\"$INTERNAL_ENDPOINT\",\"secret\":\"$RECEIVER_SECRET\"}"
  echo "seeded receiver endpoint"
else
  echo "endpoints table not empty (${COUNT} rows) — skipping"
fi
