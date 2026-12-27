import { Redis } from 'ioredis';
import { config } from './config.js';

// family 0 lets DNS return IPv4 or IPv6. Railway's private network can be IPv6 only.
const options = { family: 0, maxRetriesPerRequest: null } as const;

/** For BullMQ, which opens and closes its own connections. */
export const queueConnection = { url: config.redisUrl, ...options };

/** Creates a separate connection. Pub/sub and blocking queue reads each need their own. */
export function newRedis(): Redis {
  const client = new Redis(config.redisUrl, options);
  client.on('error', (error: Error) => console.error('redis error:', error.message));
  return client;
}

export const redis = newRedis();
