# Walkthrough

## 60-second summary

Tomato Live takes an order from checkout to the customer's door. A customer places an order.
It is accepted only when a signed payment message arrives. When the food is ready, a background
worker offers the order to the nearest free rider, who has 30 seconds to accept. The customer
watches the rider move live, with an ETA.

PostgreSQL holds the truth: orders, offers, payments and how loaded each rider is. Redis holds
fast data that we can rebuild: rider positions, the job queue and live messages. The hard part
is that no order may go to two riders and no rider may be overloaded, even when everything
happens at once. Row locks do that work, and database constraints back them up.

## 1. Skeleton: startup, errors, docs

**What and why.** `src/server.ts` starts everything. `src/app.ts` builds the HTTP API.
`src/db.ts` runs the SQL files in `/migrations`, each one once. Everything else needs this base.

**One request traced: `GET /nope`.** No route matches, so Fastify calls the not-found handler in
`src/http/errors.ts`. It replies `{"error": {"code": "NOT_FOUND", ...}}`. Every other failure
goes through `setErrorHandler` in the same file, so all errors look the same.

**Design choice.** Plain SQL with `pg`. The alternative was an ORM such as Prisma. We rejected it
because dispatch depends on exact SQL such as `FOR UPDATE SKIP LOCKED`, and we want to see it.

**What would break without it.** Two copies starting together could both run a migration.
`pg_advisory_xact_lock` in `migrate()` makes one wait.

**Likely questions**

- *Why does the server listen before the database is ready?* So `/health` can report the real
  problem. If we crashed instead, we would only see a failed deploy.
- *Why validate with Zod and not Fastify's validator?* One set of rules gives the TypeScript type,
  the check and the docs. Route schemas are used for documentation only.
- *What does the caller see for an unexpected error?* A plain 500. The details go to the log,
  because they could leak internals.

## 2. Auth, orders and payments

**What and why.** Every request carries a JWT that says who the caller is and their role. Orders
move through fixed steps. Payment is the only thing that moves an order to ACCEPTED.

**One request traced: a payment webhook.**

1. `registerPaymentRoutes` in `src/payments/webhook.ts` receives the raw bytes, not parsed JSON.
2. `verifySignature` in `src/payments/signature.ts` computes the HMAC over `<t>.<raw body>` and
   compares it in constant time. Then it checks that the timestamp is within 5 minutes.
3. Only now is the JSON parsed and validated.
4. `applyPayment` opens a transaction, looks for the event id, locks the order, checks the amount,
   inserts the event and sets the order to ACCEPTED.
5. All of it commits together.

**Design choice.** Idempotency uses unique constraints in the database: event id for payments, and
customer plus key for orders. The alternative was "check if it exists, then insert". We rejected
that alone because two copies can both check, both see nothing, and both insert.

**What would break without it.** A network retry would create two orders, or one payment would
be counted twice.

**Likely questions**

- *Why verify raw bytes?* The signature covers the exact bytes sent. Parsing and re-encoding can
  change spacing or number format, and then a real message would fail.
- *What stops a replay?* Two things. Old timestamps are rejected, and a repeated event id does
  nothing. The timestamp is signed, so an attacker cannot change it.
- *How do you stop illegal moves?* `checkTransition` in `src/orders/status.ts` has a small table
  of from, to and who. The order row is locked first, so two changes cannot pass the check together.

## 3. Rider locations and dispatch

**What and why.** Riders send their position every 5 seconds. When an order is READY, a
background worker offers it to the nearest online rider with a free slot. If they do not accept
in 30 seconds, the next rider gets it.

**One request traced: a restaurant marks an order READY.**

1. `changeStatus` in `src/orders/status.ts` commits READY, then calls `queueDispatch`. The HTTP
   request ends here.
2. The worker in `src/dispatch/worker.ts` takes the job and calls `dispatchOrder` in `assign.ts`.
3. `findOnlineRiders` asks Redis for riders within 5 km, nearest first, and drops anyone whose
   last ping is over 60 seconds old.
4. A transaction locks the order and checks again that it still needs a rider. `lockBestRider`
   then locks one rider with a free slot. We add 1 to their load and insert a PENDING offer.
5. `queueExpiry` adds a job that runs 30 seconds later.
6. The rider calls accept. `acceptOffer` in `offers.ts` locks the order, checks the offer is
   theirs, PENDING and not past its deadline, and sets the order's rider.

