import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor, verifyToken } from '../auth/tokens.js';
import { docSchema, secured } from '../http/docs.js';
import { findOrderFor } from '../orders/model.js';
import { orderParams } from '../orders/routes.js';
import { streamOrder } from './stream.js';

const trackQuery = z.object({
  token: z.string().optional().describe('For browsers: EventSource cannot send an Authorization header'),
});

export function registerTrackingRoutes(app: FastifyInstance): void {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['tracking'], security: secured, params: docSchema(orderParams), querystring: docSchema(trackQuery),
        summary: 'Live order status, rider position and ETA (Server-Sent Events)',
        description:
          'Each event is `data: {"type": "snapshot" | "status" | "location", "order_id", "status", ' +
          '"rider": {"id", "lat", "lng"} | null, "eta_seconds", "updated_at"}`. Closes after a final status.',
      },
    },
    async (request, reply) => {
      const { token } = trackQuery.parse(request.query);
      const actor = token && !request.headers.authorization ? verifyToken(token) : requireActor(request);
      const { id } = orderParams.parse(request.params);
      await findOrderFor(actor, id); // throws 403 or 404 before the stream starts

      reply.hijack(); // from here we write to the socket ourselves
      reply.raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no', // tells proxies to pass each event on at once
      });
      await streamOrder(id, reply.raw).catch((error: Error) => {
        request.log.error(error);
        reply.raw.end();
      });
    },
  );
}
