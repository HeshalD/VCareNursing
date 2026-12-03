// services/bookingQuotes.js
// Quotations raised directly against an ongoing booking (quotations.quote_purpose = 'BOOKING').
//
// Their care/shift part is a request for an ADVANCE: nothing is charged to the ledger. Money paid
// on one is reserved in the wallet for the booking, and days/shifts keep being invoiced from the
// booking's own rate. They never touch a service request, bookings.amount_quotated or any rate
// (except through the explicit "apply this rate" action).

const ELIGIBLE_STATUSES = ['PENDING', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'OVERDUE'];

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isBookingQuote = (quote) => quote?.quote_purpose === 'BOOKING';

class BookingQuoteError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}

// The booking a new quotation may be raised on. Throws when it can't be.
async function loadQuotableBooking(executor, bookingId) {
  const res = await executor.query(
    `SELECT b.booking_id, b.booking_code, b.client_id, b.status::text AS status, b.service_model::text AS service_model,
            b.daily_rate, b.shift_rate, cp.reg_fee_status
     FROM bookings b JOIN client_profiles cp ON cp.client_profile_id = b.client_id
     WHERE b.booking_id = $1`,
    [bookingId]
  );
  const booking = res.rows[0];
  if (!booking) throw new BookingQuoteError(404, 'Booking not found');
  if (!ELIGIBLE_STATUSES.includes(booking.status)) {
    throw new BookingQuoteError(400, `A quotation can't be raised on a ${booking.status.toLowerCase()} booking.`);
  }
  return booking;
}

// What the booking has been invoiced but not paid, from its ledger. Payments clear this first.
async function bookingArrears(executor, bookingId) {
  // Lazy require keeps this module free of load-order cycles.
  const { bookingChargeSql, bookingSettledSql } = require('./clientFinancials');
  const res = await executor.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE ${bookingChargeSql()}), 0)
            - COALESCE(SUM(amount) FILTER (WHERE ${bookingSettledSql()}), 0) AS owed
     FROM transactions WHERE booking_id = $1`,
    [bookingId]
  );
  return Math.max(round2(res.rows[0].owed), 0);
}

// SQL for the wallet money applied to a quotation (counts as paid, but is not a new payment).
const walletAppliedSql = (quoteRef) =>
  `COALESCE((SELECT SUM(wa.amount) FROM quote_wallet_applications wa WHERE wa.quote_id = ${quoteRef}), 0)`;

async function walletApplied(executor, quoteId) {
  const res = await executor.query(`SELECT ${walletAppliedSql('$1')} AS applied`, [quoteId]);
  return round2(res.rows[0].applied);
}

// Cash (verified payments) and wallet money applied to the service quotation.
async function quotePaid(executor, quoteId) {
  const res = await executor.query(
    `SELECT COALESCE((SELECT SUM(amount_received) FROM payment_tracking WHERE quote_id = $1 AND status = 'VERIFIED'), 0) AS cash,
            ${walletAppliedSql('$1')} AS wallet`,
    [quoteId]
  );
  const cash = round2(res.rows[0].cash);
  const wallet = round2(res.rows[0].wallet);
  return { cash, wallet, total: round2(cash + wallet) };
}

// How much of a quotation can be paid from the wallet right now. The registration fee is not
// payable this way, and money already reserved for this booking is not offered (it may be what
// paid an earlier quotation).
async function walletOptions(executor, quoteId) {
  const q = (await executor.query(`SELECT * FROM quotations WHERE quote_id = $1`, [quoteId])).rows[0];
  if (!q) throw new BookingQuoteError(404, 'Quotation not found');
  if (!isBookingQuote(q) || q.quote_type !== 'SERVICE') {
    throw new BookingQuoteError(400, 'Only a quotation for an ongoing booking can be paid from the wallet this way.');
  }
  const paid = await quotePaid(executor, quoteId);
  const reg = (await executor.query(
    `SELECT COALESCE(SUM(amount), 0) AS amount FROM quote_line_items WHERE quote_id = $1 AND is_registration_fee = true`,
    [quoteId]
  )).rows[0];
  const regRemaining = Math.max(round2(reg.amount) - paid.cash, 0);
  const remaining = Math.max(round2(q.total_amount - paid.total - regRemaining), 0);

  const w = (await executor.query(
    `SELECT COALESCE(cp.wallet_balance, 0) AS balance,
            COALESCE((SELECT SUM(wallet_earmarked) FROM bookings WHERE client_id = cp.client_profile_id), 0) AS reserved,
            COALESCE((SELECT SUM(wallet_earmarked) FROM bookings WHERE client_id = cp.client_profile_id AND booking_id <> $2), 0) AS reserved_other
     FROM client_profiles cp WHERE cp.client_profile_id = $1`,
    [q.client_id, q.booking_id]
  )).rows[0];
  const unreserved = Math.max(round2(w.balance - w.reserved), 0);
  const otherReserved = Math.min(round2(w.reserved_other), Math.max(round2(w.balance - unreserved), 0));

  return {
    quote: q,
    remaining,
    registration_fee_remaining: regRemaining,
    wallet_balance: round2(w.balance),
    unreserved,
    other_reserved: otherReserved,
    arrears: await bookingArrears(executor, q.booking_id),
  };
}

module.exports = {
  ELIGIBLE_STATUSES, BookingQuoteError, isBookingQuote, loadQuotableBooking,
  bookingArrears, walletAppliedSql, walletApplied, quotePaid, walletOptions,
};
