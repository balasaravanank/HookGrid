import { randomBytes } from 'crypto';
import Fastify from 'fastify';
import { pool } from './db.js';
import { requireAdmin, requireKeyManager, requireOperator, requireKey, newKey, hashKey, DEFAULT_TENANT } from './auth.js';
import { assertPublicUrl } from './url-guard.js';
import { rateLimit } from './ratelimit.js';
import { metrics } from './metrics.js';
import { userRoutes } from './users.js';

// trustProxy: req.ip becomes the real caller IP via cloudflared X-Forwarded-For
// safe only while port is published on 127.0.0.1; if ever bound to 0.0.0.0 this header is spoofable
const app = Fastify({ trustProxy: true });

userRoutes(app);

app.get('/health',async(_req,reply) => {
  try{
    await pool.query('select 1');
    return { ok: true,db: true};
  }catch{
    return reply.code(503).send({ok:false,db:false});
  }
});

// register a webhook endpoint
app.post('/endpoints', { preHandler: requireOperator }, async (req, reply) => {
  const { url, secret } = req.body as any;
  if (!url || !secret) return reply.code(400).send({ error: 'url and secret required' });
  try { await assertPublicUrl(url); } catch { return reply.code(400).send({ error: 'endpoint_url_not_allowed' }); }
  const { rows: active } = await pool.query(
    `select count(*) from endpoints where active and tenant_id = $1`, [req.tenantId]
  );
  if (parseInt(active[0].count) >= 5) return reply.code(409).send({ error: 'endpoint_limit_reached' });
  const { rows } = await pool.query(
    `with ep as (
       insert into endpoints (url, secret, tenant_id) values ($1, $2, $3) returning id, url, active
     ), s as (
       insert into endpoint_secrets (endpoint_id, secret) select id, $2 from ep
     )
     select * from ep`,
    [url, secret, req.tenantId]
  );
  return reply.code(201).send(rows[0]);
});

app.get('/endpoints', { preHandler: requireOperator }, async req => {
  // never return secret
  const { rows } = await pool.query(
    `select id, url, active, created_at from endpoints where tenant_id = $1 order by created_at`,
    [req.tenantId]
  );
  return rows;
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.get('/endpoints/:id', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
  const { rows } = await pool.query(
    `select id, url, active, rate_limit_per_sec, created_at from endpoints where id = $1 and tenant_id = $2`, [id, req.tenantId]
  );
  if (!rows.length) return reply.code(404).send({ error: 'not_found' });
  const stats = await pool.query(
    `select status, count(*)::int as n, max(delivered_at) as last
     from deliveries where endpoint_id = $1 group by status`, [id]
  );
  const deliveries = { pending: 0, in_flight: 0, delivered: 0, dead: 0 } as Record<string, number>;
  for (const r of stats.rows) deliveries[r.status] = r.n;
  const last_delivery_at = stats.rows.find(r => r.status === 'delivered')?.last ?? null;
  return { ...rows[0], deliveries, last_delivery_at };
});

app.patch('/endpoints/:id', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
  const { url, secret, active, rate_limit_per_sec: rate } = (req.body ?? {}) as any;
  if (url === undefined && secret === undefined && active === undefined && rate === undefined)
    return reply.code(400).send({ error: 'nothing_to_update' });
  if ((url !== undefined && (typeof url !== 'string' || !url))
      || (secret !== undefined && (typeof secret !== 'string' || !secret))
      || (active !== undefined && typeof active !== 'boolean')
      || (rate !== undefined && !(Number.isInteger(rate) && rate >= 0 && rate <= 1000)))
    return reply.code(400).send({ error: 'invalid_field' });
  if (url !== undefined) {
    try { await assertPublicUrl(url); } catch { return reply.code(400).send({ error: 'endpoint_url_not_allowed' }); }
  }
  if (active === true) {
    const { rows } = await pool.query(
      `select count(*) from endpoints where active and id <> $1 and tenant_id = $2`, [id, req.tenantId]
    );
    if (parseInt(rows[0].count) >= 5) return reply.code(409).send({ error: 'endpoint_limit_reached' });
  }
  const { rows } = await pool.query(
    `update endpoints set url = coalesce($2, url), secret = coalesce($3, secret),
       active = coalesce($4, active), rate_limit_per_sec = coalesce($6, rate_limit_per_sec)
     where id = $1 and tenant_id = $5
     returning id, url, active, rate_limit_per_sec, created_at`,
    [id, url ?? null, secret ?? null, active ?? null, req.tenantId, rate ?? null]
  );
  if (!rows.length) return reply.code(404).send({ error: 'not_found' });
  if (secret !== undefined) {
    await pool.query(
      `with old as (
         update endpoint_secrets set retired_at = now()
         where endpoint_id = $1 and (retired_at is null or retired_at > now())
       )
       insert into endpoint_secrets (endpoint_id, secret) values ($1, $2)`,
      [id, secret]
    );
  }
  return rows[0];
});

