// services/billingService.js
// Shared billing helpers used by both the nightly cron (cron/dailyInvoicing.js)
// and the manual attendance/invoice confirmation endpoints.

const { bookingChargeSql, bookingSettledSql } = require('./clientFinancials');
const { getBookingFinancialTotals } = require('./bookingSettlement');
const { drawWalletForBooking, settleOwedFromWallet } = require('./walletService');
const { releaseClosedBookingSurplus } = require('./bookingSurplus');

// ─── Billing Engine (per-booking client charge calculation) ───────────────────

const calculateLiveInCharge = (booking) => {
  if (!booking.actual_end_time) {
    return {
      amount: parseFloat(booking.daily_rate),
      notes: 'Live-in daily charge'
    };
  }

  const scheduled = new Date(booking.scheduled_end_time);
  const actual = new Date(booking.actual_end_time);
  const overrunHours = (actual - scheduled) / (1000 * 60 * 60);

  if (overrunHours < 2) {
    return {
      amount: parseFloat(booking.daily_rate),
      notes: `Live-in daily charge (overrun ${overrunHours.toFixed(1)}h — waived)`
    };
  }

  return {
    amount: parseFloat(booking.daily_rate) * 2,
    notes: `Live-in daily charge + extra day (overrun ${overrunHours.toFixed(1)}h)`
  };
};

const calculateShiftCharge = (booking) => {
  if (!booking.actual_end_time || !booking.scheduled_end_time) {
    return {
      amount: parseFloat(booking.daily_rate),
      notes: 'Shift-based daily charge'
    };
  }

  const scheduled = new Date(booking.scheduled_end_time);
  const actual = new Date(booking.actual_end_time);
  const overtimeHours = (actual - scheduled) / (1000 * 60 * 60);

  if (overtimeHours <= 0) {
    return {
      amount: parseFloat(booking.daily_rate),
      notes: 'Shift-based daily charge (no overtime)'
    };
  }

  const otCharge = overtimeHours * parseFloat(booking.ot_rate);
  const total = parseFloat(booking.daily_rate) + otCharge;

  return {
    amount: total,
    notes: `Shift charge + OT ${overtimeHours.toFixed(1)}h × Rs.${booking.ot_rate} = Rs.${otCharge.toFixed(2)}`
  };
};

const calculateVisitingCharge = (booking) => {
  return {
    amount: parseFloat(booking.daily_rate),
    notes: 'Visiting service daily charge'
  };
};

// Per-shift client charge default for SHIFT_BASED bookings — bookings.shift_rate,
// the client-facing per-shift price, which is independent of the staff's own
// per-shift pay rate (booking_staff_assignments.daily_rate).
const calculateShiftSlotCharge = (booking) => ({
  amount: parseFloat(booking.shift_rate),
  notes: 'Shift charge'
});

const getBillingCharge = (booking) => {
  switch (booking.service_model) {
    case 'LIVE_IN':     return calculateLiveInCharge(booking);
    case 'SHIFT_BASED': return calculateShiftCharge(booking);
    case 'VISITING':    return calculateVisitingCharge(booking);
    default:
      return {
        amount: parseFloat(booking.daily_rate),
        notes: 'Daily charge'
      };
  }
};

// ─── Invoice Number Generator ──────────────────────────────────────────────────

const generateInvoiceNumber = async (client) => {
  const today = new Date();
  const datePart = today.toISOString().slice(0, 10).replace(/-/g, '');

  const result = await client.query(
    `SELECT COUNT(*) as count
     FROM transactions
      WHERE category IN ('SERVICE_INVOICE', 'REGISTRATION_FEE')
     AND DATE(created_at) = CURRENT_DATE`
  );

  const sequence = (parseInt(result.rows[0].count) + 1).toString().padStart(4, '0');
  return `INV-${datePart}-${sequence}`;
};

// A salary row is dated on the day WORKED ($5), not the day it was entered (the wallet history row
// keeps the entry time). Past day: noon Colombo. Today: now, but not before 05:30 Colombo, which is
// still yesterday in UTC. No date given: now.
const SALARY_ROW_DATE_SQL = `
  CASE
    WHEN $5::date IS NULL THEN NOW()
    WHEN $5::date < (NOW() AT TIME ZONE 'Asia/Colombo')::date THEN ($5::date + TIME '12:00') AT TIME ZONE 'Asia/Colombo'
    ELSE GREATEST(NOW(), ($5::date + TIME '05:30') AT TIME ZONE 'Asia/Colombo')
  END`;

// ─── Staff Salary Credit ────────────────────────────────────────────────────────
// Credits a single day's salary to a staff member: current_earnings, a STAFF_SALARY
// transaction, the staff_wallet balance, and a staff_wallet_transactions audit row.
// Returns the new transaction_id. Must be called within an open client transaction.

