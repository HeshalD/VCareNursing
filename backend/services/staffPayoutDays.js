// services/staffPayoutDays.js
// Day-based staff payouts.
//
// Salary is credited to a staff member's balance (staff_profiles.current_earnings) one day
// at a time. A payout used to be a lump subtracted from that balance, with nothing recording
// which days it covered. This module ties payouts to days:
//
//   * A credited day (staff_daily_attendance.salary_status = 'PAID', amount > 0) is
//     UNSETTLED until a payout covers it (paid_out_at IS NULL).
//   * The payout drawer lists the unsettled days. The admin ticks the days to pay, may
//     change their rates, confirm undecided days, add bonuses/deductions, and round the total.
//     Only the ticked days are settled.
//   * "Balance brought forward" = current_earnings − Σ unsettled credited days. It is never
//     stored: it is whatever of the balance is NOT explained by an unsettled day (an old
//     payout that part-covered a day, bonuses, drift). It is a signed line the admin can
//     include in the payout. Paying through this flow keeps it unchanged.
//
// Money maths for one payout (P = amount actually paid):
//   P = Σ selected days (after rate edits) + brought forward (if included)
//       + bonuses − deductions ± rounding
// Bonuses, deductions and rounding are written to the ledger like the stand-alone bonus /
// deduction screens do (but with no WhatsApp/SMS notice), so current_earnings first moves
// by (bonuses − deductions ± rounding) and the payout then takes P off it. Everything
// happens in the caller's single transaction.

const { correctSalaryAmount } = require('./amountCorrections');
const { parsePaymentDate } = require('../utils/paymentDate');
const { reopenLegacyDays } = require('./legacySettledDays');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const fail = (status, message) => Object.assign(new Error(message), { httpStatus: status });

const TODAY_SQL = `(NOW() AT TIME ZONE 'Asia/Colombo')::date`;

// A pending day can be confirmed (and so paid) once there is something to confirm:
// the staff member was present, or an in/out time was logged.
const CONFIRMABLE_PENDING_SQL = `(a.salary_status = 'PENDING' AND a.service_date <= ${TODAY_SQL}
                                  AND (a.attendance_status = 'PRESENT' OR a.hours_served IS NOT NULL))`;
const CREDITED_SQL = `(a.salary_status = 'PAID' AND COALESCE(a.salary_amount, 0) > 0)`;

// ── Advances ─────────────────────────────────────────────────────────────────
//
// An advance comes off current_earnings when it is given, so it sits inside the brought-forward
// figure until a payout takes it off. staff_advance_recoveries records how much of each advance
// each payout has taken. Which DAYS an advance covers is never stored: it is worked out
// oldest-day-first wherever it is shown, so rate changes and revoked days just re-flow.

const ADVANCE_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit' });
const dayLabel = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Approved advances not yet fully taken off a payout, oldest first. Voided payouts don't count. */
async function getOutstandingAdvances(executor, staffProfileId) {
  const res = await executor.query(
    `SELECT a.advance_id, COALESCE(a.approved_at, a.requested_at) AS given_at,
            a.amount_requested - COALESCE((
              SELECT SUM(r.amount) FROM staff_advance_recoveries r
              LEFT JOIN staff_payments_tracking p ON p.staff_payment_id = r.staff_payment_id
              WHERE r.advance_id = a.advance_id AND p.status IS DISTINCT FROM 'VOIDED'), 0) AS outstanding
     FROM staff_advances a
     WHERE a.staff_profile_id = $1 AND a.status = 'APPROVED'
     ORDER BY COALESCE(a.approved_at, a.requested_at), a.advance_id`,
    [staffProfileId]
  );
  return res.rows
    .map((r) => ({ advance_id: r.advance_id, date: ADVANCE_DAY.format(new Date(r.given_at)), amount: round2(r.outstanding) }))
    .filter((r) => r.amount > 0);
}

/** Records `take` as recovered by this payout (oldest advance first); returns the payout lines. */
async function recoverAdvances(client, advances, staffPaymentId, take) {
  let left = round2(take);
  const lines = [];
  for (const a of advances) {
    const amount = round2(Math.min(a.amount, left));
    if (amount <= 0) break;
    await client.query(
      `INSERT INTO staff_advance_recoveries (advance_id, staff_payment_id, amount) VALUES ($1, $2, $3)`,
      [a.advance_id, staffPaymentId, amount]
    );
    lines.push({ kind: 'ADVANCE', amount: -amount, reason: `Advance given ${dayLabel(a.date)}`, txId: null });
    left = round2(left - amount);
  }
  return lines;
}

/**
 * Creates the recoveries table (run by migrate.js). On first creation, advances already taken off
 * earlier payouts are marked recovered: only advances given after the staff member's last payout,
 * and still showing in the brought-forward figure, stay outstanding (newest first).
 */
