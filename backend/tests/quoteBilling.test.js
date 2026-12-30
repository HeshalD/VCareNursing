// A quotation never charges anyone by itself: where it is raised is decided from the request's
// bookings, products are billed only on the quotation's own booking or when it is paid, and a repeat
// transport charge waits for approval.
//   node --test tests/quoteBilling.test.js
// LOCAL development database only. Every test is rolled back.

const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('./fixtures/bookingWorld');
// Receipts and PDFs are made after the response; stub them before the controllers load.
require('../services/receiptService').createPaymentReceipt = async () => ({});
require('../services/regFeeInvoiceDocs').ensureRegFeeInvoiceDocs = async () => {};
const quotes = require('../controllers/quoteController');
quotes.ensureCombinedInvoice = async () => null;
quotes.ensureRegFeeInvoiceRecord = async () => null;
const bookings = require('../controllers/bookingController');
const payments = require('../controllers/paymentTrackingController');
const approvals = require('../services/billingApprovals');
const approvalCtrl = require('../controllers/billingApprovalController');
const { ALL_CHECKS } = require('../services/ledgerHealth');
const { one, all, world, call, wallet, owes } = t;

test.beforeEach(t.start);
test.afterEach(t.stop);
test.after(t.end);

const RATE = [{ item_type: 'CHARGE', description: 'Care Rate', item_subtype: 'RATE_DAILY', quantity: 3, unit_price: 4000 }];

const withRequest = async (opts) => {
  const w = await world(opts);
  w.request_id = (await one(
    `INSERT INTO service_requests (client_id, patient_id, payer_name, payer_mobile, patient_name, service_type, service_model, start_date, status)
     VALUES ($1, $2, 'ZZ Payer', '+94700000000', 'ZZ Patient', 'NURSE', 'LIVE_IN', '2026-12-01', 'BOOKING_CREATED') RETURNING request_id`,
    [w.client_id, w.patient_id])).request_id;
  await t.getClient().query(`UPDATE bookings SET request_id = $2 WHERE booking_id = $1`, [w.booking_id, w.request_id]);
  w.transport_id = (await one(`SELECT product_id FROM products WHERE system_key = 'TRANSPORT'`)).product_id;
  return w;
};
const transport = (w, amount = 1000) => ({ item_type: 'PRODUCT', description: 'Transport Charges', product_id: w.transport_id, quantity: 1, unit_price: amount });
// What the quotation screens do: the service quotation, then its products.
const quote = async (w, { request_id = w.request_id, lines = RATE, products = [transport(w)], user_id } = {}) => {
  const s = await call(quotes.createModularQuotation, w, { body: { request_id, line_items: lines }, user_id });
  assert.equal(s.code, 201, JSON.stringify(s.body));
  const out = { service: s.body.data, routing: s.body.routing };
  if (products.length) {
    const p = await call(quotes.createModularQuotation, w, { body: { quote_type: 'PRODUCT', client_id: w.client_id, linked_quote_id: out.service.quote_id, line_items: products }, user_id });
    assert.equal(p.code, 201, JSON.stringify(p.body));
    out.product = p.body.data;
  }
  return out;
};
const invoices = (w) => all(`SELECT i.*, i.amount::float AS amount FROM invoices i WHERE i.client_id = $1 ORDER BY i.created_at`, [w.client_id]);
const held = (w) => all(`SELECT * FROM billing_approvals WHERE client_id = $1 ORDER BY created_at`, [w.client_id]);
// A quotation that itself became the world's booking, its transport already invoiced there.
const bookedQuote = async (w) => {
  const s = await one(`INSERT INTO quotations (estimate_number, request_id, daily_rate, qty_days, sub_total, total_amount, quote_type, booking_id)
    VALUES ('ZZ-' || floor(random() * 1e9), $1, 4000, 3, 12000, 12000, 'SERVICE', $2) RETURNING *`, [w.request_id, w.booking_id]);
  const p = await call(quotes.createModularQuotation, w, { body: { quote_type: 'PRODUCT', client_id: w.client_id, linked_quote_id: s.quote_id, line_items: [transport(w)] } });
  assert.equal(p.code, 201, JSON.stringify(p.body));
  return { service: s, product: p.body.data, body: p.body };
};
const pay = (w, q, { service = 0, products = 0 }) => call(payments.recordAllocatedPayment, w, {
  params: { quote_id: q.service.quote_id }, body: { amount_received: service + products, allocations: { service, products }, payment_method: 'CASH' } });
