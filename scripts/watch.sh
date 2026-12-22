#!/usr/bin/env bash
# alerts when the queue stops draining, which /health cannot show. Exit 1 on alert.
set -uo pipefail
PATH=$PATH:/snap/bin # cron does not see snap binaries
ROOT=$(cd "$(dirname "$0")/.." && pwd)
API=${API:-http://127.0.0.1:8790}
ALERT_AGE_SECONDS=${ALERT_AGE_SECONDS:-300}
ALERT_LOG=${ALERT_LOG:-$ROOT/alerts.log}

env_value() { [[ -f "$ROOT/.env" ]] && sed -n "s/^$1=//p" "$ROOT/.env" | tail -n1 | tr -d '\r'; }

alert() {
  local msg="HookGrid: $1"
  echo "$(date -u +%FT%TZ) $msg" >>"$ALERT_LOG"
  echo "$msg"
  local token chat
  token=$(env_value TELEGRAM_BOT_TOKEN)
  chat=$(env_value TELEGRAM_CHAT_ID)
  if [[ "${NOTIFY:-1}" == "1" && -n "$token" && -n "$chat" ]]; then
    # URL on stdin so the token never shows up in the process list
    curl -sf -m 10 -K - --data-urlencode "chat_id=$chat" --data-urlencode "text=$msg" >/dev/null \
      <<<"url = \"https://api.telegram.org/bot$token/sendMessage\"" || echo "telegram send failed" >>"$ALERT_LOG"
  fi
  exit 1
}

KEY=${API_KEY:-$(env_value API_KEY)}
# header on stdin so the key never shows up in the process list
METRICS=$(curl -sf -m 10 -K - "$API/metrics" <<<"header = \"authorization: Bearer $KEY\"") || alert "API not answering at $API"
AGE=$(awk '$1=="hookgrid_oldest_pending_seconds"{print $2}' <<<"$METRICS")
DEPTH=$(awk '$1=="hookgrid_queue_depth{status=\"pending\"}"{print $2}' <<<"$METRICS")
[[ -n "$AGE" && -n "$DEPTH" ]] || alert "metrics are missing the queue gauges"

if awk -v a="$AGE" -v max="$ALERT_AGE_SECONDS" -v d="$DEPTH" 'BEGIN{exit !(a>max && d>0)}'; then
  alert "queue not draining: $DEPTH pending, oldest ${AGE%.*}s overdue. Is the worker up?"
fi
