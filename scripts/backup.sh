#!/usr/bin/env bash
# dumps the database, keeps 7 days of dumps plus the first of each week for 4 weeks
set -euo pipefail
PATH=$PATH:/snap/bin
cd "$(dirname "$0")/.."
BACKUP_DIR=${BACKUP_DIR:-$HOME/hookgrid-backups}
umask 077 # dumps contain signing secrets
mkdir -p "$BACKUP_DIR"
FILE="$BACKUP_DIR/hookgrid-$(date -u +%Y-%m-%d-%H%M).dump"

if ! docker compose ${COMPOSE_ARGS:-} exec -T db pg_dump -U hookgrid -Fc hookgrid >"$FILE.tmp" \
    || [[ $(wc -c <"$FILE.tmp") -lt 1024 ]]; then
  rm -f "$FILE.tmp"
  echo "$(date -u +%FT%TZ) backup FAILED" >&2
  exit 1
fi
mv "$FILE.tmp" "$FILE"

NOW=$(date -u +%s)
declare -A WEEKS
for f in "$BACKUP_DIR"/hookgrid-*.dump; do # oldest first: the names sort by date
  name=${f##*/hookgrid-}
  day=${name:0:10}
  age=$(( (NOW - $(date -u -d "$day" +%s)) / 86400 ))
  week=$(date -u -d "$day" +%G-%V)
  first=$([[ -z ${WEEKS[$week]:-} ]] && echo yes || echo no)
  WEEKS[$week]=1
  if (( age > 7 )) && ! { [[ $first == yes ]] && (( age <= 28 )); }; then rm -f "$f"; fi
done

echo "$(date -u +%FT%TZ) backup ok $FILE $(wc -c <"$FILE") bytes"
