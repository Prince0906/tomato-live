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
