// services/paymentEdits.js
//
// Super-admin edits to an already-recorded client payment, started from a receipt on
// the Client Payments page. One public entry point: editReceiptPayment.
//
// What an edit does, per receipt source_type:
//   CLIENT_PAYMENT  - the Record Payment flow. Amount, allocation split and every detail
//                     are editable. Wallet credits/earmarks move by the delta.
//   BOOKING_PAYMENT - a direct payment onto a booking's ledger. Amount + details.
//   PRODUCT_INVOICE - one instalment against a product/rental invoice. Amount + details;
//                     the invoice flips PAID <-> PENDING to match.
//   QUOTE_PAYMENT   - details only (method, bank, cheque, reference, date, notes, slip).
//                     One quotation payment can fan out into registration fee, service
//                     charges, custom charges, product invoices and wallet/booking
//                     overflow, and its wallet credit is not linked back to the payment
//                     row, so its amount cannot be changed safely.
//
// Every edit runs in ONE database transaction and then:
//   - updates the linked ledger rows IN PLACE (the "Edited" marker columns on
//     transactions are set, same as the invoice amount edits - see utils/editedAmount.js),
//   - re-opens the most recent wallet draw-downs if a reduced credit leaves the wallet
//     short (restoreWalletFloor), recording exactly which ones,
//   - VOIDS the original receipt and issues a new one (new receipt_code), linked both ways,
//   - writes a payment_edit_log row (before/after, reason, re-opened items).
// Bank / petty-cash balances are computed from the transactions ledger, so they follow
// the edited rows automatically.

const db = require('../config/db');
const { hasReleasedSurplus } = require('./bookingSurplus');
const { resolveBankAccountId } = require('../utils/pettyCash');
const { creditClientWallet } = require('./walletService');
const { reconcileBookingDays } = require('./dayAllocation');
const { generateReceiptPdf } = require('./receiptService');

class PaymentEditError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
const fail = (statusCode, message) => { throw new PaymentEditError(statusCode, message); };

const VALID_METHODS = ['BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE'];
const num = (v) => parseFloat(v || 0);
const money = (v) => Math.round(num(v) * 100) / 100;

// Calendar day in the server's local zone (pg returns DATE columns as local-midnight Dates,
// so toISOString() would shift the day for zones ahead of UTC).
const localDay = (v) => {
  if (!v) return null;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = new Date(v);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
};

// ─── Details (method / bank / cheque / reference / date / notes / slip) ──────────────
// `current` is the payment row as stored. Anything absent from `changes` keeps its value;
// an empty string clears an optional field. Validation mirrors the record-payment flows.
async function resolveDetails(client, changes, current) {
  const has = (k) => changes[k] !== undefined;
  const val = (k) => (has(k) ? (changes[k] === '' ? null : changes[k]) : (current[k] ?? null));

  const payment_method = has('payment_method') ? changes.payment_method : current.payment_method;
  if (!VALID_METHODS.includes(payment_method)) {
    fail(400, `payment_method must be one of: ${VALID_METHODS.join(', ')}`);
  }
  const methodChanged = payment_method !== current.payment_method;

  // Switching method without naming a bank must not silently keep the old bank
  // (e.g. CASH -> BANK_TRANSFER would otherwise keep the Petty Cash account).
  const bankInput = has('bank_account_id')
    ? (changes.bank_account_id || null)
    : (methodChanged ? null : current.bank_account_id || null);
  if (['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(payment_method) && !bankInput) {
    fail(400, `bank_account_id is required for ${payment_method}`);
  }
  const bank_account_id = await resolveBankAccountId(payment_method, bankInput);
  if (bank_account_id && bank_account_id !== current.bank_account_id) {
    const bank = await client.query('SELECT is_active FROM bank_accounts WHERE account_id = $1', [bank_account_id]);
    if (bank.rows.length === 0 || !bank.rows[0].is_active) fail(400, 'Bank account not found or not active');
  }

  let cheque_number = null;
  let cheque_date = null;
  if (payment_method === 'CHEQUE') {
    cheque_number = val('cheque_number');
    cheque_date = val('cheque_date') ? localDay(val('cheque_date')) : null;
    if (!cheque_number || !cheque_date) fail(400, 'cheque_number and cheque_date are required for CHEQUE payments');
  }

  // A changed date re-dates the ledger rows; a future date would put the ledger ahead of reality.
  const currentDay = localDay(current.payment_date);
  let payment_date = currentDay;
  let ledger_ts = null;
  if (has('payment_date') && changes.payment_date) {
    const parsed = new Date(changes.payment_date);
    if (isNaN(parsed.getTime())) fail(400, 'payment_date is not a valid date');
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);
    if (parsed.getTime() > endOfToday.getTime()) fail(400, 'payment_date cannot be in the future');
    payment_date = String(changes.payment_date).slice(0, 10);
    if (payment_date !== currentDay) {
      // A backdated payment keeps its date; one moved to today lands at the current time.
      ledger_ts = payment_date < localDay(new Date()) ? new Date(payment_date) : new Date();
    }
  }

  return {
    payment_method,
    bank_account_id,
    cheque_number,
    cheque_date,
    reference_number: val('reference_number'),
    notes: val('notes'),
    notes_changed: has('notes'),
    slip_url: has('slip_url') ? changes.slip_url : (current.slip_url ?? null),
    payment_date,
    ledger_ts,
  };
}

// Ledger-row fields shared by every transaction belonging to the payment.
const txDetailFields = (d) => ({
  payment_method: d.payment_method,
  bank_account_id: d.bank_account_id,
  cheque_number: d.cheque_number,
  cheque_date: d.cheque_date,
  reference_number: d.reference_number,
  receipt_url: d.slip_url,
  ...(d.ledger_ts ? { created_at: d.ledger_ts } : {}),
  ...(d.notes_changed ? { notes: d.notes } : {}),
});

const TX_EDITABLE = [
  'amount', 'payment_method', 'bank_account_id', 'cheque_number', 'cheque_date',
  'reference_number', 'receipt_url', 'notes', 'created_at', 'custom_category_label',
];

// Updates a transactions row in place and stamps the "Edited" marker (original_amount is
// kept from the first edit only).
async function updateTx(client, txId, fields, actor, reason) {
  const vals = [txId];
  const sets = [];
  for (const key of TX_EDITABLE) {
    if (fields[key] !== undefined) {
      vals.push(fields[key]);
      sets.push(`${key} = $${vals.length}`);
    }
  }
  vals.push(actor.user_id, actor.name, reason);
  const n = vals.length;
  await client.query(
    `UPDATE transactions SET ${sets.length ? sets.join(', ') + ',' : ''}
       original_amount = COALESCE(original_amount, amount),
       edited_at = NOW(), edited_by = $${n - 2}, edited_by_name = $${n - 1}, edit_reason = $${n},
       edit_count = edit_count + 1
     WHERE transaction_id = $1`,
    vals
  );
}

// ─── Wallet helpers ──────────────────────────────────────────────────────────────────
const lockWallet = async (client, clientId) => {
  const r = await client.query(
    'SELECT COALESCE(wallet_balance, 0) AS wallet_balance FROM client_profiles WHERE client_profile_id = $1 FOR UPDATE',
    [clientId]
  );
  if (r.rows.length === 0) fail(404, 'Client not found');
  return num(r.rows[0].wallet_balance);
};

const adjustWallet = (client, clientId, delta) =>
  client.query(
    'UPDATE client_profiles SET wallet_balance = COALESCE(wallet_balance, 0) + $1 WHERE client_profile_id = $2',
    [delta, clientId]
  );

// Money earmarked for a booking moves with the credit that funded it (never below zero).
const adjustEarmark = (client, bookingId, delta) => {
  if (!bookingId || Math.abs(delta) < 0.005) return Promise.resolve();
  return client.query(
    'UPDATE bookings SET wallet_earmarked = GREATEST(COALESCE(wallet_earmarked, 0) + $1, 0) WHERE booking_id = $2',
    [delta, bookingId]
  );
};

const recomputeBookingPaid = async (client, bookingId) => {
  const res = await client.query(
    `UPDATE bookings
     SET amount_paid = (
       SELECT COALESCE(SUM(amount_received), 0) FROM booking_payment_tracking
       WHERE booking_id = $1 AND status = 'VERIFIED'
     )
     WHERE booking_id = $1`,
    [bookingId]
  );
  // A payment changed: keep each care day's paid amount in step with the booking's payments.
  await reconcileBookingDays(client, bookingId);
  return res;
};

