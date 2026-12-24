// services/bankAccountPayments.js
//
// The Banks page "Payments" view: what actually moved through one bank account,
// without the app's own accounting split. The ledger view lists `transactions`
// rows, where one client payment becomes several rows (wallet top-up, registration
// fee, booking payment, ...). This view lists the payment itself, once.
//
// Rows come from:
//   RECEIPT  payment_receipts (not voided)           - one per payment the client made
//   CPR      client_payment_records  with no receipt - payment on account
//   BPT      booking_payment_tracking with no receipt - direct booking payment
//   PT       payment_tracking        with no receipt - quotation payment
//   INVPAY   invoice_payments        with no receipt - product / rental invoice payment
//   TX       transactions - only what has no payment record behind it: money out
//            (salaries, refunds, vendors...), account transfers, manual income.
//
// Wallet draws never appear: they have no bank account, no cash moved.
// Voided receipts never appear; the reissued receipt is the current one.

const db = require('../config/db');
const { OUT_CATEGORIES } = require('../utils/transactionFlow');

// Ledger categories that are real cash IN but have no payment record of their own.
// (WALLET_TOPUP / BOOKING_PAYMENT / REGISTRATION_FEE / PRODUCT_SALE credits are
// covered by the receipt rows.) Anything here that is linked to a client payment
// allocation or an invoice payment is excluded so it is never listed twice.
const LEDGER_ONLY_IN_CATEGORIES = ['OTHER_INCOME', 'RENTAL_PAYMENT', 'SETTLEMENT_FORFEITURE', 'CLIENT_PAYMENT'];

const SOURCE_KINDS = ['RECEIPT', 'CPR', 'BPT', 'PT', 'INVPAY'];

