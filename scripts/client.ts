import { createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

export type Actor = { id: string; token: string };
export type Actors = { riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] };
export type Reply = { status: number; body: any; ms: number };

/** Uses --url, then LIVE_URL, then localhost. Adds https:// when it is missing. */
export function baseUrl(): string {
  const flag = process.argv.indexOf('--url');
  const value = (flag > 0 && process.argv[flag + 1]) || process.env.LIVE_URL || 'http://localhost:3000';
  return (value.startsWith('http') ? value : `https://${value}`).replace(/\/$/, '');
}
const BASE = baseUrl();
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

export async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const started = performance.now();
  const response = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON, for example the docs page. Keep the text.
  }
  return { status: response.status, body: parsed, ms: performance.now() - started };
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);

export function pay(order: { id: string; total: number }, opts: { id?: string; at?: number; secret?: string; amount?: number } = {}) {
  const raw = JSON.stringify({
    id: opts.id ?? `evt_${randomUUID()}`, type: 'payment.succeeded',
    data: { order_id: order.id, amount: opts.amount ?? order.total },
  });
  const at = opts.at ?? nowSeconds();
  const v1 = createHmac('sha256', opts.secret ?? SECRET).update(`${at}.${raw}`).digest('hex');
  return call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${at},v1=${v1}` });
}

export const placeOrder = (customer: Actor, restaurant: Actor, key: string = randomUUID(), body: object = {}) =>
  call('POST', '/api/orders', customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Thali', price: 180, quantity: 1 }], ...body }, { 'idempotency-key': key });

export const setStatus = (id: string, actor: Actor, status: string) =>
  call('POST', `/api/orders/${id}/status`, actor.token, { status });

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export { BASE };
