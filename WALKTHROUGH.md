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
