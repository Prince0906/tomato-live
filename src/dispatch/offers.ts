import type { PoolClient } from 'pg';
import { pool, transaction } from '../db.js';
import { conflict, notFound } from '../http/errors.js';
import { findOrder } from '../orders/model.js';
import { announceOrderChange } from '../tracking/events.js';
import { queueDispatch } from './queue.js';

type OfferRow = { id: string; order_id: string; rider_id: string; status: string; overdue: boolean; order_status: string };

/**
 * Locks the offer's order, then reads the offer. Everything that changes an offer takes this
 * same order lock first, so accept, expiry and cancel for one order happen one at a time.
 */
async function lockOffer(tx: PoolClient, offerId: string): Promise<OfferRow | null> {
  const found = await tx.query<{ order_id: string }>('SELECT order_id FROM offers WHERE id = $1', [offerId]);
  if (!found.rows[0]) return null;
  await findOrder(tx, found.rows[0].order_id, true);
  // clock_timestamp() is the time right now. now() is when the transaction began, which
  // could be before the deadline if we waited for the lock.
  const offer = await tx.query<OfferRow>(
    `SELECT f.id, f.order_id, f.rider_id, f.status, f.expires_at <= clock_timestamp() AS overdue, o.status AS order_status
     FROM offers f JOIN orders o ON o.id = f.order_id WHERE f.id = $1`,
    [offerId],
  );
  return offer.rows[0]!;
}

export async function acceptOffer(offerId: string, riderId: string) {
  const { order, changed } = await transaction(async (tx) => {
    const offer = await lockOffer(tx, offerId);
    if (!offer || offer.rider_id !== riderId) throw notFound('Offer not found');
    if (offer.order_status === 'CANCELLED') throw conflict('OFFER_CLOSED', 'The order was cancelled');
    if (offer.status === 'CANCELLED') throw conflict('OFFER_CLOSED', 'You were offline too long, so the order was taken back');
    // Check the clock as well as the status: the expiry job may not have run yet.
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.overdue)) {
      throw conflict('OFFER_EXPIRED', 'The 30 seconds to accept this offer are over');
    }
    // An ACCEPTED offer falls through to the end, so repeating an accept is harmless.
    if (offer.status === 'PENDING') {
      await tx.query(`UPDATE offers SET status = 'ACCEPTED' WHERE id = $1`, [offerId]);
      // The rider's load does not change: the offer already reserved the slot.
      await tx.query(
        'UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now() WHERE id = $1',
        [offer.order_id, riderId],
      );
    }
    return { order: await findOrder(tx, offer.order_id), changed: offer.status === 'PENDING' };
  });
  if (changed) announceOrderChange(order.id); // trackers learn who the rider is
  return order;
}

/** Closes an overdue offer, frees the slot, and sends the order to the next rider. */
export async function expireOffer(offerId: string): Promise<void> {
  const orderId = await transaction(async (tx) => {
    const offer = await lockOffer(tx, offerId);
    if (!offer || offer.status !== 'PENDING' || !offer.overdue) return null;
    await tx.query(`UPDATE offers SET status = 'EXPIRED' WHERE id = $1`, [offerId]);
    await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [offer.rider_id]);
    return offer.order_id;
  });
  if (orderId) queueDispatch(orderId);
}

export async function listOffers(riderId: string) {
  const found = await pool.query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
    [riderId],
  );
  return found.rows;
}
