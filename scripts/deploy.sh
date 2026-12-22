#!/usr/bin/env bash
# replaces api and worker without cutting off deliveries that are mid-POST
set -euo pipefail
PATH=$PATH:/snap/bin
cd "$(dirname "$0")/.."
API=${API:-http://127.0.0.1:8790}
dc() { docker compose ${COMPOSE_ARGS:-} "$@"; }

echo "before:"; dc images api worker web
dc build api worker migrate web
dc run --rm --no-deps migrate >/dev/null # --no-deps below would otherwise skip new migrations
# the old containers get SIGTERM and finish their work before they are replaced
dc up -d --no-deps --force-recreate api worker web
for i in $(seq 1 60); do
  curl -sf "$API/health" >/dev/null && break
  [[ $i == 60 ]] && { echo "API not healthy after deploy"; exit 1; }
  sleep 1
done
echo "after:"; dc images api worker web