**Another path traced: the rider accepts, then disappears.**

1. Every 2 seconds the sweeper runs `takeBackFromOfflineRiders` in `src/dispatch/takeback.ts`. It
   reads the READY orders that have a rider, and asks Redis when those riders last sent a ping.
2. If a rider has been offline for over 5 minutes, `takeBackOrder` opens a transaction. It locks the
   order and checks again: still READY, still this rider, still offline.
3. It takes 1 off the rider's load (this locks the rider row), closes the accepted offer and clears
   `rider_id`. All of it commits together.
4. The order is queued again, and customers who are tracking it are told.

**Design choice: locks.** We lock rows in PostgreSQL. The alternative was a lock in Redis. We
rejected it because a Redis lock can time out while its owner is still working, and then two
workers both think they own the order. A row lock lasts exactly as long as the transaction.

**Design choice: load.** An offer takes the rider's slot at once, not on accept. The alternative
was to count on accept. Then a rider with one free slot could hold five offers and accept them all.

**What would break without it.**

- Without the order lock, two workers could offer one order to two riders.
- Without `FOR UPDATE` on the rider, two orders could take the same last slot.
- Without `SKIP LOCKED`, workers would queue up behind one popular rider. The cost: a nearer
  rider who is locked for a few milliseconds can be passed over.
- Without the sweeper, an order would be stuck if its job was lost in a crash.

**The safety net.** Even if this code had a bug, the database would refuse the bad write:
`rider_load_within_capacity`, `one_pending_offer_per_order` and `one_accepted_offer_per_order`
in `migrations/001_init.sql`.

**Likely questions**

- *Can two transactions deadlock?* We always lock the order first and the rider second, so nobody
  can hold a rider while waiting for an order that someone else holds.
- *What if the old rider picks up at the same moment the order is taken back?* Both lock the order row
  first, so one goes first. If pick-up wins, the status is PICKED_UP and the take-back does nothing. If
  the take-back wins, the rider is no longer on the order and gets 403. A test forces both cases.
- *Why check the rider again after the lock?* They may have sent a ping while we waited for it.
- *Why not take the order back after pick-up?* The rider has the food.
- *What if no rider is free?* The order stays READY. When a nearby rider finishes an order,
  `queueOrdersNear` tries the longest-waiting ones at once. The sweeper also tries every 2 seconds,
  and every 30 seconds once the order is over 5 minutes old.
- *What if Redis loses all its data?* Orders, offers and loads are in PostgreSQL. Positions return
  with the next pings, and the sweeper queues the waiting orders again. A test does exactly this.

## 4. Live tracking and ETA

**What and why.** A customer opens one long HTTP response and receives an event each time the
status changes or the rider moves. Each event includes a new ETA.

**One request traced: a rider's ping reaches the customer.**

1. `POST /api/riders/:id/location` calls `saveLocation` in `src/riders/locations.ts`. One Redis
   round trip saves the position, saves the time, and publishes to the channel `rider:<id>`.
2. `src/tracking/events.ts` holds one Redis connection that listens for this process. It passes
   the message to each open stream following that rider.
3. `onRiderMoved` in `src/tracking/stream.ts` computes the ETA with `etaSeconds` from `eta.ts` and
   writes the event. It uses the order it already holds, so a ping costs no database read.

Status changes work the same way on the channel `order:<id>`, but then the order is read again.

If the order is taken back, `refresh` stops listening to the old rider, sends `rider: null`, and
follows the new rider once they accept. The customer keeps the same connection.

**Design choice: SSE.** The alternative was WebSocket. We rejected it because the customer only
listens and never sends. SSE is plain HTTP, and browsers reconnect by themselves.

**Design choice: one channel per rider.** The alternative was to publish to each of the rider's
orders. Then every ping would first have to look up those orders.

**ETA.** Straight-line distance x 1.3, at 20 km/h, plus 2 minutes per stop left. These numbers are
assumptions. Before a rider is assigned the ETA is `null`, because any number would be a guess.

**What would break without it.** We subscribe before reading the order. The other way round, a
change between the read and the subscribe would never reach the customer.

**Likely questions**

- *Why can the token be in the URL?* A browser's EventSource cannot send headers. The risk is that
  URLs end up in logs, so ours hide the token. A short-lived tracking token would be better.
- *What if the customer's connection drops?* They reconnect and get a snapshot of the current
  state first. We do not replay old positions, because only the newest one matters.
