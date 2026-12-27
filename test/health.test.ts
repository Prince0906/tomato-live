import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { migrate, pool } from '../src/db.js';
import { redis } from '../src/redis.js';

let app: FastifyInstance;
before(async () => {
  await migrate();
  app = await buildApp();
});
after(async () => {
  await app.close();
  await pool.end();
  await redis.quit();
});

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
