import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Actor, requireActor } from '../auth/tokens.js';
import { pool } from '../db.js';
import { docSchema, secured } from '../http/docs.js';
import { badRequest, notFound } from '../http/errors.js';
import { limitRate } from '../http/rate-limit.js';
import { answerQuestion } from './answer.js';
import { listDelays, loadFacts } from './facts.js';

const askSchema = z.object({
  question: z.string().trim().min(1).max(1000),
  order_id: z.uuid().optional().describe('Defaults to your latest order'),
});
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

function parseAsk(body: unknown) {
  const input = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  return askSchema.parse({ question: input.question ?? input.message, order_id: input.order_id ?? input.orderId });
}

async function latestOrderId(actor: Actor): Promise<string> {
  if (actor.role !== 'customer') throw badRequest('order_id: required unless you are a customer');
  const found = await pool.query<{ id: string }>(
    'SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1',
    [actor.id],
  );
  if (!found.rows[0]) throw notFound('You have no orders yet');
  return found.rows[0].id;
}

export function registerSupportRoutes(app: FastifyInstance): void {
  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['support'], security: secured, body: docSchema(askSchema),
        summary: 'Ask "where is my order?" or "why is it late?"',
      },
    },
    async (request, reply) => {
      const actor = requireActor(request);
      await limitRate('support', actor.id, reply);
      const input = parseAsk(request.body);
      const orderId = input.order_id ?? UUID.exec(input.question)?.[0] ?? (await latestOrderId(actor));
      const facts = await loadFacts(actor, orderId);
      const { answer, answered_by } = await answerQuestion(input.question, facts);
      return {
        answer, order_id: facts.order_id, status: facts.status,
        delay_reason: facts.delay_reason, eta_seconds: facts.eta_seconds, answered_by,
      };
    },
  );

  app.get(
    '/api/ops/delays',
    { schema: { tags: ['ops'], security: secured, summary: 'Unfinished orders with their delay reason (admin)' } },
    async (request) => {
      requireActor(request, 'admin');
      return listDelays();
    },
  );
}
