# HookGrid

Webhook delivery service. POST an event → fan out to all registered endpoints → retry with backoff → sign every delivery with HMAC-SHA256.

## Stack

- **Fastify** — HTTP API and test receiver
- **Postgres** — outbox, delivery queue, dead letters (no broker)
- **tsx** — runs TypeScript directly, no build step
- **Docker Compose** — five services: db, migrate, api, worker, receiver

## Getting started

```bash
docker compose up -d --build
```

The `migrate` service applies every file in `migrations/` in filename order and exits. The `api` and `worker` wait for it before starting. No manual psql step.

Check it is up:

```bash
curl localhost:8080/health
```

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
| POST | `/events` | Ingest an event and schedule deliveries |
| GET | `/dead-letters` | Deliveries that exhausted all retry attempts |
| GET | `/metrics` | Prometheus text: delivery counts by status, total events |

### POST /events

Headers:
- `Idempotency-Key: <string>` — required; same key always returns the same event_id
- `Content-Type: application/json`

Body: `{"type":"<string>","data":{...}}`

Response 202: `{"event_id":"<uuid>","deliveries":<n>}`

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

## Proof script

```bash
bash scripts/proof.sh
```

Runs four checks automatically:

1. **Outage** — posts 5 events while the receiver is stopped; asserts none are delivered
2. **Recovery** — restarts the receiver; polls until all 5 are delivered
3. **Poison** — sets the receiver to return 500; posts 1 event; waits for `status = 'dead'` at `attempts = 8`
4. **Visibility** — calls `GET /dead-letters`; asserts the poison delivery appears

## Load test

```bash
npx tsx scripts/loadtest.ts 50
```

Fires N events with `Promise.all`, polls `GET /metrics` until all are delivered, then prints elapsed time and throughput. Change 50 to any N.

## Limitations

- **No auth** — every route is open; single-tenant by deployment, not by design
- **At-least-once** — a worker crash after the receiver responds but before the status commit causes a duplicate POST; the receiver should deduplicate on `webhook-id`
- **No ordered delivery** — two events to the same endpoint can arrive in either order; a retry can arrive after a later event
- **Plain HTTP** — traffic is unencrypted on the Docker network; no TLS
- **No backpressure** — `POST /events` accepts events as fast as Postgres takes inserts
