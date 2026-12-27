import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { transaction } from '../db.js';
import { docSchema } from '../http/docs.js';
import { ApiError, badRequest, conflict } from '../http/errors.js';
import { storableText } from '../http/text.js';
import { findOrder } from '../orders/model.js';
import { announceOrderChange } from '../tracking/events.js';
import { verifySignature } from './signature.js';

const eventSchema = z.object({
  id: storableText().min(1).max(200),
  type: z.string(),
  data: z.object({ order_id: z.uuid(), amount: z.number().positive() }),
});
type PaymentEvent = z.infer<typeof eventSchema>;

const toPaise = (amount: number | string) => Math.round(Number(amount) * 100);

/** Records the event and moves the order together, so a crash cannot leave half of it done. */
async function applyPayment(event: PaymentEvent, bodyHash: string) {
  return transaction(async (tx) => {
    const seen = await tx.query<{ body_hash: string }>('SELECT body_hash FROM payment_events WHERE id = $1', [event.id]);
    if (seen.rows[0]) return duplicate(seen.rows[0].body_hash, bodyHash);

    const order = await findOrder(tx, event.data.order_id, true);
    if (toPaise(event.data.amount) !== toPaise(order.total)) {
      throw new ApiError(422, 'AMOUNT_MISMATCH', 'Amount does not equal the order total');
    }
    // Two copies can both pass the check above. The primary key lets only one insert.
    const inserted = await tx.query(
      `INSERT INTO payment_events (id, order_id, amount, body_hash) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [event.id, order.id, event.data.amount, bodyHash],
    );
    if (inserted.rowCount === 0) {
      const first = await tx.query<{ body_hash: string }>('SELECT body_hash FROM payment_events WHERE id = $1', [event.id]);
      return duplicate(first.rows[0]!.body_hash, bodyHash);
    }

    if (order.status === 'PLACED') {
      await tx.query(
        `UPDATE orders SET status = 'ACCEPTED', accepted_at = now(), updated_at = now() WHERE id = $1`,
        [order.id],
      );
    } else {
      // Paid after cancelling, or paid twice. Either way we hold money we must return.
      await tx.query('UPDATE orders SET refund_due = true, updated_at = now() WHERE id = $1', [order.id]);
    }
    return { duplicate: false, order: await findOrder(tx, order.id) };
  });
}

function duplicate(firstHash: string, thisHash: string) {
  if (firstHash !== thisHash) throw conflict('EVENT_ID_REUSED', 'This event id was used with a different body');
  return { duplicate: true, order: null };
}

export async function registerPaymentRoutes(app: FastifyInstance): Promise<void> {
  // A separate scope, so only this route receives the raw bytes. The signature covers the
  // exact bytes sent. Parsing and re-encoding JSON could change them.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, raw, done) => done(null, raw));

    scope.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['payments'], summary: 'Signed payment events from the provider', body: docSchema(eventSchema),
          headers: {
            type: 'object', required: ['x-signature'],
            properties: { 'x-signature': { type: 'string', description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>' } },
          },
        },
      },
      async (request) => {
        const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        verifySignature(request.headers['x-signature'] as string | undefined, raw, config.webhookSecret);
        const json = parseJson(raw);
        // Providers send many event types. Answer 200 so they do not keep retrying.
        if ((json as { type?: unknown } | null)?.type !== 'payment.succeeded') {
          return { received: true, ignored: true };
        }
        const event = eventSchema.parse(json);
        const result = await applyPayment(event, createHash('sha256').update(raw).digest('hex'));
        if (result.duplicate) return { received: true, duplicate: true };
        announceOrderChange(result.order!.id);
        return { received: true, duplicate: false, order_id: result.order!.id, status: result.order!.status };
      },
    );
  });
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('Body is not valid JSON');
  }
}
