#!/usr/bin/env bash
# restores the newest dump into a scratch database and compares row counts with the live one
set -euo pipefail
PATH=$PATH:/snap/bin
cd "$(dirname "$0")/.."
BACKUP_DIR=${BACKUP_DIR:-$HOME/hookgrid-backups}
DRILL=hookgrid_drill

db() { docker compose ${COMPOSE_ARGS:-} exec -T db "$@"; }
count() { db psql -U hookgrid -d "$1" -tAc "$2" | tr -d ' \r'; }

FILE=$(ls "$BACKUP_DIR"/hookgrid-*.dump 2>/dev/null | tail -n1)
[[ -n "$FILE" ]] || { echo "no dump in $BACKUP_DIR"; exit 1; }
stamp=${FILE##*/hookgrid-}
SINCE="${stamp:0:10} ${stamp:11:2}:${stamp:13:2}:00+00"
echo "drill: $FILE"

trap 'db dropdb -U hookgrid --if-exists $DRILL' EXIT
db dropdb -U hookgrid --if-exists $DRILL
db createdb -U hookgrid $DRILL
db pg_restore -U hookgrid -d $DRILL --exit-on-error <"$FILE"

FAILED=0
for t in events deliveries endpoints; do
  restored=$(count $DRILL "select count(*) from $t")
  live=$(count hookgrid "select count(*) from $t")
  new=$(count hookgrid "select count(*) from $t where created_at >= '$SINCE'")
  missing=$((live - restored))
  echo "$t: restored=$restored live=$live created_since_dump=$new"
  (( missing >= 0 && missing <= new )) || FAILED=1
done
(( FAILED == 0 )) && echo "restore drill OK" || { echo "restore drill FAILED: counts differ"; exit 1; }
