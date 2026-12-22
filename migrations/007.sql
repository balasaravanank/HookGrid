create table if not exists endpoint_secrets (
  id          bigserial   primary key,
  endpoint_id uuid        not null references endpoints(id) on delete cascade,
  secret      text        not null,
  created_at  timestamptz not null default now(),
  retired_at  timestamptz
);
create index if not exists endpoint_secrets_endpoint_idx on endpoint_secrets (endpoint_id);

insert into endpoint_secrets (endpoint_id, secret, created_at)
select id, secret, created_at from endpoints e
where not exists (select 1 from endpoint_secrets s where s.endpoint_id = e.id);
