// services/paymentRouting.js
// Works out what a client's payment is for, so the person recording it only enters the amount. The
// money then goes through one of the two existing recorders, so receipts, editing, voiding and
// deleting work as they always have:
//   QUOTE     a quotation payment (paymentTrackingController.recordAllocatedPayment), split by
//             splitQuotePayment: registration fee, one-off charges, care, then products.
//   BOOKINGS  a client payment (clientPaymentController.recordClientPayment). The booking's
//             registration fee, product invoices and unpaid days are cleared first, and the rest is
//             kept for its coming days.
//   WALLET    nothing matched. Safe in the wallet, and listed for a trusted person to check.
//   ASK       more than one thing fits. Staff pick one, or say they are not sure (= WALLET).

const OPEN = ['SCHEDULED', 'ACTIVE', 'PAUSED', 'OVERDUE'];
const CLOSED = ['COMPLETED', 'TERMINATED'];
// An amount that differs from the quotation only counts as a part payment of a recent quotation.
const RECENT_DAYS = 30;

const cents = (n) => Math.round((Number(n) || 0) * 100) / 100;
const same = (a, b) => Math.abs(a - b) < 1;

// A quotation with no booking of its own belongs to its request's booking only when that is certain:
// the request has a single live booking and no other quotation claims it.
const soleBookingSql = (q) => `(SELECT sb.booking_id FROM bookings sb
  WHERE sb.request_id = ${q}.request_id AND ${q}.booking_id IS NULL AND sb.status::text <> 'CANCELLED'
    AND NOT EXISTS (SELECT 1 FROM bookings ob WHERE ob.request_id = sb.request_id AND ob.booking_id <> sb.booking_id AND ob.status::text <> 'CANCELLED')
    AND NOT EXISTS (SELECT 1 FROM quotations oq WHERE oq.booking_id = sb.booking_id AND oq.quote_type = 'SERVICE' AND oq.quote_id <> ${q}.quote_id))`;

async function bookingOfQuote(executor, quoteId) {
  const r = await executor.query(
    `SELECT COALESCE(q.booking_id, ${soleBookingSql('q')}) AS booking_id FROM quotations q WHERE q.quote_id = $1`, [quoteId]);
  return r.rows[0]?.booking_id || null;
}

// What is still due on a service quotation, by bucket. `held` is transport that waits for approval (or
// will, once billed): the client was quoted it, but it is not due yet.
async function quoteDue(executor, quoteId) {
  // Lazy: these modules depend on each other.
  const { getCustomChargeStatus } = require('../controllers/paymentTrackingController');
  const { unbilledLineIds, loadBillableLines, bookingOfProductQuote } = require('../controllers/quoteController');
  const { repeatTransport } = require('./billingApprovals');
  const { lineItemDuplicateSql } = require('../controllers/invoiceController');
  const { quotePaid } = require('./bookingQuotes');

  const q = (await executor.query(
    `SELECT q.quote_id, q.total_amount, q.reg_fee_voided_at IS NOT NULL AS fee_voided,
            COALESCE((SELECT SUM(li.amount) FROM quote_line_items li WHERE li.quote_id = q.quote_id AND li.is_registration_fee = true), 0) AS fee
     FROM quotations q WHERE q.quote_id = $1`, [quoteId])).rows[0];
  const paid = await quotePaid(executor, quoteId);
  const reg = Math.max(cents(q.fee - paid.cash), 0);
  const service = Math.max(cents(q.total_amount - paid.total - reg), 0);
  // Never more than the quotation still asks for (an earlier payment may not have been split by charge).
  let left = service;
  const custom = [];
  for (const c of await getCustomChargeStatus(executor, quoteId)) {
    const amount = Math.min(cents(c.remaining), left);
    if (amount > 0.005) custom.push({ line_item_id: c.line_item_id, description: c.description, amount });
    left = cents(left - amount);
  }

  let products = 0;
  let invoiced = 0; // the part of products that already has an invoice
  let held = 0;
  const pq = (await executor.query(
    `SELECT * FROM quotations WHERE linked_quote_id = $1 AND quote_type = 'PRODUCT' AND COALESCE(status, '') <> 'REJECTED'`, [quoteId])).rows[0];
  if (pq) {
    const open = (await executor.query(
      `SELECT COALESCE(SUM(inv.amount - COALESCE((SELECT SUM(ip.amount) FROM invoice_payments ip WHERE ip.invoice_id = inv.invoice_id), 0)), 0) AS due
       FROM invoices inv WHERE inv.quote_id = $1 AND inv.status::text NOT IN ('PAID', 'CANCELLED')
         AND (inv.category <> 'LINE_ITEM' OR (NOT ${lineItemDuplicateSql('inv')} AND $2 = 'ACCEPTED'))`, [pq.quote_id, pq.status])).rows[0];
    invoiced = Math.max(cents(open.due), 0);
    products = invoiced;
    const unbilled = new Set(await unbilledLineIds(executor, pq.quote_id));
    const bookingId = await bookingOfProductQuote(executor, pq);
    for (const line of (await loadBillableLines(executor, pq.quote_id)).filter((l) => unbilled.has(l.line_item_id))) {
      const amount = cents(Number(line.amount) + (line.product_type === 'RENTAL' ? Number(line.deposit_amount) || 0 : 0));
      if (await repeatTransport(executor, { quote: pq, line, bookingId })) held = cents(held + amount);
      else products = cents(products + amount);
    }
  }
  return { reg, custom, care: left, products, invoiced, held, fee_voided: q.fee_voided, product_quote_id: pq?.quote_id || null };
}

