# Architecture

Tomato Live is one Node.js process with clear modules. It serves the HTTP API and the live tracking streams, and it runs the dispatch worker. PostgreSQL is the source of truth. Redis holds fast data that can be rebuilt.

## System diagram

```mermaid
flowchart TB
  C[Customer] -->|orders, support| API
  R[Restaurant] -->|READY| API
  D[Rider] -->|pings, accept| API
  P[Payment provider] -->|signed webhook| API

  subgraph App[One Node.js process]
    API[HTTP API]
    SSE[Tracking streams]
    W[Dispatch worker]
    S[Sweeper, every 2 s]
  end

  API -->|orders, payments, offers| PG[(PostgreSQL)]
  API -->|positions, jobs, rate limits| RD[(Redis)]
  RD -->|jobs| W
  RD -->|pub/sub| SSE
  W -->|locks and offers| PG
  W -->|nearest riders| RD
  S -->|finds missed work, takes orders back| PG
  S -->|queues it again| RD
  SSE -->|reads the order when it changes| PG
  SSE -->|status, position, ETA| C
  API -->|support questions| AI[OpenAI]
```

## Order states

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: payment webhook
  ACCEPTED --> READY: restaurant or admin
  READY --> PICKED_UP: assigned rider or admin
  PICKED_UP --> DELIVERED: assigned rider or admin
  PLACED --> CANCELLED: customer, restaurant or admin
  ACCEPTED --> CANCELLED: customer, restaurant or admin
  READY --> CANCELLED: restaurant or admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

Getting a rider does not change the status. The order stays READY, and `rider_id` shows who accepted it.

## How an order gets a rider

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API
  participant Q as Redis (queue, positions)
  participant W as Worker
  participant PG as PostgreSQL
  participant Rider
  Rest->>API: status READY
  API->>PG: save READY
  API->>Q: add job
  API-->>Rest: 200
  Q->>W: job
  W->>Q: find online riders within 5 km, nearest first
  W->>PG: lock order, lock one free rider, reserve slot, save offer
  Rider->>API: poll offers, then accept
  API->>PG: lock order, check owner, status and deadline, assign
  API-->>Rider: 200, or 409 if 30 seconds have passed
```

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders |o--o{ orders : delivers
  orders ||--o{ offers : "is offered through"
  riders ||--o{ offers : receives
  orders ||--o{ payment_events : "is paid by"
```

| Table | Holds | Rule the database enforces |
|---|---|---|
| `users` | Role, name, login | Unique email, valid role |
| `restaurants` | Location | Must be a user |
| `riders` | Capacity and current load | `load` is never below 0 or above `capacity` |
| `orders` | Status, items, total, rider, time of each step | One order per customer and idempotency key |
| `offers` | Which rider was offered which order, and the deadline | At most one pending and one accepted offer per order |
| `payment_events` | Payments already processed | Each event id is stored once |

| Redis data | Purpose |
|---|---|
| GEO set of positions | Nearest-rider search |
| Sorted set of last-seen times | A rider is offline after 60 silent seconds |
| BullMQ queue | Dispatch jobs and 30-second expiry jobs |
| Pub/sub channels | Pass pings and status changes to tracking streams |
| Counters | Rate limits |

## Trade-offs

| Decision | Best alternative | Why, and what it costs | Keep it? |
|---|---|---|---|
| One deployable | Separate API and worker | Simpler to run and explain. A busy API also slows dispatch, and one crash stops both | Yes, up to about 5x today's peak. Then run copies |
| PostgreSQL row locks | Lock in Redis | A Redis lock can expire while its owner is still working. The cost is more work for the database | Yes, at any size |
| Reserve a slot when the offer is made | Count on accept | Pending offers can never overfill a rider. An ignored offer holds a slot for 30 seconds | Yes |
| `SKIP LOCKED` when choosing a rider | Wait for the lock | Workers never wait for each other's riders. A nearer rider can be passed over for a moment | Yes |
| Positions in Redis GEO only | PostGIS | One quick round trip per ping. No location history is kept | Yes. Later, limit the search to the nearest riders |
| Queue (BullMQ) plus sweeper | A jobs table in PostgreSQL | The queue is fast, and the sweeper finds lost jobs. It is one more system that can fail | Yes |
| SSE | WebSocket | Customers only listen, and browsers reconnect by themselves. It is one-way | Yes |
| Rules choose the delay reason, the AI only writes the sentence | Let the AI decide | The same facts always give the same reason. Wording is less flexible when the template is used | Yes |

## When something fails

We tested the rows marked * on a laptop. The rest comes from reading the code and from our automated tests.

| Failure | What happens |
|---|---|
| The process is killed during a dispatch job * | The transaction rolls back. BullMQ gives the job to a worker again after about 30 seconds (30.6 measured). Until then the sweeper cannot help, because its job has the same id and is dropped |
| Redis is down * | Status changes, payments and offer polls still work. Creating orders, login and support work after a wait of 1 second, without rate limits. Pings get no answer until it returns, and neither does reading an order that has a rider, or asking support about it, because both need the rider's position. No new offers are made |
| Redis loses its data | Orders and offers are safe in PostgreSQL. Positions return with the next pings, and the sweeper queues waiting orders again |
| PostgreSQL is down * | Only pings work. Everything else waits, and dispatch starts again by itself when it returns |
| OpenAI is slow, down or wrong (* tested with a refused key) | After 8 seconds, on an error, or if the answer fails the check, a template built from the same facts is sent |
| A rider ignores an offer | It expires after 30 seconds and the next rider gets the order |
| A rider accepts, then disappears before pick-up | The order is taken back once they have been offline for over 5 minutes, which is 6 minutes after their last ping, and offered again |

