import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openStream } from '../scripts/sse.js';
import { dispatchOrder } from '../src/dispatch/assign.js';
import { sweep } from '../src/dispatch/sweeper.js';
import { createToken } from '../src/auth/tokens.js';
import { pool } from '../src/db.js';
import { pointAtDistance } from '../src/geo.js';
import { redis } from '../src/redis.js';
import { removeOfflineRiders } from '../src/riders/locations.js';
import { app, call, HOME, makeActors, paymentFor, placeOrder, sendWebhook, setStatus, start, stop } from './helpers.js';

let base = '';
before(async () => {
  await start();
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
after(stop);

test('a customer sees every status, the moving rider, and a shrinking ETA', async () => {
  const a = await makeActors();
  const [rider, restaurant, customer] = [a.riders[0]!, a.restaurants[0]!, a.customers[0]!];
  const order = (await placeOrder(a)).body;
  const ping = (km: number) =>
    call('POST', `/api/riders/${rider.id}/location`, rider.token, pointAtDistance(HOME, km, Math.PI / 4));

  const stream = await openStream(`${base}/api/orders/${order.id}/track?token=${customer.token}`);
  const first = await stream.waitFor((e) => e.type === 'snapshot');
  assert.deepEqual([first.order_id, first.status, first.rider, first.eta_seconds], [order.id, 'PLACED', null, null]);

  await sendWebhook(paymentFor(order));
  assert.ok(await stream.waitFor((e) => e.status === 'ACCEPTED'));
  await setStatus(order.id, restaurant.token, 'READY');
  const offerId = (await dispatchOrder(order.id))!;
  await call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);
  const assigned = await stream.waitFor((e) => e.status === 'READY' && e.rider);
  assert.equal(assigned.rider.id, rider.id);
  assert.ok(assigned.eta_seconds > 240 && assigned.eta_seconds < 3600);

  await setStatus(order.id, rider.token, 'PICKED_UP');
  assert.ok(await stream.waitFor((e) => e.status === 'PICKED_UP'));
  for (const km of [0.5, 1, 1.5]) await ping(km);
  await stream.waitFor((e) => e.type === 'location' && Math.abs(e.rider.lat - pointAtDistance(HOME, 1.5, Math.PI / 4).lat) < 1e-6);
  const etas = stream.events.filter((e) => e.type === 'location' && e.status === 'PICKED_UP').map((e) => e.eta_seconds);
  assert.equal(etas.length, 3);
  assert.ok(etas[0] > etas[1] && etas[1] > etas[2], `ETA should shrink: ${etas}`);

  await setStatus(order.id, rider.token, 'DELIVERED');
  await stream.done; // the server closes the stream after a final status
  assert.deepEqual([stream.events.at(-1).status, stream.events.at(-1).eta_seconds], ['DELIVERED', 0]);
});

test('repeated accepts send one event, and a silent rider disappears from the map', async () => {
  const a = await makeActors();
  const rider = a.riders[0]!;
  const order = (await placeOrder(a)).body;
  await sendWebhook(paymentFor(order));
  await setStatus(order.id, a.restaurants[0]!.token, 'READY');
  await redis.zadd('riders:last_seen', Date.now(), rider.id);
  const offerId = (await dispatchOrder(order.id))!;
  const owner = (await pool.query('SELECT rider_id FROM offers WHERE id = $1', [offerId])).rows[0].rider_id;
  const token = createToken({ id: owner, role: 'rider' });
  const stream = await openStream(`${base}/api/orders/${order.id}/track?token=${a.customers[0]!.token}`);
  await stream.waitFor((e) => e.type === 'snapshot');
  for (let i = 0; i < 4; i += 1) await call('POST', `/api/riders/${owner}/offers/${offerId}/accept`, token);
  await stream.waitFor((e) => e.rider);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stream.events.filter((e) => e.type === 'status').length, 1);

  await redis.zadd('riders:last_seen', Date.now() - 61_000, owner);
  await removeOfflineRiders();
  const gone = await stream.waitFor((e) => e.type === 'location');
  assert.deepEqual([gone.rider, gone.eta_seconds], [null, null]);
  stream.close();
});

test('the tracker follows the new rider after an order is taken back', async () => {
  const home = { lat: 40, lng: 10 };
  const a = await makeActors({ riders: 2, rider_capacity: 1 }, home);
  const [first, second] = [a.riders[0]!, a.riders[1]!];
  const ping = (rider: typeof first, km: number) =>
    call('POST', `/api/riders/${rider.id}/location`, rider.token, pointAtDistance(home, km, 0));
  const take = async (rider: typeof first) => {
    const offerId = await dispatchOrder(order.id);
    assert.equal((await call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token)).status, 200);
  };
  await ping(first, 0.5);
  await ping(second, 3);
  const order = (await placeOrder(a)).body;
  await sendWebhook(paymentFor(order));
  await setStatus(order.id, a.restaurants[0]!.token, 'READY');
  const stream = await openStream(`${base}/api/orders/${order.id}/track?token=${a.customers[0]!.token}`);
  await take(first);
  assert.ok(await stream.waitFor((e) => e.rider?.id === first.id));

  await redis.zadd('riders:last_seen', Date.now() - 365_000, first.id);
  await sweep();
  const lost = await stream.waitFor((e) => e.type === 'status' && e.status === 'READY' && e.rider === null);
  assert.equal(lost.eta_seconds, null);
  await take(second);
  assert.ok(await stream.waitFor((e) => e.type === 'status' && e.rider?.id === second.id));

  const before = stream.events.length;
  await ping(first, 0.1); // the old rider comes back: this customer must not see them
  await ping(second, 2);
  await stream.waitFor((e) => e.type === 'location' && e.rider?.id === second.id);
  assert.deepEqual(stream.events.slice(before).map((e) => e.rider.id), [second.id]);
  stream.close();
});

test('tracking needs a valid token from someone on the order', async () => {
  const a = await makeActors({ customers: 2 });
  const order = (await placeOrder(a)).body;
  const url = `/api/orders/${order.id}/track`;
  assert.equal((await call('GET', url)).status, 401);
  assert.equal((await call('GET', `${url}?token=bad`)).status, 401);
  assert.equal((await call('GET', url, a.customers[1]!.token)).status, 403);
});

test('a finished order sends one snapshot and closes', async () => {
  const a = await makeActors();
  const order = (await placeOrder(a)).body;
  await setStatus(order.id, a.customers[0]!.token, 'CANCELLED');
  const stream = await openStream(`${base}/api/orders/${order.id}/track`, { authorization: `Bearer ${a.customers[0]!.token}` });
  await stream.done;
  assert.deepEqual(stream.events.map((e) => [e.type, e.status]), [['snapshot', 'CANCELLED']]);
});
