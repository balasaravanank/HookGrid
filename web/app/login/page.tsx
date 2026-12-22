import { ActionForm } from '@/components/action-form';
import { signIn } from '@/lib/actions';

export default function Login() {
  return (
    <div className="signin">
      <img src="/icon.svg" alt="" />
      <div>
        <h1>Sign in to HookGrid</h1>
        <p className="muted">Send events to your apps and see that they arrived.</p>
      </div>
      <ActionForm action={signIn} className="card card-body">
        <label>Email<input name="email" type="email" autoComplete="username" required /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
        <button>Sign in</button>
      </ActionForm>
      <p className="muted">Accounts are by invitation. Ask an admin for one.</p>
    </div>
  );
}
