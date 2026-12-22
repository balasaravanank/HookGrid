alter table deliveries add column if not exists replay_count int not null default 0;
