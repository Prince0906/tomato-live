import { pool } from '../db.js';

/** Counts broken rules in the database. Every number except the totals must be zero. */
export async function checkIntegrity() {
  const result = await pool.query(`
    WITH active AS (
      SELECT rider_id, count(*) AS slots FROM (
        SELECT rider_id FROM offers WHERE status = 'PENDING'
        UNION ALL
        SELECT rider_id FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')
      ) held GROUP BY rider_id
    ),
    -- For each assignment: how many orders did that rider hold at that moment?
    held_at_assignment AS (
      SELECT o.rider_id, count(*) AS held
      FROM orders o JOIN orders other ON other.rider_id = o.rider_id
        AND other.assigned_at <= o.assigned_at
        AND coalesce(other.delivered_at, other.cancelled_at, 'infinity') > o.assigned_at
      GROUP BY o.id
    )
    SELECT
      (SELECT count(*)::int FROM orders) AS total_orders,
      (SELECT count(*)::int FROM orders WHERE status = 'DELIVERED') AS delivered_orders,
      (SELECT count(*)::int FROM (
        SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) t
      ) AS orders_with_two_riders,
      (SELECT count(*)::int FROM offers f JOIN orders o ON o.id = f.order_id
        WHERE f.status = 'ACCEPTED' AND f.rider_id IS DISTINCT FROM o.rider_id) AS orders_with_wrong_rider,
      (SELECT count(*)::int FROM riders WHERE load > capacity) AS riders_over_capacity_now,
      (SELECT count(*)::int FROM held_at_assignment h JOIN riders r ON r.id = h.rider_id
        WHERE h.held > r.capacity) AS assignments_over_capacity_ever,
      (SELECT count(*)::int FROM riders r LEFT JOIN active a ON a.rider_id = r.id
        WHERE r.load <> coalesce(a.slots, 0)) AS riders_with_wrong_load`);
  return result.rows[0];
}
