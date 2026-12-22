import { lookup } from 'dns/promises';
import { isIPv4, isIPv6 } from 'net';

export const INTERNAL_ENDPOINT = process.env.INTERNAL_ENDPOINT ?? 'http://receiver:9090/sink';

const BLOCKED_HOSTS = new Set([
  'localhost', 'db', 'receiver', 'host.docker.internal', 'gateway.docker.internal',
]);

function blockedHostname(h: string): boolean {
  if (BLOCKED_HOSTS.has(h)) return true;
  return h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal');
}

function ipv4ToUint(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) | parseInt(o), 0) >>> 0;
}

function inRange(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToUint(ip) & mask) === (ipv4ToUint(base) & mask);
}

function isPrivateV4(ip: string): boolean {
  return inRange(ip, '0.0.0.0', 8)
    || inRange(ip, '10.0.0.0', 8)
    || inRange(ip, '100.64.0.0', 10)
    || inRange(ip, '127.0.0.0', 8)
    || inRange(ip, '169.254.0.0', 16)
    || inRange(ip, '172.16.0.0', 12)
    || inRange(ip, '192.168.0.0', 16)
    || inRange(ip, '198.18.0.0', 15)
    || inRange(ip, '224.0.0.0', 4)
    || inRange(ip, '240.0.0.0', 4);
}

function isPrivateV6(ip: string): boolean {
  const l = ip.toLowerCase();
  if (l === '::1' || l === '::') return true;
  if (/^f[cd]/i.test(l)) return true;   // fc00::/7
  if (/^fe[89ab]/i.test(l)) return true; // fe80::/10
  return false;
}

// unwrap ::ffff:a.b.c.d (dotted) or ::ffff:xxxx:xxxx (hex) to IPv4
function unwrapMapped(ip: string): string | null {
  const l = ip.toLowerCase();
  if (!l.startsWith('::ffff:')) return null;
  const rest = l.slice(7);
  if (isIPv4(rest)) return rest;
  const m = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (m) {
    const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return null;
}

export function checkAddr(addr: string): void {
  const v4 = unwrapMapped(addr);
  if (v4 !== null) { if (isPrivateV4(v4)) throw new Error('endpoint_url_not_allowed'); return; }
  if (isIPv4(addr) && isPrivateV4(addr)) throw new Error('endpoint_url_not_allowed');
  if (isIPv6(addr) && isPrivateV6(addr)) throw new Error('endpoint_url_not_allowed');
}

export async function assertPublicUrl(raw: string): Promise<void> {
  if (raw === INTERNAL_ENDPOINT) return;

  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error('endpoint_url_not_allowed'); }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error('endpoint_url_not_allowed');
  if (parsed.username || parsed.password)
    throw new Error('endpoint_url_not_allowed');

  const host = parsed.hostname;
  if (blockedHostname(host)) throw new Error('endpoint_url_not_allowed');

  if (isIPv4(host) || isIPv6(host)) { checkAddr(host); return; }

  // resolve all addresses — DNS rebinding: a public name can point private later
  const addrs = await lookup(host, { all: true });
  for (const { address } of addrs) checkAddr(address);
}
