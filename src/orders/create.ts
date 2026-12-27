import { createHash } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../db.js';
import { type Point, pointAtDistance, pointSchema } from '../geo.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import { storableText } from '../http/text.js';
import { findOrder, type OrderRow } from './model.js';

const MAX_TOTAL = 1_000_000;
const DEFAULT_DROPOFF_KM = 2;

/** Accepts the camelCase and short names that clients commonly send. */
function useStandardNames(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  const { restaurantId, qty, ...rest } = input as Record<string, unknown>;
  return {
    ...rest,
    ...(rest.restaurant_id === undefined && restaurantId !== undefined && { restaurant_id: restaurantId }),
    ...(rest.quantity === undefined && qty !== undefined && { quantity: qty }),
  };
}

const itemSchema = z.object({
  name: storableText().max(200).optional(),
  price: z.number().min(0).max(MAX_TOTAL).optional(),
  quantity: z.number().int().min(1).max(1000).default(1),
});

export const createOrderSchema = z.object({
  restaurant_id: z.uuid(),
  items: z.array(itemSchema).max(100).default([]),
  total: z.number().positive().max(MAX_TOTAL).optional(),
  dropoff: pointSchema.optional(),
});
type CreateOrder = z.infer<typeof createOrderSchema>;

export function parseCreateOrder(body: unknown): CreateOrder {
  const input = useStandardNames(body) as { items?: unknown };
  if (Array.isArray(input?.items)) input.items = input.items.map(useStandardNames);
  return createOrderSchema.parse(input);
}

/** Works in paise (whole numbers), because 0.1 + 0.2 is not 0.3 in floating point. */
export function orderTotal(input: Pick<CreateOrder, 'items' | 'total'>): number {
  const allPriced = input.items.length > 0 && input.items.every((item) => item.price !== undefined);
  const paise = allPriced
    ? input.items.reduce((sum, item) => sum + Math.round(item.price! * 100) * item.quantity, 0)
    : Math.round((input.total ?? 0) * 100);
  if (paise <= 0) throw badRequest('total: send items with prices, or a total above 0');
  if (paise > MAX_TOTAL * 100) throw badRequest(`total: must be at most ${MAX_TOTAL}`);
  return paise / 100;
}

async function dropoffOrDefault(input: CreateOrder): Promise<Point> {
  const found = await pool.query<Point>('SELECT lat, lng FROM restaurants WHERE id = $1', [input.restaurant_id]);
  const restaurant = found.rows[0];
  if (!restaurant) throw notFound('Restaurant not found');
  return input.dropoff ?? pointAtDistance(restaurant, DEFAULT_DROPOFF_KM, Math.PI / 4);
}

export async function createOrder(customerId: string, key: string, input: CreateOrder) {
  const total = orderTotal(input);
  const dropoff = await dropoffOrDefault(input);
  const bodyHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

  // The unique (customer_id, idempotency_key) makes this safe when the same request
  // arrives twice at once: the second insert waits for the first, then does nothing.
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO orders (customer_id, restaurant_id, items, total, dropoff_lat, dropoff_lng, idempotency_key, body_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (customer_id, idempotency_key) DO NOTHING RETURNING id`,
    [customerId, input.restaurant_id, JSON.stringify(input.items), total, dropoff.lat, dropoff.lng, key, bodyHash],
  );
  if (inserted.rows[0]) return { order: await findOrder(pool, inserted.rows[0].id), created: true };
  return { order: await findOriginal(customerId, key, bodyHash), created: false };
}

async function findOriginal(customerId: string, key: string, bodyHash: string): Promise<OrderRow> {
  const found = await pool.query<{ id: string }>(
    'SELECT id FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, key],
  );
  const order = await findOrder(pool, found.rows[0]!.id);
  if (order.body_hash !== bodyHash) {
    throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different body');
  }
  return order;
}