app.post('/endpoints/:id/rotate-secret', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  // one statement: the old secret never retires without the new one existing
  const { rowCount } = await pool.query(
    `with ep as (
       update endpoints set secret = $3 where id = $1 and tenant_id = $2 returning id
     ), old as (
       update endpoint_secrets set retired_at = now() + interval '24 hours'
       where endpoint_id in (select id from ep) and retired_at is null
     )
     insert into endpoint_secrets (endpoint_id, secret) select id, $3 from ep`,
    [id, req.tenantId, secret]
  );
  if (!rowCount) return reply.code(404).send({ error: 'not_found' });
  return reply.code(201).send({ secret }); // the only time it is shown
});

app.delete('/endpoints/:id', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
  const client = await pool.connect();
  try {
    await client.query('begin');
    // lock first: an in-flight POST /events must commit before we count, or the cascade erases its row
    const ep = await client.query(`select 1 from endpoints where id = $1 and tenant_id = $2 for update`, [id, req.tenantId]);
    if (!ep.rowCount) {
      await client.query('rollback');
      return reply.code(404).send({ error: 'not_found' });
    }
    const { rows } = await client.query(
      `select count(*)::int as n from deliveries where endpoint_id = $1`, [id]
    );
    if (rows[0].n > 0) {
      await client.query('rollback');
      return reply.code(409).send({ error: 'endpoint_has_deliveries', deliveries: rows[0].n });
    }
    await client.query(`delete from endpoints where id = $1`, [id]);
    await client.query('commit');
    return reply.code(204).send();
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
});

// accept an event and schedule deliveries — the outbox
app.post('/events', { preHandler: [requireKey, rateLimit] }, async (req, reply) => {
  const idemKey = req.headers['idempotency-key'] as string | undefined;
  if (!idemKey) return reply.code(400).send({ error: 'missing_idempotency_key' });

  const body = req.body as any;
  if (!body?.type || typeof body.type !== 'string')
    return reply.code(400).send({ error: 'missing_type' });
  if (!body?.data || typeof body.data !== 'object' || Array.isArray(body.data))
    return reply.code(400).send({ error: 'invalid_data' });

  const client = await pool.connect();
  try {
    await client.query('begin');

    let eventId: string;
    let deliveries: number;

    try {
      const ev = await client.query(
        `insert into events (idempotency_key, type, payload, tenant_id) values ($1, $2, $3, $4) returning id`,
        [idemKey, body.type, body.data, req.tenantId]
      );
      eventId = ev.rows[0].id;

      // fan out to every active endpoint in the same transaction
      const del = await client.query(
        `insert into deliveries (event_id, endpoint_id)
         select $1, id from endpoints where active and tenant_id = $2`,
        [eventId, req.tenantId]
      );
      deliveries = del.rowCount ?? 0;
      await client.query('commit');

    } catch (err: any) {
      await client.query('rollback');
      if (err.code !== '23505') throw err; // only swallow unique violations

      // idempotent replay: return the original event's data
      const existing = await pool.query(
        `select id from events where idempotency_key = $1 and tenant_id = $2`, [idemKey, req.tenantId]
      );
      eventId = existing.rows[0].id;
      const count = await pool.query(
        `select count(*) from deliveries where event_id = $1`, [eventId]
      );
      deliveries = parseInt(count.rows[0].count);
    }

    return reply.code(202).send({ event_id: eventId, deliveries });
  } finally {
    client.release();
  }
});

// deliveries carry no tenant of their own: they belong to their endpoint's
const owned = (n: number) => `endpoint_id in (select id from endpoints where tenant_id = $${n})`;

