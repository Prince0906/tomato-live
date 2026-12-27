import type { FastifyReply } from 'fastify';
import { redis } from '../redis.js';
import { ApiError } from './errors.js';

const WINDOW_SECONDS = 60;
const REDIS_WAIT_MS = 1000;

/** Allowed calls per minute. Rider pings and the payment webhook are never limited. */
export const LIMITS = { support: 20, orders: 600, login: 20 };

/** Adds 1 to the counter and returns it. Throws if Redis fails or is silent for 1 second. */
async function countCall(key: string): Promise<number> {
  const count = async () => {
    const replies = await redis.multi().incr(key).expire(key, WINDOW_SECONDS * 2).exec();
    const [error, used] = replies![0]!;
    if (error) throw error;
    return Number(used);
  };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Redis gave no answer within 1 second')), REDIS_WAIT_MS);
  });
  // race() also handles an error that arrives after the timeout, so it cannot crash the process.
  return Promise.race([count(), timeout]).finally(() => clearTimeout(timer));
}

/**
 * Counts calls in Redis, so all servers share one count. `who` is the user id, not the IP
 * address, because many customers can share one address. Only login uses the IP.
 * If Redis is down, the call goes through: taking orders matters more than limiting them.
 */
export async function limitRate(name: keyof typeof LIMITS, who: string, reply: FastifyReply): Promise<void> {
  const now = Date.now() / 1000;
  const window = Math.floor(now / WINDOW_SECONDS);
  const key = `rate:${name}:${who}:${window}`;
  let used: number;
  try {
    used = await countCall(key);
  } catch (error) {
    reply.log.warn({ limit: name, reason: (error as Error).message }, 'rate limit skipped');
    return;
  }
  const limit = LIMITS[name];
  reply.header('x-ratelimit-limit', limit).header('x-ratelimit-remaining', Math.max(0, limit - used));
  if (used > limit) {
    const wait = Math.ceil((window + 1) * WINDOW_SECONDS - now);
    reply.header('retry-after', wait);
    throw new ApiError(429, 'RATE_LIMITED', `Too many requests. Try again in ${wait} seconds`, { limit, retry_after: wait });
  }
}