// After a registration-fee credit was removed or reduced: if the fee is no longer covered, put the
// client back to unpaid and take back the salesperson credit.
async function reopenRegistrationIfUncovered(client, clientId, effects) {
  const prof = (await client.query(
    `SELECT reg_fee_status, reg_fee_amount, COALESCE(reg_fee_pre_system, false) AS pre_system
     FROM client_profiles WHERE client_profile_id = $1`, [clientId]
  )).rows[0];
  const paidRes = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS paid FROM transactions
     WHERE client_id = $1 AND category::text = 'REGISTRATION_FEE' AND transaction_type = 'CREDIT'`, [clientId]
  );
  const invRes = await client.query(
    `SELECT EXISTS (SELECT 1 FROM transactions WHERE client_id = $1 AND category::text = 'REGISTRATION_FEE' AND transaction_type = 'DEBIT') AS invoiced`, [clientId]
  );
  if (prof && prof.reg_fee_status === 'PAID' && !prof.pre_system && num(paidRes.rows[0].paid) < num(prof.reg_fee_amount) - 0.005) {
    const next = invRes.rows[0].invoiced ? 'INVOICED' : 'PENDING';
    await client.query(
      `UPDATE client_profiles
       SET reg_fee_status = $2, is_registration_fee_paid = false, reg_fee_paid_at = NULL, reg_fee_expires_at = NULL
       WHERE client_profile_id = $1`, [clientId, next]
    );
    // Its latest paid invoice becomes unpaid again.
    await client.query(
      `UPDATE client_reg_fee_invoices SET status = 'SENT', period_start = NULL, period_end = NULL
       WHERE invoice_id = (SELECT invoice_id FROM client_reg_fee_invoices
                           WHERE client_id = $1 AND status = 'PAID' ORDER BY created_at DESC LIMIT 1)`,
      [clientId]
    );
    effects.push(`Client registration fee is no longer covered - status set back to ${next}`);
    await removeRegistrationCredit(client, clientId, effects);
  }
}

// The salesperson who was credited for this registration loses that credit and count.
async function removeRegistrationCredit(client, clientId, effects) {
  const origin = (await client.query(
    `SELECT id, salesperson_id, credited_amount, is_current FROM client_salesperson_assignments
     WHERE client_id = $1 AND is_origin = true FOR UPDATE`, [clientId]
  )).rows[0];
  if (origin) {
    await client.query(
      `UPDATE internal_staff
       SET registrations_total_amount = GREATEST(registrations_total_amount - $2, 0),
           registrations_brought_count = GREATEST(registrations_brought_count - 1, 0),
           updated_at = NOW()
       WHERE id = $1`,
      [origin.salesperson_id, num(origin.credited_amount)]
    );
    const total = (await client.query('SELECT COUNT(*)::int AS n FROM client_salesperson_assignments WHERE client_id = $1', [clientId])).rows[0].n;
    if (total === 1) {
      await client.query('DELETE FROM client_salesperson_assignments WHERE id = $1', [origin.id]);
    } else {
      // Keep the switch history; the row just stops being the credited origin.
      await client.query('UPDATE client_salesperson_assignments SET is_origin = false, credited_amount = 0 WHERE id = $1', [origin.id]);
    }
    effects.push(`Salesperson registration credit of ${money(origin.credited_amount)} (and 1 registration count) deducted`);
  }
}

// Pairs every wallet draw of one booking with the ledger row it wrote, one-to-one. A draw is a
// booking_payment_tracking row (method WALLET); its ledger row is a WALLET credit of the same amount:
// BOOKING_PAYMENT, REGISTRATION_FEE, or a PRODUCT_SALE / RENTAL_PAYMENT that paid an invoice.
//   Pass 1: rows written within 2 minutes of each other (closest pairs first; booking rows before
//           invoice rows, a BOOKING_PAYMENT before a REGISTRATION_FEE of the same instant).
//   Pass 2: draws and ledger rows BOTH left without a partner after pass 1 are paired by amount in
//           date order. These are rows an earlier data fix re-wrote at a different time (BK-00139:
//           six draws for 7-12 Nov were re-inserted on 13 Nov). Neither side can belong to anything
//           else, so pairing them is safe; the pair is marked `loose` so the admin is told.
// Returns Map<booking_payment_id, { txId, category, invoiceTx, loose }>.
async function pairBookingWalletDraws(client, bookingId) {
  const draws = (await client.query(
    `SELECT booking_payment_id, amount_received AS amount, created_at FROM booking_payment_tracking
     WHERE booking_id = $1 AND payment_method = 'WALLET' AND status = 'VERIFIED'
     ORDER BY created_at, booking_payment_id`,
    [bookingId]
  )).rows;
  const txs = (await client.query(
    `SELECT t.transaction_id, t.amount, t.category::text AS category, t.created_at,
            (t.category::text IN ('PRODUCT_SALE', 'RENTAL_PAYMENT')) AS invoice_tx
     FROM transactions t
     WHERE t.booking_id = $1 AND t.transaction_type = 'CREDIT' AND t.payment_method = 'WALLET'
       AND (t.category::text IN ('BOOKING_PAYMENT', 'REGISTRATION_FEE')
            OR (t.category::text IN ('PRODUCT_SALE', 'RENTAL_PAYMENT')
                AND EXISTS (SELECT 1 FROM invoice_payments ip WHERE ip.transaction_id = t.transaction_id)))
     ORDER BY t.created_at, t.transaction_id
     FOR UPDATE OF t`,
    [bookingId]
  )).rows;

  const same = (a, b) => Math.abs(num(a) - num(b)) < 0.005;
  const ms = (v) => new Date(v).getTime();
  const rank = (c) => (c === 'BOOKING_PAYMENT' ? 0 : c === 'REGISTRATION_FEE' ? 1 : 2);
  const pairs = new Map();
  const usedTx = new Set();
  const take = (d, t, loose) => {
    pairs.set(d.booking_payment_id, { txId: t.transaction_id, category: t.category, invoiceTx: !!t.invoice_tx, loose });
    usedTx.add(t.transaction_id);
  };

  const cands = [];
  for (const d of draws) {
    for (const t of txs) {
      if (!same(d.amount, t.amount)) continue;
      const gap = Math.abs(ms(d.created_at) - ms(t.created_at)) / 1000;
      if (gap <= 120) cands.push({ d, t, gap });
    }
  }
  cands.sort((a, b) => (Number(a.t.invoice_tx) - Number(b.t.invoice_tx)) || (a.gap - b.gap) || (rank(a.t.category) - rank(b.t.category)));
  for (const c of cands) {
    if (!pairs.has(c.d.booking_payment_id) && !usedTx.has(c.t.transaction_id)) take(c.d, c.t, false);
  }

  for (const d of draws) {
    if (pairs.has(d.booking_payment_id)) continue;
    const t = txs.find((x) => !usedTx.has(x.transaction_id) && same(x.amount, d.amount));
    if (t) take(d, t, true);
  }
  return pairs;
}

// When an admin pays one specific day from the wallet, that day gets a MANUAL allocation carrying
// the draw's transaction. Re-opening the draw must un-pay exactly those days (newest first when only
// part is re-opened), not whichever days the automatic trim would pick. Run BEFORE the ledger row is
// deleted (the FK then nulls both rows, which still net to zero on the day).
async function releaseTxDayAllocations(client, txId, amount) {
  const rows = (await client.query(
    `SELECT p.daily_invoice_id, SUM(p.amount) AS held
     FROM daily_invoice_payments p JOIN booking_daily_invoices d ON d.daily_invoice_id = p.daily_invoice_id
     WHERE p.transaction_id = $1 AND p.source = 'MANUAL'
     GROUP BY p.daily_invoice_id, d.service_date, d.created_at
     HAVING SUM(p.amount) > 0.005
     ORDER BY d.service_date DESC, d.created_at DESC`,
    [txId]
  )).rows;
  let left = money(amount);
  for (const r of rows) {
    if (left < 0.005) break;
    const amt = money(Math.min(left, num(r.held)));
    await client.query(
      `INSERT INTO daily_invoice_payments (daily_invoice_id, transaction_id, amount, source, note)
       VALUES ($1, $2, $3, 'MANUAL', 'Wallet payment reversed')`,
      [r.daily_invoice_id, txId, -amt]
    );
    left = money(left - amt);
  }
}

// A booking's last_payment_date was stamped by the draw that is now gone: put it back to the latest
// payment still on the booking. A date set by anything else (e.g. a quotation payment) is left alone.
const restoreLastPaymentDate = (client, bookingId, stamps) => client.query(
  `UPDATE bookings b
   SET last_payment_date = (SELECT MAX(payment_date) FROM booking_payment_tracking
                            WHERE booking_id = b.booking_id AND status = 'VERIFIED')
   WHERE b.booking_id = $1 AND b.last_payment_date IS NOT NULL
     AND EXISTS (SELECT 1 FROM unnest($2::timestamptz[]) s
                 WHERE ABS(EXTRACT(EPOCH FROM (s - b.last_payment_date))) <= 2)`,
  [bookingId, stamps]
);

// After a credit was reduced/removed the wallet can be negative: the money was already
// spent paying invoices. Un-pay the most recent wallet draw-downs (newest first, across
// all of the client's bookings) until the balance is back to zero, so everything is as if the
// money had never been there:
//   - the draw (booking_payment_tracking) and its ledger credit are removed (or reduced, for the
//     one draw that is only partly re-opened); the charge it covered is unpaid again,
//   - days an admin paid explicitly from the wallet lose exactly that money; the booking's other
//     days follow its payment pool (reconcileBookingDays),
//   - booking amount_paid, last_payment_date and OVERDUE status are recomputed,
//   - a registration fee or product/rental invoice it paid is re-opened.
// Returns what was re-opened.
async function restoreWalletFloor(client, clientId, ctx = {}) {
  let balance = num((await client.query(
    'SELECT COALESCE(wallet_balance, 0) AS b FROM client_profiles WHERE client_profile_id = $1',
    [clientId]
  )).rows[0]?.b);
  if (balance >= -0.005) return [];

  const draws = await client.query(
    `SELECT bpt.booking_payment_id, bpt.booking_id, bpt.amount_received, bpt.created_at, bpt.payment_date, b.booking_code
     FROM booking_payment_tracking bpt
     JOIN bookings b ON b.booking_id = bpt.booking_id
     WHERE bpt.client_id = $1 AND bpt.payment_method = 'WALLET' AND bpt.status = 'VERIFIED'
     ORDER BY bpt.created_at DESC, bpt.booking_payment_id
     FOR UPDATE OF bpt`,
    [clientId]
  );

  const pairsByBooking = new Map();
  const pairOf = async (draw) => {
    if (!pairsByBooking.has(draw.booking_id)) pairsByBooking.set(draw.booking_id, await pairBookingWalletDraws(client, draw.booking_id));
    return pairsByBooking.get(draw.booking_id).get(draw.booking_payment_id) || null;
  };

  const reopened = [];
  const touchedBookings = new Map(); // booking_id -> { code, stamps: [payment_date of re-opened draws], loose }
  let regFeeReopened = false;
  for (const draw of draws.rows) {
    if (balance >= -0.005) break;
    const drawAmount = num(draw.amount_received);
    const give = money(Math.min(-balance, drawAmount));

    const pair = await pairOf(draw);
    if (!pair) {
      fail(409, `Cannot safely re-open the wallet payment of ${money(drawAmount)} on booking ${draw.booking_code} (drawn ${localDay(draw.created_at)}): there is no matching entry for it in the ledger. Nothing was changed.`);
    }
    const txId = pair.txId;
    const invoiceTx = pair.invoiceTx;
    if (pair.category === 'REGISTRATION_FEE') regFeeReopened = true;

    // Explicitly paid days lose exactly this draw's money first.
    await releaseTxDayAllocations(client, txId, give);

    const remaining = money(drawAmount - give);
    if (invoiceTx) {
      const ip = (await client.query('SELECT * FROM invoice_payments WHERE transaction_id = $1 FOR UPDATE', [txId])).rows[0];
      await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [draw.booking_payment_id]);
      if (remaining < 0.005) {
        // Also deletes the ledger row and puts the invoice back to PENDING.
        await removeInvoiceInstalment(client, ip, ctx.effects || [], ctx.warnings || [], { skipBooking: true });
      } else {
        await client.query('UPDATE invoice_payments SET amount = $2 WHERE invoice_payment_id = $1', [ip.invoice_payment_id, remaining]);
        await client.query('UPDATE transactions SET amount = $2 WHERE transaction_id = $1', [txId, remaining]);
        await client.query(`UPDATE invoices SET status = 'PENDING', transaction_id = NULL, paid_at = NULL, pdf_url = NULL WHERE invoice_id = $1 AND status = 'PAID'`, [ip.invoice_id]);
        // keep a booking-side draw row for what is still paid
        await client.query(
          `INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, notes, status, verified_at, payment_date, created_at)
           VALUES ($1, $2, $3, 'WALLET', 'Auto-applied from client wallet balance', 'VERIFIED', NOW(), $4, $5)`,
          [draw.booking_id, clientId, remaining, draw.payment_date || draw.created_at, draw.created_at]
        );
      }
    } else if (remaining < 0.005) {
      await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [draw.booking_payment_id]);
      await client.query('DELETE FROM transactions WHERE transaction_id = $1', [txId]);
    } else {
      await client.query('UPDATE booking_payment_tracking SET amount_received = $2 WHERE booking_payment_id = $1', [draw.booking_payment_id, remaining]);
      await client.query('UPDATE transactions SET amount = $2 WHERE transaction_id = $1', [txId, remaining]);
    }

    await adjustWallet(client, clientId, give);
    balance = money(balance + give);
    if (!touchedBookings.has(draw.booking_id)) touchedBookings.set(draw.booking_id, { code: draw.booking_code, stamps: [], loose: 0 });
    const touched = touchedBookings.get(draw.booking_id);
    if (draw.payment_date) touched.stamps.push(draw.payment_date);
    if (pair.loose) touched.loose += 1;
    reopened.push({
      booking_id: draw.booking_id,
      booking_code: draw.booking_code,
      drawn_on: localDay(draw.created_at),
      category: pair.category,
      amount: money(give),
      was: money(drawAmount),
      now: money(remaining < 0.005 ? 0 : remaining),
    });
  }

  if (balance < -0.005) {
    fail(409, `The wallet is short by ${money(-balance)} and there are not enough wallet payments to re-open. Nothing was changed.`);
  }
  // Lazy require: billingService pulls in walletService/bookingSettlement.
  const { checkAndFlagBookingOverdue } = require('./billingService');
  for (const [bookingId, t] of touchedBookings) {
    await recomputeBookingPaid(client, bookingId);
    await restoreLastPaymentDate(client, bookingId, t.stamps);
    // The draws may have cleared OVERDUE; owing again means overdue again.
    await checkAndFlagBookingOverdue(client, bookingId);
    if (t.loose && ctx.warnings) {
      ctx.warnings.push(`Booking ${t.code}: ${t.loose} wallet payment${t.loose === 1 ? ' was' : 's were'} matched to ${t.loose === 1 ? 'its ledger entry' : 'their ledger entries'} by amount and date order, because an earlier data fix re-wrote ${t.loose === 1 ? 'its record' : 'their records'} at a different time.`);
    }
  }
  if (regFeeReopened) await reopenRegistrationIfUncovered(client, clientId, ctx.effects || []);
  return reopened;
}

// The ledger row(s) behind one direct booking payment. Normally a single BOOKING_PAYMENT; a payment
// that covered an unpaid registration fee is a REGISTRATION_FEE row, alone or together with a
// BOOKING_PAYMENT row of the same instant that adds up to the payment.
async function findBookingPaymentRows(client, bpt, amount) {
  const rows = (await client.query(
    `SELECT transaction_id, amount, category::text AS category, created_at::text AS stamp,
            ABS(EXTRACT(EPOCH FROM (created_at - $3::timestamptz))) AS gap
     FROM transactions
     WHERE booking_id = $1 AND category::text IN ('BOOKING_PAYMENT', 'REGISTRATION_FEE') AND transaction_type = 'CREDIT'
       AND payment_method IS NOT DISTINCT FROM $2
     ORDER BY gap, category::text = 'REGISTRATION_FEE'
     FOR UPDATE`,
    [bpt.booking_id, bpt.payment_method, bpt.payment_date]
  )).rows.filter((r) => num(r.gap) <= 120);

  const same = (a, b) => Math.abs(a - b) < 0.005;
  const single = rows.find((r) => same(num(r.amount), amount));
  if (single) return [single];
  for (const fee of rows.filter((r) => r.category === 'REGISTRATION_FEE')) {
    const rest = rows.find((r) => r.category === 'BOOKING_PAYMENT' && r.stamp === fee.stamp && same(num(r.amount) + num(fee.amount), amount));
    if (rest) return [fee, rest];
  }
  return [];
}

const SPLIT_AMOUNT_NOTE = 'Part of this payment paid the registration fee, so its amount cannot be changed here. Delete it and record it again.';

// ─── Handlers ────────────────────────────────────────────────────────────────────────
// Each returns { details, total_amount, line_items, before, after, reopened, warnings }.

async function editBookingPayment(client, { receipt, changes, newTotal, actor, reason }) {
  const bptRes = await client.query('SELECT * FROM booking_payment_tracking WHERE booking_payment_id = $1 FOR UPDATE', [receipt.source_id]);
  const bpt = bptRes.rows[0];
  if (!bpt) fail(404, 'The booking payment behind this receipt no longer exists');
  if (bpt.status !== 'VERIFIED') fail(409, 'Only verified payments can be edited');
  if (bpt.payment_method === 'WALLET') fail(409, 'Wallet draw-downs are not payments and cannot be edited');

  const details = await resolveDetails(client, changes, bpt);
  const oldAmount = money(bpt.amount_received);
  const amount = newTotal ?? oldAmount;

  // The ledger row carries the same instant as the payment row (both stamped in one statement).
  const rows = await findBookingPaymentRows(client, bpt, oldAmount);
  if (rows.length === 0) fail(409, 'This payment\'s ledger entry could not be matched safely, so it cannot be edited.');
  const coversRegFee = rows.some((r) => r.category === 'REGISTRATION_FEE');
  if (coversRegFee && Math.abs(amount - oldAmount) > 0.005) fail(422, SPLIT_AMOUNT_NOTE);
  for (const r of rows) {
    if (await hasReleasedSurplus(client, r.transaction_id)) {
      fail(409, 'Part of this payment was moved to the client wallet when the booking ended, so it cannot be edited here.');
    }
  }

  await client.query(
    `UPDATE booking_payment_tracking
     SET amount_received = $2, payment_method = $3, bank_account_id = $4, cheque_number = $5,
         cheque_date = $6, reference_number = $7, slip_url = $8, notes = $9,
         payment_date = COALESCE($10::timestamptz, payment_date)
     WHERE booking_payment_id = $1`,
    [bpt.booking_payment_id, amount, details.payment_method, details.bank_account_id, details.cheque_number,
      details.cheque_date, details.reference_number, details.slip_url, details.notes_changed ? details.notes : bpt.notes,
      details.ledger_ts]
  );
  for (const r of rows) {
    await updateTx(client, r.transaction_id, coversRegFee ? txDetailFields(details) : { ...txDetailFields(details), amount }, actor, reason);
  }
  await recomputeBookingPaid(client, bpt.booking_id);

  const lineItems = (Array.isArray(receipt.line_items) ? receipt.line_items : []).map((li) => ({ ...li, amount }));
  return {
    details,
    total_amount: amount,
    line_items: lineItems.length ? lineItems : [{ label: 'Booking payment', description: '', amount }],
    before: { amount: oldAmount, payment_method: bpt.payment_method, reference_number: bpt.reference_number },
    after: { amount, payment_method: details.payment_method, reference_number: details.reference_number },
    reopened: [],
    warnings: [],
  };
}

async function editProductInvoicePayment(client, { receipt, changes, newTotal, actor, reason }) {
  const invRes = await client.query('SELECT * FROM invoices WHERE invoice_id = $1 FOR UPDATE', [receipt.source_id]);
  const invoice = invRes.rows[0];
  if (!invoice) fail(404, 'The invoice behind this receipt no longer exists');

  // A receipt points at the invoice, not at one instalment: find the instalment that has this
  // receipt's amount, nearest in time. Refuse rather than guess if two are indistinguishable.
  const cands = await client.query(
    `SELECT ip.*, ABS(EXTRACT(EPOCH FROM (COALESCE(t.created_at, ip.created_at) - $3::timestamptz))) AS gap
     FROM invoice_payments ip
     LEFT JOIN transactions t ON t.transaction_id = ip.transaction_id
     WHERE ip.invoice_id = $1 AND ABS(ip.amount - $2) < 0.005
     ORDER BY gap, ip.created_at
     FOR UPDATE OF ip`,
    [invoice.invoice_id, receipt.total_amount, receipt.payment_date]
  );
  if (cands.rows.length === 0) fail(409, 'The invoice instalment behind this receipt could not be found');
  if (cands.rows.length > 1 && Math.abs(num(cands.rows[0].gap) - num(cands.rows[1].gap)) < 2) {
    fail(409, 'This invoice has more than one identical instalment and this receipt cannot be matched to just one of them.');
  }
  const pay = cands.rows[0];
  if (!pay.transaction_id) fail(409, 'This instalment has no ledger entry and cannot be edited');

  const details = await resolveDetails(client, changes, {
    ...pay,
    cheque_date: pay.cheque_date,
    payment_date: receipt.payment_date,
    notes: pay.notes,
  });
  const oldAmount = money(pay.amount);
  const amount = newTotal ?? oldAmount;

  const othersRes = await client.query(
    'SELECT COALESCE(SUM(amount), 0) AS paid FROM invoice_payments WHERE invoice_id = $1 AND invoice_payment_id <> $2',
    [invoice.invoice_id, pay.invoice_payment_id]
  );
  const paidTotal = num(othersRes.rows[0].paid) + amount;
  if (paidTotal > num(invoice.amount) + 0.01) {
    fail(400, `That would overpay invoice ${invoice.invoice_code}: it is for ${money(invoice.amount)} and the other instalments already total ${money(num(othersRes.rows[0].paid))}.`);
  }

  await client.query(
    `UPDATE invoice_payments
     SET amount = $2, payment_method = $3, bank_account_id = $4, cheque_number = $5, cheque_date = $6,
         reference_number = $7, slip_url = $8, notes = $9
     WHERE invoice_payment_id = $1`,
    [pay.invoice_payment_id, amount, details.payment_method, details.bank_account_id, details.cheque_number,
      details.cheque_date, details.reference_number, details.slip_url, details.notes_changed ? details.notes : pay.notes]
  );
  await updateTx(client, pay.transaction_id, { ...txDetailFields(details), amount }, actor, reason);

  const warnings = [];
  const fullyPaid = paidTotal >= num(invoice.amount) - 0.01;
  if (fullyPaid && invoice.status !== 'PAID') {
    await client.query(
      `UPDATE invoices SET status = 'PAID', transaction_id = $2, paid_at = COALESCE($3::timestamptz, NOW()) WHERE invoice_id = $1`,
      [invoice.invoice_id, pay.transaction_id, details.ledger_ts]
    );
  } else if (!fullyPaid && invoice.status === 'PAID') {
    await client.query(
      `UPDATE invoices SET status = 'PENDING', transaction_id = NULL, paid_at = NULL WHERE invoice_id = $1`,
      [invoice.invoice_id]
    );
    warnings.push(`Invoice ${invoice.invoice_code} is no longer fully paid and is back to PENDING.`);
    const held = await client.query('SELECT COUNT(*)::int AS n FROM deposits WHERE collected_transaction_id = $1', [pay.transaction_id]);
    if (held.rows[0].n > 0) warnings.push('A deposit was recorded when this invoice was first paid. It was left as it is - review it if needed.');
  } else if (fullyPaid && details.ledger_ts) {
    await client.query('UPDATE invoices SET paid_at = $2 WHERE invoice_id = $1', [invoice.invoice_id, details.ledger_ts]);
  }

  const lineItems = (Array.isArray(receipt.line_items) ? receipt.line_items : []).map((li) => ({ ...li, amount }));
  return {
    details,
    total_amount: amount,
    line_items: lineItems.length ? lineItems : [{ label: 'Product Invoice', description: invoice.invoice_code, amount }],
    before: { amount: oldAmount, payment_method: pay.payment_method, reference_number: pay.reference_number },
    after: { amount, payment_method: details.payment_method, reference_number: details.reference_number },
    reopened: [],
    warnings,
  };
}

// A quotation payment's ledger rows are found by its exact timestamp. JS Dates drop microseconds,
// so match on payment_ts (the full-precision text), never on payment_date.
const QUOTE_PAYMENT_SQL = 'SELECT *, payment_date::text AS payment_ts FROM payment_tracking WHERE payment_id = $1 FOR UPDATE';

async function editQuotePayment(client, { receipt, changes, newTotal, actor, reason }) {
  if (newTotal !== null && Math.abs(newTotal - num(receipt.total_amount)) > 0.005) {
    fail(422, 'The amount of a quotation payment cannot be edited: one payment can be split across the registration fee, service charges, custom charges, product invoices and the wallet. You can still edit its method, bank, cheque, reference, date, notes and slip.');
  }
  const ptRes = await client.query(QUOTE_PAYMENT_SQL, [receipt.source_id]);
  const pt = ptRes.rows[0];
  if (!pt) fail(409, 'This receipt is not linked to a service-charge payment record, so it cannot be edited.');

  const details = await resolveDetails(client, changes, pt);

  // Everything this payment wrote to the ledger carries the payment's own timestamp, client,
  // method and reference (they are stamped together inside one database transaction).
  const txRes = await client.query(
    `SELECT transaction_id FROM transactions
     WHERE client_id = $1
       AND (payment_tracking_id = $2
            OR (created_at = $3::timestamptz
                AND payment_method IS NOT DISTINCT FROM $4
                AND COALESCE(NULLIF(reference_number, ''), '') = COALESCE(NULLIF($5::text, ''), '')
                AND category::text IN ('REGISTRATION_FEE', 'WALLET_TOPUP', 'BOOKING_PAYMENT', 'PRODUCT_SALE', 'RENTAL_PAYMENT')))
     FOR UPDATE`,
    [pt.client_id, pt.payment_id, pt.payment_ts, pt.payment_method, pt.reference_number]
  );
  const txIds = txRes.rows.map((r) => r.transaction_id);

  await client.query(
    `UPDATE payment_tracking
     SET payment_method = $2, bank_account_id = $3, cheque_number = $4, cheque_date = $5,
         reference_number = $6, slip_url = $7, notes = $8, payment_date = COALESCE($9::timestamptz, payment_date)
     WHERE payment_id = $1`,
    [pt.payment_id, details.payment_method, details.bank_account_id, details.cheque_number, details.cheque_date,
      details.reference_number, details.slip_url, details.notes_changed ? details.notes : pt.notes, details.ledger_ts]
  );
  for (const txId of txIds) await updateTx(client, txId, txDetailFields(details), actor, reason);

  if (txIds.length) {
    await client.query(
      `UPDATE invoice_payments
       SET payment_method = $2, bank_account_id = $3, cheque_number = $4, cheque_date = $5,
           reference_number = $6, slip_url = $7
       WHERE transaction_id = ANY($1::uuid[])`,
      [txIds, details.payment_method, details.bank_account_id, details.cheque_number, details.cheque_date,
        details.reference_number, details.slip_url]
    );
  }
  // An overflow that paid off an overdue booking is stored as a direct booking payment.
  await client.query(
    `UPDATE booking_payment_tracking
     SET payment_method = $2, bank_account_id = $3, cheque_number = $4, cheque_date = $5,
         reference_number = $6, slip_url = $7,
         payment_date = COALESCE($8::timestamptz, payment_date)
     WHERE client_id = $1 AND payment_method IS NOT DISTINCT FROM $9 AND payment_method <> 'WALLET'
       AND payment_date = $10::timestamptz AND reference_number IS NOT DISTINCT FROM $11`,
    [pt.client_id, details.payment_method, details.bank_account_id, details.cheque_number, details.cheque_date,
      details.reference_number, details.slip_url, details.ledger_ts, pt.payment_method, pt.payment_ts, pt.reference_number]
  );

  return {
    details,
    total_amount: money(receipt.total_amount),
    line_items: receipt.line_items,
    before: { payment_method: pt.payment_method, reference_number: pt.reference_number, notes: pt.notes },
    after: { payment_method: details.payment_method, reference_number: details.reference_number, notes: details.notes },
    reopened: [],
    warnings: [],
  };
}

// The Record Payment flow: a master record plus one allocation per bucket.
async function editClientPayment(client, { receipt, changes, newTotal, actor, reason }) {
  const recRes = await client.query('SELECT * FROM client_payment_records WHERE record_id = $1 FOR UPDATE', [receipt.source_id]);
  const record = recRes.rows[0];
  if (!record) fail(404, 'The payment record behind this receipt no longer exists');
  const clientId = record.client_id;

  const existing = (await client.query(
    'SELECT * FROM client_payment_allocations WHERE record_id = $1 ORDER BY created_at FOR UPDATE',
    [record.record_id]
  )).rows;
  const details = await resolveDetails(client, changes, record);
  await lockWallet(client, clientId);

  // Work out the desired allocations.
  let desired;
  if (changes.allocations !== undefined) {
    let raw = changes.allocations;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { fail(400, 'allocations must be valid JSON'); }
    }
    if (!Array.isArray(raw) || raw.length === 0) fail(400, 'At least one allocation is required');
    desired = raw.map((a) => ({
      allocation_id: a.allocation_id || null,
      type: a.type,
      amount: money(a.amount),
      booking_id: a.booking_id || null,
      description: String(a.description || '').trim(),
    }));
  } else if (newTotal !== null && Math.abs(newTotal - num(record.total_amount)) > 0.005) {
    if (existing.length !== 1) fail(400, 'This payment is split across several allocations - send the new allocations with the new total.');
    const a = existing[0];
    desired = [{ allocation_id: a.allocation_id, type: a.allocation_type, amount: newTotal, booking_id: a.booking_id, description: a.description || '' }];
  } else {
    desired = existing.map((a) => ({
      allocation_id: a.allocation_id, type: a.allocation_type, amount: money(a.amount),
      booking_id: a.booking_id, description: a.description || '',
    }));
  }

  const total = money(desired.reduce((s, a) => s + a.amount, 0));
  if (newTotal !== null && Math.abs(newTotal - total) > 0.01) {
    fail(400, `Allocation total (${total}) must equal total_amount (${newTotal})`);
  }
  if (total <= 0) fail(400, 'total_amount must be greater than 0');

  for (const a of desired) {
    if (!['BOOKING', 'NEW_BOOKING', 'WALLET', 'OTHER'].includes(a.type)) fail(400, `Invalid allocation type: ${a.type}`);
    if (!(a.amount > 0)) fail(400, 'Each allocation must have a positive amount');
    if (a.type === 'BOOKING' && !a.booking_id) fail(400, 'booking_id is required for BOOKING allocations');
    if (a.type === 'OTHER' && !a.description) fail(400, 'description is required for OTHER allocations');
    if (a.type === 'NEW_BOOKING' && !a.allocation_id) fail(400, 'A new booking cannot be created while editing a payment');
  }

  // Pair desired with existing: same id + same type + same booking = an in-place update,
  // anything else = remove the old bucket and add a new one.
  const byId = new Map(existing.map((a) => [a.allocation_id, a]));
  const updates = [];
  const adds = [];
  const keptIds = new Set();
  for (const d of desired) {
    const old = d.allocation_id ? byId.get(d.allocation_id) : null;
    if (d.allocation_id && !old) fail(400, 'An allocation in the request does not belong to this payment');
    const sameBucket = old && old.allocation_type === d.type && (old.booking_id || null) === (d.booking_id || null);
    if (sameBucket && !keptIds.has(old.allocation_id)) {
      updates.push({ old, d });
      keptIds.add(old.allocation_id);
    } else {
      adds.push(d);
    }
  }
  const removals = existing.filter((a) => !keptIds.has(a.allocation_id));

  const before = {
    total_amount: money(record.total_amount),
    payment_method: record.payment_method,
    reference_number: record.reference_number,
    allocations: existing.map((a) => ({ type: a.allocation_type, amount: money(a.amount), booking_id: a.booking_id, description: a.description })),
  };

  // 1. Removals
  for (const a of removals) {
    if (a.allocation_type === 'NEW_BOOKING') fail(409, 'The allocation that created a new booking cannot be removed');
    if (a.allocation_type !== 'OTHER') {
      await adjustWallet(client, clientId, -num(a.amount));
      await adjustEarmark(client, a.booking_id, -num(a.amount));
    }
    await client.query('DELETE FROM client_payment_allocations WHERE allocation_id = $1', [a.allocation_id]);
    if (a.transaction_id) await client.query('DELETE FROM transactions WHERE transaction_id = $1', [a.transaction_id]);
  }

  // 2. In-place updates
  const txFields = txDetailFields(details);
  for (const { old, d } of updates) {
    const delta = d.amount - num(old.amount);
    if (old.allocation_type !== 'OTHER' && Math.abs(delta) > 0.005) {
      await adjustWallet(client, clientId, delta);
      await adjustEarmark(client, old.booking_id, delta);
    }
    if (old.transaction_id) {
      const fields = { ...txFields, amount: d.amount };
      if (old.allocation_type === 'OTHER') {
        fields.custom_category_label = d.description;
        if (!details.notes_changed) fields.notes = d.description;
      }
      await updateTx(client, old.transaction_id, fields, actor, reason);
    }
    await client.query(
      'UPDATE client_payment_allocations SET amount = $2, description = $3 WHERE allocation_id = $1',
      [old.allocation_id, d.amount, old.allocation_type === 'OTHER' ? d.description : old.description]
    );
  }

  // 3. Additions - same ledger shape as the Record Payment flow.
  const addTs = details.ledger_ts || (localDay(record.payment_date) < localDay(new Date()) ? new Date(localDay(record.payment_date)) : null);
  for (const d of adds) {
    if (d.type === 'OTHER') {
      const tx = await client.query(
        `INSERT INTO transactions (
           client_id, category, custom_category_label, transaction_type, amount,
           payment_method, bank_account_id, cheque_number, cheque_date,
           reference_number, receipt_url, notes, status, verified_by, created_at
         ) VALUES ($1,'OTHER_INCOME',$2,'CREDIT',$3,$4,$5,$6,$7,$8,$9,$10,'COMPLETED',$11,
                   COALESCE($12::timestamptz, CURRENT_TIMESTAMP))
         RETURNING transaction_id`,
        [clientId, d.description, d.amount, details.payment_method, details.bank_account_id,
          details.cheque_number, details.cheque_date, details.reference_number, details.slip_url,
          details.notes || d.description, actor.user_id, addTs]
      );
      await client.query(
        `INSERT INTO client_payment_allocations (record_id, allocation_type, amount, transaction_id, description)
         VALUES ($1,'OTHER',$2,$3,$4)`,
        [record.record_id, d.amount, tx.rows[0].transaction_id, d.description]
      );
      continue;
    }
    if (d.type === 'NEW_BOOKING') fail(400, 'A new booking cannot be created while editing a payment');
    if (d.type === 'BOOKING') {
      const b = await client.query('SELECT client_id, status FROM bookings WHERE booking_id = $1', [d.booking_id]);
      if (b.rows.length === 0) fail(404, `Booking ${d.booking_id} not found`);
      if (b.rows[0].client_id !== clientId) fail(403, `Booking ${d.booking_id} does not belong to this client`);
      if (!['ACTIVE', 'OVERDUE'].includes(b.rows[0].status)) fail(400, `Booking ${d.booking_id} must be ACTIVE or OVERDUE (current status: ${b.rows[0].status})`);
    }
    const transaction_id = await creditClientWallet(client, {
      client_id: clientId,
      earmark_booking_id: d.type === 'BOOKING' ? d.booking_id : null,
      amount: d.amount,
      payment_method: details.payment_method,
      bank_account_id: details.bank_account_id,
      cheque_number: details.cheque_number,
      cheque_date: details.cheque_date,
      reference_number: details.reference_number,
      receipt_url: details.slip_url,
      notes: details.notes || (d.type === 'BOOKING' ? `Payment toward booking ${d.booking_id} credited to wallet` : null),
      verified_by: actor.user_id,
      created_at: addTs,
    });
    await client.query(
      `INSERT INTO client_payment_allocations (record_id, allocation_type, amount, booking_id, transaction_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [record.record_id, d.type, d.amount, d.type === 'BOOKING' ? d.booking_id : null, transaction_id]
    );
  }

  // 4. Reduced credits that were already spent: re-open the latest wallet draw-downs.
  const reopened = await restoreWalletFloor(client, clientId);

  // 5. The master record
  await client.query(
    `UPDATE client_payment_records
     SET total_amount = $2, payment_method = $3, bank_account_id = $4, cheque_number = $5, cheque_date = $6,
         reference_number = $7, slip_url = $8, notes = $9, payment_date = $10::date
     WHERE record_id = $1`,
    [record.record_id, total, details.payment_method, details.bank_account_id, details.cheque_number,
      details.cheque_date, details.reference_number, details.slip_url,
      details.notes_changed ? details.notes : record.notes, details.payment_date]
  );

  // Receipt lines, rebuilt from the final allocations (same wording as the original receipt).
  const finalAllocs = (await client.query(
    'SELECT * FROM client_payment_allocations WHERE record_id = $1 ORDER BY created_at', [record.record_id]
  )).rows;
  const lineItems = [];
  for (const a of finalAllocs) {
    const amt = money(a.amount);
    if (a.allocation_type === 'WALLET') {
      lineItems.push({ label: 'Wallet Top-up', description: 'Credited to client wallet balance', amount: amt });
    } else if (a.allocation_type === 'OTHER') {
      lineItems.push({ label: a.description, description: 'Not linked to a booking or quotation', amount: amt });
    } else {
      const info = await client.query(
        `SELECT b.booking_code, b.service_type, NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name
         FROM bookings b LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
         WHERE b.booking_id = $1`,
        [a.booking_id]
      );
      const row = info.rows[0] || {};
      const parts = [];
      if (row.patient_name) parts.push(`Patient: ${row.patient_name}`);
      if (row.service_type) parts.push(String(row.service_type).replace(/_/g, ' '));
      lineItems.push({
        label: `${a.allocation_type === 'NEW_BOOKING' ? 'New Booking' : 'Booking'} ${row.booking_code || ''}`.trim(),
        description: parts.join(' · '),
        amount: amt,
      });
    }
  }

  return {
    details,
    total_amount: total,
    line_items: lineItems,
    before,
    after: {
      total_amount: total,
      payment_method: details.payment_method,
      reference_number: details.reference_number,
      allocations: finalAllocs.map((a) => ({ type: a.allocation_type, amount: money(a.amount), booking_id: a.booking_id, description: a.description })),
    },
    reopened,
    warnings: [],
  };
}

