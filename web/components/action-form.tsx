'use client';

import { useActionState, useRef } from 'react';
import { CopyButton } from './copy';
import type { Result } from '@/lib/actions';

type Action = (state: Result, form: FormData) => Promise<Result>;

// a form for a server action: shows its error, its confirmation and any shown-once secret
export function ActionForm({ action, confirm, className, children }: {
  action: Action; confirm?: { title: string; body: string; label: string }; className?: string; children: React.ReactNode;
}) {
  const [state, submit, pending] = useActionState(action, {});
  const form = useRef<HTMLFormElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirmed = useRef(false);

  return (
    <form
      ref={form}
      action={submit}
      className={className}
      onSubmit={e => {
        if (!confirm || confirmed.current) { confirmed.current = false; return; }
        e.preventDefault();
        dialog.current?.showModal();
      }}
    >
      <fieldset disabled={pending}>{children}</fieldset>
      {state.error && <p className="note error" role="alert">{state.error}</p>}
      {state.message && <p className="note" role="status">{state.message}</p>}
      {state.secret && <p className="secret"><code>{state.secret}</code><CopyButton value={state.secret} /></p>}
      {confirm && (
        <dialog ref={dialog}>
          <h2>{confirm.title}</h2>
          <p>{confirm.body}</p>
          <div className="dialog-actions">
            <button type="button" className="secondary" onClick={() => dialog.current?.close()}>Cancel</button>
            <button type="button" onClick={() => { confirmed.current = true; dialog.current?.close(); form.current?.requestSubmit(); }}>
              {confirm.label}
            </button>
          </div>
        </dialog>
      )}
    </form>
  );
}