const accept = (w, q) => call(quotes.acceptProductQuote, w, { params: { quote_id: q.product.quote_id } });

test('running booking: the quotation goes on that booking and charges nothing', async () => {
  for (const status of ['ACTIVE', 'OVERDUE', 'PAUSED']) {
    const w = await withRequest({ status, end: null });
    const q = await quote(w);
    assert.equal(q.routing.kind, 'BOOKING');
    assert.equal(q.service.quote_purpose, 'BOOKING');
    assert.equal(q.service.booking_id, w.booking_id);
    assert.equal(q.service.request_id, null);
    assert.equal(q.product.booking_id, w.booking_id);
    assert.equal((await invoices(w)).length, 0);
    assert.equal((await held(w)).length, 0);
  }
});

test('finished booking: a new request is made once, and nothing is charged (INV-000254)', async () => {
  for (const status of ['COMPLETED', 'TERMINATED']) {
    const w = await withRequest({ status });
    const q = await quote(w);
    assert.equal(q.routing.kind, 'NEW_REQUEST');
    assert.notEqual(q.service.request_id, w.request_id);
    assert.equal(q.service.booking_id, null);
    const r = await one(`SELECT * FROM service_requests WHERE request_id = $1`, [q.service.request_id]);
    assert.equal(r.client_id, w.client_id);
    assert.equal(r.patient_id, w.patient_id);
    assert.equal(r.continued_from_request_id, w.request_id);
    assert.ok(r.service_request_code && r.start_date);
    assert.equal((await invoices(w)).length, 0);
    const again = await quote(w);
    assert.equal(again.routing.kind, 'REQUEST');
    assert.equal(again.service.request_id, q.service.request_id);
  }
});

test('a refused quotation does not leave a new request behind', async () => {
  const w = await withRequest();
  await t.getClient().query(`UPDATE client_profiles SET reg_fee_status = 'PAID' WHERE client_profile_id = $1`, [w.client_id]);
  const r = await call(quotes.createModularQuotation, w, { body: { request_id: w.request_id, line_items: [{ item_type: 'CHARGE', description: 'Registration Fee', is_registration_fee: true, quantity: 1, unit_price: 10000 }] } });
  assert.equal(r.code, 409);
  assert.equal((await all(`SELECT 1 FROM service_requests WHERE client_id = $1`, [w.client_id])).length, 1);
});

test('not started, cancelled or no booking: an ordinary quotation that charges nothing', async () => {
  for (const status of ['PENDING', 'CANCELLED']) {
    const w = await withRequest({ status, end: null });
    const q = await quote(w);
    assert.equal(q.routing.kind, 'REQUEST');
    assert.equal(q.service.request_id, w.request_id);
    assert.equal(q.service.booking_id, null);
    assert.equal((await invoices(w)).length, 0);
  }
});

test('"bill now" from an old screen is ignored', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  const s = await call(quotes.createModularQuotation, w, { body: { quote_purpose: 'BOOKING', booking_id: w.booking_id, bill_products_now: true, line_items: RATE } });
  const p = await call(quotes.createModularQuotation, w, { body: { quote_type: 'PRODUCT', linked_quote_id: s.body.data.quote_id, line_items: [transport(w)] } });
  assert.equal(p.code, 201, JSON.stringify(p.body));
  assert.equal((await invoices(w)).length, 0);
});

test('transport on the quotation that became the booking is still billed at once; a repeat waits', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  const q = await bookedQuote(w);
  let inv = await invoices(w);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].booking_id, w.booking_id);
  const more = await call(quotes.createModularQuotation, w, { body: { quote_type: 'PRODUCT', client_id: w.client_id, linked_quote_id: q.service.quote_id, line_items: [transport(w, 1500)] } });
  assert.equal(more.code, 201, JSON.stringify(more.body));
  assert.equal(more.body.product_invoicing.held_for_approval.length, 1);
  assert.equal((await invoices(w)).length, 1);
  const h = await held(w);
  assert.equal(h.length, 1);
  assert.equal(h[0].kind, 'SECOND_TRANSPORT');
  assert.equal(h[0].earlier_invoice_id, inv[0].invoice_id);
});

