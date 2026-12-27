import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { pool, transaction } from '../db.js';
import { pointSchema } from '../geo.js';
import { docSchema } from '../http/docs.js';
import { badRequest, conflict, unauthorized } from '../http/errors.js';
import { limitRate } from '../http/rate-limit.js';
import { storableText } from '../http/text.js';
import { hashPassword, passwordMatches } from './passwords.js';
import { createToken, type Role } from './tokens.js';

// "admin" is missing on purpose: nobody can sign up as an admin.
const registerSchema = z.object({
  role: z.enum(['customer', 'restaurant', 'rider']),
  name: storableText().trim().min(1).max(100),
  email: z.email().max(200).toLowerCase(),
  password: z.string().min(8).max(200),
  location: pointSchema.optional().describe('Required for restaurants'),
});
const loginSchema = z.object({ email: z.email().toLowerCase(), password: z.string().min(1).max(200) });

async function register(input: z.infer<typeof registerSchema>): Promise<string> {
  if (input.role === 'restaurant' && !input.location) {
    throw badRequest('location: required for a restaurant');
  }
  const passwordHash = await hashPassword(input.password);
  return transaction(async (tx) => {
    const user = await tx.query<{ id: string }>(
      `INSERT INTO users (role, name, email, password_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [input.role, input.name, input.email, passwordHash],
    );
    const id = user.rows[0]?.id;
    if (!id) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    if (input.role === 'rider') await tx.query('INSERT INTO riders (id) VALUES ($1)', [id]);
    if (input.role === 'restaurant') {
      await tx.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3)', [
        id, input.location!.lat, input.location!.lng,
      ]);
    }
    return id;
  });
}

/** Creates the admin from environment variables, because sign-up cannot make one. */
export async function seedAdmin(): Promise<void> {
  if (!config.adminEmail || !config.adminPassword) return;
  await pool.query(
    `INSERT INTO users (role, name, email, password_hash) VALUES ('admin', 'Admin', $1, $2)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash WHERE users.role = 'admin'`,
    [config.adminEmail.toLowerCase(), await hashPassword(config.adminPassword)],
  );
}

export function registerAuthRoutes(app: FastifyInstance): void {
  app.post(
    '/api/auth/register',
    { schema: { tags: ['auth'], summary: 'Create an account', body: docSchema(registerSchema) } },
    async (request, reply) => {
      const input = registerSchema.parse(request.body);
      const id = await register(input);
      return reply.status(201).send({ id, role: input.role, token: createToken({ id, role: input.role }) });
    },
  );

  app.post(
    '/api/auth/login',
    { schema: { tags: ['auth'], summary: 'Get a token', body: docSchema(loginSchema) } },
    async (request, reply) => {
      await limitRate('login', request.ip, reply);
      const input = loginSchema.parse(request.body);
      const found = await pool.query<{ id: string; role: Role; password_hash: string | null }>(
        'SELECT id, role, password_hash FROM users WHERE email = $1',
        [input.email],
      );
      const user = found.rows[0];
      // One message for both cases, so nobody can test which emails exist.
      if (!user?.password_hash || !(await passwordMatches(input.password, user.password_hash))) {
        throw unauthorized('Email or password is wrong');
      }
      return { id: user.id, role: user.role, token: createToken(user) };
    },
  );
}
