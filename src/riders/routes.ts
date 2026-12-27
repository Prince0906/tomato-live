import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { type Actor, requireActor } from '../auth/tokens.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import { acceptOffer, listOffers } from '../dispatch/offers.js';
import { MAX_LAT, pointSchema } from '../geo.js';
import { docSchema, secured } from '../http/docs.js';
import { forbidden, notFound } from '../http/errors.js';
import { toJson } from '../orders/model.js';
import { findOnlineRiders, getPosition, saveLocation } from './locations.js';

const riderParams = z.object({ id: z.uuid() });
const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() });
const nearbyQuery = z.object({
  // Query values are text. An empty one must be an error, but Number('') is 0.
  lat: z.string().min(1).transform(Number).pipe(z.number().min(-MAX_LAT).max(MAX_LAT)),
  lng: z.string().min(1).transform(Number).pipe(z.number().min(-180).max(180)),
  radius_km: z.coerce.number().positive().max(50).default(config.searchRadiusKm),
});

/** The rider in the URL must be the rider in the token. */
function requireSelf(request: FastifyRequest): Actor {
  const actor = requireActor(request, 'rider');
  if (riderParams.parse(request.params).id !== actor.id) throw forbidden('You can only act as yourself');
  return actor;
}

export function registerRiderRoutes(app: FastifyInstance): void {
  const docs = (summary: string, extra = {}) => ({ schema: { tags: ['riders'], security: secured, summary, ...extra } });

  app.post(
    '/api/riders/:id/location',
    docs('Send a location ping, about every 5 seconds', { params: docSchema(riderParams), body: docSchema(pointSchema) }),
    async (request) => {
      const rider = requireSelf(request);
      await saveLocation(rider.id, pointSchema.parse(request.body));
      return { ok: true };
    },
  );

  app.get('/api/riders/:id/offers', docs('Offers waiting for this rider', { params: docSchema(riderParams) }),
    async (request) => ({ offers: await listOffers(requireSelf(request).id) }));

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    docs('Accept an offer within 30 seconds', { params: docSchema(offerParams) }),
    async (request) => {
      const rider = requireSelf(request);
      const { offerId } = offerParams.parse(request.params);
      const order = await acceptOffer(offerId, rider.id);
      return { offer_id: offerId, order_id: order.id, accepted: true, order: toJson(order) };
    },
  );

  app.get('/api/riders/:id', docs('Rider position, load, and whether they are online', { params: docSchema(riderParams) }),
    async (request) => {
      const actor = requireActor(request, 'rider', 'admin');
      const { id } = riderParams.parse(request.params);
      if (actor.role === 'rider' && actor.id !== id) throw forbidden('You can only read yourself');
      const found = await pool.query<{ load: number; capacity: number }>('SELECT load, capacity FROM riders WHERE id = $1', [id]);
      if (!found.rows[0]) throw notFound('Rider not found');
      const position = await getPosition(id);
      return { id, ...found.rows[0], online: position?.online ?? false, position };
    });

  app.get('/api/riders/nearby', docs('Online riders near a point, nearest first (restaurant or admin)', { querystring: docSchema(nearbyQuery) }),
    async (request) => {
      requireActor(request, 'restaurant', 'admin');
      const { radius_km, ...center } = nearbyQuery.parse(request.query);
      return { riders: (await findOnlineRiders(center, radius_km)).slice(0, 50) };
    });
}
