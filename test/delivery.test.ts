import { test } from 'node:test';
import assert from 'node:assert';
import { sign, backoffMs, isDead } from '../src/delivery.js';

test('sign matches the golden vector', () => {
  assert.strictEqual(
    sign('d1', 1700000000, '{"a":1}', 'whsec_dGVzdHNlY3JldA=='),
    'v1,OYhctj0IJuji9OEFz/SXiXUxRLFHoz5Zo2EDa/skxaM='
  );
});

test('backoff stays within min(300, 2^attempts) seconds and uses the whole range', () => {
  for (const attempts of [1, 2, 5, 8, 9, 20]) {
    const cap = Math.min(300, 2 ** attempts) * 1000;
    const samples = Array.from({ length: 1000 }, () => backoffMs(attempts));
    assert.ok(samples.every(ms => ms >= 0 && ms <= cap), `attempt ${attempts} out of range`);
    // without this a cap that is too low would pass
    assert.ok(Math.max(...samples) > cap * 0.9, `attempt ${attempts} never near ${cap}ms`);
  }
});

test('a permanent 4xx is dead at once; 408, 429, 500 and network errors are retried', () => {
  for (const code of [400, 401, 404, 410]) assert.ok(isDead(1, code), String(code));
  for (const code of [408, 429, 500, 503, null]) assert.ok(!isDead(1, code), String(code));
  assert.ok(isDead(8, 500));
  assert.ok(!isDead(7, 500));
});
