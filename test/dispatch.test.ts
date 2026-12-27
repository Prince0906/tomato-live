import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Worker } from 'bullmq';
import { pool } from '../src/db.js';
import { dispatchOrder } from '../src/dispatch/assign.js';
import { expireOffer } from '../src/dispatch/offers.js';
import { sweep } from '../src/dispatch/sweeper.js';
import { checkIntegrity } from '../src/eval/integrity.js';
import { takeBackOrder } from '../src/dispatch/takeback.js';
import { queue } from '../src/dispatch/queue.js';
import { queueOrdersNear } from '../src/dispatch/waiting.js';
import { findOrder } from '../src/orders/model.js';
import { startDispatch } from '../src/dispatch/worker.js';
import { pointAtDistance } from '../src/geo.js';
import { queueConnection, redis } from '../src/redis.js';
import { type Actors, call, makeActors, readyOrder, setStatus, start, stop, type TestActor } from './helpers.js';

// The worker is off for most tests, so each one controls exactly what runs and when.
before(start);
after(stop);

// Each test uses its own part of the world, so riders from other tests are out of range.
let area = 0;
const newArea = () => ({ lat: (area += 1), lng: 10 });

const ping = (rider: TestActor, point: object) => call('POST', `/api/riders/${rider.id}/location`, rider.token, point);
const offersOf = async (rider: TestActor) => (await call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers;
const accept = (rider: TestActor, offerId: string) => call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);
const loadOf = async (rider: TestActor) => (await pool.query('SELECT load FROM riders WHERE id = $1', [rider.id])).rows[0].load;
const makeOverdue = (offerId: string) =>
  pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [offerId]);

/** Two riders, the first one closer to the restaurant. */
async function nearAndFar(): Promise<{ a: Actors; near: TestActor; far: TestActor }> {
  const home = newArea();
  const a = await makeActors({ riders: 2, rider_capacity: 1 }, home);
  const [near, far] = a.riders as [TestActor, TestActor];
  await ping(near, pointAtDistance(home, 0.5, 0));
  await ping(far, pointAtDistance(home, 3, 0));
  return { a, near, far };
}

test('the nearest rider gets the offer, then the next one after it expires', async () => {
  const { a, near, far } = await nearAndFar();
  const order = await readyOrder(a);
  const first = await dispatchOrder(order.id);
  assert.deepEqual(await offersOf(near), [{ offer_id: first, order_id: order.id }]);
  assert.deepEqual(await offersOf(far), []);

  await makeOverdue(first!);
  await expireOffer(first!);
  assert.equal(await loadOf(near), 0);
  const second = await dispatchOrder(order.id);
  assert.deepEqual(await offersOf(far), [{ offer_id: second, order_id: order.id }]);

  // Everyone has been asked once, so a new round starts with the nearest rider.
  await makeOverdue(second!);
  await expireOffer(second!);
  assert.ok(await dispatchOrder(order.id));
  assert.equal((await offersOf(near)).length, 1);
});

test('a late accept is rejected even before the expiry job runs', async () => {
  const { a, near } = await nearAndFar();
  const order = await readyOrder(a);
  const offerId = (await dispatchOrder(order.id))!;
  await makeOverdue(offerId);
  const late = await accept(near, offerId);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  await expireOffer(offerId);
  assert.equal((await accept(near, offerId)).body.error.code, 'OFFER_EXPIRED');
});

test('20 accepts at once assign the order once and count one slot', async () => {
  const { a, near, far } = await nearAndFar();
  const order = await readyOrder(a);
  const offerId = (await dispatchOrder(order.id))!;
  const replies = await Promise.all(Array.from({ length: 20 }, (_, i) => accept(i % 2 ? far : near, offerId)));
  assert.ok(replies.every((r, i) => r.status === (i % 2 ? 404 : 200)));
  assert.equal(await loadOf(near), 1);
  const seen = await call('GET', `/api/orders/${order.id}`, a.customers[0]!.token);
  assert.equal(seen.body.rider_id, near.id);
  assert.equal(seen.body.status, 'READY');
});

