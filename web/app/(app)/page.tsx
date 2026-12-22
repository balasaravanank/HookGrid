import Link from 'next/link';
import { ActionForm } from '@/components/action-form';
import { AutoRefresh } from '@/components/auto-refresh';
import { StatusBadge, Trace } from '@/components/trace';
import { Empty, PageHeader } from '@/components/ui';
import { replay, replayAll, sendTest } from '@/lib/actions';
import { api, type Delivery, type Endpoint } from '@/lib/api';
import { ago, when } from '@/lib/format';

const TABS = [['', 'All'], ['delivered', 'Delivered'], ['pending', 'Waiting'], ['dead', 'Failed']];

export default async function Deliveries({ searchParams }: { searchParams: Promise<{ status?: string; cursor?: string }> }) {
  const { status = '', cursor } = await searchParams;
  const query = new URLSearchParams({ limit: '25', ...(status && { status }), ...(cursor && { cursor }) });
  const [log, list] = await Promise.all([
    api<{ items: Delivery[]; next_cursor: string | null }>(`/deliveries?${query}`),
    api<{ id: string }[]>('/endpoints'),
  ]);
  const endpoints = await Promise.all(list.map(e => api<Endpoint>(`/endpoints/${e.id}`)));
  const urls = new Map(endpoints.map(e => [e.id, e.url]));
  const total = (s: Delivery['status']) => endpoints.reduce((n, e) => n + e.deliveries[s], 0);
  const waiting = total('pending') + total('in_flight');

  return (
    <>
      {waiting > 0 && <AutoRefresh seconds={5} />}
      <PageHeader title="Deliveries" description="Every event sent to each endpoint. A delivery gets 8 attempts before it is marked failed.">
        <ActionForm action={sendTest}><button>Send test event</button></ActionForm>
      </PageHeader>

      <div className="stats">
        <div><span>Delivered</span><b>{total('delivered')}</b></div>
        <div><span>Waiting</span><b>{waiting}</b></div>
        <div><span>Failed</span><b>{total('dead')}</b></div>
        <div><span>Active endpoints</span><b>{endpoints.filter(e => e.active).length}</b></div>
      </div>

      <div className="tabs">
        {TABS.map(([value, label]) => (
          <Link key={label} href={value ? `/?status=${value}` : '/'} aria-current={status === value ? 'page' : undefined}>{label}</Link>
        ))}
      </div>

      {status === 'dead' && log.items.length > 0 && (
        <ActionForm action={replayAll} confirm={{ title: 'Replay all failed deliveries?', body: 'Each one is sent to its endpoint again.', label: 'Replay all' }}>
          <button className="secondary">Replay all failed</button>
        </ActionForm>
      )}

      <div className="card">
        {log.items.length === 0 ? (
          <Empty title="No deliveries here">
            {endpoints.length ? 'Send a test event to see one arrive.' : <><Link href="/endpoints">Add an endpoint</Link>, then send a test event.</>}
          </Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead><tr><th>Status</th><th>Endpoint</th><th>Attempts</th><th>Created</th><th>Last error</th><th /></tr></thead>
              <tbody>
                {log.items.map(d => (
                  <tr key={d.id}>
                    <td><StatusBadge status={d.status} /></td>
                    <td className="url"><Link href={`/deliveries/${d.id}`}>{urls.get(d.endpoint_id) ?? d.endpoint_id}</Link></td>
                    <td><Trace status={d.status} attempts={d.attempts} /></td>
                    <td className="muted" title={when(d.created_at)}>{ago(d.created_at)}</td>
                    <td className="muted">{d.last_error}</td>
                    <td>{d.status === 'dead' && <ActionForm action={replay.bind(null, d.id)}><button className="secondary small">Replay</button></ActionForm>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {log.next_cursor && (
          <div className="table-foot">
            <Link href={`/?${new URLSearchParams({ ...(status && { status }), cursor: log.next_cursor })}`}>Older deliveries</Link>
          </div>
        )}
      </div>
    </>
  );
}
