create index if not exists deliveries_in_flight_idx on deliveries (locked_until) where status = 'in_flight';