async function ensureAdvanceRecoveries(executor) {
  const exists = (await executor.query(`SELECT to_regclass('staff_advance_recoveries') AS t`)).rows[0].t !== null;
  if (exists) return null;
  const conn = executor.pool ? await executor.pool.connect() : executor;
  try {
    await conn.query('BEGIN');
    await conn.query(`
      CREATE TABLE staff_advance_recoveries (
        recovery_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        advance_id UUID NOT NULL REFERENCES staff_advances(advance_id) ON DELETE CASCADE,
        staff_payment_id UUID REFERENCES staff_payments_tracking(staff_payment_id) ON DELETE CASCADE,
        amount NUMERIC(12,2) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )`);
    await conn.query(`CREATE INDEX idx_staff_advance_recoveries_advance ON staff_advance_recoveries (advance_id)`);
    const res = await conn.query(`
      WITH adv AS (
        SELECT a.advance_id, a.staff_profile_id, a.amount_requested AS amt,
               (lp.at IS NULL OR COALESCE(a.approved_at, a.requested_at) > lp.at) AS after_last_payout,
               GREATEST(COALESCE((SELECT SUM(d.salary_amount) FROM staff_daily_attendance d
                                  WHERE d.staff_profile_id = a.staff_profile_id AND d.paid_out_at IS NULL
                                    AND d.salary_status = 'PAID' AND d.salary_amount > 0), 0)
                        - COALESCE(sp.current_earnings, 0), 0) AS owed,
               COALESCE(SUM(a.amount_requested) OVER (
                 PARTITION BY a.staff_profile_id
                 ORDER BY COALESCE(a.approved_at, a.requested_at) DESC, a.advance_id
                 ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS newer
        FROM staff_advances a
        JOIN staff_profiles sp ON sp.staff_profile_id = a.staff_profile_id
        LEFT JOIN (SELECT staff_profile_id, MAX(created_at) AS at FROM staff_payments_tracking
                   WHERE status IS DISTINCT FROM 'VOIDED' GROUP BY staff_profile_id) lp
               ON lp.staff_profile_id = a.staff_profile_id
        WHERE a.status = 'APPROVED'
      ),
      done AS (
        SELECT advance_id,
               amt - CASE WHEN after_last_payout THEN LEAST(amt, GREATEST(owed - newer, 0)) ELSE 0 END AS recovered
        FROM adv
      )
      INSERT INTO staff_advance_recoveries (advance_id, amount)
      SELECT advance_id, recovered FROM done WHERE recovered > 0`);
    await conn.query('COMMIT');
    return res.rowCount;
  } catch (e) {
    await conn.query('ROLLBACK');
    throw e;
  } finally {
    if (executor.pool) conn.release();
  }
}

// ── Reading ──────────────────────────────────────────────────────────────────

/**
 * Everything the Record payout drawer needs: the unsettled days, the balance and the
 * balance brought forward.
 */
async function getPayoutDays(executor, staffProfileId) {
  const daysRes = await executor.query(
    `SELECT a.attendance_id, a.service_date::text AS service_date, a.salary_status,
            a.salary_amount, a.attendance_status, a.hours_served, a.entry_mode,
            a.assignment_id, a.booking_id, a.shift_slot_id, a.reschedule_id,
            b.booking_code, b.service_model,
            NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
            bsa.daily_rate AS assignment_rate,
            t.original_amount, t.edited_at, t.edited_by_name, t.edit_reason, t.edit_count
     FROM staff_daily_attendance a
     JOIN bookings b ON b.booking_id = a.booking_id
     JOIN booking_staff_assignments bsa ON bsa.assignment_id = a.assignment_id
     LEFT JOIN client_profiles c ON c.client_profile_id = b.client_id
     LEFT JOIN transactions t ON t.transaction_id = a.salary_transaction_id
     WHERE a.staff_profile_id = $1 AND a.paid_out_at IS NULL
       AND (${CREDITED_SQL} OR ${CONFIRMABLE_PENDING_SQL})
     ORDER BY a.service_date ASC, b.booking_code ASC, a.created_at ASC`,
    [staffProfileId]
  );

  const sumRes = await executor.query(
    `SELECT COALESCE(sp.current_earnings, 0) AS earnings,
            COALESCE((SELECT SUM(a.salary_amount) FROM staff_daily_attendance a
                      WHERE a.staff_profile_id = sp.staff_profile_id AND a.paid_out_at IS NULL
                        AND ${CREDITED_SQL}), 0) AS unsettled,
            (SELECT COUNT(*) FROM staff_daily_attendance a
             WHERE a.staff_profile_id = sp.staff_profile_id AND a.salary_status = 'PENDING'
               AND a.service_date <= ${TODAY_SQL}
               AND NOT (a.attendance_status = 'PRESENT' OR a.hours_served IS NOT NULL))::int AS awaiting_time
     FROM staff_profiles sp WHERE sp.staff_profile_id = $1`,
    [staffProfileId]
  );
  if (!sumRes.rows.length) throw fail(404, 'Staff profile not found');
  const s = sumRes.rows[0];

  const days = daysRes.rows.map((d) => ({
    attendance_id: d.attendance_id,
    service_date: d.service_date,
    status: d.salary_status === 'PAID' ? 'CREDITED' : 'UNDECIDED',
    amount: d.salary_status === 'PAID' ? round2(d.salary_amount) : round2(d.assignment_rate),
    assignment_id: d.assignment_id,
    assignment_rate: round2(d.assignment_rate),
    booking_id: d.booking_id,
    booking_code: d.booking_code,
    client_name: d.client_name,
    service_model: d.service_model,
    hours_served: d.hours_served === null ? null : Number(d.hours_served),
    entry_mode: d.entry_mode,
    is_shift: !!d.shift_slot_id,
    is_reschedule: !!d.reschedule_id,
    original_amount: d.original_amount,
    edited_at: d.edited_at,
    edited_by_name: d.edited_by_name,
    edit_reason: d.edit_reason,
    edit_count: d.edit_count,
  }));

  // Days already paid out, shown greyed on the calendar for context (not selectable). The months
  // the unpaid days span, plus the last 2 months (this and the previous one), so recently settled
  // days stay visible; an old staff member still doesn't return years of history.
  let paidDays = [];
  if (days.length) {
    const paidRes = await executor.query(
      `SELECT a.attendance_id, a.service_date::text AS service_date, a.salary_amount,
              a.paid_out_at, b.booking_code,
              NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name
       FROM staff_daily_attendance a
       JOIN bookings b ON b.booking_id = a.booking_id
       LEFT JOIN client_profiles c ON c.client_profile_id = b.client_id
       WHERE a.staff_profile_id = $1 AND a.paid_out_at IS NOT NULL AND ${CREDITED_SQL}
         AND a.service_date >= LEAST(date_trunc('month', $2::date),
                                     date_trunc('month', ${TODAY_SQL}) - INTERVAL '1 month')
         AND a.service_date < date_trunc('month', $3::date) + INTERVAL '1 month'
       ORDER BY a.service_date ASC, b.booking_code ASC`,
      [staffProfileId, days[0].service_date, days[days.length - 1].service_date]
    );
    paidDays = paidRes.rows.map((d) => ({
      attendance_id: d.attendance_id, service_date: d.service_date, amount: round2(d.salary_amount),
      booking_code: d.booking_code, client_name: d.client_name, paid_out_at: d.paid_out_at,
    }));
  }

  return {
    current_earnings: round2(s.earnings),
    carry: round2(Number(s.earnings) - Number(s.unsettled)),
    awaiting_time_count: s.awaiting_time,
    days,
    paid_days: paidDays,
    advances: await getOutstandingAdvances(executor, staffProfileId),
  };
}

