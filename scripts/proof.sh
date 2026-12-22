#!/usr/bin/env bash
set -uo pipefail

# In WSL2, localhost doesn't reach Docker Desktop ports; use Windows host IP
if grep -qi microsoft /proc/version 2>/dev/null; then
  _HOST=$(ip route | grep default | awk '{print $3}')
  API=${API:-"http://${_HOST}:8080"}
  RECEIVER=${RECEIVER-"http://${_HOST}:9090"}
else
  API=${API:-http://localhost:8080}
  RECEIVER=${RECEIVER-http://localhost:9090}
fi
API_KEY=${API_KEY:-}
ENDPOINT_SECRET=${ENDPOINT_SECRET:-whsec_local}
COMPOSE_ARGS=${COMPOSE_ARGS:-}

echo "API=$API  RECEIVER=${RECEIVER:-(internal)}"
RUN=$(date +%s)
FAILS=0

# auth header array — empty when API_KEY unset (CI), populated in prod
AUTH_ARGS=()
[[ -n "$API_KEY" ]] && AUTH_ARGS=(-H "authorization: Bearer $API_KEY")

# strip ANSI escape codes docker exec sometimes emits
q() {
  docker compose $COMPOSE_ARGS exec -T db psql -U hookgrid -d hookgrid -tAc "$1" \
    | sed 's/\x1b\[[0-9;]*[a-zA-Z]//g' | tr -d ' \r'
}

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILS=$((FAILS+1)); }

# drive /_control via curl when RECEIVER is published, via docker exec when it is not
control() {
  local body="$1"
  if [[ -n "$RECEIVER" ]]; then
    curl -sf -XPOST "$RECEIVER/_control" -H 'content-type: application/json' -d "$body" >/dev/null
  else
    docker compose $COMPOSE_ARGS exec -T receiver node -e \
      "fetch('http://127.0.0.1:9090/_control',{method:'POST',headers:{'content-type':'application/json'},body:'$body'}).then(r=>r.text()).then(console.log)" >/dev/null
  fi
}

# fail fast if API is not up
if ! curl -sf "$API/health" >/dev/null; then
  echo "ERROR: API not responding at $API — run: docker compose up -d"
  exit 1
fi

# ensure receiver endpoint exists
EP=$(q "select count(*) from endpoints where url='http://receiver:9090/sink' and active=true and tenant_id='00000000-0000-0000-0000-000000000001'")
if [[ "${EP:-0}" -eq 0 ]]; then
  curl -sf -XPOST "$API/endpoints" "${AUTH_ARGS[@]}" -H 'content-type: application/json' \
    -d "{\"url\":\"http://receiver:9090/sink\",\"secret\":\"$ENDPOINT_SECRET\"}" >/dev/null
fi

echo "=== Check 1: outage ==="
BEFORE=$(q "select count(*) from events")
docker compose $COMPOSE_ARGS stop receiver >/dev/null 2>&1
sleep 2

for i in $(seq 1 5); do
  CODE=$(curl -s -o /dev/null -w "%{http_code}" -XPOST "$API/events" \
    "${AUTH_ARGS[@]}" \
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
docker compose $COMPOSE_ARGS start receiver >/dev/null 2>&1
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
control '{"fail":true,"status":500}'
CODE=$(curl -s -o /dev/null -w "%{http_code}" -XPOST "$API/events" \
  "${AUTH_ARGS[@]}" \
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
control '{"fail":false}'
[[ $DEAD == true ]] && pass "poison" || fail "poison"

echo "=== Check 4: visibility ==="
LETTERS=$(curl -sf "${AUTH_ARGS[@]}" "$API/dead-letters")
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
docker compose $COMPOSE_ARGS start receiver >/dev/null 2>&1 || true
sleep 2
control '{"fail":false}' || true

CODE=$(curl -s -o /dev/null -w "%{http_code}" -XPOST "$API/events" \
  "${AUTH_ARGS[@]}" \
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

echo "=== Check 6: endpoint lifecycle ==="
# api METHOD PATH [JSON] -> prints body, then the status code on its own line
api() {
  local data=()
  [[ -n "${3:-}" ]] && data=(-H 'content-type: application/json' -d "$3")
  curl -s -w '\n%{http_code}' -X "$1" "$API$2" "${AUTH_ARGS[@]}" "${data[@]}"
}
new_endpoint() {
  api POST /endpoints "{\"url\":\"http://receiver:9090/sink\",\"secret\":\"$ENDPOINT_SECRET\"}" \
    | sed -n 's/.*"id":"\([^"]*\)".*/\1/p'
}
# post_event KEY -> posts an event
post_event() {
  curl -s -o /dev/null -XPOST "$API/events" "${AUTH_ARGS[@]}" -H "Idempotency-Key: $1" \
    -H 'content-type: application/json' -d '{"type":"proof_lifecycle","data":{}}'
}
# rows_for KEY STATUS_PATTERN -> deliveries of that event to the lifecycle endpoint
rows_for() {
  q "select count(*) from deliveries d join events e on e.id=d.event_id where e.idempotency_key='$1' and d.endpoint_id='${EP6}' and d.status like '$2'"
}

EP6=$(new_endpoint)
if [[ -z "$EP6" ]]; then
  fail "lifecycle (could not register endpoint)"
else
  api PATCH "/endpoints/$EP6" '{"active":false}' >/dev/null
  post_event "proof-paused-${RUN}"
  PAUSED=$(rows_for "proof-paused-${RUN}" '%')

  api PATCH "/endpoints/$EP6" '{"active":true}' >/dev/null
  post_event "proof-resumed-${RUN}"
  RESUMED=0
  for i in $(seq 1 12); do
    RESUMED=$(rows_for "proof-resumed-${RUN}" 'delivered')
    [[ "$RESUMED" == "1" ]] && break
    sleep 5
  done

  DEL=$(api DELETE "/endpoints/$EP6")
  # a never-used endpoint must still be deletable
  api PATCH "/endpoints/$EP6" '{"active":false}' >/dev/null
  FRESH=$(new_endpoint)
  DEL_FRESH=$(api DELETE "/endpoints/$FRESH" | tail -n1)

  echo "paused=${PAUSED} resumed=${RESUMED} delete=[$(echo $DEL)] delete_fresh=${DEL_FRESH}"
  [[ "$PAUSED" == "0" && "$RESUMED" == "1" && "$DEL" == *'"deliveries":1'*409 && "$DEL_FRESH" == "204" ]] \
    && pass "lifecycle" || fail "lifecycle"
fi

echo "=== Check 7: delivery log ==="
EP7=$(new_endpoint)
T0=$(q 'select to_char(now() at time zone $$utc$$, $$YYYY-MM-DD"T"HH24:MI:SS.US"Z"$$)')
for i in $(seq 1 5); do post_event "proof-log-${i}-${RUN}"; done
EXPECTED=$(q "select d.id from deliveries d join events e on e.id=d.event_id where e.idempotency_key like 'proof-log-%-${RUN}'")

SEEN="" CUR=""
for page in $(seq 1 100); do
  BODY=$(api GET "/deliveries?since=${T0}&limit=2${CUR:+&cursor=$CUR}" | sed '$d')
  SEEN+=$(echo "$BODY" | grep -o '"id":"[^"]*"' | cut -d'"' -f4)$'\n'
  CUR=$(echo "$BODY" | sed -n 's/.*"next_cursor":"\([^"]*\)".*/\1/p')
  [[ -z "$CUR" ]] && break
done

TOTAL7=$(echo "$EXPECTED" | grep -c . || true)
DUPES=$(echo "$SEEN" | grep . | sort | uniq -d | wc -l | tr -d ' ')
MISSING=0
for id in $EXPECTED; do echo "$SEEN" | grep -qx "$id" || MISSING=$((MISSING+1)); done

ONE=$(echo "$EXPECTED" | head -n1)
HISTORY=""
for i in $(seq 1 12); do
  HISTORY=$(api GET "/deliveries/$ONE/attempts")
  [[ "$HISTORY" == *'"attempt_no":1'* ]] && break
  sleep 5
done

api PATCH "/endpoints/$EP7" '{"active":false}' >/dev/null
echo "expected=${TOTAL7} pages=${page} duplicates=${DUPES} missing=${MISSING}"
[[ $TOTAL7 -ge 10 && $DUPES -eq 0 && $MISSING -eq 0 && "$HISTORY" == *'"attempt_no":1'* ]] \
  && pass "delivery log" || fail "delivery log"

echo "=== Check 8: replay ==="
# wait_delivered ID -> succeeds once that delivery is delivered
wait_delivered() {
  for i in $(seq 1 18); do
    [[ $(q "select status from deliveries where id='$1'") == "delivered" ]] && return 0
    sleep 5
  done
  return 1
}
force_dead() { q "update deliveries set status='dead', updated_at=now() where id='$1'" >/dev/null; }

post_event "proof-replay-${RUN}"
RID=$(q "select d.id from deliveries d join events e on e.id=d.event_id where e.idempotency_key='proof-replay-${RUN}' limit 1")
if [[ -z "$RID" ]] || ! wait_delivered "$RID"; then
  fail "replay (first delivery never arrived)"
else
  NOT_DEAD=$(api POST "/deliveries/$RID/replay" | tail -n1)
  force_dead "$RID"
  ONE_REPLAY=$(api POST "/deliveries/$RID/replay" | tail -n1)
  wait_delivered "$RID"

  T8=$(q 'select to_char(now() at time zone $$utc$$, $$YYYY-MM-DD"T"HH24:MI:SS.US"Z"$$)')
  force_dead "$RID"
  BULK=$(api POST /dead-letters/replay "{\"since\":\"$T8\"}" | sed '$d')
  wait_delivered "$RID"

  SENT=$(docker compose $COMPOSE_ARGS logs receiver | grep -c "webhook-id=$RID verified=true" || true)
  COUNT=$(q "select replay_count from deliveries where id='$RID'")
  echo "not_dead=${NOT_DEAD} replay=${ONE_REPLAY} bulk=${BULK} replay_count=${COUNT} received=${SENT}"
  [[ "$NOT_DEAD" == "409" && "$ONE_REPLAY" == "202" && "$BULK" == *'"replayed":1'* && "$COUNT" == "2" && $SENT -ge 3 ]] \
    && pass "replay" || fail "replay"
fi

echo "=== Check 9: API keys ==="
# code KEY METHOD PATH [JSON] -> status code only, authenticated as KEY
code() {
  local data=()
  [[ -n "${4:-}" ]] && data=(-H 'content-type: application/json' -d "$4")
  curl -s -o /dev/null -w '%{http_code}' -X "$2" "$API$3" -H "authorization: Bearer $1" \
    -H "Idempotency-Key: proof-key-${RUN}" "${data[@]}"
}
field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }

if [[ -z "$API_KEY" ]]; then
  echo "SKIP API keys (API_KEY unset, auth is off)"
else
  A=$(api POST /keys "{\"name\":\"proof-a-${RUN}\"}")
  B=$(api POST /keys "{\"name\":\"proof-b-${RUN}\"}")
  KA=$(echo "$A" | field key); IDA=$(echo "$A" | field id)
  KB=$(echo "$B" | field key); IDB=$(echo "$B" | field id)

  READ=$(code "$KA" GET /endpoints)
  SEND=$(code "$KA" POST /events '{"type":"proof_key","data":{}}')
  MANAGE=$(code "$KA" GET /keys)
  api DELETE "/keys/$IDA" >/dev/null
  AFTER=$(code "$KA" GET /endpoints)
  OTHER=$(code "$KB" GET /endpoints)
  LEAKS=$(api GET /keys | grep -c -e "$KA" -e "$KB" || true)
  STORED=$(q "select count(*) from api_keys where key_hash in ('$KA','$KB') or prefix in ('$KA','$KB')")
  api DELETE "/keys/$IDB" >/dev/null
  if [[ -n "${DEMO_KEY:-}" ]]; then
    DEMO="$(code "$DEMO_KEY" GET /endpoints) $(code "$DEMO_KEY" GET /metrics) $(code "$DEMO_KEY" POST /events '{"type":"proof_demo","data":{}}')"
    echo "demo_read/demo_metrics/demo_send=${DEMO}"
    [[ "$DEMO" == "401 401 202" ]] || fail "demo key"
  fi

  echo "read=${READ} send=${SEND} manage=${MANAGE} revoked=${AFTER} other=${OTHER} leaks=${LEAKS} stored_plain=${STORED}"
  [[ -n "$KA" && "$READ $SEND $MANAGE $AFTER $OTHER" == "200 202 401 401 200" && "$LEAKS" == "0" && "$STORED" == "0" ]] \
    && pass "API keys" || fail "API keys"
fi

echo "=== Check 10: tenant isolation ==="
# as KEY METHOD PATH [JSON] [IDEMPOTENCY] -> body, then the status code on its own line
as() {
  local data=()
  [[ -n "${4:-}" ]] && data=(-H 'content-type: application/json' -d "$4")
  curl -s -w '\n%{http_code}' -X "$2" "$API$3" -H "authorization: Bearer $1" \
    -H "Idempotency-Key: ${5:-none}" "${data[@]}"
}

if [[ -z "$API_KEY" ]]; then
  echo "SKIP tenant isolation (API_KEY unset, auth is off)"
else
  # creates a tenant, key and endpoint for A and B: sets KEY_N, KEYID_N, EP_N
  for N in A B; do
    TID=$(api POST /tenants "{\"name\":\"proof-$N-${RUN}\"}" | field id)
    K=$(api POST /keys "{\"name\":\"proof-$N-${RUN}\",\"tenant_id\":\"$TID\"}")
    printf -v "KEY_$N" '%s' "$(echo "$K" | field key)"
    printf -v "KEYID_$N" '%s' "$(echo "$K" | field id)"
    V="KEY_$N"
    printf -v "EP_$N" '%s' "$(as "${!V}" POST /endpoints "{\"url\":\"http://receiver:9090/sink\",\"secret\":\"$ENDPOINT_SECRET\"}" | field id)"
  done

  EVENT='{"type":"proof_tenant","data":{}}'
  EVA=$(as "$KEY_A" POST /events "$EVENT" "proof-tenant-${RUN}" | field event_id)
  EVB=$(as "$KEY_B" POST /events "$EVENT" "proof-tenant-${RUN}" | field event_id)
  TARGETS=$(q "select string_agg(endpoint_id::text, ',') from deliveries where event_id='$EVA'")
  DA=$(q "select id from deliveries where event_id='$EVA' limit 1")
  wait_delivered "$DA"
  force_dead "$DA"

  SEES=$( { as "$KEY_B" GET /endpoints; as "$KEY_B" GET /deliveries; as "$KEY_B" GET /dead-letters; } \
    | grep -c -e "$EP_A" -e "$DA" || true)
  DENIED="$(as "$KEY_B" GET "/endpoints/$EP_A" | tail -n1) $(as "$KEY_B" PATCH "/endpoints/$EP_A" '{"active":false}' | tail -n1)"
  DENIED="$DENIED $(as "$KEY_B" DELETE "/endpoints/$EP_A" | tail -n1) $(as "$KEY_B" GET "/deliveries/$DA/attempts" | tail -n1)"
  DENIED="$DENIED $(as "$KEY_B" POST "/deliveries/$DA/replay" | tail -n1)"
  BULK_B=$(as "$KEY_B" POST /dead-letters/replay "{\"endpoint_id\":\"$EP_A\"}" | sed '$d')
  OWN=$(as "$KEY_A" GET /dead-letters | grep -c "$DA" || true)
  as "$KEY_A" POST "/deliveries/$DA/replay" >/dev/null

  as "$KEY_A" PATCH "/endpoints/$EP_A" '{"active":false}' >/dev/null
  as "$KEY_B" PATCH "/endpoints/$EP_B" '{"active":false}' >/dev/null
  api DELETE "/keys/$KEYID_A" >/dev/null
  api DELETE "/keys/$KEYID_B" >/dev/null

  echo "a_targets=${TARGETS} ep_a=${EP_A} b_sees=${SEES} b_denied=[${DENIED}] b_bulk=${BULK_B} a_sees=${OWN}"
  [[ -n "$EVA" && -n "$EVB" && "$EVA" != "$EVB" && "$TARGETS" == "$EP_A" && "$SEES" == "0" && "$DENIED" == "404 404 404 404 404" \
     && "$BULK_B" == *'"replayed":0'* && "$OWN" == "1" ]] && pass "tenant isolation" || fail "tenant isolation"
fi

echo "=== Check 11: secret rotation ==="
if [[ -z "$API_KEY" ]]; then
  echo "SKIP secret rotation (API_KEY unset, auth is off)"
else
  # own tenant, so changing the receiver's secret cannot fail other endpoints' deliveries
  TID=$(api POST /tenants "{\"name\":\"proof-rotate-${RUN}\"}" | field id)
  K=$(api POST /keys "{\"name\":\"proof-rotate-${RUN}\",\"tenant_id\":\"$TID\"}")
  KR=$(echo "$K" | field key); KRID=$(echo "$K" | field id)
  EPR=$(as "$KR" POST /endpoints "{\"url\":\"http://receiver:9090/sink\",\"secret\":\"$ENDPOINT_SECRET\"}" | field id)

  # outcome LABEL SECRET -> final status of one delivery while the receiver only knows SECRET
  outcome() {
    control "{\"secret\":\"$2\"}"
    local ev st=""
    ev=$(as "$KR" POST /events '{"type":"proof_rotate","data":{}}' "proof-rotate-$1-${RUN}" | field event_id)
    for i in $(seq 1 12); do
      st=$(q "select status from deliveries where event_id='$ev'")
      [[ "$st" == "delivered" || "$st" == "dead" ]] && break
      sleep 2
    done
    echo "$st"
  }

  NEW=$(as "$KR" POST "/endpoints/$EPR/rotate-secret" | field secret)
  NEW_OK=$(outcome new "$NEW")
  OLD_OVERLAP=$(outcome overlap "$ENDPOINT_SECRET")
  q "update endpoint_secrets set retired_at=now()-interval '1 second' where endpoint_id='$EPR' and retired_at is not null" >/dev/null
  OLD_AFTER=$(outcome retired "$ENDPOINT_SECRET")
  NEW_AFTER=$(outcome after "$NEW")
  control '{"secret":""}'
  LEAKS=$( { as "$KR" GET /endpoints; as "$KR" GET "/endpoints/$EPR"; } | grep -c -e "whsec_" || true)

  as "$KR" PATCH "/endpoints/$EPR" '{"active":false}' >/dev/null
  api DELETE "/keys/$KRID" >/dev/null

  echo "new=${NEW_OK} old_in_overlap=${OLD_OVERLAP} old_after=${OLD_AFTER} new_after=${NEW_AFTER} leaks=${LEAKS}"
  [[ "$NEW" == whsec_* && "$NEW_OK $OLD_OVERLAP $OLD_AFTER $NEW_AFTER" == "delivered delivered dead delivered" && "$LEAKS" == "0" ]] \
    && pass "secret rotation" || fail "secret rotation"
fi

echo "=== Check 12: endpoint rate limit ==="
if [[ -z "$API_KEY" ]]; then
  echo "SKIP endpoint rate limit (API_KEY unset, auth is off)"
else
  # own tenant, so only this endpoint receives the events
  TID=$(api POST /tenants "{\"name\":\"proof-rate-${RUN}\"}" | field id)
  K=$(api POST /keys "{\"name\":\"proof-rate-${RUN}\",\"tenant_id\":\"$TID\"}")
  KL=$(echo "$K" | field key); KLID=$(echo "$K" | field id)
  EPL=$(as "$KL" POST /endpoints "{\"url\":\"http://receiver:9090/sink\",\"secret\":\"$ENDPOINT_SECRET\"}" | field id)
  as "$KL" PATCH "/endpoints/$EPL" '{"rate_limit_per_sec":2}' >/dev/null

  for i in $(seq 1 20); do
    as "$KL" POST /events '{"type":"proof_rate","data":{}}' "proof-rate-$i-${RUN}" >/dev/null
  done
  for i in $(seq 1 30); do
    DONE12=$(q "select count(*) from deliveries where endpoint_id='$EPL' and status='delivered'")
    [[ "$DONE12" == "20" ]] && break
    sleep 2
  done

  IDS=$(q "select string_agg(id::text, '|') from deliveries where endpoint_id='$EPL'")
  PEAK=$(docker compose $COMPOSE_ARGS logs --timestamps receiver | grep -E "webhook-id=($IDS)" \
    | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}' | sort | uniq -c | sort -rn | awk 'NR==1{print $1}')
  MAXATT=$(q "select max(attempts) from deliveries where endpoint_id='$EPL'")

  as "$KL" PATCH "/endpoints/$EPL" '{"active":false}' >/dev/null
  api DELETE "/keys/$KLID" >/dev/null

  echo "delivered=${DONE12} peak_per_sec=${PEAK} max_attempts=${MAXATT}"
  [[ "$DONE12" == "20" && ${PEAK:-99} -le 3 && "$MAXATT" == "1" ]] && pass "rate limit" || fail "rate limit"
fi

echo "=== Check 13: unit tests ==="
if command -v npm >/dev/null && [[ -d node_modules ]]; then
  npm test && pass "unit tests" || fail "unit tests"
else
  echo "SKIP unit tests (no npm or node_modules on this machine; CI runs them)"
fi

echo "=== Check 14: metrics ==="
# metric NAME -> its value from /metrics
metric() { curl -sf ${AUTH_ARGS[@]+"${AUTH_ARGS[@]}"} "$API/metrics" | awk -v n="$1" '$1==n{print $2}'; }
EV_BEFORE=$(metric hookgrid_events_total)
for i in 1 2 3; do post_event "proof-metrics-$i-${RUN}"; done
EV_AFTER=$(metric hookgrid_events_total)
AGE=$(metric hookgrid_oldest_pending_seconds)
echo "events_before=${EV_BEFORE} events_after=${EV_AFTER} oldest_pending_seconds=${AGE}"
ANON_M=$(curl -s -o /dev/null -w '%{http_code}' "$API/metrics")
WANT_M=$([[ -n "$API_KEY" ]] && echo 401 || echo 200)
echo "metrics_without_key=${ANON_M}"
[[ $((EV_AFTER - EV_BEFORE)) -ge 3 && "$AGE" =~ ^[0-9]+(\.[0-9]+)?$ && "$ANON_M" == "$WANT_M" ]] && pass "metrics" || fail "metrics"

echo "=== Check 15: dead-worker alert ==="
ALERTS=$(mktemp)
docker compose $COMPOSE_ARGS stop worker >/dev/null 2>&1
post_event "proof-alert-${RUN}"
sleep 3
NOTIFY=0 ALERT_LOG="$ALERTS" API="$API" ALERT_AGE_SECONDS=1 bash scripts/watch.sh
WATCH=$?
LINES=$(wc -l <"$ALERTS" | tr -d ' ')
docker compose $COMPOSE_ARGS start worker >/dev/null 2>&1
DRAINED=$(q "select d.id from deliveries d join events e on e.id=d.event_id where e.idempotency_key='proof-alert-${RUN}' limit 1")
wait_delivered "$DRAINED" && DRAIN=yes || DRAIN=no
rm -f "$ALERTS"
echo "watch_exit=${WATCH} alert_lines=${LINES} drained=${DRAIN}"
[[ $WATCH -ne 0 && $LINES -ge 1 && $DRAIN == yes ]] && pass "alert" || fail "alert"

echo "=== Check 16: backup and restore ==="
DUMPS=$(mktemp -d)
mkdir "$DUMPS/copy"
BACKUP_DIR="$DUMPS" BACKUP_COPY_TO="$DUMPS/copy/" bash scripts/backup.sh
COPIES=$(ls "$DUMPS/copy" | wc -l | tr -d ' ')
SIZE=$(cat "$DUMPS"/hookgrid-*.dump 2>/dev/null | wc -c | tr -d ' ')
BACKUP_DIR="$DUMPS" bash scripts/restore-drill.sh
DRILL_EXIT=$?
# two month-old events: one with nothing left, one whose delivery is dead
q "insert into events (idempotency_key,type,payload,created_at,tenant_id) select k,'old','{}',now()-interval '40 days',tenant_id from (select tenant_id from endpoints limit 1) t, unnest(array['proof-old-${RUN}','proof-olddead-${RUN}']) k" >/dev/null
q "insert into deliveries (event_id,endpoint_id,status) select e.id,(select id from endpoints p where p.tenant_id=e.tenant_id limit 1),'dead' from events e where e.idempotency_key='proof-olddead-${RUN}'" >/dev/null
bash scripts/retention.sh
RETENTION_EXIT=$?
OLD=$(q "select string_agg(split_part(idempotency_key,'-',2),',') from events where idempotency_key in ('proof-old-${RUN}','proof-olddead-${RUN}')")
rm -rf "$DUMPS"
echo "dump_bytes=${SIZE} drill_exit=${DRILL_EXIT} retention_exit=${RETENTION_EXIT} copies=${COPIES} old_events_left=${OLD}"
[[ ${SIZE:-0} -gt 1024 && $DRILL_EXIT -eq 0 && $RETENTION_EXIT -eq 0 && "$COPIES" == "1" && "$OLD" == "olddead" ]] && pass "backup" || fail "backup"

echo "=== Check 17: graceful shutdown and deploy ==="
# start_slow KEY -> posts an event and returns its delivery id once the POST is under way
start_slow() {
  post_event "$1"
  local id
  id=$(q "select d.id from deliveries d join events e on e.id=d.event_id where e.idempotency_key='$1' limit 1")
  for i in $(seq 1 40); do
    [[ $(q "select status from deliveries where id='$id'") == "in_flight" ]] && break
    sleep 0.25
  done
  echo "$id"
}
posts_for() { docker compose $COMPOSE_ARGS logs receiver | grep -c "webhook-id=$1 " || true; }

control '{"slow_ms":8000}'
# stopping the worker mid-POST must let it finish and exit cleanly
D1=$(start_slow "proof-drain-${RUN}")
docker compose $COMPOSE_ARGS stop worker >/dev/null 2>&1
S1=$(q "select status||':'||attempts from deliveries where id='$D1'")
EXIT=$(docker inspect -f '{{.State.ExitCode}}' $(docker compose $COMPOSE_ARGS ps -aq worker))
docker compose $COMPOSE_ARGS start worker >/dev/null 2>&1

# and a deploy mid-POST must produce exactly one delivery
D2=$(start_slow "proof-deploy-${RUN}")
DEV_ONLY=()
[[ -z "${COMPOSE_FILE:-}" ]] && ! grep -qs '^COMPOSE_FILE=' .env && DEV_ONLY=(COMPOSE_FILE=compose.yaml)
env ${DEV_ONLY[@]+"${DEV_ONLY[@]}"} API="$API" bash scripts/deploy.sh >/dev/null 2>&1
DEPLOY=$?
control '{"slow_ms":0}'
wait_delivered "$D2"
S2=$(q "select status||':'||attempts from deliveries where id='$D2'")
P1=$(posts_for "$D1"); P2=$(posts_for "$D2")

echo "stop=${S1} exit=${EXIT} posts=${P1} deploy_exit=${DEPLOY} deploy=${S2} posts=${P2}"
[[ "$S1" == "delivered:1" && "$EXIT" == "0" && "$P1" == "1" && $DEPLOY -eq 0 && "$S2" == "delivered:1" && "$P2" == "1" ]] \
  && pass "graceful deploy" || fail "graceful deploy"

echo "=== Check 18: accounts ==="
if [[ -z "$API_KEY" ]]; then
  echo "SKIP accounts (API_KEY unset, auth is off)"
else
  MAIL="proof-${RUN}@example.com"
  U=$(api POST /users "{\"email\":\"$MAIL\"}")
  UID18=$(echo "$U" | field id); PW=$(echo "$U" | field password)
  signin() { curl -s -w '\n%{http_code}' -XPOST "$API/auth/login" -H 'content-type: application/json' -d "{\"email\":\"$MAIL\",\"password\":\"$1\"}"; }
  S=$(signin "$PW" | field token)
  BAD=$(signin "not-the-password" | tail -n1)
  SEES18=$(as "$S" GET /endpoints | head -n1)
  ADMIN18=$(as "$S" GET /users | tail -n1)
  K18=$(as "$S" POST /keys '{"name":"from-session","tenant_id":"00000000-0000-0000-0000-000000000001"}')
  KEY18=$(echo "$K18" | field key)
  # the key belongs to the user's own project, whatever tenant_id they asked for
  OWN18=$(q "select count(*) from api_keys k join users u on u.tenant_id=k.tenant_id where u.email='$MAIL' and k.name='from-session'")
  MINT=$(as "$KEY18" POST /keys '{"name":"nope"}' | tail -n1)
  as "$S" POST /auth/logout >/dev/null
  GONE=$(as "$S" GET /endpoints | tail -n1)
  api DELETE "/users/$UID18" >/dev/null
  DEADKEY=$(as "$KEY18" GET /endpoints | tail -n1)

  echo "signed_in=$([[ "$S" == hg_sess_* ]] && echo yes || echo no) bad_pw=${BAD} sees=${SEES18} admin_page=${ADMIN18} own_key=${OWN18} key_mints=${MINT} after_logout=${GONE} removed_user_key=${DEADKEY}"
  [[ "$S" == hg_sess_* && "$BAD $ADMIN18 $MINT $GONE $DEADKEY" == "401 401 401 401 401" && "$SEES18" == "[]" && "$OWN18" == "1" ]] \
    && pass "accounts" || fail "accounts"
fi

echo "=== Check 19: web app ==="
ADDR=$(docker compose ${COMPOSE_ARGS:-} port web 3000 2>/dev/null | head -n1)
if [[ -z "$ADDR" ]]; then
  echo "SKIP web app (no web container)"
else
  WEB="http://${ADDR/0.0.0.0/127.0.0.1}"
  for i in $(seq 1 60); do curl -sf -o /dev/null "$WEB/login" && break; sleep 1; done
  LOGIN=$(curl -s -o /dev/null -w '%{http_code}' "$WEB/login")
  # a signed-out visitor, and one with a made-up session, are both sent to the sign-in page
  ANON=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$WEB/keys")
  FAKE=$(curl -s -o /dev/null -w '%{http_code}' -H 'cookie: hg_session=hg_sess_made-up' "$WEB/keys")
  echo "login=${LOGIN} signed_out=${ANON} fake_session=${FAKE}"
  [[ "$LOGIN" == "200" && "$ANON" == 307*/login && "$FAKE" == "307" ]] && pass "web app" || fail "web app"
fi

echo ""
echo "================================"
[[ $FAILS -eq 0 ]] && echo "ALL PASS" || echo "${FAILS} FAILED"
exit $FAILS
