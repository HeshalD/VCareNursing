// Integration tests for per-day payment tracking and paying invoices from the wallet.
//
//   node --test tests/
//
// They need the LOCAL development database (see .env) and pick two bookings that have no
// transactions or day rows to build their scenarios on. Every test runs inside a transaction that
// is rolled back, so nothing is left behind. NEVER point this at a real database.

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../config/db');
const { reverseServiceInvoice } = require('../services/billingService');
const { reconcileBookingDays, releaseDay } = require('../services/dayAllocation');
const { payFromWallet } = require('../services/walletPayments');
const { settleBookingOutstandingFromWallet, settleOwedFromWallet } = require('../services/walletService');
const { restoreWalletFloor, deleteQuotePayment } = require('../services/paymentEdits');

if (/amazonaws|rds\./i.test(process.env.DB_HOST || '')) {
  throw new Error('Refusing to run: DB_HOST looks like a real (AWS) database');
}

let c;
let b;
let other;

const tx = (bid, cat, type, amt, pm = null, notes = 'x') => c.query(
  `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, payment_method, status, notes)
   VALUES ($1, $2, $3, $4, $5, $6, 'COMPLETED', $7) RETURNING transaction_id`, [b.client_id, bid, cat, type, amt, pm, notes]);
const track = (bid, amt) => c.query(
  `INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, notes, status, verified_at)
   VALUES ($1, $2, $3, 'WALLET', 't', 'VERIFIED', NOW())`, [bid, b.client_id, amt]);

const setup = async ({ wallet = 0, earmark = 0, days = 0, payments = 0 }) => {
  await c.query('BEGIN');
  await c.query(`UPDATE client_profiles SET wallet_balance = $2 WHERE client_profile_id = $1`, [b.client_id, wallet]);
  await c.query(`UPDATE bookings SET wallet_earmarked = $2, amount_paid = $3 WHERE booking_id = $1`, [b.booking_id, earmark, payments * 4800]);
  const ids = [];
  for (let i = 0; i < days; i++) {
    const t = await tx(b.booking_id, 'SERVICE_INVOICE', 'DEBIT', 4800);
    const d = await c.query(
      `INSERT INTO booking_daily_invoices (booking_id, service_date, entry_mode, status, amount, transaction_id)
       VALUES ($1, $2, 'AUTO', 'INVOICED', 4800, $3) RETURNING daily_invoice_id`, [b.booking_id, `2026-11-${17 + i}`, t.rows[0].transaction_id]);
    ids.push(d.rows[0].daily_invoice_id);
  }
  for (let i = 0; i < payments; i++) { await tx(b.booking_id, 'BOOKING_PAYMENT', 'CREDIT', 4800, 'WALLET'); await track(b.booking_id, 4800); }
  return ids;
};
const paidOf = async (id) => parseFloat((await c.query(
  `SELECT COALESCE(SUM(amount), 0) AS p FROM daily_invoice_payments WHERE daily_invoice_id = $1`, [id])).rows[0].p);
const money = async () => (await c.query(
  `SELECT b.amount_paid::float AS paid, b.wallet_earmarked::float AS earmark, cp.wallet_balance::float AS wallet
   FROM bookings b JOIN client_profiles cp ON cp.client_profile_id = b.client_id WHERE b.booking_id = $1`, [b.booking_id])).rows[0];

test.before(async () => {
  c = await db.pool.connect();
  const r = await c.query(
    `SELECT b.booking_id, b.client_id FROM bookings b
     WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.booking_id = b.booking_id)
       AND NOT EXISTS (SELECT 1 FROM booking_daily_invoices d WHERE d.booking_id = b.booking_id) LIMIT 2`);
  [b, other] = r.rows;
  assert.ok(b && other, 'need two empty bookings in the local database');
});
test.afterEach(async () => { await c.query('ROLLBACK').catch(() => {}); });
test.after(async () => { c.release(); await db.pool.end(); });

test('payments settle the oldest billed days first and reconcile is idempotent', async () => {
  const ids = await setup({ days: 4, payments: 3 });
  await reconcileBookingDays(c, b.booking_id);
  assert.deepEqual(await Promise.all(ids.map(paidOf)), [4800, 4800, 4800, 0]);
  const again = await reconcileBookingDays(c, b.booking_id);
  assert.equal(again.added, 0); assert.equal(again.released, 0);
});

test('paying one day from its own reservation marks only that day paid', async () => {
  const ids = await setup({ wallet: 4800, earmark: 4800, days: 4, payments: 3 });
  await reconcileBookingDays(c, b.booking_id);
  const r = await payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[3] }] });
  assert.equal(r.total, 4800); assert.equal(r.breakdown.fromOwn, 4800);
  assert.equal(await paidOf(ids[3]), 4800);
  assert.deepEqual(await money(), { paid: 19200, earmark: 0, wallet: 0 });
});