const dueTotal = (d) => cents(d.reg + d.custom.reduce((s, c) => s + c.amount, 0) + d.care + d.products);

// Registration fee, one-off charges, care, products; whatever is beyond that goes to the wallet.
function splitQuotePayment(due, amount) {
  let left = cents(amount);
  const take = (max) => { const n = cents(Math.min(left, max)); left = cents(left - n); return n; };
  const reg_fee = take(due.reg);
  const custom = {};
  for (const c of due.custom) { const n = take(c.amount); if (n > 0) custom[c.line_item_id] = n; }
  const service = take(due.care);
  const products = take(due.products);
  return { allocations: { reg_fee, custom, service, products }, overflow: left };
}

// ── The decision ─────────────────────────────────────────────────────────────────────
// Pure, so it can be replayed on past payments. `bookings`: { booking_id, status, owed }.
// `quotes`, newest first: { quote_id, booking_id, request_id, purpose, recent, first_payment, totals }.
// `target` is what staff picked: { booking_id } or { quote_id }.
function decide({ amount, bookings, quotes, target = null, unsure = false }) {
  const quoteTo = (q) => ({ kind: 'QUOTE', quote_id: q.quote_id });
  const wallet = (review) => ({ kind: 'WALLET', review });
  const ask = (options) => (unsure ? wallet('UNSURE') : { kind: 'ASK', options });
  const exact = (q) => q.totals.some((t) => t > 0.5 && same(t, amount));
  const groupOf = (q) => q.booking_id || `request:${q.request_id}`;
  const newestPerGroup = (list) => [...list.reduce((m, q) => (m.has(groupOf(q)) ? m : m.set(groupOf(q), q)), new Map()).values()];
  const optionOf = (x) => (x.quote_id ? { quote_id: x.quote_id } : { booking_id: x.booking_id });

  // Everything goes to one open booking, through its quotation when the payment is for that.
  const toBooking = (b) => {
    const own = quotes.filter((q) => q.booking_id === b.booking_id);
    const q = own.find(exact)
      // More than the booking owes can only be an advance: the one last asked for. Or it is the first
      // money on a booking, which is for the quotation the booking came from.
      || own.find((x) => (x.purpose === 'BOOKING' ? x.recent && amount > b.owed + 1 : x.first_payment));
    if (q) return quoteTo(q);
    if (CLOSED.includes(b.status)) return clear([b]);
    return { kind: 'BOOKINGS', parts: [{ booking_id: b.booking_id, amount: cents(amount) }], rest: 0, review: null };
  };
  // Closed bookings only take what they owe; anything beyond that is left in the wallet to be checked.
  const clear = (list) => {
    let left = cents(amount);
    const parts = [];
    for (const b of list) {
      const n = cents(Math.min(left, b.owed));
      if (n > 0.005) parts.push({ booking_id: b.booking_id, amount: n });
      left = cents(left - n);
    }
    if (parts.length === 0) return wallet('UNMATCHED');
    return { kind: 'BOOKINGS', parts, rest: left > 0.005 ? left : 0, review: left > 1 ? 'EXTRA' : null };
  };

  if (target?.quote_id) {
    const q = quotes.find((x) => x.quote_id === target.quote_id);
    return q ? quoteTo(q) : { kind: 'GONE' };
  }
  if (target?.booking_id) {
    const b = bookings.find((x) => x.booking_id === target.booking_id);
    return b ? toBooking(b) : { kind: 'GONE' };
  }

  // 1. The amount is exactly what one quotation or one booking asks for.
  const matches = newestPerGroup(quotes.filter(exact));
  for (const b of bookings) {
    if (b.owed > 0.5 && same(b.owed, amount) && !matches.some((q) => q.booking_id === b.booking_id)) matches.push(b);
  }
  if (matches.length === 1) return matches[0].quote_id ? quoteTo(matches[0]) : toBooking(matches[0]);
  if (matches.length > 1) return ask(matches.map(optionOf));

  const open = bookings.filter((b) => OPEN.includes(b.status));
  const waiting = newestPerGroup(quotes.filter((q) => q.recent && !open.some((b) => b.booking_id === q.booking_id)));

  // 2. Care is running.
  if (open.length === 1) {
    if (open[0].owed < 1 && waiting.length > 0) return ask([open[0], ...waiting].map(optionOf));
    return toBooking(open[0]);
  }
  if (open.length > 1) {
    const owing = open.filter((b) => b.owed > 1);
    if (owing.length === 1 && amount <= owing[0].owed) return toBooking(owing[0]);
    return ask([...open, ...waiting].map(optionOf));
  }

  // 3. Nothing is running: a part payment on what was just quoted, or old debts.
  const owing = bookings.filter((b) => CLOSED.includes(b.status) && b.owed > 1);
  if (waiting.length === 1 && owing.length === 0) return quoteTo(waiting[0]);
  if (waiting.length > 0) return ask([...waiting, ...owing].map(optionOf));
  if (owing.length === 1 || (owing.length > 1 && amount >= owing.reduce((s, b) => s + b.owed, 0) - 1)) return clear(owing);
  if (owing.length > 1) return ask(owing.map(optionOf));
  return wallet('UNMATCHED');
}

