import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function run() {
  while (true) {
    const claimed = await pool.query(
      `update deliveries d
        set locked_until = now() + interval '60 seconds',
            attempt_count = attempt_count + 1
        from endpoints e
        where e.id = d.endpoint_id
        and d.id = (
            select d2.id from deliveries d2
            where d2.status = 'pending'
                and d2.next_attempt_at <= now()
            order by d2.next_attempt_at
            for update skip locked
            limit 1)
        returning d.*, e.url`);

    if (claimed.rowCount === 0) {
      await sleep(1000);
      continue;
    }

    const job = claimed.rows[0];
    console.log('claimed delivery', job.id);

    const start = Date.now();
    let statusCode: number | null = null;
    let error: string | null = null;

    try {
      const res = await fetch(job.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: job.event_id }),
        signal: AbortSignal.timeout(10_000),
      });
      statusCode = res.status;
    } catch (err: any) {
      error = err.message;
    }

    const duration = Date.now() - start;
    const success = statusCode && statusCode < 300;

    await pool.query(
      `insert into attempts (delivery_id, attempt_no, status_code, duration_ms, error, status)
       values ($1, $2, $3, $4, $5, $6)`,
      [job.id, job.attempt_count, statusCode, duration, error, success ? 'success' : 'failed']);

    await pool.query(
      `update deliveries set
         status = $1,
         next_attempt_at = case when $2::boolean then next_attempt_at
           else now() + (interval '10 seconds' * attempt_count) end
       where id = $3`,
      [success ? 'delivered' : 'pending', success, job.id]);

    console.log('delivery', job.id, success ? 'delivered' : 'failed', statusCode ?? error);
  }
}

run().catch(console.error);