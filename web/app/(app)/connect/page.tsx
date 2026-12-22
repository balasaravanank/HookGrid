import Link from 'next/link';
import { CopyButton } from '@/components/copy';
import { PageHeader } from '@/components/ui';

const API = () => process.env.PUBLIC_API_URL ?? 'http://localhost:8080';

export const dynamic = 'force-dynamic';

export default function Connect() {
  const send = `await fetch('${API()}/events', {
  method: 'POST',
  headers: {
    authorization: \`Bearer \${process.env.HOOKGRID_KEY}\`,
    'content-type': 'application/json',
    'idempotency-key': \`order-\${order.id}-paid\`, // same key on retry, so it is sent once
  },
  body: JSON.stringify({ type: 'order.paid', data: { id: order.id } }),
});`;

  const receive = `import { createHmac, timingSafeEqual } from 'node:crypto';

// rawBody must be the exact bytes received, before any JSON parsing
export function fromHookGrid(headers, rawBody, secret) {
  const id = headers['webhook-id'];
  const time = headers['webhook-timestamp'];
  if (!id || Math.abs(Date.now() / 1000 - time) > 300) return false;
  const key = Buffer.from(secret.replace('whsec_', ''), 'base64');
  const expected = Buffer.from('v1,' + createHmac('sha256', key)
    .update(\`\${id}.\${time}.\${rawBody}\`).digest('base64'));
  return String(headers['webhook-signature']).split(' ').some(sig => {
    const got = Buffer.from(sig);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}`;

  return (
    <>
      <PageHeader title="Connect an app" description="Your app sends events to HookGrid. HookGrid signs and delivers them, retrying until they arrive." />
      <section className="card">
        <div className="card-head"><div><h2>Send an event</h2><p>Create a <Link href="/keys">key</Link> and keep it on your server, never in browser code.</p></div></div>
        <div className="card-body code"><CopyButton value={send} /><pre>{send}</pre></div>
      </section>
      <section className="card">
        <div className="card-head"><div><h2>Receive it</h2><p>Add the URL under <Link href="/endpoints">Endpoints</Link>, check the signature, answer 2xx, and ignore a webhook-id you already handled.</p></div></div>
        <div className="card-body code"><CopyButton value={receive} /><pre>{receive}</pre></div>
      </section>
    </>
  );
}
