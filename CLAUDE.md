# Tomato Live (Round 2, Software Engineer Backend)

The full brief, word for word, is imported here. Re-read it before any design or API decision:

@BRIEF.md

## Working rules

- Hard deadline: 27 Dec 2026, 11:59 PM IST. Solo entry. Feature freeze 8:30 PM.
- Mandatory items score only if they work on the live link. Deploy early.
- Half the score is a 20-minute walkthrough of the code. The user must understand every line, so keep code simple and explain design decisions.
- Keep the test hook paths, field names and signature format exactly as written.
- The GitHub repo must be public, so never commit real secrets (LLM keys, DB URLs, JWT secret). `whsec_aiopen_r2_test` is a public test value.
- Prefer plain SQL and small functions over clever abstractions. No dependency without a reason the user can say in one sentence.

## Stack

If code already exists in another stack, keep that stack and apply the same decisions.

- Node + TypeScript, Fastify, Zod, `pg` with plain SQL migrations.
- PostgreSQL is the source of truth: orders, offers, payments, rider load.
- Redis holds fast, rebuildable data: rider positions, last-seen times, pub/sub, BullMQ queue.
- One deployable: HTTP API and dispatch worker start in the same process but live in separate modules (`orders`, `payments`, `riders`, `dispatch`, `tracking`, `support`, `eval`).
- Host must not sleep when idle, and must allow long-lived SSE connections.

## Decisions (the brief leaves these open; copy them to the README)

These are our interpretations, not facts from the brief.

### Request bodies
- `POST /api/orders`: `restaurant_id` required. `items: [{name, price, quantity}]`, `total`, and `dropoff: {lat, lng}` optional. Also accept camelCase and `qty`. Ignore unknown fields.
- Total is computed from items when they have prices; otherwise use `total`; if neither is usable, return 400 naming the field. Missing dropoff defaults to a point about 2 km from the restaurant.
- Known limitation: there is no menu API in the contract, so item prices come from the client. A real system would price from a server-side menu.
- `POST /api/orders/:id/status`: `{"status"}`, case-insensitive.
- `POST /api/riders/:id/location`: `{"lat", "lng"}`, range-checked.
- `POST /api/support/ask`: `{"question", "order_id"}`. Also accept `message` and `orderId`. Without an order id, use the caller's latest order.

### Errors
- One shape everywhere: `{"error": {"code", "message", "details"}}`.
- 400 validation, 401 no/bad token, 403 wrong role or not yours, 404 missing, 409 state conflict, 422 idempotency key reused with a different body, 429 rate limited.

### Transitions and roles
| From → To | Who |
|---|---|
| PLACED → ACCEPTED | Payment webhook, automatically |
| ACCEPTED → READY | That restaurant, or admin |
| READY → PICKED_UP | The assigned rider, or admin. Needs an assigned rider |
| PICKED_UP → DELIVERED | The assigned rider, or admin |
| PLACED or ACCEPTED → CANCELLED | That customer, that restaurant, or admin |
| READY → CANCELLED | That restaurant, or admin |

- No cancellation after PICKED_UP. DELIVERED and CANCELLED are final.
- An authorised caller sending the order's current status gets 200 and nothing changes. So a restaurant posting ACCEPTED after payment works, but posting it before payment returns 409.
- Rider assignment does not change status. The order stays READY and shows `rider_id`.
- Cancelling closes any pending offer and frees the rider's slot. A paid order that is cancelled is marked `refund_due`.

### Idempotent order creation
- `Idempotency-Key` is required (400 if missing). Unique on `(customer_id, key)`, inserted in the same transaction as the order.
- Same key and same body returns the original order. Same key and different body returns 422.

### Payment webhook
- Verify HMAC over the exact raw bytes, with a constant-time comparison, before parsing.
- Bad signature: 401. Timestamp more than 300 seconds from now, either way: 401.
- Valid duplicate event id: 200 with `{"duplicate": true}` and no side effects. Same id with a different body: 409.
- `amount` must equal the order `total`, otherwise 422 and the order stays PLACED.
- The event row and order update commit in one transaction.
- Payment for an already cancelled order: record it, keep CANCELLED, set `refund_due`.

