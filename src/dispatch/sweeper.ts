import { pool } from '../db.js';
import { removeOfflineRiders } from '../riders/locations.js';
import { expireOffer } from './offers.js';
import { queueDispatch } from './queue.js';

const EVERY_MS = 2000;

/** Closes offers whose expiry job was late or lost. */
async function expireOverdueOffers(): Promise<void> {
  const overdue = await pool.query<{ id: string }>(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() LIMIT 200`,
  );
  for (const offer of overdue.rows) await expireOffer(offer.id);
}

/**
 * Queues orders that still have no rider. Orders under 5 minutes old retry every 2 seconds.
 * Older ones slow down to every 30, so a pile of old orders cannot crowd out new ones.
 */
async function queueWaitingOrders(): Promise<void> {
  const waiting = await pool.query<{ id: string }>(
    `UPDATE orders SET next_dispatch_at = now() + CASE
        WHEN ready_at > now() - interval '5 minutes' THEN interval '2 seconds' ELSE interval '30 seconds' END
     WHERE id IN (
       SELECT id FROM orders o
       WHERE status = 'READY' AND rider_id IS NULL AND next_dispatch_at <= now()
         AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
       ORDER BY next_dispatch_at LIMIT 300
       FOR UPDATE SKIP LOCKED
     ) RETURNING id`,
  );
  for (const order of waiting.rows) queueDispatch(order.id);
}

export async function sweep(): Promise<void> {
  await expireOverdueOffers();
  await queueWaitingOrders();
  await removeOfflineRiders();
}

/** Runs sweep() again and again. Waits for one to finish before planning the next. */
export function startSweeper(): () => void {
  let timer: NodeJS.Timeout;
  let stopped = false;
  const loop = async () => {
    await sweep().catch((error: Error) => console.error('sweep failed:', error.message));
    if (!stopped) timer = setTimeout(loop, EVERY_MS);
  };
  timer = setTimeout(loop, EVERY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
