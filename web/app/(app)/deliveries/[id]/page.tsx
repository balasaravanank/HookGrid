import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Badge, Empty, PageHeader } from '@/components/ui';
import { api, ApiError, type Attempt } from '@/lib/api';
import { when } from '@/lib/format';

export default async function DeliveryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const attempts = await api<Attempt[]>(`/deliveries/${encodeURIComponent(id)}/attempts`).catch(err => {
    if (err instanceof ApiError && err.status === 404) notFound();
    throw err;
  });
  return (
    <>
      <Link href="/" className="muted">Back to deliveries</Link>
      <PageHeader title="Attempts" description={`Your app receives ${id} as the webhook-id header.`} />
      <div className="card">
        {attempts.length === 0 ? <Empty title="Not sent yet">The worker picks it up in a few seconds.</Empty> : (
          <div className="scroll">
            <table>
              <thead><tr><th>Attempt</th><th>Response</th><th>Duration</th><th>Time</th></tr></thead>
              <tbody>
                {attempts.map((a, i) => (
                  <tr key={i}>
                    <td>{a.attempt_no}</td>
                    <td><Badge tone={a.status_code && a.status_code < 300 ? 'green' : 'red'}>{a.status_code ?? a.error}</Badge></td>
                    <td>{a.duration_ms} ms</td>
                    <td className="muted">{when(a.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
