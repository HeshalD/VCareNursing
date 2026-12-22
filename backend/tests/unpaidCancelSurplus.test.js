// Integration tests: cancelling a day "unpaid" must never strand the booking's cash (CL-03372).
//
//   node --test tests/unpaidCancelSurplus.test.js
//
// LOCAL development database only (see .env). Every test runs in a transaction that is rolled back.

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../config/db');
const { cancelUnpaidServiceInvoice, isDayReallyUnpaid, releaseCancelledDaySurplus, bookingOwingNow } = require('../services/billingService');
const { getBookingSurplus } = require('../services/bookingSurplus');

if (/amazonaws|rds\./i.test(process.env.DB_HOST || '')) {
  throw new Error('Refusing to run: DB_HOST looks like a real (AWS) database');
}

let c;
let b;
const RATE = 4800;

const tx = (cat, type, amt, pm = null, notes = 'x') => c.query(
  `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, payment_method, status, notes)
   VALUES ($1, $2, $3, $4, $5, $6, 'COMPLETED', $7) RETURNING transaction_id`, [b.client_id, b.booking_id, cat, type, amt, pm, notes]);
const pay = async (amount) => {
  await tx('BOOKING_PAYMENT', 'CREDIT', amount, 'BANK_TRANSFER');
  await c.query(
    `INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, notes, status, verified_at)
     VALUES ($1, $2, $3, 'BANK_TRANSFER', 't', 'VERIFIED', NOW())`, [b.booking_id, b.client_id, amount]);
};
const setup = async ({ days, paid, status = 'ACTIVE', earmark = 0 }) => {
  await c.query('BEGIN');
  await c.query(`UPDATE client_profiles SET wallet_balance = 0 WHERE client_profile_id = $1`, [b.client_id]);
  await c.query(`UPDATE bookings SET status = $2, wallet_earmarked = $3 WHERE booking_id = $1`, [b.booking_id, status, earmark]);
  for (let i = 0; i < days; i++) await tx('SERVICE_INVOICE', 'DEBIT', RATE);
  if (paid) await pay(paid);
};
const wallet = async () => parseFloat((await c.query(`SELECT wallet_balance FROM client_profiles WHERE client_profile_id = $1`, [b.client_id])).rows[0].wallet_balance);

test.before(async () => {
  c = await db.pool.connect();
  const r = await c.query(
    `SELECT b.booking_id, b.client_id FROM bookings b
     WHERE NOT EXISTS (SELECT 1 FROM transactions t WHERE t.booking_id = b.booking_id)
       AND NOT EXISTS (SELECT 1 FROM booking_daily_invoices d WHERE d.booking_id = b.booking_id) LIMIT 1`);
  b = r.rows[0];
  assert.ok(b, 'need an empty booking in the local database');
});
test.afterEach(async () => { await c.query('ROLLBACK').catch(() => {}); });
test.after(async () => { c.release(); await db.pool.end(); });

test('a day the allocation calls unpaid is NOT unpaid when the booking owes nothing', async () => {
  await setup({ days: 8, paid: 8 * RATE });
  assert.equal(await bookingOwingNow(c, b.booking_id), 0);
  assert.equal(await isDayReallyUnpaid(c, { booking_id: b.booking_id, amount: RATE, allocatedUnpaid: true }), false);
});

test('a day is unpaid when the booking really owes for it', async () => {
  await setup({ days: 4, paid: 3 * RATE });
  assert.equal(await isDayReallyUnpaid(c, { booking_id: b.booking_id, amount: RATE, allocatedUnpaid: true }), true);
  assert.equal(await isDayReallyUnpaid(c, { booking_id: b.booking_id, amount: RATE, allocatedUnpaid: false }), false);
});

