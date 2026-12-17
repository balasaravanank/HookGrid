# HookGrid

A webhook delivery system built with TypeScript, Fastify, and Postgres.

## How it works

1. POST an event to `/v1/events`
2. The API writes the event and one delivery row per active endpoint in a single transaction
3. A worker picks up pending deliveries, POSTs to the endpoint URL, and records the attempt
4. Failed deliveries are retried with backoff

## Stack

- **Fastify** — HTTP server
- **Postgres** — queue and store (no broker needed)
- **tsx** — runs TypeScript directly, no build step
- **Docker Compose** — local dev and deployment

## Getting started

```bash
docker compose up -d
docker compose exec -T db psql -U app -d webhooks < migrations/001.sql
```

Seed an endpoint:

```bash
docker compose exec db psql -U app -d webhooks -c \
  "insert into endpoints (url, secret) values ('http://receiver:9000/hook', 'whsec_dev')"
```

Send an event:

```bash
curl -X POST http://localhost:8080/v1/events \
  -H 'authorization: Bearer dev_key' \
  -H 'content-type: application/json' \
  -H 'idempotency-key: demo-1' \
  -d '{"type":"student.shortlisted","data":{"student_id":42}}'
```

## Schema

| Table | Purpose |
|-------|---------|
| events | raw incoming events |
| endpoints | subscriber URLs |
| deliveries | one row per event+endpoint, tracks status |
| attempts | every delivery attempt with status code and duration |

## Key concepts

- **Idempotency key** — same key always returns the same event id, no duplicates
- **Outbox pattern** — event and deliveries written in one transaction, no silent loss
- **SKIP LOCKED** — multiple workers claim different rows safely