const STATUSES = ['pending', 'in_flight', 'delivered', 'dead'];
// Postgres text form, kept as text because a JS Date drops the microseconds the keyset needs
const PG_TS = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?\+\d\d(:\d\d)?$/;

app.get('/deliveries', { preHandler: requireOperator }, async (req, reply) => {
  const { status, endpoint_id, event_id, since, limit, cursor } = req.query as Record<string, unknown>;
  const bad = (field: string) => reply.code(400).send({ error: 'invalid_query', field });

  const where: string[] = [];
  const args: unknown[] = [];
  const arg = (v: unknown) => `$${args.push(v)}`;
  where.push(owned(args.push(req.tenantId)));

  if (status !== undefined) {
    if (typeof status !== 'string' || !STATUSES.includes(status)) return bad('status');
    where.push(`status = ${arg(status)}`);
  }
  for (const [name, v] of Object.entries({ endpoint_id, event_id })) {
    if (v === undefined) continue;
    if (typeof v !== 'string' || !UUID.test(v)) return bad(name);
    where.push(`${name} = ${arg(v)}`);
  }
  if (since !== undefined) {
    if (typeof since !== 'string' || Number.isNaN(Date.parse(since))) return bad('since');
    where.push(`created_at >= ${arg(new Date(since).toISOString())}`);
  }
  const size = limit === undefined ? 50 : Math.min(Number(limit), 100);
  if (!Number.isInteger(size) || size < 1) return bad('limit');
  if (cursor !== undefined) {
    const [ts, id] = Buffer.from(String(cursor), 'base64url').toString().split('|');
    if (!PG_TS.test(ts) || !UUID.test(id ?? '')) return bad('cursor');
    where.push(`(created_at, id) < (${arg(ts)}::timestamptz, ${arg(id)}::uuid)`);
  }

  // one extra row tells us whether another page exists
  const { rows } = await pool.query(
    `select id, event_id, endpoint_id, status, attempts, last_error,
            next_attempt_at, delivered_at, created_at, created_at::text as cursor_ts
     from deliveries where ${where.join(' and ')}
     order by created_at desc, id desc limit ${arg(size + 1)}`,
    args
  );
  const page = rows.slice(0, size);
  const last = page[page.length - 1];
  const next_cursor = rows.length > size
    ? Buffer.from(`${last.cursor_ts}|${last.id}`).toString('base64url')
    : null;
  return { items: page.map(({ cursor_ts, ...item }) => item), next_cursor };
});

app.get('/deliveries/:id/attempts', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
  const found = await pool.query(`select 1 from deliveries where id = $1 and ${owned(2)}`, [id, req.tenantId]);
  if (!found.rowCount) return reply.code(404).send({ error: 'not_found' });
  const { rows } = await pool.query(
    `select attempt_no, status_code, error, duration_ms, created_at
     from delivery_attempts where delivery_id = $1 order by id`, [id] // attempt_no restarts after a replay
  );
  return rows;
});

// same row, so the receiver sees the same webhook-id and can dedupe
const REPLAY = `update deliveries set status = 'pending', next_attempt_at = now(), attempts = 0,
  last_error = null, locked_until = null, replay_count = replay_count + 1, updated_at = now()`;

app.post('/deliveries/:id/replay', { preHandler: requireOperator }, async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
  const { rows } = await pool.query(
    `${REPLAY} where id = $1 and ${owned(2)} and status = 'dead' returning id, status, replay_count`,
    [id, req.tenantId]
  );
  if (rows.length) return reply.code(202).send(rows[0]);
  const found = await pool.query(`select status from deliveries where id = $1 and ${owned(2)}`, [id, req.tenantId]);
  if (!found.rowCount) return reply.code(404).send({ error: 'not_found' });
  return reply.code(409).send({ error: 'not_dead', status: found.rows[0].status });
});

