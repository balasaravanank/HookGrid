import type pg from 'pg';

// short transaction: lock rows, update status, commit, release
export async function claim(pool: pg.Pool) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query(`
      with claimed as (
        select id from deliveries
        where (
          (status = 'pending' and next_attempt_at <= now() and (locked_until is null or locked_until < now()))
          or (status = 'in_flight' and locked_until < now())
        )
        order by next_attempt_at
        limit 10
        for update skip locked
      )
      update deliveries d
        set status = 'in_flight',
            locked_until = now() + interval '60 seconds',
            attempts = attempts + 1,
            updated_at = now()
      from claimed c
      where d.id = c.id
      returning d.*
    `);
    await client.query('commit');
    return rows;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release(); // released before any HTTP call
  }
}