test('accept racing with expiry has exactly one winner', async () => {
  const { a, near } = await nearAndFar();
  for (let round = 0; round < 15; round += 1) {
    const order = await readyOrder(a);
    const offerId = (await dispatchOrder(order.id))!;
    const owner = (await pool.query('SELECT rider_id FROM offers WHERE id = $1', [offerId])).rows[0].rider_id;
    assert.equal(owner, near.id);
    await pool.query(`UPDATE offers SET expires_at = clock_timestamp() + interval '4 ms' WHERE id = $1`, [offerId]);
    const expireSoon = async () => {
      for (let i = 0; i < 5; i += 1) await expireOffer(offerId);
    };
    const [reply] = await Promise.all([accept(near, offerId), expireSoon()]);
    await expireOffer(offerId);
    const accepted = reply.status === 200;
    const saved = (await pool.query('SELECT rider_id FROM orders WHERE id = $1', [order.id])).rows[0];
    assert.equal(saved.rider_id !== null, accepted);
    assert.equal(await loadOf(near), accepted ? 1 : 0);
    await setStatus(order.id, a.restaurants[0]!.token, 'CANCELLED');
    assert.equal(await loadOf(near), 0);
  }
});

test('one order dispatched 20 times at once gets one offer', async () => {
  const a = await makeActors({ riders: 10 }, newArea());
  const order = await readyOrder(a);
  const offers = await Promise.all(Array.from({ length: 20 }, () => dispatchOrder(order.id)));
  assert.equal(offers.filter(Boolean).length, 1);
});

test('30 orders dispatched at once never exceed capacity', async () => {
  const a = await makeActors({ riders: 5, rider_capacity: 2 }, newArea());
  const orders = await Promise.all(Array.from({ length: 30 }, () => readyOrder(a)));
  for (let round = 0; round < 3; round += 1) await Promise.all(orders.map((o) => dispatchOrder(o.id)));
  const loads = await Promise.all(a.riders.map(loadOf));
  assert.deepEqual(loads, [2, 2, 2, 2, 2]);
});

test('the database itself refuses a rider over capacity and a second offer', async () => {
  const { a, near, far } = await nearAndFar();
  await assert.rejects(pool.query('UPDATE riders SET load = capacity + 1 WHERE id = $1', [near.id]), /rider_load_within_capacity/);
  const order = await readyOrder(a);
  await dispatchOrder(order.id);
  await assert.rejects(
    pool.query('INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now())', [order.id, far.id]),
    /one_pending_offer_per_order/,
  );
});

test('cancelling during a pending offer frees the rider and closes the offer', async () => {
  const { a, near } = await nearAndFar();
  const order = await readyOrder(a);
  const offerId = (await dispatchOrder(order.id))!;
  assert.equal(await loadOf(near), 1);
  const [cancel, late] = await Promise.all([
    setStatus(order.id, a.restaurants[0]!.token, 'CANCELLED'),
    accept(near, offerId),
  ]);
  assert.equal(cancel.status, 200);
  assert.ok([200, 409].includes(late.status)); // either order is fine, but the end state is the same
  assert.equal(await loadOf(near), 0);
  assert.equal((await accept(near, offerId)).body.error.code, 'OFFER_CLOSED');
  assert.equal(await dispatchOrder(order.id), null);
});

test('delivery frees the slot, and only the assigned rider can deliver', async () => {
  const { a, near, far } = await nearAndFar();
  const order = await readyOrder(a);
  await accept(near, (await dispatchOrder(order.id))!);
  assert.equal((await setStatus(order.id, far.token, 'PICKED_UP')).status, 403);
  assert.equal((await setStatus(order.id, near.token, 'PICKED_UP')).status, 200);
  assert.equal((await setStatus(order.id, a.restaurants[0]!.token, 'CANCELLED')).status, 409);
  const twice = await Promise.all([1, 2, 3].map(() => setStatus(order.id, near.token, 'DELIVERED')));
  assert.ok(twice.every((r) => r.status === 200));
  assert.equal(await loadOf(near), 0);
});

