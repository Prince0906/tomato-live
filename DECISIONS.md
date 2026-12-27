# Decisions made while building

CLAUDE.md holds the decisions made before coding. This file holds the ones made during it.

| Decision | Why |
|---|---|
| Idempotency key is a column on `orders`, unique with `customer_id`, not a separate table | One insert creates both, so they can never disagree |
| A new order returns 201, a repeat with the same key returns 200 | The caller can tell which one happened |
| Body comparison uses the validated body, not the raw text | Spacing or field order should not count as a different request |
| A second, different payment event for an order that is already paid sets `refund_due` | We hold money we must return |
| Events other than `payment.succeeded` get 200 and `ignored: true` | Providers retry anything that is not 2xx |
| The server listens before the database is ready | `/health` can then say what is wrong, instead of the deploy just failing |
| If `JWT_SECRET` is missing, a random one is used until restart | A known default in a public repo would let anyone forge tokens |
| No sign-up for admins. One admin comes from `ADMIN_EMAIL` and `ADMIN_PASSWORD` | Otherwise anyone could become an admin |
| Accept does not lock the rider row | Accept does not change `load`, because the offer already reserved the slot. The order lock is enough |
| "Next rider not yet tried" is a sort by how many times this order already asked each rider | Rounds happen by themselves, with no round counter to keep correct |
| Waiting orders retry every 2 seconds, then every 30 seconds once they are 5 minutes old | Old orders with no riders nearby must not crowd out new ones |
| `GET /api/riders/:id` and `GET /api/riders/nearby` were added | They make load, offline detection and nearest-rider search visible |
| Pings publish to `rider:<id>`, and trackers follow the rider, instead of publishing to each active order | A ping never needs to look up orders |
| ETA is `null` until a rider is assigned | There is no rider position to base it on, and a guess would look like a fact |
| `GET /api/orders/:id` also returns `eta_seconds` | Clients without SSE can poll it |
| Support replies include `answered_by`: `llm` or `template` | Shows openly when the fallback was used |
| A READY order with no rider and no pending offer is `NO_RIDER_AVAILABLE` at once. With a pending offer, only after 60 seconds | While a rider is deciding, nothing is wrong yet |
| Delay limits: 15 minutes in the kitchen, 15 minutes for a rider to reach the restaurant, 1.5 x the expected trip | Assumptions that an ops team would tune |
| `GET /api/eval/integrity` returns counts of broken rules, behind the eval flag | It proves the rules in the live database without giving out database access |
| When a slot frees, the 3 longest-waiting orders in the area are tried at once | Found in review: waiting for the sweeper could take up to 30 seconds for old orders |
| Latitude is limited to ±85.05 | Redis GEO cannot store anything beyond it |
| Payment amounts are compared after rounding to paise | A client may send 299.96999999999997 for 299.97 |
| A delivered order keeps the reason for its first slow step. A cancelled order has `delay_reason: null` | Support must not call a late order "on time" just because it has arrived |
| When a rider goes offline, trackers get an event with `rider: null` and `eta_seconds: null` | An old position shown as live would mislead the customer |
| An order is taken back when its rider has been offline for over 5 minutes, which is 6 minutes after the last ping | "Offline" already means 60 silent seconds, so the 5 minutes start there. A short loss of signal must not cost a rider the order |
| An order is never taken back after PICKED_UP | The rider has the food, so a second rider would have nothing to collect |
| The old rider's offer becomes CANCELLED. Accepting it again returns 409 `OFFER_CLOSED`, and picking up returns 403 | The order is no longer theirs, even if they come back a second later |
| If Redis has no last-seen time for a rider, the count starts now | After a Redis restart every rider would look gone, and all their orders would be taken back at once |
| If Redis fails or is silent for 1 second, the rate limiter lets the request through and logs a warning | Taking orders matters more than limiting them. The cost: there are no limits while Redis is down |
| The `LLM_PROVIDER` setting was removed. AI support uses OpenAI | Nothing read the setting, so it promised a choice that did not exist |
