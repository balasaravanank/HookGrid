import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/action-form';
import { Badge, PageHeader } from '@/components/ui';
import { invite, removeUser } from '@/lib/actions';
import { api, type Me, type User } from '@/lib/api';
import { ago } from '@/lib/format';

export default async function People() {
  const me = await api<Me>('/auth/me');
  if (!me.is_admin) notFound();
  const users = await api<User[]>('/users');
  return (
    <>
      <PageHeader title="People" description="Each person you invite gets a project of their own and cannot see yours." />
      <ActionForm action={invite} className="card card-body">
        <label>Email<input name="email" type="email" required /></label>
        <label>Project name (optional)<input name="project" maxLength={100} /></label>
        <button>Invite</button>
      </ActionForm>
      <div className="card scroll">
        <table>
          <thead><tr><th>Email</th><th>Project</th><th>Role</th><th>Added</th><th /></tr></thead>
          <tbody>
            {users.map(u => (
              <tr key={u.id}>
                <td>{u.email}</td><td>{u.project}</td>
                <td><Badge tone={u.is_admin ? 'blue' : 'neutral'}>{u.is_admin ? 'Admin' : 'Member'}</Badge></td>
                <td className="muted">{ago(u.created_at)}</td>
                <td>
                  {u.email !== me.email && (
                    <ActionForm action={removeUser.bind(null, u.id)} confirm={{ title: `Remove ${u.email}?`, body: 'They are signed out and their keys stop working.', label: 'Remove' }}>
                      <button className="danger small">Remove</button>
                    </ActionForm>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
