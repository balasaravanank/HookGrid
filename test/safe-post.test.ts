import { test } from 'node:test';
import assert from 'node:assert';
import { safePost } from '../src/safe-post.js';

test('refuses to connect to a name that resolves to a private address', async () => {
  await assert.rejects(safePost('http://localhost:1/', {}, '{}', 2000), /endpoint_url_not_allowed/);
});
