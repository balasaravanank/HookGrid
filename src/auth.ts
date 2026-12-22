import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { pool } from './db.js';

// API_KEY is the admin key; unset means auth is off (local development)
const API_KEY = process.env.API_KEY ?? '';
const DEMO_KEY = process.env.DEMO_KEY ?? '';
const PREFIX = 'hg_live_';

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

async function isLiveKey(token: string): Promise<boolean> {
  if (!token.startsWith(PREFIX)) return false;
  const { rows } = await pool.query(
    `select id from api_keys where key_hash = $1 and revoked_at is null`, [hashKey(token)]
  );
  if (!rows.length) return false;
  await pool.query(
    `update api_keys set last_used_at = now()
     where id = $1 and (last_used_at is null or last_used_at < now() - interval '1 minute')`,
    [rows[0].id]
  );
  return true;
}

const deny = (reply: FastifyReply) => reply.code(401).send({ error: 'unauthorized' });

// key management: the env admin key only
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (API_KEY && !eq(bearer(req), API_KEY)) return deny(reply);
}

// endpoints, deliveries, dead letters: admin key or an issued key
export async function requireOperator(req: FastifyRequest, reply: FastifyReply) {
  const t = bearer(req);
  if (API_KEY && !eq(t, API_KEY) && !(await isLiveKey(t))) return deny(reply);
}

// POST /events: the same, plus the demo key
export async function requireKey(req: FastifyRequest, reply: FastifyReply) {
  const t = bearer(req);
  if (API_KEY && !eq(t, API_KEY) && !eq(t, DEMO_KEY) && !(await isLiveKey(t))) return deny(reply);
}
