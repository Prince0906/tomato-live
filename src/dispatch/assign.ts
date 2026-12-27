import type { PoolClient } from 'pg';
import { config } from '../config.js';
import { pool, transaction } from '../db.js';
import { findOrder, type OrderRow, restaurantPoint } from '../orders/model.js';
import { findOnlineRiders } from '../riders/locations.js';
import { queueExpiry } from './queue.js';

const needsRider = (order: OrderRow) => order.status === 'READY' && order.rider_id === null;

/**
 * Picks and locks one rider with a free slot. Riders this order has asked least often come
 * first, so everyone gets a turn before anyone is asked twice. Then nearest first.
 *
 * FOR UPDATE locks the chosen rider, so two workers cannot fill the same last slot.
 * SKIP LOCKED moves on to the next rider instead of waiting for a busy one.
 */
async function lockBestRider(tx: PoolClient, orderId: string, nearestFirst: string[]): Promise<string | null> {
  const picked = await tx.query<{ id: string }>(
    `SELECT r.id
     FROM unnest($2::uuid[]) WITH ORDINALITY AS near (id, rank)
     JOIN riders r ON r.id = near.id
     CROSS JOIN (SELECT s.eval_batch FROM orders o JOIN restaurants s ON s.id = o.restaurant_id WHERE o.id = $1) AS shop
     WHERE r.load < r.capacity
     ORDER BY (SELECT count(*) FROM offers past WHERE past.order_id = $1 AND past.rider_id = r.id),
              (r.eval_batch IS NOT DISTINCT FROM shop.eval_batch) DESC, -- test riders serve their own test run first
              near.rank
     LIMIT 1
     FOR UPDATE OF r SKIP LOCKED`,
    [orderId, nearestFirst],
  );
  return picked.rows[0]?.id ?? null;
}

/** Offers a READY order to one rider. Returns the offer id, or null if nobody is free. */
export async function dispatchOrder(orderId: string): Promise<string | null> {
  const order = await findOrder(pool, orderId);
  if (!needsRider(order)) return null;
  const riders = await findOnlineRiders(restaurantPoint(order), config.searchRadiusKm);
  if (riders.length === 0) return null;

  const offerId = await transaction(async (tx) => {
    // Lock, then check again: the order may have changed since the read above.
    // The lock order is always order first, then rider, so transactions cannot deadlock.
    if (!needsRider(await findOrder(tx, orderId, true))) return null;
    const pending = await tx.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
    if (pending.rowCount) return null;

    const riderId = await lockBestRider(tx, orderId, riders.map((rider) => rider.id));
    if (!riderId) return null;

    // The slot is taken now, not on accept. So a rider can never hold more offers than
    // they could accept.
    await tx.query('UPDATE riders SET load = load + 1 WHERE id = $1', [riderId]);
    const offer = await tx.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, expires_at)
       VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3)) RETURNING id`,
      [orderId, riderId, config.offerSeconds],
    );
    return offer.rows[0]!.id;
  });
  if (offerId) queueExpiry(offerId);
  return offerId;
}
