// services/clientFinancials.js
// The definitions behind a client's headline money figures (Payments Made, Total
// Invoiced, Overdue). They live here — rather than in clientController — so the
// client page's drill-down breakdowns (services/clientFinancialBreakdown.js) are
// built from exactly the same rules as the numbers they explain.

const db = require('../config/db');
const { TIER_SQL, TIERS } = require('./registrationTier');

// Single source of truth for a client's Payments Made / Total Invoiced / Overdue.
//  - Payments Made = real money the client handed over (cash, transfer, cheque, ...). Wallet
//    draws (payment_method WALLET) only move already-received money around, and refunds /
//    forfeitures are not payments, so none of those count.
//  - Total Invoiced = every ledger debit that is a charge (refund pay-outs are not charges)
//    + every registration-fee (overdue_invoices) invoice ever raised, paid or not
//    − care-day invoice reductions made before corrections edited the original
//    ledger row (those left the full charge in place and posted the reduction as a
//    separate WALLET_REFUND credit — see services/amountCorrections.js), so the
//    figure matches the corrected day amounts.
//  - Overdue = what is invoiced but not yet settled, worked out booking by booking (so a
//    settled or refunded booking can't hide another one's debt) + unresolved
//    overdue_invoices rows + unpaid product invoices that belong to no booking
//    (unbookedDueInvoiceSql). Never negative.
const NON_PAYMENT_CREDIT_CATEGORIES = ['WALLET_REFUND', 'SETTLEMENT_FORFEITURE', 'STAFF_SALARY', 'WALLET_ADJUSTMENT'];
const NON_CHARGE_DEBIT_CATEGORIES = ['WALLET_DEBIT', 'CLIENT_REFUND', 'DEPOSIT_REFUND', 'WALLET_ADJUSTMENT'];

// Per-BOOKING version of the same rules. A booking's ledger can also hold staff-salary
// rows (a salary clawback is a STAFF_SALARY DEBIT carrying the booking id), which are
// never the client's money, so they are excluded on both sides. Every query that asks
// "how much has this booking been invoiced / settled" must build on these two
// fragments — a copy that sums raw DEBITs counts wallet-payoff mirrors and salary
// clawbacks as invoices, so paying a booking off from the wallet never reduces what
// it owes. `alias` is the transactions table alias ('' for none).
const sqlList = (values) => values.map((v) => `'${v}'`).join(', ');
const BOOKING_NON_CHARGE_DEBIT_CATEGORIES = [...NON_CHARGE_DEBIT_CATEGORIES, 'STAFF_SALARY'];
const bookingChargeSql = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `(${p}transaction_type = 'DEBIT' AND COALESCE(${p}category::text, '') NOT IN (${sqlList(BOOKING_NON_CHARGE_DEBIT_CATEGORIES)}))`;
};
const bookingSettledSql = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `(${p}transaction_type = 'CREDIT' AND COALESCE(${p}category::text, '') <> 'STAFF_SALARY' AND NOT ${refundedReversalSql(alias)})`;
};

// A booking's own unpaid registration charge: registration DEBITs on the booking minus registration
// CREDITs on the booking, never negative. Aggregate over a booking's transactions (alias `alias`).
// It is the most an unlinked registration payment can pay off on that booking (applyRegistrationSurplus).
const bookingRegNetSql = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `GREATEST(COALESCE(SUM(${p}amount) FILTER (WHERE ${p}category::text = 'REGISTRATION_FEE' AND ${p}transaction_type = 'DEBIT'), 0)`
    + ` - COALESCE(SUM(${p}amount) FILTER (WHERE ${p}category::text = 'REGISTRATION_FEE' AND ${p}transaction_type = 'CREDIT'), 0), 0)`;
};

