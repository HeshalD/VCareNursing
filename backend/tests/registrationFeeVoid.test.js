// Voiding registration fees (services/registrationFeeVoid.js).
// Needs the LOCAL development database, like walletPayments.test.js. Every test is rolled back.

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../config/db');
const { buildFees, statusFromFees, voidFeeInTransaction, voidDuplicateInvoiceInTransaction } = require('../services/registrationFeeVoid');
const { computeRegFeeSplit } = require('../services/registrationFeeSplit');
const { chargeRegistrationFeeForBooking, recordRegFeeInvoiceDebit } = require('../services/registrationFeeService');
const { expireDueMemberships } = require('../cron/regFeeExpiry');

if (/amazonaws|rds\./i.test(process.env.DB_HOST || '')) {
  throw new Error('Refusing to run: DB_HOST looks like a real (AWS) database');
}

const DAY = 86400000;
const ago = (days) => new Date(Date.now() - days * DAY);
let c;
let b; // { booking_id, client_id }
let bank;
let actor;

const begin = async (profile = {}) => {
  await c.query('BEGIN');
  await c.query(`DELETE FROM client_reg_fee_invoices WHERE client_id = $1`, [b.client_id]);
  await c.query(`DELETE FROM overdue_invoices WHERE client_id = $1`, [b.client_id]);
  await c.query(`DELETE FROM transactions WHERE client_id = $1 AND category = 'REGISTRATION_FEE'`, [b.client_id]);
  await c.query(
    `UPDATE client_profiles SET reg_fee_status = $2, reg_fee_paid_at = $3, reg_fee_expires_at = $4, reg_fee_amount = 10000, wallet_balance = 0
     WHERE client_profile_id = $1`,
    [b.client_id, profile.status || 'PENDING', profile.paid || null, profile.paid ? new Date(profile.paid.getTime() + 365 * DAY) : null]);
};
const tx = async (type, { at = new Date(), method = null, booking = null, quote = null, bankId = null } = {}) => (await c.query(
  `INSERT INTO transactions (client_id, booking_id, quote_id, category, transaction_type, amount, payment_method, bank_account_id, status, created_at)
   VALUES ($1, $2, $3, 'REGISTRATION_FEE', $4, 10000, $5, $6, 'COMPLETED', $7) RETURNING transaction_id`,
  [b.client_id, booking, quote, type, method, bankId, at])).rows[0].transaction_id;
const invoice = async (code, status, at, paid = null) => c.query(
  `INSERT INTO client_reg_fee_invoices (client_id, invoice_code, amount, pdf_url, status, created_at, period_start, period_end)
   VALUES ($1, $2, 10000, 'x', $3, $4, $5, $6)`,
  [b.client_id, code, status, at, paid, paid ? new Date(paid.getTime() + 365 * DAY) : null]);
const profile = async () => (await c.query(
  `SELECT reg_fee_status AS status, wallet_balance::float AS wallet, reg_fee_expires_at AS expires FROM client_profiles WHERE client_profile_id = $1`, [b.client_id])).rows[0];
const ledger = async () => (await c.query(
  `SELECT category::text AS cat, transaction_type AS type, amount::float AS amt FROM transactions
   WHERE client_id = $1 AND (category = 'REGISTRATION_FEE' OR reg_fee_void_id IS NOT NULL) ORDER BY category::text`, [b.client_id])).rows;
const fees = async () => {
  const p = (await c.query('SELECT * FROM client_profiles WHERE client_profile_id = $1', [b.client_id])).rows[0];
  const i = (await c.query('SELECT * FROM client_reg_fee_invoices WHERE client_id = $1 ORDER BY created_at', [b.client_id])).rows;
  const t = (await c.query(`SELECT * FROM transactions WHERE client_id = $1 AND category = 'REGISTRATION_FEE' ORDER BY created_at`, [b.client_id])).rows;
  return buildFees({ profile: p, invoices: i, txs: t });
};
const voidIt = async (feeKey, extra = {}) => voidFeeInTransaction(c, { clientId: b.client_id, feeKey, reason: 'Test reason', actor, ...extra });
const refused = async (promise, status) => {
  await c.query('SAVEPOINT s');
  await assert.rejects(promise(), (e) => e.statusCode === status);
  await c.query('ROLLBACK TO SAVEPOINT s');
};