test('a rider silent for 60 seconds is offline and gets no offers', async () => {
  const { a, near, far } = await nearAndFar();
  await redis.zadd('riders:last_seen', Date.now() - 61_000, near.id);
  assert.equal((await call('GET', `/api/riders/${near.id}`, near.token)).body.online, false);
  await dispatchOrder((await readyOrder(a)).id);
  assert.equal((await offersOf(near)).length, 0);
  assert.equal((await offersOf(far)).length, 1);
});

test('a rider cannot ping, list or accept as someone else', async () => {
  const { near, far } = await nearAndFar();
  assert.equal((await call('POST', `/api/riders/${near.id}/location`, far.token, { lat: 1, lng: 1 })).status, 403);
  assert.equal((await call('GET', `/api/riders/${near.id}/offers`, far.token)).status, 403);
  assert.equal((await ping(near, { lat: 86, lng: 0 })).status, 400);
});

test('the sweeper recovers orders and offers whose jobs were lost', async () => {
  const { a, near } = await nearAndFar();
  const order = await readyOrder(a);
  await sleepUntilQueued();
  await redis.flushdb(); // every queued job is gone
  const stopWorker = startDispatch();
  await ping(near, { lat: area, lng: 10 });
  await waitFor(async () => (await offersOf(near)).length === 1);
  const [offer] = await offersOf(near);
  await makeOverdue(offer.offer_id);
  await sweep();
  assert.equal((await accept(near, offer.offer_id)).body.error.code, 'OFFER_EXPIRED');
  await waitFor(async () => (await offersOf(near)).some((o: { order_id: string }) => o.order_id === order.id));
  await stopWorker();
});

test('a freed slot goes to a waiting order at once, even an old one', async () => {
  const home = newArea();
  const a = await makeActors({ rider_capacity: 1 }, home);
  const rider = a.riders[0]!;
  const first = await readyOrder(a);
  await accept(rider, (await dispatchOrder(first.id))!);
  const old = await readyOrder(a);
  await pool.query(`UPDATE orders SET ready_at = now() - interval '10 minutes', next_dispatch_at = now() + interval '30 seconds' WHERE id = $1`, [old.id]);
  const stopWorker = startDispatch();
  await setStatus(first.id, rider.token, 'PICKED_UP');
  await setStatus(first.id, rider.token, 'DELIVERED');
  const freedAt = Date.now();
  await waitFor(async () => (await offersOf(rider)).some((o: { order_id: string }) => o.order_id === old.id));
  assert.ok(Date.now() - freedAt < 1500);
  await stopWorker();
});

test('a wake-up is not dropped when a job for the order is already running', async () => {
  const a = await makeActors({ riders: 0 }, newArea());
  const order = await readyOrder(a);
  await sleepUntilQueued();
  // Take the job like a worker does, so it counts as running while the wake-up arrives.
  const worker = new Worker(queue.name, null, { connection: queueConnection });
  try {
    let running = await worker.getNextJob('test');
    while (running && running.data.orderId !== order.id) running = await worker.getNextJob('test');
    assert.equal(running?.id, `dispatch-${order.id}`);
    await queueOrdersNear(await findOrder(pool, order.id));
    await sleepUntilQueued();
    const waiting = await queue.getJobs(['waiting']);
    assert.equal(waiting.filter((job) => job.data.orderId === order.id).length, 1);
  } finally {
    await worker.close(); // an open worker would keep the test process alive
    await queue.obliterate({ force: true });
  }
});

const silentFor = (rider: TestActor, seconds: number) => redis.zadd('riders:last_seen', Date.now() - seconds * 1000, rider.id);
const orderRow = async (id: string) => (await pool.query('SELECT status, rider_id FROM orders WHERE id = $1', [id])).rows[0];

