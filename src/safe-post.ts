import http from 'http';
import https from 'https';
import { lookup } from 'dns';
import type { LookupFunction } from 'net';
import { checkAddr, INTERNAL_ENDPOINT } from './url-guard.js';

// checks the very address the socket connects to, so a changed DNS answer cannot slip past the guard
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 4);
    try { addresses.forEach(a => checkAddr(a.address)); } catch (e) { return callback(e as Error, '', 4); }
    if (options.all) return (callback as any)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

// POSTs and returns the status code. Redirects are not followed.
export function safePost(url: string, headers: Record<string, string>, body: string, timeoutMs: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.request(url, {
      method: 'POST',
      headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
      agent: false,
      signal: AbortSignal.timeout(timeoutMs),
      ...(url !== INTERNAL_ENDPOINT && { lookup: publicLookup }),
    }, res => {
      res.resume(); // only the status matters
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end(body);
  });
}