const HANDLERS = {
  CLIENT_PAYMENT: editClientPayment,
  BOOKING_PAYMENT: editBookingPayment,
  PRODUCT_INVOICE: editProductInvoicePayment,
  QUOTE_PAYMENT: editQuotePayment,
};

// ─── Entry point ─────────────────────────────────────────────────────────────────────
// changes: { total_amount, payment_method, bank_account_id, cheque_number, cheque_date,
//            reference_number, payment_date, notes, slip_url, allocations } - all optional.
// actor:   { user_id, name, role }
async function editReceiptPayment({ receipt_id, changes = {}, reason, actor }) {
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3) fail(400, 'A reason for the edit is required');

  let newTotal = null;
  if (changes.total_amount !== undefined && changes.total_amount !== '') {
    newTotal = money(changes.total_amount);
    if (!(newTotal > 0)) fail(400, 'total_amount must be greater than 0');
  }

  const client = await db.pool.connect();
  let newReceipt;
  let result;
  try {
    await client.query('BEGIN');

    const recRes = await client.query('SELECT * FROM payment_receipts WHERE receipt_id = $1 FOR UPDATE', [receipt_id]);
    const receipt = recRes.rows[0];
    if (!receipt) fail(404, 'Receipt not found');
    if (receipt.voided_at) fail(409, 'This receipt has already been voided and replaced. Edit the current receipt instead.');
    const handler = HANDLERS[receipt.source_type];
    if (!handler) fail(422, `Payments of type ${receipt.source_type} cannot be edited from here`);

    result = await handler(client, { receipt, changes, newTotal, actor, reason: cleanReason });
    const { details } = result;

    // Void the old receipt and issue its replacement (same payment, corrected figures).
    const ins = await client.query(
      `INSERT INTO payment_receipts
         (client_id, source_type, source_id, total_amount, payment_method, payment_date,
          reference_number, cheque_number, bank_account_id, received_from, line_items,
          generated_by, replaces_receipt_id, register_session_id, register_cashier_id)
       VALUES ($1,$2,$3,$4,$5,COALESCE($6::timestamptz, $7::timestamptz),$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16)
       RETURNING *`,
      [receipt.client_id, receipt.source_type, receipt.source_id, result.total_amount,
        details.payment_method, details.ledger_ts, receipt.payment_date, details.reference_number,
        details.cheque_number, details.bank_account_id, receipt.received_from,
        JSON.stringify(result.line_items || []), actor.user_id, receipt.receipt_id,
        receipt.register_session_id || null, receipt.register_cashier_id || null]
    );
    newReceipt = ins.rows[0];
    await client.query(
      `UPDATE payment_receipts
       SET voided_at = NOW(), voided_by = $2, void_reason = $3, replaced_by_receipt_id = $4
       WHERE receipt_id = $1`,
      [receipt.receipt_id, actor.user_id, cleanReason, newReceipt.receipt_id]
    );

    await client.query(
      `INSERT INTO payment_edit_log
         (client_id, source_type, source_id, old_receipt_id, new_receipt_id, reason,
          before_state, after_state, reopened, edited_by, edited_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11)`,
      [receipt.client_id, receipt.source_type, receipt.source_id, receipt.receipt_id, newReceipt.receipt_id,
        cleanReason, JSON.stringify(result.before || {}), JSON.stringify(result.after || {}),
        JSON.stringify(result.reopened || []), actor.user_id, actor.name]
    );

    await client.query('COMMIT');
    result.old_receipt = receipt;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // The PDF is rendered after commit: a rendering failure must not undo the edit. A receipt
  // without a PDF is regenerated on demand the next time it is sent (see sendReceiptWhatsApp).
  try {
    newReceipt.pdf_url = await generateReceiptPdf(newReceipt);
  } catch (err) {
    console.error(`[PaymentEdit] PDF generation failed for ${newReceipt.receipt_code}:`, err.message);
  }

  return {
    old_receipt: result.old_receipt,
    new_receipt: newReceipt,
    reopened: result.reopened,
    warnings: result.warnings,
    before: result.before,
    after: result.after,
  };
}

