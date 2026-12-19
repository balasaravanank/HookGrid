import { timingSafeEqual } from 'crypto';
import type { FastifyRequest, FastifyReply } from 'fastify';

const API_KEY = process.env.API_KEY ?? '';
const DEMO_KEY = process.env.DEMO_KEY ?? '';

if (API_KEY && API_KEY.length < 24) {
  console.error('API_KEY is set but shorter than 24 characters — refusing to start');
  process.exit(1);
}

function bearer(req: FastifyRequest): string {
  const h = req.headers['authorization'] ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

function eq(a: string, b: string): boolean {
  if (!b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// admin routes: API_KEY only
export function requireAdmin(req: FastifyRequest, reply: FastifyReply, done: () => void) {
  if (!API_KEY) return done();
  if (eq(bearer(req), API_KEY)) return done();
  reply.code(401).send({ error: 'unauthorized' });
}

// POST /events: API_KEY or DEMO_KEY
export function requireKey(req: FastifyRequest, reply: FastifyReply, done: () => void) {
  if (!API_KEY) return done();
  const t = bearer(req);
  if (eq(t, API_KEY) || (DEMO_KEY && eq(t, DEMO_KEY))) return done();
  reply.code(401).send({ error: 'unauthorized' });
}
