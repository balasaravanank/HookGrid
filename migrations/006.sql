create table if not exists tenants (
  id         uuid        primary key default gen_random_uuid(),
  name       text        not null,
  created_at timestamptz not null default now()
);
insert into tenants (id, name) values ('00000000-0000-0000-0000-000000000001', 'default')
  on conflict (id) do nothing;

-- add with a default to backfill old rows, then drop it so a forgotten tenant_id fails loudly
alter table endpoints add column if not exists tenant_id uuid not null
  default '00000000-0000-0000-0000-000000000001' references tenants(id);
alter table endpoints alter column tenant_id drop default;
alter table events add column if not exists tenant_id uuid not null
  default '00000000-0000-0000-0000-000000000001' references tenants(id);
alter table events alter column tenant_id drop default;
alter table api_keys add column if not exists tenant_id uuid not null
  default '00000000-0000-0000-0000-000000000001' references tenants(id);
alter table api_keys alter column tenant_id drop default;

-- idempotency keys are per tenant, or one tenant's key would return another's event
alter table events drop constraint if exists events_idempotency_key_key;
create unique index if not exists events_tenant_idem_idx on events (tenant_id, idempotency_key);

create index if not exists endpoints_tenant_idx on endpoints (tenant_id, created_at desc);
create index if not exists events_tenant_idx on events (tenant_id, created_at desc);
create index if not exists api_keys_tenant_idx on api_keys (tenant_id, created_at desc);
