import Fastify from 'fastify';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const app = Fastify();

app.addHook('onRequest', async (req, reply) => {
  if (req.headers.authorization !== 'Bearer dev_key')
    reply.code(401).send({ error: 'unauthorized' });
});

app.post('/v1/events', async (req, reply) => {
  const { type, data } = req.body as any;
  const idemKey = req.headers['idempotency-key'] as string;

  const client = await pool.connect();
  try {
    await client.query('begin');
    const ev = await client.query(
      `insert into events (type, payload, idempotency_key)
       values ($1, $2, $3)
       on conflict (idempotency_key) do nothing
       returning id`,
      [type, data, idemKey]);

    if (ev.rowCount === 0) {
      await client.query('rollback');
      const existing = await pool.query(
        'select id from events where idempotency_key = $1', [idemKey]);
      return reply.code(202).send({ id: existing.rows[0].id });
    }

    await client.query(
      `insert into deliveries (event_id, endpoint_id)
       select $1, id from endpoints where active`,
      [ev.rows[0].id]);

    await client.query('commit');
    return reply.code(202).send({ id: ev.rows[0].id });
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
});

app.listen({ port: 8080, host: '0.0.0.0' });