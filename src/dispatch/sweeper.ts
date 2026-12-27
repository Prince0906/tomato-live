import { pool } from '../db.js';
import { removeOfflineRiders } from '../riders/locations.js';
import { expireOffer } from './offers.js';
import { takeBackFromOfflineRiders } from './takeback.js';
import { queueWaitingOrders } from './waiting.js';

const EVERY_MS = 2000;

/** Closes offers whose expiry job was late or lost. */
async function expireOverdueOffers(): Promise<void> {
  const overdue = await pool.query<{ id: string }>(
    `SELECT id FROM offers WHERE status = 'PENDING' AND expires_at <= clock_timestamp() LIMIT 200`,
  );
  for (const offer of overdue.rows) await expireOffer(offer.id);
}

export async function sweep(): Promise<void> {
  await expireOverdueOffers();
  await takeBackFromOfflineRiders();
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
