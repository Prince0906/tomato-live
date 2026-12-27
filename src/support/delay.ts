import type { OrderRow } from '../orders/model.js';
import { dropoffPoint, restaurantPoint } from '../orders/model.js';
import { SECONDS_PER_STOP, travelSeconds } from '../tracking/eta.js';

export type DelayReason =
  | 'AWAITING_PAYMENT' | 'KITCHEN_DELAY' | 'NO_RIDER_AVAILABLE' | 'RIDER_DELAY' | 'ON_TIME';

// Assumptions. An ops team would tune these from past orders.
const KITCHEN_SECONDS = 15 * 60;
const FIND_RIDER_SECONDS = 60;
const REACH_RESTAURANT_SECONDS = 15 * 60;
const TRIP_TOLERANCE = 1.5;

const expectedTripSeconds = (order: OrderRow) =>
  travelSeconds(restaurantPoint(order), dropoffPoint(order)) + SECONDS_PER_STOP;

export type DelayInput = { order: OrderRow; riderOnline: boolean; hasPendingOffer: boolean; now?: number };

/** Fixed rules, not the language model, so the same facts always give the same reason. */
export function delayReason({ order, riderOnline, hasPendingOffer, now = Date.now() }: DelayInput): DelayReason | null {
  const secondsSince = (time: Date | null) => (time ? (now - time.getTime()) / 1000 : 0);
  switch (order.status) {
    case 'PLACED':
      return 'AWAITING_PAYMENT';
    case 'ACCEPTED':
      return secondsSince(order.accepted_at) > KITCHEN_SECONDS ? 'KITCHEN_DELAY' : 'ON_TIME';
    case 'READY':
      if (!order.rider_id) {
        const waitingLong = secondsSince(order.ready_at) > FIND_RIDER_SECONDS;
        return waitingLong || !hasPendingOffer ? 'NO_RIDER_AVAILABLE' : 'ON_TIME';
      }
      return !riderOnline || secondsSince(order.assigned_at) > REACH_RESTAURANT_SECONDS ? 'RIDER_DELAY' : 'ON_TIME';
    case 'PICKED_UP': {
      const slowTrip = secondsSince(order.picked_up_at) > expectedTripSeconds(order) * TRIP_TOLERANCE;
      return !riderOnline || slowTrip ? 'RIDER_DELAY' : 'ON_TIME';
    }
    case 'DELIVERED':
      return pastDelay(order);
    case 'CANCELLED':
      return null; // neither late nor on time
  }
}

/** For a delivered order: the first step that took too long, from the saved times. */
function pastDelay(order: OrderRow): DelayReason {
  const seconds = (from: Date | null, to: Date | null) => (from && to ? (to.getTime() - from.getTime()) / 1000 : 0);
  if (seconds(order.accepted_at, order.ready_at) > KITCHEN_SECONDS) return 'KITCHEN_DELAY';
  if (seconds(order.ready_at, order.assigned_at) > FIND_RIDER_SECONDS) return 'NO_RIDER_AVAILABLE';
  const slowPickup = seconds(order.assigned_at, order.picked_up_at) > REACH_RESTAURANT_SECONDS;
  const slowTrip = seconds(order.picked_up_at, order.delivered_at) > expectedTripSeconds(order) * TRIP_TOLERANCE;
  return slowPickup || slowTrip ? 'RIDER_DELAY' : 'ON_TIME';
}