/** The days and lines a payout settled — for the details drawer and the salary sheet. */
async function getPayoutBreakdown(executor, staffPaymentId) {
  const daysRes = await executor.query(
    `SELECT a.attendance_id, a.service_date::text AS service_date, a.salary_amount,
            b.booking_code,
            NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
            t.original_amount, t.edited_at
     FROM staff_daily_attendance a
     JOIN bookings b ON b.booking_id = a.booking_id
     LEFT JOIN client_profiles c ON c.client_profile_id = b.client_id
     LEFT JOIN transactions t ON t.transaction_id = a.salary_transaction_id
     WHERE a.paid_out_payout_id = $1
     ORDER BY b.booking_code, a.service_date`,
    [staffPaymentId]
  );
  const linesRes = await executor.query(
    `SELECT line_id, kind, amount, reason, voided_at
     FROM staff_payout_lines WHERE staff_payment_id = $1 AND voided_at IS NULL
     ORDER BY created_at, kind`,
    [staffPaymentId]
  );
  return {
    days: daysRes.rows.map((d) => ({
      attendance_id: d.attendance_id,
      date: d.service_date,
      booking_code: d.booking_code,
      client_name: d.client_name,
      amount: round2(d.salary_amount),
      original_amount: d.edited_at && d.original_amount !== null ? round2(d.original_amount) : null,
    })),
    lines: linesRes.rows.map((l) => ({ kind: l.kind, amount: round2(l.amount), reason: l.reason })),
  };
}

// ── Settling days outside the day-picker flow ────────────────────────────────

/**
 * Payouts made WITHOUT picking days (bulk payouts, the plain amount API) still settle days:
 * the oldest unsettled credited days, while the payout amount covers them in full.
 * Must run in the caller's transaction after the payout row exists.
 */
async function settleDaysOldestFirst(client, staffProfileId, amount, staffPaymentId) {
  const rows = await client.query(
    `SELECT attendance_id, salary_amount FROM staff_daily_attendance a
     WHERE a.staff_profile_id = $1 AND a.paid_out_at IS NULL AND ${CREDITED_SQL}
     ORDER BY a.service_date, a.created_at, a.attendance_id
     FOR UPDATE`,
    [staffProfileId]
  );
  // An outstanding advance already paid for part of these days, so it counts towards closing them.
  const advances = await getOutstandingAdvances(client, staffProfileId);
  const advanceTotal = round2(advances.reduce((s, a) => s + a.amount, 0));
  let remaining = round2(amount + advanceTotal);
  const ids = [];
  for (const r of rows.rows) {
    const a = round2(r.salary_amount);
    if (a > remaining + 0.004) break;
    ids.push(r.attendance_id);
    remaining = round2(remaining - a);
  }
  if (ids.length) {
    await client.query(
      `UPDATE staff_daily_attendance
       SET paid_out_payout_id = $2, paid_out_at = NOW(), paid_out_legacy = false
       WHERE attendance_id = ANY($1::uuid[])`,
      [ids, staffPaymentId]
    );
  }
  if (advanceTotal > 0) {
    // What is still negative in the brought-forward figure is the part not yet recovered.
    const bal = await client.query(
      `SELECT COALESCE(sp.current_earnings, 0)
              - COALESCE((SELECT SUM(a.salary_amount) FROM staff_daily_attendance a
                          WHERE a.staff_profile_id = sp.staff_profile_id AND a.paid_out_at IS NULL AND ${CREDITED_SQL}), 0) AS carry
       FROM staff_profiles sp WHERE sp.staff_profile_id = $1`,
      [staffProfileId]
    );
    const stillOwed = Math.min(advanceTotal, Math.max(0, -Number(bal.rows[0].carry)));
    const lines = await recoverAdvances(client, advances, staffPaymentId, advanceTotal - stillOwed);
    for (const l of lines) {
      await client.query(
        `INSERT INTO staff_payout_lines (staff_payment_id, kind, amount, reason) VALUES ($1, $2, $3, $4)`,
        [staffPaymentId, l.kind, l.amount, l.reason]
      );
    }
  }
  return ids.length;
}