// ── Loading ──────────────────────────────────────────────────────────────────────────
async function loadBookings(executor, clientId) {
  const { bookingArrears } = require('./bookingQuotes');
  const rows = (await executor.query(
    `SELECT b.booking_id, b.booking_code, b.status::text AS status,
            NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name
     FROM bookings b LEFT JOIN patient_profiles p ON p.patient_id = b.patient_id
     WHERE b.client_id = $1 AND b.status::text = ANY($2) ORDER BY b.created_at`,
    [clientId, [...OPEN, ...CLOSED]])).rows;
  for (const b of rows) b.owed = await bookingArrears(executor, b.booking_id);
  return rows;
}

async function loadQuotes(executor, clientId) {
  const rows = (await executor.query(
    `SELECT x.*, NOT EXISTS (SELECT 1 FROM transactions t WHERE (t.earmarked_booking_id = x.booking_id OR t.booking_id = x.booking_id)
                               AND t.transaction_type = 'CREDIT' AND t.status = 'COMPLETED') AS no_money_yet
     FROM (
       SELECT q.quote_id, q.estimate_number, q.request_id, q.quote_purpose AS purpose, q.created_at,
              q.created_at > NOW() - INTERVAL '${RECENT_DAYS} days' AS recent,
              COALESCE(q.booking_id, ${soleBookingSql('q')}) AS booking_id,
              COALESCE(sr.patient_name, (SELECT p.full_name FROM bookings b JOIN patient_profiles p ON p.patient_id = b.patient_id WHERE b.booking_id = q.booking_id)) AS patient_name,
              cp.reg_fee_status
       FROM quotations q
       LEFT JOIN service_requests sr ON sr.request_id = q.request_id
       JOIN client_profiles cp ON cp.client_profile_id = $1
       WHERE q.quote_type = 'SERVICE' AND COALESCE(q.status, '') <> 'REJECTED' AND COALESCE(q.client_id, sr.client_id) = $1
         AND COALESCE(sr.status, '') NOT IN ('REJECTED', 'CANCELLED')) x
     LEFT JOIN bookings b ON b.booking_id = x.booking_id
     WHERE (b.booking_id IS NULL OR b.status::text = ANY($2))
       -- Replaced by the quotation its request was booked with.
       AND NOT (x.booking_id IS NULL AND EXISTS (SELECT 1 FROM bookings rb WHERE rb.request_id = x.request_id AND rb.status::text <> 'CANCELLED'))
     ORDER BY x.created_at DESC`,
    [clientId, [...OPEN, 'PENDING']])).rows;
  const out = [];
  for (const q of rows) {
    const due = await quoteDue(executor, q.quote_id);
    const total = dueTotal(due);
    // The fee was settled some other way (or voided), so paying this quotation would charge it twice.
    if (total <= 0.5 || (due.reg > 0.005 && (due.fee_voided || ['PAID', 'WAIVED'].includes(q.reg_fee_status)))) continue;
    out.push({
      ...q, due, total, first_payment: !!q.booking_id && q.no_money_yet,
      // Asked for in full, with transport that is waiting for approval, or for the care only.
      totals: [total, cents(total + due.held), cents(total - due.products)],
    });
  }
  return out;
}

