import type { OrderStatus } from '../orders/model.js';
import type { DelayReason } from './delay.js';
import type { OrderFacts } from './facts.js';

// Shared by the template answers and the tools, so both say the same thing.

export const STATUS_SENTENCES: Record<OrderStatus, string> = {
  PLACED: 'Your order is placed and waiting for payment.',
  ACCEPTED: 'The restaurant has accepted your order and is preparing it.',
  READY: 'Your food is ready at the restaurant.',
  PICKED_UP: 'Your rider has picked up your order and is on the way.',
  DELIVERED: 'Your order has been delivered.',
  CANCELLED: 'Your order was cancelled.',
};

const EXPLANATIONS: Record<DelayReason, string> = {
  AWAITING_PAYMENT: 'We have not received the payment yet, so the restaurant has not started.',
  KITCHEN_DELAY: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is waiting because no rider nearby is free yet.',
  RIDER_DELAY: 'The rider is taking longer than expected.',
  ON_TIME: 'There is no delay on this order.',
};

const PAST_EXPLANATIONS: Record<DelayReason, string> = {
  AWAITING_PAYMENT: 'The payment arrived late.',
  KITCHEN_DELAY: 'It was late because the restaurant took longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'It was late because no rider nearby was free at first.',
  RIDER_DELAY: 'It was late because the rider took longer than expected.',
  ON_TIME: 'No step took longer than expected.',
};

export function explainDelay({ status, delay_reason }: OrderFacts): string {
  if (!delay_reason) return 'Lateness does not apply, because the order was cancelled.';
  return (status === 'DELIVERED' ? PAST_EXPLANATIONS : EXPLANATIONS)[delay_reason];
}
