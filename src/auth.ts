import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { pool } from './db.js';

// API_KEY is the admin key; unset means auth is off (local development)
const API_KEY = process.env.API_KEY ?? '';
const DEMO_KEY = process.env.DEMO_KEY ?? '';
const PREFIX = 'hg_live_';
// the admin key, the demo key and auth-off all act as this tenant
export const DEFAULT_TENANT = '00000000-0000-0000-0000-000000000001';

declare module 'fastify' {
  interface FastifyRequest { tenantId: string }
}

if (API_KEY && API_KEY.length < 24) {
  console.error('API_KEY is set but shorter than 24 characters — refusing to start');
  process.exit(1);
}

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
export const newKey = () => PREFIX + randomBytes(32).toString('base64url');

function bearer(req: FastifyRequest): string {
  const h = req.headers['authorization'] ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

// comparing hashes keeps both buffers the same length, whatever the caller sends
function eq(a: string, b: string): boolean {
  return !!b && timingSafeEqual(Buffer.from(hashKey(a)), Buffer.from(hashKey(b)));
}

// the tenant of an unrevoked issued key, or null
async function keyTenant(token: string): Promise<string | null> {
  if (!token.startsWith(PREFIX)) return null;
  const { rows } = await pool.query(
    `select id, tenant_id from api_keys where key_hash = $1 and revoked_at is null`, [hashKey(token)]
  );
  if (!rows.length) return null;
  await pool.query(
    `update api_keys set last_used_at = now()
     where id = $1 and (last_used_at is null or last_used_at < now() - interval '1 minute')`,
    [rows[0].id]
  );
  return rows[0].tenant_id;
}

async function authenticate(req: FastifyRequest, reply: FastifyReply, allowDemo: boolean) {
  const t = bearer(req);
  const tenant = !API_KEY || eq(t, API_KEY) || (allowDemo && eq(t, DEMO_KEY))
    ? DEFAULT_TENANT
    : await keyTenant(t);
  if (!tenant) return reply.code(401).send({ error: 'unauthorized' });
  req.tenantId = tenant;
}

// tenants and keys: the env admin key only
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (API_KEY && !eq(bearer(req), API_KEY)) return reply.code(401).send({ error: 'unauthorized' });
}

// endpoints, deliveries, dead letters: admin key or an issued key
export async function requireOperator(req: FastifyRequest, reply: FastifyReply) {
  return authenticate(req, reply, false);
}

// POST /events: the same, plus the demo key
export async function requireKey(req: FastifyRequest, reply: FastifyReply) {
  return authenticate(req, reply, true);
}
