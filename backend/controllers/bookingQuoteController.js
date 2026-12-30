// controllers/bookingQuoteController.js
// Actions specific to quotations raised on an ongoing booking (see services/bookingQuotes.js).
const db = require('../config/db');
const bookingQuotes = require('../services/bookingQuotes');
const { reserveForBooking, settleBookingOutstandingFromWallet } = require('../services/walletService');
const { userHasPermission } = require('../middleware/authMiddleware');
const { logActivity } = require('../utils/activityLogger');

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const fail = (res, error, what) => {
  if (error instanceof bookingQuotes.BookingQuoteError) {
    return res.status(error.statusCode).json({ message: error.message });
  }
  console.error(`${what} error:`, error);
  return res.status(500).json({ message: `Failed to ${what}` });
};

const log = (req, actionType, entityType, entityId, details) =>
  logActivity({ actorUserId: req.user?.user_id, actorRole: req.user?.role, actionType, entityType, entityId: String(entityId), details })
    .catch((err) => console.error('Activity log failed:', err));

// GET /api/quotes/booking/options/:client_id — the bookings a new quotation may be raised on.
exports.listQuotableBookings = async (req, res) => {
  try {
    const { client_id } = req.params;
    if (!uuidRegex.test(client_id)) return res.status(400).json({ message: 'Invalid client id' });
    const rows = (await db.query(
      `SELECT b.booking_id, b.booking_code, b.status::text AS status, b.service_model::text AS service_model,
              b.service_type::text AS service_type, b.daily_rate, b.shift_rate,
              NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name
       FROM bookings b LEFT JOIN patient_profiles p ON p.patient_id = b.patient_id
       WHERE b.client_id = $1 AND b.status::text = ANY($2)
         -- Not started: quoted through its request, so the products follow the booking that quotation becomes.
         AND NOT (b.status::text = 'PENDING' AND b.request_id IS NOT NULL)
       ORDER BY b.created_at DESC`,
      [client_id, bookingQuotes.ELIGIBLE_STATUSES]
    )).rows;
    for (const row of rows) row.arrears = await bookingQuotes.bookingArrears(db, row.booking_id);
    res.json({ status: 'success', data: rows });
  } catch (error) { fail(res, error, 'load the client\'s bookings'); }
};

// GET /api/quotes/:quote_id/wallet-options
exports.getWalletOptions = async (req, res) => {
  try {
    if (!uuidRegex.test(req.params.quote_id)) return res.status(400).json({ message: 'Invalid quote id' });
    const { quote, ...options } = await bookingQuotes.walletOptions(db, req.params.quote_id);
    res.json({
      status: 'success',
      data: { ...options, can_use_reserved: await userHasPermission(req.user, 'QUOTATION_USE_RESERVED_WALLET') },
    });
  } catch (error) { fail(res, error, 'load wallet options'); }
};

