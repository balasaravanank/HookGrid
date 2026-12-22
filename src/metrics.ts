import type pg from 'pg';

const BUCKETS = [0.01, 0.05, 0.1, 0.5, 1, 5, 10];
const STATUSES = ['pending', 'in_flight', 'delivered', 'dead'];

// read from Postgres because the worker, which makes the attempts, is another process
// shortcut: scans delivery_attempts on every scrape; keep running totals if scrapes get slow
export async function metrics(pool: pg.Pool): Promise<string> {
  const [del, ev, att, age] = await Promise.all([
    pool.query(`select status, count(*)::int as n from deliveries group by status`),
    pool.query(`select count(*)::int as n from events`),
    pool.query(`
      select count(*) filter (where status_code between 200 and 299)::int as success,
             count(*) filter (where status_code not between 200 and 299)::int as http_error,
             count(*) filter (where status_code is null)::int as network_error,
             coalesce(sum(duration_ms), 0)::float / 1000 as sum,
             count(duration_ms)::int as count,
             ${BUCKETS.map((b, i) => `count(*) filter (where duration_ms <= ${b * 1000})::int as b${i}`).join(', ')}
      from delivery_attempts`),
    pool.query(`
      select greatest(coalesce(extract(epoch from now() - min(next_attempt_at)), 0), 0)::float as s
      from deliveries where status = 'pending'`),
  ]);
  const n = (status: string) => del.rows.find(r => r.status === status)?.n ?? 0;
  const a = att.rows[0];
  return [
    '# HELP hookgrid_events_total Total events ingested',
    '# TYPE hookgrid_events_total counter',
    `hookgrid_events_total ${ev.rows[0].n}`,
    '# HELP hookgrid_deliveries_total Deliveries that finished, by outcome',
    '# TYPE hookgrid_deliveries_total counter',
    ...['delivered', 'dead'].map(s => `hookgrid_deliveries_total{status="${s}"} ${n(s)}`),
    '# HELP hookgrid_queue_depth Deliveries in each status now',
    '# TYPE hookgrid_queue_depth gauge',
    ...STATUSES.map(s => `hookgrid_queue_depth{status="${s}"} ${n(s)}`),
    '# HELP hookgrid_oldest_pending_seconds How overdue the oldest pending delivery is',
    '# TYPE hookgrid_oldest_pending_seconds gauge',
    `hookgrid_oldest_pending_seconds ${age.rows[0].s}`,
    '# HELP hookgrid_attempts_total HTTP attempts by result',
    '# TYPE hookgrid_attempts_total counter',
    ...['success', 'http_error', 'network_error'].map(r => `hookgrid_attempts_total{result="${r}"} ${a[r]}`),
    '# HELP hookgrid_attempt_duration_seconds How long each attempt took',
    '# TYPE hookgrid_attempt_duration_seconds histogram',
    ...BUCKETS.map((b, i) => `hookgrid_attempt_duration_seconds_bucket{le="${b}"} ${a[`b${i}`]}`),
    `hookgrid_attempt_duration_seconds_bucket{le="+Inf"} ${a.count}`,
    `hookgrid_attempt_duration_seconds_sum ${a.sum}`,
    `hookgrid_attempt_duration_seconds_count ${a.count}`,
  ].join('\n') + '\n';
}
