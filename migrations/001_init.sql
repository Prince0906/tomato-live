-- Every actor is a user. Restaurants and riders have extra columns in their own tables.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id         uuid PRIMARY KEY REFERENCES users (id),
  lat        double precision NOT NULL,
  lng        double precision NOT NULL,
  eval_batch uuid
);

CREATE TABLE riders (
  id         uuid PRIMARY KEY REFERENCES users (id),
  capacity   int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  -- Pending offers plus active orders. The check is the last guard against overloading
  -- a rider: even a bug in our code cannot commit a load above capacity.
  load       int NOT NULL DEFAULT 0,
  eval_batch uuid,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES users (id),
  restaurant_id    uuid NOT NULL REFERENCES restaurants (id),
  rider_id         uuid REFERENCES riders (id),
  status           text NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  items            jsonb NOT NULL DEFAULT '[]',
  total            numeric(12, 2) NOT NULL CHECK (total > 0),
  dropoff_lat      double precision NOT NULL,
  dropoff_lng      double precision NOT NULL,
  refund_due       boolean NOT NULL DEFAULT false,
  idempotency_key  text NOT NULL,
  body_hash        text NOT NULL,
  -- When the sweeper should next look for a rider for this order.
  next_dispatch_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  accepted_at      timestamptz,
  ready_at         timestamptz,
  assigned_at      timestamptz,
  picked_up_at     timestamptz,
  delivered_at     timestamptz,
  cancelled_at     timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- The same key from the same customer can only ever create one order.
  UNIQUE (customer_id, idempotency_key)
);

CREATE INDEX orders_by_customer ON orders (customer_id, created_at DESC);
CREATE INDEX orders_waiting_for_rider ON orders (next_dispatch_at)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders (id),
  rider_id   uuid NOT NULL REFERENCES riders (id),
  status     text NOT NULL DEFAULT 'PENDING'
             CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

-- An order can be offered to one rider at a time, and accepted by one rider ever.
CREATE UNIQUE INDEX one_pending_offer_per_order ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX one_accepted_offer_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_by_order_and_rider ON offers (order_id, rider_id);
CREATE INDEX pending_offers_by_rider ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX pending_offers_by_expiry ON offers (expires_at) WHERE status = 'PENDING';

CREATE TABLE payment_events (
  id          text PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders (id),
  amount      numeric(12, 2) NOT NULL,
  body_hash   text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