test.before(async () => {
  c = await db.pool.connect();
  b = (await c.query(
    `SELECT b.booking_id, b.client_id FROM bookings b
     WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.booking_id = b.booking_id)
       AND NOT EXISTS (SELECT 1 FROM booking_daily_invoices d WHERE d.booking_id = b.booking_id) LIMIT 1`)).rows[0];
  bank = (await c.query(`SELECT account_id FROM bank_accounts WHERE is_active AND NOT COALESCE(is_petty_cash, false) LIMIT 1`)).rows[0].account_id;
  actor = { user_id: (await c.query('SELECT user_id FROM users LIMIT 1')).rows[0].user_id, name: 'Test' };
});
test.afterEach(async () => { await c.query('ROLLBACK'); });
test.after(async () => { c.release(); await db.pool.end(); });

test('status rules: in-date, open, past, none', () => {
  const now = Date.now();
  const past = { kind: 'PAID', start: now - 400 * DAY, end: now - 35 * DAY };
  const live = { kind: 'WAIVED', start: now - 10 * DAY, end: now + 355 * DAY };
  assert.equal(statusFromFees([past, live], 'PAID').status, 'WAIVED');
  assert.equal(statusFromFees([past, { kind: 'OPEN' }], 'PAID').status, 'INVOICED');
  assert.equal(statusFromFees([past], 'PAID').status, 'EXPIRED');
  assert.equal(statusFromFees([], 'PAID').status, 'PENDING');
});

test('paid fee moved to wallet: PENDING, credit keeps its bank, invoice void, copy kept', async () => {
  const paid = ago(20);
  await begin({ status: 'PAID', paid });
  await tx('DEBIT', { at: paid }); await tx('CREDIT', { at: paid, method: 'BANK_TRANSFER', bankId: bank });
  await invoice('INV-T1', 'PAID', paid, paid);
  const [fee] = await fees();
  await refused(() => voidIt(fee.key), 400); // the money choice is required
  await refused(() => voidIt(fee.key, { moneyAction: 'WALLET', feeFingerprint: 'stale' }), 409);
  const r = await voidIt(fee.key, { moneyAction: 'WALLET' });
  assert.deepEqual([r.previous_status, r.new_status, r.wallet_after], ['PAID', 'PENDING', 10000]);
  const p = await profile();
  assert.deepEqual([p.status, p.wallet, p.expires], ['PENDING', 10000, null]);
  assert.deepEqual(await ledger(), [{ cat: 'WALLET_TOPUP', type: 'CREDIT', amt: 10000 }]);
  const topup = (await c.query(`SELECT bank_account_id, created_at FROM transactions WHERE reg_fee_void_id = $1`, [r.void_id])).rows[0];
  assert.equal(topup.bank_account_id, bank);
  assert.equal(topup.created_at.getTime(), paid.getTime());
  assert.equal((await c.query(`SELECT status FROM client_reg_fee_invoices WHERE invoice_code = 'INV-T1'`)).rows[0].status, 'VOID');
  const kept = (await c.query(`SELECT snapshot FROM reg_fee_voids WHERE void_id = $1`, [r.void_id])).rows[0].snapshot;
  assert.equal(kept.transactions.length, 2);
  assert.equal(kept.invoices[0].status, 'PAID');
});

test('refund: money out of the bank, wallet unchanged', async () => {
  await begin({ status: 'PAID', paid: ago(20) });
  await tx('DEBIT', { at: ago(20) }); await tx('CREDIT', { at: ago(20) });
  const [fee] = await fees();
  await refused(() => voidIt(fee.key, { moneyAction: 'REFUND', refund: { payment_method: 'BANK_TRANSFER' } }), 400);
  await voidIt(fee.key, { moneyAction: 'REFUND', refund: { payment_method: 'BANK_TRANSFER', bank_account_id: bank } });
  assert.deepEqual(await ledger(), [{ cat: 'CLIENT_REFUND', type: 'DEBIT', amt: 10000 }, { cat: 'WALLET_TOPUP', type: 'CREDIT', amt: 10000 }]);
  assert.equal((await profile()).wallet, 0);
});

