import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createToken } from '../src/auth/tokens.js';
import { pool } from '../src/db.js';
import { type Actors, call, makeActors, paymentFor, placeOrder, sendWebhook, setStatus, start, stop } from './helpers.js';

let a: Actors;
let other: Actors;
before(async () => {
  await start();
  a = await makeActors();
  other = await makeActors();
});
after(stop);

test('eval actors have the exact shape in the brief', async () => {
  const made = await makeActors({ riders: 2, rider_capacity: 3 });
  assert.deepEqual(Object.keys(made), ['riders', 'restaurants', 'customers']);
  assert.deepEqual(Object.keys(made.riders[0]!), ['id', 'token', 'capacity']);
  assert.equal((made.riders[0] as unknown as { capacity: number }).capacity, 3);
});

test('register and login work, and nobody can register as admin', async () => {
  const account = { name: 'Asha', email: `${randomUUID()}@example.com`, password: 'long-enough' };
  assert.equal((await call('POST', '/api/auth/register', undefined, { ...account, role: 'customer' })).status, 201);
  assert.equal((await call('POST', '/api/auth/register', undefined, { ...account, role: 'customer' })).status, 409);
  assert.equal((await call('POST', '/api/auth/register', undefined, { ...account, role: 'admin' })).status, 400);
  assert.ok((await call('POST', '/api/auth/login', undefined, account)).body.token);
  assert.equal((await call('POST', '/api/auth/login', undefined, { ...account, password: 'wrong-pass' })).status, 401);
});

test('missing, invalid and wrong-role tokens are rejected', async () => {
  assert.equal((await call('POST', '/api/orders')).status, 401);
  assert.equal((await call('POST', '/api/orders', 'not-a-token')).status, 401);
  assert.equal((await call('POST', '/api/orders', a.riders[0]!.token, {})).status, 403);
});

test('order input is validated and names the field', async () => {
  const noRestaurant = await placeOrder(a, { restaurant_id: undefined });
  assert.equal(noRestaurant.status, 400);
  assert.equal(noRestaurant.body.error.details[0].field, 'restaurant_id');
  assert.equal((await placeOrder(a, { items: [] })).status, 400);
  assert.equal((await placeOrder(a, { items: [{ price: -5 }] })).status, 400);
  assert.equal((await placeOrder(a, { restaurant_id: randomUUID() })).status, 404);
  const noKey = await call('POST', '/api/orders', a.customers[0]!.token, { restaurant_id: a.restaurants[0]!.id, total: 5 });
  assert.equal(noKey.status, 400);
});

test('text the database cannot store is a 400, not a 500', async () => {
  assert.equal((await placeOrder(a, { items: [{ name: 'a\u0000b', price: 5 }] })).status, 400);
  assert.equal((await placeOrder(a, { items: [{ name: '\ud800', price: 5 }] })).status, 400);
  const order = (await placeOrder(a)).body;
  assert.equal((await sendWebhook(paymentFor(order, 'a\u0000b'))).status, 400);
  assert.equal((await call('GET', '/api/orders/%zz', a.customers[0]!.token)).body.error.code, 'BAD_REQUEST');
  assert.equal((await call('GET', '/api/riders/nearby?lat=&lng=', a.restaurants[0]!.token)).status, 400);
});

test('total comes from items, or from total when items have no prices', async () => {
  assert.equal((await placeOrder(a)).body.total, 199);
  assert.equal((await placeOrder(a, { items: [{ price: 0.1, qty: 3 }] })).body.total, 0.3);
  assert.equal((await placeOrder(a, { items: undefined, total: 250.75 })).body.total, 250.75);
});

test('20 identical requests at once create one order', async () => {
  const key = randomUUID();
  const replies = await Promise.all(Array.from({ length: 20 }, () => placeOrder(a, {}, key)));
  assert.equal(new Set(replies.map((r) => r.body.id)).size, 1);
  assert.equal(replies.filter((r) => r.status === 201).length, 1);
  assert.equal((await placeOrder(a, { total: 1, items: [] }, key)).status, 422);
  assert.notEqual((await placeOrder(other, {}, key)).body.id, replies[0]!.body.id);
});