// ─── Void ────────────────────────────────────────────────────────────────────────────
// Cancels a payment that should never have been taken (frontdesk "void entry"). Only the
// Record Payment flow (CLIENT_PAYMENT) is supported: every allocation there is either a
// wallet credit (optionally earmarked to a booking) or a plain income row, so the reversal
// is exactly the "remove allocation" step of editClientPayment, applied to all of them.
// Quotation, invoice and booking payments fan out into too many side effects (invoices
// flipping paid, deposits, registration-fee splits) to reverse blindly - those are edited
// or reversed by a manager instead.
//
// Like an edit it runs in one DB transaction, re-opens wallet draw-downs if the credit was
// already spent (restoreWalletFloor), voids the receipt (kept, with the reason - no
// replacement is issued) and writes a payment_edit_log row. The payment record itself is
// deleted, so nothing about the voided payment can leak into the client's payment history.
async function voidReceiptPayment({ receipt_id, reason, actor }) {
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3) fail(400, 'A reason for voiding is required');

  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    const recRes = await client.query('SELECT * FROM payment_receipts WHERE receipt_id = $1 FOR UPDATE', [receipt_id]);
    const receipt = recRes.rows[0];
    if (!receipt) fail(404, 'Receipt not found');
    if (receipt.voided_at) fail(409, 'This receipt has already been voided');
    if (receipt.source_type !== 'CLIENT_PAYMENT') {
      fail(422, 'Only wallet/booking-advance payments can be voided at the desk. Quotation, invoice and booking payments must be reversed by a manager.');
    }

    const record = (await client.query('SELECT * FROM client_payment_records WHERE record_id = $1 FOR UPDATE', [receipt.source_id])).rows[0];
    if (!record) fail(404, 'The payment record behind this receipt no longer exists');
    const clientId = record.client_id;

    const existing = (await client.query(
      'SELECT * FROM client_payment_allocations WHERE record_id = $1 ORDER BY created_at FOR UPDATE',
      [record.record_id]
    )).rows;
    if (existing.some((a) => a.allocation_type === 'NEW_BOOKING')) {
      fail(409, 'This payment created a new booking, so it cannot be voided at the desk. A manager must cancel the booking first.');
    }
    await lockWallet(client, clientId);

    const before = {
      total_amount: money(record.total_amount),
      payment_method: record.payment_method,
      reference_number: record.reference_number,
      allocations: existing.map((a) => ({ type: a.allocation_type, amount: money(a.amount), booking_id: a.booking_id, description: a.description })),
    };

    for (const a of existing) {
      if (a.allocation_type !== 'OTHER') {
        await adjustWallet(client, clientId, -num(a.amount));
        await adjustEarmark(client, a.booking_id, -num(a.amount));
      }
      await client.query('DELETE FROM client_payment_allocations WHERE allocation_id = $1', [a.allocation_id]);
      if (a.transaction_id) await client.query('DELETE FROM transactions WHERE transaction_id = $1', [a.transaction_id]);
    }

    const reopened = await restoreWalletFloor(client, clientId);
    await client.query('DELETE FROM client_payment_records WHERE record_id = $1', [record.record_id]);

    await client.query(
      `UPDATE payment_receipts
       SET voided_at = NOW(), voided_by = $2, void_reason = $3
       WHERE receipt_id = $1`,
      [receipt.receipt_id, actor.user_id, cleanReason]
    );
    await client.query(
      `INSERT INTO payment_edit_log
         (client_id, source_type, source_id, old_receipt_id, new_receipt_id, reason,
          before_state, after_state, reopened, edited_by, edited_by_name)
       VALUES ($1,$2,$3,$4,NULL,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9,$10)`,
      [receipt.client_id, receipt.source_type, receipt.source_id, receipt.receipt_id, cleanReason,
        JSON.stringify(before), JSON.stringify({ voided: true }), JSON.stringify(reopened),
        actor.user_id, actor.name]
    );

    await client.query('COMMIT');
    return { receipt, reopened, before };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ─── Delete (super admin) ────────────────────────────────────────────────────────────
