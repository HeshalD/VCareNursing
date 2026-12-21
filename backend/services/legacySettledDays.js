// services/legacySettledDays.js
// Days marked paid by the one-time backfill (paid_out_legacy) have no payout id, so nothing
// releases them when the money behind them goes away: a payout from before day-based payouts
// is voided, or a settled day's rate is raised. This re-opens them.
//
// Shortfall = value of all settled days − (payouts + advances + deductions − bonuses).
// Only backfilled days are re-opened, newest first, whole days until the shortfall is covered.
// Days settled by a recorded payout stay with it; any difference there stays in the
// balance brought forward. The balance itself (current_earnings) is never touched.

const CREDITED = `a.salary_status = 'PAID' AND COALESCE(a.salary_amount, 0) > 0`;

/** Returns the service dates re-opened. Must run in the caller's transaction. */
async function reopenLegacyDays(client, staffProfileId) {
  const res = await client.query(
    `SELECT
       COALESCE((SELECT SUM(a.salary_amount) FROM staff_daily_attendance a
                 WHERE a.staff_profile_id = $1 AND a.paid_out_at IS NOT NULL AND ${CREDITED}), 0)
     - COALESCE((SELECT SUM(amount_paid) FROM staff_payments_tracking
                 WHERE staff_profile_id = $1 AND status IS DISTINCT FROM 'VOIDED'), 0)
     - COALESCE((SELECT SUM(CASE WHEN category::text = 'STAFF_BONUS' THEN -amount ELSE amount END)
                 FROM transactions
                 WHERE staff_profile_id = $1 AND status::text = 'COMPLETED'
                   AND category::text IN ('STAFF_ADVANCE', 'STAFF_DEDUCTION', 'STAFF_BONUS')), 0) AS shortfall`,
    [staffProfileId]
  );
  let shortfall = Number(res.rows[0].shortfall);
  if (!(shortfall > 0.004)) return [];

  const days = await client.query(
    `SELECT a.attendance_id, a.service_date::text AS service_date, a.salary_amount
     FROM staff_daily_attendance a
     WHERE a.staff_profile_id = $1 AND a.paid_out_at IS NOT NULL AND a.paid_out_legacy
       AND a.paid_out_payout_id IS NULL AND ${CREDITED}
     ORDER BY a.service_date DESC, a.created_at DESC, a.attendance_id DESC
     FOR UPDATE`,
    [staffProfileId]
  );
  const ids = [];
  const dates = [];
  for (const d of days.rows) {
    if (!(shortfall > 0.004)) break;
    ids.push(d.attendance_id);
    dates.push(d.service_date);
    shortfall -= Number(d.salary_amount);
  }
  if (ids.length) {
    await client.query(
      `UPDATE staff_daily_attendance
       SET paid_out_at = NULL, paid_out_legacy = false, updated_at = NOW()
       WHERE attendance_id = ANY($1::uuid[])`,
      [ids]
    );
  }
  return dates;
}

module.exports = { reopenLegacyDays };
