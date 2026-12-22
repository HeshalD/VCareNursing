// services/bookingSurplus.js
// Money left on a finished booking (paid more than was ever charged) goes back to the
// client's wallet. Left on the booking it is invisible: it offsets no other booking, so the
// client reads as owing money they have already paid (CL-05713, CL-05716, CL-05663).
// Must run inside the caller's open transaction.

const { bookingChargeSql } = require('./clientFinancials');
const { reconcileBookingDays } = require('./dayAllocation');

const CLOSED_STATUSES = ['COMPLETED', 'TERMINATED', 'CANCELLED'];
const MARKER = 'Surplus released from';
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Paid minus charged. Settlement audit rows ("Settlement action: ...") are not money paid in,
// and a revoked day's reversal cancels both its charge and the payment it returned (same rule
// as bookingSettlement.getBookingFinancialTotals).
const getBookingSurplus = async (client, booking_id) => {
  // Required lazily: bookingSettlement requires this module.
  const { getBookingFinancialTotals } = require('./bookingSettlement');
  const { total_paid, total_invoiced } = await getBookingFinancialTotals(client, booking_id);
  const audit = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS amount FROM transactions
     WHERE booking_id = $1 AND transaction_type = 'CREDIT' AND notes LIKE '%Settlement action:%'
       AND NOT (${bookingChargeSql()})`,
    [booking_id]
  );
  return round2(total_paid - parseFloat(audit.rows[0].amount) - total_invoiced);
};

// Takes the surplus off the newest booking payments and puts it in the wallet. A cash/bank
// payment is split (the released part becomes a WALLET_TOPUP with the same method, bank and
// date, so money-received totals do not change); a wallet draw is simply given back.
// Returns the amount released.
//   anyStatus  release even though the booking is still open (used right after a day is cancelled
//              or revoked, when the cash that covered that day has nothing left to settle)
//   maxAmount  never release more than this (an open booking may hold a genuine prepayment)
const releaseClosedBookingSurplus = async (client, booking_id, { anyStatus = false, maxAmount = null } = {}) => {
  const bookingRes = await client.query(
    `SELECT client_id, status, booking_code FROM bookings WHERE booking_id = $1 FOR UPDATE`,
    [booking_id]
  );
  const booking = bookingRes.rows[0];
  if (!booking || !booking.client_id || (!anyStatus && !CLOSED_STATUSES.includes(booking.status))) return 0;

  let left = await getBookingSurplus(client, booking_id);
  if (maxAmount != null) left = round2(Math.min(left, maxAmount));
  if (left <= 0.005) return 0;

  const payments = await client.query(
    `SELECT transaction_id, transaction_code, amount, payment_method, created_at
     FROM transactions
     WHERE booking_id = $1 AND category = 'BOOKING_PAYMENT' AND transaction_type = 'CREDIT' AND amount > 0
     ORDER BY created_at DESC, transaction_code DESC
     FOR UPDATE`,
    [booking_id]
  );

  let released = 0;
  for (const tx of payments.rows) {
    if (left <= 0.005) break;
    const amount = parseFloat(tx.amount);
    const take = round2(Math.min(amount, left));
    const keep = round2(amount - take);

    // The payment-tracking row written alongside this ledger row. Normally it holds exactly this
    // payment; when one receipt covered several ledger rows (a registration fee paid together with the
    // booking, CL-05733 / BK-00293) the row holds their total, so it also matches when it is larger.
    // Closest amount first, so an exact row wins. Without any row, leave it alone.
    const bpt = await client.query(
      `SELECT booking_payment_id, amount_received FROM booking_payment_tracking
       WHERE booking_id = $1 AND status = 'VERIFIED' AND payment_method IS NOT DISTINCT FROM $2
         AND amount_received >= $3 - 0.005
         AND ABS(EXTRACT(EPOCH FROM (COALESCE(payment_date, created_at) - $4::timestamptz))) <= 120
       ORDER BY amount_received - $3, ABS(EXTRACT(EPOCH FROM (COALESCE(payment_date, created_at) - $4::timestamptz)))
       LIMIT 1 FOR UPDATE`,
      [booking_id, tx.payment_method, amount, tx.created_at]
    );
    if (!bpt.rows[0]) continue;

    await client.query(
      `UPDATE booking_payment_tracking SET amount_received = $2 WHERE booking_payment_id = $1`,
      [bpt.rows[0].booking_payment_id, round2(parseFloat(bpt.rows[0].amount_received) - take)]
    );
    await client.query(
      `UPDATE transactions
       SET original_amount = COALESCE(original_amount, amount), amount = $2, edited_at = NOW(),
           edited_by_name = 'System', edit_reason = $3, edit_count = COALESCE(edit_count, 0) + 1
       WHERE transaction_id = $1`,
      [tx.transaction_id, keep, `Rs.${take.toFixed(2)} unused on ${booking.booking_code} moved to the client wallet`]
    );
    if (tx.payment_method !== 'WALLET') {
      await client.query(
        `INSERT INTO transactions (
           client_id, category, transaction_type, amount, payment_method, bank_account_id, cheque_number,
           cheque_date, reference_number, verified_by, status, notes, created_at)
         SELECT client_id, 'WALLET_TOPUP', 'CREDIT', $2, payment_method, bank_account_id, cheque_number,
           cheque_date, reference_number, verified_by, 'COMPLETED', $3, created_at
         FROM transactions WHERE transaction_id = $1`,
        [tx.transaction_id, take, `${MARKER} ${tx.transaction_code} (${booking.booking_code})`]
      );
    }
    released = round2(released + take);
    left = round2(left - take);
  }

  if (released > 0) {
    await client.query(
      `UPDATE client_profiles SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE client_profile_id = $2`,
      [released, booking.client_id]
    );
    await client.query(
      `UPDATE bookings SET amount_paid = (SELECT COALESCE(SUM(amount_received), 0) FROM booking_payment_tracking
                                          WHERE booking_id = $1 AND status = 'VERIFIED')
       WHERE booking_id = $1`,
      [booking_id]
    );
    await reconcileBookingDays(client, booking_id);
    await applyWalletToOpenBookings(client, booking.client_id);
  }
  return released;
};

// Money just put in the wallet should pay what the client's open bookings already owe, as every other
// wallet credit does (settleBookingOutstandingFromWallet). Without it the client reads as owing the
// full amount while holding the cash in the wallet (CL-03372: overdue 14,500 vs statement 10,000).
const applyWalletToOpenBookings = async (client, client_id) => {
  // Required lazily: walletService requires bookingSettlement, which requires this module.
  const { settleBookingOutstandingFromWallet } = require('./walletService');
  const open = await client.query(
    `SELECT booking_id FROM bookings
     WHERE client_id = $1 AND status IN ('ACTIVE', 'OVERDUE', 'PAUSED', 'SCHEDULED')
     ORDER BY created_at`,
    [client_id]
  );
  for (const b of open.rows) await settleBookingOutstandingFromWallet(client, { booking_id: b.booking_id, client_id });
};

// True when part of this payment row was moved to the wallet, so editing or deleting the
// row on its own would leave that money behind.
const hasReleasedSurplus = async (client, transaction_id) => {
  const res = await client.query(
    `SELECT 1 FROM transactions s JOIN transactions w
       ON w.client_id = s.client_id AND w.category = 'WALLET_TOPUP'
      AND w.notes LIKE $2 || ' ' || s.transaction_code || ' %'
     WHERE s.transaction_id = $1 LIMIT 1`,
    [transaction_id, MARKER]
  );
  return res.rows.length > 0;
};

module.exports = { getBookingSurplus, releaseClosedBookingSurplus, hasReleasedSurplus };
