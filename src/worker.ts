import pg from 'pg';
import { createHmac } from 'crypto';
import { assertPublicUrl } from './url-guard.js';

function sign(deliveryId: string, timestamp: number, rawBody: string, secret: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const content = `${deliveryId}.${timestamp}.${rawBody}`;
  return 'v1,' + createHmac('sha256', key).update(content).digest('base64');
}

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

async function claim() {
  // short transaction: lock rows, update status, commit, release
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows } = await client.query(`
      with claimed as (
        select id from deliveries
        where (
          (status = 'pending' and next_attempt_at <= now() and (locked_until is null or locked_until < now()))
          or (status = 'in_flight' and locked_until < now())
        )
        order by next_attempt_at
        limit 10
        for update skip locked
      )
      update deliveries d
        set status = 'in_flight',
            locked_until = now() + interval '60 seconds',
            attempts = attempts + 1,
            updated_at = now()
      from claimed c
      where d.id = c.id
      returning d.*
    `);
    await client.query('commit');
    return rows;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release(); // released before any HTTP call
  }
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
      const permanent4xx = statusCode && statusCode >= 400 && statusCode < 500
                           && statusCode !== 408 && statusCode !== 429;
      const dead = delivery.attempts >= 8 || permanent4xx;

      if (dead) {
        const lastError = permanent4xx ? 'http_4xx' : (error ?? 'max_attempts_exceeded');
        console.log(`dead: delivery=${delivery.id} attempts=${delivery.attempts} error=${lastError}`);
        await client.query(
          `update deliveries set status='dead', locked_until=null,
           last_error=$2, updated_at=now() where id=$1`,
          [delivery.id, lastError]
        );
      } else {
        // full jitter: random delay up to 2^attempts seconds, capped at 300s
        const maxDelay = Math.min(300, Math.pow(2, delivery.attempts));
        const nextAttempt = new Date(Date.now() + Math.random() * maxDelay * 1000);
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

async function run() {
  while (true) {
    const batch = await claim();
    if (batch.length === 0) { await sleep(250); continue; }

    const results = await Promise.allSettled(batch.map(d => sendDelivery(d)));
    const delivered = results.filter(r => r.status === 'fulfilled').length;
    const failed = results.filter(r => r.status === 'rejected').length;
    console.log(`claimed=${batch.length} delivered=${delivered} failed=${failed}`);
  }
}

run().catch(console.error);