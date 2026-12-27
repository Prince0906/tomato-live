// Load test: moving riders and a steady flow of orders, then a check of the rules.
//   npm run simulate -- --url <live> [--riders 100] [--orders 300] [--seconds 120]
import { type Actor, type Actors, BASE, call, pay, placeOrder, type Reply, setStatus, sleep } from './client.js';

function option(name: string, fallback: number): number {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
}
const RIDERS = option('riders', 100);
const ORDERS = option('orders', 300);
const SECONDS = option('seconds', 120);
const DRAIN_SECONDS = 120;
const NEAR = { lat: 12.97 + Math.random() / 5, lng: 77.59 + Math.random() / 5 };

const readyAt = new Map<string, number>(); // order -> when the restaurant marked it READY
const ridersOf = new Map<string, Set<string>>(); // order -> every rider whose accept succeeded
const waits: number[] = []; // ms from READY to accepted
const pingTimes: number[] = [];
const problems = new Map<string, number>();
let delivered = 0;
let ignored = 0;
let mostHeld = 0;
let running = true;

function count(problem: string): void {
  problems.set(problem, (problems.get(problem) ?? 0) + 1);
}
const between = (low: number, high: number) => low + Math.random() * (high - low);

/** Runs a request. Counts network errors and 5xx replies instead of stopping the run. */
async function attempt(name: string, request: Promise<Reply>): Promise<Reply | null> {
  try {
    const reply = await request;
    if (reply.status >= 500) count(`${name}: HTTP ${reply.status}`);
    return reply;
  } catch (error) {
    count(`${name}: ${(error as Error).message}`);
    return null;
  }
}

async function createOrder(actors: Actors, index: number): Promise<void> {
  const customer = actors.customers[index % actors.customers.length]!;
  const restaurant = actors.restaurants[index % actors.restaurants.length]!;
  const created = await attempt('create', placeOrder(customer, restaurant));
  if (created?.status !== 201) return count(`create: HTTP ${created?.status}`);
  await attempt('pay', pay(created.body));
  const ready = await attempt('ready', setStatus(created.body.id, restaurant, 'READY'));
  if (ready?.status !== 200) return count(`ready: HTTP ${ready?.status}`);
  readyAt.set(created.body.id, Date.now());
}

async function deliver(rider: Actor, orderId: string): Promise<void> {
  await sleep(between(4000, 8000));
  await attempt('pick up', setStatus(orderId, rider, 'PICKED_UP'));
  await sleep(between(8000, 15000));
  const reply = await attempt('deliver', setStatus(orderId, rider, 'DELIVERED'));
  if (reply?.status === 200) delivered += 1;
}

async function runRider(rider: Actor & { capacity: number }): Promise<void> {
  const position = { lat: NEAR.lat + between(-0.015, 0.015), lng: NEAR.lng + between(-0.015, 0.015) };
  const seen = new Set<string>();
  const holding = new Set<string>();

  const move = async () => {
    await sleep(between(0, 5000)); // real riders do not all ping at the same moment
    while (running) {
      position.lat += between(-0.0005, 0.0005);
      position.lng += between(-0.0005, 0.0005);
      const reply = await attempt('ping', call('POST', `/api/riders/${rider.id}/location`, rider.token, position));
      if (reply) pingTimes.push(reply.ms);
      await sleep(5000);
    }
  };

  const take = async (offerId: string, orderId: string) => {
    if (Math.random() < 0.03) return void (ignored += 1); // some riders ignore an offer
    await sleep(between(200, 2000));
    const path = `/api/riders/${rider.id}/offers/${offerId}/accept`;
    // Send it twice at once, like an impatient double tap.
    const [first] = await Promise.all([attempt('accept', call('POST', path, rider.token)), attempt('accept', call('POST', path, rider.token))]);
    if (first?.status !== 200) return count(`accept: HTTP ${first?.status}`);
    ridersOf.set(orderId, (ridersOf.get(orderId) ?? new Set()).add(rider.id));
    waits.push(Date.now() - (readyAt.get(orderId) ?? Date.now()));
    holding.add(orderId);
    mostHeld = Math.max(mostHeld, holding.size);
    if (holding.size > rider.capacity) count('RIDER OVER CAPACITY');
    await deliver(rider, orderId).finally(() => holding.delete(orderId));
  };

  const poll = async () => {
    while (running) {
      const reply = await attempt('offers', call('GET', `/api/riders/${rider.id}/offers`, rider.token));
      for (const offer of reply?.body?.offers ?? []) {
        if (seen.has(offer.offer_id)) continue;
        seen.add(offer.offer_id);
        void take(offer.offer_id, offer.order_id);
      }
      await sleep(1000);
    }
  };
  await Promise.all([move(), poll()]);
}

const percentile = (values: number[], p: number) =>
  Math.round([...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0);

console.log(`Simulating ${RIDERS} riders and ${ORDERS} orders over ${SECONDS}s against ${BASE}`);
const actors: Actors = (await call('POST', '/api/eval/actors', undefined, {
  riders: RIDERS, restaurants: 10, customers: 50, near: NEAR, rider_capacity: 2,
})).body;
const riders = actors.riders.map(runRider);
const started = Date.now();
const elapsed = () => Math.round((Date.now() - started) / 1000);
const progress = setInterval(() => {
  console.log(`  ${String(elapsed()).padStart(3)}s  ready ${readyAt.size}  assigned ${ridersOf.size}  delivered ${delivered}`);
}, 15_000);

const orders: Promise<void>[] = [];
for (let index = 0; index < ORDERS; index += 1) {
  orders.push(createOrder(actors, index));
  await sleep(Math.max(0, started + ((index + 1) * SECONDS * 1000) / ORDERS - Date.now()));
}
await Promise.all(orders);
const sendingTook = elapsed();
while (delivered < readyAt.size && elapsed() < SECONDS + DRAIN_SECONDS) await sleep(500);
running = false;
clearInterval(progress);
await Promise.all(riders);

const doubles = [...ridersOf.values()].filter((set) => set.size > 1).length;
const integrity = (await call('GET', '/api/eval/integrity')).body;
const { total_orders, delivered_orders, ...violations } = integrity;
console.log(`
Orders sent         ${readyAt.size} of ${ORDERS} in ${sendingTook}s
Orders delivered    ${delivered} by ${elapsed()}s
Offers ignored      ${ignored} (each waits 30s, then moves on)
READY to accepted   median ${percentile(waits, 0.5)} ms, 95% under ${percentile(waits, 0.95)} ms, slowest ${percentile(waits, 1)} ms
Location pings      ${pingTimes.length}, median ${percentile(pingTimes, 0.5)} ms, 95% under ${percentile(pingTimes, 0.95)} ms
Most orders held    ${mostHeld} by one rider (limit 2)
Orders accepted by two riders, as seen by clients: ${doubles}
Problems            ${problems.size ? JSON.stringify(Object.fromEntries(problems)) : 'none'}
Database check over all ${total_orders} orders ever made here:
${Object.entries(violations).map(([name, value]) => `  ${name.padEnd(32)} ${value}`).join('\n')}`);

const counts = Object.values(violations);
const passed = doubles === 0 && problems.size === 0 && delivered === ORDERS && counts.length > 0 && counts.every((n) => n === 0);
console.log(passed ? '\nPASSED' : '\nFAILED');
process.exit(passed ? 0 : 1);
