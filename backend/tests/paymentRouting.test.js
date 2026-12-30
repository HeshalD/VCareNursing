// The system decides where a client's payment goes: staff enter an amount.
//   node --test tests/paymentRouting.test.js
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
const approvals = require('../controllers/billingApprovalController');
const { decide, planPayment } = require('../services/paymentRouting');
const { deleteReceiptPayment, editReceiptPayment } = require('../services/paymentEdits');
const { one, all, world, call, wallet, owes } = t;

test.beforeEach(t.start);
test.afterEach(t.stop);
test.after(t.end);
const q = (sql, params) => t.getClient().query(sql, params);

const RATE = (total) => [{ item_type: 'CHARGE', description: 'Care Rate', item_subtype: 'RATE_DAILY', quantity: 1, unit_price: total }];
const setup = async (opts) => {
  const w = await world({ status: 'ACTIVE', end: null, ...opts });
  await q(`UPDATE client_profiles SET reg_fee_status = 'PAID' WHERE client_profile_id = $1`, [w.client_id]);
  w.transport_id = (await one(`SELECT product_id FROM products WHERE system_key = 'TRANSPORT'`)).product_id;
  return w;
};
const request = async (w) => (await one(
  `INSERT INTO service_requests (client_id, patient_id, payer_name, payer_mobile, patient_name, service_type, service_model, start_date, status)
   VALUES ($1, $2, 'ZZ Payer', '+94700000000', 'ZZ Patient', 'NURSE', 'LIVE_IN', '2026-12-01', 'PENDING') RETURNING request_id`, [w.client_id, w.patient_id])).request_id;
const charge = (w, amount, booking_id = w.booking_id) => q(
  `INSERT INTO transactions (client_id, booking_id, category, transaction_type, amount, status, notes)
   VALUES ($1, $2, 'SERVICE_INVOICE', 'DEBIT', $3, 'COMPLETED', 'ZZ care')`, [w.client_id, booking_id, amount]);
const secondBooking = async (w, status = 'ACTIVE') => (await one(
  `INSERT INTO bookings (client_id, patient_id, status, service_model, service_type, start_date, daily_rate, invoicing_mode)
   VALUES ($1, $2, $3, 'LIVE_IN', 'NURSE', '2026-12-01', 4000, 'AUTO') RETURNING booking_id`, [w.client_id, w.patient_id, status])).booking_id;
const quote = async (w, { care = 116000, transport = 0, request_id } = {}) => {
  const s = await call(quotes.createModularQuotation, w, { body: request_id ? { request_id, line_items: RATE(care) } : { quote_purpose: 'BOOKING', booking_id: w.booking_id, line_items: RATE(care) } });
  assert.equal(s.code, 201, JSON.stringify(s.body));
  const out = { service: s.body.data };
  if (transport) {
    const p = await call(quotes.createModularQuotation, w, { body: { quote_type: 'PRODUCT', client_id: w.client_id, linked_quote_id: out.service.quote_id,
      line_items: [{ item_type: 'PRODUCT', description: 'Transport Charges', product_id: w.transport_id, quantity: 1, unit_price: transport }] } });
    assert.equal(p.code, 201, JSON.stringify(p.body));
    out.product = p.body.data;
  }
  return out;
};
const record = (w, amount, body = {}) => call(clientPayments.recordClientPayment, w, { params: { client_id: w.client_id }, body: { total_amount: amount, payment_method: 'CASH', ...body } });
const plan = (w, amount, extra = {}) => planPayment(t.getClient(), { client_id: w.client_id, amount, ...extra });
const quotePaid = async (id) => Number((await one(`SELECT COALESCE(SUM(amount_received), 0) AS n FROM payment_tracking WHERE quote_id = $1`, [id])).n);
const invoices = (w) => all(`SELECT * FROM invoices WHERE client_id = $1 AND category = 'PRODUCT' ORDER BY created_at`, [w.client_id]);
const moneyIn = async (w) => Number((await one(`SELECT COALESCE(SUM(amount), 0) AS n FROM transactions WHERE client_id = $1 AND transaction_type = 'CREDIT' AND payment_method = 'CASH'`, [w.client_id])).n);
const receiptFor = async (w, type, id, total) => (await one(
  `INSERT INTO payment_receipts (receipt_code, client_id, source_type, source_id, total_amount, payment_method, line_items)
   VALUES ('ZZR-' || floor(random() * 1e9), $1, $2, $3, $4, 'CASH', '[]') RETURNING receipt_id`, [w.client_id, type, id, total])).receipt_id;

test('paying a booking quotation marks it paid and bills its transport (EST-1867 / EST-7521)', async () => {
  const w = await setup();
  await charge(w, 20000);
  const a = await quote(w, { care: 116000, transport: 1500 });
  const r = await record(w, 117500);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(await quotePaid(a.service.quote_id), 116000);
  const inv = await invoices(w);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].status, 'PAID');
  assert.equal(inv[0].booking_id, w.booking_id);
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 96000);
  assert.equal(await moneyIn(w), 117500);
});

