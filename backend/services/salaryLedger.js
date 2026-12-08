// services/salaryLedger.js
// The one definition of "salary earned". Salary totals read the staff_salary_ledger view
// (or the helpers here), never STAFF_SALARY rows in `transactions` directly:
//   - signed_amount: reversals (DEBIT) are negative, so a plain SUM nets them off.
//   - work_date: the day worked, not the day the row was entered.
// Never join money to booking_staff_assignments by (staff, booking): a staff member can have
// several assignments on one booking and every payment would be counted once per assignment.

const { WORK_DAY_SQL, WORK_DAY_JOIN } = require('./ceftExport');

const SALARY_LEDGER_VIEW_SQL = `
  CREATE OR REPLACE VIEW staff_salary_ledger AS
  SELECT s.*, pick.assignment_id
  FROM (
    SELECT t.transaction_id, t.staff_profile_id, t.booking_id, t.transaction_type, t.amount,
           CASE WHEN t.transaction_type = 'DEBIT' THEN -t.amount ELSE t.amount END AS signed_amount,
           ${WORK_DAY_SQL} AS work_date,
           t.status, t.notes, t.created_at,
           t.original_amount, t.edited_at, t.edited_by_name, t.edit_reason, t.edit_count
    FROM transactions t
    ${WORK_DAY_JOIN}
    WHERE t.category::text = 'STAFF_SALARY' AND t.staff_profile_id IS NOT NULL
  ) s
  -- One assignment per row: the one covering the day worked, else the latest.
  LEFT JOIN LATERAL (
    SELECT a.assignment_id
    FROM booking_staff_assignments a
    WHERE a.booking_id = s.booking_id AND a.staff_profile_id = s.staff_profile_id
    ORDER BY (s.work_date >= a.service_start_date::date
              AND (a.service_end_date IS NULL OR s.work_date <= a.service_end_date::date)) DESC NULLS LAST,
             (a.status::text <> 'CANCELLED') DESC,
             a.service_start_date DESC NULLS LAST, a.assignment_id
    LIMIT 1
  ) pick ON true`;

// One row per assignment (plus one per booking for money with no assignment at all). Each ledger
// row is given to exactly one assignment: the one covering the day worked, else the latest.
// year/month limit by day worked; includeEmpty keeps assignments with nothing earned.
const getSalaryBreakdown = async (db, staff_profile_id, { year = null, month = null, includeEmpty = false } = {}) => {
  const res = await db.query(`
    WITH l AS (
      SELECT s.*, SUM(s.signed_amount) OVER (PARTITION BY s.assignment_id, s.booking_id, s.work_date) AS day_net
      FROM staff_salary_ledger s
      WHERE s.staff_profile_id = $1 AND s.status::text = 'COMPLETED'
        AND ($2::int IS NULL OR (s.work_date >= make_date($2::int, $3::int, 1)
                                 AND s.work_date < make_date($2::int, $3::int, 1) + INTERVAL '1 month'))
    ),
    a AS (SELECT * FROM booking_staff_assignments WHERE staff_profile_id = $1),
    g AS (
      SELECT a.assignment_id, COALESCE(a.booking_id, l.booking_id) AS booking_id,
             a.service_start_date, a.service_end_date, a.daily_rate, a.amount_allocated, a.status,
             l.transaction_id, l.work_date, l.signed_amount, l.day_net, l.transaction_type, l.created_at,
             l.original_amount, l.edited_at, l.edited_by_name, l.edit_reason, l.edit_count
      FROM a FULL JOIN l ON l.assignment_id = a.assignment_id
    )
    SELECT COALESCE(g.assignment_id::text, 'unassigned-' || COALESCE(g.booking_id::text, 'none')) AS assignment_id,
           g.booking_id, b.booking_code, g.service_start_date, g.service_end_date, g.daily_rate,
           g.amount_allocated, g.status,
           NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
           NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name,
           b.client_id, b.patient_id,
           b.start_date AS booking_start_date, b.service_type, b.service_model,
           COALESCE(json_agg(json_build_object(
               'date', g.work_date, 'amount', g.signed_amount,
               'is_reversal', g.transaction_type = 'DEBIT',
               'original_amount', g.original_amount, 'edited_at', g.edited_at,
               'edited_by_name', g.edited_by_name, 'edit_reason', g.edit_reason,
               'edit_count', g.edit_count
             ) ORDER BY g.work_date, g.created_at
           ) FILTER (WHERE g.transaction_id IS NOT NULL), '[]'::json) AS daily_entries,
           COUNT(DISTINCT g.work_date) FILTER (WHERE g.day_net > 0)::int AS days_worked,
           COALESCE(SUM(g.signed_amount), 0) AS total_salary_earned
    FROM g
    LEFT JOIN bookings b ON b.booking_id = g.booking_id
    LEFT JOIN client_profiles cp ON cp.client_profile_id = b.client_id
    LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
    GROUP BY g.assignment_id, g.booking_id, g.service_start_date, g.service_end_date, g.daily_rate,
             g.amount_allocated, g.status, b.booking_code, b.client_id, b.patient_id,
             b.start_date, b.service_type, b.service_model,
             cp.honorific, cp.full_name, pp.honorific, pp.full_name
    HAVING $4::boolean OR COUNT(g.transaction_id) > 0
    ORDER BY g.service_start_date DESC NULLS LAST
  `, [staff_profile_id, year, month, includeEmpty]);
  return res.rows;
};