// One CTE, one row per payment, same shape for every source.
// $1 = bank account id.
const ROWS_CTE = `
  WITH pay AS (
    -- Receipts: one per client payment (voided ones excluded)
    SELECT 'RECEIPT'::text AS kind, r.receipt_id::text AS row_id,
           r.payment_date AS occurred_at, 'IN'::text AS direction,
           r.total_amount AS amount, r.payment_method::text AS payment_method,
           r.reference_number::text AS reference_number, r.cheque_number::text AS cheque_number,
           r.receipt_code::text AS code, r.source_type::text AS detail_type,
           NULL::text AS category, NULL::text AS custom_label,
           r.client_id, r.received_from::text AS party_name,
           'COMPLETED'::text AS status, r.line_items AS line_items, NULL::text AS notes,
           FALSE AS is_ledger
    FROM payment_receipts r
    WHERE r.bank_account_id = $1 AND r.voided_at IS NULL

    UNION ALL
    -- Payments on account that never got a receipt
    SELECT 'CPR', c.record_id::text, COALESCE(c.payment_date::timestamptz, c.created_at), 'IN',
           c.total_amount, c.payment_method::text, c.reference_number::text, c.cheque_number::text,
           NULL, 'CLIENT_PAYMENT', NULL, NULL, c.client_id, NULL, 'COMPLETED',
           COALESCE((SELECT jsonb_agg(jsonb_build_object(
                       'label', a.allocation_type::text,
                       'description', COALESCE(a.description, ''),
                       'amount', a.amount))
                     FROM client_payment_allocations a WHERE a.record_id = c.record_id), '[]'::jsonb),
           c.notes::text, FALSE
    FROM client_payment_records c
    WHERE c.bank_account_id = $1
      AND NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.source_id = c.record_id)

    UNION ALL
    -- Direct booking payments with no receipt
    SELECT 'BPT', b.booking_payment_id::text, b.payment_date, 'IN',
           b.amount_received, b.payment_method::text, b.reference_number::text, b.cheque_number::text,
           NULL, 'BOOKING_PAYMENT', NULL, NULL, b.client_id, NULL, 'COMPLETED',
           jsonb_build_array(jsonb_build_object(
             'label', 'Booking payment',
             'description', COALESCE(bk.booking_code, ''),
             'amount', b.amount_received)),
           b.notes::text, FALSE
    FROM booking_payment_tracking b
    LEFT JOIN bookings bk ON bk.booking_id = b.booking_id
    WHERE b.bank_account_id = $1 AND b.status = 'VERIFIED'
      AND NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.source_id = b.booking_payment_id)
      AND NOT EXISTS (SELECT 1 FROM client_payment_allocations a WHERE a.booking_payment_id = b.booking_payment_id)

    UNION ALL
    -- Quotation payments with no receipt
    SELECT 'PT', p.payment_id::text, p.payment_date, 'IN',
           p.amount_received, p.payment_method::text, p.reference_number::text, p.cheque_number::text,
           NULL, 'QUOTE_PAYMENT', NULL, NULL, p.client_id, NULL, 'COMPLETED',
           '[]'::jsonb, p.notes::text, FALSE
    FROM payment_tracking p
    WHERE p.bank_account_id = $1 AND p.status = 'VERIFIED'
      AND NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.source_id = p.payment_id)

    UNION ALL
    -- Product / rental invoice payments (these never get a receipt)
    SELECT 'INVPAY', ip.invoice_payment_id::text, ip.created_at, 'IN',
           ip.amount, ip.payment_method::text, ip.reference_number::text, ip.cheque_number::text,
           inv.invoice_code::text, 'INVOICE_PAYMENT', NULL, NULL,
           COALESCE(tx.client_id, inv.client_id), NULL, 'COMPLETED',
           jsonb_build_array(jsonb_build_object(
             'label', 'Invoice payment',
             'description', COALESCE(inv.invoice_code, ''),
             'amount', ip.amount)),
           ip.notes::text, FALSE
    FROM invoice_payments ip
    LEFT JOIN invoices inv ON inv.invoice_id = ip.invoice_id
    LEFT JOIN transactions tx ON tx.transaction_id = ip.transaction_id
    WHERE ip.bank_account_id = $1
      AND NOT EXISTS (SELECT 1 FROM payment_receipts r WHERE r.source_id = ip.invoice_payment_id)
      AND NOT EXISTS (SELECT 1 FROM client_payment_allocations a WHERE a.transaction_id = ip.transaction_id)

    UNION ALL
    -- Ledger rows with no payment record behind them: money out, transfers, manual income
    SELECT 'TX', t.transaction_id::text, t.created_at,
           CASE WHEN t.transaction_type = 'CREDIT' THEN 'IN' ELSE 'OUT' END,
           t.amount, t.payment_method::text, t.reference_number::text, t.cheque_number::text,
           t.transaction_code::text, 'LEDGER', t.category::text, t.custom_category_label::text,
           t.client_id,
           COALESCE(NULLIF(t.external_party, ''), sp.full_name,
                    NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '')),
           t.status::text, '[]'::jsonb, t.notes::text, TRUE
    FROM transactions t
    LEFT JOIN client_profiles cp ON cp.client_profile_id = t.client_id
    LEFT JOIN staff_profiles sp ON sp.staff_profile_id = t.staff_profile_id
    WHERE t.bank_account_id = $1
      AND (
        t.category::text = ANY($2::text[])
        OR t.category::text = 'ACCOUNT_TRANSFER'
        OR (
          t.category::text = ANY($3::text[]) AND t.transaction_type = 'CREDIT'
          AND NOT EXISTS (SELECT 1 FROM client_payment_allocations a WHERE a.transaction_id = t.transaction_id)
          AND NOT EXISTS (SELECT 1 FROM invoice_payments ip WHERE ip.transaction_id = t.transaction_id)
        )
      )
  ),
  rows AS (
    SELECT pay.*,
           NULLIF(CONCAT_WS(' ', NULLIF(cl.honorific, ''), cl.full_name), '') AS client_name,
           cl.client_code,
           CASE WHEN pay.is_ledger THEN COALESCE(tx.bank_verified, FALSE) ELSE (v.source_id IS NOT NULL) END AS bank_verified,
           CASE WHEN pay.is_ledger THEN tx.bank_verified_at ELSE v.verified_at END AS bank_verified_at,
           CASE WHEN pay.is_ledger THEN tx.bank_verified_by ELSE v.verified_by END AS bank_verified_by
    FROM pay
    LEFT JOIN client_profiles cl ON cl.client_profile_id = pay.client_id
    LEFT JOIN transactions tx ON pay.is_ledger AND tx.transaction_id::text = pay.row_id
    LEFT JOIN payment_bank_verifications v
           ON NOT pay.is_ledger AND v.source_kind = pay.kind AND v.source_id::text = pay.row_id
  )
`;

