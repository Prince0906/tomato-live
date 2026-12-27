import { distanceKm, type Point } from '../geo.js';
import { dropoffPoint, type OrderRow, restaurantPoint } from '../orders/model.js';

// Assumptions, not facts from the brief. Real values would come from past deliveries.
const ROAD_FACTOR = 1.3; // roads are longer than a straight line
const SPEED_KMH = 20;
export const SECONDS_PER_STOP = 120;

export const travelSeconds = (from: Point, to: Point) => ((distanceKm(from, to) * ROAD_FACTOR) / SPEED_KMH) * 3600;

/** Seconds until delivery. Null when there is no rider position to base it on. */
export function etaSeconds(order: OrderRow, rider: Point | null): number | null {
  if (order.status === 'DELIVERED') return 0;
  if (order.status === 'CANCELLED' || !order.rider_id || !rider) return null;
  const dropoff = dropoffPoint(order);
  if (order.status === 'PICKED_UP') return Math.round(travelSeconds(rider, dropoff) + SECONDS_PER_STOP);
  const restaurant = restaurantPoint(order);
  return Math.round(travelSeconds(rider, restaurant) + travelSeconds(restaurant, dropoff) + 2 * SECONDS_PER_STOP);
}