test('partial payment, then insufficient wallet is rejected', async () => {
  const ids = await setup({ wallet: 3000, earmark: 3000, days: 2 });
  await payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[0], amount: 2000 }] });
  assert.equal(await paidOf(ids[0]), 2000);
  await assert.rejects(() => payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[1] }] }), /Insufficient wallet/);
});

test('paying more than is due is rejected', async () => {
  const ids = await setup({ wallet: 10000, earmark: 10000, days: 1 });
  await assert.rejects(() => payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[0], amount: 5000 }] }), /more than is due/);
});

test('other bookings’ reserved money needs the override and a reason', async () => {
  const ids = await setup({ wallet: 4800, earmark: 0, days: 1 });
  await c.query(`UPDATE bookings SET wallet_earmarked = 4800, client_id = $2 WHERE booking_id = $1`, [other.booking_id, b.client_id]);
  await assert.rejects(() => payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[0] }] }), (e) => e.code === 'NEEDS_OVERRIDE');
  await assert.rejects(() => payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[0] }], allowOtherEarmarks: true }), /reason is required/);
  await c.query('SAVEPOINT s');
  const r = await payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[0] }], allowOtherEarmarks: true, overrideReason: 'test' });
  assert.equal(r.breakdown.fromOthers, 4800);
  const o = (await c.query(`SELECT wallet_earmarked::float AS e FROM bookings WHERE booking_id = $1`, [other.booking_id])).rows[0];
  assert.equal(o.e, 0);
});

test('revoking a paid day while another is unpaid applies the freed money, wallet stays empty', async () => {
  const ids = await setup({ days: 4, payments: 3 });
  await reconcileBookingDays(c, b.booking_id);
  await reverseServiceInvoice(c, { booking_id: b.booking_id, client_id: b.client_id, amount: 4800, notes: 'Reversal of 2026-11-17 invoice — t' });
  const rt = await c.query(`SELECT transaction_id FROM transactions WHERE booking_id = $1 AND category = 'WALLET_REFUND'`, [b.booking_id]);
  await c.query(`UPDATE booking_daily_invoices SET status = 'REVOKED', reversal_transaction_id = $2 WHERE daily_invoice_id = $1`, [ids[0], rt.rows[0].transaction_id]);
  await releaseDay(c, ids[0], 'Day revoked');
  await reconcileBookingDays(c, b.booking_id);
  assert.deepEqual(await Promise.all(ids.map(paidOf)), [0, 4800, 4800, 4800]);
  assert.equal((await money()).wallet, 0);
});

test('BOOKING_DUE pays oldest day first and sweeps unexplained ledger debt last', async () => {
  const ids = await setup({ wallet: 10000, earmark: 10000, days: 3 });
  await tx(b.booking_id, 'SERVICE_INVOICE', 'DEBIT', 500); // old correction with no day row
  const r = await payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'BOOKING_DUE', id: b.booking_id, amount: 10000 }] });
  assert.equal(r.total, 10000);
  assert.deepEqual(await Promise.all(ids.map(paidOf)), [4800, 4800, 400]);
});

test('product invoice: partial then full payment marks it paid', async () => {
  await setup({ wallet: 3000 });
  const inv = await c.query(`INSERT INTO invoices (category, client_id, amount, status) VALUES ('PRODUCT', $1, 2500, 'PENDING') RETURNING invoice_id`, [b.client_id]);
  await payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'PRODUCT', id: inv.rows[0].invoice_id, amount: 1000 }] });
  await payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'PRODUCT', id: inv.rows[0].invoice_id }] });
  assert.equal((await c.query(`SELECT status FROM invoices WHERE invoice_id = $1`, [inv.rows[0].invoice_id])).rows[0].status, 'PAID');
  await assert.rejects(() => payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'PRODUCT', id: inv.rows[0].invoice_id }] }), /already paid/);
});

