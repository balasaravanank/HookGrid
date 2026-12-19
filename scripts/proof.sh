#!/usr/bin/env bash
set -uo pipefail

# In WSL2, localhost doesn't reach Docker Desktop ports; use Windows host IP
if grep -qi microsoft /proc/version 2>/dev/null; then
  _HOST=$(ip route | grep default | awk '{print $3}')
  API="http://${_HOST}:8080"
  RECEIVER="http://${_HOST}:9090"
else
  API=http://localhost:8080
  RECEIVER=http://localhost:9090
fi
echo "API=$API  RECEIVER=$RECEIVER"
RUN=$(date +%s)
FAILS=0

# strip ANSI escape codes docker exec sometimes emits
q() {
  docker compose exec -T db psql -U hookgrid -d hookgrid -tAc "$1" \
    | sed 's/\x1b\[[0-9;]*[a-zA-Z]//g' | tr -d ' \r'
}

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS+1)); }

# fail fast if API is not up
if ! curl -sf "$API/health" >/dev/null; then
  echo "ERROR: API not responding at $API — run: docker compose up -d"
  exit 1
fi

# ensure receiver endpoint exists
EP=$(q "select count(*) from endpoints where url='http://receiver:9090/sink' and active=true")
if [[ "${EP:-0}" -eq 0 ]]; then
  curl -sf -XPOST "$API/endpoints" -H 'content-type: application/json' \
    -d '{"url":"http://receiver:9090/sink","secret":"whsec_local"}' >/dev/null
fi

echo "=== Check 1: outage ==="
BEFORE=$(q "select count(*) from events")
docker compose stop receiver >/dev/null 2>&1
sleep 2

for i in $(seq 1 5); do
  CODE=$(curl -s -o /dev/null -w "%{http_code}" -XPOST "$API/events" \
    -H "Idempotency-Key: proof-outage-${i}-${RUN}" \
    -H 'content-type: application/json' \
    -d '{"type":"proof","data":{}}')
  [[ "$CODE" == "202" ]] || echo "  WARNING: event outage-$i got HTTP $CODE"
done
sleep 5

AFTER=$(q "select count(*) from events")
ADDED=$((AFTER - BEFORE))
DELIVERED=$(q "select count(*) from deliveries d join events e on e.id=d.event_id where e.idempotency_key like 'proof-outage-%-${RUN}' and d.status='delivered'")
ROW=$(q "select status,count(*) from deliveries d join events e on e.id=d.event_id where e.idempotency_key like 'proof-outage-%-${RUN}' group by status")
echo "events added=${ADDED} delivered=${DELIVERED:-0} rows=[${ROW}]"
[[ ${ADDED} -eq 5 && ${DELIVERED:-0} -eq 0 ]] && pass "outage" || fail "outage"

echo "=== Check 2: recovery ==="
docker compose start receiver >/dev/null 2>&1
OK=false
for i in $(seq 1 18); do
  sleep 5
  PENDING=$(q "select count(*) from deliveries d join events e on e.id=d.event_id where e.idempotency_key like 'proof-outage-%-${RUN}' and d.status in ('pending','in_flight')")
  echo "  poll $i: pending=${PENDING:-?}"
  [[ "${PENDING:-1}" -eq 0 ]] && { OK=true; break; }
done
TOTAL=$(q "select count(*) from deliveries d join events e on e.id=d.event_id where e.idempotency_key like 'proof-outage-%-${RUN}'")
DONE=$(q "select count(*) from deliveries d join events e on e.id=d.event_id where e.idempotency_key like 'proof-outage-%-${RUN}' and d.status='delivered'")
echo "total=${TOTAL} delivered=${DONE} recovered=${OK}"
[[ $OK == true && ${TOTAL:-0} -eq ${DONE:-0} ]] && pass "recovery" || fail "recovery"

echo "=== Check 3: poison ==="
curl -sf -XPOST "$RECEIVER/_control" -H 'content-type: application/json' \
  -d '{"fail":true,"status":500}' >/dev/null
