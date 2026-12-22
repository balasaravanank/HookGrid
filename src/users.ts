import { randomBytes } from 'crypto';
import type { FastifyInstance } from 'fastify';
import { pool } from './db.js';
import { bearer, hashKey, requireAdmin, requireKeyManager, SESSION_PREFIX, DEFAULT_TENANT } from './auth.js';
import { hashPassword, verifyPassword } from './password.js';

const MIN_PASSWORD = 10;
const SESSION_DAYS = 7;

// shortcut: in memory, so a restart clears it; fine for one API process
let windowStart = 0;
let attempts = 0;
const failures = new Map<string, { n: number; until: number }>();

// every sign-in costs a scrypt, so cap them all, and lock one email after 5 bad passwords
function throttled(email: string): boolean {
  const now = Date.now();
  if (now - windowStart > 60_000) { windowStart = now; attempts = 0; }
  const f = failures.get(email);
  return ++attempts > 30 || (!!f && f.until > now && f.n >= 5);
}
function failed(email: string) {
  const now = Date.now();
  if (failures.size > 1000) failures.clear();
  const f = failures.get(email);
  failures.set(email, { n: f && f.until > now ? f.n + 1 : 1, until: now + 15 * 60_000 });
}

// compared against when the email is unknown, so both cases take as long
const DUMMY = hashPassword(randomBytes(16).toString('hex'));

export function userRoutes(app: FastifyInstance) {
  app.post('/auth/login', async (req, reply) => {
    const { email, password } = (req.body ?? {}) as any;
    if (typeof email !== 'string' || typeof password !== 'string' || password.length > 200)
      return reply.code(400).send({ error: 'email and password required' });
    const address = email.trim().toLowerCase();
    if (throttled(address)) return reply.code(429).send({ error: 'too_many_attempts' });

    const { rows } = await pool.query(`select id, password_hash from users where email = $1`, [address]);
    const ok = await verifyPassword(password, rows[0]?.password_hash ?? await DUMMY);
    if (!rows.length || !ok) {
      failed(address);
      return reply.code(401).send({ error: 'wrong_email_or_password' });
    }
    failures.delete(address);
    const token = SESSION_PREFIX + randomBytes(32).toString('base64url');
    await pool.query(`delete from sessions where expires_at < now()`);
    await pool.query(
      `insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))`,
      [hashKey(token), rows[0].id, SESSION_DAYS]
    );
    return { token, days: SESSION_DAYS };
  });

  app.post('/auth/logout', async (req, reply) => {
    await pool.query(`delete from sessions where token_hash = $1`, [hashKey(bearer(req))]);
    return reply.code(204).send();
  });

  app.get('/auth/me', { preHandler: requireKeyManager }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
    const { rows } = await pool.query(`select name from tenants where id = $1`, [req.user.tenant_id]);
    return { email: req.user.email, is_admin: req.user.is_admin, project: rows[0].name };
  });

  app.post('/auth/password', { preHandler: requireKeyManager }, async (req, reply) => {
    const { current, next } = (req.body ?? {}) as any;
    if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
    if (typeof next !== 'string' || next.length < MIN_PASSWORD || next.length > 200)
      return reply.code(400).send({ error: 'password_too_short' });
    const { rows } = await pool.query(`select password_hash from users where id = $1`, [req.user.id]);
    if (typeof current !== 'string' || !(await verifyPassword(current, rows[0].password_hash)))
      return reply.code(400).send({ error: 'wrong_current_password' });
    await pool.query(`update users set password_hash = $2 where id = $1`, [req.user.id, await hashPassword(next)]);
    // sign out everywhere else
    await pool.query(`delete from sessions where user_id = $1 and token_hash <> $2`, [req.user.id, hashKey(bearer(req))]);
    return reply.code(204).send();
  });

  // invite-only: an admin creates the account and hands over the temporary password
  app.post('/users', { preHandler: requireAdmin }, async (req, reply) => {
    const { email, project, admin } = (req.body ?? {}) as any;
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!/^[^@\s]+@[^@\s]+$/.test(address)) return reply.code(400).send({ error: 'valid email required' });
    const password = randomBytes(12).toString('base64url');
    const hash = await hashPassword(password);
    const client = await pool.connect();
    try {
      await client.query('begin');
      // admins share the default project; everyone else gets their own
      const tenantId = admin === true ? DEFAULT_TENANT : (await client.query(
        `insert into tenants (name) values ($1) returning id`,
        [typeof project === 'string' && project ? project.slice(0, 100) : address]
      )).rows[0].id;
      const { rows } = await client.query(
        `insert into users (email, password_hash, is_admin, tenant_id) values ($1, $2, $3, $4)
         returning id, email, is_admin, created_at`,
        [address, hash, admin === true, tenantId]
      );
      await client.query('commit');
      return reply.code(201).send({ ...rows[0], password }); // the only time it is shown
    } catch (err: any) {
      await client.query('rollback');
      if (err.code === '23505') return reply.code(409).send({ error: 'email_already_used' });
      throw err;
    } finally {
      client.release();
    }
  });

  app.get('/users', { preHandler: requireAdmin }, async () => {
    const { rows } = await pool.query(
      `select u.id, u.email, u.is_admin, t.name as project, u.created_at
       from users u join tenants t on t.id = u.tenant_id order by u.created_at`
    );
    return rows;
  });

  // removes the sign-in; the project and its data stay, its keys are revoked
  app.delete('/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (req.user?.id === id) return reply.code(409).send({ error: 'cannot_remove_yourself' });
    const { rows } = await pool.query(`delete from users where id::text = $1 returning tenant_id`, [id]);
    if (!rows.length) return reply.code(404).send({ error: 'not_found' });
    if (rows[0].tenant_id !== DEFAULT_TENANT)
      await pool.query(`update api_keys set revoked_at = coalesce(revoked_at, now()) where tenant_id = $1`, [rows[0].tenant_id]);
    return reply.code(204).send();
  });
}