app.post('/dead-letters/replay', { preHandler: requireOperator }, async (req, reply) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  // a misspelled filter must not turn into "replay everything"
  if (typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(k => k !== 'endpoint_id' && k !== 'since'))
    return reply.code(400).send({ error: 'invalid_body' });
  const { endpoint_id, since } = body;

  const where = [`status = 'dead'`, owned(1)];
  const args: unknown[] = [req.tenantId];
  if (endpoint_id !== undefined) {
    if (typeof endpoint_id !== 'string' || !UUID.test(endpoint_id))
      return reply.code(400).send({ error: 'invalid_body' });
    where.push(`endpoint_id = $${args.push(endpoint_id)}`);
  }
  if (since !== undefined) {
    if (typeof since !== 'string' || Number.isNaN(Date.parse(since)))
      return reply.code(400).send({ error: 'invalid_body' });
    where.push(`updated_at >= $${args.push(new Date(since).toISOString())}`);
  }
  if (args.length === 1) {
    const { rows } = await pool.query(
      `select count(*)::int as n from deliveries where ${where.join(' and ')}`, args
    );
    if (rows[0].n > 500)
      return reply.code(409).send({ error: 'too_many_to_replay_unfiltered', dead: rows[0].n });
  }
  const { rowCount } = await pool.query(`${REPLAY} where ${where.join(' and ')}`, args);
  return reply.code(202).send({ replayed: rowCount });
});

app.get('/dead-letters', { preHandler: requireOperator }, async req => {
  const { rows } = await pool.query(`
    select d.id as delivery_id, d.event_id, e.type as event_type,
           ep.url as endpoint_url, d.attempts, d.replay_count, d.last_error, d.updated_at
    from deliveries d
    join events e on e.id = d.event_id
    join endpoints ep on ep.id = d.endpoint_id
    where d.status = 'dead' and ep.tenant_id = $1
    order by d.updated_at desc
    limit 100
  `, [req.tenantId]);
  return rows;
});

app.post('/tenants', { preHandler: requireAdmin }, async (req, reply) => {
  const { name } = (req.body ?? {}) as any;
  if (typeof name !== 'string' || !name || name.length > 100)
    return reply.code(400).send({ error: 'name required' });
  const { rows } = await pool.query(
    `insert into tenants (name) values ($1) returning id, name, created_at`, [name]
  );
  return reply.code(201).send(rows[0]);
});

app.get('/tenants', { preHandler: requireAdmin }, async () => {
  const { rows } = await pool.query(`select id, name, created_at from tenants order by created_at`);
  return rows;
});

app.post('/keys', { preHandler: requireKeyManager }, async (req, reply) => {
  const body = (req.body ?? {}) as any;
  const name = body.name;
  const tenant_id = req.isOperator ? body.tenant_id ?? DEFAULT_TENANT : req.tenantId;
  if (typeof name !== 'string' || !name || name.length > 100)
    return reply.code(400).send({ error: 'name required' });
  const tenant = typeof tenant_id === 'string' && UUID.test(tenant_id)
    && (await pool.query(`select 1 from tenants where id = $1`, [tenant_id])).rowCount;
  if (!tenant) return reply.code(400).send({ error: 'unknown_tenant' });
  const key = newKey();
  const { rows } = await pool.query(
    `insert into api_keys (name, key_hash, prefix, tenant_id) values ($1, $2, $3, $4)
     returning id, tenant_id, name, prefix, created_at`,
    [name, hashKey(key), key.slice(0, 12), tenant_id]
  );
  return reply.code(201).send({ ...rows[0], key }); // the only time the key is shown
});

app.get('/keys', { preHandler: requireKeyManager }, async req => {
  const { rows } = await pool.query(
    `select id, tenant_id, name, prefix, created_at, last_used_at, revoked_at from api_keys where $1::boolean or tenant_id = $2 order by created_at`,
    [!!req.isOperator, req.tenantId]
  );
  return rows;
});

app.delete('/keys/:id', { preHandler: requireKeyManager }, async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!UUID.test(id)) return reply.code(404).send({ error: 'not_found' });
  const { rowCount } = await pool.query(
    `update api_keys set revoked_at = coalesce(revoked_at, now()) where id = $1 and ($2::boolean or tenant_id = $3)`,
    [id, !!req.isOperator, req.tenantId]
  );
  if (!rowCount) return reply.code(404).send({ error: 'not_found' });
  return reply.code(204).send();
});

app.get('/metrics', { preHandler: requireAdmin }, async (_req, reply) => {
  reply.type('text/plain; version=0.0.4');
  return metrics(pool);
});

// let requests in flight finish before a deploy replaces this process
process.once('SIGTERM', async () => {
  await app.close();
  await pool.end();
  process.exit(0);
});

app.listen({ port: 8080, host: '::' });