test('paying only the care part still bills the transport, and pays it', async () => {
  const w = await setup();
  const a = await quote(w, { care: 116000, transport: 1500 });
  const r = await record(w, 116000);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(await quotePaid(a.service.quote_id), 116000);
  assert.equal((await invoices(w)).length, 1);
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await moneyIn(w), 116000);
});

test('one running booking: debts first, the rest is kept for it', async () => {
  const w = await setup();
  await charge(w, 12000);
  const r = await record(w, 50000);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(r.body.record.allocations[0].allocation_type, 'BOOKING');
  assert.equal(r.body.record.review_status, null);
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 38000);
  assert.equal(Number((await t.booking(w)).wallet_earmarked), 38000);
});

test('a finished booking is only paid what it owes; the extra is listed to check', async () => {
  const w = await setup({ status: 'COMPLETED', end: '2026-12-05' });
  await charge(w, 13500);
  const r = await record(w, 14300);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 800);
  assert.equal(r.body.record.review_reason, 'EXTRA');
});

test('a quotation not booked yet: paid in part, and a running booking\'s debt is cleared first', async () => {
  const w = await setup();
  await charge(w, 5000);
  const a = await quote(w, { care: 60000, request_id: await request(w) });
  const p = await plan(w, 60000);
  assert.equal(p.kind, 'QUOTE');
  const r = await record(w, 60000);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(await quotePaid(a.service.quote_id), 60000);
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 55000);
});

test('two running bookings: staff are asked, only then; "not sure" is kept safe and listed', async () => {
  const w = await setup();
  const other = await secondBooking(w);
  await charge(w, 20000);
  await charge(w, 7000, other);
  assert.deepEqual((await plan(w, 7000)).parts, [{ booking_id: other, amount: 7000 }]); // exact: no question
  const asked = await record(w, 9000);
  assert.equal(asked.code, 409);
  assert.equal(asked.body.plan.options.length, 2);
  assert.equal(await moneyIn(w), 0);
  assert.equal((await record(w, 9000, { booking_id: other })).code, 201);
  assert.equal(await owes(other), 0);
  await charge(w, 5000, other);
  const unsure = await record(w, 3000, { unsure: true });
  assert.equal(unsure.code, 201, JSON.stringify(unsure.body));
  assert.equal(unsure.body.record.review_status, 'PENDING');
});

test('a payment nothing matches is listed; putting it on a booking pays the booking, and it can still be deleted', async () => {
  const w = await setup();
  const other = await secondBooking(w);
  await charge(w, 20000);
  await charge(w, 20000, other);
  const rec = (await record(w, 6000, { unsure: true })).body.record;
  const list = (await call(approvals.listPayments, w)).body.data.filter((x) => x.client_id === w.client_id);
  assert.equal(list.length, 1);
  assert.equal(list[0].bookings.length, 2);
  const self = await call(approvals.resolvePayment, w, { params: { id: rec.record_id }, body: { booking_id: other }, role: ['ACCOUNTS'] });
  assert.equal(self.code, 403);
  const ok = await call(approvals.resolvePayment, w, { params: { id: rec.record_id }, body: { booking_id: other } });
  assert.equal(ok.code, 200, JSON.stringify(ok.body));
  assert.equal(await owes(other), 14000);
  assert.equal(await wallet(w), 0);
  assert.equal((await call(approvals.resolvePayment, w, { params: { id: rec.record_id }, body: {} })).code, 404);
  await deleteReceiptPayment({ receipt_id: await receiptFor(w, 'CLIENT_PAYMENT', rec.record_id, 6000), reason: 'test', actor: { user_id: w.admin, name: 'ZZ' } });
  assert.equal(await owes(other), 20000);
  assert.equal(await wallet(w), 0);
});

test('nothing at all: wallet, and listed', async () => {
  const w = await setup({ status: 'COMPLETED', end: '2026-12-05' });
  const r = await record(w, 4200);
  assert.equal(r.code, 201);
  assert.equal(r.body.record.review_reason, 'UNMATCHED');
  assert.equal(await wallet(w), 4200);
});

test('quotation window: the extra clears a debt when there is one, and never blocks the payment', async () => {
  const w = await setup();
  await charge(w, 20000);
  const a = await quote(w, { care: 50000 });
  const payments = require('../controllers/paymentTrackingController');
  const pay = (amount, service) => call(payments.recordAllocatedPayment, w, { params: { quote_id: a.service.quote_id },
    body: { amount_received: amount, allocations: { service }, overflow: { type: 'WALLET', clear_debt: true }, payment_method: 'CASH' } });
  const r = await pay(60000, 50000);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 40000);
  const other = await secondBooking(w);
  await charge(w, 4000, other);
  assert.equal((await pay(10000, 0)).code, 201);
  assert.equal(await owes(other), 0);
  assert.equal(await wallet(w), 46000);
});