test('cash refund needs an open register', async () => {
  await begin({ status: 'PAID', paid: ago(20) });
  await tx('CREDIT', { at: ago(20) });
  await c.query(`UPDATE cash_register_sessions SET status = 'CLOSED' WHERE status = 'OPEN'`);
  const [fee] = await fees();
  await refused(() => voidIt(fee.key, { moneyAction: 'REFUND', refund: { payment_method: 'CASH' } }), 409);
});

test('cash refund from the open drawer', async () => {
  await begin({ status: 'PAID', paid: ago(20) });
  await tx('CREDIT', { at: ago(20) });
  await c.query(`UPDATE cash_register_sessions SET status = 'CLOSED' WHERE status = 'OPEN'`);
  const s = (await c.query(
    `INSERT INTO cash_register_sessions (business_date, opening_float, status, opened_by) VALUES (CURRENT_DATE + 3000, 50000, 'OPEN', $1) RETURNING session_id`,
    [actor.user_id])).rows[0];
  const [fee] = await fees();
  const r = await voidIt(fee.key, { moneyAction: 'REFUND', refund: { payment_method: 'CASH' } });
  const row = (await c.query(`SELECT register_session_id, register_entry_kind FROM transactions WHERE reg_fee_void_id = $1 AND category = 'CLIENT_REFUND'`, [r.void_id])).rows[0];
  assert.deepEqual(row, { register_session_id: s.session_id, register_entry_kind: 'CLIENT_REFUND' });
});

test('never received: payment removed, but refused when a receipt exists', async () => {
  await begin({ status: 'PAID', paid: ago(20) });
  await tx('DEBIT', { at: ago(20) }); await tx('CREDIT', { at: ago(20) });
  const [fee] = await fees();
  await voidIt(fee.key, { moneyAction: 'NEVER_RECEIVED' });
  assert.deepEqual(await ledger(), []);
  const p = await profile();
  assert.deepEqual([p.status, p.wallet], ['PENDING', 0]);

  // A receipt that also covers other charges blocks it; a fee-only receipt is voided with the payment.
  const receipt = async (total, pt) => (await c.query(
    `INSERT INTO payment_receipts (client_id, source_type, source_id, total_amount, line_items, whatsapp_sent, payment_date)
     VALUES ($1, 'QUOTE_PAYMENT', $2, $3, '[]', false, $4) RETURNING receipt_id`, [b.client_id, pt, total, ago(20)])).rows[0].receipt_id;
  for (const total of [23500, 10000]) {
    await c.query('ROLLBACK');
    await begin({ status: 'PAID', paid: ago(20) });
    const q = (await c.query(`SELECT quote_id FROM quotations LIMIT 1`)).rows[0].quote_id;
    const pt = (await c.query(
      `INSERT INTO payment_tracking (quote_id, client_id, amount_received, payment_method, status, payment_date)
       VALUES ($1, $2, 10000, 'BANK_TRANSFER', 'VERIFIED', $3) RETURNING payment_id`, [q, b.client_id, ago(20)])).rows[0].payment_id;
    const id = await tx('CREDIT', { at: ago(20), method: 'BANK_TRANSFER' });
    await c.query(`UPDATE transactions SET payment_tracking_id = $2 WHERE transaction_id = $1`, [id, pt]);
    const rid = await receipt(total, pt);
    const [fee2] = await fees();
    if (total > 10000) {
      await refused(() => voidIt(fee2.key, { moneyAction: 'NEVER_RECEIVED' }), 409);
      await voidIt(fee2.key, { moneyAction: 'WALLET' });
      assert.equal((await profile()).wallet, 10000);
    } else {
      const r = await voidIt(fee2.key, { moneyAction: 'NEVER_RECEIVED' });
      assert.ok(r.effects.some((e) => e.startsWith('Receipt')));
      assert.ok((await c.query('SELECT voided_at FROM payment_receipts WHERE receipt_id = $1', [rid])).rows[0].voided_at);
      assert.equal((await c.query('SELECT 1 FROM payment_tracking WHERE payment_id = $1', [pt])).rows.length, 0);
      assert.deepEqual(await ledger(), []);
    }
  }
});

