// services/billingApprovals.js
// Transport charges that must not reach the client until a trusted person says so. One row per
// quotation line in billing_approvals:
//   SECOND_TRANSPORT   the booking already has a transport invoice (found when the line is billed)
//   UNBILLED_AT_CLOSE  the booking closed and its quoted transport was never invoiced
//   QUOTED_NOT_USED    transport was quoted, that quotation was never used, and the client was then
//                      booked through another request without any transport
// PENDING rows are waiting. APPROVED lets the line be billed. REJECTED means it never will be.

const db = require('../config/db');
const { unbilledLinesSql } = require('./productBilling');

// QUOTED_NOT_USED only looks at quotations made since this feature; before it, unused quotations were
// never followed up and there are too many to be worth reviewing.
const NOT_USED_SINCE = '2026-12-30';
const NOT_USED_WINDOW_DAYS = 7;

class BillingApprovalError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; }
}

const isTransportSql = (li) => `(${li}.rental_billing_type IS NULL AND ${li}.item_type = 'PRODUCT' AND (
  ${li}.product_id IN (SELECT product_id FROM products WHERE system_key = 'TRANSPORT')
  OR (${li}.product_id IS NULL AND ${li}.description ILIKE '%transport%')))`;

const isTransportInvoiceSql = (i) => `EXISTS (
  SELECT 1 FROM quote_line_items tl WHERE tl.quote_id = ${i}.quote_id
    AND (tl.line_item_id = ${i}.line_item_id OR ${i}.line_item_id IS NULL) AND ${isTransportSql('tl')})`;

// The transport already charged for the same care: on this booking, on another booking of the same
// request that is not finished (e.g. a registration-only booking that never started), or on the same
// request before it had a booking. `ignoreInvoiceIds` are invoices made in the same billing run, so
// two transport lines quoted together are one decision, not a repeat.
async function earlierTransport(client, { bookingId, requestId, ignoreInvoiceIds = [] }) {
  if (!bookingId && !requestId) return null;
  return (await client.query(
    `SELECT i.invoice_id, i.invoice_code, i.amount
     FROM invoices i LEFT JOIN bookings b ON b.booking_id = i.booking_id
     WHERE i.category = 'PRODUCT' AND i.status <> 'CANCELLED' AND NOT (i.invoice_id = ANY($3::uuid[]))
       AND (b.booking_id = $1::uuid
            OR (b.request_id = $2::uuid AND b.status::text NOT IN ('COMPLETED', 'TERMINATED', 'CANCELLED'))
            OR (i.booking_id IS NULL AND EXISTS (
                  SELECT 1 FROM quotations pq JOIN quotations sq ON sq.quote_id = pq.linked_quote_id
                  WHERE pq.quote_id = i.quote_id AND sq.request_id = $2::uuid)))
       AND ${isTransportInvoiceSql('i')}
     ORDER BY i.created_at LIMIT 1`,
    [bookingId || null, requestId || null, ignoreInvoiceIds]
  )).rows[0] || null;
}

const quotedBySql = (quoteIds) => `(SELECT al.actor_user_id FROM activity_log al
  WHERE al.entity_type = 'QUOTATION' AND al.action_type = 'QUOTATION_CREATED' AND al.entity_id::text IN (${quoteIds})
  ORDER BY al.created_at LIMIT 1)`;

// Whether billing this line now would be held back (read only; used to work out what is due).
async function repeatTransport(executor, { quote, line, bookingId }) {
  const info = (await executor.query(
    `SELECT ${isTransportSql('li')} AS is_transport,
            (SELECT ba.status FROM billing_approvals ba WHERE ba.line_item_id = li.line_item_id) AS decision,
            COALESCE((SELECT sq.request_id FROM quotations sq WHERE sq.quote_id = $2),
                     (SELECT b.request_id FROM bookings b WHERE b.booking_id = $3)) AS request_id
     FROM quote_line_items li WHERE li.line_item_id = $1`,
    [line.line_item_id, quote.linked_quote_id || null, bookingId || null]
  )).rows[0];
  if (!info?.is_transport || info.decision === 'APPROVED') return false;
  return info.decision === 'REJECTED' || !!(await earlierTransport(executor, { bookingId, requestId: info.request_id }));
}

