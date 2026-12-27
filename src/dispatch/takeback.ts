import { pool, transaction } from '../db.js';
import { findOrder } from '../orders/model.js';
import { findLongOfflineRiders } from '../riders/locations.js';
import { announceOrderChange } from '../tracking/events.js';
import { queueDispatch } from './queue.js';

/** Takes one order back from a rider who accepted it and disappeared. False if it should stay. */
export async function takeBackOrder(orderId: string, riderId: string): Promise<boolean> {
  const taken = await transaction(async (tx) => {
    // Pick-up takes this same order lock, so only one of the two can win.
    const order = await findOrder(tx, orderId, true);
    if (order.status !== 'READY' || order.rider_id !== riderId) return false;
    // Check again: the rider may have come back while we waited for the lock.
    if ((await findLongOfflineRiders([riderId])).length === 0) return false;

    // This locks the rider row. Order first, then rider, like everywhere else.
    await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
    await tx.query(`UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'ACCEPTED'`, [orderId]);
    await tx.query(
      `UPDATE orders SET rider_id = NULL, assigned_at = NULL, next_dispatch_at = now(), updated_at = now()
       WHERE id = $1`,
      [orderId],
    );
    return true;
  });
  if (taken) {
    queueDispatch(orderId);
    announceOrderChange(orderId); // trackers stop following the old rider
  }
  return taken;
}

/** Finds orders that wait for pick-up by a rider who has been offline too long. */
export async function takeBackFromOfflineRiders(): Promise<void> {
  const assigned = await pool.query<{ id: string; rider_id: string }>(
    `SELECT id, rider_id FROM orders WHERE status = 'READY' AND rider_id IS NOT NULL`,
  );
  const gone = new Set(await findLongOfflineRiders([...new Set(assigned.rows.map((order) => order.rider_id))]));
  for (const order of assigned.rows) {
    if (gone.has(order.rider_id)) await takeBackOrder(order.id, order.rider_id);
  }
}
