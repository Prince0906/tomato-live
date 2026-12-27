-- The sweeper looks for these every 2 seconds, to find riders who accepted and disappeared.
CREATE INDEX orders_awaiting_pickup ON orders (rider_id) WHERE status = 'READY' AND rider_id IS NOT NULL;
