# Tomato Live

Order dispatch and live tracking backend. When food is ready, a background worker offers the order
to the nearest free rider. No order goes to two riders, no rider carries more than they can, and the
customer watches the rider move live with an ETA.

- **Live API:** https://tomato-live-production-fc46d26d.up.railway.app
- **API docs:** https://tomato-live-production-fc46d26d.up.railway.app/docs
- **How the code works:** [WALKTHROUGH.md](WALKTHROUGH.md)
- **Diagrams, data model and trade-offs:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Test logins

These accounts exist on the live server. They hold no real data, and their passwords are used nowhere else.

| Role | Email | Password | Id |
|---|---|---|---|
| Customer | `demo-customer@example.com` | `demo-customer-8e3fa53d` | `f5eeb0f2-e0ef-4f30-8a7c-e8b9f5f14c12` |
| Restaurant | `demo-restaurant@example.com` | `demo-restaurant-4f3cdd49` | `a9959020-4b94-4752-9108-fd0e5087eb27` |
| Rider | `demo-rider@example.com` | `demo-rider-68899ba1` | `ec3e0c18-9cf3-4b4d-86ab-fae500300046` |
| Admin | `demo-admin@tomato-live.example` | `TomatoAdminDemo27` | |

The admin can also open `GET /api/ops/delays`, the list of unfinished orders with their delay reasons.

```bash
curl -X POST https://tomato-live-production-fc46d26d.up.railway.app/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email": "demo-customer@example.com", "password": "demo-customer-8e3fa53d"}'
```

The reply is `{"id", "role", "token"}`. Send the token as `Authorization: Bearer <token>`. It lasts 7 days.
The restaurant is at 12.9716, 77.5946. The rider gets offers only after sending a location ping within
5 km of it, and again at least every 60 seconds.

## Feature status

