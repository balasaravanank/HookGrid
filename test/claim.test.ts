import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import pg from 'pg';
import { claim } from '../src/claim.js';

const url = process.env.DATABASE_URL;

test('claim reclaims an expired lease and leaves a fresh one', { skip: !url && 'DATABASE_URL not set' }, async () => {
  // a scratch schema, so no real rows are ever claimed
  const schema = `test_${process.pid}`;
  const admin = new pg.Pool({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await admin.query(`create schema ${schema}`);
    for (const file of readdirSync('migrations').sort())
      await pool.query(readFileSync(`migrations/${file}`, 'utf8'));

    await pool.query(`
      with t as (select '00000000-0000-0000-0000-000000000001'::uuid as id),
      ev as (insert into events (idempotency_key, type, payload, tenant_id)
             select k, 'x', '{}', t.id from t, unnest(array['expired', 'fresh']) k
             returning id, idempotency_key),
      ep as (insert into endpoints (url, secret, tenant_id) select 'http://x', 's', id from t returning id)
      insert into deliveries (event_id, endpoint_id, status, locked_until, last_error)
      select ev.id, ep.id, 'in_flight',
             now() + case ev.idempotency_key when 'expired' then interval '-1 minute' else interval '1 minute' end,
             ev.idempotency_key
      from ev, ep`);

    const claimed = await claim(pool);
    assert.deepStrictEqual(claimed.map(d => d.last_error), ['expired']);
  } finally {
    await pool.end();
    await admin.query(`drop schema if exists ${schema} cascade`);
    await admin.end();
  }
});
