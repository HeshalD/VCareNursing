// services/combinedInvoices.js
// When a service quotation needs its combined invoice, and what that invoice says about payment.
//
// Every quotation that moves forward has one: the first payment on it (cash, wallet, or on its
// products), or a booking made from it. A quotation raised on an existing booking has a booking from
// the start, so only a payment counts for those. The invoice keeps one number for life; its PDF is
// rebuilt whenever the total or the amount paid no longer matches what is printed on it
// (quotations.invoice_doc_state). quoteController.ensureCombinedInvoice makes the document.

const db = require('../config/db');
const { walletAppliedSql } = require('./bookingQuotes');

// Quotations that moved forward before this are left as they were; the sweep does not go back.
const AUTOMATIC_SINCE = '2026-12-30T00:00:00+05:30';

const figuresSql = (where, tail = '') => `
  WITH base AS MATERIALIZED (
    SELECT q.quote_id, q.invoice_code, q.invoice_pdf_url, q.invoice_generated_at, q.invoice_doc_state, q.created_at,
           pq.quote_id AS product_quote_id,
           COALESCE(q.total_amount, 0) AS service_total,
           COALESCE(pq.total_amount, 0) + COALESCE((
             SELECT SUM(li.deposit_amount) FROM quote_line_items li
             WHERE li.quote_id = pq.quote_id AND li.rental_billing_type IS NOT NULL AND li.deposit_amount > 0), 0) AS product_total,
           COALESCE((SELECT SUM(pt.amount_received) FROM payment_tracking pt WHERE pt.quote_id = q.quote_id AND pt.status = 'VERIFIED'), 0)
             + ${walletAppliedSql('q.quote_id')} AS service_paid,
           COALESCE((SELECT SUM(ip.amount) FROM invoice_payments ip JOIN invoices i ON i.invoice_id = ip.invoice_id
                     WHERE i.quote_id = pq.quote_id AND ip.payment_method IS DISTINCT FROM 'WALLET'), 0) AS product_direct,
           COALESCE((SELECT SUM(ip.amount) FROM invoice_payments ip JOIN invoices i ON i.invoice_id = ip.invoice_id
                     WHERE i.quote_id = pq.quote_id AND ip.payment_method = 'WALLET'), 0) AS product_from_wallet,
           COALESCE((SELECT SUM(r.total_amount) FROM payment_receipts r WHERE r.client_id = s.client_id AND r.voided_at IS NULL), 0) AS received,
           LEAST(
             (SELECT MIN(COALESCE(pt.verified_at, pt.payment_date)) FROM payment_tracking pt WHERE pt.quote_id = q.quote_id AND pt.status = 'VERIFIED'),
             (SELECT MIN(wa.applied_at) FROM quote_wallet_applications wa WHERE wa.quote_id = q.quote_id),
             (SELECT MIN(ip.created_at) FROM invoice_payments ip JOIN invoices i ON i.invoice_id = ip.invoice_id WHERE i.quote_id = pq.quote_id),
             (SELECT b.created_at FROM bookings b WHERE b.booking_id = q.booking_id AND q.quote_purpose <> 'BOOKING' AND b.status::text <> 'CANCELLED')
           ) AS moved_forward_at
    FROM quotations q
    JOIN quote_parties s ON s.quote_id = q.quote_id
    LEFT JOIN LATERAL (
      SELECT p.quote_id, p.total_amount FROM quotations p
      WHERE p.linked_quote_id = q.quote_id AND p.quote_type = 'PRODUCT' AND COALESCE(p.status, '') <> 'REJECTED'
      ORDER BY p.created_at LIMIT 1) pq ON true
    WHERE q.quote_type = 'SERVICE' AND ${where}
  ), products AS MATERIALIZED (
    -- Products paid from the wallet are often paid with money already counted above as paid on this
    -- quotation, so they only count as far as the client has paid something besides it.
    SELECT *, product_direct + LEAST(product_from_wallet, GREATEST(received - service_paid - product_direct, 0)) AS product_paid FROM base
  ), sums AS (
    -- A monthly rental goes on being paid after the quoted amount, so products never count for more than was quoted.
    SELECT *, (service_total + product_total)::numeric(14,2) AS total,
           (service_paid + LEAST(product_paid, product_total))::numeric(14,2) AS paid
    FROM products
  ), stated AS (
    SELECT *, GREATEST(total - paid, 0) AS balance,
           CASE WHEN total - paid <= 0.01 THEN 'PAID' WHEN paid > 0.01 THEN 'PARTIAL' ELSE 'PENDING' END AS payment_status,
           CONCAT(total, '/', paid) AS state
    FROM sums
  )
  SELECT * FROM stated ${tail}`;

const numbers = (r) => ({ ...r, total: Number(r.total), paid: Number(r.paid), balance: Number(r.balance), product_total: Number(r.product_total) });

/** Map of quote_id → figures. */
async function invoiceFigures(quoteIds) {
  const { rows } = await db.query(figuresSql('q.quote_id = ANY($1::uuid[])'), [quoteIds]);
  return new Map(rows.map((r) => [r.quote_id, numbers(r)]));
}

const isCurrent = (f) => !!f.invoice_code && !!f.invoice_pdf_url && f.invoice_doc_state === f.state;

// Makes what is missing (a PDF that failed, a path that did not ask for one) and rebuilds what a
// payment edit or deletion made out of date. Never throws.
let running = false;
async function sweepCombinedInvoices({ limit = 15 } = {}) {
  const result = { made: 0, failed: 0 };
  if (running) return result;
  running = true;
  try {
    const { rows } = await db.query(figuresSql(
      'TRUE',
      `WHERE (invoice_doc_state IS NOT NULL AND invoice_doc_state <> state)
          OR (moved_forward_at >= $1 AND (invoice_code IS NULL OR invoice_pdf_url IS NULL OR invoice_doc_state IS NULL))
       ORDER BY moved_forward_at LIMIT $2`), [AUTOMATIC_SINCE, limit]);
    for (const r of rows) {
      try {
        if (await require('../controllers/quoteController').ensureCombinedInvoice(r.quote_id)) result.made += 1;
      } catch (err) {
        result.failed += 1;
        console.error(`[CombinedInvoices] ${r.quote_id} failed:`, err.message);
      }
    }
  } catch (err) {
    console.error('[CombinedInvoices] sweep error:', err.message);
  } finally {
    running = false;
  }
  return result;
}

module.exports = { AUTOMATIC_SINCE, invoiceFigures, isCurrent, sweepCombinedInvoices };
