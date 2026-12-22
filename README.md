# HookGrid

[![proof](https://github.com/balasaravanank/HookGrid/actions/workflows/proof.yml/badge.svg)](https://github.com/balasaravanank/HookGrid/actions/workflows/proof.yml)

Webhook delivery service. POST an event → fan out to all registered endpoints → retry with backoff → sign every delivery with HMAC-SHA256.

`scripts/proof.sh` runs on every push and pull request via `.github/workflows/proof.yml`.

## Live demo

Running at [hookgrid.baladev.me](https://hookgrid.baladev.me/health), behind a Cloudflare tunnel. Write routes need an API key.

```bash
curl https://hookgrid.baladev.me/health
# {"ok":true,"db":true}
```

## Stack

- **Fastify** — HTTP API and test receiver
- **Postgres** — outbox, delivery queue, dead letters (no broker)
- **tsx** — runs TypeScript directly, no build step
- **Docker Compose** — five services: db, migrate, api, worker, receiver

## Getting started

```bash
docker compose up -d --build
until curl -sf localhost:8080/health >/dev/null; do sleep 1; done
```

The `migrate` service applies every file in `migrations/` in filename order and exits. The `api` and `worker` wait for it before starting. No manual psql step.

Seed an endpoint:

```bash
curl -X POST localhost:8080/endpoints \
  -H 'content-type: application/json' \
  -d '{"url":"http://receiver:9090/sink","secret":"whsec_local"}'
```

Send an event:

```bash
curl -X POST localhost:8080/events \
  -H 'content-type: application/json' \
  -H 'idempotency-key: demo-1' \
  -d '{"type":"student.shortlisted","data":{"student_id":42}}'
```

Returns 202:

```json
{"event_id":"...","deliveries":1}
```

Sending the same `idempotency-key` again returns the same `event_id` with no new rows written.

Verify delivery:

```bash
docker compose logs receiver --tail 5
```

You should see `verified=true`. That only appears when the receiver's `RECEIVER_SECRET` matches the secret the endpoint was registered with.

## API

| Method | Route | Description |
|--------|-------|-------------|
| GET | `/health` | Returns `{"ok":true,"db":true}` if Postgres is reachable |
| POST | `/endpoints` | Register a webhook URL and signing secret |
| GET | `/endpoints` | List endpoints — secret is never returned |
| GET | `/endpoints/:id` | One endpoint with delivery counts by status and last delivery time |
| PATCH | `/endpoints/:id` | Change `url`, `secret`, `active` or `rate_limit_per_sec`; `active:false` pauses new deliveries |
| POST | `/endpoints/:id/rotate-secret` | New signing secret, shown once; the old one stays valid for 24 hours |
| DELETE | `/endpoints/:id` | Delete an endpoint that never had a delivery, otherwise 409 |
| POST | `/events` | Ingest an event and schedule deliveries |
| GET | `/deliveries` | Delivery log, newest first; filters `status`, `endpoint_id`, `event_id`, `since`, `limit`; pass `next_cursor` back as `cursor` |
| GET | `/deliveries/:id/attempts` | Every HTTP attempt for one delivery |
| GET | `/dead-letters` | Deliveries that exhausted all retry attempts |
| POST | `/deliveries/:id/replay` | Requeue a dead delivery with the same `webhook-id` |
| POST | `/dead-letters/replay` | Requeue dead deliveries in bulk; optional `endpoint_id`, `since` |
| POST | `/tenants` | Create a tenant (admin only) |
| GET | `/tenants` | List tenants (admin only) |
| POST | `/keys` | Issue an API key; the key is shown once (admin only) |
| GET | `/keys` | List keys by name and prefix (admin only) |
| DELETE | `/keys/:id` | Revoke a key (admin only) |
| GET | `/metrics` | Prometheus text: events, outcomes, queue depth and age, attempt durations |

### Authentication

Send `Authorization: Bearer <key>`. The `API_KEY` environment variable is the admin key and the only one that can manage `/keys`. Issued keys (`hg_live_…`) work on every other route and are stored only as a SHA-256 hash. With `API_KEY` unset, auth is off (local development). `DEMO_KEY`, if set, can only `POST /events` into the default project. `/health` is always open; `/metrics` needs the admin key.

### POST /events

Headers:
- `Idempotency-Key: <string>` — required; same key always returns the same event_id
- `Content-Type: application/json`

Body: `{"type":"<string>","data":{...}}`

Response 202: `{"event_id":"<uuid>","deliveries":<n>}`

## Tenancy

Every issued key belongs to one tenant and only sees that tenant's endpoints, events, deliveries and dead letters. Create a tenant with `POST /tenants`, then a key with `POST /keys` `{"name":"…","tenant_id":"…"}`. The admin key, demo key and old data use the `default` tenant.

Isolation is enforced with `WHERE tenant_id` in each query, not Postgres row-level security. That is visible in the code and needs no per-request transaction, but a new query that forgets the filter would leak; check 10 is the guard. `/metrics` is global counts only.

## Secret rotation

`webhook-signature` is a space-separated list of `v1,<base64>` signatures, oldest first: one per live secret. After `rotate-secret` it holds two for 24 hours, so a receiver must accept a match against **any** of them. A receiver that reads only the first keeps working until the old secret expires, then breaks. An endpoint that was never rotated sends one signature.

`PATCH` with `secret` replaces it immediately, with no overlap.

## Endpoint rate limit

`PATCH /endpoints/:id` with `{"rate_limit_per_sec":2}` spaces deliveries to that endpoint; `0` (default) is unlimited. A delivery that has to wait goes back to `pending` and **does not count as an attempt**. The limiter lives in the worker process, so running two workers would double the rate. A `429` from the receiver is retried like any temporary failure.

## Metrics

`GET /metrics` is computed from Postgres at scrape time. The number to watch is `hookgrid_oldest_pending_seconds`: it stays near zero while the worker keeps up and climbs steadily if the worker dies, even though `/health` still answers 200. The counters can go down when a dead delivery is replayed or old rows are deleted.

## Monitoring

Three things matter: **the API answers**, **the queue drains**, and **the disk has room**.

`scripts/watch.sh` covers the first two: it alerts when `/metrics` does not answer, or when the oldest pending delivery is more than `ALERT_AGE_SECONDS` (300) overdue. Put `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`, then add to `crontab -e`:

```
*/2 * * * * /usr/bin/env bash $HOME/hookgrid/scripts/watch.sh >/dev/null
```

A script on the box cannot report that the box is down, so also point a free external uptime service at `https://hookgrid.baladev.me/health` (5 minute interval). Check disk space with `df -h /var`.

## Backups

`scripts/backup.sh` writes a dump to `~/hookgrid-backups/`. Dumps are kept for 7 days, plus the first of each week for 4 weeks. `scripts/retention.sh` deletes **delivered** rows (and their attempts) older than 30 days, then events with no deliveries left, so an idempotency key is remembered for 30 days. Dead rows are kept. `scripts/restore-drill.sh` restores the newest dump into a scratch database and compares row counts.

```
30 2 * * * /usr/bin/env bash $HOME/hookgrid/scripts/backup.sh >>$HOME/hookgrid/backup.log 2>&1
15 3 * * * /usr/bin/env bash $HOME/hookgrid/scripts/retention.sh >>$HOME/hookgrid/backup.log 2>&1
0 4 * * 0 /usr/bin/env bash $HOME/hookgrid/scripts/restore-drill.sh >>$HOME/hookgrid/backup.log 2>&1
```

To restore for real (this replaces the live data), from `~/hookgrid`:

```bash
docker compose stop api worker
docker compose exec -T db pg_restore -U hookgrid -d hookgrid --clean --if-exists < ~/hookgrid-backups/<file>.dump
docker compose start api worker
```

A dump on the same disk as the database does not survive that disk: set `BACKUP_COPY_TO` in `.env` to an `scp` destination (or a directory on another drive) and every dump is copied there.

## Deploying

On a new server:

```bash
git clone <this repo> ~/hookgrid && cd ~/hookgrid
cp .env.example .env    # fill in API_KEY and RECEIVER_SECRET
bash scripts/deploy.sh
```

Then restore a dump if you have one (see Backups), point the tunnel's public hostnames at `http://localhost:8790` (API) and `http://localhost:8791` (web app), add the cron lines above and create the first admin (see Accounts). The `.env` values and the tunnel setup are not in this repository; keep a copy of `.env` somewhere safe.

To update:

```bash
git pull && bash scripts/deploy.sh
```

On `SIGTERM` the API finishes open requests and the worker finishes the deliveries it has claimed before exiting. The worker gets 90 seconds, longer than the 60 second lease. There is one API container, so requests arriving during the few seconds of replacement fail and the sender should retry with the same `Idempotency-Key`.

## Accounts

Sign-up is invite-only. Create the first admin with the `API_KEY`, then invite others from the dashboard:

```bash
curl -X POST http://127.0.0.1:8790/users -H "authorization: Bearer $API_KEY" \
  -H 'content-type: application/json' -d '{"email":"you@example.com","admin":true}'
```

The response holds a temporary password, shown once. Each non-admin user gets a project of their own. A signed-in user manages only their project's keys, endpoints and deliveries. Passwords are stored as scrypt hashes and sessions as SHA-256 hashes, expiring after 7 days.

## Web app

`web/` is a Next.js app: deliveries with their attempts, endpoints, API keys, a connect guide, and invitations. It talks to the API from the server side only, so the session token stays in an httpOnly cookie.

Locally it is at http://localhost:3000. In production it listens on `127.0.0.1:8791`; give it its own public hostname in the tunnel. Set `PUBLIC_API_URL` in `.env` if the API is not at `https://hookgrid.baladev.me`.

## Schema

| Table | Purpose |
|-------|---------|
| `events` | One row per unique idempotency key |
| `endpoints` | Subscriber URLs with HMAC signing secrets |
| `deliveries` | One row per event × endpoint, tracks status and attempt count |
| `delivery_attempts` | Every HTTP attempt: status code, error, duration |

## How it fails safely

- **Transactional outbox** — event row and all delivery rows commit in one transaction; no event is queued without its deliveries and no delivery exists without its event
- **FOR UPDATE SKIP LOCKED** — multiple workers claim different rows atomically; no distributed lock, no duplicate work
- **Full jitter backoff** — retry delay is `random() * min(300, 2^attempts)` seconds; spreads retries across the window instead of thundering-herd on a recovering receiver
- **Dead letters** — after 8 attempts, or any permanent 4xx that is not 408 or 429, the delivery moves to `status = 'dead'` and stops retrying; visible at `GET /dead-letters`
- **HMAC-SHA256** — the worker serialises the body once, signs that exact byte string, and sends that same string; the receiver verifies the raw buffer before parsing JSON, so re-encoding cannot silently break verification
- **60-second lease + reclamation** — when a worker claims a delivery it sets `locked_until = now() + 60s`; if that worker dies before marking the row delivered, the lease expires and another worker reclaims the row and re-posts it; delivery is at-least-once and the receiver deduplicates on `webhook-id`

## Proof script

```bash
bash scripts/proof.sh
```

Runs nineteen checks automatically:

1. **Outage** — posts 5 events while the receiver is stopped; asserts none are delivered
2. **Recovery** — restarts the receiver; polls until all 5 are delivered
3. **Poison** — sets the receiver to return 500; posts 1 event; waits for `status = 'dead'` at `attempts = 8`
4. **Visibility** — calls `GET /dead-letters`; asserts the poison delivery appears
5. **Reclamation** — forces a delivery to `in_flight` with an expired lease; asserts another worker picks it back up and delivers it
6. **Lifecycle** — a paused endpoint gets no delivery, a resumed one does; deleting it returns 409, deleting an unused one succeeds
7. **Delivery log** — pages through `GET /deliveries` two rows at a time; asserts no duplicates and no gaps
8. **Replay** — replays a dead delivery, singly and in bulk; asserts the receiver gets the same `webhook-id` again
9. **API keys** — an issued key works, a revoked one gets 401, others keep working, no plaintext is listed or stored (needs `API_KEY`)
10. **Tenant isolation** — one tenant's event never reaches another's endpoint, and another tenant's key sees and changes nothing (needs `API_KEY`)
11. **Secret rotation** — the new secret verifies, the old one verifies only until it expires (needs `API_KEY`)
12. **Rate limit** — 20 events to an endpoint limited to 2 per second: never more than 3 in a second, all delivered on their first attempt (needs `API_KEY`)
13. **Unit tests** — runs `npm test`
14. **Metrics** — the event counter rises and the queue age is a number
15. **Alert** — with the worker stopped, `watch.sh` alerts; restarting it drains the queue
16. **Backup** — takes a dump, restores it into a scratch database, and the counts match
17. **Graceful deploy** — a slow delivery survives a worker stop and a deploy, sent exactly once
18. **Accounts** — sign-in works, a user sees only their own project, and signing out or being removed ends access (needs `API_KEY`)
19. **Web app** — the sign-in page loads and protected pages redirect to it

## Unit tests

```bash
npm ci && npm test
```

Covers the signature, the backoff range, which responses are retried, and lease reclaim. The reclaim test needs `DATABASE_URL` pointing at a throwaway Postgres (it works in its own schema) and is skipped without it.

## Load test

```bash
npx tsx scripts/loadtest.ts 50
```

Fires N events with `Promise.all`, polls `GET /metrics` until all are delivered, then prints elapsed time and throughput. Change 50 to any N.

To reproduce the numbers below (2 active endpoints → 2000 deliveries), register both endpoints first:

```bash
curl -X POST localhost:8080/endpoints \
  -H 'content-type: application/json' \
  -d '{"url":"http://receiver:9090/sink","secret":"whsec_local"}'
curl -X POST localhost:8080/endpoints \
  -H 'content-type: application/json' \
  -d '{"url":"http://receiver:9090/sink","secret":"whsec_local"}'
npx tsx scripts/loadtest.ts 1000
```

**Machine:** Windows 11, WSL2, Docker Desktop — single laptop against a local receiver, not a benchmark.  
**Date:** 2026-12-19  
**N:** 1000 events, 2 active endpoints (2000 deliveries total)

Client POST rate (measured once on one laptop):

| events | send_window_s | events_per_s |
|--------|---------------|--------------|
| 1000 | 2.15 | 464 |

Per-attempt latency (HTTP POST to receiver):

```sql
select count(*) as attempts,
  percentile_cont(0.5) within group (order by duration_ms) as p50_ms,
  percentile_cont(0.95) within group (order by duration_ms) as p95_ms,
  max(duration_ms) as max_ms
from delivery_attempts a
join deliveries d on d.id = a.delivery_id
join events e on e.id = d.event_id
where e.type = 'loadtest';
```

| attempts | p50_ms | p95_ms | max_ms |
|----------|--------|--------|--------|
| 2000 | 3 | 16 | 111 |

End-to-end latency (event ingested → delivery confirmed):

```sql
select count(*) as delivered,
  round(percentile_cont(0.5) within group (
    order by extract(epoch from (d.delivered_at - e.created_at)) * 1000
  )) as p50_ms,
  round(percentile_cont(0.95) within group (
    order by extract(epoch from (d.delivered_at - e.created_at)) * 1000
  )) as p95_ms
from deliveries d
join events e on e.id = d.event_id
where e.type = 'loadtest' and d.status = 'delivered';
```

| delivered | p50_ms | p95_ms |
|-----------|--------|--------|
| 2000 | 1338 | 2054 |

The per-attempt p50 of 3 ms is the HTTP round-trip to the local receiver. The end-to-end p50 of 1338 ms includes the worker poll interval (250 ms sleep when the queue is empty) and the time rows spend waiting to be claimed — that is the number a customer would feel, not the HTTP time alone.

## Limitations

- **One machine** — one API, one worker and one database; if the box is down, HookGrid is down
- **Isolation is in the queries** — `WHERE tenant_id`, not Postgres row-level security
- **At-least-once** — a worker crash after the receiver responds but before the status commit causes a duplicate POST; the receiver should deduplicate on `webhook-id`
- **No ordered delivery** — two events to the same endpoint can arrive in either order; a retry can arrive after a later event
- **Plain HTTP** — traffic is unencrypted on the Docker network; no TLS
- **No backpressure** — `POST /events` accepts events as fast as Postgres takes inserts