// Permanently removes a recorded payment and everything it did, then deletes its receipt(s)
// (the current one and every voided predecessor from earlier edits). Unlike a desk void the
// receipt rows are NOT kept; a payment_edit_log row (with the reason and the full before
// state) is the audit trail, plus the activity log written by the controller.
//
// Everything runs in ONE database transaction. Per source type it reverses:
//   CLIENT_PAYMENT  - each allocation: wallet credit/earmark taken back, ledger row deleted,
//                     the payment record deleted.
//   BOOKING_PAYMENT - the booking_payment_tracking row + its ledger row; booking amount_paid
//                     and per-day paid amounts recomputed.
//   PRODUCT_INVOICE - the invoice instalment + ledger row (+ the booking-side payment row for
//                     a booking-linked invoice); invoice back to PENDING if no longer fully
//                     paid; a deposit collected by it is released.
//   QUOTE_PAYMENT   - payment_tracking row, REGISTRATION_FEE credit (client registration status
//                     re-opened if it is no longer covered), WALLET_TOPUP credits (wallet
//                     balance + earmark taken back), product/rental invoice instalments, an
//                     overpayment applied to a booking, and per-charge allocations.
// If wallet credit that was already spent on invoices is taken back, the newest wallet
// draw-downs are re-opened (restoreWalletFloor) - or the delete is refused with a 409.
// Anything that cannot be matched to exactly one ledger row is refused, never guessed.
//
// dryRun: performs every step, collects what happened, then ROLLS BACK - used by the
// confirmation dialog to show exactly what will be reversed.
const RECEIPT_CHAIN_SQL = `
  WITH RECURSIVE chain AS (
    SELECT receipt_id, replaces_receipt_id, receipt_code, pdf_url FROM payment_receipts WHERE receipt_id = $1
    UNION
    SELECT r.receipt_id, r.replaces_receipt_id, r.receipt_code, r.pdf_url
    FROM payment_receipts r JOIN chain c ON r.receipt_id = c.replaces_receipt_id
  )
  SELECT * FROM chain`;

