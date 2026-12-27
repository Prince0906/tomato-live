CREATE INDEX orders_by_rider ON orders (rider_id, assigned_at) WHERE rider_id IS NOT NULL;
