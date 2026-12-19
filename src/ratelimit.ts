import type { FastifyRequest, FastifyReply } from 'fastify';

const PER_MIN = parseInt(process.env.RATE_LIMIT_PER_MIN ?? '60');
const GLOBAL_PER_MIN = parseInt(process.env.RATE_LIMIT_GLOBAL_PER_MIN ?? '600');

function win() { return Math.floor(Date.now() / 60_000); }

let globalCount = 0;
let globalWin = win();
// shortcut: map grows by unique IP per minute, never pruned; fine for low traffic, prune if many IPs
const perIp = new Map<string, { n: number; w: number }>();

function isLimited(ip: string): boolean {
  const w = win();
  if (GLOBAL_PER_MIN > 0) {
    if (w !== globalWin) { globalCount = 0; globalWin = w; }
    if (globalCount >= GLOBAL_PER_MIN) return true;
    globalCount++;
  }
  if (PER_MIN > 0) {
    let e = perIp.get(ip);
    if (!e || e.w !== w) { e = { n: 0, w }; perIp.set(ip, e); }
    if (e.n >= PER_MIN) return true;
    e.n++;
  }
  return false;
}

export function rateLimit(req: FastifyRequest, reply: FastifyReply, done: () => void) {
  if (isLimited(req.ip)) {
    const retryAfter = Math.ceil(60 - (Date.now() % 60_000) / 1000);
    reply.header('retry-after', String(retryAfter)).code(429).send({ error: 'rate_limited' });
    return;
  }
  done();
}
