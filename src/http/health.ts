import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { pool } from '../db.js';
import { redis } from '../redis.js';

/** Returns "ok", or a short error code. Never the message, which can contain a host name. */
async function check(probe: Promise<unknown>): Promise<string> {
  const timeout = new Promise((_, reject) => setTimeout(() => reject({ code: 'TIMEOUT' }), 3000));
  try {
    await Promise.race([probe, timeout]);
    return 'ok';
  } catch (error) {
    return `error: ${(error as { code?: string }).code ?? 'UNKNOWN'}`;
  }
}

export function registerHealth(app: FastifyInstance): void {
  app.get('/health', { schema: { tags: ['ops'], summary: 'Health check' } }, async (_request, reply) => {
    const [database, redisState] = await Promise.all([
      check(pool.query('SELECT 1 FROM schema_migrations LIMIT 1')),
      check(redis.ping()),
    ]);
    const healthy = database === 'ok' && redisState === 'ok';
    return reply.status(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'unavailable',
      version: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? 'local',
      database,
      redis: redisState,
      settings: {
        jwt_secret: config.jwtSecretIsSet ? 'set' : 'random until restart',
        eval_hooks: config.evalHooksEnabled,
        llm: Boolean(config.llmApiKey),
        admin: Boolean(config.adminEmail && config.adminPassword),
      },
    });
  });
  app.get('/', { schema: { hide: true } }, async (_request, reply) => reply.redirect('/docs'));
}
