import type { OrderStatus } from '../orders/model.js';
import type { DelayReason } from './delay.js';

// Shared by the template answers and the tools, so both say the same thing.

export const STATUS_SENTENCES: Record<OrderStatus, string> = {
  PLACED: 'Your order is placed and waiting for payment.',
  ACCEPTED: 'The restaurant has accepted your order and is preparing it.',
  READY: 'Your food is ready at the restaurant.',
  PICKED_UP: 'Your rider has picked up your order and is on the way.',
  DELIVERED: 'Your order has been delivered.',
  CANCELLED: 'Your order was cancelled.',
};

export const EXPLANATIONS: Record<DelayReason, string> = {
  AWAITING_PAYMENT: 'We have not received the payment yet, so the restaurant has not started.',
  KITCHEN_DELAY: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is waiting because no rider nearby is free yet.',
  RIDER_DELAY: 'The rider is taking longer than expected.',
  ON_TIME: 'There is no delay on this order.',
};
