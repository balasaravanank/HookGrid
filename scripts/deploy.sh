#!/usr/bin/env bash
# first install and every update. Replaces api and worker without cutting off deliveries that are mid-POST
set -euo pipefail
PATH=$PATH:/snap/bin
cd "$(dirname "$0")/.."
API=${API:-http://127.0.0.1:8790}
# this script is for the server: without this a fresh checkout would start the dev stack
if [[ -z "${COMPOSE_FILE:-}" ]] && ! grep -qs '^COMPOSE_FILE=' .env; then
  export COMPOSE_FILE=compose.yaml:compose.prod.yaml
fi
dc() { docker compose ${COMPOSE_ARGS:-} "$@"; }

echo "before:"; dc images api worker web
dc build api worker migrate web receiver
dc up -d --wait db receiver # already running on an update; needed on a new machine
dc run --rm --no-deps migrate >/dev/null # --no-deps below would otherwise skip new migrations
# the old containers get SIGTERM and finish their work before they are replaced
dc up -d --no-deps --force-recreate api worker web
for i in $(seq 1 60); do
  curl -sf "$API/health" >/dev/null && break
  [[ $i == 60 ]] && { echo "API not healthy after deploy"; exit 1; }
  sleep 1
done
echo "after:"; dc images api worker web
