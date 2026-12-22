import pg from 'pg';
import { sign, backoffMs, isPermanent, isDead } from './delivery.js';
import { claim } from './claim.js';
import { assertPublicUrl } from './url-guard.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// per-endpoint token bucket holding one token, so there are no bursts
// shortcut: in-process, so N workers allow N times the rate; move to Postgres if a second worker is added
const nextSlot = new Map<string, number>();
function takeToken(endpointId: string, perSec: number): boolean {
  const now = Date.now();
  if (now < (nextSlot.get(endpointId) ?? 0)) return false;
  nextSlot.set(endpointId, now + 1000 / perSec);
  return true;
}

async function sendDelivery(delivery: any) {
  // fetch event + endpoint data (including secret for signing)
  const { rows } = await pool.query(
    `select e.type, e.payload, ep.url, ep.secret, ep.rate_limit_per_sec as rate,
            array(select s.secret from endpoint_secrets s
                  where s.endpoint_id = ep.id and (s.retired_at is null or s.retired_at > now())
                  order by s.id) as secrets
     from events e join endpoints ep on ep.id = $2
     where e.id = $1`,
    [delivery.event_id, delivery.endpoint_id]
  );
  if (!rows.length) {
    await pool.query(
      `update deliveries set status='dead', locked_until=null,
       last_error='event_or_endpoint_missing', updated_at=now()
       where id=$1 and status='in_flight'`,
      [delivery.id]
    );
    return;
  }

  const { type, payload, url, secret, secrets, rate } = rows[0];
  if (rate > 0 && !takeToken(delivery.endpoint_id, rate)) {
    // nothing was sent, so give back the attempt that claim() counted
    await pool.query(
      `update deliveries set status='pending', locked_until=null, attempts=attempts-1,
       next_attempt_at=now() + make_interval(secs => $2), updated_at=now()
       where id=$1 and status='in_flight'`,
      [delivery.id, 1 / rate]
    );
    return;
  }
  // serialize once — sign this exact string, send this exact string
  const rawBody = JSON.stringify({ event_id: delivery.event_id, type, data: payload });
  const timestamp = Math.floor(Date.now() / 1000);
  // one signature per live secret, oldest first
  const signature = (secrets.length ? secrets : [secret])
    .map((k: string) => sign(delivery.id, timestamp, rawBody, k))
    .join(' ');

  const start = Date.now();
  let statusCode: number | null = null;
  let error: string | null = null;

  // HTTP call outside any transaction
  try {
    await assertPublicUrl(url); // re-check: DNS rebinding can change resolution after registration
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': delivery.id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signature,
      },
      body: rawBody,
      redirect: 'manual', // a redirect would skip assertPublicUrl; a 3xx counts as a failed attempt
      signal: AbortSignal.timeout(10_000),
    });
    statusCode = res.status;
  } catch (err: any) {
    error = err.message;
  }

  const durationMs = Date.now() - start;
  const success = statusCode !== null && statusCode >= 200 && statusCode < 300;

  // second short transaction: record attempt + update status
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `insert into delivery_attempts (delivery_id, attempt_no, status_code, error, duration_ms)
       values ($1, $2, $3, $4, $5)`,
      [delivery.id, delivery.attempts, statusCode, error, durationMs]
    );
    if (success) {
      await client.query(
        `update deliveries set status='delivered', delivered_at=now(),
         locked_until=null, updated_at=now() where id=$1`,
        [delivery.id]
      );
    } else {
      if (isDead(delivery.attempts, statusCode)) {
        const lastError = isPermanent(statusCode) ? 'http_4xx' : (error ?? 'max_attempts_exceeded');
        console.log(`dead: delivery=${delivery.id} attempts=${delivery.attempts} error=${lastError}`);
        await client.query(
          `update deliveries set status='dead', locked_until=null,
           last_error=$2, updated_at=now() where id=$1`,
          [delivery.id, lastError]
        );
      } else {
        const nextAttempt = new Date(Date.now() + backoffMs(delivery.attempts));
        await client.query(
          `update deliveries set status='pending', locked_until=null,
           last_error=$2, next_attempt_at=$3, updated_at=now() where id=$1`,
          [delivery.id, error ?? `http_${statusCode}`, nextAttempt]
        );
      }
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

// on SIGTERM: claim nothing new, finish the current batch, exit
let draining = false;
process.once('SIGTERM', () => { draining = true; });

async function run() {
  while (!draining) {
    const batch = await claim(pool);
    if (batch.length === 0) { await sleep(250); continue; }

    const results = await Promise.allSettled(batch.map(d => sendDelivery(d)));
    const delivered = results.filter(r => r.status === 'fulfilled').length;
    const failed = results.filter(r => r.status === 'rejected').length;
    console.log(`claimed=${batch.length} delivered=${delivered} failed=${failed}`);
  }
}

run().then(() => pool.end()).then(() => process.exit(0)).catch(err => {
  console.error(err);
  process.exit(1);
});