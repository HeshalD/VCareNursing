// Every quotation that moves forward has one combined invoice, under one number, that says how much
// of it is paid. Nobody has to ask for it.
//   node --test tests/combinedInvoices.test.js
// LOCAL development database only. Every test is rolled back.

const test = require('node:test');
const assert = require('node:assert/strict');
const t = require('./fixtures/bookingWorld');
require('../services/receiptService').createPaymentReceipt = async () => ({});
require('../services/regFeeInvoiceDocs').ensureRegFeeInvoiceDocs = async () => {};
// The PDF and its upload are faked: `printed` holds the HTML of each document made.
const printed = [];
let pdfFails = 0;
require('html-pdf-node').generatePdf = async ({ content }) => {
  if (pdfFails > 0) { pdfFails -= 1; throw new Error('ZZ no browser'); }
  printed.push(content);
  return Buffer.from('pdf');
};
require('../config/s3Config').uploadBufferToS3 = async (_b, key) => `https://files.invalid/${key}`;
const quotes = require('../controllers/quoteController');
quotes.ensureRegFeeInvoiceRecord = async () => null;
const bookings = require('../controllers/bookingController');
const payments = require('../controllers/paymentTrackingController');
const { invoiceFigures } = require('../services/combinedInvoices');
const { one, world, call } = t;

test.beforeEach(() => { printed.length = 0; pdfFails = 0; return t.start(); });
test.afterEach(t.stop);
test.after(t.end);
const q = (sql, params) => t.getClient().query(sql, params);

const setup = async ({ transport = 1000, ...opts } = {}) => {
  const w = await world(opts);
  await q(`UPDATE client_profiles SET reg_fee_status = 'PAID' WHERE client_profile_id = $1`, [w.client_id]);
  w.request_id = (await one(
    `INSERT INTO service_requests (client_id, patient_id, payer_name, payer_mobile, patient_name, service_type, service_model, start_date, status)
     VALUES ($1, $2, 'ZZ Payer', '+94700000000', 'ZZ Patient', 'NURSE', 'LIVE_IN', '2026-12-01', 'PENDING') RETURNING request_id`, [w.client_id, w.patient_id])).request_id;
  const s = await call(quotes.createModularQuotation, w, { body: { request_id: w.request_id, line_items: [{ item_type: 'CHARGE', description: 'Care Rate', item_subtype: 'RATE_DAILY', quantity: 3, unit_price: 4000 }] } });
  assert.equal(s.code, 201, JSON.stringify(s.body));
  w.quote_id = s.body.data.quote_id;
  await q(`UPDATE service_requests SET active_quote_id = $2 WHERE request_id = $1`, [w.request_id, w.quote_id]);
  if (transport) {
    const product_id = (await one(`SELECT product_id FROM products WHERE system_key = 'TRANSPORT'`)).product_id;
    const p = await call(quotes.createModularQuotation, w, { body: { quote_type: 'PRODUCT', client_id: w.client_id, linked_quote_id: w.quote_id,
      line_items: [{ item_type: 'PRODUCT', description: 'Transport Charges', product_id, quantity: 1, unit_price: transport }] } });
    assert.equal(p.code, 201, JSON.stringify(p.body));
    w.product_quote_id = p.body.data.quote_id;
  }
  return w;
};
const pay = async (w, { service = 0, products = 0 }) => {
  if (products) await call(quotes.acceptProductQuote, w, { params: { quote_id: w.product_quote_id } });
  const r = await call(payments.recordAllocatedPayment, w, {
    params: { quote_id: w.quote_id }, body: { amount_received: service + products, allocations: { service, products }, payment_method: 'CASH' } });
  assert.equal(r.code, 201, JSON.stringify(r.body));
};
const convert = async (w) => {
  const r = await call(bookings.convertToBooking, w, { body: { request_id: w.request_id, quote_id: w.quote_id } });
  assert.equal(r.code, 201, JSON.stringify(r.body));
};
const row = (w) => one(`SELECT invoice_code, invoice_pdf_url, invoice_doc_state, invoice_generated_at FROM quotations WHERE quote_id = $1`, [w.quote_id]);
// The document is made after the response: wait for it without asking for it.
const settled = async (w) => {
  for (let i = 0; i < 100; i += 1) {
    const f = (await invoiceFigures([w.quote_id])).get(w.quote_id);
    if (f.invoice_pdf_url && f.invoice_doc_state === f.state) return f;
    await new Promise((r) => { setTimeout(r, 20); });
  }
  throw new Error('no up-to-date invoice was made');
};
const text = (html) => html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('a part payment makes the invoice, marked partially paid; the rest updates the same one to paid', async () => {
  const w = await setup();
  await pay(w, { service: 5000 });
  const first = await settled(w);
  assert.equal(first.payment_status, 'PARTIAL');
  assert.match(text(printed.at(-1)), /Partially paid.*Paid LKR5,000\.00 Balance Due LKR8,000\.00/);
  await pay(w, { service: 7000, products: 1000 });
  const second = await settled(w);
  assert.equal(second.payment_status, 'PAID');
  assert.equal(second.invoice_code, first.invoice_code);
  assert.deepEqual(second.invoice_generated_at, first.invoice_generated_at);
  assert.match(text(printed.at(-1)), /Balance Due LKR0\.00/);
  const list = await call(quotes.listCombinedInvoices, w, { query: { client_id: w.client_id } });
  assert.deepEqual(list.body.data.map((i) => [i.total_amount, i.amount_paid, i.balance, i.payment_status]), [[13000, 13000, 0, 'PAID']]);
});

