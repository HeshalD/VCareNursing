// services/paymentReviews.js
// Payments the system could not match to a booking or quotation (services/paymentRouting.js). The
// money is already safe in the client's wallet; a trusted person puts it on a booking or leaves it.
//   UNMATCHED  nothing fits     UNSURE  staff could not say     EXTRA  more than a finished booking owed
const { BillingApprovalError } = require('./billingApprovals');
const { settleBookingOutstandingFromWallet } = require('./walletService');
const { OPEN, loadBookings } = require('./paymentRouting');

// An edited payment that no longer has wallet money has been dealt with.
const PENDING_SQL = `r.review_status = 'PENDING' AND EXISTS (
  SELECT 1 FROM client_payment_allocations wa WHERE wa.record_id = r.record_id AND wa.allocation_type = 'WALLET')`;

const countPending = async (executor) =>
  (await executor.query(`SELECT COUNT(*)::int AS n FROM client_payment_records r WHERE ${PENDING_SQL}`)).rows[0].n;

const choices = async (executor, clientId, amount) =>
  (await loadBookings(executor, clientId)).filter((b) => OPEN.includes(b.status) || b.owed >= amount - 0.005);

async function list(executor) {
  const rows = (await executor.query(
    `SELECT r.record_id, r.client_id, r.total_amount::float AS total_amount, r.payment_method, r.reference_number, r.notes, r.slip_url,
            r.payment_date::text AS payment_date, r.recorded_by_name, r.review_reason, cp.client_code, cp.full_name AS client_name,
            (SELECT SUM(a.amount)::float FROM client_payment_allocations a WHERE a.record_id = r.record_id AND a.allocation_type = 'WALLET') AS amount
     FROM client_payment_records r JOIN client_profiles cp ON cp.client_profile_id = r.client_id
     WHERE ${PENDING_SQL} ORDER BY r.created_at LIMIT 200`)).rows;
  for (const r of rows) r.bookings = await choices(executor, r.client_id, r.amount);
  return rows;
}

async function resolve(client, recordId, { bookingId = null, userId, isSuperAdmin = false }) {
  const r = (await client.query(`SELECT r.* FROM client_payment_records r WHERE r.record_id = $1 AND ${PENDING_SQL} FOR UPDATE OF r`, [recordId])).rows[0];
  if (!r) throw new BillingApprovalError(404, 'This payment is no longer waiting. Refresh the list.');
  if (!isSuperAdmin && r.recorded_by === userId) throw new BillingApprovalError(403, 'You recorded this payment yourself, so someone else has to check it.');

  let settled = 0;
  if (bookingId) {
    const w = (await client.query('SELECT COALESCE(wallet_balance, 0) AS balance FROM client_profiles WHERE client_profile_id = $1 FOR UPDATE', [r.client_id])).rows[0];
    const allocs = (await client.query(`SELECT * FROM client_payment_allocations WHERE record_id = $1 AND allocation_type = 'WALLET' FOR UPDATE`, [recordId])).rows;
    const amount = allocs.reduce((s, a) => s + Number(a.amount), 0);
    const target = (await choices(client, r.client_id, amount)).find((b) => b.booking_id === bookingId);
    if (!target) throw new BillingApprovalError(400, 'This money can\'t be put on that booking.');
    const reserved = Number((await client.query('SELECT COALESCE(SUM(wallet_earmarked), 0) AS n FROM bookings WHERE client_id = $1', [r.client_id])).rows[0].n);
    if (Number(w.balance) - reserved < amount - 0.01) {
      throw new BillingApprovalError(409, 'Some of this money has already been used to pay for care. Leave the rest in the wallet.');
    }
    // Same shape as a payment recorded on the booking, so editing or deleting it later works the same.
    for (const a of allocs) {
      await client.query(`UPDATE client_payment_allocations SET allocation_type = 'BOOKING', booking_id = $2 WHERE allocation_id = $1`, [a.allocation_id, bookingId]);
      await client.query('UPDATE transactions SET earmarked_booking_id = $2 WHERE transaction_id = $1', [a.transaction_id, bookingId]);
    }
    await client.query('UPDATE bookings SET wallet_earmarked = COALESCE(wallet_earmarked, 0) + $2 WHERE booking_id = $1', [bookingId, amount]);
    settled = await settleBookingOutstandingFromWallet(client, { booking_id: bookingId, client_id: r.client_id, verified_by: userId });
  }
  await client.query(`UPDATE client_payment_records SET review_status = 'DONE', reviewed_by = $2, reviewed_at = NOW() WHERE record_id = $1`, [recordId, userId]);
  return { client_id: r.client_id, booking_id: bookingId, amount: Number(r.total_amount), settled };
}

module.exports = { countPending, list, resolve };
