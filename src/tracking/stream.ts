import type { ServerResponse } from 'node:http';
import { pool } from '../db.js';
import type { Point } from '../geo.js';
import { findOrder, isFinal, type OrderRow } from '../orders/model.js';
import { getPosition, riderChannel } from '../riders/locations.js';
import { etaSeconds } from './eta.js';
import { listen, orderChannel } from './events.js';

const HEARTBEAT_MS = 15_000;
type EventType = 'snapshot' | 'status' | 'location';

function trackingEvent(type: EventType, order: OrderRow, position: Point | null) {
  const rider = order.rider_id && position ? { id: order.rider_id, lat: position.lat, lng: position.lng } : null;
  return {
    type, order_id: order.id, status: order.status, rider,
    eta_seconds: etaSeconds(order, position), updated_at: new Date().toISOString(),
  };
}

/** Sends one order's changes to one client until the order ends or the client leaves. */
export async function streamOrder(orderId: string, response: ServerResponse): Promise<void> {
  let order: OrderRow;
  let position: Point | null = null;
  let followed: string | null = null; // the rider whose pings we listen to
  let stopRider: (() => void) | undefined;
  let stopOrder: (() => void) | undefined;
  let closed = false;

  const send = (type: EventType) => {
    if (!closed) response.write(`data: ${JSON.stringify(trackingEvent(type, order, position))}\n\n`);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    stopOrder?.();
    stopRider?.();
    response.end();
  };

  const onRiderMoved = (message: string) => {
    position = JSON.parse(message) as Point | null; // null: the rider went offline
    send('location'); // uses the order we already hold, so a ping costs no database read
  };

  async function refresh(type: EventType): Promise<void> {
    order = await findOrder(pool, orderId);
    if (order.rider_id !== followed && !isFinal(order.status)) {
      // First rider, or the order was taken back: forget the old rider before following a new one.
      stopRider?.();
      stopRider = undefined;
      position = null;
      followed = order.rider_id;
      if (followed) {
        stopRider = await listen(riderChannel(followed), onRiderMoved);
        position = await getPosition(followed);
      }
    }
    send(type);
    if (isFinal(order.status)) close();
    if (closed) stopRider?.(); // the client may have left while we were subscribing
  }

  // Changes are handled one after another, so statuses cannot arrive out of order.
  let work = Promise.resolve();
  const enqueue = (type: EventType) => {
    work = work.then(() => (closed ? undefined : refresh(type))).catch(close);
    return work;
  };

  // A comment line. It keeps proxies from closing a quiet connection.
  const heartbeat = setInterval(() => response.write(': ping\n\n'), HEARTBEAT_MS);
  response.on('close', close);
  // Subscribe before reading. The other way round, a change in between would be missed.
  stopOrder = await listen(orderChannel(orderId), () => enqueue('status'));
  if (closed) return stopOrder();
  await enqueue('snapshot');
}
