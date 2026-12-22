import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { pool } from './db.js';

// API_KEY is the operator key; unset means auth is off (local development)
const API_KEY = process.env.API_KEY ?? '';
const DEMO_KEY = process.env.DEMO_KEY ?? '';
const KEY_PREFIX = 'hg_live_';
export const SESSION_PREFIX = 'hg_sess_';
// the operator key, the demo key and auth-off all act as this tenant
export const DEFAULT_TENANT = '00000000-0000-0000-0000-000000000001';

export interface SessionUser { id: string; email: string; is_admin: boolean; tenant_id: string }

declare module 'fastify' {
  interface FastifyRequest {
    tenantId: string;
    user?: SessionUser; // set when signed in with a session
    isOperator?: boolean; // the API_KEY itself, not a signed-in user
  }
}

if (API_KEY && API_KEY.length < 24) {
  console.error('API_KEY is set but shorter than 24 characters — refusing to start');
  process.exit(1);
}

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');
export const newKey = () => KEY_PREFIX + randomBytes(32).toString('base64url');

export function bearer(req: FastifyRequest): string {
  const h = req.headers['authorization'] ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

// comparing hashes keeps both buffers the same length, whatever the caller sends
function eq(a: string, b: string): boolean {
  return !!b && timingSafeEqual(Buffer.from(hashKey(a)), Buffer.from(hashKey(b)));
}

// the tenant of an unrevoked issued key, or null
async function keyTenant(token: string): Promise<string | null> {
  if (!token.startsWith(KEY_PREFIX)) return null;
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

async function sessionUser(token: string): Promise<SessionUser | undefined> {
  if (!token.startsWith(SESSION_PREFIX)) return undefined;
  const { rows } = await pool.query(
    `select u.id, u.email, u.is_admin, u.tenant_id from sessions s join users u on u.id = s.user_id
     where s.token_hash = $1 and s.expires_at > now()`, [hashKey(token)]
  );
  return rows[0];
}

const deny = (reply: FastifyReply) => reply.code(401).send({ error: 'unauthorized' });

async function authenticate(req: FastifyRequest, reply: FastifyReply, allowDemo: boolean) {
  const t = bearer(req);
  let tenant: string | null | undefined;
  if (t.startsWith(SESSION_PREFIX)) {
    req.user = await sessionUser(t);
    tenant = req.user?.tenant_id;
  } else {
    tenant = !API_KEY || eq(t, API_KEY) || (allowDemo && eq(t, DEMO_KEY))
      ? DEFAULT_TENANT
      : await keyTenant(t);
  }
  if (!tenant) return deny(reply);
  req.tenantId = tenant;
}

// tenants and users: the operator key or a signed-in admin
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  const t = bearer(req);
  if (t.startsWith(SESSION_PREFIX)) {
    req.user = await sessionUser(t);
    if (!req.user?.is_admin) return deny(reply);
    req.tenantId = req.user.tenant_id;
  } else if (API_KEY && !eq(t, API_KEY)) {
    return deny(reply);
  } else {
    req.isOperator = true;
    req.tenantId = DEFAULT_TENANT;
  }
}

// API keys: the operator manages all of them, a signed-in user their own tenant's.
// An issued key can never mint or revoke keys.
export async function requireKeyManager(req: FastifyRequest, reply: FastifyReply) {
  const t = bearer(req);
  if (t.startsWith(SESSION_PREFIX)) {
    req.user = await sessionUser(t);
    if (!req.user) return deny(reply);
    req.tenantId = req.user.tenant_id;
  } else if (API_KEY && !eq(t, API_KEY)) {
    return deny(reply);
  } else {
    req.isOperator = true;
    req.tenantId = DEFAULT_TENANT;
  }
}

// endpoints, deliveries, dead letters: operator key, session or issued key
export async function requireOperator(req: FastifyRequest, reply: FastifyReply) {
  return authenticate(req, reply, false);
}

// POST /events: the same, plus the demo key
export async function requireKey(req: FastifyRequest, reply: FastifyReply) {
  return authenticate(req, reply, true);
}