const creditStaffSalary = async (client, { staff_profile_id, booking_id, amount, notes, work_date = null }) => {
  await client.query(
    `UPDATE staff_profiles
     SET current_earnings = current_earnings + $1
     WHERE staff_profile_id = $2`,
    [amount, staff_profile_id]
  );

  const salaryTransactionResult = await client.query(
    `INSERT INTO transactions (
      staff_profile_id,
      booking_id,
      category,
      transaction_type,
      amount,
      status,
      notes,
      created_at
    ) VALUES ($1, $2, 'STAFF_SALARY', 'CREDIT', $3, 'COMPLETED', $4, ${SALARY_ROW_DATE_SQL})
    RETURNING transaction_id`,
    [staff_profile_id, booking_id, amount, notes, work_date]
  );

  const salaryTransactionId = salaryTransactionResult.rows[0].transaction_id;

  await client.query(
    `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (staff_profile_id)
     DO UPDATE SET balance = staff_wallet.balance + EXCLUDED.balance,
                   updated_at = NOW()`,
    [staff_profile_id, amount]
  );

  await client.query(
    `INSERT INTO staff_wallet_transactions (
      staff_profile_id,
      type,
      amount,
      reason,
      reference_id,
      created_at
    ) VALUES ($1, 'CREDIT', $2, 'DAILY_SALARY', $3, NOW())`,
    [staff_profile_id, amount, salaryTransactionId]
  );

  return salaryTransactionId;
};

// ─── Staff Salary Reversal ──────────────────────────────────────────────────────
// Reverses a previously-credited day's salary (e.g. admin discovers a LIVE_IN
// no-show that was auto-paid). Decrements current_earnings and staff_wallet.balance
// by amount — no floor, negative balance is allowed and nets out against future
// payouts. Inserts an offsetting STAFF_SALARY DEBIT transaction (the original
// CREDIT row from creditStaffSalary is left untouched as the audit trail of what
// was originally paid). Must be called within an open client transaction.

const reverseStaffSalary = async (client, { staff_profile_id, booking_id, amount, notes, work_date = null }) => {
  await client.query(
    `UPDATE staff_profiles
     SET current_earnings = current_earnings - $1
     WHERE staff_profile_id = $2`,
    [amount, staff_profile_id]
  );

  const reversalTransactionResult = await client.query(
    `INSERT INTO transactions (
      staff_profile_id,
      booking_id,
      category,
      transaction_type,
      amount,
      status,
      notes,
      created_at
    ) VALUES ($1, $2, 'STAFF_SALARY', 'DEBIT', $3, 'COMPLETED', $4, ${SALARY_ROW_DATE_SQL})
    RETURNING transaction_id`,
    [staff_profile_id, booking_id, amount, notes, work_date]
  );

  const reversalTransactionId = reversalTransactionResult.rows[0].transaction_id;

  await client.query(
    `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (staff_profile_id)
     DO UPDATE SET balance = staff_wallet.balance - EXCLUDED.balance,
                   updated_at = NOW()`,
    [staff_profile_id, amount]
  );

  await client.query(
    `INSERT INTO staff_wallet_transactions (
      staff_profile_id,
      type,
      amount,
      reason,
      reference_id,
      created_at
    ) VALUES ($1, 'DEBIT', $2, 'SALARY_REVERSAL', $3, NOW())`,
    [staff_profile_id, amount, reversalTransactionId]
  );

  return reversalTransactionId;
};

// ─── Client Invoice Reversal ────────────────────────────────────────────────────
// Cancels a previously-created day's invoice under one of the admin-chosen settlement
// actions (mirrors the WALLET_DEPOSIT/BANK_REFUND/NO_REFUND choice already offered
// at booking completion/termination in bookingSettlement.js):
//   - WALLET_REFUND: credits the booking for the invoiced amount (same WALLET_REFUND
//     category used there), netting total_invoiced so the day stops counting as owed.
//     No real money moves — it offsets future invoices on this booking. Since
//     plannedDays on the calendar is computed live as total_paid ÷ rate (see
//     BookingDetailPageV2.jsx), this credit already pushes the booking's effective
//     "paid through" bound out by the reversed amount, with no extra code needed.
//   - WALLET_REFUND_EXTEND: identical money mechanics to WALLET_REFUND — the extra
//     effect (explicitly pushing bookings.scheduled_end_time for LIVE_IN) happens in
//     the caller (dailyAttendanceController.revokeDays), not here.
//   - BANK_REFUND: same netting transaction (still needed so the booking doesn't
//     stay flagged OVERDUE for a day being refunded), noted as a real refund the
//     admin processes externally (bank/gateway) rather than a system credit.
//   - NO_REFUND: a write-off — no offsetting transaction at all, the invoiced
//     amount is simply forfeited.
// total_paid sums CREDIT (excl. STAFF_SALARY) and total_invoiced sums DEBIT, so for
// every action except NO_REFUND this exactly nets out the booking's outstanding
// balance without mutating the original SERVICE_INVOICE DEBIT row. Returns null (no
// transaction) for NO_REFUND. Must be called within an open client transaction.

