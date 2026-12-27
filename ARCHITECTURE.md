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

| Decision | Alternative | Why, and what it costs |
|---|---|---|
| One deployable | Separate services | Simpler to run and explain. The API and worker scale together until they are split |
| PostgreSQL row locks | Lock in Redis | A Redis lock can expire while its owner is still working. The cost is more work for the database |
| Reserve a slot when the offer is made | Count on accept | Pending offers can never overfill a rider. An ignored offer holds a slot for 30 seconds |
| `SKIP LOCKED` when choosing a rider | Wait for the lock | Workers never wait for each other's riders. A nearer rider can be passed over for a moment |
| Positions in Redis only | Write every ping to PostgreSQL | One quick round trip per ping. No location history is kept |
| SSE | WebSocket | Customers only listen, and browsers reconnect by themselves. It is one-way |
| Rules choose the delay reason, the AI only writes the sentence | Let the AI decide | The same facts always give the same reason. Wording is less flexible when the template is used |
| Queue plus sweeper | Queue only | Lost jobs are recovered. The sweeper queries the database every 2 seconds |

## When something fails

| Failure | What happens |
|---|---|
| The process crashes during dispatch | The transaction rolls back, and the sweeper queues the order again |
| Redis loses its data | Orders and offers are safe in PostgreSQL. Positions return with the next pings, and the sweeper queues waiting orders again |
| A rider ignores an offer | It expires after 30 seconds and the next rider gets the order |
| A rider accepts, then disappears before pick-up | The order is taken back once they have been offline for over 5 minutes, which is 6 minutes after their last ping, and offered again |
| The AI is slow, down or wrong | After 8 seconds, on an error, or if the answer fails the check, a template built from the same facts is sent |
| PostgreSQL or Redis is down | Orders cannot be dispatched, and `/health` returns 503 and says which one |

## Scaling

The target of 50,000 orders a day averages about 0.6 orders per second. The load test sends 300 orders in 2 minutes, which is 2.5 per second, with 100 riders.

Next steps as load grows:

1. Run several copies of the process. Locks and pub/sub are built to work across copies, but we have not load-tested several.
2. Move the worker into its own service.
3. Split rider positions by city.

## Known limits

There is one PostgreSQL and one Redis, with no failover. There is no monitoring or alerting yet. Load was tested with 100 riders, not thousands. See the README for the full list.