// Removes one invoice_payments instalment (and its ledger row) and puts the invoice back in step.
async function removeInvoiceInstalment(client, ip, effects, warnings, opts = {}) {
  const invoice = (await client.query('SELECT * FROM invoices WHERE invoice_id = $1 FOR UPDATE', [ip.invoice_id])).rows[0];
  if (!invoice) fail(409, 'An invoice paid by this payment no longer exists');
  const txId = ip.transaction_id;
  const txRow = txId ? (await client.query('SELECT created_at FROM transactions WHERE transaction_id = $1', [txId])).rows[0] : null;

  const others = (await client.query(
    `SELECT invoice_payment_id, transaction_id, amount FROM invoice_payments
     WHERE invoice_id = $1 AND invoice_payment_id <> $2 ORDER BY created_at`,
    [ip.invoice_id, ip.invoice_payment_id]
  )).rows;
  const paidAfter = others.reduce((s, o) => s + num(o.amount), 0);

  // A deposit collected by this instalment goes with it - unless it was already refunded or
  // forfeited (that money has moved on), or another instalment can carry it.
  if (txId) {
    const deps = (await client.query('SELECT deposit_id, status FROM deposits WHERE collected_transaction_id = $1 FOR UPDATE', [txId])).rows;
    if (deps.some((d) => String(d.status) !== 'HELD')) {
      fail(409, `Invoice ${invoice.invoice_code}: a deposit collected with this payment was already refunded or forfeited, so the payment cannot be deleted.`);
    }
    const carrier = others.find((o) => o.transaction_id);
    for (const d of deps) {
      if (carrier) {
        await client.query('UPDATE deposits SET collected_transaction_id = $2 WHERE deposit_id = $1', [d.deposit_id, carrier.transaction_id]);
      } else {
        await client.query('DELETE FROM deposits WHERE deposit_id = $1', [d.deposit_id]);
        effects.push(`Deposit held for invoice ${invoice.invoice_code} removed`);
      }
    }
  }

  const fullyPaidAfter = paidAfter >= num(invoice.amount) - 0.01;
  if (invoice.status === 'PAID' && !fullyPaidAfter) {
    await client.query(
      `UPDATE invoices SET status = 'PENDING', transaction_id = NULL, paid_at = NULL, pdf_url = NULL WHERE invoice_id = $1`,
      [invoice.invoice_id]
    );
    effects.push(`Invoice ${invoice.invoice_code} is unpaid again (PENDING)`);
  } else if (invoice.transaction_id && invoice.transaction_id === txId) {
    const carrier = others.find((o) => o.transaction_id);
    await client.query('UPDATE invoices SET transaction_id = $2 WHERE invoice_id = $1', [invoice.invoice_id, carrier?.transaction_id || null]);
  }

  // An invoice raised for a booking also wrote a booking-side payment row.
  if (invoice.booking_id && !opts.skipBooking) {
    const bpt = (await client.query(
      `SELECT booking_payment_id,
              ABS(EXTRACT(EPOCH FROM (payment_date - $5::timestamptz))) AS gap
       FROM booking_payment_tracking
       WHERE booking_id = $1 AND client_id = $2 AND status = 'VERIFIED' AND payment_method <> 'WALLET'
         AND ABS(amount_received - $3) < 0.005 AND notes IS NOT DISTINCT FROM $4
       ORDER BY gap LIMIT 1 FOR UPDATE`,
      [invoice.booking_id, invoice.client_id, ip.amount, ip.notes, txRow?.created_at || new Date()]
    )).rows[0];
    if (bpt && num(bpt.gap) <= 120) {
      const linked = await client.query('SELECT 1 FROM client_payment_allocations WHERE booking_payment_id = $1 LIMIT 1', [bpt.booking_payment_id]);
      if (linked.rows.length) fail(409, `Invoice ${invoice.invoice_code}: its booking payment is also linked to a recorded client payment, so it cannot be deleted here.`);
      await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [bpt.booking_payment_id]);
      await recomputeBookingPaid(client, invoice.booking_id);
      effects.push(`Booking payment for invoice ${invoice.invoice_code} reversed (booking paid total recomputed)`);
    } else {
      warnings.push(`Invoice ${invoice.invoice_code} is linked to a booking but its booking-side payment row could not be matched - review the booking's payments.`);
    }
  }

  await client.query('DELETE FROM invoice_payments WHERE invoice_payment_id = $1', [ip.invoice_payment_id]);
  if (txId) await client.query('DELETE FROM transactions WHERE transaction_id = $1', [txId]);
  effects.push(`Invoice ${invoice.invoice_code}: instalment of ${money(ip.amount)} removed from the ledger`);
}

async function deleteClientPayment(client, { receipt, effects, warnings }) {
  const record = (await client.query('SELECT * FROM client_payment_records WHERE record_id = $1 FOR UPDATE', [receipt.source_id])).rows[0];
  if (!record) fail(404, 'The payment record behind this receipt no longer exists');
  const clientId = record.client_id;
  const existing = (await client.query(
    'SELECT * FROM client_payment_allocations WHERE record_id = $1 ORDER BY created_at FOR UPDATE', [record.record_id]
  )).rows;
  if (existing.some((a) => a.allocation_type === 'NEW_BOOKING')) {
    fail(409, 'This payment created a new booking. Cancel or delete that booking first, then delete the payment.');
  }
  await lockWallet(client, clientId);
  const before = {
    total_amount: money(record.total_amount), payment_method: record.payment_method, reference_number: record.reference_number,
    allocations: existing.map((a) => ({ type: a.allocation_type, amount: money(a.amount), booking_id: a.booking_id, description: a.description })),
  };
  for (const a of existing) {
    if (a.allocation_type !== 'OTHER') {
      await adjustWallet(client, clientId, -num(a.amount));
      await adjustEarmark(client, a.booking_id, -num(a.amount));
      effects.push(`Wallet credit of ${money(a.amount)} taken back${a.booking_id ? ' (and its booking earmark released)' : ''}`);
    } else {
      effects.push(`Income entry "${a.description}" of ${money(a.amount)} removed from the ledger`);
    }
    await client.query('DELETE FROM client_payment_allocations WHERE allocation_id = $1', [a.allocation_id]);
    if (a.transaction_id) await client.query('DELETE FROM transactions WHERE transaction_id = $1', [a.transaction_id]);
  }
  const reopened = await restoreWalletFloor(client, clientId, { effects, warnings });
  await client.query('DELETE FROM client_payment_records WHERE record_id = $1', [record.record_id]);
  effects.push('Payment record deleted');
  return { before, reopened, clientId };
}

async function deleteBookingPayment(client, { receipt, effects }) {
  const bpt = (await client.query('SELECT * FROM booking_payment_tracking WHERE booking_payment_id = $1 FOR UPDATE', [receipt.source_id])).rows[0];
  if (!bpt) fail(404, 'The booking payment behind this receipt no longer exists');
  if (bpt.payment_method === 'WALLET') fail(409, 'Wallet draw-downs are not payments and cannot be deleted');
  const linked = await client.query('SELECT 1 FROM client_payment_allocations WHERE booking_payment_id = $1 LIMIT 1', [bpt.booking_payment_id]);
  if (linked.rows.length) fail(409, 'This booking payment is part of a recorded client payment. Delete that client payment instead.');

  const oldAmount = money(bpt.amount_received);
  const rows = await findBookingPaymentRows(client, bpt, oldAmount);
  if (rows.length === 0) fail(409, 'This payment\'s ledger entry could not be matched safely, so it cannot be deleted.');
  for (const r of rows) {
    if (await hasReleasedSurplus(client, r.transaction_id)) {
      fail(409, 'Part of this payment was moved to the client wallet when the booking ended, so it cannot be deleted here.');
    }
  }
  await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [bpt.booking_payment_id]);
  for (const r of rows) await client.query('DELETE FROM transactions WHERE transaction_id = $1', [r.transaction_id]);
  if (rows.some((r) => r.category === 'REGISTRATION_FEE')) await reopenRegistrationIfUncovered(client, bpt.client_id, effects);
  await recomputeBookingPaid(client, bpt.booking_id);
  effects.push(`Booking payment of ${oldAmount} removed from the ledger; the booking's paid total and daily paid amounts were recomputed`);
  return {
    before: { amount: oldAmount, payment_method: bpt.payment_method, reference_number: bpt.reference_number, booking_id: bpt.booking_id },
    reopened: [], clientId: bpt.client_id,
  };
}

