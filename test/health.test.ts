import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { app, start, stop } from './helpers.js';

before(start);
after(stop);

test('health reports a working database and redis', async () => {
  const response = await app.inject('/health');
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, 'ok');
});

test('docs load', async () => {
  assert.equal((await app.inject('/docs/')).statusCode, 200);
  assert.ok((await app.inject('/docs/json')).json().openapi);
});

test('unknown routes and broken JSON use the one error format', async () => {
  const missing = await app.inject('/nope');
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'NOT_FOUND');

  const broken = await app.inject({
    method: 'POST',
    url: '/nope',
    headers: { 'content-type': 'application/json' },
    payload: '{oops',
  });
  assert.ok(broken.statusCode === 400 || broken.statusCode === 404);
  assert.ok(broken.json().error.code);
});
