create table if not exists events (
  id              uuid        primary key default gen_random_uuid(),
  idempotency_key text        not null unique,
  type            text        not null,
  payload         jsonb       not null,
  created_at      timestamptz not null default now()
);

create table if not exists endpoints (
  id         uuid    primary key default gen_random_uuid(),
  url        text    not null,
  secret     text    not null,
  active     boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists deliveries (
  id              uuid        primary key default gen_random_uuid(),
  event_id        uuid        not null references events(id) on delete cascade,
  endpoint_id     uuid        not null references endpoints(id) on delete cascade,
  status          text        not null default 'pending'
                              check (status in ('pending','in_flight','delivered','dead')),
  attempts        int         not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until    timestamptz,
  last_error      text,
  delivered_at    timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (event_id, endpoint_id)
);

create table if not exists delivery_attempts (
  id          bigserial   primary key,
  delivery_id uuid        not null references deliveries(id) on delete cascade,
  attempt_no  int         not null,
  status_code int,
  error       text,
  duration_ms int,
  created_at  timestamptz not null default now()
);

create index if not exists deliveries_pending_idx
  on deliveries (next_attempt_at) where status = 'pending';

create index if not exists delivery_attempts_delivery_id_idx
  on delivery_attempts (delivery_id);