CODE=$(curl -s -o /dev/null -w "%{http_code}" -XPOST "$API/events" \
  -H "Idempotency-Key: proof-poison-${RUN}" \
  -H 'content-type: application/json' \
  -d '{"type":"proof_poison","data":{}}')
[[ "$CODE" == "202" ]] || { echo "  ERROR: poison event post got HTTP $CODE"; fail "poison"; }

DEAD=false
for i in $(seq 1 60); do
  sleep 5
  STATUS=$(q "select d.status from deliveries d join events e on e.id=d.event_id where e.idempotency_key='proof-poison-${RUN}' limit 1")
  ATTEMPTS=$(q "select d.attempts from deliveries d join events e on e.id=d.event_id where e.idempotency_key='proof-poison-${RUN}' limit 1")
  echo "  poll $i: status=${STATUS:-?} attempts=${ATTEMPTS:-?}"
  [[ "${STATUS}" == "dead" && "${ATTEMPTS:-0}" -ge 8 ]] && { DEAD=true; break; }
done
ROW3=$(q "select status||' attempts='||attempts from deliveries d join events e on e.id=d.event_id where e.idempotency_key='proof-poison-${RUN}' limit 1")
echo "final: ${ROW3}"
curl -sf -XPOST "$RECEIVER/_control" -H 'content-type: application/json' \
  -d '{"fail":false}' >/dev/null
[[ $DEAD == true ]] && pass "poison" || fail "poison"

echo "=== Check 4: visibility ==="
LETTERS=$(curl -sf "$API/dead-letters")
POISON_ID=$(q "select d.id from deliveries d join events e on e.id=d.event_id where e.idempotency_key='proof-poison-${RUN}' limit 1")
echo "poison_id=${POISON_ID}"
if [[ -z "${POISON_ID}" ]]; then
  fail "visibility (no poison delivery found in db)"
else
  FOUND=$(echo "$LETTERS" | grep -c "${POISON_ID}" || true)
  echo "found_in_dead_letters=${FOUND}"
  [[ ${FOUND:-0} -gt 0 ]] && pass "visibility" || fail "visibility"
fi

echo "=== Check 5: reclamation ==="
# ensure receiver is up and not in fail mode (check 3 may have left it in fail state)
docker compose start receiver >/dev/null 2>&1 || true
sleep 2
curl -sf -XPOST "$RECEIVER/_control" -H 'content-type: application/json' \
  -d '{"fail":false}' >/dev/null || true

CODE=$(curl -s -o /dev/null -w "%{http_code}" -XPOST "$API/events" \
  -H "Idempotency-Key: proof-reclaim-${RUN}" \
  -H 'content-type: application/json' \
  -d '{"type":"proof_reclaim","data":{}}')
[[ "$CODE" == "202" ]] || { echo "  ERROR: reclaim event post got HTTP $CODE"; fail "reclamation"; }

RECLAIM_ID=$(q "select d.id from deliveries d join events e on e.id=d.event_id where e.idempotency_key='proof-reclaim-${RUN}' limit 1")
if [[ -z "${RECLAIM_ID}" ]]; then
  fail "reclamation (no delivery row found)"
else
  q "update deliveries set status='in_flight', locked_until=now()-interval '1 minute', updated_at=now() where id='${RECLAIM_ID}'" >/dev/null
  RECLAIMED=false
  for i in $(seq 1 18); do
    sleep 5
    STATUS=$(q "select status from deliveries where id='${RECLAIM_ID}'")
    echo "  poll $i: status=${STATUS:-?}"
    [[ "${STATUS}" == "delivered" ]] && { RECLAIMED=true; break; }
  done
  [[ $RECLAIMED == true ]] && pass "reclamation" || fail "reclamation"
fi

echo ""
echo "================================"
[[ $FAILS -eq 0 ]] && echo "ALL PASS" || echo "${FAILS} FAILED"
exit $FAILS
