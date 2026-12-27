import type { FastifyReply } from 'fastify';
import { redis } from '../redis.js';
import { ApiError } from './errors.js';

const WINDOW_SECONDS = 60;

/** Allowed calls per minute. Rider pings and the payment webhook are never limited. */
export const LIMITS = { support: 20, orders: 600, login: 20 };

/**
 * Counts calls in Redis, so all servers share one count. `who` is the user id, not the IP
 * address, because many customers can share one address. Only login uses the IP.
 */
export async function limitRate(name: keyof typeof LIMITS, who: string, reply: FastifyReply): Promise<void> {
  const now = Date.now() / 1000;
  const window = Math.floor(now / WINDOW_SECONDS);
  const key = `rate:${name}:${who}:${window}`;
  const replies = await redis.multi().incr(key).expire(key, WINDOW_SECONDS * 2).exec();
  const used = Number(replies?.[0]?.[1] ?? 0);
  const limit = LIMITS[name];
  reply.header('x-ratelimit-limit', limit).header('x-ratelimit-remaining', Math.max(0, limit - used));
  if (used > limit) {
    const wait = Math.ceil((window + 1) * WINDOW_SECONDS - now);
    reply.header('retry-after', wait);
    throw new ApiError(429, 'RATE_LIMITED', `Too many requests. Try again in ${wait} seconds`, { limit, retry_after: wait });
  }
}
