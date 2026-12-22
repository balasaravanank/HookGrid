import { ActionForm } from '@/components/action-form';
import { Empty, PageHeader } from '@/components/ui';
import { createKey, revokeKey } from '@/lib/actions';
import { api, type Key } from '@/lib/api';
import { ago, when } from '@/lib/format';

export default async function Keys() {
  const keys = (await api<Key[]>('/keys')).filter(k => !k.revoked_at);
  return (
    <>
      <PageHeader title="API keys" description="Give each app its own key, so you can revoke one without breaking the others." />
      <ActionForm action={createKey} className="card card-body">
        <label>App name<input name="name" placeholder="college-portal" maxLength={100} required /></label>
        <button>Create key</button>
      </ActionForm>
      <div className="card">
        {keys.length === 0 ? <Empty title="No keys yet">Create one to let an app send events.</Empty> : (
          <div className="scroll">
            <table>
              <thead><tr><th>App</th><th>Key</th><th>Created</th><th>Last used</th><th /></tr></thead>
              <tbody>
                {keys.map(k => (
                  <tr key={k.id}>
                    <td>{k.name}</td><td><code>{k.prefix}…</code></td>
                    <td className="muted" title={when(k.created_at)}>{ago(k.created_at)}</td>
                    <td className="muted" title={when(k.last_used_at)}>{ago(k.last_used_at)}</td>
                    <td>
                      <ActionForm action={revokeKey.bind(null, k.id)} confirm={{ title: `Revoke the key for ${k.name}?`, body: 'Apps using it stop working immediately. This cannot be undone.', label: 'Revoke key' }}>
                        <button className="danger small">Revoke</button>
                      </ActionForm>
                    </td>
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