test('only people on the order can see or change it', async () => {
  const order = (await placeOrder(a)).body;
  assert.equal((await call('GET', `/api/orders/${order.id}`, a.customers[0]!.token)).status, 200);
  assert.equal((await call('GET', `/api/orders/${order.id}`, other.customers[0]!.token)).status, 403);
  assert.equal((await setStatus(order.id, other.restaurants[0]!.token, 'CANCELLED')).status, 403);
  assert.equal((await call('GET', `/api/orders/${randomUUID()}`, a.customers[0]!.token)).status, 404);
  assert.equal((await call('GET', '/api/orders/abc', a.customers[0]!.token)).status, 400);
});

test('orders follow the state machine', async () => {
  const [customer, restaurant] = [a.customers[0]!.token, a.restaurants[0]!.token];
  const admin = createToken({ id: randomUUID(), role: 'admin' });
  const order = (await placeOrder(a)).body;
  assert.equal((await setStatus(order.id, restaurant, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await setStatus(order.id, restaurant, 'READY')).status, 409);
  assert.equal((await setStatus(order.id, customer, 'READY')).status, 403);
  await sendWebhook(paymentFor(order));
  assert.equal((await setStatus(order.id, restaurant, 'accepted')).status, 200);
  assert.equal((await setStatus(order.id, admin, 'DELIVERED')).status, 409);
  assert.equal((await setStatus(order.id, restaurant, 'READY')).body.status, 'READY');
  assert.equal((await setStatus(order.id, customer, 'CANCELLED')).status, 403);
  assert.equal((await setStatus(order.id, admin, 'PICKED_UP')).body.error.code, 'NO_RIDER');
  const cancelled = await setStatus(order.id, restaurant, 'CANCELLED');
  assert.equal(cancelled.body.refund_due, true);
  assert.equal((await setStatus(order.id, restaurant, 'READY')).status, 409);
  assert.equal((await setStatus(order.id, restaurant, 'nonsense')).status, 400);
});

test('payment accepts the order once', async () => {
  const order = (await placeOrder(a)).body;
  const event = paymentFor(order);
  assert.equal((await sendWebhook(event)).body.status, 'ACCEPTED');
  assert.equal((await sendWebhook(event)).body.duplicate, true);
  assert.equal((await sendWebhook({ ...event, extra: 1 })).status, 409);
});

test('10 copies of one payment at once count once', async () => {
  const order = (await placeOrder(a)).body;
  const event = paymentFor(order);
  const replies = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(event)));
  assert.ok(replies.every((r) => r.status === 200));
  assert.equal(replies.filter((r) => !r.body.duplicate).length, 1);
  const saved = await pool.query('SELECT refund_due FROM orders WHERE id = $1', [order.id]);
  assert.equal(saved.rows[0].refund_due, false);
});

test('forged, stale and wrong-amount payments leave the order PLACED', async () => {
  const order = (await placeOrder(a)).body;
  const event = paymentFor(order);
  const now = Math.floor(Date.now() / 1000);
  assert.equal((await sendWebhook(event, { secret: 'wrong' })).status, 401);
  assert.equal((await sendWebhook(event, { header: 'garbage' })).status, 401);
  assert.equal((await sendWebhook(event, { at: now - 400 })).body.error.code, 'STALE_SIGNATURE');
  assert.equal((await sendWebhook(event, { at: now + 400 })).status, 401);
  assert.equal((await sendWebhook({ ...event, data: { ...event.data, amount: 1 } })).status, 422);
  const seen = await call('GET', `/api/orders/${order.id}`, a.customers[0]!.token);
  assert.equal(seen.body.status, 'PLACED');
});

test('paying for a cancelled order keeps it cancelled and marks a refund', async () => {
  const order = (await placeOrder(a)).body;
  assert.equal((await setStatus(order.id, a.customers[0]!.token, 'CANCELLED')).body.refund_due, false);
  assert.equal((await sendWebhook(paymentFor(order))).body.status, 'CANCELLED');
  assert.equal((await call('GET', `/api/orders/${order.id}`, a.customers[0]!.token)).body.refund_due, true);
});
