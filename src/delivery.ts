import { createHmac } from 'crypto';

export const MAX_ATTEMPTS = 8;

export function sign(deliveryId: string, timestamp: number, rawBody: string, secret: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const content = `${deliveryId}.${timestamp}.${rawBody}`;
  return 'v1,' + createHmac('sha256', key).update(content).digest('base64');
}

// full jitter: random delay up to 2^attempts seconds, capped at 300s
export function backoffMs(attempts: number): number {
  return Math.random() * Math.min(300, Math.pow(2, attempts)) * 1000;
}

// a 4xx will not fix itself, except timeout (408) and throttling (429)
export function isPermanent(statusCode: number | null): boolean {
  return statusCode !== null && statusCode >= 400 && statusCode < 500
    && statusCode !== 408 && statusCode !== 429;
}

export function isDead(attempts: number, statusCode: number | null): boolean {
  return attempts >= MAX_ATTEMPTS || isPermanent(statusCode);
}