async function deleteProductInvoicePayment(client, { receipt, effects, warnings }) {
  const cands = (await client.query(
    `SELECT ip.*, ABS(EXTRACT(EPOCH FROM (COALESCE(t.created_at, ip.created_at) - $3::timestamptz))) AS gap
     FROM invoice_payments ip LEFT JOIN transactions t ON t.transaction_id = ip.transaction_id
     WHERE ip.invoice_id = $1 AND ABS(ip.amount - $2) < 0.005
     ORDER BY gap, ip.created_at FOR UPDATE OF ip`,
    [receipt.source_id, receipt.total_amount, receipt.payment_date]
  )).rows;
  if (cands.length === 0) fail(409, 'The invoice instalment behind this receipt could not be found');
  if (cands.length > 1 && Math.abs(num(cands[0].gap) - num(cands[1].gap)) < 2) {
    fail(409, 'This invoice has more than one identical instalment and this receipt cannot be matched to just one of them.');
  }
  const ip = cands[0];
  await removeInvoiceInstalment(client, ip, effects, warnings);
  return {
    before: { amount: money(ip.amount), payment_method: ip.payment_method, reference_number: ip.reference_number, invoice_id: ip.invoice_id },
    reopened: [], clientId: receipt.client_id,
  };
}

async function deleteQuotePayment(client, { receipt, effects, warnings }) {
  const clientId = receipt.client_id;
  const items = Array.isArray(receipt.line_items) ? receipt.line_items : [];
  const pt = (await client.query(QUOTE_PAYMENT_SQL, [receipt.source_id])).rows[0] || null;
  await lockWallet(client, clientId);

  let instalments = [];
  let txRows = [];
  let before;

  if (pt) {
    // Everything this payment wrote to the ledger (same match the edit engine uses).
    txRows = (await client.query(
      `SELECT transaction_id, category::text AS category, transaction_type, amount, payment_method,
              booking_id, earmarked_booking_id
       FROM transactions
       WHERE client_id = $1
         AND (payment_tracking_id = $2
              OR (created_at = $3::timestamptz
                  AND payment_method IS NOT DISTINCT FROM $4
                  AND COALESCE(NULLIF(reference_number, ''), '') = COALESCE(NULLIF($5::text, ''), '')
                  AND category::text IN ('REGISTRATION_FEE', 'WALLET_TOPUP', 'BOOKING_PAYMENT', 'PRODUCT_SALE', 'RENTAL_PAYMENT')))
       FOR UPDATE`,
      [clientId, pt.payment_id, pt.payment_ts, pt.payment_method, pt.reference_number]
    )).rows;
    before = { amount_received: money(pt.amount_received), payment_method: pt.payment_method, reference_number: pt.reference_number, quote_id: pt.quote_id };
  } else {
    // A payment that only paid product/rental invoices has no payment_tracking row (the receipt
    // points at the quotation). Resolve it from the receipt's own lines; anything else is refused.
    const lines = items.filter((li) => li.label === 'Products & Rentals');
    if (lines.length === 0 || lines.length !== items.length) {
      fail(409, 'This quotation payment is not linked to a payment record and includes more than product/rental invoices, so it cannot be deleted safely.');
    }
    for (const li of lines) {
      const ip = (await client.query(
        `SELECT ip.*, ABS(EXTRACT(EPOCH FROM (ip.created_at - $3::timestamptz))) AS gap
         FROM invoice_payments ip JOIN invoices i ON i.invoice_id = ip.invoice_id
         WHERE i.invoice_code = $1 AND i.client_id = $4 AND ABS(ip.amount - $2) < 0.005
         ORDER BY gap LIMIT 1 FOR UPDATE OF ip`,
        [li.description, li.amount, receipt.created_at, clientId]
      )).rows[0];
      if (!ip || num(ip.gap) > 600) fail(409, `The instalment for invoice ${li.description} could not be matched safely, so this payment cannot be deleted.`);
      instalments.push(ip);
    }
    before = { amount_received: money(receipt.total_amount), invoices: lines.map((l) => l.description) };
  }

  if (pt) {
    // Guard against the time-based match picking up another payment's rows: what we are about to
    // reverse must add up to exactly what this receipt says was received.
    const cashRows = txRows.filter((t) => t.transaction_type === 'CREDIT' && t.payment_method !== 'WALLET');
    const sum = money(cashRows.reduce((s, t) => s + num(t.amount), 0));
    if (Math.abs(sum - money(receipt.total_amount)) > 0.01) {
      fail(409, `The ledger entries found for this payment total ${sum}, not the receipt's ${money(receipt.total_amount)}, so it cannot be matched safely. Nothing was changed.`);
    }
  }

  let regFeeRemoved = false;
  for (const t of txRows) {
    if (t.transaction_type !== 'CREDIT') continue;
    if (t.category === 'REGISTRATION_FEE') {
      await client.query('DELETE FROM transactions WHERE transaction_id = $1', [t.transaction_id]);
      regFeeRemoved = true;
      effects.push(`Registration fee payment of ${money(t.amount)} removed from the ledger`);
      // An overpayment applied to a booking's unpaid fee also has a payment row there.
      const b = t.booking_id && t.payment_method !== 'WALLET' ? (await client.query(
        `SELECT booking_payment_id FROM booking_payment_tracking
         WHERE booking_id = $1 AND client_id = $2 AND status = 'VERIFIED' AND payment_method <> 'WALLET'
           AND payment_tracking_id IS NULL AND ABS(amount_received - $3) < 0.005 AND payment_date = $4::timestamptz
         LIMIT 1 FOR UPDATE`,
        [t.booking_id, clientId, t.amount, pt.payment_ts]
      )).rows[0] : null;
      if (b) {
        await client.query('DELETE FROM client_payment_allocations WHERE booking_payment_id = $1', [b.booking_payment_id]);
        await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [b.booking_payment_id]);
        await recomputeBookingPaid(client, t.booking_id);
      }
    } else if (t.category === 'WALLET_TOPUP') {
      await adjustWallet(client, clientId, -num(t.amount));
      await adjustEarmark(client, t.earmarked_booking_id, -num(t.amount));
      await client.query('DELETE FROM transactions WHERE transaction_id = $1', [t.transaction_id]);
      effects.push(`Wallet credit of ${money(t.amount)} taken back${t.earmarked_booking_id ? ' (and its booking earmark released)' : ''}`);
    } else if (t.category === 'BOOKING_PAYMENT') {
      // Overpayment applied straight to an overdue booking.
      const b = (await client.query(
        `SELECT booking_payment_id FROM booking_payment_tracking
         WHERE booking_id = $1 AND client_id = $2 AND status = 'VERIFIED' AND payment_method <> 'WALLET'
           AND ABS(amount_received - $3) < 0.005 AND payment_date = $4::timestamptz
         LIMIT 1 FOR UPDATE`,
        [t.booking_id, clientId, t.amount, pt.payment_ts]
      )).rows[0];
      if (b) {
        await client.query('DELETE FROM client_payment_allocations WHERE booking_payment_id = $1', [b.booking_payment_id]);
        await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [b.booking_payment_id]);
      }
      await client.query('DELETE FROM transactions WHERE transaction_id = $1', [t.transaction_id]);
      await recomputeBookingPaid(client, t.booking_id);
      effects.push(`Payment of ${money(t.amount)} applied to an overdue booking reversed`);
    } else if (t.category === 'PRODUCT_SALE' || t.category === 'RENTAL_PAYMENT') {
      const ip = (await client.query('SELECT * FROM invoice_payments WHERE transaction_id = $1 FOR UPDATE', [t.transaction_id])).rows[0];
      if (!ip) fail(409, 'A product/rental ledger entry of this payment has no invoice instalment, so it cannot be deleted safely.');
      instalments.push(ip);
    }
  }
  for (const ip of instalments) await removeInvoiceInstalment(client, ip, effects, warnings);

  // Registration fee no longer covered -> re-open it.
  if (regFeeRemoved) await reopenRegistrationIfUncovered(client, clientId, effects);

  const reopened = await restoreWalletFloor(client, clientId, { effects, warnings });

  if (pt) {
    // Any booking-side rows still pointing at the payment, then the payment itself
    // (quote_line_item_payments go with it).
    const left = (await client.query('SELECT booking_payment_id, booking_id FROM booking_payment_tracking WHERE payment_tracking_id = $1', [pt.payment_id])).rows;
    for (const b of left) {
      await client.query('DELETE FROM client_payment_allocations WHERE booking_payment_id = $1', [b.booking_payment_id]);
      await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [b.booking_payment_id]);
      await recomputeBookingPaid(client, b.booking_id);
    }
    await client.query('DELETE FROM payment_tracking WHERE payment_id = $1', [pt.payment_id]);
    effects.push('Quotation payment record deleted (its per-charge allocations too)');
  }
  warnings.push('The quotation\'s combined invoice document, if one was generated, was not changed.');
  return { before, reopened, clientId };
}

// ─── Impact (what the delete changes, per booking and per day) ───────────────────────
// Taken before and after the delete inside the same transaction, so the diff is exactly what the
// delete did - for the preview popup and the audit log.
async function snapshotClientMoney(client, clientId) {
  const wallet = num((await client.query(
    'SELECT COALESCE(wallet_balance, 0) AS b FROM client_profiles WHERE client_profile_id = $1', [clientId]
  )).rows[0]?.b);
  const bookings = (await client.query(
    `SELECT b.booking_id, b.booking_code, b.status::text AS status, b.amount_paid, b.wallet_earmarked,
            NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name
     FROM bookings b LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
     WHERE b.client_id = $1`,
    [clientId]
  )).rows;
  const days = (await client.query(
    `SELECT d.daily_invoice_id, d.booking_id, d.service_date::text AS service_date, d.status::text AS status, d.amount,
            COALESCE((SELECT SUM(p.amount) FROM daily_invoice_payments p WHERE p.daily_invoice_id = d.daily_invoice_id), 0) AS paid
     FROM booking_daily_invoices d JOIN bookings b ON b.booking_id = d.booking_id
     WHERE b.client_id = $1`,
    [clientId]
  )).rows;
  return { wallet, bookings, days };
}