test('settling a booking pays its registration fee as its own entry, and reversing it re-opens the fee', async () => {
  await setup({ wallet: 15800, earmark: 15800 });
  await c.query(`DELETE FROM transactions WHERE client_id = $1 AND category = 'REGISTRATION_FEE'`, [b.client_id]);
  await c.query(`UPDATE client_profiles SET reg_fee_status = 'PENDING', reg_fee_pre_system = false WHERE client_profile_id = $1`, [b.client_id]);
  await tx(b.booking_id, 'REGISTRATION_FEE', 'DEBIT', 10000);
  await tx(b.booking_id, 'SERVICE_INVOICE', 'DEBIT', 5800);
  // The money in the wallet came in earlier: that is the date the fee is paid from.
  await c.query(`UPDATE client_profiles SET reg_fee_expires_at = NULL WHERE client_profile_id = $1`, [b.client_id]);
  await c.query(`UPDATE transactions SET register_voided_at = NOW() WHERE client_id = $1 AND payment_method IS NOT NULL AND payment_method::text <> 'WALLET'`, [b.client_id]);
  await c.query(`INSERT INTO transactions (client_id, category, transaction_type, amount, payment_method, status, created_at)
     VALUES ($1, 'WALLET_TOPUP', 'CREDIT', 15800, 'BANK_TRANSFER', 'COMPLETED', '2026-01-05 00:00:00+00')`, [b.client_id]);
  const credits = async () => (await c.query(
    `SELECT category::text AS cat, amount::float AS amt FROM transactions
     WHERE booking_id = $1 AND transaction_type = 'CREDIT' ORDER BY amount DESC`, [b.booking_id])).rows;
  const status = async () => (await c.query(
    `SELECT reg_fee_status AS s FROM client_profiles WHERE client_profile_id = $1`, [b.client_id])).rows[0].s;

  await c.query(`DELETE FROM client_reg_fee_invoices WHERE client_id = $1`, [b.client_id]);
  await c.query(`INSERT INTO client_reg_fee_invoices (client_id, invoice_code, amount, pdf_url, status) VALUES ($1, 'INV-TEST-REG', 10000, 'x', 'SENT')`, [b.client_id]);
  const invoice = async () => (await c.query(`SELECT status FROM client_reg_fee_invoices WHERE client_id = $1`, [b.client_id])).rows[0].status;

  const settled = await settleBookingOutstandingFromWallet(c, { booking_id: b.booking_id, client_id: b.client_id });
  assert.equal(await invoice(), 'PAID');
  assert.equal(settled, 15800);
  assert.deepEqual(await credits(), [{ cat: 'REGISTRATION_FEE', amt: 10000 }, { cat: 'BOOKING_PAYMENT', amt: 5800 }]);
  assert.equal(await status(), 'PAID');
  const dates = (await c.query(`SELECT reg_fee_paid_at::date::text AS paid, reg_fee_expires_at::date::text AS ends
     FROM client_profiles WHERE client_profile_id = $1`, [b.client_id])).rows[0];
  assert.deepEqual(dates, { paid: '2026-01-05', ends: '2027-01-05' });
  assert.deepEqual(await money(), { paid: 15800, earmark: 0, wallet: 0 });

  // The money that funded the draws is taken back (a deleted payment).
  await c.query(`UPDATE client_profiles SET wallet_balance = -15800 WHERE client_profile_id = $1`, [b.client_id]);
  await restoreWalletFloor(c, b.client_id);
  assert.deepEqual(await credits(), []);
  assert.equal(await status(), 'INVOICED');
  assert.equal(await invoice(), 'SENT');
});

test('re-opening wallet draws whose records were re-written at another time (orphan draws) un-pays them', async () => {
  const ids = await setup({ days: 3 });
  await c.query(`UPDATE bookings SET status = 'ACTIVE', amount_paid = 14400 WHERE booking_id = $1`, [b.booking_id]);
  // Ledger rows on their real days; the tracking rows were re-inserted together a week later.
  for (let i = 0; i < 3; i++) {
    await c.query(
      `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, payment_method, status, notes, created_at)
       VALUES ($1, $2, 'BOOKING_PAYMENT', 'CREDIT', 4800, 'WALLET', 'COMPLETED', 'x', $3)`, [b.client_id, b.booking_id, `2026-11-${17 + i}T18:29:00Z`]);
    await c.query(
      `INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, notes, status, verified_at, payment_date, created_at)
       VALUES ($1, $2, 4800, 'WALLET', 't', 'VERIFIED', NOW(), '2026-11-25T15:51:19Z', '2026-11-25T15:51:19Z')`, [b.booking_id, b.client_id]);
  }
  await reconcileBookingDays(c, b.booking_id);
  assert.deepEqual(await Promise.all(ids.map(paidOf)), [4800, 4800, 4800]);

  await c.query(`UPDATE client_profiles SET wallet_balance = -14400 WHERE client_profile_id = $1`, [b.client_id]);
  const warnings = [];
  const reopened = await restoreWalletFloor(c, b.client_id, { effects: [], warnings });
  assert.equal(reopened.length, 3);
  assert.match(warnings.join(' '), /3 wallet payments were matched/);
  assert.deepEqual(await Promise.all(ids.map(paidOf)), [0, 0, 0]);
  assert.deepEqual(await money(), { paid: 0, earmark: 0, wallet: 0 });
  const left = (await c.query(`SELECT count(*)::int AS n FROM transactions WHERE booking_id = $1 AND transaction_type = 'CREDIT'`, [b.booking_id])).rows[0].n;
  assert.equal(left, 0);
  const st = (await c.query(`SELECT status::text AS s FROM bookings WHERE booking_id = $1`, [b.booking_id])).rows[0].s;
  assert.equal(st, 'OVERDUE');
});