`/health` returns 503 and says which one is down, PostgreSQL or Redis.

## Capacity estimate

The table is an **estimate**. We assume: 20% of orders come in the busiest hour, an order takes 45 minutes and keeps a rider busy for 30, 20% more riders are free, and half of the customers watch.

| | Average | Dinner peak | How |
|---|---|---|---|
| New orders | 0.58/s | 2.8/s | 50,000 / 86,400 s. Peak: 10,000 / 3,600 s |
| Riders online | 1,250 | 6,000 | Orders per second x 1,800 s x 1.2 |
| Pings | 250/s | 1,200/s | Riders / 5 s |
| Offer polls | 250/s | 1,200/s | If each rider polls every 5 s |
| Open tracking streams | 780 | 3,750 | Orders per second x 2,700 s / 2 |
| Tracking events | 100/s | 500/s | Streams that have a rider / 5 s |

**Measured on the live server:** 300 orders in 2 minutes (2.5 per second) with 100 riders, and no rule broken. That is close to the peak for orders, but only about 20 pings a second.

**Measured on a laptop** (Apple M2, one process, everything local): about 14,000 requests per second for pings and polls together, and about 120 MB for 3,000 open streams. The live server's limit is not measured.

## What breaks first

At 10x the peak (estimated): 60,000 riders, and per second 28 orders, 12,000 pings and 12,000 polls.

1. **The single process.** 24,000 requests per second is more than the 14,000 we measured, so it is full at about 6x (estimated). Fix: run several copies. The code is built for that, but we have not load-tested it.
2. **Offer polls.** Pings never touch PostgreSQL, but every poll does. Fix: send offers to riders over SSE.
3. **The rider search.** It reads every online rider within 5 km. Measured: one dispatch takes 10 ms with 1,300 riders in range, and 40 to 50 ms with 7,000 to 13,000. 20 at once took 430 ms, about 46 per second. We need 28, so there is little room. Fix: try the nearest 50 first.
4. **Database connections.** Each copy uses up to 20. PostgreSQL allows 100 by default, so about 5 copies. Fix: PgBouncer.
5. **The sweeper is fine.** Measured with 500,000 old orders, 1,000 waiting orders and 10,000 waiting for pick-up: about 30 ms of queries every 2 seconds.

## Future features

Neither is built. Both change only which rider is tried first. The locks, the slot reservation and the database constraints stay, so no order goes to two riders and no rider goes over capacity.

**Batching 2 orders on one route**

- **Rule:** give a new order to a rider who has accepted another one but not picked it up, if the restaurants are within 500 m, the customers are within 1 km, and the first customer waits at most 5 minutes more. Example: one restaurant, two customers 2 km away and 500 m apart. The first waits 14 minutes instead of 12. The second waits 18 instead of 24, if the next free rider is 3 km away.
- **Changes:** a new `src/dispatch/batching.ts` finds such riders, and `lockBestRider` in `assign.ts` puts them first. `etaSeconds` in `eta.ts` must count both stops. New data: `route_id` and `stop_number` on `orders`.
- **Safety:** each order keeps its own offer and takes its own slot.
- **Conflict with M4:** this rider may not be the nearest. Batch only if they arrive at most 3 minutes after the nearest free rider would.
- **Test:** matching orders share a rider, others do not, and 30 parallel dispatches break no rule.
- **Why not built:** a wrong ETA or a rider who is not the nearest would put mandatory points at risk.

**Surge-aware assignment**

- **Rule:** split the city into 2 km squares. Every 10 seconds, divide waiting orders by free rider slots. Above 1.5 is a surge, and it ends below 1.2. In a surge, search 8 km instead of 5, but leave riders in squares that need them. Example: 30 orders and 10 slots is 3.0, a surge. 5 orders and 20 slots is 0.25, so it can lend riders.
- **Changes:** the sweeper computes the numbers, and `dispatchOrder` in `assign.ts` reads them to pick the radius. New data: one Redis value per square that expires after 30 seconds. If it is missing, use 5 km.
- **Safety:** it only changes which riders are considered.
- **Conflict with M4:** a nearer rider is skipped if their own square needs them. Outside a surge nothing changes.
- **Test:** one busy and one quiet square. Riders go only from quiet to busy, and the integrity check stays at zero.
- **Why not built:** the limits need real demand data, so we could not show that it helps.

## Known limits

- There is one PostgreSQL and one Redis, with no failover. There is no monitoring or alerting yet.
- `GET /api/ops/delays` shows the newest 200 unfinished orders, so at peak its counts would be too low.
- A customer with a very slow connection makes the server hold their unsent events in memory.
- See the README for the full list.
