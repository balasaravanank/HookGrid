alter table endpoints add column if not exists rate_limit_per_sec int not null default 0; -- 0 = unlimited