// The "Reversal of …" credit a revoked day leaves behind (billingService.reverseServiceInvoice).
// It is NOT a payment: it cancels the day's charge AND returns the payment that covered it (to
// the wallet, or out of the system for a bank refund), and those two cancel each other. So the
// booking's owed amount is simply charges − payments, ignoring both the cancelled charge's
// offset and the returned payment — i.e. this credit must not count as settled. Counting it did:
// a booking with another unpaid invoice read as fully paid while the returned money also sat in
// the wallet (BK-00322 — the same Rs. counted twice). "(booking extended)" reversals are the
// exception: the payment stays on the booking to fund the extra day, so they keep their old
// reading. "(unpaid, charge cancelled)" reversals are the other exception: the day was never
// paid, so nothing was returned — the credit only cancels the charge, and must count against it
// (otherwise the cancelled day still reads as owed: BK-00268 showed Rs.27,000 overdue while its
// statement was fully paid). Pre-existing "Correction for …" credits are different rows and stay counted.
const refundedReversalSql = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `(${p}category::text = 'WALLET_REFUND' AND COALESCE(${p}notes, '') LIKE 'Reversal of %'`
    + ` AND COALESCE(${p}notes, '') NOT LIKE '%(booking extended)%' AND COALESCE(${p}notes, '') NOT LIKE '%(unpaid%')`;
};

// A product/rental invoice that is not part of a booking (a standalone sale, or a quotation's
// products before any booking exists) has no booking ledger to be "overdue" on, so it counts on
// its own: the moment it is unpaid, like a care day, unless a due date was set and has not passed.
// Rent counts the same way (as soon as it is unpaid). A refundable deposit NEVER counts as overdue:
// a stand-alone deposit invoice is left out, and the deposit bundled into a rental's first invoice is
// taken off its overdue figure (invoiceOverdueSql). Invoices that belong to a booking are NOT counted here. Their charge is
// already on that booking's balance, so counting them again would double the debt.
// `a` is the invoices table alias. Shared by the client page, its Overdue breakdown and the
// Finances dashboard so all three always agree.
const unbookedDueInvoiceSql = (a = 'i') => `(
  ${a}.booking_id IS NULL AND ${a}.status <> 'PAID'
  AND ${a}.category IN ('PRODUCT', 'RENTAL_ONE_TIME', 'RENTAL_RECURRING')
  AND NOT EXISTS (SELECT 1 FROM quote_line_items dl WHERE dl.line_item_id = ${a}.line_item_id AND dl.item_type = 'DEPOSIT')
  AND (${a}.due_date IS NULL OR ${a}.due_date <= CURRENT_DATE)
)`;
const invoiceUnpaidSql = (a = 'i') =>
  `GREATEST(${a}.amount - COALESCE((SELECT SUM(ip.amount) FROM invoice_payments ip WHERE ip.invoice_id = ${a}.invoice_id), 0), 0)`;

// The part of an unpaid invoice that can be overdue: what is still unpaid, less the refundable deposit
// bundled into a rental agreement's first invoice (the deposit is treated as the last part to be paid).
const invoiceOverdueSql = (a = 'i') => `GREATEST(LEAST(${invoiceUnpaidSql(a)}, ${a}.amount - COALESCE((
    SELECT ra.deposit_amount FROM rental_agreements ra
    WHERE ra.rental_agreement_id = ${a}.rental_agreement_id
      AND ${a}.invoice_id = (SELECT i2.invoice_id FROM invoices i2 WHERE i2.rental_agreement_id = ra.rental_agreement_id ORDER BY i2.created_at ASC LIMIT 1)
  ), 0)), 0)`;

async function queryUnbookedInvoiceRows(clientId) {
  const result = await db.query(
    `SELECT i.invoice_id, i.invoice_code, i.category, i.status, i.amount, i.created_at AS date, i.due_date,
            ${invoiceOverdueSql('i')} AS owing
     FROM invoices i
     WHERE i.client_id = $1 AND ${unbookedDueInvoiceSql('i')} AND ${invoiceOverdueSql('i')} > 0.005
     ORDER BY i.created_at`,
    [clientId]
  );
  return result.rows.map((r) => ({ ...r, amount: parseFloat(r.amount), owing: parseFloat(r.owing) }));
}