function diffClientMoney(before, after) {
  const dayBefore = new Map(before.days.map((d) => [d.daily_invoice_id, d]));
  const bookingBefore = new Map(before.bookings.map((b) => [b.booking_id, b]));
  const capped = (paid, amount) => money(Math.min(Math.max(num(paid), 0), amount == null ? Infinity : num(amount)));
  const dayState = (paid, amount) => (paid >= num(amount) - 0.005 ? 'PAID' : paid > 0.005 ? 'PART_PAID' : 'UNPAID');

  const days = new Map();
  for (const a of after.days) {
    const b = dayBefore.get(a.daily_invoice_id);
    const pb = capped(b ? b.paid : 0, a.amount);
    const pa = capped(a.paid, a.amount);
    if (Math.abs(pb - pa) < 0.005) continue;
    if (!days.has(a.booking_id)) days.set(a.booking_id, []);
    days.get(a.booking_id).push({
      daily_invoice_id: a.daily_invoice_id,
      service_date: a.service_date,
      day_status: a.status,
      amount: money(a.amount),
      paid_before: pb,
      paid_after: pa,
      state_before: dayState(pb, a.amount),
      state_after: dayState(pa, a.amount),
    });
  }

  const bookings = [];
  for (const a of after.bookings) {
    const b = bookingBefore.get(a.booking_id) || a;
    const changedDays = (days.get(a.booking_id) || []).sort((x, y) => x.service_date.localeCompare(y.service_date));
    const paidChanged = Math.abs(num(a.amount_paid) - num(b.amount_paid)) >= 0.005;
    const earmarkChanged = Math.abs(num(a.wallet_earmarked) - num(b.wallet_earmarked)) >= 0.005;
    if (!changedDays.length && !paidChanged && !earmarkChanged && a.status === b.status) continue;
    bookings.push({
      booking_id: a.booking_id,
      booking_code: a.booking_code,
      patient_name: a.patient_name,
      status_before: b.status,
      status_after: a.status,
      amount_paid_before: money(b.amount_paid),
      amount_paid_after: money(a.amount_paid),
      earmark_before: money(b.wallet_earmarked),
      earmark_after: money(a.wallet_earmarked),
      days_unpaid_total: money(changedDays.reduce((s, d) => s + (d.paid_before - d.paid_after), 0)),
      days: changedDays,
    });
  }
  bookings.sort((x, y) => String(x.booking_code).localeCompare(String(y.booking_code)));
  return { wallet_before: money(before.wallet), wallet_after: money(after.wallet), bookings };
}

const DELETE_HANDLERS = {
  CLIENT_PAYMENT: deleteClientPayment,
  BOOKING_PAYMENT: deleteBookingPayment,
  PRODUCT_INVOICE: deleteProductInvoicePayment,
  QUOTE_PAYMENT: deleteQuotePayment,
};

async function deleteReceiptPayment({ receipt_id, reason, actor, dryRun = false }) {
  const cleanReason = String(reason || '').trim();
  if (!dryRun && cleanReason.length < 3) fail(400, 'A reason for deleting is required');

  const client = await db.pool.connect();
  const effects = [];
  const warnings = [];
  let receipt;
  let chain = [];
  let result = { before: {}, reopened: [] };
  let impact = null;
  try {
    await client.query('BEGIN');
    receipt = (await client.query('SELECT * FROM payment_receipts WHERE receipt_id = $1 FOR UPDATE', [receipt_id])).rows[0];
    if (!receipt) fail(404, 'Receipt not found');
    if (receipt.voided_at && receipt.replaced_by_receipt_id) {
      fail(409, 'This receipt was voided and replaced. Delete the current receipt instead - it removes the whole chain.');
    }

    if (receipt.voided_at) {
      // Desk-voided: the payment was already reversed; only the leftover receipt remains.
      effects.push('The payment was already voided and reversed - only the receipt record is removed');
    } else {
      const handler = DELETE_HANDLERS[receipt.source_type];
      if (!handler) fail(422, `Payments of type ${receipt.source_type} cannot be deleted from here`);
      const snapBefore = receipt.client_id ? await snapshotClientMoney(client, receipt.client_id) : null;
      result = await handler(client, { receipt, effects, warnings });
      if (snapBefore) impact = diffClientMoney(snapBefore, await snapshotClientMoney(client, receipt.client_id));
    }

    if (receipt.register_session_id) {
      const s = (await client.query('SELECT status FROM cash_register_sessions WHERE session_id = $1', [receipt.register_session_id])).rows[0];
      if (s && s.status === 'CLOSED') warnings.push('This payment was taken in a frontdesk register day that is already closed - that day\'s expected cash will no longer match what was counted.');
    }

    chain = (await client.query(RECEIPT_CHAIN_SQL, [receipt.receipt_id])).rows;
    effects.push(`${chain.length} receipt${chain.length === 1 ? '' : 's'} deleted (${chain.map((c) => c.receipt_code).join(', ')})`);

    if (dryRun) {
      await client.query('ROLLBACK');
      return { dry_run: true, receipt, effects, warnings, reopened: result.reopened, impact };
    }

    const ids = chain.map((c) => c.receipt_id);
    // Break the self-links first, then delete the whole chain.
    await client.query('UPDATE payment_receipts SET replaced_by_receipt_id = NULL, replaces_receipt_id = NULL WHERE receipt_id = ANY($1::uuid[])', [ids]);
    await client.query('DELETE FROM payment_receipts WHERE receipt_id = ANY($1::uuid[])', [ids]);

    await client.query(
      `INSERT INTO payment_edit_log
         (client_id, source_type, source_id, old_receipt_id, new_receipt_id, reason,
          before_state, after_state, reopened, edited_by, edited_by_name)
       VALUES ($1,$2,$3,NULL,NULL,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9)`,
      [receipt.client_id, receipt.source_type, receipt.source_id, cleanReason,
        JSON.stringify({ ...result.before, receipts: chain.map((c) => c.receipt_code), total_amount: money(receipt.total_amount) }),
        JSON.stringify({ deleted: true, effects, warnings, impact }), JSON.stringify(result.reopened || []),
        actor.user_id, actor.name]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Receipt PDFs are removed after commit (best effort - a leftover file is harmless).
  const { deleteGeneratedFileByUrl } = require('../config/s3Config');
  await Promise.all(chain.map((c) => deleteGeneratedFileByUrl(c.pdf_url)));

  return { dry_run: false, receipt, effects, warnings, reopened: result.reopened, impact, deleted_receipts: chain.map((c) => c.receipt_code) };
}

// What the edit form needs to open pre-filled: the payment's current details, whether (and
// why not) its amount can be edited, its allocations, and the client's bookings to pick from.
async function getEditContext(receipt_id) {
  const rRes = await db.query('SELECT * FROM payment_receipts WHERE receipt_id = $1', [receipt_id]);
  const receipt = rRes.rows[0];
  if (!receipt) fail(404, 'Receipt not found');

  const ctx = {
    receipt_id: receipt.receipt_id,
    receipt_code: receipt.receipt_code,
    source_type: receipt.source_type,
    client_id: receipt.client_id,
    total_amount: money(receipt.total_amount),
    editable: true,
    reason: null,
    amount_editable: true,
    amount_note: null,
    details: null,
    allocations: null,
    bookings: [],
  };
  if (receipt.voided_at) return { ...ctx, editable: false, reason: 'This receipt was voided and replaced. Edit the current receipt instead.' };
  if (!HANDLERS[receipt.source_type]) {
    return { ...ctx, editable: false, reason: `Payments of type ${receipt.source_type} cannot be edited from here.` };
  }

  const pick = (row) => ({
    payment_method: row.payment_method,
    bank_account_id: row.bank_account_id,
    cheque_number: row.cheque_number,
    cheque_date: row.cheque_date ? localDay(row.cheque_date) : null,
    reference_number: row.reference_number,
    notes: row.notes,
    slip_url: row.slip_url,
    payment_date: localDay(row.payment_date || receipt.payment_date),
  });

  if (receipt.source_type === 'CLIENT_PAYMENT') {
    const rec = (await db.query('SELECT * FROM client_payment_records WHERE record_id = $1', [receipt.source_id])).rows[0];
    if (!rec) return { ...ctx, editable: false, reason: 'The payment record behind this receipt no longer exists.' };
    ctx.details = pick(rec);
    ctx.allocations = (await db.query(
      `SELECT a.allocation_id, a.allocation_type AS type, a.amount, a.booking_id, a.description, b.booking_code
       FROM client_payment_allocations a LEFT JOIN bookings b ON b.booking_id = a.booking_id
       WHERE a.record_id = $1 ORDER BY a.created_at`,
      [rec.record_id]
    )).rows.map((a) => ({ ...a, amount: money(a.amount) }));
  } else if (receipt.source_type === 'BOOKING_PAYMENT') {
    const bpt = (await db.query('SELECT * FROM booking_payment_tracking WHERE booking_payment_id = $1', [receipt.source_id])).rows[0];
    if (!bpt) return { ...ctx, editable: false, reason: 'The booking payment behind this receipt no longer exists.' };
    ctx.details = pick(bpt);
    const rows = await findBookingPaymentRows(db, bpt, money(bpt.amount_received));
    if (rows.some((r) => r.category === 'REGISTRATION_FEE')) {
      ctx.amount_editable = false;
      ctx.amount_note = SPLIT_AMOUNT_NOTE;
    }
  } else if (receipt.source_type === 'PRODUCT_INVOICE') {
    const cands = (await db.query(
      `SELECT ip.*, ABS(EXTRACT(EPOCH FROM (COALESCE(t.created_at, ip.created_at) - $3::timestamptz))) AS gap
       FROM invoice_payments ip LEFT JOIN transactions t ON t.transaction_id = ip.transaction_id
       WHERE ip.invoice_id = $1 AND ABS(ip.amount - $2) < 0.005 ORDER BY gap, ip.created_at`,
      [receipt.source_id, receipt.total_amount, receipt.payment_date]
    )).rows;
    if (cands.length === 0) return { ...ctx, editable: false, reason: 'The invoice instalment behind this receipt could not be found.' };
    if (cands.length > 1 && Math.abs(num(cands[0].gap) - num(cands[1].gap)) < 2) {
      return { ...ctx, editable: false, reason: 'This invoice has more than one identical instalment, so this receipt cannot be matched to just one of them.' };
    }
    ctx.details = pick({ ...cands[0], payment_date: receipt.payment_date });
  } else if (receipt.source_type === 'QUOTE_PAYMENT') {
    const pt = (await db.query('SELECT * FROM payment_tracking WHERE payment_id = $1', [receipt.source_id])).rows[0];
    if (!pt) return { ...ctx, editable: false, reason: 'This receipt is not linked to a service-charge payment record, so it cannot be edited.' };
    ctx.details = pick(pt);
    ctx.amount_editable = false;
    ctx.amount_note = 'A quotation payment can be split across the registration fee, service charges, custom charges, product invoices and the wallet, so its amount cannot be changed here. Everything else can.';
  }

  if (receipt.source_type === 'CLIENT_PAYMENT') {
    const keep = (ctx.allocations || []).map((a) => a.booking_id).filter(Boolean);
    ctx.bookings = (await db.query(
      `SELECT b.booking_id, b.booking_code, b.service_type, b.status, NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name
       FROM bookings b LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
       WHERE b.client_id = $1 AND (b.status IN ('ACTIVE', 'OVERDUE') OR b.booking_id = ANY($2::uuid[]))
       ORDER BY b.created_at DESC`,
      [receipt.client_id, keep]
    )).rows;
  }
  return ctx;
}

module.exports = { editReceiptPayment, voidReceiptPayment, deleteReceiptPayment, deleteQuotePayment, getEditContext, PaymentEditError, restoreWalletFloor, pairBookingWalletDraws, removeRegistrationCredit };