test('waived, and paid with no record: no money question', async () => {
  await begin({ status: 'WAIVED', paid: ago(5) });
  let r = await voidIt((await fees())[0].key);
  assert.deepEqual([r.fee_state, r.money_action, r.new_status], ['WAIVED', null, 'PENDING']);
  await c.query('ROLLBACK');
  await begin({ status: 'PAID', paid: ago(5) });
  r = await voidIt((await fees())[0].key);
  assert.equal(r.new_status, 'PENDING');
  assert.ok(r.warnings.some((w) => w.includes('No payment is recorded')));
});

test('renewal: voiding the new year falls back to EXPIRED, then voiding the old one to PENDING', async () => {
  const old = ago(400); const cur = ago(10);
  await begin({ status: 'PAID', paid: cur });
  for (const at of [old, cur]) { await tx('DEBIT', { at }); await tx('CREDIT', { at }); }
  await invoice('INV-OLD', 'PAID', old, old); await invoice('INV-NEW', 'PAID', cur, cur);
  const list = await fees();
  assert.deepEqual(list.map((f) => [f.state, f.txs.length]), [['EXPIRED', 2], ['PAID', 2]]);
  const r = await voidIt(list[1].key, { moneyAction: 'NEVER_RECEIVED' });
  assert.equal(r.new_status, 'EXPIRED');
  assert.ok((await profile()).expires < new Date());
  assert.equal((await ledger()).length, 2);
  const r2 = await voidIt((await fees())[0].key, { moneyAction: 'NEVER_RECEIVED' });
  assert.equal(r2.new_status, 'PENDING');
});

test('voiding a past year leaves the current one PAID', async () => {
  const old = ago(400); const cur = ago(10);
  await begin({ status: 'PAID', paid: cur });
  for (const at of [old, cur]) { await tx('DEBIT', { at }); await tx('CREDIT', { at }); }
  await invoice('INV-OLD', 'PAID', old, old); await invoice('INV-NEW', 'PAID', cur, cur);
  const before = (await profile()).expires.getTime();
  const r = await voidIt((await fees())[0].key, { moneyAction: 'WALLET' });
  assert.equal(r.new_status, 'PAID');
  assert.equal((await profile()).expires.getTime(), before);
});

test('unpaid renewal invoice: back to EXPIRED; unpaid first invoice: PENDING', async () => {
  const old = ago(400);
  await begin({ status: 'INVOICED', paid: old });
  await invoice('INV-OLD', 'PAID', old, old); await invoice('INV-REN', 'SENT', ago(2)); await tx('DEBIT', { at: ago(2) });
  assert.equal((await voidIt('open')).new_status, 'EXPIRED');
  await c.query('ROLLBACK');
  await begin({ status: 'INVOICED' });
  await invoice('INV-A', 'SENT', ago(2)); await tx('DEBIT', { at: ago(2) });
  await c.query(`INSERT INTO overdue_invoices (client_id, source_type, invoice_code, amount) VALUES ($1, 'REGISTRATION_FEE', 'INV-A', 10000)`, [b.client_id]);
  assert.equal((await voidIt('open')).new_status, 'PENDING');
  assert.deepEqual(await ledger(), []);
  assert.equal((await c.query(`SELECT 1 FROM overdue_invoices WHERE client_id = $1`, [b.client_id])).rows.length, 0);
});

test('unpaid duplicate invoice of the same year is voided with the paid one', async () => {
  const paid = ago(10);
  await begin({ status: 'PAID', paid });
  await invoice('INV-DUP', 'SENT', ago(11)); await invoice('INV-PAID', 'PAID', paid, paid);
  const r = await voidIt((await fees())[0].key);
  assert.deepEqual(r.invoice_codes.sort(), ['INV-DUP', 'INV-PAID']);
  assert.equal(r.new_status, 'PENDING');
});

