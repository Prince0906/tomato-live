import { newRedis, redis } from '../redis.js';

// A Redis connection that subscribes can do nothing else, so it gets its own. All SSE
// clients in this process share it, instead of opening one connection per customer.
const subscriber = newRedis();
type Listener = (message: string) => void;
const listeners = new Map<string, Set<Listener>>();

subscriber.on('message', (channel: string, message: string) => {
  for (const listener of listeners.get(channel) ?? []) listener(message);
});

export const orderChannel = (orderId: string) => `order:${orderId}`;

/** Tells trackers to read the order again. The message carries no data, so it cannot be stale. */
export function announceOrderChange(orderId: string): void {
  redis.publish(orderChannel(orderId), 'changed').catch((error: Error) => console.error('publish failed:', error.message));
}

/** Listens to a channel. Returns a function that stops listening. */
export async function listen(channel: string, listener: Listener): Promise<() => void> {
  const existing = listeners.get(channel);
  if (existing) existing.add(listener);
  else listeners.set(channel, new Set([listener]));
  // Subscribing twice is harmless, and it means every caller waits until it is active.
  await subscriber.subscribe(channel);
  return () => {
    const group = listeners.get(channel);
    group?.delete(listener);
    if (group?.size === 0) {
      listeners.delete(channel);
      subscriber.unsubscribe(channel).catch(() => {});
    }
  };
}

export const closeSubscriber = () => subscriber.quit();
