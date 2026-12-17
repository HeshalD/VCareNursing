// Read-only money statement for one care staff member: everything that moved their balance.
//   balance = salary earned + bonuses − deductions − advances − payouts
// `unexplained` is whatever the stored balance holds that those rows don't account for.
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const ACTOR = (col) => `(SELECT ist.full_name FROM internal_staff ist WHERE ist.user_id = ${col} LIMIT 1)`;

async function getMoneyStatement(db, staffProfileId) {
  const prof = await db.query(
    `SELECT COALESCE(current_earnings, 0) AS balance FROM staff_profiles WHERE staff_profile_id = $1`,
    [staffProfileId]
  );
  if (!prof.rows.length) return null;

  const [months, txs, payouts, lines, removed] = await Promise.all([
    db.query(
      `SELECT to_char(work_date, 'YYYY-MM') AS month, COUNT(DISTINCT work_date)::int AS days, SUM(signed_amount) AS amount
       FROM staff_salary_ledger WHERE staff_profile_id = $1 GROUP BY 1 ORDER BY 1`,
      [staffProfileId]
    ),
    db.query(
      `SELECT t.transaction_id, t.category::text AS category, t.amount, t.notes, t.created_at, t.reference_number,
              t.payment_method::text AS payment_method, t.bank_account_id,
              (SELECT COALESCE(ba.account_nickname, ba.bank_name) FROM bank_accounts ba WHERE ba.account_id = t.bank_account_id) AS account_name,
              t.original_amount, t.edited_at, t.edited_by_name, t.edit_reason,
              to_char(COALESCE(t.salary_month, date_trunc('month', t.created_at)::date), 'YYYY-MM') AS salary_month,
              ${ACTOR('COALESCE(t.created_by, t.verified_by)')} AS by_name
       FROM transactions t
       WHERE t.staff_profile_id = $1 AND t.status::text = 'COMPLETED'
         AND t.category::text IN ('STAFF_BONUS', 'STAFF_DEDUCTION', 'STAFF_ADVANCE')`,
      [staffProfileId]
    ),
    db.query(
      `SELECT p.staff_payment_id, p.amount_paid, p.status::text AS status, p.payment_method::text AS payment_method,
              p.reference_number, p.notes, p.paid_at, p.period_from::text AS period_from, p.period_to::text AS period_to,
              p.voided_at, p.voided_by_name, p.void_reason, ${ACTOR('p.paid_by')} AS by_name,
              to_char(COALESCE(p.salary_month, date_trunc('month', p.paid_at)::date), 'YYYY-MM') AS salary_month
       FROM staff_payments_tracking p WHERE p.staff_profile_id = $1`,
      [staffProfileId]
    ),
    db.query(
      `SELECT l.staff_payment_id, l.kind, l.amount, l.reason, l.transaction_id, l.voided_at
       FROM staff_payout_lines l
       JOIN staff_payments_tracking p ON p.staff_payment_id = l.staff_payment_id
       WHERE p.staff_profile_id = $1 ORDER BY l.created_at, l.kind`,
      [staffProfileId]
    ),
    // Voided bonuses / deductions and deleted advances only survive in the activity log.
    db.query(
      `SELECT log_id, action_type, actor_name, created_at, details FROM activity_log
       WHERE action_type IN ('STAFF_ENTRY_VOIDED', 'ADVANCE_DELETED') AND details->>'staff_profile_id' = $1::text`,
      [staffProfileId]
    ),
  ]);

  const paidAt = new Map(payouts.rows.map((p) => [p.staff_payment_id, p.paid_at]));
  // Bonus / deduction rows that were entered inside the Record payout window.
  const fromPayout = new Map(lines.rows.filter((l) => l.transaction_id && !l.voided_at)
    .map((l) => [l.transaction_id, { kind: l.kind, paid_at: paidAt.get(l.staff_payment_id) }]));

  const KIND = { STAFF_BONUS: 'BONUS', STAFF_DEDUCTION: 'DEDUCTION', STAFF_ADVANCE: 'ADVANCE' };
  const entries = [
    ...txs.rows.map((t) => ({
      id: t.transaction_id,
      type: KIND[t.category],
      date: t.created_at,
      amount: round2(t.amount),
      note: t.notes || null,
      by: t.by_name || null,
      salary_month: t.salary_month,
      method: t.category === 'STAFF_ADVANCE' ? t.payment_method : null,
      bank_account_id: t.bank_account_id,
      account_name: t.account_name,
      from_payout: fromPayout.get(t.transaction_id) || null,
      advance_id: t.category === 'STAFF_ADVANCE' ? t.reference_number : null,
      edited_at: t.edited_at,
      edited_by: t.edited_by_name,
      edit_reason: t.edit_reason,
      original_amount: t.edited_at && t.original_amount !== null ? round2(t.original_amount) : null,
    })),
    ...removed.rows.map((r) => {
      const d = r.details || {};
      const advance = r.action_type === 'ADVANCE_DELETED';
      return {
        id: String(r.log_id),
        type: advance ? 'ADVANCE' : KIND[d.kind],
        date: (advance ? d.advance_date : d.date) || r.created_at,
        amount: round2(d.amount),
        note: (advance ? d.advance_code : d.note) || null,
        by: null,
        voided: true,
        voided_by: r.actor_name,
        voided_at: r.created_at,
        void_reason: d.reason || null,
      };
    }),
    ...payouts.rows.map((p) => ({
      id: p.staff_payment_id,
      type: 'PAYOUT',
      date: p.paid_at,
      amount: round2(p.amount_paid),
      note: [p.reference_number, p.notes].filter(Boolean).join(' · ') || null,
      by: p.by_name || null,
      method: p.payment_method,
      salary_month: p.salary_month,
      period_from: p.period_from,
      period_to: p.period_to,
      voided: p.status === 'VOIDED',
      voided_by: p.voided_by_name,
      voided_at: p.voided_at,
      void_reason: p.void_reason,
      lines: lines.rows.filter((l) => l.staff_payment_id === p.staff_payment_id)
        .map((l) => ({ kind: l.kind, amount: round2(l.amount), reason: l.reason })),
    })),
  ].sort((a, b) => new Date(b.date) - new Date(a.date));

  const sum = (type) => round2(entries.filter((e) => e.type === type && !e.voided).reduce((n, e) => n + e.amount, 0));
  const totals = {
    earned: round2(months.rows.reduce((n, m) => n + Number(m.amount), 0)),
    bonuses: sum('BONUS'),
    deductions: sum('DEDUCTION'),
    advances: sum('ADVANCE'),
    paid: sum('PAYOUT'),
    balance: round2(prof.rows[0].balance),
  };
  totals.unexplained = round2(totals.balance - (totals.earned + totals.bonuses - totals.deductions - totals.advances - totals.paid));

  const paidByMonth = {};
  entries.filter((e) => e.type === 'PAYOUT' && !e.voided)
    .forEach((e) => { paidByMonth[e.salary_month] = round2((paidByMonth[e.salary_month] || 0) + e.amount); });

  return {
    totals,
    paid_by_month: Object.keys(paidByMonth).sort().map((month) => ({ month, amount: paidByMonth[month] })),
    months: months.rows.map((m) => ({ month: m.month, days: m.days, amount: round2(m.amount) })),
    entries,
  };
}

module.exports = { getMoneyStatement };