test('a duplicate invoice is voided alone: fee, payment and status stay; a second charge goes', async () => {
  const paid = ago(10);
  await begin({ status: 'PAID', paid });
  await tx('DEBIT', { at: paid }); await tx('DEBIT', { at: paid }); await tx('CREDIT', { at: paid, method: 'BANK_TRANSFER', bankId: bank });
  await invoice('INV-ONE', 'PAID', paid, paid); await invoice('INV-TWO', 'PAID', paid, paid);
  await c.query(`INSERT INTO overdue_invoices (client_id, source_type, invoice_code, amount) VALUES ($1, 'REGISTRATION_FEE', 'INV-TWO', 10000)`, [b.client_id]);
  const id = (code) => c.query('SELECT invoice_id FROM client_reg_fee_invoices WHERE invoice_code = $1', [code]).then((r) => r.rows[0].invoice_id);
  const r = await voidDuplicateInvoiceInTransaction(c, { clientId: b.client_id, invoiceId: await id('INV-TWO'), reason: 'Duplicate invoice', actor });
  assert.deepEqual([r.previous_status, r.new_status, r.wallet_after], ['PAID', 'PAID', 0]);
  assert.deepEqual((await ledger()).map((x) => x.type).sort(), ['CREDIT', 'DEBIT']);
  assert.deepEqual((await c.query('SELECT invoice_code, status FROM client_reg_fee_invoices WHERE client_id = $1 ORDER BY invoice_code', [b.client_id])).rows, [
    { invoice_code: 'INV-ONE', status: 'PAID' }, { invoice_code: 'INV-TWO', status: 'VOID' }]);
  assert.equal((await c.query(`SELECT 1 FROM overdue_invoices WHERE client_id = $1`, [b.client_id])).rows.length, 0);
  assert.equal((await profile()).status, 'PAID');
  // the last invoice of a fee cannot be voided on its own
  await refused(() => voidDuplicateInvoiceInTransaction(c, { clientId: b.client_id, invoiceId: null, reason: 'Duplicate invoice', actor }), 404);
  await refused(() => voidDuplicateInvoiceInTransaction(c, { clientId: b.client_id, invoiceId: undefined, reason: 'x', actor }), 400);
  assert.equal((await fees()).length, 1);
  const [only] = (await c.query(`SELECT invoice_id FROM client_reg_fee_invoices WHERE invoice_code = 'INV-ONE'`)).rows;
  await refused(() => voidDuplicateInvoiceInTransaction(c, { clientId: b.client_id, invoiceId: only.invoice_id, reason: 'Duplicate invoice', actor }), 409);
});

test('fee on a booking, paid from the wallet: wallet, payment row and balance follow', async () => {
  const at = ago(3);
  await begin({ status: 'PAID', paid: at });
  await tx('DEBIT', { at, booking: b.booking_id });
  await tx('CREDIT', { at, booking: b.booking_id, method: 'WALLET' });
  await c.query(
    `INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, status, verified_at, created_at)
     VALUES ($1, $2, 10000, 'WALLET', 'VERIFIED', NOW(), $3)`, [b.booking_id, b.client_id, at]);
  await c.query(`UPDATE bookings SET amount_paid = 10000 WHERE booking_id = $1`, [b.booking_id]);
  await voidIt((await fees())[0].key);
  assert.equal((await profile()).wallet, 10000);
  const bk = (await c.query(`SELECT amount_paid::float AS paid FROM bookings WHERE booking_id = $1`, [b.booking_id])).rows[0];
  assert.equal(bk.paid, 0);
  assert.equal((await c.query(`SELECT 1 FROM transactions WHERE booking_id = $1`, [b.booking_id])).rows.length, 0);
});