test('two transport lines quoted together are both billed', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  const q = await quote(w, { products: [transport(w), transport(w, 1500)] });
  const a = await accept(w, q);
  assert.equal(a.code, 201, JSON.stringify(a.body));
  assert.deepEqual((await invoices(w)).map((i) => i.amount).sort(), [1000, 1500]);
  assert.equal((await held(w)).length, 0);
});

test('paying a booking quotation bills its transport on that booking', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  const q = await quote(w);
  assert.equal((await accept(w, q)).code, 201);
  const r = await pay(w, q, { service: 12000, products: 1000 });
  assert.equal(r.code, 201, JSON.stringify(r.body));
  const [inv] = await invoices(w);
  assert.equal(inv.status, 'PAID');
  assert.equal(inv.booking_id, w.booking_id);
  assert.equal(await owes(w.booking_id), 0);
  assert.equal(await wallet(w), 12000);
});

test('paid repeat transport: money waits in the wallet, approval bills and pays it', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  await bookedQuote(w);
  const q = await quote(w);
  const a = await accept(w, q);
  assert.equal(a.code, 201, JSON.stringify(a.body));
  assert.equal(a.body.data.held_for_approval.length, 1);
  assert.equal((await one(`SELECT status FROM quotations WHERE quote_id = $1`, [q.product.quote_id])).status, 'SENT');
  const r = await pay(w, q, { service: 12000, products: 1000 });
  assert.equal(r.code, 201, JSON.stringify(r.body));
  // 13,000 in, 1,000 of it paid the first transport invoice that was still owing.
  assert.equal(await wallet(w), 12000);
  assert.equal((await invoices(w)).length, 1);
  const [h] = await held(w);
  const done = await call(approvalCtrl.approve, w, { params: { id: h.approval_id } });
  assert.equal(done.code, 200, JSON.stringify(done.body));
  const inv = await invoices(w);
  assert.equal(inv.length, 2);
  assert.ok(inv.every((i) => i.status === 'PAID' && i.booking_id === w.booking_id));
  assert.equal(await wallet(w), 11000);
  assert.equal(await owes(w.booking_id), 0);
  assert.equal((await call(approvalCtrl.approve, w, { params: { id: h.approval_id } })).code, 409);
  assert.equal((await invoices(w)).length, 2);
});

test('more than the held amount still cannot be put on products', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  await bookedQuote(w);
  const q = await quote(w);
  await accept(w, q);
  assert.equal((await pay(w, q, { products: 5000 })).code, 400);
});