test('paying only the transport makes it too', async () => {
  const w = await setup();
  await pay(w, { products: 1000 });
  assert.equal((await settled(w)).payment_status, 'PARTIAL');
});

test('a booking made without any payment has its invoice, marked unpaid', async () => {
  const w = await setup();
  await convert(w);
  assert.equal((await settled(w)).payment_status, 'PENDING');
  assert.match(text(printed.at(-1)), /Unpaid.*Balance Due LKR13,000\.00/);
});

test('transport paid from the wallet with this quotation\'s own money is not counted twice', async () => {
  const w = await setup();
  await pay(w, { service: 5000 });
  await convert(w);
  assert.equal(Number((await one(`SELECT COALESCE(SUM(ip.amount), 0) AS n FROM invoice_payments ip JOIN invoices i USING (invoice_id) WHERE i.quote_id = $1`, [w.product_quote_id])).n), 1000);
  const receipt = (amount) => q(`INSERT INTO payment_receipts (receipt_code, client_id, source_type, source_id, total_amount, payment_method, line_items)
    VALUES ('ZZR-' || floor(random() * 1e9), $1, 'QUOTE_PAYMENT', $2, $3, 'CASH', '[]')`, [w.client_id, w.quote_id, amount]);
  await receipt(5000);
  assert.equal((await settled(w)).paid, 5000);
  await receipt(1000);
  assert.equal((await invoiceFigures([w.quote_id])).get(w.quote_id).paid, 6000);
});

test('a quotation that has not moved forward has none', async () => {
  const w = await setup();
  assert.equal(await quotes.ensureCombinedInvoice(w.quote_id), null);
  assert.equal((await row(w)).invoice_code, null);
  assert.equal((await call(quotes.sendCombinedInvoice, w, { params: { quote_id: w.quote_id } })).code, 400);
});

test('a quotation on a running booking has one when it is paid, not before', async () => {
  const w = await world({ status: 'ACTIVE', end: null });
  const s = await call(quotes.createModularQuotation, w, { body: { quote_purpose: 'BOOKING', booking_id: w.booking_id, line_items: [{ item_type: 'CHARGE', description: 'Care Rate', item_subtype: 'RATE_DAILY', quantity: 3, unit_price: 4000 }] } });
  assert.equal(s.code, 201, JSON.stringify(s.body));
  w.quote_id = s.body.data.quote_id;
  assert.equal(await quotes.ensureCombinedInvoice(w.quote_id), null);
  await pay(w, { service: 4000 });
  assert.equal((await settled(w)).payment_status, 'PARTIAL');
  assert.match(text(printed.at(-1)), /on this invoice are an advance payment/);
});