// WALLET_REFUND only puts back in the wallet what the booking does NOT still owe.
// The reversal frees the revoked day's payment; if the booking has other unpaid
// invoices, that freed money pays them first (drawn straight back out of the wallet
// as an ordinary "Auto-applied from client wallet balance" payment) and only the
// excess stays in the wallet. Without this the same money was counted twice — once
// as settling the unpaid invoice, once as spendable wallet cash (BK-00322).
// Pass an `outcome` object to learn the split: { refundedToWallet, appliedToUnpaid }.
const reverseServiceInvoice = async (client, { booking_id, client_id, amount, notes, settlementAction = 'WALLET_REFUND', outcome = null }) => {
  if (settlementAction === 'NO_REFUND') {
    return null;
  }

  const settlementNote = settlementAction === 'BANK_REFUND'
    ? `${notes} (bank refund — processed externally by admin)`
    : settlementAction === 'WALLET_REFUND_EXTEND'
      ? `${notes} (booking extended)`
      : notes;

  const result = await client.query(
    `INSERT INTO transactions (
      client_id,
      booking_id,
      category,
      transaction_type,
      amount,
      status,
      notes,
      created_at
    ) VALUES ($1, $2, 'WALLET_REFUND', 'CREDIT', $3, 'COMPLETED', $4, NOW())
    RETURNING transaction_id`,
    [client_id, booking_id, amount, settlementNote]
  );

  // WALLET_REFUND_EXTEND keeps the money credited to this booking (it funds the
  // extended day instead of leaving), so amount_paid stays untouched. WALLET_REFUND
  // and BANK_REFUND both move real money out of this booking's budget — the former
  // into the client's real wallet, the latter out of the system entirely — so both
  // must release it from amount_paid to avoid double-counting it as still available.
  if (settlementAction === 'WALLET_REFUND' || settlementAction === 'BANK_REFUND') {
    await client.query(
      `UPDATE bookings SET amount_paid = amount_paid - $1 WHERE booking_id = $2`,
      [amount, booking_id]
    );
  }

  if (settlementAction === 'WALLET_REFUND') {
    await client.query(
      `UPDATE client_profiles SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE client_profile_id = $2`,
      [amount, client_id]
    );
    // The day was paid for out of this booking's earmark, so returning the money
    // to the wallet also restores its reservation — otherwise it would silently
    // become unearmarked and be spendable by the client's other bookings.
    const earmarkRes = await client.query(
      `UPDATE bookings SET wallet_earmarked = COALESCE(wallet_earmarked, 0) + $1 WHERE booking_id = $2
       RETURNING amount_paid`,
      [amount, booking_id]
    );

    // What the booking still owes once this day's charge and payment are netted out
    // (same netting the settlement screens use). Only the money this reversal just
    // freed may be used for it — never other wallet funds.
    const totals = await getBookingFinancialTotals(client, booking_id);
    const stillOwed = totals.total_invoiced - totals.total_paid;
    const toApply = Math.min(stillOwed, Number(amount));
    let applied = 0;
    if (toApply > 0.005) {
      applied = await settleOwedFromWallet(client, { booking_id, client_id, maxAmount: toApply });
      // drawWalletForBooking recomputes amount_paid from payment tracking, which would
      // undo the decrement above; restore the intended figure.
      await client.query(
        `UPDATE bookings SET amount_paid = $1 WHERE booking_id = $2`,
        [Number(earmarkRes.rows[0].amount_paid) + applied, booking_id]
      );
    }
    if (outcome) {
      outcome.appliedToUnpaid = applied;
      outcome.refundedToWallet = Number(amount) - applied;
    }
  } else if (outcome) {
    outcome.appliedToUnpaid = 0;
    outcome.refundedToWallet = 0;
  }

  return result.rows[0].transaction_id;
};

// ─── Client Service Invoice ─────────────────────────────────────────────────────
// Creates a SERVICE_INVOICE DEBIT transaction for a booking. Returns the new
// transaction_id. Must be called within an open client transaction.

const createServiceInvoice = async (client, { booking_id, client_id, amount, notes }) => {
  const invoiceNumber = await generateInvoiceNumber(client);
  const fullNotes = `${invoiceNumber} — ${notes}`;

  const result = await client.query(
    `INSERT INTO transactions (
      client_id,
      booking_id,
      category,
      transaction_type,
      amount,
      status,
      notes,
      created_at
    ) VALUES ($1, $2, 'SERVICE_INVOICE', 'DEBIT', $3, 'COMPLETED', $4, NOW())
    RETURNING transaction_id`,
    [client_id, booking_id, amount, fullNotes]
  );

  return result.rows[0].transaction_id;
};

