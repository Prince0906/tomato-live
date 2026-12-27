import { pool } from '../db.js';
import type { OrderRow } from '../orders/model.js';
import { queueDispatch, queueWakeUp } from './queue.js';

const WAITING = `status = 'READY' AND rider_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')`;

/**
 * Queues orders that still have no rider. Orders under 5 minutes old retry every 2 seconds.
 * Older ones slow down to every 30, so a pile of old orders cannot crowd out new ones.
 */
export async function queueWaitingOrders(): Promise<void> {
  const waiting = await pool.query<{ id: string }>(
    `UPDATE orders SET next_dispatch_at = now() + CASE
        WHEN ready_at > now() - interval '5 minutes' THEN interval '2 seconds' ELSE interval '30 seconds' END
     WHERE id IN (
       SELECT id FROM orders o WHERE ${WAITING} AND next_dispatch_at <= now()
       ORDER BY next_dispatch_at LIMIT 300 FOR UPDATE SKIP LOCKED
     ) RETURNING id`,
  );
  for (const order of waiting.rows) queueDispatch(order.id);
}

/**
 * A rider just got a free slot, so try the longest-waiting orders in the same area at once.
 * 0.1 degrees is about 11 km: a rough box that is cheap to check. Dispatch does the exact search.
 */
export async function queueOrdersNear(finished: OrderRow): Promise<void> {
  const waiting = await pool.query<{ id: string }>(
    `SELECT o.id FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE ${WAITING} AND abs(r.lat - $1) < 0.1 AND abs(r.lng - $2) < 0.1
     ORDER BY o.ready_at LIMIT 3`,
    [finished.restaurant_lat, finished.restaurant_lng],
  );
  for (const order of waiting.rows) queueWakeUp(order.id);
}
