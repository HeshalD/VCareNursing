// Staff decide where a client's payment goes: per booking, per charge, and any extra.
//   node --test tests/manualPayments.test.js
// LOCAL development database only. Every test is rolled back.

const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('./fixtures/bookingWorld');
require('../services/receiptService').createPaymentReceipt = async () => ({});
require('../services/regFeeInvoiceDocs').ensureRegFeeInvoiceDocs = async () => {};
const quotes = require('../controllers/quoteController');
quotes.ensureCombinedInvoice = async () => null;
quotes.ensureRegFeeInvoiceRecord = async () => null;
const clientPayments = require('../controllers/clientPaymentController');
const payments = require('../controllers/paymentTrackingController');
const { one, world, call, wallet, owes } = t;

test.beforeEach(t.start);
test.afterEach(t.stop);
test.after(t.end);
const q = (sql, params) => t.getClient().query(sql, params);

const setup = async () => {
  const w = await world({ status: 'ACTIVE', end: null });
  await q(`UPDATE client_profiles SET reg_fee_status = 'PAID' WHERE client_profile_id = $1`, [w.client_id]);
  const other = (await one(
    `INSERT INTO bookings (client_id, patient_id, status, service_model, service_type, start_date, daily_rate, invoicing_mode)
     VALUES ($1, $2, 'ACTIVE', 'LIVE_IN', 'NURSE', '2026-12-01', 4000, 'AUTO') RETURNING booking_id`, [w.client_id, w.patient_id])).booking_id;
  return { w, other };
};
const charge = (w, amount, booking_id = w.booking_id) => q(
  `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, status, notes)
   VALUES ($1, $2, 'SERVICE_INVOICE', 'DEBIT', $3, 'COMPLETED', 'ZZ care')`, [w.client_id, booking_id, amount]);
const record = (w, total_amount, allocations) => call(clientPayments.recordClientPayment, w, {
  params: { client_id: w.client_id }, body: { total_amount, allocations, payment_method: 'CASH' } });

test('one payment is split over two bookings and the wallet exactly as entered', async () => {
  const { w, other } = await setup();
  await charge(w, 20000);
  await charge(w, 7000, other);
  const r = await record(w, 15000, [
    { type: 'BOOKING', booking_id: w.booking_id, amount: 9000 },
    { type: 'BOOKING', booking_id: other, amount: 5000 },
    { type: 'WALLET', amount: 1000 },
  ]);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(await owes(w.booking_id), 11000);
  assert.equal(await owes(other), 2000);
  assert.equal(await wallet(w), 1000);
});

test('a payment without allocations, or that does not add up, records nothing', async () => {
  const { w } = await setup();
  assert.equal((await record(w, 5000)).code, 400);
  assert.equal((await record(w, 5000, [{ type: 'BOOKING', booking_id: w.booking_id, amount: 4000 }])).code, 400);
  assert.equal(await wallet(w), 0);
});

test('quotation payment: the extra goes to the booking staff choose, or stays in the wallet', async () => {
  const { w, other } = await setup();
  await charge(w, 3000);
  await charge(w, 4000, other);
  const s = await call(quotes.createModularQuotation, w, { body: { quote_purpose: 'BOOKING', booking_id: w.booking_id,
    line_items: [{ item_type: 'CHARGE', description: 'Care Rate', item_subtype: 'RATE_DAILY', quantity: 1, unit_price: 50000 }] } });
  assert.equal(s.code, 201, JSON.stringify(s.body));
  const pay = (amount, service, overflow) => call(payments.recordAllocatedPayment, w, { params: { quote_id: s.body.data.quote_id },
    body: { amount_received: amount, allocations: { service }, overflow, payment_method: 'CASH' } });
  const first = await pay(54000, 50000, { type: 'BOOKING_PAYOFF', booking_id: other });
  assert.equal(first.code, 201, JSON.stringify(first.body));
  assert.equal(await owes(other), 0);
  await charge(w, 6000, other);
  const before = await wallet(w);
  assert.equal((await pay(1000, 0, { type: 'WALLET' })).code, 201);
  assert.equal(await wallet(w), before + 1000);
  assert.equal(await owes(other), 6000);
});