/**
 * One-time backfill (run by migrate.js when the columns are first created): for each staff
 * member, mark the oldest credited days settled up to what has already left their balance —
 * payouts, advances and deductions, less bonuses. Whatever is left over appears live as the
 * balance brought forward.
 * Returns the number of days marked.
 */
async function backfillSettledDays(executor) {
  // Runs once over every staff member's history, so it gets its own connection with no
  // statement timeout (the pool default is 60s).
  const conn = executor.pool ? await executor.pool.connect() : executor;
  try {
    if (executor.pool) await conn.query('SET statement_timeout = 0');
    return await runBackfill(conn);
  } finally {
    if (executor.pool) {
      try { await conn.query('RESET statement_timeout'); } catch (e) { /* ignore */ }
      conn.release();
    }
  }
}

async function runBackfill(executor) {
  const res = await executor.query(
    `WITH payouts AS (
       SELECT staff_profile_id, SUM(amount_paid) AS paid, MAX(paid_at) AS last_paid
       FROM staff_payments_tracking WHERE status IS DISTINCT FROM 'VOIDED'
       GROUP BY staff_profile_id
     ),
     others AS (
       SELECT staff_profile_id,
              SUM(CASE WHEN category::text IN ('STAFF_ADVANCE', 'STAFF_DEDUCTION') THEN amount ELSE -amount END) AS net
       FROM transactions
       WHERE staff_profile_id IS NOT NULL AND status::text = 'COMPLETED'
         AND category::text IN ('STAFF_ADVANCE', 'STAFF_DEDUCTION', 'STAFF_BONUS')
       GROUP BY staff_profile_id
     ),
     taken AS (
       SELECT COALESCE(p.staff_profile_id, o.staff_profile_id) AS staff_profile_id,
              COALESCE(p.paid, 0) + COALESCE(o.net, 0) AS settled_total,
              p.last_paid
       FROM payouts p FULL JOIN others o ON o.staff_profile_id = p.staff_profile_id
     ),
     running AS (
       SELECT a.attendance_id, a.staff_profile_id,
              SUM(a.salary_amount) OVER (PARTITION BY a.staff_profile_id
                                         ORDER BY a.service_date, a.created_at, a.attendance_id) AS cum
       FROM staff_daily_attendance a
       WHERE a.salary_status = 'PAID' AND COALESCE(a.salary_amount, 0) > 0 AND a.paid_out_at IS NULL
     )
     UPDATE staff_daily_attendance a
     SET paid_out_at = COALESCE(tk.last_paid, NOW()), paid_out_legacy = true
     FROM running r
     JOIN taken tk ON tk.staff_profile_id = r.staff_profile_id
     WHERE a.attendance_id = r.attendance_id
       AND tk.settled_total > 0
       AND r.cum <= tk.settled_total + 0.005`
  );
  return res.rowCount;
}

// ── Ledger lines (no notifications) ──────────────────────────────────────────

async function postBonusLine(client, { staffProfileId, amount, reason, userId, at = null, salaryMonth = null }) {
  await client.query(
    `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) + $1 WHERE staff_profile_id = $2`,
    [amount, staffProfileId]
  );
  await client.query(
    `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at) VALUES ($2, $1::numeric, NOW())
     ON CONFLICT (staff_profile_id) DO UPDATE SET balance = staff_wallet.balance + $1::numeric, updated_at = NOW()`,
    [amount, staffProfileId]
  );
  const tx = await client.query(
    `INSERT INTO transactions (staff_profile_id, category, amount, transaction_type, notes, created_by, verified_by, status, created_at, salary_month)
     VALUES ($1, 'STAFF_BONUS', $2, 'CREDIT', $3, $4, $4, 'COMPLETED', COALESCE($5::timestamptz, NOW()), $6::date) RETURNING transaction_id`,
    [staffProfileId, amount, reason, userId, at, salaryMonth]
  );
  const txId = tx.rows[0].transaction_id;
  await client.query(
    `INSERT INTO staff_wallet_transactions (staff_profile_id, type, amount, reason, reference_id, created_at)
     VALUES ($1, 'CREDIT', $2, 'MANUAL_BONUS', $3, COALESCE($4::timestamptz, NOW()))`,
    [staffProfileId, amount, txId, at]
  );
  return txId;
}