test('two requests at once give one number, and a failed PDF is retried under it', async () => {
  const w = await setup();
  await convert(w);
  await settled(w);
  await q(`UPDATE quotations SET invoice_code = NULL, invoice_pdf_url = NULL, invoice_doc_state = NULL WHERE quote_id = $1`, [w.quote_id]);
  printed.length = 0;
  pdfFails = 1;
  const [a, b, c] = await Promise.allSettled([1, 2, 3].map(() => quotes.ensureCombinedInvoice(w.quote_id)));
  assert.equal(a.status, 'rejected');
  assert.equal(b.value.invoice_code, c.value.invoice_code);
  assert.equal(b.value.invoice_code, (await row(w)).invoice_code);
  assert.equal(printed.length, 1);
});

test('the sweep makes a missing invoice, updates one after a payment is removed, and leaves old ones alone', async () => {
  const services = require('../services/combinedInvoices');
  const w = await setup();
  await convert(w);
  await settled(w);
  const figures = async () => (await invoiceFigures([w.quote_id])).get(w.quote_id);
  // Only this test's quotation: everything else in the local copy looks up to date.
  await q(`UPDATE payment_tracking SET verified_at = '2026-01-01' WHERE quote_id <> $1`, [w.quote_id]);
  await q(`UPDATE bookings SET created_at = '2026-01-01' WHERE booking_id <> (SELECT booking_id FROM quotations WHERE quote_id = $1)`, [w.quote_id]);
  const blank = `UPDATE quotations SET invoice_code = NULL, invoice_pdf_url = NULL, invoice_doc_state = NULL WHERE quote_id = $1`;
  const madeAt = (at) => q(`UPDATE bookings SET created_at = $2 WHERE booking_id = (SELECT booking_id FROM quotations WHERE quote_id = $1)`, [w.quote_id, at]);

  await q(blank, [w.quote_id]);
  await madeAt('2026-11-01');
  await services.sweepCombinedInvoices();
  assert.equal((await figures()).invoice_code, null);

  await madeAt('2027-01-02');
  await services.sweepCombinedInvoices();
  const made = await figures();
  assert.ok(made.invoice_pdf_url);

  await pay(w, { service: 5000 });
  await settled(w);
  await q(`DELETE FROM payment_tracking WHERE quote_id = $1`, [w.quote_id]);
  await services.sweepCombinedInvoices();
  const after = await figures();
  assert.equal(after.invoice_doc_state, after.state);
  assert.equal(after.payment_status, 'PENDING');
  assert.equal(after.invoice_code, made.invoice_code);
});

test('editing the lines of a booked quotation keeps its number', async () => {
  const w = await setup({ transport: 0 });
  await convert(w);
  const before = await settled(w);
  // This controller sends BEGIN / COMMIT through db.query, which would end the test's own transaction.
  const query = t.db.query;
  t.db.query = (sql, params) => query({ BEGIN: 'SAVEPOINT edit', COMMIT: 'RELEASE SAVEPOINT edit', ROLLBACK: 'ROLLBACK TO SAVEPOINT edit' }[sql] || sql, params);
  const r = await call(quotes.updateQuoteLineItems, w, { params: { quote_id: w.quote_id }, body: { line_items: [{ item_type: 'CHARGE', description: 'Care Rate', item_subtype: 'RATE_DAILY', quantity: 2, unit_price: 4000 }] } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const after = await settled(w);
  assert.equal(after.invoice_code, before.invoice_code);
  assert.equal(after.total, 8000);
});