test('an order goes to the next rider when its rider is offline for over 5 minutes', async () => {
  const { a, near, far } = await nearAndFar();
  const order = await readyOrder(a);
  const offerId = (await dispatchOrder(order.id))!;
  await accept(near, offerId);
  await silentFor(near, 355); // offline for 4 minutes 55 seconds: too early
  await sweep();
  assert.equal((await orderRow(order.id)).rider_id, near.id);

  await silentFor(near, 365);
  await sweep();
  assert.deepEqual(await orderRow(order.id), { status: 'READY', rider_id: null });
  assert.equal(await loadOf(near), 0);
  const again = await accept(near, offerId);
  assert.deepEqual([again.status, again.body.error.code], [409, 'OFFER_CLOSED']);
  assert.equal((await setStatus(order.id, near.token, 'PICKED_UP')).status, 403);

  assert.equal((await accept(far, (await dispatchOrder(order.id))!)).status, 200);
  assert.equal((await setStatus(order.id, far.token, 'PICKED_UP')).status, 200);
  // Once the food is with the rider, the order stays with them.
  await silentFor(far, 9999);
  await sweep();
  assert.equal(await takeBackOrder(order.id, far.id), false);
  assert.deepEqual(await orderRow(order.id), { status: 'PICKED_UP', rider_id: far.id });
});

test('a rider with no saved last-seen time is not treated as gone', async () => {
  const { a, near } = await nearAndFar();
  const order = await readyOrder(a);
  await accept(near, (await dispatchOrder(order.id))!);
  await redis.zrem('riders:last_seen', near.id); // as if Redis lost its data
  await sweep();
  assert.equal((await orderRow(order.id)).rider_id, near.id);
  assert.ok(await redis.zscore('riders:last_seen', near.id)); // the count starts now
});

test('pick-up racing with taking the order back has exactly one winner', async () => {
  const { a, near } = await nearAndFar();
  for (let round = 0; round < 10; round += 1) {
    await silentFor(near, 0);
    const order = await readyOrder(a);
    await accept(near, (await dispatchOrder(order.id))!);
    await silentFor(near, 365);

    // Hold the order lock until both are waiting for it, so they really do collide.
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
    const pickUp = () => setStatus(order.id, near.token, 'PICKED_UP');
    const takeBack = () => takeBackOrder(order.id, near.id);
    const pickUpFirst = round % 2 === 0;
    let picked: ReturnType<typeof pickUp>;
    let taken: ReturnType<typeof takeBack>;
    if (pickUpFirst) picked = pickUp();
    else taken = takeBack();
    await waitForLockWaiters(1);
    if (pickUpFirst) taken = takeBack();
    else picked = pickUp();
    await waitForLockWaiters(2);
    await blocker.query('COMMIT');
    blocker.release();

    assert.equal((await picked!).status, pickUpFirst ? 200 : 403);
    assert.equal(await taken!, !pickUpFirst);
    assert.deepEqual(await orderRow(order.id),
      pickUpFirst ? { status: 'PICKED_UP', rider_id: near.id } : { status: 'READY', rider_id: null });
    assert.equal(await loadOf(near), pickUpFirst ? 1 : 0);
    if (pickUpFirst) await setStatus(order.id, near.token, 'DELIVERED');
    else await setStatus(order.id, a.restaurants[0]!.token, 'CANCELLED');
    assert.equal(await loadOf(near), 0);
  }
});

test('after all of the above, the database breaks no rule', async () => {
  const { total_orders, delivered_orders, ...violations } = await checkIntegrity();
  assert.ok(total_orders > 40 && delivered_orders > 0);
  assert.deepEqual(Object.values(violations), [0, 0, 0, 0, 0]);
});

test('the integrity check does notice a broken rule', async () => {
  const a = await makeActors({ rider_capacity: 1 }, newArea());
  await pool.query('UPDATE riders SET load = 1 WHERE id = $1', [a.riders[0]!.id]);
  assert.equal((await checkIntegrity()).riders_with_wrong_load, 1);
  const orders = [await readyOrder(a), await readyOrder(a)].map((o) => o.id);
  await pool.query('UPDATE orders SET rider_id = $1, assigned_at = now() WHERE id = ANY($2)', [a.riders[0]!.id, orders]);
  assert.equal((await checkIntegrity()).assignments_over_capacity_ever, 2);
});

const sleepUntilQueued = () => new Promise((resolve) => setTimeout(resolve, 100));
const waitForLockWaiters = (count: number) => waitFor(async () => {
  const waiting = await pool.query(
    `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
  return waiting.rowCount === count;
});
async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
