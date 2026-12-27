import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { redis } from '../src/redis.js';
import { call, makeActors, placeOrder, start, stop } from './helpers.js';

before(start);
after(stop);

/** Makes the counter behave like a broken Redis. `answer` is what exec() returns. */
const breakRedis = (t: TestContext, answer: () => Promise<unknown>) =>
  t.mock.method(redis, 'multi', () => {
    const chain = { incr: () => chain, expire: () => chain, exec: answer };
    return chain as never;
  });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('an order goes through when Redis does not answer, and a late error is harmless', async (t) => {
  const a = await makeActors();
  // Fails after 1.3 seconds, when the request has already been let through. An error that
  // nobody handles would fail this test.
  breakRedis(t, () => sleep(1300).then(() => Promise.reject(new Error('Connection is closed'))));
  const started = Date.now();
  assert.equal((await placeOrder(a)).status, 201);
  const took = Date.now() - started;
  assert.ok(took >= 950 && took < 2000, `took ${took} ms`);
  await sleep(500);
});

test('a Redis error lets the request through at once', async (t) => {
  const a = await makeActors();
  breakRedis(t, () => Promise.reject(new Error('READONLY')));
  const started = Date.now();
  assert.equal((await placeOrder(a)).status, 201);
  assert.ok(Date.now() - started < 900);

  t.mock.restoreAll();
  breakRedis(t, async () => [[new Error('WRONGTYPE'), null], [null, 1]]);
  assert.equal((await placeOrder(a)).status, 201);
});

test('with Redis working, the 21st question in a minute gets 429', async () => {
  const a = await makeActors();
  if (new Date().getSeconds() >= 57) await sleep(4000); // stay inside one minute
  const statuses: number[] = [];
  for (let i = 0; i < 21; i += 1) {
    statuses.push((await call('POST', '/api/support/ask', a.customers[0]!.token, { question: 'where?' })).status);
  }
  // There is no order, so an allowed question is a 404.
  assert.deepEqual(statuses, [...Array(20).fill(404), 429]);
});
