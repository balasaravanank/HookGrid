import Fastify from 'fastify';
import { createHmac, timingSafeEqual } from 'crypto';

const app = Fastify();

// must parse as raw buffer — parsing JSON first changes the string and breaks the signature
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body: Buffer, done) => {
  done(null, body);
});

let failMode = false;
let failStatus = 500;
let slowMs = Number(process.env.SLOW_MS ?? 0); // stands in for a slow subscriber
let secretOverride = ''; // lets the proof script stand in for a subscriber holding another secret

function verify(id: string, ts: string, rawBody: Buffer, sigHeader: string, secret: string): boolean {
  if (Math.abs(Date.now() / 1000 - parseInt(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = 'v1,' + createHmac('sha256', key).update(`${id}.${ts}.${rawBody.toString()}`).digest('base64');
  const a = Buffer.from(expected);
  // during a secret rotation the header holds several signatures: any match is enough
  return sigHeader.split(' ').some(sig => {
    const b = Buffer.from(sig);
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

app.post('/sink', async (req, reply) => {
  if (failMode) return reply.code(failStatus).send({ ok: false });
  if (slowMs) await new Promise(r => setTimeout(r, slowMs));

  const id  = req.headers['webhook-id'] as string;
  const ts  = req.headers['webhook-timestamp'] as string;
  const sig = req.headers['webhook-signature'] as string;
  const secret = secretOverride || (process.env.RECEIVER_SECRET ?? '');

  const ok = id && ts && sig && verify(id, ts, req.body as Buffer, sig, secret);
  console.log(`sink webhook-id=${id} verified=${!!ok}`);

  if (!ok) return reply.code(401).send({ error: 'invalid_signature' });
  return { ok: true, verified: true };
});

app.post('/_control', async (req, reply) => {
  const body = JSON.parse((req.body as Buffer).toString());
  if (typeof body.fail === 'boolean') failMode = body.fail;
  if (typeof body.status === 'number') failStatus = body.status;
  if (typeof body.secret === 'string') secretOverride = body.secret;
  if (typeof body.slow_ms === 'number') slowMs = body.slow_ms;
  return { fail: failMode, status: failStatus };
});

app.get('/_control', async () => ({ fail: failMode, status: failStatus }));

app.listen({ port: 9090, host: '::' });
