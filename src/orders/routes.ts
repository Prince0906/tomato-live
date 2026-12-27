import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireActor } from '../auth/tokens.js';
import { docSchema, secured } from '../http/docs.js';
import { badRequest } from '../http/errors.js';
import { limitRate } from '../http/rate-limit.js';
import { createOrder, createOrderSchema, parseCreateOrder } from './create.js';
import { getPosition } from '../riders/locations.js';
import { etaSeconds } from '../tracking/eta.js';
import { findOrderFor, toJson } from './model.js';
import { changeStatus } from './status.js';

export const orderParams = z.object({ id: z.uuid() });
const statusSchema = z.object({
  status: z
    .string()
    .trim()
    .toUpperCase()
    .pipe(z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'])),
});

const keyHeader = {
  type: 'object',
  required: ['idempotency-key'],
  properties: { 'idempotency-key': { type: 'string', maxLength: 200 } },
};

export function registerOrderRoutes(app: FastifyInstance): void {
  app.post(
    '/api/orders',
    {
      schema: {
        tags: ['orders'], security: secured, headers: keyHeader, body: docSchema(createOrderSchema),
        summary: 'Place an order (customer). Repeating a key returns the original order',
      },
    },
    async (request, reply) => {
      const actor = requireActor(request, 'customer');
      await limitRate('orders', actor.id, reply);
      const key = request.headers['idempotency-key'];
      if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
        throw badRequest('Idempotency-Key: header is required, up to 200 characters');
      }
      const { order, created } = await createOrder(actor.id, key, parseCreateOrder(request.body));
      return reply.status(created ? 201 : 200).send(toJson(order));
    },
  );

  app.get(
    '/api/orders/:id',
    { schema: { tags: ['orders'], security: secured, summary: 'Read an order', params: docSchema(orderParams) } },
    async (request) => {
      const actor = requireActor(request);
      const { id } = orderParams.parse(request.params);
      const order = await findOrderFor(actor, id);
      const position = order.rider_id ? await getPosition(order.rider_id) : null;
      return { ...toJson(order), eta_seconds: etaSeconds(order, position) };
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['orders'], security: secured, params: docSchema(orderParams), body: docSchema(statusSchema),
        summary: 'Move an order: READY, PICKED_UP, DELIVERED or CANCELLED',
      },
    },
    async (request) => {
      const actor = requireActor(request);
      const { id } = orderParams.parse(request.params);
      const { status } = statusSchema.parse(request.body);
      const { order } = await changeStatus(id, actor, status);
      return toJson(order);
    },
  );
}
