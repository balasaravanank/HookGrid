import { ActionForm } from '@/components/action-form';
import { Badge, Empty, PageHeader } from '@/components/ui';
import { addEndpoint, deleteEndpoint, rotateSecret, setActive, setRate } from '@/lib/actions';
import { api, type Endpoint } from '@/lib/api';
import { ago } from '@/lib/format';

export default async function Endpoints() {
  const list = await api<{ id: string }[]>('/endpoints');
  const endpoints = await Promise.all(list.map(e => api<Endpoint>(`/endpoints/${e.id}`)));
  return (
    <>
      <PageHeader title="Endpoints" description="The addresses HookGrid posts your events to. Every active endpoint receives every event in this project." />
      <ActionForm action={addEndpoint} className="card card-body">
        <label>Endpoint URL<input name="url" type="url" placeholder="https://your-app.example.com/webhooks" required /></label>
        <button>Add endpoint</button>
      </ActionForm>

      {endpoints.length === 0 && <div className="card"><Empty title="No endpoints yet">Add the public URL of an app that should receive events.</Empty></div>}
      {endpoints.map(e => (
        <section key={e.id} className="card">
          <div className="card-head">
            <h2>{e.url} <Badge tone={e.active ? 'green' : 'amber'}>{e.active ? 'Active' : 'Paused'}</Badge></h2>
            <div className="actions">
              <ActionForm action={setActive.bind(null, e.id, !e.active)}>
                <button className="secondary small">{e.active ? 'Pause' : 'Resume'}</button>
              </ActionForm>
              <ActionForm action={rotateSecret.bind(null, e.id)} confirm={{ title: 'Create a new signing secret?', body: 'The old secret keeps working for 24 hours, so update your app within that time.', label: 'Create secret' }}>
                <button className="secondary small">New secret</button>
              </ActionForm>
              {Object.values(e.deliveries).every(n => n === 0) && (
                <ActionForm action={deleteEndpoint.bind(null, e.id)} confirm={{ title: 'Delete this endpoint?', body: e.url, label: 'Delete' }}>
                  <button className="danger small">Delete</button>
                </ActionForm>
              )}
            </div>
          </div>
          <div className="card-body">
            <p>{e.deliveries.delivered} delivered, {e.deliveries.pending + e.deliveries.in_flight} waiting, {e.deliveries.dead} failed. Last arrival: {ago(e.last_delivery_at)}.</p>
            <ActionForm action={setRate.bind(null, e.id)}>
              <label>Deliveries per second (0 means no limit)<input name="rate" type="number" min="0" max="1000" defaultValue={e.rate_limit_per_sec} required /></label>
              <button className="secondary">Save limit</button>
            </ActionForm>
          </div>
        </section>
      ))}
    </>
  );
}
