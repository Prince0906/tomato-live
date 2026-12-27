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

export async function registerDocs(app: FastifyInstance): Promise<void> {
  // Route schemas are for documentation only. Handlers validate with Zod, so
  // there is one set of rules and one error format.
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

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
