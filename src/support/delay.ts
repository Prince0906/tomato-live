import type { OrderRow } from '../orders/model.js';
import { dropoffPoint, restaurantPoint } from '../orders/model.js';
import { travelSeconds } from '../tracking/eta.js';

export type DelayReason =
  | 'AWAITING_PAYMENT' | 'KITCHEN_DELAY' | 'NO_RIDER_AVAILABLE' | 'RIDER_DELAY' | 'ON_TIME';

export const EXPLANATIONS: Record<DelayReason, string> = {
  AWAITING_PAYMENT: 'We have not received the payment yet, so the restaurant has not started.',
  KITCHEN_DELAY: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is waiting because no rider nearby is free yet.',
  RIDER_DELAY: 'The rider is taking longer than expected.',
  ON_TIME: 'There is no delay on this order.',
};

// Assumptions. An ops team would tune these from past orders.
const KITCHEN_SECONDS = 15 * 60;
const FIND_RIDER_SECONDS = 60;
const REACH_RESTAURANT_SECONDS = 15 * 60;
const TRIP_TOLERANCE = 1.5;

export type DelayInput = { order: OrderRow; riderOnline: boolean; hasPendingOffer: boolean; now?: number };

/** Fixed rules, not the language model, so the same facts always give the same reason. */
export function delayReason({ order, riderOnline, hasPendingOffer, now = Date.now() }: DelayInput): DelayReason {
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
      const expected = travelSeconds(restaurantPoint(order), dropoffPoint(order)) + 120;
      return !riderOnline || secondsSince(order.picked_up_at) > expected * TRIP_TOLERANCE ? 'RIDER_DELAY' : 'ON_TIME';
    }
    default:
      return 'ON_TIME'; // delivered or cancelled: nothing is waiting any more
  }
}