async function postDeductionLine(client, { staffProfileId, amount, reason, userId, at = null, salaryMonth = null }) {
  // A deduction larger than the balance leaves it negative (recovered from later earnings),
  // same as the stand-alone deduction screen.
  await client.query(
    `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) - $1 WHERE staff_profile_id = $2`,
    [amount, staffProfileId]
  );
  await client.query(
    `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at) VALUES ($2, -($1::numeric), NOW())
     ON CONFLICT (staff_profile_id) DO UPDATE SET balance = staff_wallet.balance - $1::numeric, updated_at = NOW()`,
    [amount, staffProfileId]
  );
  const tx = await client.query(
    `INSERT INTO transactions (staff_profile_id, category, amount, transaction_type, notes, created_by, verified_by, status, created_at, salary_month)
     VALUES ($1, 'STAFF_DEDUCTION', $2, 'DEBIT', $3, $4, $4, 'COMPLETED', COALESCE($5::timestamptz, NOW()), $6::date) RETURNING transaction_id`,
    [staffProfileId, amount, reason, userId, at, salaryMonth]
  );
  const txId = tx.rows[0].transaction_id;
  await client.query(
    `INSERT INTO staff_wallet_transactions (staff_profile_id, type, amount, reason, reference_id, created_at)
     VALUES ($1, 'DEBIT', $2, 'MANUAL_DEDUCTION', $3, COALESCE($4::timestamptz, NOW()))`,
    [staffProfileId, amount, txId, at]
  );
  return txId;
}

// ── Recording a payout by days ───────────────────────────────────────────────

/**
 * Records a payout for the ticked days. Must be called inside the caller's open transaction
 * (the caller does BEGIN/COMMIT/ROLLBACK and sends the salary sheet afterwards).
 *
 * ctx = {
 *   staffProfileId, actor: { userId, name },
 *   can: { correct, bonus, deduct, confirm },          // permissions already resolved
 *   days: [{ attendance_id, new_amount? }],
 *   rateReason,                                        // required when a credited day's rate changes
 *   assignmentRates: [{ assignment_id, daily_rate }],  // "also use this rate for future days"
 *   includeCarry, bonuses: [{amount, reason}], deductions: [{amount, reason}], rounding,
 *   expectedAmount,                                    // what the screen showed (stale-screen guard)
 *   payment: { method, companyAccountId, staffAccountId, reference, notes, ledgerTimestamp },
 * }
 */
