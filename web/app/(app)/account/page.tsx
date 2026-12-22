import { ActionForm } from '@/components/action-form';
import { PageHeader } from '@/components/ui';
import { changePassword } from '@/lib/actions';

export default function Account() {
  return (
    <>
      <PageHeader title="Account" description="Change your password, especially if it is still the temporary one." />
      <ActionForm action={changePassword} className="card card-body">
        <label>Current password<input name="current" type="password" autoComplete="current-password" required /></label>
        <label>New password (10 or more characters)<input name="next" type="password" autoComplete="new-password" minLength={10} required /></label>
        <button>Change password</button>
      </ActionForm>
    </>
  );
}
