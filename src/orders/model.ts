import type { Actor } from '../auth/tokens.js';
import type { Db } from '../db.js';
import { pool } from '../db.js';
import type { Point } from '../geo.js';
import { forbidden, notFound } from '../http/errors.js';

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export const isFinal = (status: OrderStatus) => status === 'DELIVERED' || status === 'CANCELLED';

export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  items: unknown[];
  total: string; // Postgres returns numeric as text, to avoid rounding
  dropoff_lat: number;
  dropoff_lng: number;
  restaurant_lat: number;
  restaurant_lng: number;
  refund_due: boolean;
  body_hash: string;
  created_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  updated_at: Date;
};

export const ORDER_WITH_PLACES = `
  SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng
  FROM orders o JOIN restaurants r ON r.id = o.restaurant_id`;

/** With `lock`, no other transaction can change the order until this one ends. */
export async function findOrder(db: Db, id: string, lock = false): Promise<OrderRow> {
  const found = await db.query<OrderRow>(
    `${ORDER_WITH_PLACES} WHERE o.id = $1 ${lock ? 'FOR UPDATE OF o' : ''}`,
    [id],
  );
  const order = found.rows[0];
  if (!order) throw notFound('Order not found');
  return order;
}

export const restaurantPoint = (o: OrderRow): Point => ({ lat: o.restaurant_lat, lng: o.restaurant_lng });
export const dropoffPoint = (o: OrderRow): Point => ({ lat: o.dropoff_lat, lng: o.dropoff_lng });

/** True for the people who are part of this order, and for admins. */
export function isParty(order: OrderRow, actor: Actor): boolean {
  if (actor.role === 'admin') return true;
  return [order.customer_id, order.restaurant_id, order.rider_id].includes(actor.id);
}

/** Loads an order the caller may read. A rider may also read an order offered to them. */
export async function findOrderFor(actor: Actor, id: string): Promise<OrderRow> {
  const order = await findOrder(pool, id);
  if (isParty(order, actor)) return order;
  if (actor.role === 'rider') {
    const offer = await pool.query(
      `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > now()`,
      [id, actor.id],
    );
    if (offer.rowCount) return order;
  }
  throw forbidden('This order is not yours');
}

export function toJson(order: OrderRow) {
  return {
    id: order.id,
    status: order.status,
    total: Number(order.total),
    items: order.items,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    pickup: restaurantPoint(order),
    dropoff: dropoffPoint(order),
    refund_due: order.refund_due,
    created_at: order.created_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    updated_at: order.updated_at,
  };
}
