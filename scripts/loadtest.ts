import { setTimeout as sleep } from 'timers/promises';

const API = process.env.API ?? 'http://localhost:8080';
const N = parseInt(process.argv[2] ?? '50');

async function post(i: number) {
  const key = `lt-${Date.now()}-${i}-${Math.random().toString(36).slice(2)}`;
  const r = await fetch(`${API}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ type: 'loadtest', data: { seq: i } }),
  });
  if (!r.ok) throw new Error(`event ${i} → HTTP ${r.status}`);
}

async function deliveredCount(): Promise<number> {
  const text = await fetch(`${API}/metrics`, { headers: { authorization: `Bearer ${process.env.API_KEY ?? ''}` } }).then(r => r.text());
  const m = text.match(/hookgrid_deliveries_total\{status="delivered"\} (\d+)/);
  return m ? parseInt(m[1]) : 0;
}

(async () => {
  const baseline = await deliveredCount();
  console.log(`baseline=${baseline}  sending ${N} events...`);

  const t0 = Date.now();
  await Promise.all(Array.from({ length: N }, (_, i) => post(i)));
  console.log(`sent in ${Date.now() - t0}ms`);

  const tSent = Date.now();
  const target = baseline + N;
  while (true) {
    const n = await deliveredCount();
    process.stdout.write(`\rdelivered=${n - baseline}/${N}`);
    if (n >= target) break;
    if (Date.now() - tSent > 120_000) { console.log('\nTIMEOUT'); process.exit(1); }
    await sleep(500);
  }
  console.log(`\nelapsed=${Date.now() - tSent}ms  throughput=${(N / (Date.now() - tSent) * 1000).toFixed(1)} ev/s`);
})();