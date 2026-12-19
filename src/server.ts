import Fastify from 'fastify';
import pg from 'pg';
import { requireAdmin, requireKey } from './auth.js';
import { assertPublicUrl } from './url-guard.js';
import { rateLimit } from './ratelimit.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
// trustProxy: req.ip becomes the real caller IP via cloudflared X-Forwarded-For
// safe only while port is published on 127.0.0.1; if ever bound to 0.0.0.0 this header is spoofable
const app = Fastify({ trustProxy: true });

app.get('/health',async(_req,reply) => {
  try{
    await pool.query('select 1');
    return { ok: true,db: true};
  }catch{
    return reply.code(503).send({ok:false,db:false});
  }
});

// register a webhook endpoint
app.post('/endpoints', { preHandler: requireAdmin }, async (req, reply) => {
  const { url, secret } = req.body as any;
  if (!url || !secret) return reply.code(400).send({ error: 'url and secret required' });
  try { await assertPublicUrl(url); } catch { return reply.code(400).send({ error: 'endpoint_url_not_allowed' }); }
  const { rows: active } = await pool.query(`select count(*) from endpoints where active`);
  if (parseInt(active[0].count) >= 5) return reply.code(409).send({ error: 'endpoint_limit_reached' });
  const { rows } = await pool.query(
    `insert into endpoints (url, secret) values ($1, $2) returning id, url, active`,
    [url, secret]
  );
  return reply.code(201).send(rows[0]);
});

app.get('/endpoints', { preHandler: requireAdmin }, async () => {
  // never return secret
  const { rows } = await pool.query(
    `select id, url, active, created_at from endpoints order by created_at`
  );
  return rows;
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
        `insert into events (idempotency_key, type, payload) values ($1, $2, $3) returning id`,
        [idemKey, body.type, body.data]
      );
      eventId = ev.rows[0].id;

      // fan out to every active endpoint in the same transaction
      const del = await client.query(
        `insert into deliveries (event_id, endpoint_id)
         select $1, id from endpoints where active`,
        [eventId]
      );
      deliveries = del.rowCount ?? 0;
      await client.query('commit');

    } catch (err: any) {
      await client.query('rollback');
      if (err.code !== '23505') throw err; // only swallow unique violations

      // idempotent replay: return the original event's data
      const existing = await pool.query(
        `select id from events where idempotency_key = $1`, [idemKey]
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

app.get('/dead-letters', { preHandler: requireAdmin }, async () => {
  const { rows } = await pool.query(`
    select d.id as delivery_id, d.event_id, e.type as event_type,
           ep.url as endpoint_url, d.attempts, d.last_error, d.updated_at
    from deliveries d
    join events e on e.id = d.event_id
    join endpoints ep on ep.id = d.endpoint_id
    where d.status = 'dead'
    order by d.updated_at desc
    limit 100
  `);
  return rows;
});

app.get('/metrics', async (_req, reply) => {
  const [del, ev] = await Promise.all([
    pool.query(`select status, count(*) as n from deliveries group by status`),
    pool.query(`select count(*) from events`),
  ]);
  const lines = [
    '# HELP hookgrid_deliveries_total Deliveries by status',
    '# TYPE hookgrid_deliveries_total gauge',
    ...del.rows.map((r: any) => `hookgrid_deliveries_total{status="${r.status}"} ${r.n}`),
    '# HELP hookgrid_events_total Total events ingested',
    '# TYPE hookgrid_events_total counter',
    `hookgrid_events_total ${ev.rows[0].count}`,
  ];
  reply.type('text/plain; version=0.0.4');
  return lines.join('\n') + '\n';
});

app.listen({ port: 8080, host: '::' });