// Asked before any product line is billed. Returns null when it may be billed, or 'PENDING' /
// 'REJECTED' when it may not (a PENDING row is written, so the caller must commit).
async function holdIfRepeatTransport(client, { quote, line, bookingId, actorUserId = null, ignoreInvoiceIds = [] }) {
  const info = (await client.query(
    `SELECT ${isTransportSql('li')} AS is_transport,
            (SELECT ba.status FROM billing_approvals ba WHERE ba.line_item_id = li.line_item_id) AS decision,
            COALESCE((SELECT sq.request_id FROM quotations sq WHERE sq.quote_id = $2),
                     (SELECT b.request_id FROM bookings b WHERE b.booking_id = $3)) AS request_id
     FROM quote_line_items li WHERE li.line_item_id = $1`,
    [line.line_item_id, quote.linked_quote_id || null, bookingId || null]
  )).rows[0];
  if (!info?.is_transport || info.decision === 'APPROVED') return null;
  if (info.decision === 'REJECTED') return 'REJECTED';

  const earlier = await earlierTransport(client, { bookingId, requestId: info.request_id, ignoreInvoiceIds });
  if (!earlier) return null;
  await client.query(
    `INSERT INTO billing_approvals (kind, line_item_id, quote_id, booking_id, client_id, amount, earlier_invoice_id, requested_by, quoted_by)
     VALUES ('SECOND_TRANSPORT', $1, $2, $3, $4, $5, $6, $7, ${quotedBySql('$2::uuid::text, $8::uuid::text')})
     ON CONFLICT (line_item_id) DO UPDATE
       SET kind = 'SECOND_TRANSPORT', earlier_invoice_id = EXCLUDED.earlier_invoice_id, amount = EXCLUDED.amount,
           booking_id = COALESCE(EXCLUDED.booking_id, billing_approvals.booking_id),
           requested_by = COALESCE(billing_approvals.requested_by, EXCLUDED.requested_by)`,
    [line.line_item_id, quote.quote_id, bookingId || null, quote.client_id || null, line.amount, earlier.invoice_id,
      actorUserId, quote.linked_quote_id || null]
  );
  return 'PENDING';
}

// A line billed the normal way no longer needs a decision.
const clearPending = (client, lineItemId) =>
  client.query(`DELETE FROM billing_approvals WHERE line_item_id = $1 AND status = 'PENDING'`, [lineItemId]);

