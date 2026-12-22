import { Nav } from '@/components/nav';
import { signOut } from '@/lib/actions';
import { api, type Me } from '@/lib/api';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const me = await api<Me>('/auth/me');
  return (
    <div className="shell">
      <aside>
        <div className="brand">
          <img src="/icon.svg" alt="" />
          <div><b>HookGrid</b><span title={me.project}>{me.project}</span></div>
        </div>
        <Nav admin={me.is_admin} />
        <form action={signOut} className="who">
          <span>{me.email}</span>
          <button className="secondary small">Sign out</button>
        </form>
      </aside>
      <main>{children}</main>
    </div>
  );
}