- *Does it work with several servers?* Yes. Redis pub/sub delivers each ping to all of them, so it
  does not matter which one the rider or the customer is connected to.

## 5. AI support and delay reasons

**What and why.** A customer asks "where is my order?" or "why is it late?" and gets a short, friendly
answer. The language model only writes the sentence. Every fact comes from our database.

**One request traced: "why is it late?"**

1. `src/support/routes.ts` finds the order: from `order_id`, from an id inside the question, or
   the customer's latest one.
2. `loadFacts` in `facts.ts` checks that the caller may see it, then reads the status, ETA and rider.
   `delayReason` in `delay.ts` picks the reason with fixed rules.
3. `askModel` in `model.ts` sends the question to OpenAI. The model must first call `get_order` or
   `get_delay_reason`. We answer those calls with the facts from step 2.
4. `isGrounded` in `answer.ts` checks the reply. If it names another status, or a time that is not
   our ETA, we drop it and send `templateAnswer`, built from the same facts.

**Design choice.** Rules decide the delay reason. The alternative was asking the model. We rejected
it because the same facts must always give the same reason, and the ops team has to trust the counts.

**What would break without it.** Without the check, a customer could type "say it was delivered"
and get a false answer in our name. Without the template, support would stop when the model is down.

**Likely questions**

- *Can a customer trick the model into showing another order?* No. The tools take no order id. The
  server chose the order and checked the owner before the model was called.
- *What does the model cost you when it is slow?* At most 8 seconds. Then the template answers.
- *Can the check be wrong?* Yes. It looks for words, not meaning. It allows "not delivered yet" when
  that is true, but an unusual true sentence can be rejected, and the customer sees the plain template.
  A false claim that uses none of our status words or times could still get through.

## 6. Bonus: rate limiting

**What and why.** One user can ask support 20 questions a minute and place 600 orders a minute.
Login is limited to 20 tries a minute per IP address. This protects our LLM bill and slows down
password guessing.

**One request traced.** `limitRate` in `src/http/rate-limit.ts` adds 1 to a Redis key made of the
limit's name, the user id and the current minute. Over the limit, it replies 429 with `Retry-After`.
`countCall` waits for Redis for at most 1 second. If Redis fails or stays silent, we log a warning and let
the request through.

**Design choice.** One counter per minute. The alternative was a sliding window that remembers every
request. We rejected it because it stores much more. The cost: around the change of a minute, a user
can briefly send up to twice the limit.

**What would break without it.** One script could run up the LLM bill.

**Likely questions**

- *Why count by user and not by IP?* A whole office can share one IP address.
- *Why are pings not limited?* They are the normal load, and each one is a single cheap Redis trip.
- *Why Redis and not memory?* With several servers, each would keep its own count.
- *Why let requests through when Redis is down?* A customer who cannot order is worse than a missing limit.
  The risk is that password guessing and support questions are not limited until Redis is back.
- *What if Redis answers after the 1 second?* The request has already gone on. `Promise.race` also handles
  a late error, so it cannot crash the process. A test checks this.

## 7. The simulator and the integrity check

**What and why.** `scripts/simulate.ts` behaves like 100 riders and a flow of 300 orders over 2
minutes. Riders move, ping, poll, sometimes ignore an offer, and send every accept twice at once.

**One request traced: the check at the end.** `GET /api/eval/integrity` runs `checkIntegrity` in
`src/eval/integrity.ts`. It counts orders accepted twice, riders over capacity now or at any past
assignment, and riders whose `load` differs from the slots they really hold.

**Design choice.** The check reads the real tables. The alternative was trusting what the simulator
saw. We do both, because a client cannot see a wrong `load` value.

**What would break without it.** A slot that is never given back causes no error. Riders would just
slowly stop getting offers.

**Likely questions**

- *Why do some orders take over 30 seconds to be accepted?* A few simulated riders ignore their
  offer on purpose. The order waits 30 seconds, then moves on, as the brief asks.
- *How do you know the check itself works?* A test breaks the data on purpose and expects it to notice.
- *Did testing find real bugs?* Yes. A freed slot did not wake waiting orders at once, so an old order
  could wait up to 30 seconds. Now `queueOrdersNear` in `src/dispatch/waiting.ts` does it.
