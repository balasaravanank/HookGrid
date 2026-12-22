create table if not exists users (
  id            uuid        primary key default gen_random_uuid(),
  email         text        not null unique,
  password_hash text        not null,
  is_admin      boolean     not null default false,
  tenant_id     uuid        not null references tenants(id),
  created_at    timestamptz not null default now()
);
create table if not exists sessions (
  token_hash text        primary key,
  user_id    uuid        not null references users(id) on delete cascade,
  expires_at timestamptz not null
);
create index if not exists sessions_user_idx on sessions (user_id);
