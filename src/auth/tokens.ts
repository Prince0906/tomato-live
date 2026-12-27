import type { FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config.js';
import { forbidden, unauthorized } from '../http/errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export type Actor = { id: string; role: Role };

const claimsSchema = z.object({
  sub: z.uuid(),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
});

export function createToken(actor: Actor): string {
  return jwt.sign({ role: actor.role }, config.jwtSecret, { subject: actor.id, expiresIn: '7d' });
}

export function verifyToken(token: string): Actor {
  try {
    // Naming the algorithm stops a token from choosing its own, such as "none".
    const claims = claimsSchema.parse(jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }));
    return { id: claims.sub, role: claims.role };
  } catch {
    throw unauthorized('Token is invalid or expired');
  }
}

/** Reads the caller from the Authorization header. With `roles`, others get 403. */
export function requireActor(request: FastifyRequest, ...roles: Role[]): Actor {
  const [scheme, token] = (request.headers.authorization ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw unauthorized('Send an "Authorization: Bearer <token>" header');
  }
  const actor = verifyToken(token);
  if (roles.length > 0 && !roles.includes(actor.role)) {
    throw forbidden(`This action is for: ${roles.join(', ')}`);
  }
  return actor;
}