### Rider locations
- Each ping is one Redis pipeline: `GEOADD` position, `ZADD` last-seen, publish to the rider's active orders. No Postgres write per ping.
- Offline means last-seen is over 60 seconds old. Dispatch checks this directly, so it is correct even if the cleanup sweeper runs late.
- Only location pings count as activity. Polling for offers does not.

### Dispatch
- READY commits, then a job is queued. Never dispatch inside the HTTP request.
- Search 5 km, nearest first, online riders with a free slot.
- `riders.load` counts pending offers plus active orders. An offer reserves a slot; expiry, delivery or cancellation frees it.
- Database guards, so a worker bug cannot break the rules:
  - `CHECK (load >= 0 AND load <= capacity)` on riders.
  - Partial unique index: one PENDING offer per order.
  - Partial unique index: one ACCEPTED offer per order.
- Lock order is always order row, then rider row. Dispatch takes rider rows with `FOR UPDATE SKIP LOCKED` so workers never wait on each other's riders.
- Accept, in one transaction: lock order, lock rider, check the offer is this rider's, PENDING, and `expires_at` is after the database clock, then assign. Late accept returns 409 `OFFER_EXPIRED`, even if the expiry job has not run yet. Repeating a successful accept returns 200.
- Offers expire after 30 seconds through a delayed job, then go to the next rider not yet tried. When everyone has been tried, start a new round.
- No rider free is normal: 300 orders can exceed 100 riders x 2 slots. Keep the order READY and retry when a slot frees.
- A sweeper runs every 2 seconds to expire overdue offers and requeue READY orders that have no rider and no pending offer. This also recovers jobs lost in a crash.

### Tracking and ETA
- SSE at `/api/orders/:id/track`. Token by `Authorization` header, or `?token=` because browser EventSource cannot set headers. Redact the token from logs.
- Send a snapshot on connect, then on every status or location change. Heartbeat every 15 seconds. Close after a final status.
- Unnamed SSE events; JSON holds `type`, `order_id`, `status`, `rider: {id, lat, lng}`, `eta_seconds`, `updated_at`.
- ETA = straight-line distance x 1.3 road factor / 20 km/h, plus 2 minutes per remaining stop. Before pickup: rider to restaurant to customer. After: rider to customer. These constants are assumptions.

### AI support
- The LLM can only call read-only tools: `get_order`, `get_delay_reason`. The server applies the caller's ownership check inside the tools; the model never chooses whose data to read.
- Response: `{"answer", "order_id", "status", "delay_reason", "eta_seconds"}`. Every field except `answer` comes from the database, not the model.
- Reject an answer that names a different status than the database. On rejection, timeout or LLM failure, return a template built from the same facts.
- Delay reason is decided by rules, not the LLM: `AWAITING_PAYMENT`, `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_DELAY`, `ON_TIME`. Admin view at `GET /api/ops/delays`.

### Eval actors
- Active only when `EVAL_HOOKS_ENABLED=true`; otherwise 404.
- Restaurants are placed within 100 m of `near`. Riders start online, spread 300 m to 2 km away. A real ping replaces the starting position. Riders still go offline after 60 seconds without a ping.
- Actors from one call share an `eval_batch`. Dispatch tries riders in the restaurant's own batch first, then any rider, nearest first in each group. This stops leftover riders from an earlier test run absorbing new offers. It affects eval actors only. State this openly in the README.

### Bonus: rate limiting
- Redis counter per authenticated user, not per IP, because the evaluators may send everything from one IP.
- Support: 20/min. Orders: 600/min. Login: 20/min per IP. Never limit rider pings or the webhook in a way that 100 riders and 300 orders in 2 minutes could hit.

## Definition of done

Each item is proved against the live URL, not only locally:

1. M1 to M7 each have a passing check.
2. `npm run simulate -- --url <live>` runs 100 moving riders and 300 orders over 2 minutes. A database check afterwards shows zero orders with two riders and zero riders over capacity.
3. Parallel accept, late accept, forged webhook, stale webhook and duplicate webhook tests pass.
4. `/docs` loads, and a clean clone runs from the README.
5. `WALKTHROUGH.md` is complete.