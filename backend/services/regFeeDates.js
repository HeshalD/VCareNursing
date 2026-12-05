// services/regFeeDates.js
// The day a client's registration counts for their salesperson. Read from the ledger at query time, so
// setting or switching a salesperson never moves it. (client_salesperson_assignments.assigned_at is only
// when the pointer was set.)
//
// reg_fee_date (Asia/Colombo day) = the ledger payment that completes the reg fee. A PAID/EXPIRED client
// whose ledger doesn't add up to the fee falls back to their last ledger payment, then to the profile's
// paid date. NULL = not paid (unpaid, part paid or waived), which is not counted.
// Renewals don't move it: the first time the payments reach the fee wins.
const REG_FEE_DATES = `
  (SELECT cp.client_profile_id AS client_id,
          COALESCE(
            MIN(p.day) FILTER (WHERE p.running >= COALESCE(NULLIF(cp.reg_fee_amount, 0), 0.01)),
            CASE WHEN cp.reg_fee_status IN ('PAID', 'EXPIRED')
                 THEN COALESCE(MAX(p.day), (cp.reg_fee_paid_at AT TIME ZONE 'Asia/Colombo')::date) END
          ) AS reg_fee_date
     FROM client_profiles cp
     LEFT JOIN (
       SELECT l.client_id, l.day, SUM(l.amount) OVER (PARTITION BY l.client_id ORDER BY l.day) AS running
         FROM (SELECT client_id, amount,
                      COALESCE(transaction_date::date, (created_at AT TIME ZONE 'Asia/Colombo')::date) AS day
                 FROM transactions
                WHERE category = 'REGISTRATION_FEE' AND transaction_type = 'CREDIT' AND status = 'COMPLETED') l
     ) p ON p.client_id = cp.client_profile_id
    GROUP BY cp.client_profile_id)`;

// Registrations credited (origin rows) per salesperson, paid ones only. Replaces the stored
// internal_staff.registrations_* counters, which count unpaid clients too.
// `where` filters the joined rows (aliases a = assignment, rf = reg fee date).
const registrationTotalsSql = (where = '') => `
  SELECT a.salesperson_id, SUM(a.credited_amount) AS amount, COUNT(*)::int AS total
    FROM client_salesperson_assignments a
    JOIN ${REG_FEE_DATES} rf ON rf.client_id = a.client_id
   WHERE a.is_origin AND rf.reg_fee_date IS NOT NULL ${where ? `AND ${where}` : ''}
   GROUP BY a.salesperson_id`;

const getRegistrationTotals = async (executor, salespersonId) => {
  const res = await executor.query(registrationTotalsSql('a.salesperson_id = $1'), [salespersonId]);
  return {
    registrations_brought_count: res.rows[0]?.total || 0,
    registrations_total_amount: parseFloat(res.rows[0]?.amount || 0),
  };
};

module.exports = { REG_FEE_DATES, registrationTotalsSql, getRegistrationTotals };
