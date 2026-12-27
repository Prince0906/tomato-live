import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createToken, type Role } from '../auth/tokens.js';
import { config } from '../config.js';
import { transaction } from '../db.js';
import { pointSchema, randomPointNear } from '../geo.js';
import { docSchema } from '../http/docs.js';
import { notFound } from '../http/errors.js';
import { saveLocation } from '../riders/locations.js';
import { checkIntegrity } from './integrity.js';

const count = z.number().int().min(0).max(1000).default(0);
const actorsSchema = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: pointSchema,
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

const newIds = (n: number) => Array.from({ length: n }, () => randomUUID());

async function createActors(input: z.infer<typeof actorsSchema>) {
  const ids = {
    rider: newIds(input.riders),
    restaurant: newIds(input.restaurants),
    customer: newIds(input.customers),
  };
  const spots = ids.restaurant.map(() => randomPointNear(input.near, 0, 0.1));
  const batch = randomUUID();

  await transaction(async (tx) => {
    for (const [role, list] of Object.entries(ids)) {
      await tx.query(
        `INSERT INTO users (id, role, name) SELECT id, $2, 'Eval ' || $2 FROM unnest($1::uuid[]) AS id`,
        [list, role],
      );
    }
    await tx.query(
      'INSERT INTO riders (id, capacity, eval_batch) SELECT id, $2, $3 FROM unnest($1::uuid[]) AS id',
      [ids.rider, input.rider_capacity, batch],
    );
    await tx.query(
      `INSERT INTO restaurants (id, lat, lng, eval_batch)
       SELECT id, lat, lng, $4 FROM unnest($1::uuid[], $2::float8[], $3::float8[]) AS t (id, lat, lng)`,
      [ids.restaurant, spots.map((p) => p.lat), spots.map((p) => p.lng), batch],
    );
  });
  // After the commit, so dispatch never sees a rider that is not in the database yet.
  await Promise.all(ids.rider.map((id) => saveLocation(id, randomPointNear(input.near, 0.3, 2))));
  return ids;
}

export function registerEvalRoutes(app: FastifyInstance): void {
  app.get(
    '/api/eval/integrity',
    { schema: { tags: ['eval'], summary: 'Count double assignments and overloaded riders in the database (needs EVAL_HOOKS_ENABLED=true)' } },
    async () => {
      if (!config.evalHooksEnabled) throw notFound('Eval hooks are disabled');
      return checkIntegrity();
    },
  );

  app.post(
    '/api/eval/actors',
    { schema: { tags: ['eval'], summary: 'Create test actors (needs EVAL_HOOKS_ENABLED=true)', body: docSchema(actorsSchema) } },
    async (request, reply) => {
      if (!config.evalHooksEnabled) throw notFound('Eval hooks are disabled');
      const input = actorsSchema.parse(request.body);
      const ids = await createActors(input);
      const withToken = (role: Role) => (id: string) => ({ id, token: createToken({ id, role }) });
      return reply.status(201).send({
        riders: ids.rider.map((id) => ({ ...withToken('rider')(id), capacity: input.rider_capacity })),
        restaurants: ids.restaurant.map(withToken('restaurant')),
        customers: ids.customer.map(withToken('customer')),
      });
    },
  );
}