test('unpaid fee on an OVERDUE booking: booking is no longer overdue', async () => {
  await begin({ status: 'INVOICED' });
  await tx('DEBIT', { booking: b.booking_id });
  await c.query(`UPDATE bookings SET status = 'OVERDUE' WHERE booking_id = $1`, [b.booking_id]);
  const r = await voidIt('open');
  assert.equal((await c.query(`SELECT status::text AS s FROM bookings WHERE booking_id = $1`, [b.booking_id])).rows[0].s, 'ACTIVE');
  assert.ok(r.warnings.some((w) => w.includes('running booking')));
});

test('fee covered by a general booking payment: a finished booking returns the extra to the wallet', async () => {
  for (const status of ['COMPLETED', 'ACTIVE']) {
    await begin({ status: 'INVOICED' });
    await tx('DEBIT', { booking: b.booking_id });
    await c.query(
      `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, payment_method, status) VALUES ($1, $2, 'BOOKING_PAYMENT', 'CREDIT', 10000, 'BANK_TRANSFER', 'COMPLETED')`, [b.client_id, b.booking_id]);
    await c.query(
      `INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, status, verified_at, payment_date) VALUES ($1, $2, 10000, 'BANK_TRANSFER', 'VERIFIED', NOW(), NOW())`, [b.booking_id, b.client_id]);
    await c.query(`UPDATE bookings SET status = $2 WHERE booking_id = $1`, [b.booking_id, status]);
    const r = await voidIt('open');
    assert.equal(r.wallet_after, status === 'COMPLETED' ? 10000 : 0);
    assert.equal(r.warnings.some((w) => w.includes('overpaid')), status === 'ACTIVE');
    await c.query('ROLLBACK');
  }
});

test('salesperson loses the credit with the last paid fee', async () => {
  await begin({ status: 'PAID', paid: ago(5) });
  await c.query(`DELETE FROM client_salesperson_assignments WHERE client_id = $1`, [b.client_id]);
  const sp = (await c.query('SELECT id FROM internal_staff LIMIT 1')).rows[0].id;
  await c.query(
    `INSERT INTO client_salesperson_assignments (client_id, salesperson_id, credited_amount, is_current, is_origin, action)
     VALUES ($1, $2, 10000, true, true, 'CREDITED')`, [b.client_id, sp]);
  await voidIt((await fees())[0].key);
  assert.equal((await c.query(`SELECT 1 FROM client_salesperson_assignments WHERE client_id = $1 AND is_origin`, [b.client_id])).rows.length, 0);
});

test('a voided fee does not come back through its quotation, and a new fee can be charged', async () => {
  const q = (await db.query(
    `SELECT li.quote_id FROM quote_line_items li JOIN quotations q ON q.quote_id = li.quote_id WHERE li.is_registration_fee AND li.amount > 0 LIMIT 1`)).rows[0].quote_id;
  await begin({ status: 'PAID', paid: ago(5) });
  await tx('DEBIT', { at: ago(5), quote: q }); await tx('CREDIT', { at: ago(5), quote: q });
  await voidIt((await fees())[0].key, { moneyAction: 'WALLET' });
  const split = await computeRegFeeSplit(c, { client_id: b.client_id, quote_id: q, amount: 50000, totalPaidBefore: 0 });
  assert.deepEqual([split.regFeePortion, split.regFeeItem], [0, null]);
  const charged = await chargeRegistrationFeeForBooking(c, { client_id: b.client_id, booking_id: b.booking_id, quote_id: q, amount: 10000 });
  assert.deepEqual([charged.charged, charged.voided], [false, true]);
  assert.equal(await recordRegFeeInvoiceDebit(c, { client_id: b.client_id, amount: 10000, notes: 'new fee' }), true);
});

test('a past-date membership is expired, a current one is not', async () => {
  await begin({ status: 'PAID', paid: ago(366) });
  await expireDueMemberships(c);
  assert.equal((await profile()).status, 'EXPIRED');
  await c.query(`UPDATE client_profiles SET reg_fee_status = 'PAID', reg_fee_expires_at = NOW() + INTERVAL '1 hour' WHERE client_profile_id = $1`, [b.client_id]);
  await expireDueMemberships(c);
  assert.equal((await profile()).status, 'PAID');
});