async function recordPayoutByDays(client, ctx) {
  const {
    staffProfileId, actor, can, days, rateReason, assignmentRates = [], includeCarry = false,
    bonuses = [], deductions = [], rounding = 0, expectedAmount = null, payment,
  } = ctx;

  if (!Array.isArray(days) || days.length === 0) throw fail(400, 'Tick at least one day to pay.');
  const ids = days.map((d) => d.attendance_id);
  if (new Set(ids).size !== ids.length) throw fail(400, 'A day was selected twice.');

  // Same lock order as every other payout path: the staff profile first.
  const prof = await client.query(
    `SELECT full_name FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`,
    [staffProfileId]
  );
  if (!prof.rows.length) throw fail(404, 'Staff profile not found');

  const rowsRes = await client.query(
    `SELECT a.* FROM staff_daily_attendance a
     WHERE a.attendance_id = ANY($1::uuid[]) AND a.staff_profile_id = $2 AND a.paid_out_at IS NULL
     ORDER BY a.service_date FOR UPDATE`,
    [ids, staffProfileId]
  );
  if (rowsRes.rows.length !== ids.length) {
    throw fail(409, 'Some of the selected days were already paid or changed by someone else. Close this window and reopen it to reload the days.');
  }
  const rowById = new Map(rowsRes.rows.map((r) => [r.attendance_id, r]));
  const today = (await client.query(`SELECT ${TODAY_SQL}::text AS d`)).rows[0].d;

  // ── 1. rates / confirmations ──
  const { applySalaryDecision } = require('../controllers/dailyAttendanceController')._internal;
  const rateEdits = [];
  const confirmed = [];
  for (const d of days) {
    const row = rowById.get(d.attendance_id);
    const hasNew = d.new_amount !== undefined && d.new_amount !== null && d.new_amount !== '';
    const newAmount = hasNew ? round2(d.new_amount) : null;
    if (hasNew && (!Number.isFinite(newAmount) || newAmount < 0)) throw fail(400, 'Amounts must be 0 or more.');
    const dateStr = String(row.service_date instanceof Date ? row.service_date.toISOString() : row.service_date).slice(0, 10);

    if (row.salary_status === 'PENDING') {
      const confirmable = row.service_date && dateStr <= today && (row.attendance_status === 'PRESENT' || row.hours_served !== null);
      if (!confirmable) throw fail(409, `${dateStr} cannot be confirmed yet — log the in/out time first.`);
      if (!can.confirm) throw fail(403, 'You do not have permission to confirm undecided days.');
      const decided = await applySalaryDecision(client, {
        attendance_id: row.attendance_id, approve: true,
        amount: newAmount !== null ? newAmount : undefined,
        deciderUserId: actor.userId, deciderName: actor.name,
      });
      confirmed.push({ date: dateStr, amount: decided.salaryAmount });
    } else if (row.salary_status === 'PAID' && round2(row.salary_amount) > 0) {
      if (newAmount !== null && newAmount !== round2(row.salary_amount)) {
        if (!can.correct) throw fail(403, 'You do not have permission to change rates.');
        if (!rateReason || !String(rateReason).trim()) throw fail(400, 'Enter a reason for the rate change.');
        const r = await correctSalaryAmount(client, {
          booking_id: row.booking_id, attendance_id: row.attendance_id, new_amount: newAmount,
          reason: String(rateReason).trim(), actorUserId: actor.userId, actorName: actor.name,
        });
        if (r.changed) rateEdits.push({ date: dateStr, from: r.old_amount, to: r.new_amount });
      }
    } else {
      throw fail(409, `${dateStr} is not payable (status ${row.salary_status}).`);
    }
  }

  // ── 2. staff rate going forward ──
  const rateUpdates = [];
  for (const u of assignmentRates) {
    if (!can.correct) throw fail(403, 'You do not have permission to change rates.');
    const rate = round2(u.daily_rate);
    if (!(rate > 0)) throw fail(400, 'A staff rate must be more than zero.');
    const before = await client.query(
      `SELECT daily_rate FROM booking_staff_assignments WHERE assignment_id = $1 AND staff_profile_id = $2 FOR UPDATE`,
      [u.assignment_id, staffProfileId]
    );
    if (!before.rows.length) throw fail(400, 'That assignment does not belong to this staff member.');
    if (round2(before.rows[0].daily_rate) !== rate) {
      await client.query(`UPDATE booking_staff_assignments SET daily_rate = $1 WHERE assignment_id = $2`, [rate, u.assignment_id]);
      rateUpdates.push({ assignment_id: u.assignment_id, from: round2(before.rows[0].daily_rate), to: rate });
    }
  }

  // ── 3. totals ──
  const selRes = await client.query(
    `SELECT COALESCE(SUM(salary_amount), 0) AS total FROM staff_daily_attendance WHERE attendance_id = ANY($1::uuid[])`,
    [ids]
  );
  const daysTotal = round2(selRes.rows[0].total);

  const balRes = await client.query(
    `SELECT COALESCE(sp.current_earnings, 0) AS earnings,
            COALESCE((SELECT SUM(a.salary_amount) FROM staff_daily_attendance a
                      WHERE a.staff_profile_id = sp.staff_profile_id AND a.paid_out_at IS NULL AND ${CREDITED_SQL}), 0) AS unsettled
     FROM staff_profiles sp WHERE sp.staff_profile_id = $1`,
    [staffProfileId]
  );
  const earnings = round2(balRes.rows[0].earnings);
  const carry = round2(earnings - Number(balRes.rows[0].unsettled));
  const carryIncluded = includeCarry ? carry : 0;
  // Advances are part of the brought-forward figure; they get their own lines on the payout.
  const advances = includeCarry ? await getOutstandingAdvances(client, staffProfileId) : [];
  const advanceTotal = round2(advances.reduce((s, a) => s + a.amount, 0));

  const cleanLines = (list, kind, allowed) => list.map((l) => {
    const amount = round2(l.amount);
    const reason = String(l.reason || '').trim();
    if (!(amount > 0)) throw fail(400, `Each ${kind.toLowerCase()} needs an amount above zero.`);
    if (!reason) throw fail(400, `Each ${kind.toLowerCase()} needs a reason.`);
    if (!allowed) throw fail(403, `You do not have permission to add a ${kind.toLowerCase()}.`);
    const parsed = parsePaymentDate(l.date);
    if (parsed.error) throw fail(400, `Each ${kind.toLowerCase()} date must be a valid date that is not in the future.`);
    return { kind, amount, reason, at: parsed.ledgerTimestamp, date: parsed.paymentDate };
  });
  const bonusLines = cleanLines(bonuses, 'BONUS', can.bonus);
  const deductionLines = cleanLines(deductions, 'DEDUCTION', can.deduct);
  const bonusTotal = round2(bonusLines.reduce((s, l) => s + l.amount, 0));
  const deductionTotal = round2(deductionLines.reduce((s, l) => s + l.amount, 0));
  const roundingAmt = round2(rounding || 0);

  const payAmount = round2(daysTotal + carryIncluded + bonusTotal - deductionTotal + roundingAmt);
  if (!(payAmount > 0)) throw fail(400, 'The payout total must be more than zero.');
  if (expectedAmount !== null && expectedAmount !== undefined && Math.abs(round2(expectedAmount) - payAmount) > 0.009) {
    throw fail(409, `The total has changed (it is now Rs. ${payAmount.toLocaleString('en-US')}). Close this window and reopen it to reload.`);
  }
  const balanceAfterLines = round2(earnings + bonusTotal - deductionTotal + roundingAmt);
  if (payAmount > balanceAfterLines + 0.009) {
    throw fail(400, `This payout (Rs. ${payAmount.toLocaleString('en-US')}) is more than the outstanding balance (Rs. ${balanceAfterLines.toLocaleString('en-US')}). `
      + 'Include the "already paid" line, or pay fewer days.');
  }

  // ── 4. bonus / deduction / rounding lines ──
  const lineRows = [];
  for (const l of bonusLines) {
    const txId = await postBonusLine(client, { staffProfileId, amount: l.amount, reason: l.reason, userId: actor.userId, at: l.at, salaryMonth: payment.salaryMonth });
    lineRows.push({ kind: 'BONUS', amount: l.amount, reason: l.reason, txId });
  }
  for (const l of deductionLines) {
    const txId = await postDeductionLine(client, { staffProfileId, amount: l.amount, reason: l.reason, userId: actor.userId, at: l.at, salaryMonth: payment.salaryMonth });
    lineRows.push({ kind: 'DEDUCTION', amount: -l.amount, reason: l.reason, txId });
  }
  if (roundingAmt !== 0) {
    const txId = roundingAmt > 0
      ? await postBonusLine(client, { staffProfileId, amount: roundingAmt, reason: 'Rounding adjustment', userId: actor.userId, at: payment.ledgerTimestamp || null, salaryMonth: payment.salaryMonth })
      : await postDeductionLine(client, { staffProfileId, amount: -roundingAmt, reason: 'Rounding adjustment', userId: actor.userId, at: payment.ledgerTimestamp || null, salaryMonth: payment.salaryMonth });
    lineRows.push({ kind: 'ROUNDING', amount: roundingAmt, reason: 'Rounding adjustment', txId });
  }

  // ── 5. the payout itself (same writes as createStaffPayout) ──
  await client.query(
    `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) - $1 WHERE staff_profile_id = $2`,
    [payAmount, staffProfileId]
  );
  await client.query(
    `UPDATE staff_wallet SET balance = CASE WHEN balance < 0 THEN balance - $1 ELSE GREATEST(balance - $1, 0) END, updated_at = NOW() WHERE staff_profile_id = $2`,
    [payAmount, staffProfileId]
  );
  const txIns = await client.query(
    `INSERT INTO transactions (staff_profile_id, category, amount, transaction_type, bank_account_id, payment_method, reference_number, verified_by, status, created_at)
     VALUES ($1, 'STAFF_SALARY_PAID', $2, 'DEBIT', $3, $4, $5, $6, 'COMPLETED', COALESCE($7::timestamptz, NOW())) RETURNING transaction_id`,
    [staffProfileId, payAmount, payment.companyAccountId, payment.method, payment.reference || null, actor.userId, payment.ledgerTimestamp]
  );
  const transactionId = txIns.rows[0].transaction_id;
  // period_from / period_to: the first and last day this payout covers (shown on the Payouts tab).
  const periodRes = await client.query(
    `SELECT MIN(service_date)::text AS from_day, MAX(service_date)::text AS to_day
     FROM staff_daily_attendance WHERE attendance_id = ANY($1::uuid[])`,
    [ids]
  );
  const payIns = await client.query(
    `INSERT INTO staff_payments_tracking (staff_profile_id, company_bank_account_id, staff_bank_account_id, transaction_id, amount_paid, payment_method, reference_number, notes, paid_by, paid_at, status, created_at, period_from, period_to, salary_month)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, NOW()), 'COMPLETED', NOW(), $11, $12, $13) RETURNING staff_payment_id`,
    [staffProfileId, payment.companyAccountId, payment.staffAccountId || null, transactionId, payAmount, payment.method,
     payment.reference || null, payment.notes || null, actor.userId, payment.ledgerTimestamp,
     periodRes.rows[0].from_day, periodRes.rows[0].to_day, payment.salaryMonth]
  );
  const staffPaymentId = payIns.rows[0].staff_payment_id;

  // ── 6. settle the days, record the lines ──
  lineRows.push(...await recoverAdvances(client, advances, staffPaymentId, advanceTotal));
  const otherCarry = round2(carryIncluded + advanceTotal);
  if (otherCarry !== 0) {
    lineRows.push({ kind: 'CARRY', amount: otherCarry, reason: otherCarry < 0 ? 'Already paid toward earlier days' : 'Balance brought forward', txId: null });
  }
  await client.query(
    `UPDATE staff_daily_attendance
     SET paid_out_payout_id = $2, paid_out_at = NOW(), paid_out_legacy = false
     WHERE attendance_id = ANY($1::uuid[])`,
    [ids, staffPaymentId]
  );
  for (const l of lineRows) {
    await client.query(
      `INSERT INTO staff_payout_lines (staff_payment_id, kind, amount, reason, transaction_id) VALUES ($1, $2, $3, $4, $5)`,
      [staffPaymentId, l.kind, l.amount, l.reason, l.txId]
    );
  }

  return {
    transactionId, staffPaymentId, payAmount,
    daysCount: ids.length, daysTotal, carryIncluded,
    bonusTotal, deductionTotal, rounding: roundingAmt,
    rateEdits, rateUpdates, confirmed,
    staffName: prof.rows[0].full_name,
  };
}