test('deleting an automatic quotation payment puts everything back', async () => {
  const w = await setup();
  await charge(w, 20000);
  const a = await quote(w, { care: 50000, transport: 1500 });
  const r = await record(w, 51500);
  assert.equal(r.code, 201, JSON.stringify(r.body));
  await deleteReceiptPayment({ receipt_id: await receiptFor(w, 'QUOTE_PAYMENT', r.body.data.payment_id, 51500), reason: 'test', actor: { user_id: w.admin, name: 'ZZ' } });
  assert.equal(await quotePaid(a.service.quote_id), 0);
  assert.equal(await wallet(w), 0);
  assert.equal(await moneyIn(w), 0);
  assert.equal(await owes(w.booking_id), 21500);
});

test('the amount of an automatic booking payment can still be edited', async () => {
  const w = await setup();
  await charge(w, 12000);
  const rec = (await record(w, 50000)).body.record;
  await editReceiptPayment({ receipt_id: await receiptFor(w, 'CLIENT_PAYMENT', rec.record_id, 50000), changes: { total_amount: 10000 }, reason: 'typo', actor: { user_id: w.admin, name: 'ZZ' } });
  assert.equal(await owes(w.booking_id), 2000);
  assert.equal(await wallet(w), 0);
});

test('the plan shown is the plan recorded: a change in between records nothing', async () => {
  const w = await setup();
  await charge(w, 12000);
  const shown = await plan(w, 50000);
  await quote(w, { care: 50000 });
  const r = await record(w, 50000, { plan_key: shown.key });
  assert.equal(r.code, 409);
  assert.equal(r.body.plan.kind, 'QUOTE');
  assert.equal(await moneyIn(w), 0);
  assert.equal((await record(w, 50000, { plan_key: r.body.plan.key })).code, 201);
});

test('repeat transport on a paid quotation waits; its money stays in the wallet', async () => {
  const w = await setup();
  await record(w, 1000 + (await quote(w, { care: 30000, transport: 1000 })).service.total_amount * 1);
  assert.equal((await invoices(w)).length, 1);
  const b = await quote(w, { care: 40000, transport: 1500 });
  const p = await plan(w, 41500);
  assert.equal(p.quote_id, b.service.quote_id);
  assert.ok(p.lines.some((l) => /waiting for approval/.test(l.label) && l.amount === 1500), JSON.stringify(p.lines));
  const r = await record(w, 41500, { plan_key: p.key });
  assert.equal(r.code, 201, JSON.stringify(r.body));
  assert.equal((await invoices(w)).length, 1);
  assert.equal(await moneyIn(w), 72500);
  assert.equal(await wallet(w), 71500);
});

test('a registration fee already settled is never charged again through an old quotation', async () => {
  const w = await setup();
  const a = await quote(w, { care: 30000 });
  await q(`INSERT INTO quote_line_items (quote_id, item_type, description, is_registration_fee, quantity, unit_price, amount) VALUES ($1, 'CHARGE', 'Registration Fee', true, 1, 5000, 5000)`, [a.service.quote_id]);
  await q(`UPDATE quotations SET total_amount = 35000 WHERE quote_id = $1`, [a.service.quote_id]);
  const p = await plan(w, 35000);
  assert.equal(p.kind, 'BOOKINGS');
  assert.equal((await record(w, 35000)).code, 201);
  assert.equal((await all(`SELECT 1 FROM transactions WHERE client_id = $1 AND category::text = 'REGISTRATION_FEE'`, [w.client_id])).length, 0);
});

test('decide: equal amounts on two care requests are asked; the newest wins within one', () => {
  const quoteRow = (id, request_id, extra = {}) => ({ quote_id: id, booking_id: null, request_id, purpose: 'REQUEST', recent: true, first_payment: false, totals: [100], ...extra });
  assert.deepEqual(decide({ amount: 100, bookings: [], quotes: [quoteRow('new', 'r1'), quoteRow('old', 'r1')] }), { kind: 'QUOTE', quote_id: 'new' });
  assert.equal(decide({ amount: 100, bookings: [], quotes: [quoteRow('a', 'r1'), quoteRow('b', 'r2')] }).kind, 'ASK');
  // An old quotation is not a home for an amount it never asked for.
  assert.equal(decide({ amount: 40, bookings: [], quotes: [quoteRow('a', 'r1', { recent: false })] }).kind, 'WALLET');
  assert.equal(decide({ amount: 40, bookings: [], quotes: [], target: { booking_id: 'gone' } }).kind, 'GONE');
});