test('surplus left by an unpaid-cancel goes to the wallet, even on an open booking', async () => {
  await setup({ days: 8, paid: 8 * RATE });
  await cancelUnpaidServiceInvoice(c, { booking_id: b.booking_id, client_id: b.client_id, amount: RATE, serviceDate: '2026-11-05', reason: 'test' });
  assert.equal(await getBookingSurplus(c, b.booking_id), RATE);
  const moved = await releaseCancelledDaySurplus(c, b.booking_id, RATE);
  assert.equal(moved, RATE);
  assert.equal(await getBookingSurplus(c, b.booking_id), 0);
  assert.equal(await wallet(), RATE);
});

test('the release is capped at the cancelled amount, so a genuine prepayment stays on the booking', async () => {
  await setup({ days: 4, paid: 4 * RATE + 10000 });
  await cancelUnpaidServiceInvoice(c, { booking_id: b.booking_id, client_id: b.client_id, amount: RATE, serviceDate: '2026-11-05', reason: 'test' });
  const moved = await releaseCancelledDaySurplus(c, b.booking_id, RATE);
  assert.equal(moved, RATE);
  assert.equal(await getBookingSurplus(c, b.booking_id), 10000);
  assert.equal(await releaseCancelledDaySurplus(c, b.booking_id, 0), 0);
});

test('release works when one tracking row covers the booking payment plus a registration fee', async () => {
  await setup({ days: 2, status: 'COMPLETED' });
  await tx('REGISTRATION_FEE', 'DEBIT', 10000);
  await tx('REGISTRATION_FEE', 'CREDIT', 10000, 'CASH');
  await tx('BOOKING_PAYMENT', 'CREDIT', 4 * RATE, 'CASH');
  await c.query(
    `INSERT INTO booking_payment_tracking (booking_id, client_id, amount_received, payment_method, notes, status, verified_at)
     VALUES ($1, $2, $3, 'CASH', 't', 'VERIFIED', NOW())`, [b.booking_id, b.client_id, 10000 + 4 * RATE]);
  assert.equal(await getBookingSurplus(c, b.booking_id), 2 * RATE);
  const { releaseClosedBookingSurplus } = require('../services/bookingSurplus');
  assert.equal(await releaseClosedBookingSurplus(c, b.booking_id), 2 * RATE);
  assert.equal(await getBookingSurplus(c, b.booking_id), 0);
  assert.equal(await wallet(), 2 * RATE);
  const tr = await c.query(`SELECT amount_received::float AS a FROM booking_payment_tracking WHERE booking_id = $1`, [b.booking_id]);
  assert.equal(tr.rows[0].a, 10000 + 2 * RATE);
});

test('no tracking row at all: the payment is left alone', async () => {
  await setup({ days: 2, status: 'COMPLETED' });
  await tx('BOOKING_PAYMENT', 'CREDIT', 4 * RATE, 'CASH');
  const { releaseClosedBookingSurplus } = require('../services/bookingSurplus');
  assert.equal(await releaseClosedBookingSurplus(c, b.booking_id), 0);
  assert.equal(await wallet(), 0);
});

test('a released surplus pays what the same client owes on another open booking', async () => {
  const r = await c.query(
    `SELECT booking_id FROM bookings b WHERE booking_id <> $1 AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.booking_id = b.booking_id) LIMIT 1`, [b.booking_id]);
  const other = r.rows[0].booking_id;
  await setup({ days: 2, paid: 3 * RATE, status: 'COMPLETED' });
  await c.query(`UPDATE bookings SET client_id = $2, status = 'ACTIVE' WHERE booking_id = $1`, [other, b.client_id]);
  await c.query(`INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, status, notes)
                 VALUES ($1, $2, 'SERVICE_INVOICE', 'DEBIT', $3, 'COMPLETED', 'owed')`, [b.client_id, other, RATE]);
  const { releaseClosedBookingSurplus } = require('../services/bookingSurplus');
  assert.equal(await releaseClosedBookingSurplus(c, b.booking_id), RATE);
  assert.equal(await bookingOwingNow(c, other), 0);
  assert.equal(await wallet(), 0);
});
