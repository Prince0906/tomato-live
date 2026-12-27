import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/** Turns a Zod schema into the JSON Schema that OpenAPI needs, so docs match validation. */
export function docSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return rest;
}

export const secured = [{ bearerAuth: [] }];

const errorResponse = {
  description:
    '400 invalid input, 401 no valid token, 403 not allowed, 404 not found, 409 wrong state, ' +
    '422 idempotency key reused or wrong amount, 429 rate limited',
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' }, details: { nullable: true } },
    },
  },
};

export async function registerDocs(app: FastifyInstance): Promise<void> {
  // Route schemas are for documentation only. Handlers validate with Zod, so
  // there is one set of rules and one error format.
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  // Every API route can fail in the same way, so describe it once instead of on each route.
  app.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/api')) return;
    const success = { description: route.method === 'POST' ? 'Success (201 when something was created)' : 'Success' };
    route.schema = { ...route.schema, response: { '2xx': success, '4xx': errorResponse } };
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live',
        version: '1.0.0',
        description:
          'Order dispatch and live tracking. Errors always look like ' +
          '`{"error": {"code", "message", "details"}}`.',
      },
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
      },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
}
