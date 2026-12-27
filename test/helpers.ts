import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { migrate, pool } from '../src/db.js';
import { queue } from '../src/dispatch/queue.js';
import { sign } from '../src/payments/signature.js';
import { redis } from '../src/redis.js';
import { closeSubscriber } from '../src/tracking/events.js';

config.evalHooksEnabled = true;
export const HOME = { lat: 12.9716, lng: 77.5946 };
export type TestActor = { id: string; token: string };
export type Actors = { riders: TestActor[]; restaurants: TestActor[]; customers: TestActor[] };

export let app: FastifyInstance;

export async function start(): Promise<void> {
  await migrate();
  // Tests own the local database, so each file starts clean.
  await pool.query('TRUNCATE users, restaurants, riders, orders, offers, payment_events CASCADE');
  await redis.flushdb();
  app = await buildApp();
}
export async function stop(): Promise<void> {
  await app.close();
  await queue.close();
  await pool.end();
  await redis.quit();
  await closeSubscriber();
}

export async function call(method: 'GET' | 'POST', url: string, token?: string, payload?: unknown, headers = {}) {
  const response = await app.inject({
    method, url,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...headers },
    ...(payload !== undefined && { payload: payload as object }),
  });
  return { status: response.statusCode, body: response.json() };
}

export async function makeActors(counts: object = {}, near = HOME): Promise<Actors> {
  const made = await call('POST', '/api/eval/actors', undefined, { riders: 1, restaurants: 1, customers: 1, near, ...counts });
  return made.body;
}

export async function placeOrder(a: Actors, body: object = {}, key: string = randomUUID()) {
  return call('POST', '/api/orders', a.customers[0]!.token,
    { restaurant_id: a.restaurants[0]!.id, items: [{ name: 'Dosa', price: 99.5, quantity: 2 }], ...body },
    { 'idempotency-key': key });
}

export async function sendWebhook(event: object, opts: { secret?: string; at?: number; header?: string } = {}) {
  const raw = JSON.stringify(event);
  const at = opts.at ?? Math.floor(Date.now() / 1000);
  const response = await app.inject({
    method: 'POST', url: '/api/payments/webhook', payload: raw,
    headers: {
      'content-type': 'application/json',
      'x-signature': opts.header ?? `t=${at},v1=${sign(opts.secret ?? config.webhookSecret, at, raw)}`,
    },
  });
  return { status: response.statusCode, body: response.json() };
}

export const paymentFor = (order: { id: string; total: number }, id: string = randomUUID()) => ({
  id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total },
});

export const setStatus = (orderId: string, token: string, status: string) =>
  call('POST', `/api/orders/${orderId}/status`, token, { status });

export async function readyOrder(a: Actors): Promise<{ id: string; total: number }> {
  const order = (await placeOrder(a)).body;
  await sendWebhook(paymentFor(order));
  await setStatus(order.id, a.restaurants[0]!.token, 'READY');
  return order;
}