// ── Voiding ──────────────────────────────────────────────────────────────────

/**
 * Called by voidStaffPayout (after it has handed the payout amount back): frees the payout's
 * days, and reverses its bonus / deduction / rounding lines so a re-entered payout does not
 * double them. Rate edits made while recording the payout are corrections and stay.
 * A payout older than day-based payouts has no days linked to it, so backfilled days are
 * re-opened instead. The payout must already be marked VOIDED.
 */
async function releasePayoutDaysAndLines(client, staffProfileId, staffPaymentId) {
  await client.query(
    `UPDATE staff_daily_attendance SET paid_out_payout_id = NULL, paid_out_at = NULL
     WHERE paid_out_payout_id = $1`,
    [staffPaymentId]
  );
  const lines = await client.query(
    `SELECT line_id, amount, transaction_id FROM staff_payout_lines
     WHERE staff_payment_id = $1 AND voided_at IS NULL FOR UPDATE`,
    [staffPaymentId]
  );
  for (const l of lines.rows) {
    if (l.transaction_id) {
      const a = round2(l.amount); // + added to the balance, − took from it
      await client.query(
        `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) - $1 WHERE staff_profile_id = $2`,
        [a, staffProfileId]
      );
      await client.query(
        `UPDATE staff_wallet SET balance = balance - $1, updated_at = NOW() WHERE staff_profile_id = $2`,
        [a, staffProfileId]
      );
      await client.query(
        `DELETE FROM staff_wallet_transactions WHERE reference_id = $1 AND reason IN ('MANUAL_BONUS', 'MANUAL_DEDUCTION')`,
        [l.transaction_id]
      );
      await client.query(`DELETE FROM transactions WHERE transaction_id = $1`, [l.transaction_id]);
    }
    await client.query(
      `UPDATE staff_payout_lines SET voided_at = NOW(), transaction_id = NULL WHERE line_id = $1`,
      [l.line_id]
    );
  }
  await reopenLegacyDays(client, staffProfileId);
}

