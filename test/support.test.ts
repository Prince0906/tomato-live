import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createToken } from '../src/auth/tokens.js';
import { pool } from '../src/db.js';
import { answerQuestion, isGrounded, templateAnswer } from '../src/support/answer.js';
import type { OrderFacts } from '../src/support/facts.js';
import { call, makeActors, paymentFor, placeOrder, readyOrder, sendWebhook, start, stop } from './helpers.js';

before(start);
after(stop);

const facts: OrderFacts = {
  order_id: randomUUID(), status: 'READY', delay_reason: 'NO_RIDER_AVAILABLE', eta_seconds: 600, rider_assigned: false,
};
const ask = (token: string, body: object) => call('POST', '/api/support/ask', token, body);

test('an answer with a wrong status or an invented time is rejected', () => {
  assert.ok(isGrounded('Your food is ready and should arrive in about 10 minutes.', facts));
  assert.ok(!isGrounded('Your order has been delivered.', facts));
  assert.ok(!isGrounded('It is on the way!', facts));
  assert.ok(!isGrounded('Your food is ready and will arrive in 5 minutes.', facts));
  assert.ok(!isGrounded('Your food is ready and will arrive at 8:30.', facts));
  assert.ok(!isGrounded('Your food is ready and will arrive soon.', facts));
  assert.ok(isGrounded('Your food is ready, but it has not been delivered yet.', facts));
  assert.ok(!isGrounded('Your food is not ready.', facts));
  assert.ok(!isGrounded('It has not been delivered.', { ...facts, status: 'DELIVERED' }));
  assert.ok(!isGrounded('', facts));
});

test('every template passes its own grounding check', () => {
  for (const status of ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const) {
    const sample = { ...facts, status, rider_assigned: true, delay_reason: 'ON_TIME' as const };
    assert.ok(isGrounded(templateAnswer(sample), sample), `${status}: ${templateAnswer(sample)}`);
  }
});

test('a lying or failing model is replaced by the template', async () => {
  const lie = await answerQuestion('where is it?', facts, async () => 'It was delivered an hour ago.');
  assert.deepEqual(lie, { answer: templateAnswer(facts), answered_by: 'template' });
  const failure = await answerQuestion('where is it?', facts, async () => { throw new Error('timeout'); });
  assert.equal(failure.answered_by, 'template');
});

test('support answers from the order and explains each delay', async () => {
  const a = await makeActors({ riders: 0 }, { lat: 50, lng: 10 });
  const token = a.customers[0]!.token;
  assert.equal((await ask(token, { question: 'where is my order?' })).status, 404);

  const unpaid = (await placeOrder(a)).body;
  const first = await ask(token, { question: 'where is my order?' });
  assert.deepEqual([first.body.order_id, first.body.status, first.body.delay_reason], [unpaid.id, 'PLACED', 'AWAITING_PAYMENT']);

  await sendWebhook(paymentFor(unpaid));
  await pool.query(`UPDATE orders SET accepted_at = now() - interval '20 minutes' WHERE id = $1`, [unpaid.id]);
  assert.equal((await ask(token, { message: 'why is it late?', orderId: unpaid.id })).body.delay_reason, 'KITCHEN_DELAY');

  const waiting = await readyOrder(a);
  const last = await ask(token, { question: `why is ${waiting.id} late?` });
  assert.deepEqual([last.body.order_id, last.body.delay_reason], [waiting.id, 'NO_RIDER_AVAILABLE']);
});

test('a late order still has its reason after delivery, and a cancelled one has none', async () => {
  const a = await makeActors();
  const admin = createToken({ id: randomUUID(), role: 'admin' });
  const order = await readyOrder(a);
  await pool.query(`UPDATE orders SET rider_id = $2, status = 'DELIVERED', assigned_at = ready_at, picked_up_at = ready_at,
    delivered_at = ready_at, accepted_at = ready_at - interval '20 minutes' WHERE id = $1`, [order.id, a.riders[0]!.id]);
  const late = await ask(admin, { question: 'why was it late?', order_id: order.id });
  assert.equal(late.body.delay_reason, 'KITCHEN_DELAY');
  assert.match(late.body.answer, /restaurant took longer/);
  const cancelled = (await placeOrder(a)).body;
  await call('POST', `/api/orders/${cancelled.id}/status`, a.customers[0]!.token, { status: 'CANCELLED' });
  assert.equal((await ask(admin, { question: 'why?', order_id: cancelled.id })).body.delay_reason, null);
});

test('support never reveals another customer\'s order, and needs a question', async () => {
  const a = await makeActors({ customers: 2 });
  const order = (await placeOrder(a)).body;
  const stranger = a.customers[1]!.token;
  assert.equal((await ask(stranger, { question: 'where is it?', order_id: order.id })).status, 403);
  assert.equal((await ask(a.customers[0]!.token, {})).status, 400);
});

test('support is limited to 20 questions a minute for each user', async () => {
  const a = await makeActors({ customers: 2 });
  await placeOrder(a);
  const replies = await Promise.all(Array.from({ length: 25 }, () => ask(a.customers[0]!.token, { question: 'where?' })));
  // The count restarts each minute, so a run that crosses a minute can allow a few more.
  assert.ok(replies.some((r) => r.status === 429));
  assert.equal(replies.find((r) => r.status === 429)!.body.error.code, 'RATE_LIMITED');
  assert.notEqual((await ask(a.customers[1]!.token, { question: 'where?' })).status, 429);
});

test('ops sees delay reasons, and only admins can', async () => {
  const admin = createToken({ id: randomUUID(), role: 'admin' });
  const a = await makeActors();
  await placeOrder(a);
  assert.equal((await call('GET', '/api/ops/delays', a.customers[0]!.token)).status, 403);
  const delays = await call('GET', '/api/ops/delays', admin);
  assert.ok(delays.body.counts.AWAITING_PAYMENT >= 1);
});
