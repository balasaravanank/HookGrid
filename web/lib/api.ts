import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

const API = process.env.API_URL ?? 'http://localhost:8080';
export const COOKIE = 'hg_session';

export class ApiError extends Error {
  constructor(public status: number, public code: string) { super(code); }
}

// calls HookGrid with the signed-in user's session; the token never reaches the browser
export async function api<T = any>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const token = (await cookies()).get(COOKIE)?.value;
  const res = await fetch(API + path, {
    method,
    cache: 'no-store',
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.ok) return data as T;
  if (res.status === 401 && path !== '/auth/login') redirect('/login');
  throw new ApiError(res.status, data?.error ?? `http_${res.status}`);
}

export interface Me { email: string; is_admin: boolean; project: string }
export interface Endpoint {
  id: string; url: string; active: boolean; rate_limit_per_sec: number;
  deliveries: Record<'pending' | 'in_flight' | 'delivered' | 'dead', number>;
  last_delivery_at: string | null;
}
export interface Delivery {
  id: string; endpoint_id: string; status: 'pending' | 'in_flight' | 'delivered' | 'dead';
  attempts: number; last_error: string | null; created_at: string;
}
export interface Attempt { attempt_no: number; status_code: number | null; error: string | null; duration_ms: number; created_at: string }
export interface Key { id: string; name: string; prefix: string; created_at: string; last_used_at: string | null; revoked_at: string | null }
export interface User { id: string; email: string; is_admin: boolean; project: string; created_at: string }