// The plan for one payment, ready to show and to record. `key` changes when the money would go
// somewhere else, so a payment is never recorded differently from what the screen showed.
async function planPayment(executor, { client_id, amount, target = null, unsure = false }) {
  const value = cents(amount);
  const [bookings, quotes] = [await loadBookings(executor, client_id), await loadQuotes(executor, client_id)];
  const plan = decide({ amount: value, bookings, quotes, target, unsure });
  const booking = (id) => bookings.find((b) => b.booking_id === id);
  const quoteOf = (id) => quotes.find((q) => q.quote_id === id);
  const forWhom = (x) => (x.patient_name ? ` for ${x.patient_name}` : '');

  if (plan.kind === 'ASK') {
    plan.options = plan.options.map((o) => {
      const q = o.quote_id && quoteOf(o.quote_id);
      const b = !q && booking(o.booking_id);
      return q
        ? { ...o, title: `Quotation ${q.estimate_number}${forWhom(q)}`, detail: 'Still to pay', amount: q.total }
        : { ...o, title: `Booking ${b.booking_code}${forWhom(b)}`, detail: b.owed > 0.5 ? 'Owes' : 'Nothing owed', amount: b.owed };
    });
  } else if (plan.kind === 'QUOTE') {
    const q = quoteOf(plan.quote_id);
    const { allocations: a, overflow } = splitQuotePayment(q.due, value);
    plan.title = `Quotation ${q.estimate_number}${forWhom(q)}`;
    plan.lines = [
      { label: 'Registration fee', amount: a.reg_fee },
      ...q.due.custom.map((c) => ({ label: c.description, amount: a.custom[c.line_item_id] || 0 })),
      { label: 'Care charges', amount: a.service },
      { label: 'Transport, products and rentals', amount: a.products },
      { label: q.due.held > 0 ? 'Kept in the wallet (transport waiting for approval)' : 'Kept in the wallet', amount: overflow },
    ].filter((l) => l.amount > 0.005);
  } else if (plan.kind === 'BOOKINGS') {
    plan.title = plan.parts.map((p) => `Booking ${booking(p.booking_id).booking_code}${forWhom(booking(p.booking_id))}`).join(', ');
    plan.lines = plan.parts.flatMap((p) => {
      const b = booking(p.booking_id);
      const owed = cents(Math.min(p.amount, b.owed));
      const tag = plan.parts.length > 1 ? ` (${b.booking_code})` : '';
      return [{ label: `What is owed${tag}`, amount: owed }, { label: `Kept for the coming days${tag}`, amount: cents(p.amount - owed) }];
    }).concat({ label: 'Kept in the wallet', amount: plan.rest }).filter((l) => l.amount > 0.005);
    plan.allocations = [
      ...plan.parts.map((p) => ({ type: 'BOOKING', booking_id: p.booking_id, amount: p.amount })),
      ...(plan.rest > 0 ? [{ type: 'WALLET', amount: plan.rest }] : []),
    ];
  } else if (plan.kind === 'WALLET') {
    plan.title = 'Client wallet';
    plan.lines = [{ label: 'Kept in the wallet', amount: value }];
    plan.allocations = [{ type: 'WALLET', amount: value }];
  }
  plan.key = [plan.kind, plan.quote_id || (plan.parts || []).map((p) => `${p.booking_id}:${p.amount}`).join('|')].join(':');
  return plan;
}

module.exports = { OPEN, CLOSED, decide, planPayment, quoteDue, splitQuotePayment, bookingOfQuote, soleBookingSql, loadBookings };