// The registration fee is one obligation per client, shown on its own audit block. A fee charge
// that belongs to a booking is already part of that booking's balance above. One that belongs to
// no booking (a standalone invoice, an admin payment entry, a backfill) has no booking ledger to be
// "overdue" on, so it counts here: unlinked fee debits minus unlinked fee credits. Every kind of
// payment settles it — cash, transfer, wallet draw — because this is about what is still owed, not
// about Payments Made. A WAIVED fee owes nothing. Never negative.
// Registration TIER (services/registrationTier.js) decides whether it is OVERDUE yet: a client who
// has not started any booking (tier INACTIVE) has been invoiced but nothing is due from them, so the
// amount is reported as `notYetDue` and left out of Overdue. It is still in Total Invoiced.
async function queryRegistrationOutstanding(clientId) {
  const tierRes = await db.query(`SELECT ${TIER_SQL} AS tier FROM client_profiles cp WHERE cp.client_profile_id = $1`, [clientId]);
  const tier = tierRes.rows[0]?.tier || TIERS.INACTIVE;
  const result = await db.query(
    `SELECT cp.reg_fee_status,
            COALESCE(SUM(t.amount) FILTER (WHERE t.transaction_type = 'DEBIT'  AND t.booking_id IS NULL), 0) AS unlinked_debit,
            COALESCE(SUM(t.amount) FILTER (WHERE t.transaction_type = 'CREDIT' AND t.booking_id IS NULL), 0) AS unlinked_credit
     FROM client_profiles cp
     LEFT JOIN transactions t ON t.client_id = cp.client_profile_id AND t.category::text = 'REGISTRATION_FEE'
     WHERE cp.client_profile_id = $1
     GROUP BY cp.reg_fee_status`,
    [clientId]
  );
  const row = result.rows[0];
  if (!row) return { outstanding: 0, notYetDue: 0, tier, unlinkedDebit: 0, unlinkedCredit: 0, waived: false };
  const unlinkedDebit = parseFloat(row.unlinked_debit);
  const unlinkedCredit = parseFloat(row.unlinked_credit);
  const waived = row.reg_fee_status === 'WAIVED';
  const unpaid = waived ? 0 : Math.max(Math.round((unlinkedDebit - unlinkedCredit) * 100) / 100, 0);
  // A fee payment recorded with no booking ("marked paid by admin", a receipt upload) while the
  // fee's CHARGE was posted on a booking (booking conversion): the payment is more than the
  // unlinked charges, and that surplus is what pays the booking's registration charge.
  // getClientFinancialTotals applies it to the booking (see applyRegistrationSurplus), otherwise
  // the booking reads as owing the fee and the payment is lost (CL-05738: Rs.10,000 overstated).
  const unlinkedSurplus = Math.max(Math.round((unlinkedCredit - unlinkedDebit) * 100) / 100, 0);
  const overdueNow = tier !== TIERS.INACTIVE;
  return {
    outstanding: overdueNow ? unpaid : 0,
    notYetDue: overdueNow ? 0 : unpaid,
    tier, unlinkedDebit, unlinkedCredit, unlinkedSurplus, waived,
  };
}

// Spend the registration payment surplus (above) on the registration charge sitting inside each
// owing booking's balance: never more than that booking's own unpaid registration charge, never
// more than the booking owes. Mutates the rows (balance_due down, amount_paid up), drops rows that
// end fully paid, and returns { rows, applied, appliedByBooking }. The set-based twin is the `rs`
// part of clientOverdueTableSql — keep the two in step.
function applyRegistrationSurplus(rows, surplus) {
  let left = surplus;
  const appliedByBooking = {};
  for (const row of rows) {
    if (left <= 0.005) break;
    const take = Math.round(Math.min(left, row.reg_net || 0, row.balance_due) * 100) / 100;
    if (take <= 0) continue;
    row.balance_due = Math.round((row.balance_due - take) * 100) / 100;
    row.amount_paid = Math.round((row.amount_paid + take) * 100) / 100;
    row.reg_surplus_applied = take;
    appliedByBooking[row.booking_id] = take;
    left -= take;
  }
  return {
    rows: rows.filter((r) => r.balance_due > 0.005),
    applied: Math.round((surplus - left) * 100) / 100,
    appliedByBooking,
  };
}