// Net salary for days worked before the 1st of the given month.
const getSalaryEarnedBefore = async (db, staff_profile_id, year, month) => {
  const res = await db.query(`
    SELECT COALESCE(SUM(signed_amount), 0) AS total
    FROM staff_salary_ledger
    WHERE staff_profile_id = $1 AND status::text = 'COMPLETED' AND work_date < make_date($2::int, $3::int, 1)
  `, [staff_profile_id, year, month]);
  return res.rows[0].total;
};

// Net salary of all time for one staff member.
const getSalaryEarnedTotal = async (db, staff_profile_id) => {
  const res = await db.query(
    `SELECT COALESCE(SUM(signed_amount), 0) AS total_earned
     FROM staff_salary_ledger WHERE staff_profile_id = $1 AND status::text = 'COMPLETED'`,
    [staff_profile_id]);
  return res.rows[0].total_earned;
};

// The work days the outstanding balance (current_earnings) is made of. Payouts are not tied to
// days, so the balance is treated as paid oldest-first: the unpaid days are the most recent
// days whose net salary adds up to the balance. The oldest of them can be partly paid.
// Whatever the days don't explain (bonuses, deductions, advances) is returned as other_amount.
const getUnpaidSalaryDays = async (db, staff_profile_id) => {
  const balRes = await db.query(
    `SELECT COALESCE(current_earnings, 0) AS outstanding FROM staff_profiles WHERE staff_profile_id = $1`,
    [staff_profile_id]);
  if (!balRes.rows.length) return null;
  const outstanding = Number(balRes.rows[0].outstanding);

  const dayRes = await db.query(`
    SELECT l.work_date::text AS date, SUM(l.signed_amount) AS amount,
           STRING_AGG(DISTINCT b.booking_code, ', ') AS booking_codes
    FROM staff_salary_ledger l
    LEFT JOIN bookings b ON b.booking_id = l.booking_id
    WHERE l.staff_profile_id = $1 AND l.status::text = 'COMPLETED'
    GROUP BY l.work_date
    HAVING SUM(l.signed_amount) > 0
    ORDER BY l.work_date DESC`, [staff_profile_id]);

  const cents = (n) => Math.round(Number(n) * 100);
  let remaining = cents(outstanding);
  const days = [];
  for (const row of dayRes.rows) {
    if (remaining <= 0) break;
    const full = cents(row.amount);
    const unpaid = Math.min(full, remaining);
    days.push({
      date: row.date,
      booking_codes: row.booking_codes || null,
      amount: unpaid / 100,
      full_amount: full / 100,
      partly_paid: unpaid < full,
    });
    remaining -= unpaid;
  }
  days.reverse();
  return { outstanding, days, other_amount: Math.max(remaining, 0) / 100 };
};

module.exports = { SALARY_LEDGER_VIEW_SQL, getSalaryEarnedTotal, getSalaryBreakdown, getSalaryEarnedBefore, getUnpaidSalaryDays };
