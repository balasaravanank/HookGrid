create table if not exists events (
  id              bigserial primary key,
  type            text        not null,
  payload         jsonb       not null,
  idempotency_key text        unique,
  created_at      timestamptz not null default now()
);

create table if not exists endpoints (
  id         bigserial primary key,
  url        text        not null,
  secret     text        not null,
  active     boolean     not null default true,
  created_at timestamptz not null default now()
);

create table if not exists deliveries (
  id              bigserial primary key,
  event_id        bigint      not null references events(id),
  endpoint_id     bigint      not null references endpoints(id),
  status          text        not null default 'pending',
  attempt_count   int         not null default 0,
  next_attempt_at timestamptz not null default now(),
  locked_until    timestamptz,
  created_at      timestamptz not null default now(),
  constraint deliveries_event_endpoint_key unique (event_id, endpoint_id)
);

create table if not exists attempts (
  id          bigserial primary key,
  delivery_id bigint      not null references deliveries(id),
  attempt_no  int         not null,
  status_code int,
  duration_ms int,
  error       text,
  status      text        not null,
  created_at  timestamptz not null default now()
);