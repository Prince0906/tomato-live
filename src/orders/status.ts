import type { PoolClient } from 'pg';
import type { Actor, Role } from '../auth/tokens.js';
import { transaction } from '../db.js';
import { queueDispatch } from '../dispatch/queue.js';
import { queueOrdersNear } from '../dispatch/waiting.js';
import { conflict, forbidden } from '../http/errors.js';
import { announceOrderChange } from '../tracking/events.js';
import { findOrder, isFinal, isParty, type OrderRow, type OrderStatus } from './model.js';

/** For each target status: where an order may come from, and who may move it. */
const TRANSITIONS: Partial<Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>>> = {
  READY: { ACCEPTED: ['restaurant', 'admin'] },
  PICKED_UP: { READY: ['rider', 'admin'] },
  DELIVERED: { PICKED_UP: ['rider', 'admin'] },
  CANCELLED: {
    PLACED: ['customer', 'restaurant', 'admin'],
    ACCEPTED: ['customer', 'restaurant', 'admin'],
    READY: ['restaurant', 'admin'],
  },
};
/** Who may ask for a status at all. Asking for the current one is a harmless repeat (200). */
const MAY_REQUEST: Record<OrderStatus, Role[]> = {
  PLACED: ['customer', 'restaurant', 'admin'],
  ACCEPTED: ['restaurant', 'admin'],
  READY: ['restaurant', 'admin'],
  PICKED_UP: ['rider', 'admin'],
  DELIVERED: ['rider', 'admin'],
  CANCELLED: ['customer', 'restaurant', 'admin'],
};

/** Throws unless this move is legal for this caller. */
export function checkTransition(order: Pick<OrderRow, 'status' | 'rider_id'>, target: OrderStatus, role: Role): void {
  const from = order.status;
  // Only the payment webhook moves an order to ACCEPTED, so say that clearly.
  if (target === 'ACCEPTED' && from === 'PLACED') {
    throw conflict('PAYMENT_REQUIRED', 'The order is accepted automatically once payment succeeds');
  }
  const allowed = TRANSITIONS[target]?.[from];
  if (!allowed) throw conflict('ILLEGAL_TRANSITION', `An order cannot go from ${from} to ${target}`, { from, to: target });
  if (!allowed.includes(role)) throw forbidden(`A ${role} cannot move an order from ${from} to ${target}`);
  if (target === 'PICKED_UP' && !order.rider_id) throw conflict('NO_RIDER', 'No rider has accepted this order yet');
}

const TIME_COLUMN: Partial<Record<OrderStatus, string>> = {
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

/** Gives back the rider's slot, whether it was held by a pending offer or by the order itself. */
async function freeRiderSlot(tx: PoolClient, order: OrderRow): Promise<void> {
  const closed = await tx.query<{ rider_id: string }>(
    `UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id`,
    [order.id],
  );
  const riderId = order.rider_id ?? closed.rows[0]?.rider_id;
  if (riderId) await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
}

export async function changeStatus(orderId: string, actor: Actor, target: OrderStatus) {
  const result = await transaction(async (tx) => {
    // The row lock makes changes to one order happen one at a time.
    const order = await findOrder(tx, orderId, true);
    if (!isParty(order, actor)) throw forbidden('This order is not yours');
    if (!MAY_REQUEST[target].includes(actor.role)) throw forbidden(`A ${actor.role} cannot set ${target}`);
    if (order.status === target) return { order, changed: false };
    checkTransition(order, target, actor.role);

    if (target === 'DELIVERED' || target === 'CANCELLED') await freeRiderSlot(tx, order);
    await tx.query(
      `UPDATE orders SET status = $2, ${TIME_COLUMN[target]} = now(), updated_at = now(),
         next_dispatch_at = CASE WHEN $2 = 'READY' THEN now() END,
         -- Money was taken if payment was ever accepted, so cancelling means a refund.
         refund_due = refund_due OR ($2 = 'CANCELLED' AND accepted_at IS NOT NULL)
       WHERE id = $1`,
      [orderId, target],
    );
    return { order: await findOrder(tx, orderId), changed: true };
  });
  // After the commit. Queued earlier, a fast worker could look before READY is visible.
  if (result.changed && target === 'READY') queueDispatch(orderId);
  if (result.changed && isFinal(target)) {
    // Not awaited: the sweeper does the same work a little later if this fails.
    queueOrdersNear(result.order).catch((error: Error) => console.error('wake-up failed:', error.message));
  }
  if (result.changed) announceOrderChange(orderId);
  return result;
}