async function pendingAmount(client, productQuoteId) {
  const r = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM billing_approvals WHERE quote_id = $1 AND status = 'PENDING'`, [productQuoteId]);
  return Math.round(Number(r.rows[0].total) * 100) / 100;
}

// Finds quoted transport nobody billed. Worked out from the data rather than hooked into each way a
// booking can close, so none can be missed. Safe to run any number of times.
async function sweep(executor = db) {
  // The quotation was rejected meanwhile: nothing left to decide.
  await executor.query(`
    DELETE FROM billing_approvals ba USING quotations pq LEFT JOIN quotations sq ON sq.quote_id = pq.linked_quote_id
    WHERE ba.status = 'PENDING' AND pq.quote_id = ba.quote_id AND (pq.status = 'REJECTED' OR sq.status = 'REJECTED')`);
  await executor.query(`
    INSERT INTO billing_approvals (kind, line_item_id, quote_id, booking_id, client_id, amount, quoted_by)
    SELECT 'UNBILLED_AT_CLOSE', li.line_item_id, pq.quote_id, b.booking_id, b.client_id, li.amount,
           ${quotedBySql('pq.quote_id::text, sq.quote_id::text')}
    FROM quote_line_items li
    JOIN quotations pq ON pq.quote_id = li.quote_id AND pq.quote_type = 'PRODUCT' AND COALESCE(pq.status, '') <> 'REJECTED'
    LEFT JOIN quotations sq ON sq.quote_id = pq.linked_quote_id
    JOIN bookings b ON b.booking_id = COALESCE(pq.booking_id, sq.booking_id) AND b.status::text IN ('COMPLETED', 'TERMINATED')
    WHERE COALESCE(sq.status, '') <> 'REJECTED' AND ${isTransportSql('li')}
      AND li.line_item_id IN (${unbilledLinesSql('pq.quote_id')})
    ON CONFLICT (line_item_id) DO NOTHING`);

  await executor.query(`
    INSERT INTO billing_approvals (kind, line_item_id, quote_id, booking_id, client_id, amount, quoted_by)
    SELECT 'QUOTED_NOT_USED', li.line_item_id, pq.quote_id, b.booking_id, b.client_id, li.amount,
           ${quotedBySql('pq.quote_id::text, sq.quote_id::text')}
    FROM quote_line_items li
    JOIN quotations pq ON pq.quote_id = li.quote_id AND pq.quote_type = 'PRODUCT' AND COALESCE(pq.status, '') <> 'REJECTED'
    JOIN quotations sq ON sq.quote_id = pq.linked_quote_id AND sq.booking_id IS NULL AND COALESCE(sq.status, '') <> 'REJECTED'
    JOIN service_requests sr ON sr.request_id = sq.request_id
    JOIN LATERAL (
      SELECT bk.booking_id, bk.client_id FROM bookings bk
      WHERE bk.client_id = sr.client_id AND bk.request_id IS DISTINCT FROM sq.request_id
        AND bk.created_at > pq.created_at AND bk.created_at < pq.created_at + INTERVAL '${NOT_USED_WINDOW_DAYS} days'
      ORDER BY bk.created_at LIMIT 1) b ON true
    WHERE pq.created_at >= '${NOT_USED_SINCE}'::date AND pq.booking_id IS NULL AND ${isTransportSql('li')}
      AND li.line_item_id IN (${unbilledLinesSql('pq.quote_id')})
      AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.booking_id = b.booking_id AND i.status <> 'CANCELLED' AND ${isTransportInvoiceSql('i')})
      -- Transport still waiting on that booking's own quotation will be billed or reviewed there.
      AND NOT EXISTS (SELECT 1 FROM quote_line_items ol JOIN quotations oq ON oq.quote_id = ol.quote_id
                      LEFT JOIN quotations os ON os.quote_id = oq.linked_quote_id
                      WHERE COALESCE(oq.booking_id, os.booking_id) = b.booking_id AND ${isTransportSql('ol')})
    ON CONFLICT (line_item_id) DO NOTHING`);
}

const nameSql = (col) => `COALESCE(
  (SELECT ist.full_name FROM internal_staff ist WHERE ist.user_id = ${col} LIMIT 1),
  (SELECT al.actor_name FROM activity_log al WHERE al.actor_user_id = ${col} AND al.actor_name IS NOT NULL ORDER BY al.created_at DESC LIMIT 1))`;

async function list(executor, { status = 'PENDING', limit = 200 } = {}) {
  return (await executor.query(
    `SELECT ba.*, ba.amount::float AS amount, li.description,
            pq.estimate_number AS product_estimate, sq.estimate_number AS service_estimate, pq.created_at AS quoted_at,
            b.booking_code, b.status::text AS booking_status, cp.client_code, cp.full_name AS client_name,
            NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name,
            ei.invoice_code AS earlier_invoice_code, ei.amount::float AS earlier_amount, ei.created_at AS earlier_at,
            bi.invoice_code AS billed_invoice_code,
            ${nameSql('ba.quoted_by')} AS quoted_by_name, ${nameSql('ba.requested_by')} AS requested_by_name,
            ${nameSql('ba.decided_by')} AS decided_by_name
     FROM billing_approvals ba
     JOIN quote_line_items li ON li.line_item_id = ba.line_item_id
     JOIN quotations pq ON pq.quote_id = ba.quote_id
     LEFT JOIN quotations sq ON sq.quote_id = pq.linked_quote_id
     LEFT JOIN bookings b ON b.booking_id = ba.booking_id
     LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
     LEFT JOIN client_profiles cp ON cp.client_profile_id = ba.client_id
     LEFT JOIN invoices ei ON ei.invoice_id = ba.earlier_invoice_id
     LEFT JOIN invoices bi ON bi.line_item_id = ba.line_item_id AND bi.category <> 'LINE_ITEM'
     WHERE ($1 = 'PENDING') = (ba.status = 'PENDING')
     ORDER BY CASE WHEN ba.status = 'PENDING' THEN ba.created_at END, ba.decided_at DESC
     LIMIT $2`,
    [status, limit]
  )).rows;
}

const countPending = async (executor) =>
  (await executor.query(`SELECT COUNT(*)::int AS n FROM billing_approvals WHERE status = 'PENDING'`)).rows[0].n;

async function lockPending(client, approvalId, { userId, isSuperAdmin }) {
  const row = (await client.query(`SELECT * FROM billing_approvals WHERE approval_id = $1 FOR UPDATE`, [approvalId])).rows[0];
  if (!row) throw new BillingApprovalError(404, 'This item is no longer waiting. Refresh the list.');
  if (row.status !== 'PENDING') throw new BillingApprovalError(409, `This was already ${row.status.toLowerCase()}.`);
  if (!isSuperAdmin && [row.requested_by, row.quoted_by].includes(userId)) {
    throw new BillingApprovalError(403, 'You quoted or billed this yourself, so someone else has to decide.');
  }
  return row;
}

const decide = (client, approvalId, status, userId, note) => client.query(
  `UPDATE billing_approvals SET status = $2, decided_by = $3, decided_at = NOW(), decision_note = $4 WHERE approval_id = $1`,
  [approvalId, status, userId, note || null]);

// Bills the line on its booking and pays it from wallet money that is free for that booking.
async function approve(client, approvalId, { userId, isSuperAdmin = false, note = null }) {
  const row = await lockPending(client, approvalId, { userId, isSuperAdmin });
  // Lazy: the quotation controller depends on this service.
  const { billProductLine, loadBillableLines, unbilledLineIds } = require('../controllers/quoteController');
  const { linkProductQuoteToBooking, payInvoiceFromWallet } = require('./invoiceCharges');

  const quote = (await client.query(`SELECT * FROM quotations WHERE quote_id = $1 FOR UPDATE`, [row.quote_id])).rows[0];
  if (!quote.client_id && !quote.walk_in_customer_id) {
    quote.client_id = row.client_id;
    await client.query(`UPDATE quotations SET client_id = $2 WHERE quote_id = $1`, [quote.quote_id, row.client_id]);
  }
  await decide(client, approvalId, 'APPROVED', userId, note);
  const line = (await loadBillableLines(client, quote.quote_id)).find((l) => l.line_item_id === row.line_item_id);
  const billed = await billProductLine(client, { quote, line, actorUserId: userId });
  if (!billed?.invoice) throw new BillingApprovalError(409, 'This charge has already been invoiced.');

  if (row.booking_id) await linkProductQuoteToBooking(client, { productQuoteId: quote.quote_id, bookingId: row.booking_id });
  const paid = await payInvoiceFromWallet(client, { invoiceId: billed.invoice.invoice_id, verified_by: userId });
  if ((await unbilledLineIds(client, quote.quote_id)).length === 0) {
    await client.query(`UPDATE quotations SET status = 'ACCEPTED' WHERE quote_id = $1`, [quote.quote_id]);
  }
  return { row, invoice: billed.invoice, paid_from_wallet: paid };
}

async function reject(client, approvalId, { userId, isSuperAdmin = false, note = null }) {
  const row = await lockPending(client, approvalId, { userId, isSuperAdmin });
  await decide(client, approvalId, 'REJECTED', userId, note);
  return { row };
}

module.exports = {
  BillingApprovalError, isTransportSql, repeatTransport, holdIfRepeatTransport, clearPending, pendingAmount,
  sweep, list, countPending, approve, reject,
};