// ─── Overdue Check ──────────────────────────────────────────────────────────────
// Flags a single ACTIVE booking as OVERDUE the moment its total DEBITs exceed
// total CREDITs, instead of waiting for the nightly cron's sweep. Called right
// after any new invoice (DEBIT) is created for a booking. Must be called
// within an open client transaction.

const checkAndFlagBookingOverdue = async (client, booking_id) => {
  const result = await client.query(
    `SELECT
        COALESCE(SUM(CASE WHEN ${bookingChargeSql()} THEN amount ELSE 0 END), 0) as total_debits,
        COALESCE(SUM(CASE WHEN ${bookingSettledSql()} THEN amount ELSE 0 END), 0) as total_credits
     FROM transactions
     WHERE booking_id = $1`,
    [booking_id]
  );

  const { total_debits, total_credits } = result.rows[0];
  if (parseFloat(total_debits) > parseFloat(total_credits)) {
    await client.query(
      `UPDATE bookings SET status = 'OVERDUE' WHERE booking_id = $1 AND status = 'ACTIVE'`,
      [booking_id]
    );
  }
};

// An invoice for a day the client never paid is cancelled with no charge, whatever settlement was
// chosen: there is no money to refund, write off or move to the wallet. One credit cancels the charge
// ("(unpaid, charge cancelled)" — clientFinancials.refundedReversalSql counts it against the charge)
// and nothing else changes: no wallet credit, no wallet draw, no amount_paid change. (Refunding an
// unpaid day to the wallet created money the client never paid and spent it on their other unpaid
// days — CL-05113 / BK-00334, 1 Dec 2026.) Returns the credit's transaction_id.
const cancelUnpaidServiceInvoice = async (client, { booking_id, client_id, amount, serviceDate, reason }) => {
  const r = await client.query(
    `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, status, notes, created_at)
     VALUES ($1, $2, 'WALLET_REFUND', 'CREDIT', $3, 'COMPLETED', $4, NOW())
     RETURNING transaction_id`,
    [client_id, booking_id, amount, `Reversal of ${serviceDate} invoice (unpaid, charge cancelled) — ${reason}`]
  );
  return r.rows[0].transaction_id;
};

// What the booking owes right now (charges minus settled credits) — the same figure as the client's
// overdue amount, never negative.
const bookingOwingNow = async (client, booking_id) => {
  const r = await client.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE ${bookingChargeSql()}), 0)
          - COALESCE(SUM(amount) FILTER (WHERE ${bookingSettledSql()}), 0) AS owing
     FROM transactions WHERE booking_id = $1`,
    [booking_id]
  );
  return Math.max(Math.round(parseFloat(r.rows[0].owing) * 100) / 100, 0);
};

// A day may be cancelled with NO charge only when the booking really owes for it. The per-day
// allocation can say "unpaid" while the booking's cash is sitting elsewhere (on another day, or
// unallocated): cancelling that day as unpaid left the cash with nothing to settle (CL-03372 /
// BK-00259, 22 Nov 2026 — Rs.4,500 stranded). If the booking owes less than the day's amount,
// the day was paid in practice and must take the normal refund path.
// `allocatedUnpaid` is the day-level verdict; call inside the caller's transaction, once per day.
const isDayReallyUnpaid = async (client, { booking_id, amount, allocatedUnpaid }) => {
  if (!allocatedUnpaid) return false;
  const owing = await bookingOwingNow(client, booking_id);
  return owing >= Number(amount || 0) - 0.005;
};

// Backstop after unpaid days were cancelled: whatever cash the cancel left with nothing to settle
// goes to the client's wallet (capped at the cancelled amount, so a genuine prepayment on an open
// booking is never touched). Returns the amount moved.
const releaseCancelledDaySurplus = async (client, booking_id, cancelledAmount) => {
  if (!(cancelledAmount > 0.005)) return 0;
  return releaseClosedBookingSurplus(client, booking_id, { anyStatus: true, maxAmount: cancelledAmount });
};

module.exports = {
  bookingOwingNow,
  isDayReallyUnpaid,
  releaseCancelledDaySurplus,
  calculateLiveInCharge,
  calculateShiftCharge,
  calculateShiftSlotCharge,
  calculateVisitingCharge,
  getBillingCharge,
  generateInvoiceNumber,
  creditStaffSalary,
  createServiceInvoice,
  reverseStaffSalary,
  reverseServiceInvoice,
  cancelUnpaidServiceInvoice,
  checkAndFlagBookingOverdue
};
