import type { Actor } from '../auth/tokens.js';
import { pool } from '../db.js';
import { ORDER_WITH_PLACES, findOrderFor, type OrderRow, type OrderStatus } from '../orders/model.js';
import { getPosition } from '../riders/locations.js';
import { etaSeconds } from '../tracking/eta.js';
import { type DelayReason, delayReason } from './delay.js';

export type OrderFacts = {
  order_id: string;
  status: OrderStatus;
  delay_reason: DelayReason | null;
  eta_seconds: number | null;
  rider_assigned: boolean;
};

async function factsAbout(order: OrderRow): Promise<OrderFacts> {
  const [position, offer] = await Promise.all([
    order.rider_id ? getPosition(order.rider_id) : null,
    pool.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()`, [order.id]),
  ]);
  return {
    order_id: order.id,
    status: order.status,
    delay_reason: delayReason({ order, riderOnline: position?.online ?? false, hasPendingOffer: Boolean(offer.rowCount) }),
    eta_seconds: etaSeconds(order, position),
    rider_assigned: order.rider_id !== null,
  };
}

/** Everything support may say about an order. Throws 403 or 404 when it is not the caller's. */
export async function loadFacts(actor: Actor, orderId: string): Promise<OrderFacts> {
  return factsAbout(await findOrderFor(actor, orderId));
}

/** For the operations team: every unfinished order from the last day, with its delay reason. */
export async function listDelays() {
  const active = await pool.query<OrderRow>(
    `${ORDER_WITH_PLACES}
     WHERE o.status NOT IN ('DELIVERED', 'CANCELLED') AND o.created_at > now() - interval '1 day'
     ORDER BY o.created_at DESC LIMIT 200`,
  );
  const orders = await Promise.all(active.rows.map(factsAbout));
  const counts: Partial<Record<DelayReason, number>> = {};
  for (const { delay_reason } of orders) {
    if (delay_reason) counts[delay_reason] = (counts[delay_reason] ?? 0) + 1;
  }
  return { counts, orders };
}