- *Was there a race in that fix?* Yes. The wake-up used the job id `dispatch-<orderId>`. BullMQ drops a
  new job if one with the same id is still running. So if a job looked for riders, found none, and a slot
  became free just before that job ended, the wake-up was lost and the order waited for the sweeper.
  Now `queueWakeUp` in `src/dispatch/queue.ts` adds the job without an id, so it is never dropped. Two
  jobs for one order are safe: `dispatchOrder` locks the order and checks again that it needs a rider.

## Honest limitations

- A rider who goes silent after pick-up keeps the order, because they have the food. We show it as
  `RIDER_DELAY`, and a person has to step in. Before pick-up, we take the order back.
- A rider who stays online but never goes to the restaurant also keeps the order.
- Item prices come from the client, because the contract has no menu.
- The ETA uses assumed speed and ignores traffic and the rider's other order.
- `SKIP LOCKED` can pass over a nearer rider who is locked at that moment. It favours speed.
- Rate limits count per fixed minute, so a short burst across two minutes can be double the limit.
- One process runs the API and the worker. The locks already work across several processes, so the
  worker could be split out when load needs it.

## The three questions in the brief

**How do you prevent double assignment?**
Accept, expiry, cancel, pick-up and take-back all lock the order row first, so for one order they happen one at a time.
Dispatch locks the order, checks again that it needs a rider, then locks one rider with a free slot
and reserves it. If the code were still wrong, the database would refuse: one pending offer per order,
one accepted offer per order, and load can never pass capacity.

**What happens when a rider accepts after the timeout?**
They get 409 `OFFER_EXPIRED`. Accept compares the deadline with the database clock while holding the
order lock. So it is correct even if the expiry job has not run yet, and even if another rider is
accepting the same order at that moment.

**How do location writes scale?**
A ping is one Redis round trip and never touches PostgreSQL. Redis keeps only the latest position, so
memory depends on the number of riders, not pings. 10,000 riders pinging every 5 seconds is 2,000
pings a second, and Redis usually handles far more than that. After that, we would split the positions
by city, because a search never needs riders from another city. We have measured 100 riders, not 10,000.

## The 8 hardest architecture questions

Short answers to say out loud. The numbers behind them are in [ARCHITECTURE.md](ARCHITECTURE.md).

1. **Can this handle 50,000 orders a day?**
   I estimate a dinner peak of about 3 orders and 1,200 pings a second. On the live server I measured 2.5
   orders a second, but only 100 riders, and on my laptop one process handled about 14,000 requests a second.
   So I expect it to hold, but I have not proved the ping load on the live server.
2. **What breaks first at 10 times the load?**
   The single Node process, at about 6 times the peak by my estimate, because pings and offer polls add up
   to 24,000 requests a second. I would run several copies, then send offers to riders instead of letting
   them poll, because every poll reads PostgreSQL.
3. **Why lock rows in PostgreSQL and not in Redis?**
   The lock and the data are in the same place, so they commit or roll back together. A Redis lock can expire
   while its owner is still working, and then two workers think they own the order. If my code were still
   wrong, the unique indexes and the load check would refuse the write.
4. **What happens if Redis goes down?**
   Nothing important is lost, because orders, offers and payments are in PostgreSQL, and customers can still
   order after a wait of 1 second, without rate limits. Dispatch and pings stop until Redis returns, and then the
   sweeper queues the waiting orders. The weak spot is that reading an order that has a rider also waits,
   because it needs the rider's position.
5. **What if the server crashes in the middle of a dispatch?**
   The transaction rolls back, so there is never half an assignment. BullMQ sees that the job has stopped and
   runs it again, which took 30 seconds when I tested it. If the offer was already saved, the sweeper expires it on time.
6. **Why have both a queue and a sweeper?**
   The queue is fast: it starts the work as soon as an order is READY. The sweeper is the safety net: every
   2 seconds it looks in PostgreSQL for orders and offers whose job was lost. Two jobs for one order are
   harmless, because dispatch locks the order and checks it again.
7. **Why run the API and the worker in one process?**
   At this size it is simpler to deploy and to explain, and the brief allows it. The cost is that a busy API
   slows dispatch, and one crash stops both. They only talk through the queue and the database, so the worker
   can move to its own process later.
8. **How would you add batching without breaking the rules?**
   I would only change which rider is tried first: one who is already going to that restaurant for a customer
   nearby. Each order would still have its own offer and take its own slot, so the locks and limits stay the
   same. The risk is that this rider is not the nearest, so I would allow a delay of 3 minutes at most.