// POST /api/quotes/:quote_id/apply-wallet { amount, use_other_reserved, reason }
// Reserves wallet money for the quotation's booking and counts it as paid on the quotation.
exports.applyWallet = async (req, res) => {
  const { quote_id } = req.params;
  const amount = round2(req.body.amount);
  const useOther = req.body.use_other_reserved === true;
  const reason = String(req.body.reason || '').trim();

  if (!uuidRegex.test(quote_id)) return res.status(400).json({ message: 'Invalid quote id' });
  if (!(amount > 0)) return res.status(400).json({ message: 'Enter the amount to apply.' });

  let client;
  try {
    if (useOther && !(await userHasPermission(req.user, 'QUOTATION_USE_RESERVED_WALLET'))) {
      return res.status(403).json({ message: 'You need the QUOTATION_USE_RESERVED_WALLET permission to use money reserved for other bookings.' });
    }

    client = await db.pool.connect();
    await client.query('BEGIN');
    // Serialises concurrent applications / payments on the same quotation.
    await client.query('SELECT 1 FROM quotations WHERE quote_id = $1 FOR UPDATE', [quote_id]);
    const { quote, remaining, unreserved } = await bookingQuotes.walletOptions(client, quote_id);
    if (amount > remaining + 0.005) {
      throw new bookingQuotes.BookingQuoteError(400, `Only ${remaining.toFixed(2)} is still due on this quotation's care charges.`);
    }
    if (useOther && amount > unreserved + 0.005 && !reason) {
      throw new bookingQuotes.BookingQuoteError(400, 'Give a reason for using money reserved for other bookings.');
    }

    const result = await reserveForBooking(client, {
      client_id: quote.client_id, booking_id: quote.booking_id, amount, allowOtherEarmarks: useOther,
    });
    if (result.reserved < amount - 0.005) {
      throw new bookingQuotes.BookingQuoteError(400, `Only ${result.reserved.toFixed(2)} is available in the wallet for this.`);
    }

    await client.query(
      `INSERT INTO quote_wallet_applications
         (quote_id, booking_id, client_id, amount, from_unreserved, from_other_bookings, source_breakdown, reason, applied_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [quote_id, quote.booking_id, quote.client_id, result.reserved, result.fromUnreserved, result.fromOthers,
        JSON.stringify(result.others), reason || null, req.user?.user_id || null]
    );
    // Anything the booking already owes is paid from the reservation straight away.
    const settled = await settleBookingOutstandingFromWallet(client, {
      booking_id: quote.booking_id, client_id: quote.client_id, verified_by: req.user?.user_id || null,
    });
    await client.query('COMMIT');

    require('./quoteController').ensureCombinedInvoice(quote_id)
      .catch((e) => console.error('[Invoice] Generation error (applyWallet):', e.message));

    log(req, 'QUOTATION_WALLET_APPLIED', 'QUOTATION', quote_id, {
      quote_id, booking_id: quote.booking_id, amount: result.reserved,
      from_unreserved: result.fromUnreserved, from_other_bookings: result.others, reason: reason || null, arrears_cleared: settled,
    });
    res.status(201).json({ status: 'success', data: { applied: result.reserved, arrears_cleared: settled, others: result.others } });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, error, 'apply wallet money');
  } finally {
    client?.release();
  }
};

// POST /api/quotes/:quote_id/apply-rate — makes the quoted care/shift rate the booking's billing
// rate, effective immediately. Staff pay rates are not touched.
exports.applyRate = async (req, res) => {
  const { quote_id } = req.params;
  if (!uuidRegex.test(quote_id)) return res.status(400).json({ message: 'Invalid quote id' });

  let client;
  try {
    client = await db.pool.connect();
    await client.query('BEGIN');
    const quote = (await client.query('SELECT * FROM quotations WHERE quote_id = $1 FOR UPDATE', [quote_id])).rows[0];
    if (!bookingQuotes.isBookingQuote(quote) || quote.quote_type !== 'SERVICE') {
      throw new bookingQuotes.BookingQuoteError(400, 'Only a booking quotation\'s rate can be applied.');
    }
    const booking = await bookingQuotes.loadQuotableBooking(client, quote.booking_id);
    const shift = booking.service_model === 'SHIFT_BASED';
    const line = (await client.query(
      'SELECT unit_price FROM quote_line_items WHERE quote_id = $1 AND item_subtype = $2 LIMIT 1',
      [quote_id, shift ? 'RATE_SHIFT' : 'RATE_DAILY']
    )).rows[0];
    const rate = round2(line?.unit_price);
    if (!(rate > 0)) {
      throw new bookingQuotes.BookingQuoteError(400, `This quotation has no ${shift ? 'shift' : 'care'} rate to apply.`);
    }
    const column = shift ? 'shift_rate' : 'daily_rate';
    await client.query(`UPDATE bookings SET ${column} = $1 WHERE booking_id = $2`, [rate, booking.booking_id]);
    await client.query('UPDATE quotations SET rate_applied_at = NOW(), rate_applied_by = $2 WHERE quote_id = $1',
      [quote_id, req.user?.user_id || null]);
    await client.query('COMMIT');

    log(req, 'BOOKING_RATE_UPDATED', 'BOOKING', booking.booking_id, {
      before: { [column]: booking[column] }, after: { [column]: rate }, from_quote: quote.estimate_number,
    });
    res.json({ status: 'success', data: { booking_id: booking.booking_id, field: column, old_rate: booking[column], new_rate: rate } });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, error, 'apply the rate');
  } finally {
    client?.release();
  }
};
