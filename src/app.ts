import Fastify, { type FastifyInstance } from 'fastify';
import { registerAuthRoutes } from './auth/routes.js';
import { registerEvalRoutes } from './eval/routes.js';
import { registerDocs } from './http/docs.js';
import { registerErrorHandling } from './http/errors.js';
import { registerHealth } from './http/health.js';
import { registerOrderRoutes } from './orders/routes.js';
import { registerPaymentRoutes } from './payments/webhook.js';
import { registerRiderRoutes } from './riders/routes.js';
import { registerSupportRoutes } from './support/routes.js';
import { registerTrackingRoutes } from './tracking/routes.js';

/** Builds the HTTP API without listening, so tests can use it too. */
export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'warn',
      serializers: {
        // The tracking URL can contain a login token, which must not end up in logs.
        req: (request) => ({ method: request.method, url: request.url.replace(/token=[^&]+/, 'token=REDACTED') }),
      },
    },
    trustProxy: true,
  });

  // Some clients send "Content-Type: application/json" with no body, for example
  // when accepting an offer. Treat that as no body instead of an error.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, text, done) => {
    if (text === '') return done(null, undefined);
    try {
      done(null, JSON.parse(text as string));
    } catch {
      done(Object.assign(new Error('Body is not valid JSON'), { statusCode: 400 }));
    }
  });

  registerErrorHandling(app);
  await registerDocs(app);
  registerHealth(app);
  registerAuthRoutes(app);
  registerOrderRoutes(app);
  await registerPaymentRoutes(app);
  registerRiderRoutes(app);
  registerTrackingRoutes(app);
  registerSupportRoutes(app);
  registerEvalRoutes(app);
  return app;
}