const isUuid = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

/**
 * List the payments through one bank account.
 * filters: { start_date, end_date (YYYY-MM-DD), verified: 'true' | 'false' }
 */
async function getAccountPayments(accountId, filters = {}) {
  const baseParams = [accountId, OUT_CATEGORIES, LEDGER_ONLY_IN_CATEGORIES];
  const where = [];
  const params = [...baseParams];

  if (filters.start_date) {
    params.push(filters.start_date);
    where.push(`DATE(occurred_at) >= $${params.length}`);
  }
  if (filters.end_date) {
    params.push(filters.end_date);
    where.push(`DATE(occurred_at) <= $${params.length}`);
  }
  if (filters.verified === 'true' || filters.verified === 'false') {
    params.push(filters.verified === 'true');
    where.push(`bank_verified = $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const list = await db.query(
    `${ROWS_CTE}
     SELECT rows.*, vb.full_name AS bank_verified_by_name
     FROM rows
     LEFT JOIN staff_profiles vb ON vb.user_id = rows.bank_verified_by
     ${whereSql}
     ORDER BY occurred_at DESC, row_id`,
    params
  );

  // Totals ignore the verified filter (same as the ledger view) so the
  // "verified x / y" tile always shows progress against the whole period.
  const tp = [...baseParams];
  const tw = [];
  if (filters.start_date) { tp.push(filters.start_date); tw.push(`DATE(occurred_at) >= $${tp.length}`); }
  if (filters.end_date) { tp.push(filters.end_date); tw.push(`DATE(occurred_at) <= $${tp.length}`); }

  const totals = await db.query(
    `${ROWS_CTE}
     SELECT
       COUNT(*) AS payment_count,
       COALESCE(SUM(amount) FILTER (WHERE status = 'COMPLETED' AND direction = 'IN'  AND category IS DISTINCT FROM 'ACCOUNT_TRANSFER'), 0) AS total_in,
       COALESCE(SUM(amount) FILTER (WHERE status = 'COMPLETED' AND direction = 'OUT' AND category IS DISTINCT FROM 'ACCOUNT_TRANSFER'), 0) AS total_out,
       COALESCE(SUM(amount) FILTER (WHERE status = 'COMPLETED' AND direction = 'IN'  AND category = 'ACCOUNT_TRANSFER'), 0) AS transfers_in,
       COALESCE(SUM(amount) FILTER (WHERE status = 'COMPLETED' AND direction = 'OUT' AND category = 'ACCOUNT_TRANSFER'), 0) AS transfers_out,
       COUNT(*) FILTER (WHERE bank_verified) AS verified_count,
       COUNT(*) FILTER (WHERE NOT bank_verified) AS unverified_count
     FROM rows
     ${tw.length ? `WHERE ${tw.join(' AND ')}` : ''}`,
    tp
  );

  const t = totals.rows[0];
  return {
    payments: list.rows,
    summary: {
      payment_count: parseInt(t.payment_count, 10),
      total_in: t.total_in,
      total_out: t.total_out,
      transfers_in: t.transfers_in,
      transfers_out: t.transfers_out,
      verified_count: parseInt(t.verified_count, 10),
      unverified_count: parseInt(t.unverified_count, 10),
    },
  };
}

/**
 * Tick / untick one payment against the bank statement.
 * Returns { bank_verified, bank_verified_by, bank_verified_at }, or null when the
 * payment does not belong to this account.
 *
 * Besides the payment's own flag, the ledger rows that payment produced are marked
 * too, so the Ledger view agrees. That is only done where the app records an exact
 * link (client-payment allocations; quote payments; invoice payments) - older
 * booking/quote payments have no link, and guessing by amount and date could tick
 * the wrong row, so those ledger rows are left alone.
 */
async function setPaymentVerified(client, { accountId, kind, rowId, verified, actorUserId }) {
  if (!SOURCE_KINDS.includes(kind)) {
    const err = new Error('Unknown payment kind');
    err.status = 400;
    throw err;
  }
  if (!isUuid(rowId)) {
    const err = new Error('Invalid payment ID format');
    err.status = 400;
    throw err;
  }

  // Confirm the payment is one of this account's rows (and find its linked ledger rows).
  const found = await client.query(
    `${ROWS_CTE}
     SELECT kind FROM rows WHERE kind = $4 AND row_id = $5`,
    [accountId, OUT_CATEGORIES, LEDGER_ONLY_IN_CATEGORIES, kind, rowId]
  );
  if (found.rows.length === 0) return null;

  if (verified) {
    await client.query(
      `INSERT INTO payment_bank_verifications (source_kind, source_id, verified_by, verified_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (source_kind, source_id)
       DO UPDATE SET verified_by = EXCLUDED.verified_by, verified_at = EXCLUDED.verified_at`,
      [kind, rowId, actorUserId]
    );
  } else {
    await client.query(
      `DELETE FROM payment_bank_verifications WHERE source_kind = $1 AND source_id = $2`,
      [kind, rowId]
    );
  }

  // Exact-link ledger rows for this payment.
  let linkedSql = null;
  if (kind === 'RECEIPT') {
    linkedSql = `
      SELECT a.transaction_id FROM payment_receipts r
        JOIN client_payment_allocations a ON r.source_type = 'CLIENT_PAYMENT' AND a.record_id = r.source_id
       WHERE r.receipt_id = $1 AND a.transaction_id IS NOT NULL
      UNION
      SELECT t.transaction_id FROM payment_receipts r
        JOIN transactions t ON r.source_type = 'QUOTE_PAYMENT' AND t.payment_tracking_id = r.source_id
       WHERE r.receipt_id = $1`;
  } else if (kind === 'CPR') {
    linkedSql = `SELECT transaction_id FROM client_payment_allocations WHERE record_id = $1 AND transaction_id IS NOT NULL`;
  } else if (kind === 'PT') {
    linkedSql = `SELECT transaction_id FROM transactions WHERE payment_tracking_id = $1`;
  } else if (kind === 'INVPAY') {
    linkedSql = `SELECT transaction_id FROM invoice_payments WHERE invoice_payment_id = $1 AND transaction_id IS NOT NULL`;
  }
  if (linkedSql) {
    await client.query(
      `UPDATE transactions
          SET bank_verified = $2,
              bank_verified_by = $3,
              bank_verified_at = $4
        WHERE bank_account_id = $5
          AND transaction_id IN (${linkedSql})`,
      [rowId, verified, verified ? actorUserId : null, verified ? new Date() : null, accountId]
    );
  }

  const state = await client.query(
    `SELECT v.verified_by, v.verified_at FROM payment_bank_verifications v WHERE v.source_kind = $1 AND v.source_id = $2`,
    [kind, rowId]
  );
  return {
    bank_verified: verified,
    bank_verified_by: state.rows[0]?.verified_by || null,
    bank_verified_at: state.rows[0]?.verified_at || null,
  };
}

module.exports = { getAccountPayments, setPaymentVerified, SOURCE_KINDS };