async function getClientFinancialTotals(clientId) {
  const [txResult, oiResult, bookingOverdueRows, legacyResult, reversalResult, unbookedInvoices, registration] = await Promise.all([
    db.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (
           WHERE transaction_type = 'CREDIT'
             AND payment_method IS DISTINCT FROM 'WALLET'
             AND category::text <> ALL($2::text[])
         ), 0) as total_paid,
         COALESCE(SUM(amount) FILTER (
           WHERE transaction_type = 'DEBIT'
             AND category::text <> ALL($3::text[])
         ), 0) as total_invoiced
       FROM transactions
       WHERE client_id = $1`,
      [clientId, NON_PAYMENT_CREDIT_CATEGORIES, NON_CHARGE_DEBIT_CATEGORIES]
    ),
    db.query(
      // A registration-fee overdue invoice is not counted once the fee has its own ledger
      // debit (booking conversion / admin payment entry book one) — it would count twice.
      `SELECT COALESCE(SUM(amount) FILTER (WHERE NOT (
                source_type = 'REGISTRATION_FEE' AND EXISTS (
                  SELECT 1 FROM transactions t
                  WHERE t.client_id = overdue_invoices.client_id
                    AND t.category::text = 'REGISTRATION_FEE' AND t.transaction_type = 'DEBIT'))), 0) as all_time_invoiced,
              COALESCE(SUM(amount) FILTER (WHERE status = 'OVERDUE' AND NOT (
                source_type = 'REGISTRATION_FEE' AND EXISTS (
                  SELECT 1 FROM transactions t
                  WHERE t.client_id = overdue_invoices.client_id
                    AND t.category::text = 'REGISTRATION_FEE' AND t.transaction_type = 'DEBIT'))), 0) as open_overdue,
              COUNT(*) FILTER (WHERE status = 'OVERDUE' AND NOT (
                source_type = 'REGISTRATION_FEE' AND EXISTS (
                  SELECT 1 FROM transactions t
                  WHERE t.client_id = overdue_invoices.client_id
                    AND t.category::text = 'REGISTRATION_FEE' AND t.transaction_type = 'DEBIT')))::int as overdue_count
       FROM overdue_invoices
       WHERE client_id = $1`,
      [clientId]
    ),
    queryBookingOverdueRows(clientId),
    db.query(
      `SELECT COALESCE(SUM(-c.delta_amount), 0) AS reductions
       FROM booking_amount_corrections c
       JOIN bookings b ON b.booking_id = c.booking_id
       WHERE b.client_id = $1
         AND c.target_type = 'INVOICE' AND c.applied_in_place = false AND c.delta_amount < 0`,
      [clientId]
    ),
    // Revoked days: the original charge stays on the ledger and is cancelled by a
    // WALLET_REFUND "Reversal of …" credit (billingService.reverseServiceInvoice).
    db.query(
      `SELECT COALESCE(SUM(amount), 0) AS reversed
       FROM transactions
       WHERE client_id = $1 AND category::text = 'WALLET_REFUND' AND transaction_type = 'CREDIT'
         AND notes LIKE 'Reversal of %'`,
      [clientId]
    ),
    queryUnbookedInvoiceRows(clientId),
    queryRegistrationOutstanding(clientId)
  ]);

  const { rows: overduePayments, applied, appliedByBooking } = applyRegistrationSurplus(bookingOverdueRows, registration.unlinkedSurplus);
  registration.appliedToBookings = applied;
  registration.appliedByBooking = appliedByBooking;

  const totalPaid = parseFloat(txResult.rows[0]?.total_paid || 0);
  const totalInvoiced = parseFloat(txResult.rows[0]?.total_invoiced || 0)
    + parseFloat(oiResult.rows[0]?.all_time_invoiced || 0)
    - parseFloat(legacyResult.rows[0]?.reductions || 0)
    - parseFloat(reversalResult.rows[0]?.reversed || 0);
  const balanceDue = overduePayments.reduce((sum, row) => sum + row.balance_due, 0)
    + parseFloat(oiResult.rows[0]?.open_overdue || 0)
    + unbookedInvoices.reduce((sum, row) => sum + row.owing, 0)
    + registration.outstanding;
  return {
    totalPaid,
    totalInvoiced,
    balanceDue: Math.max(balanceDue, 0),
    overduePayments,
    unbookedInvoices,
    registration,
    overdueInvoiceCount: oiResult.rows[0]?.overdue_count || 0
  };
}

async function getClientOverdueBreakdown(clientId) {
  const { balanceDue, overduePayments, overdueInvoiceCount, unbookedInvoices, registration } = await getClientFinancialTotals(clientId);

  const totalOverdue = balanceDue;
  const overdueCount = overduePayments.filter((payment) => payment.is_overdue).length + overdueInvoiceCount + unbookedInvoices.length
    + (registration.outstanding > 0 ? 1 : 0);

  return {
    overduePayments,
    totalOverdue,
    overdueCount
  };
}

async function queryBookingOverdueRows(clientId) {
  // Overdue = what has actually been invoiced (ledger DEBITs) for a booking minus what
  // has actually been settled against it (ledger CREDITs, excl. STAFF_SALARY, which
  // includes wallet/refund credits). Comparing against the whole quotation total would
  // flag bookings that are paid up to date but simply not yet invoiced in full.
  const result = await db.query(
    `SELECT
       b.booking_id,
       b.status,
       b.start_date,
       b.created_at,
       b.service_type,
       q.quote_id,
       q.estimate_number,
       NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') as patient_name,
       p.age as patient_age,
       led.total_invoiced as invoice_amount,
       led.total_paid as amount_paid,
       led.total_invoiced - led.total_paid as balance_due,
       led.first_invoice_at as invoice_date,
       led.reg_net,
       true as is_overdue
     FROM bookings b
     LEFT JOIN service_requests sr ON b.request_id = sr.request_id
     LEFT JOIN quotations q ON sr.active_quote_id = q.quote_id
     LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
     JOIN LATERAL (
       SELECT
         COALESCE(SUM(t.amount) FILTER (WHERE ${bookingChargeSql('t')}), 0) as total_invoiced,
         COALESCE(SUM(t.amount) FILTER (WHERE ${bookingSettledSql('t')}), 0) as total_paid,
         MIN(t.created_at) FILTER (WHERE ${bookingChargeSql('t')}) as first_invoice_at,
         ${bookingRegNetSql('t')} as reg_net
       FROM transactions t
       WHERE t.booking_id = b.booking_id
     ) led ON true
     WHERE b.client_id = $1
       AND led.total_invoiced > led.total_paid
     ORDER BY b.created_at DESC`,
    [clientId]
  );

  return result.rows.map((row) => ({
    ...row,
    transaction_id: row.booking_id,
    invoice_amount: parseFloat(row.invoice_amount || 0),
    amount_paid: parseFloat(row.amount_paid || 0),
    balance_due: parseFloat(row.balance_due || 0),
    reg_net: parseFloat(row.reg_net || 0),
    days_overdue: row.invoice_date
      ? Math.max(Math.floor((Date.now() - new Date(row.invoice_date).getTime()) / 86400000), 0)
      : 0,
    is_fully_paid: false
  }));
}

// Every client's Overdue in ONE query, as a derived table (client_id, overdue). Same rules as
// getClientFinancialTotals().balanceDue — booking balances owed + open overdue_invoices + unpaid
// unbooked product invoices + registration fee outstanding, never negative — but set-based, so a
// list of thousands of clients can be sorted by it (the per-client function takes ~10 ms × 7 queries
// each). If you change a rule above, change it here too; scripts/checkClientOverdueSql.js compares them.
const clientOverdueTableSql = () => `(
  SELECT cp.client_profile_id AS client_id,
         GREATEST(
           COALESCE(bk.owed, 0) + COALESCE(oi.open_overdue, 0) + COALESCE(ub.owing, 0)
           -- registration payment with no booking pays the fee charged on an owing booking
           - LEAST(GREATEST(ROUND(COALESCE(rg.credit, 0) - COALESCE(rg.debit, 0), 2), 0), COALESCE(bk.reg_payable, 0))
           + CASE WHEN cp.reg_fee_status = 'WAIVED' OR ${TIER_SQL} = '${TIERS.INACTIVE}' THEN 0
                  ELSE GREATEST(ROUND(COALESCE(rg.debit, 0) - COALESCE(rg.credit, 0), 2), 0) END,
           0) AS overdue
  FROM client_profiles cp
  LEFT JOIN (
    SELECT b.client_id, SUM(x.inv - x.paid) AS owed,
           SUM(LEAST(x.inv - x.paid, x.reg_net)) AS reg_payable
    FROM bookings b
    JOIN (
      SELECT t.booking_id,
             COALESCE(SUM(t.amount) FILTER (WHERE ${bookingChargeSql('t')}), 0) AS inv,
             COALESCE(SUM(t.amount) FILTER (WHERE ${bookingSettledSql('t')}), 0) AS paid,
             ${bookingRegNetSql('t')} AS reg_net
      FROM transactions t WHERE t.booking_id IS NOT NULL GROUP BY t.booking_id
    ) x ON x.booking_id = b.booking_id
    WHERE x.inv > x.paid
    GROUP BY b.client_id
  ) bk ON bk.client_id = cp.client_profile_id
  LEFT JOIN (
    SELECT o.client_id,
           SUM(o.amount) FILTER (WHERE o.status = 'OVERDUE' AND NOT (o.source_type = 'REGISTRATION_FEE' AND rd.client_id IS NOT NULL)) AS open_overdue
    FROM overdue_invoices o
    LEFT JOIN (SELECT DISTINCT client_id FROM transactions
               WHERE category::text = 'REGISTRATION_FEE' AND transaction_type = 'DEBIT') rd ON rd.client_id = o.client_id
    GROUP BY o.client_id
  ) oi ON oi.client_id = cp.client_profile_id
  LEFT JOIN (
    SELECT i.client_id, SUM(${invoiceOverdueSql('i')}) AS owing
    FROM invoices i
    WHERE ${unbookedDueInvoiceSql('i')} AND ${invoiceOverdueSql('i')} > 0.005
    GROUP BY i.client_id
  ) ub ON ub.client_id = cp.client_profile_id
  LEFT JOIN (
    SELECT client_id,
           SUM(amount) FILTER (WHERE transaction_type = 'DEBIT'  AND booking_id IS NULL) AS debit,
           SUM(amount) FILTER (WHERE transaction_type = 'CREDIT' AND booking_id IS NULL) AS credit
    FROM transactions WHERE category::text = 'REGISTRATION_FEE' GROUP BY client_id
  ) rg ON rg.client_id = cp.client_profile_id
)`;

// Every booking's overdue in ONE query, as a derived table (booking_id, overdue). Same figure the
// booking page shows (bookingSettlement.getBookingFinancialTotals): revoked days netted out, so
// overdue = invoiced − paid + reversed, never negative.
const bookingOverdueTableSql = () => `(
  SELECT t.booking_id,
         GREATEST(
           COALESCE(SUM(t.amount) FILTER (WHERE ${bookingChargeSql('t')}), 0)
           - COALESCE(SUM(t.amount) FILTER (WHERE t.transaction_type = 'CREDIT' AND COALESCE(t.category::text, '') <> 'STAFF_SALARY'), 0)
           + COALESCE(SUM(t.amount) FILTER (WHERE t.transaction_type = 'CREDIT' AND ${refundedReversalSql('t')}), 0),
           0) AS overdue
  FROM transactions t
  WHERE t.booking_id IS NOT NULL
  GROUP BY t.booking_id
)`;

module.exports = {
  clientOverdueTableSql,
  bookingOverdueTableSql,
  NON_PAYMENT_CREDIT_CATEGORIES,
  NON_CHARGE_DEBIT_CATEGORIES,
  BOOKING_NON_CHARGE_DEBIT_CATEGORIES,
  bookingChargeSql,
  bookingSettledSql,
  bookingRegNetSql,
  refundedReversalSql,
  unbookedDueInvoiceSql,
  invoiceUnpaidSql,
  invoiceOverdueSql,
  queryUnbookedInvoiceRows,
  queryRegistrationOutstanding,
  getClientFinancialTotals,
  getClientOverdueBreakdown,
  queryBookingOverdueRows,
};
