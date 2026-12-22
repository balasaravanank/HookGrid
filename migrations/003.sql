-- keyset pagination for GET /deliveries
create index if not exists deliveries_created_idx
  on deliveries (created_at desc, id desc);
create index if not exists deliveries_endpoint_created_idx
  on deliveries (endpoint_id, created_at desc, id desc);
create index if not exists deliveries_status_created_idx
  on deliveries (status, created_at desc, id desc);