| Item | Status | Where, and how it is checked |
|---|---|---|
| M1 Auth and roles | Built | `src/auth`, `src/http/errors.ts`. `check:live` |
| M2 Order state machine, idempotent creation | Built | `src/orders`. `check:live` |
| M3 Rider locations, offline after 60 seconds | Built | `src/riders`, Redis GEO. `check:live` |
| M4 Dispatch | Built | `src/dispatch`. `check:live` and `simulate` |
| M5 Live tracking and ETA | Built | `src/tracking`, SSE. `check:live` |
| M6 Payment webhook | Built | `src/payments`. `check:live` |
| M7 AI support and delay reasons | Built | `src/support`, OpenAI. `check:live` |
| G1 Integration tests for dispatch races | Built | `test/dispatch.test.ts` |
| G2 Simulator | Built | `scripts/simulate.ts`: 100 moving riders, 300 orders by default |
| Bonus: rate limiting | Built | `src/http/rate-limit.ts`. `check:live` |
| Bonus: batching 2 orders on one route | **Not built** | A rider can hold 2 orders, but we do not group orders by route. The design is in [ARCHITECTURE.md](ARCHITECTURE.md#future-features) |
| Bonus: surge-aware assignment | **Not built** | Its limits need real demand data, so we could not show that it helps. The design is in [ARCHITECTURE.md](ARCHITECTURE.md#future-features) |

## Run it

Needs Node 22 or newer, and Docker for Postgres and Redis.

```bash
git clone https://github.com/Prince0906/tomato-live.git
cd tomato-live
cp .env.example .env
docker compose up -d
npm install
npm run dev
```

Open http://localhost:3000/docs. Migrations run at startup.

| Command | What it does |
|---|---|
| `npm test` | Integration tests, including the dispatch races. **Empties the local database first** |
| `npm run check:live -- --url <url>` | Checks each requirement against a running server (about 90 seconds) |
| `npm run simulate -- --url <url>` | 100 moving riders and 300 orders in 2 minutes, then a database check. Change it with `--riders`, `--orders`, `--seconds` |

Without `--url`, the last two use `LIVE_URL` from `.env`, then localhost.

## Architecture

```
customer / restaurant / rider / payment provider
        |  HTTP                               ^  SSE: status, rider position, ETA
        v                                     |
  +-----------------------------------------------------+
  |  one Node process                                   |
  |  HTTP API: auth, orders, payments, riders, support  |
  |  tracking (SSE)           dispatch worker + sweeper |
  +-----------------------------------------------------+
        |                          |
   PostgreSQL                    Redis
   orders, offers,               rider positions (GEO), last seen,
   payments, rider load          job queue (BullMQ), pub/sub, rate limits
```

PostgreSQL is the source of truth. Everything in Redis can be rebuilt.

| Folder | What it does |
|---|---|
| `src/auth` | Sign-up, login, JWT checks |
| `src/orders` | Order creation, state machine |
| `src/payments` | Signature check, webhook |
| `src/riders` | Location pings, nearest-rider search, rider endpoints |
| `src/dispatch` | Queue, worker, offers, sweeper |
| `src/tracking` | ETA, pub/sub, SSE |
| `src/support` | Delay rules, LLM tools, answer check |
| `src/eval` | Test hooks from the brief |

## Try an order

With `EVAL_HOOKS_ENABLED=true`, create test users and copy the ids and tokens from the reply:

```bash
curl -X POST localhost:3000/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 12.97, "lng": 77.59}, "rider_capacity": 2}'
```

```bash
curl -X POST localhost:3000/api/orders -H "authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'idempotency-key: order-1' -H 'content-type: application/json' \
  -d "{\"restaurant_id\": \"$RESTAURANT_ID\", \"items\": [{\"name\": \"Thali\", \"price\": 180, \"quantity\": 1}]}"
```

Then the signed payment webhook moves it to ACCEPTED, the restaurant posts READY, and a rider sees the
offer at `GET /api/riders/:id/offers`. `scripts/live-check.ts` shows the full flow in code.

## Live tracking (SSE)

`GET /api/orders/:id/track` with an `Authorization: Bearer` header. Browsers cannot send that header
from EventSource, so `?token=` works too:

```js
const events = new EventSource(`/api/orders/${id}/track?token=${token}`);
events.onmessage = (event) => {
  const update = JSON.parse(event.data);
  console.log(update);
  // Without this, the browser reconnects again and again after the order has ended.
  if (['DELIVERED', 'CANCELLED'].includes(update.status)) events.close();
};
```

```json
{"type": "location", "order_id": "...", "status": "PICKED_UP", "rider": {"id": "...", "lat": 13.02, "lng": 77.61}, "eta_seconds": 494, "updated_at": "..."}
```

`type` is `snapshot` (sent first), `status` or `location`. The stream closes after DELIVERED or CANCELLED.

## Settings

`.env.example` lists every setting. AI support uses OpenAI, so `LLM_API_KEY` is an OpenAI key and
`LLM_MODEL` an OpenAI model (default `gpt-4.1-mini`). Without a key, support answers from a template. In production, set `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`,
`PAYMENT_WEBHOOK_SECRET`, `LLM_API_KEY`, `ADMIN_EMAIL` and `ADMIN_PASSWORD`. `GET /health` shows
which ones are set, never their values.

## Our decisions where the brief is open

Every error looks like `{"error": {"code", "message", "details"}}`.

| Status | Meaning |
|---|---|
| 400 / 401 / 403 / 404 | Invalid input / no valid token / not allowed / not found |
| 409 | The order or offer is in the wrong state, for example `ILLEGAL_TRANSITION`, `OFFER_EXPIRED` |
| 422 | Idempotency key reused with a different body, or a payment with the wrong amount |
| 429 | Rate limited |

| From → To | Who |
|---|---|
| PLACED → ACCEPTED | Only the payment webhook |
| ACCEPTED → READY | That restaurant, or admin |
| READY → PICKED_UP → DELIVERED | The assigned rider, or admin |
| PLACED or ACCEPTED → CANCELLED | That customer, that restaurant, or admin |
| READY → CANCELLED | That restaurant, or admin |

- Accepting an offer sets `rider_id`. The status stays READY until pick-up.
- Cancelling an order that was paid for sets `refund_due`.
- A repeated payment event gets 200 with `"duplicate": true` and changes nothing.
- An offer reserves the rider's slot at once. Expiry, delivery or cancellation gives it back.
- If the assigned rider has been offline for over 5 minutes and has not picked up, the order is taken
  back and offered again. A rider goes offline after 60 silent seconds, so that is 6 minutes after
  their last ping. After PICKED_UP the order always stays with its rider.
- The ETA is straight-line distance x 1.3 at 20 km/h, plus 2 minutes per stop. These are assumptions.
- **Test riders:** riders and restaurants from one `/api/eval/actors` call share a batch. Dispatch tries
  the restaurant's own batch first, then everyone else, nearest first in each group. This stops
  riders left over from an earlier test run from taking new offers. It affects test users only.

[DECISIONS.md](DECISIONS.md) lists the smaller decisions made while building.

## Known limitations

- There is no menu, so item prices come from the client. A real system would look prices up.
- A rider who disappears after PICKED_UP keeps the order, because they have the food. It shows as
  `RIDER_DELAY`, and a person has to step in.
- A rider who stays online but never goes to the restaurant also keeps the order (`RIDER_DELAY`).
- The support answer check looks for status words and times. It is not a full fact checker.
- The ETA ignores traffic and the rider's other order.
- If the nearest rider's row is locked for a few milliseconds, dispatch offers to the next one.
- `/api/eval/*` is open to anyone while `EVAL_HOOKS_ENABLED=true`. Turn it off in real use.