test('re-opening a draw an admin paid for one specific day un-pays exactly that day', async () => {
  const ids = await setup({ wallet: 4800, earmark: 4800, days: 4, payments: 3 });
  await reconcileBookingDays(c, b.booking_id);
  await payFromWallet(c, { client_id: b.client_id, targets: [{ type: 'DAY', id: ids[3] }] });
  // Make the admin's draw the newest (everything else in this test shares one NOW()).
  await c.query(`UPDATE booking_payment_tracking SET created_at = NOW() + interval '1 hour' WHERE booking_id = $1 AND notes LIKE 'Paid from client wallet by admin%'`, [b.booking_id]);
  await c.query(`UPDATE transactions SET created_at = NOW() + interval '1 hour' WHERE booking_id = $1 AND notes LIKE 'Paid from client wallet by admin%'`, [b.booking_id]);
  assert.deepEqual(await Promise.all(ids.map(paidOf)), [4800, 4800, 4800, 4800]);

  await c.query(`UPDATE client_profiles SET wallet_balance = -4800 WHERE client_profile_id = $1`, [b.client_id]);
  await restoreWalletFloor(c, b.client_id);
  assert.deepEqual(await Promise.all(ids.map(paidOf)), [4800, 4800, 4800, 0]);
  assert.deepEqual(await money(), { paid: 14400, earmark: 0, wallet: 0 });
});

test('revoking a day or closing a booking pays an open registration fee as a fee, not a booking payment', async () => {
  await setup({ wallet: 12000, earmark: 12000 });
  await c.query(`DELETE FROM transactions WHERE client_id = $1 AND category = 'REGISTRATION_FEE'`, [b.client_id]);
  await c.query(`UPDATE client_profiles SET reg_fee_status = 'PENDING' WHERE client_profile_id = $1`, [b.client_id]);
  await tx(b.booking_id, 'REGISTRATION_FEE', 'DEBIT', 10000);
  await tx(b.booking_id, 'SERVICE_INVOICE', 'DEBIT', 4800);

  const total = await settleOwedFromWallet(c, { booking_id: b.booking_id, client_id: b.client_id, maxAmount: 12000 });
  assert.equal(total, 12000);
  const rows = (await c.query(`SELECT category::text AS cat, amount::float AS amt FROM transactions
    WHERE booking_id = $1 AND transaction_type = 'CREDIT' ORDER BY amount DESC`, [b.booking_id])).rows;
  assert.deepEqual(rows, [{ cat: 'REGISTRATION_FEE', amt: 10000 }, { cat: 'BOOKING_PAYMENT', amt: 2000 }]);
});

test('deleting a quotation payment finds its ledger rows when the timestamp has microseconds', async () => {
  await setup({ wallet: 74000 });
  const ts = '2026-11-20 07:12:01.885588+00';
  const quote = (await c.query('SELECT quote_id FROM quotations LIMIT 1')).rows[0];
  const pt = (await c.query(
    `INSERT INTO payment_tracking (quote_id, client_id, amount_received, payment_method, reference_number, status, payment_date)
     VALUES ($1, $2, 33600, 'BANK_TRANSFER', 'TEST-675809', 'VERIFIED', $3) RETURNING payment_id`, [quote.quote_id, b.client_id, ts])).rows[0];
  for (const amount of [33600, 40400]) {
    await c.query(
      `INSERT INTO transactions (client_id, category, transaction_type, amount, payment_method, reference_number, status, created_at)
       VALUES ($1, 'WALLET_TOPUP', 'CREDIT', $2, 'BANK_TRANSFER', 'TEST-675809', 'COMPLETED', $3)`, [b.client_id, amount, ts]);
  }
  const receipt = { client_id: b.client_id, source_id: pt.payment_id, total_amount: 74000, line_items: [] };
  await deleteQuotePayment(c, { receipt, effects: [], warnings: [] });
  assert.equal((await money()).wallet, 0);
  assert.equal((await c.query(`SELECT 1 FROM transactions WHERE client_id = $1 AND reference_number = 'TEST-675809'`, [b.client_id])).rows.length, 0);
  assert.equal((await c.query('SELECT 1 FROM payment_tracking WHERE payment_id = $1', [pt.payment_id])).rows.length, 0);
});