/**
 * Save rate changes on their own, without paying anything: the new amounts on credited, unpaid
 * days (edited in place, with the "Edited" marker) and/or the staff rate going forward. One
 * transaction. Undecided days are not touched (their amount is only fixed when they are paid).
 *   edits: [{ attendance_id, new_amount }], assignmentRates: [{ assignment_id, daily_rate }]
 */
async function applyRateChanges(client, { staffProfileId, actor, can, edits = [], assignmentRates = [], reason }) {
  if (!can.correct) throw fail(403, 'You do not have permission to change rates.');
  if (!edits.length && !assignmentRates.length) throw fail(400, 'There are no rate changes to save.');
  if (!reason || !String(reason).trim()) throw fail(400, 'Enter a reason for the rate change.');
  const ids = edits.map((e) => e.attendance_id);
  if (new Set(ids).size !== ids.length) throw fail(400, 'A day was listed twice.');

  const prof = await client.query(`SELECT 1 FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`, [staffProfileId]);
  if (!prof.rows.length) throw fail(404, 'Staff profile not found');

  const rowsRes = ids.length ? await client.query(
    `SELECT a.* FROM staff_daily_attendance a
     WHERE a.attendance_id = ANY($1::uuid[]) AND a.staff_profile_id = $2 AND a.paid_out_at IS NULL
     ORDER BY a.service_date FOR UPDATE`, [ids, staffProfileId]) : { rows: [] };
  if (rowsRes.rows.length !== ids.length) {
    throw fail(409, 'Some of these days were already paid or changed by someone else. Close this window and reopen it to reload the days.');
  }
  const rowById = new Map(rowsRes.rows.map((r) => [r.attendance_id, r]));

  const changed = [];
  for (const e of edits) {
    const row = rowById.get(e.attendance_id);
    const dateStr = String(row.service_date instanceof Date ? row.service_date.toISOString() : row.service_date).slice(0, 10);
    const amount = round2(e.new_amount);
    if (!Number.isFinite(amount) || amount < 0) throw fail(400, 'Amounts must be 0 or more.');
    if (!(row.salary_status === 'PAID' && round2(row.salary_amount) > 0)) {
      throw fail(409, `${dateStr} is not credited yet, so its amount can only be set when it is paid.`);
    }
    if (amount === round2(row.salary_amount)) continue;
    const r = await correctSalaryAmount(client, {
      booking_id: row.booking_id, attendance_id: row.attendance_id, new_amount: amount,
      reason: String(reason).trim(), actorUserId: actor.userId, actorName: actor.name,
    });
    if (r.changed) changed.push({ date: dateStr, from: r.old_amount, to: r.new_amount });
  }

  const rateUpdates = [];
  for (const u of assignmentRates) {
    const rate = round2(u.daily_rate);
    if (!(rate > 0)) throw fail(400, 'A staff rate must be more than zero.');
    const before = await client.query(
      `SELECT daily_rate FROM booking_staff_assignments WHERE assignment_id = $1 AND staff_profile_id = $2 FOR UPDATE`,
      [u.assignment_id, staffProfileId]);
    if (!before.rows.length) throw fail(400, 'That assignment does not belong to this staff member.');
    if (round2(before.rows[0].daily_rate) !== rate) {
      await client.query(`UPDATE booking_staff_assignments SET daily_rate = $1 WHERE assignment_id = $2`, [rate, u.assignment_id]);
      rateUpdates.push({ assignment_id: u.assignment_id, from: round2(before.rows[0].daily_rate), to: rate });
    }
  }
  return { changedDays: changed, rateUpdates };
}

module.exports = {
  applyRateChanges, getPayoutDays, getPayoutBreakdown, recordPayoutByDays, settleDaysOldestFirst,
  backfillSettledDays, releasePayoutDaysAndLines, round2,
  getOutstandingAdvances, ensureAdvanceRecoveries,
};