test('a rejected charge is never billed, and staff cannot decide on their own', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  await bookedQuote(w);
  const q = await quote(w, { user_id: w.admin });
  await accept(w, q);
  const [h] = await held(w);
  const own = await call(approvalCtrl.approve, w, { params: { id: h.approval_id }, role: ['COORDINATOR'] });
  assert.equal(own.code, 403);
  const other = (await one(`SELECT user_id FROM staff_profiles WHERE staff_profile_id = $1`, [w.nurse])).user_id;
  const r = await call(approvalCtrl.reject, w, { params: { id: h.approval_id }, user_id: other, role: ['COORDINATOR'], body: { note: 'Same trip' } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  await accept(w, q);
  assert.equal((await invoices(w)).length, 1);
  assert.equal((await held(w))[0].status, 'REJECTED');
  await approvals.sweep(t.db);
  assert.equal((await held(w)).length, 1);
});

test('transport already charged on a booking that never started holds the next booking\'s (INV-000293)', async () => {
  const w = await withRequest({ status: 'PENDING', end: null });
  await bookedQuote(w);
  const q = await quote(w);
  await t.getClient().query(`UPDATE service_requests SET active_quote_id = $2 WHERE request_id = $1`, [w.request_id, q.service.quote_id]);
  const c = await call(bookings.convertToBooking, w, { body: { request_id: w.request_id, quote_id: q.service.quote_id } });
  assert.equal(c.code, 201, JSON.stringify(c.body));
  assert.equal(c.body.data.product_invoicing.held_for_approval.length, 1);
  assert.equal((await invoices(w)).length, 1);
  assert.equal((await held(w))[0].booking_id, c.body.data.booking_id);
});

test('first booking on a new request bills its transport normally', async () => {
  const w = await withRequest();
  await bookedQuote(w);
  const q = await quote(w);
  await t.getClient().query(`UPDATE service_requests SET active_quote_id = $2 WHERE request_id = $1`, [q.service.request_id, q.service.quote_id]);
  const c = await call(bookings.convertToBooking, w, { body: { request_id: q.service.request_id, quote_id: q.service.quote_id } });
  assert.equal(c.code, 201, JSON.stringify(c.body));
  const inv = await invoices(w);
  assert.equal(inv.length, 2);
  assert.equal(inv.filter((i) => i.booking_id === c.body.data.booking_id).length, 1);
  assert.equal((await held(w)).length, 0);
});

test('transport never billed is listed when the booking closes, once', async () => {
  const w = await withRequest({ status: 'ACTIVE', end: null });
  await quote(w);
  await approvals.sweep(t.db);
  assert.equal((await held(w)).length, 0);
  await t.getClient().query(`UPDATE bookings SET status = 'COMPLETED' WHERE booking_id = $1`, [w.booking_id]);
  await approvals.sweep(t.db);
  await approvals.sweep(t.db);
  const h = await held(w);
  assert.equal(h.length, 1);
  assert.equal(h[0].kind, 'UNBILLED_AT_CLOSE');
  const row = (await call(approvalCtrl.list, w)).body.data.find((r) => r.approval_id === h[0].approval_id);
  assert.equal(row.amount, 1000);
  assert.equal((await call(approvalCtrl.approve, w, { params: { id: h[0].approval_id } })).code, 200);
  assert.equal((await invoices(w))[0].booking_id, w.booking_id);
});

test('transport quoted, then booked through another request without it, is listed (Channa)', async () => {
  const w = await withRequest();
  const q = await quote(w);
  await t.getClient().query(`UPDATE quotations SET created_at = '2027-01-10' WHERE quote_id = $1`, [q.product.quote_id]);
  const other = (await one(`INSERT INTO service_requests (client_id, payer_name, payer_mobile, patient_name, service_type) VALUES ($1, 'ZZ', '+94700000000', 'ZZ Patient', 'NURSE') RETURNING request_id`, [w.client_id])).request_id;
  const b = (await one(`INSERT INTO bookings (client_id, patient_id, status, service_model, service_type, start_date, daily_rate, request_id, created_at)
    VALUES ($1, $2, 'ACTIVE', 'LIVE_IN', 'NURSE', '2027-01-10', 4000, $3, '2027-01-10 05:00') RETURNING booking_id`, [w.client_id, w.patient_id, other])).booking_id;
  await approvals.sweep(t.db);
  const h = await held(w);
  assert.equal(h.length, 1);
  assert.equal(h[0].kind, 'QUOTED_NOT_USED');
  assert.equal(h[0].booking_id, b);
  assert.equal((await call(approvalCtrl.approve, w, { params: { id: h[0].approval_id } })).code, 200);
  assert.equal((await invoices(w))[0].booking_id, b);
});

test('Ledger Health does not flag a quotation that charges nobody', async () => {
  const w = await withRequest({ status: 'PENDING', end: null });
  const q = await quote(w);
  const check = ALL_CHECKS.find((c) => c.key === 'products_not_invoiced');
  const flagged = async () => (await check.run()).some((f) => f.entity_id === q.product.quote_id);
  assert.equal(await flagged(), false);
  await t.getClient().query(`UPDATE quotations SET booking_id = $2 WHERE quote_id = $1`, [q.service.quote_id, w.booking_id]);
  assert.equal(await flagged(), true);
});

test('the not-started booking is not offered as an ongoing booking; a running one is', async () => {
  const bq = require('../controllers/bookingQuoteController');
  const w = await withRequest({ status: 'PENDING', end: null });
  const ids = async () => (await call(bq.listQuotableBookings, w, { params: { client_id: w.client_id } })).body.data.map((b) => b.booking_id);
  assert.deepEqual(await ids(), []);
  await t.getClient().query(`UPDATE bookings SET status = 'ACTIVE' WHERE booking_id = $1`, [w.booking_id]);
  assert.deepEqual(await ids(), [w.booking_id]);
});
