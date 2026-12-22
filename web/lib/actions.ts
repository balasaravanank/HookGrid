'use server';

import { randomBytes, randomUUID } from 'crypto';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { api, ApiError, COOKIE } from './api';

export interface Result { error?: string; message?: string; secret?: string }

const MESSAGES: Record<string, string> = {
  wrong_email_or_password: 'That email and password do not match.',
  too_many_attempts: 'Too many tries. Wait 15 minutes and try again.',
  endpoint_url_not_allowed: 'That address is not allowed. Use a public http or https URL.',
  endpoint_limit_reached: 'A project can have 5 active endpoints. Pause one first.',
  endpoint_has_deliveries: 'This endpoint has delivery history, so it can only be paused.',
  invalid_field: 'Check the value and try again.',
  email_already_used: 'Someone already has that email.',
  wrong_current_password: 'Your current password is wrong.',
  password_too_short: 'Use at least 10 characters.',
  cannot_remove_yourself: 'You cannot remove your own account.',
  rate_limited: 'Too many events in a minute. Try again shortly.',
  not_dead: 'That delivery is no longer dead. Refresh the page.',
};

const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const id = (value: string) => encodeURIComponent(value);

// turns API errors into a sentence; anything else (including redirects) propagates
async function attempt(fn: () => Promise<Result | void>): Promise<Result> {
  try {
    const result = await fn();
    revalidatePath('/', 'layout');
    return result ?? {};
  } catch (err) {
    if (err instanceof ApiError) return { error: MESSAGES[err.code] ?? `Something went wrong (${err.code}).` };
    throw err;
  }
}

export async function signIn(_: Result, form: FormData): Promise<Result> {
  try {
    const { token, days } = await api<{ token: string; days: number }>('/auth/login', 'POST', {
      email: text(form, 'email'), password: String(form.get('password') ?? ''),
    });
    (await cookies()).set(COOKIE, token, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: days * 86400 });
  } catch (err) {
    if (err instanceof ApiError) return { error: MESSAGES[err.code] ?? 'Sign in failed.' };
    throw err;
  }
  redirect('/');
}

export async function signOut() {
  await api('/auth/logout', 'POST').catch(() => {});
  (await cookies()).delete(COOKIE);
  redirect('/login');
}

export async function changePassword(_: Result, form: FormData) {
  return attempt(async () => {
    await api('/auth/password', 'POST', { current: String(form.get('current')), next: String(form.get('next')) });
    return { message: 'Password changed. Other devices were signed out.' };
  });
}

export async function createKey(_: Result, form: FormData) {
  return attempt(async () => {
    const { key } = await api<{ key: string }>('/keys', 'POST', { name: text(form, 'name') });
    return { message: 'Key created. Copy it now, it is not shown again.', secret: key };
  });
}

export async function revokeKey(keyId: string) {
  return attempt(async () => { await api(`/keys/${id(keyId)}`, 'DELETE'); });
}

export async function addEndpoint(_: Result, form: FormData) {
  return attempt(async () => {
    const secret = 'whsec_' + randomBytes(32).toString('base64');
    await api('/endpoints', 'POST', { url: text(form, 'url'), secret });
    return { message: 'Endpoint added. Put this signing secret in your app, it is not shown again.', secret };
  });
}

export async function setActive(endpointId: string, active: boolean) {
  return attempt(async () => { await api(`/endpoints/${id(endpointId)}`, 'PATCH', { active }); });
}

export async function setRate(endpointId: string, _: Result, form: FormData) {
  return attempt(async () => {
    await api(`/endpoints/${id(endpointId)}`, 'PATCH', { rate_limit_per_sec: Number(form.get('rate')) });
    return { message: 'Speed limit saved.' };
  });
}

export async function rotateSecret(endpointId: string) {
  return attempt(async () => {
    const { secret } = await api<{ secret: string }>(`/endpoints/${id(endpointId)}/rotate-secret`, 'POST');
    return { message: 'New secret. The old one keeps working for 24 hours.', secret };
  });
}

export async function deleteEndpoint(endpointId: string) {
  return attempt(async () => { await api(`/endpoints/${id(endpointId)}`, 'DELETE'); });
}

export async function replay(deliveryId: string) {
  return attempt(async () => { await api(`/deliveries/${id(deliveryId)}/replay`, 'POST'); });
}

export async function replayAll() {
  return attempt(async () => {
    const { replayed } = await api<{ replayed: number }>('/dead-letters/replay', 'POST', {});
    return { message: `${replayed} delivery(s) queued again.` };
  });
}

export async function sendTest() {
  return attempt(async () => {
    const { deliveries } = await api<{ deliveries: number }>('/events', 'POST',
      { type: 'dashboard.test', data: { sent_at: new Date().toISOString() } }, { 'idempotency-key': randomUUID() });
    return { message: deliveries ? `Test event sent to ${deliveries} endpoint(s).` : 'Saved, but no endpoint is active to receive it.' };
  });
}

export async function invite(_: Result, form: FormData) {
  return attempt(async () => {
    const { password } = await api<{ password: string }>('/users', 'POST', { email: text(form, 'email'), project: text(form, 'project') });
    return { message: 'Account created. Send them this temporary password; it is not shown again.', secret: password };
  });
}

export async function removeUser(userId: string) {
  return attempt(async () => { await api(`/users/${id(userId)}`, 'DELETE'); });
}
