const db = require('../config/db');
const bcrypt = require('bcrypt');
const { logActivity } = require('../utils/activityLogger');
const { createPaymentReceipt } = require('../services/receiptService');
const { sendSms } = require('../utils/sms');
const { getOrCreateClientProfileForQuotation, sendClientWelcomeCredentials } = require('../services/clientBootstrapService');
const { ensureCombinedInvoice, ensureRegFeeInvoiceRecord } = require('./quoteController');
const { bookingChargeSql, bookingSettledSql } = require('../services/clientFinancials');
const { applyInvoicePayment, lineItemDuplicateSql } = require('./invoiceController');
const { creditSalespersonForRegistration } = require('../services/clientSalespersonService');
const { computeRegFeeSplit, settleRegistrationFee } = require('../services/registrationFeeSplit');
const { recordRegFeeInvoiceDebit } = require('../services/registrationFeeService');
const { resolveBankAccountId } = require('../utils/pettyCash');
const { parsePaymentDate } = require('../utils/paymentDate');
const { creditClientWallet, settleBookingOutstandingFromWallet, settleQuoteBookingFromWallet, getOpenRegFee, settleRegFeeIfCovered } = require('../services/walletService');
const { reconcileBookingDays } = require('../services/dayAllocation');
const { releaseClosedBookingSurplus } = require('../services/bookingSurplus');
const { payFromWallet } = require('../services/walletPayments');
const bookingQuotes = require('../services/bookingQuotes');
const { pendingAmount: pendingApprovalAmount } = require('../services/billingApprovals');
const { bookingOfQuote, quoteDue, splitQuotePayment, loadBookings, OPEN: OPEN_BOOKINGS } = require('../services/paymentRouting');

// Automatic split (see services/paymentRouting.js), inside the payment's own transaction: the
// quotation's products are invoiced, then the amount is spread over what is due. If the products
// can't be invoiced (e.g. a rental with no free unit) the payment is still recorded, and their share
// is kept in the wallet.
async function prepareAutoSplit(client, quoteId, amount, actorUserId) {
  const { acceptProductQuoteCore, unbilledLineIds } = require('./quoteController');
  const productQuoteId = (await quoteDue(client, quoteId)).product_quote_id;
  if (productQuoteId && (await unbilledLineIds(client, productQuoteId)).length > 0) {
    await client.query('SAVEPOINT bill_products');
    try {
      await acceptProductQuoteCore(client, productQuoteId, { actorUserId });
      await client.query('RELEASE SAVEPOINT bill_products');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT bill_products');
      console.error('Products not invoiced with the payment:', err.message);
    }
  }
  const due = await quoteDue(client, quoteId);
  // Only what has an invoice can be paid.
  return splitQuotePayment({ ...due, products: due.invoiced }, amount);
}

// Debt comes first: money this quotation did not need (or a quotation that isn't booked yet) clears
// what a running booking still owes. Only when exactly one owes, and never from money kept for others.
async function clearRunningDebt(client, { client_id, verified_by }) {
  const owing = (await loadBookings(client, client_id)).filter((b) => OPEN_BOOKINGS.includes(b.status) && b.owed > 0.005);
  if (owing.length !== 1) return;
  await settleBookingOutstandingFromWallet(client, { booking_id: owing[0].booking_id, client_id, verified_by });
}

// Who a quotation payment is for. A booking quotation already knows its client; one raised from a
// service request may need the client account created first.
async function paymentParty(client, quotation) {
  if (!bookingQuotes.isBookingQuote(quotation)) return getOrCreateClientProfileForQuotation(client, quotation);
  const res = await client.query(`SELECT payer_name, payer_mobile FROM quote_parties WHERE quote_id = $1`, [quotation.quote_id]);
  return { client_id: quotation.client_id, client_profile_created: false, temp_password: null, ...res.rows[0] };
}

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// One-off charges on a SERVICE quote (custom charges, transport, etc.) get their own
// allocation row: any CHARGE that is not the care rate, the registration fee or a discount.
// `executor` is either db or a transaction client.
async function getCustomChargeStatus(executor, quoteId) {
  const baseSelect = (paidExpr) => `
    SELECT li.line_item_id, li.description, li.amount, ${paidExpr} AS paid
    FROM quote_line_items li
    WHERE li.quote_id = $1
      AND li.item_type = 'CHARGE'
      AND li.is_registration_fee = false
      AND COALESCE(li.item_subtype, '') NOT IN ('RATE_DAILY', 'RATE_SHIFT')
    ORDER BY li.sort_order, li.created_at`;
  let rows;
  try {
    rows = (await executor.query(
      baseSelect('COALESCE((SELECT SUM(a.amount) FROM quote_line_item_payments a WHERE a.line_item_id = li.line_item_id), 0)'),
      [quoteId]
    )).rows;
  } catch (err) {
    // 42P01: quote_line_item_payments not created yet (npm run migrate). Treat as nothing
    // tracked yet rather than breaking the whole payment screen.
    if (err.code !== '42P01') throw err;
    rows = (await executor.query(baseSelect('0'), [quoteId])).rows;
  }
  return rows.map((r) => {
    const amount = parseFloat(r.amount) || 0;
    const paid = parseFloat(r.paid) || 0;
    return {
      line_item_id: r.line_item_id,
      description: r.description,
      amount,
      paid,
      remaining: Math.max(Math.round((amount - paid) * 100) / 100, 0),
    };
  });
}

// Drops custom charges the admin removed while allocating a payment (e.g. the client
// collected the patient themselves, so the transport fee no longer applies). The rows are
// deleted outright, the same way quoteController.updateQuoteLineItems drops edited-out
// items, so they fall out of the quote total and every invoice built from it.
//  - Its own LINE_ITEM invoice is deleted with it. That invoice is only a document — the
//    money for a custom charge is recorded in quote_line_item_payments, not against the
//    invoice — so nothing is lost (any invoice_payments rows cascade; their transactions
//    are kept so the money stays on the books).
//  - Anything already paid towards it stays paid on the quotation: the payment_tracking
//    row and the wallet credit are untouched, only the per-charge split
//    (quote_line_item_payments, ON DELETE CASCADE) goes. With the charge gone that money
//    simply counts towards the rest of the quotation.
// Irreversible — the form asks the admin to confirm first. Must run inside the caller's
// transaction. Returns the removed rows, or throws an error carrying statusCode 400.
async function removeQuoteCustomCharges(client, quoteId, lineItemIds) {
  const ids = [...new Set((lineItemIds || []).filter((id) => typeof id === 'string' && uuidRegex.test(id)))];
  if (ids.length === 0) return [];

  const customStatus = await getCustomChargeStatus(client, quoteId);
  const removed = [];
  for (const id of ids) {
    const item = customStatus.find((c) => c.line_item_id === id);
    if (!item) throw Object.assign(new Error('Only custom charges on this quotation can be removed'), { statusCode: 400 });
    removed.push(item);
  }

  const deletedInvoices = await client.query(
    `DELETE FROM invoices WHERE line_item_id = ANY($1::uuid[]) RETURNING invoice_id, invoice_code, line_item_id, amount`,
    [ids]
  );
  for (const item of removed) {
    item.deleted_invoices = deletedInvoices.rows
      .filter((inv) => inv.line_item_id === item.line_item_id)
      .map((inv) => ({ invoice_id: inv.invoice_id, invoice_code: inv.invoice_code, amount: parseFloat(inv.amount) || 0 }));
  }
  await client.query(`UPDATE deposits SET source_line_item_id = NULL WHERE source_line_item_id = ANY($1::uuid[])`, [ids]);

  await client.query(`DELETE FROM quote_line_items WHERE quote_id = $1 AND line_item_id = ANY($2::uuid[])`, [quoteId, ids]);

  // Re-derive the totals (and the legacy transport_fee column, matched the same way
  // createModularQuotation sets it) from what is left.
  await client.query(`
    UPDATE quotations q
    SET sub_total = t.total, total_amount = t.total, transport_fee = t.transport, updated_at = CURRENT_TIMESTAMP
    FROM (
      SELECT COALESCE(SUM(amount), 0) AS total,
             COALESCE((SELECT amount FROM quote_line_items
                       WHERE quote_id = $1 AND LOWER(description) LIKE '%transport%'
                       ORDER BY sort_order LIMIT 1), 0) AS transport
      FROM quote_line_items WHERE quote_id = $1
    ) t
    WHERE q.quote_id = $1
  `, [quoteId]);

  return removed;
}

function extractActorRole(role) {
  const raw = Array.isArray(role) ? role[0] : role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

async function getActorName(userId) {
  const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
  return result.rows[0]?.full_name || 'Admin';
}

async function safeLog(params) {
  try {
    await logActivity(params);
  } catch (err) {
    console.error('Activity log error:', err);
  }
}

/**
 * Record a payment for a quotation
 * POST /api/quotations/:quote_id/record-payment
 */
const recordPayment = async (req, res) => {
  const client = await db.pool.connect();

  try {
    const { quote_id } = req.params;
    const uploadedSlipUrl = req.file?.location || null;
    const {
      amount_received,
      payment_method,
      bank_account_id,
      cheque_number,
      cheque_date,
      reference_number,
      slip_url,
      notes
    } = req.body;
    const paymentSlipUrl = uploadedSlipUrl || slip_url || null;

    await client.query('BEGIN');

    // Validate quote_id format
    if (!quote_id || !uuidRegex.test(quote_id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'error',
        message: 'Invalid quote ID format'
      });
    }

    // Validate required fields
    if (!amount_received || amount_received <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'error',
        message: 'amount_received is required and must be greater than 0'
      });
    }

    if (!payment_method) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'error',
        message: 'payment_method is required (BANK_TRANSFER, CASH_DEPOSIT, CASH, CHEQUE)'
      });
    }

    // Validate payment method
    const validMethods = ['BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE'];
    if (!validMethods.includes(payment_method)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'error',
        message: `Invalid payment_method. Must be one of: ${validMethods.join(', ')}`
      });
    }

    // Validate conditional fields based on payment method
    if (['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(payment_method)) {
      if (!bank_account_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          message: `bank_account_id is required for ${payment_method}`
        });
      }
    }

    if (payment_method === 'CHEQUE') {
      if (!cheque_number || !cheque_date) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          message: 'cheque_number and cheque_date are required for CHEQUE payments'
        });
      }
    }

    // Verify bank account exists and is active (if provided)
    if (bank_account_id) {
      const bankCheck = await client.query(`
        SELECT account_id, is_active FROM bank_accounts WHERE account_id = $1
      `, [bank_account_id]);

      if (bankCheck.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          status: 'error',
          message: 'Bank account not found'
        });
      }

      if (!bankCheck.rows[0].is_active) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          message: 'Bank account is not active'
        });
      }
    }

    // Verify quotation exists
    const quoteCheck = await client.query(`
      SELECT 
        quote_id,
        booking_id,
        total_amount,
        request_id,
        status,
        client_id,
        quote_purpose
      FROM quotations
      WHERE quote_id = $1
    `, [quote_id]);

    if (quoteCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        status: 'error',
        message: 'Quotation not found'
      });
    }

    const quotation = quoteCheck.rows[0];

    // CASH payments have no client-supplied bank account — route them to Petty Cash instead.
    const resolvedBankAccountId = await resolveBankAccountId(payment_method, bank_account_id);

    // Bootstrap a client profile if this quotation belongs to a brand-new customer
    const clientBootstrap = await paymentParty(client, quotation);
    const client_id = clientBootstrap.client_id;

    // Get total paid so far (sum from payment_tracking)
    const paidCheck = await client.query(`
      SELECT COALESCE(SUM(amount_received), 0) as total_paid
      FROM payment_tracking
      WHERE quote_id = $1 AND status = 'VERIFIED'
    `, [quote_id]);

    const total_paid_so_far = parseFloat(paidCheck.rows[0].total_paid);
    const new_total = total_paid_so_far + parseFloat(amount_received);
    // Wallet money already applied to a booking quotation counts towards its total, but not
    // towards the registration fee (which only cash payments settle).
    const wallet_applied = await bookingQuotes.walletApplied(client, quote_id);

    // Payment no longer gets capped/rejected against the quotation total — every
    // service-charge rupee (registration fee aside, split out below) is credited to
    // the client's real wallet balance instead of the booking directly. A booking
    // only ever draws from the wallet when a day/shift is actually invoiced (see
    // walletService.drawWalletForBooking, called from applyInvoiceDecision and the
    // LIVE_IN auto-invoicing cron) — so nothing is ever "stuck" pre-funding a
    // booking that ends early, and no refund step is needed for that money.

    // Get verified_by from auth context
    const verified_by = req.user?.user_id || null;

    // Insert payment tracking record
    const paymentResult = await client.query(`
      INSERT INTO payment_tracking (
        quote_id,
        client_id,
        amount_received,
        payment_method,
        bank_account_id,
        cheque_number,
        cheque_date,
        reference_number,
        slip_url,
        status,
        verified_by,
        notes,
        payment_date,
        verified_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
      RETURNING 
        payment_id,
        quote_id,
        amount_received,
        payment_method,
        reference_number,
        status,
        payment_date,
        verified_at
    `, [
      quote_id,
      client_id,
      amount_received,
      payment_method,
      resolvedBankAccountId,
      cheque_number || null,
      cheque_date || null,
      reference_number || null,
      paymentSlipUrl,
      'VERIFIED',
      verified_by,
      notes || null
    ]);

    const payment = paymentResult.rows[0];

    // Service-charge money no longer touches booking_payment_tracking/amount_paid
    // at payment time — it all becomes wallet credit below. Keep amount_quotated
    // (and last_payment_date, for display) in sync either way a booking is found:
    // via quotation.booking_id once linked, or via request_id before it is.
    if (bookingQuotes.isBookingQuote(quotation)) {
      // A booking quotation never rewrites the booking's quoted figure.
      await client.query(`UPDATE bookings SET last_payment_date = $2 WHERE booking_id = $1`, [quotation.booking_id, payment.payment_date]);
    } else if (quotation.booking_id) {
      await client.query(
        `UPDATE bookings SET amount_quotated = $2, last_payment_date = $3 WHERE booking_id = $1`,
        [quotation.booking_id, quotation.total_amount, payment.payment_date]
      );
    } else {
      await client.query(
        `UPDATE bookings SET amount_quotated = $2, last_payment_date = NOW() WHERE booking_id = $1`,
        [await bookingOfQuote(client, quote_id), quotation.total_amount]
      );
    }

    // Split off any portion of this payment that crosses the registration-fee
    // threshold into its own REGISTRATION_FEE transaction (see
    // services/registrationFeeSplit.js) — computed BEFORE this payment is
    // recorded anywhere, since it needs the totals as they stood immediately
    // prior. total_paid_so_far above is exactly that.
    const regFeeSplit = await computeRegFeeSplit(client, {
      client_id,
      quote_id,
      amount: parseFloat(amount_received),
      totalPaidBefore: total_paid_so_far,
    });

    if (regFeeSplit.regFeePortion > 0) {
      // Book the fee as invoiced now, not at booking conversion, so Total Invoiced and the
      // payment balance out the moment the client pays (adopted by the booking later).
      try {
        await recordRegFeeInvoiceDebit(client, {
          client_id, amount: regFeeSplit.regFeeItem?.amount || regFeeSplit.regFeePortion, quote_id,
          notes: 'Registration fee invoiced (paid on quotation)',
        });
      } catch (debitErr) {
        console.error('Failed to record registration fee debit (recordPayment):', debitErr.message);
      }
      await client.query(`
        INSERT INTO transactions (
          payment_tracking_id, booking_id, quote_id, client_id, category, amount,
          payment_method, bank_account_id, cheque_number, cheque_date, reference_number,
          receipt_url, verified_by, status, notes, transaction_type, created_at
        ) VALUES ($1, $2, $3, $4, 'REGISTRATION_FEE', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'CREDIT', NOW())
        ON CONFLICT (payment_tracking_id) WHERE category = 'REGISTRATION_FEE' DO UPDATE SET
          booking_id = EXCLUDED.booking_id,
          quote_id = EXCLUDED.quote_id,
          client_id = EXCLUDED.client_id,
          amount = EXCLUDED.amount,
          payment_method = EXCLUDED.payment_method,
          bank_account_id = EXCLUDED.bank_account_id,
          cheque_number = EXCLUDED.cheque_number,
          cheque_date = EXCLUDED.cheque_date,
          receipt_url = EXCLUDED.receipt_url,
          reference_number = EXCLUDED.reference_number,
          verified_by = EXCLUDED.verified_by,
          status = EXCLUDED.status,
          notes = EXCLUDED.notes
        `, [
        payment.payment_id,
        quotation.booking_id || null,
        quote_id,
        client_id,
        regFeeSplit.regFeePortion,
        payment_method,
        resolvedBankAccountId,
        cheque_number || null,
        cheque_date || null,
        reference_number || null,
        paymentSlipUrl,
        verified_by,
        'COMPLETED',
        notes || null,
      ]);
    }

    // Everything left after the registration-fee carve-out is service-charge
    // money — credited to the client's real wallet balance rather than a
    // booking directly (see walletService.creditClientWallet), and earmarked for
    // this quote's booking so it can be settled if that booking ends early.
    // When the quote isn't converted yet there's no booking to earmark against;
    // convertToBookingInternal backfills the earmark at conversion time.
    if (regFeeSplit.remainderAmount > 0) {
      await creditClientWallet(client, {
        client_id,
        quote_id,
        earmark_booking_id: quotation.booking_id || null,
        amount: regFeeSplit.remainderAmount,
        payment_method,
        bank_account_id: resolvedBankAccountId,
        cheque_number: cheque_number || null,
        cheque_date: cheque_date || null,
        reference_number: reference_number || null,
        receipt_url: paymentSlipUrl,
        notes: notes || null,
        verified_by,
      });

      // Charges already invoiced on the booking before this money arrived would
      // otherwise stay overdue while the cash sits in the wallet — clear them now.
      await settleQuoteBookingFromWallet(client, { quote_id, client_id, verified_by });
    }

    // Fetch bank account details (client-supplied, or the Petty Cash account for CASH)
    let bank_account = null;
    if (resolvedBankAccountId) {
      const bankResult = await client.query(`
        SELECT account_id, account_nickname, account_number, bank_name
        FROM bank_accounts
        WHERE account_id = $1
      `, [resolvedBankAccountId]);

      if (bankResult.rows.length > 0) {
        bank_account = bankResult.rows[0];
      }
    }

    const remaining_balance = quotation.total_amount - new_total - wallet_applied;

    // Registration fee as a quote line item (see ModularQuoteBuilder's "Add
    // Registration Fee") is treated as the first "bucket" any payment on this
    // quote fills — once cumulative verified payments reach that item's own
    // amount, the client's registration is considered settled even if the
    // rest of the quote (service charges) isn't fully paid yet. Idempotent:
    // only fires while reg_fee_status isn't already PAID/WAIVED. Reuses the
    // regFeeItem already looked up by computeRegFeeSplit above rather than
    // querying quote_line_items again.
    let registrationFeeSettled = false;
    try {
      if (regFeeSplit.regFeeItem && new_total >= parseFloat(regFeeSplit.regFeeItem.amount)) {
        registrationFeeSettled = await settleRegistrationFee(client, {
          client_id,
          regFeeItem: regFeeSplit.regFeeItem,
          verified_by,
          creditSalespersonForRegistration,
        });
      }
    } catch (regFeeErr) {
      console.error('Registration fee settlement check failed (recordPayment):', regFeeErr.message);
    }

    await client.query('COMMIT');

    // Welcome a brand-new client: when recording this payment created their login
    // account, send their login id (mobile number) and temporary password so they can
    // sign in and set their own password. Mirrors the booking-conversion onboarding.
    // Only fires when a fresh user account was created here (temp_password is set), so
    // existing customers are never re-notified and no duplicate account is implied.
    sendClientWelcomeCredentials(clientBootstrap);

    // Generate a payment receipt (PDF stored on Cloudinary + tracked in DB).
    // Delivery to the client over WhatsApp is a separate, admin-triggered action.
    ;(async () => {
      try {
        let lineItem;
        if (quotation.booking_id) {
          const info = await db.query(
            `SELECT b.booking_code, b.service_type, NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name
             FROM bookings b
             LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
             WHERE b.booking_id = $1`,
            [quotation.booking_id]
          );
          const row = info.rows[0] || {};
          const descParts = [];
          if (row.patient_name) descParts.push(`Patient: ${row.patient_name}`);
          if (row.service_type) descParts.push(String(row.service_type).replace(/_/g, ' '));
          lineItem = {
            label: `Booking ${row.booking_code || ''}`.trim(),
            description: descParts.join(' · '),
            amount: parseFloat(amount_received),
          };
        } else {
          const estRes = await db.query('SELECT estimate_number FROM quotations WHERE quote_id = $1', [quote_id]);
          const est = estRes.rows[0]?.estimate_number;
          lineItem = {
            label: est ? `Quotation ${est}` : 'Quotation Payment',
            description: 'Payment against quotation',
            amount: parseFloat(amount_received),
          };
        }

        await createPaymentReceipt({
          client_id,
          source_type: 'QUOTE_PAYMENT',
          source_id: payment.payment_id,
          total_amount: parseFloat(amount_received),
          payment_method,
          reference_number: reference_number || null,
          cheque_number: cheque_number || null,
          bank_account_id: resolvedBankAccountId,
          payment_date: payment.payment_date || new Date(),
          line_items: [lineItem],
          generated_by: verified_by,
        });
      } catch (e) {
        console.error('[Receipt] Generation error (recordPayment):', e.message);
      }
    })();

    // Makes the combined invoice, or updates its PDF with this payment. Sending it to the client is a
    // separate step (receiptController.sendReceiptWhatsApp).
    ensureCombinedInvoice(quote_id).catch((e) =>
      console.error('[Invoice] Generation error (recordPayment):', e.message)
    );

    // The registration fee gets its own standalone invoice as soon as
    // cumulative payments cover it — independent of the combined Invoice
    // above, which may still be waiting on the rest of the quote.
    if (regFeeSplit.regFeeItem && new_total >= parseFloat(regFeeSplit.regFeeItem.amount)) {
      ensureRegFeeInvoiceRecord(quote_id, {
        clientId: client_id,
        registrationFee: regFeeSplit.regFeeItem.amount,
        payerName: clientBootstrap.payer_name,
      }).catch((e) =>
        console.error('[Invoice] Reg fee invoice generation error (recordPayment):', e.message)
      );
    }

    await safeLog({
      actorUserId: req.user?.user_id,
      actorName: await getActorName(req.user?.user_id).catch(() => 'Admin'),
      actorRole: extractActorRole(req.user?.role),
      actionType: 'QUOTE_PAYMENT_RECORDED',
      entityType: 'QUOTATION',
      entityId: quote_id,
      details: {
        quote_id,
        payment_id: payment.payment_id,
        amount_received: parseFloat(amount_received),
        payment_method,
        reference_number: reference_number || null,
        total_paid: new_total,
        remaining_balance,
        percent_paid: ((new_total / quotation.total_amount) * 100).toFixed(2),
        has_slip: !!paymentSlipUrl,
      },
    });

    res.status(201).json({
      status: 'success',
      message: 'Payment recorded successfully',
      data: {
        payment_id: payment.payment_id,
        quote_id: payment.quote_id,
        amount_received: parseFloat(payment.amount_received),
        payment_method: payment.payment_method,
        bank_account: bank_account,
        reference_number: payment.reference_number,
        slip_url: paymentSlipUrl,
        status: payment.status,
        verified_at: payment.verified_at,
        created_at: payment.payment_date,
        client_profile_created: clientBootstrap.client_profile_created
      },
      payment_summary: {
        total_amount: parseFloat(quotation.total_amount),
        total_paid: new_total,
        remaining_balance: Math.max(0, remaining_balance),
        percent_paid: Math.min(100, (new_total / quotation.total_amount) * 100).toFixed(2),
        service_credited_to_wallet: regFeeSplit.remainderAmount > 0.005 ? regFeeSplit.remainderAmount : 0
      },
      registration_fee_settled: registrationFeeSettled
    });
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Rollback error while recording payment:', rollbackError);
    }
    console.error('Error recording payment:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to record payment',
      error: error.message
    });
  } finally {
    client.release();
  }
};

/**
 * Record a single payment and split it across up to three admin-chosen
 * buckets in one action: Registration Fee, (remaining) Service Charges, and
 * Products & Rentals — replacing the old flow where an admin had to record
 * the service portion and the product portion as two separate payments.
 * Registration fee is a hard-gated priority bucket: until it's fully covered
 * by this payment's own allocation (or was already settled by an earlier
 * payment), the other two buckets must be 0 — same waterfall order
 * recordPayment above enforces implicitly, just made explicit and
 * admin-chosen instead of auto-computed.
 *
 * The service+reg-fee portion still lands in payment_tracking (one row for
 * whatever their combined allocation is); the products portion is applied
 * against the linked PRODUCT quote's own `invoices` row(s) via
 * invoiceController.applyInvoicePayment, which now supports partial
 * instalments — so a product/rental bucket no longer has to be paid in full
 * in the same action.
 *
 * POST /api/quotes/:quote_id/record-payment-allocated
 */
const recordAllocatedPayment = async (req, res) => {
  const client = await db.pool.connect();

  try {
    const { quote_id } = req.params;
    const uploadedSlipUrl = req.file?.location || null;
    const {
      amount_received,
      allocations,
      payment_method,
      bank_account_id,
      cheque_number,
      cheque_date,
      reference_number,
      slip_url,
      notes,
      payment_date
    } = req.body;
    const paymentSlipUrl = uploadedSlipUrl || slip_url || null;

    const parsedDate = parsePaymentDate(payment_date);
    if (parsedDate.error) {
      return res.status(400).json({ status: 'error', message: parsedDate.error });
    }
    const ledgerTimestamp = parsedDate.ledgerTimestamp;

    let parsedAllocations;
    let autoOverflow = null;
    if (req.autoSplit) {
      if (!(parseFloat(amount_received) > 0) || !uuidRegex.test(quote_id || '')) {
        return res.status(400).json({ status: 'error', message: 'A quotation and an amount are required' });
      }
      await client.query('BEGIN');
      const split = await prepareAutoSplit(client, quote_id, parseFloat(amount_received), req.user?.user_id || null);
      parsedAllocations = split.allocations;
      autoOverflow = { type: 'WALLET' };
    } else try {
      parsedAllocations = typeof allocations === 'string' ? JSON.parse(allocations) : (allocations || {});
    } catch {
      return res.status(400).json({ status: 'error', message: 'allocations must be valid JSON' });
    }
    const regFeeAlloc = parseFloat(parsedAllocations.reg_fee) || 0;
    const serviceAlloc = parseFloat(parsedAllocations.service) || 0;
    let productsAlloc = parseFloat(parsedAllocations.products) || 0;
    // custom: { [line_item_id]: amount } — money assigned to specific custom charges
    const customInput = parsedAllocations.custom && typeof parsedAllocations.custom === 'object' ? parsedAllocations.custom : {};
    const customEntries = Object.entries(customInput)
      .map(([lineItemId, raw]) => [lineItemId, parseFloat(raw) || 0]);
    const customTotal = customEntries.reduce((sum, [, amt]) => sum + Math.max(amt, 0), 0);
    const totalAlloc = regFeeAlloc + serviceAlloc + productsAlloc + customTotal;

    // A client can legitimately pay more than what's due on this quotation.
    // Whatever's left over after the three buckets above are maxed out isn't
    // rejected — it's routed to an admin-chosen destination instead (see
    // `overflow` handling near the end of this function): credited to the
    // client's wallet, or applied to an overdue booking's balance.
    let overflow;
    if (autoOverflow) overflow = autoOverflow;
    else try {
      overflow = req.body.overflow
        ? (typeof req.body.overflow === 'string' ? JSON.parse(req.body.overflow) : req.body.overflow)
        : null;
    } catch {
      return res.status(400).json({ status: 'error', message: 'overflow must be valid JSON' });
    }

    let removedLineItemIds;
    if (req.autoSplit) removedLineItemIds = [];
    else try {
      removedLineItemIds = typeof req.body.removed_line_item_ids === 'string'
        ? JSON.parse(req.body.removed_line_item_ids)
        : (req.body.removed_line_item_ids || []);
    } catch {
      return res.status(400).json({ status: 'error', message: 'removed_line_item_ids must be valid JSON' });
    }

    if (!req.autoSplit) await client.query('BEGIN');

    if (!quote_id || !uuidRegex.test(quote_id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Invalid quote ID format' });
    }

    if (!amount_received || amount_received <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'amount_received is required and must be greater than 0' });
    }

    if (regFeeAlloc < 0 || serviceAlloc < 0 || productsAlloc < 0 || customEntries.some(([, amt]) => amt < 0)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Allocations cannot be negative' });
    }

    const overflowAmount = Math.round((parseFloat(amount_received) - totalAlloc) * 100) / 100;

    if (overflowAmount < -0.01) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Allocations cannot exceed the amount received' });
    }

    if (overflowAmount > 0.01) {
      if (!overflow || !['WALLET', 'BOOKING_PAYOFF'].includes(overflow.type)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          message: `Payment exceeds what's due on this quotation by ${overflowAmount.toFixed(2)} — specify overflow.type ('WALLET' or 'BOOKING_PAYOFF') to say what to do with the extra`,
        });
      }
      if (overflow.type === 'BOOKING_PAYOFF' && !overflow.booking_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: 'overflow.booking_id is required for BOOKING_PAYOFF' });
      }
    }

    if (!payment_method) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'payment_method is required (BANK_TRANSFER, CASH_DEPOSIT, CASH, CHEQUE)' });
    }
    const validMethods = ['BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE'];
    if (!validMethods.includes(payment_method)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Invalid payment_method. Must be one of: ${validMethods.join(', ')}` });
    }
    if (['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(payment_method) && !bank_account_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `bank_account_id is required for ${payment_method}` });
    }
    if (payment_method === 'CHEQUE' && (!cheque_number || !cheque_date)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'cheque_number and cheque_date are required for CHEQUE payments' });
    }
    if (bank_account_id) {
      const bankCheck = await client.query(`SELECT account_id, is_active FROM bank_accounts WHERE account_id = $1`, [bank_account_id]);
      if (bankCheck.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Bank account not found' });
      }
      if (!bankCheck.rows[0].is_active) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: 'Bank account is not active' });
      }
    }

    const quoteCheck = await client.query(`
      SELECT q.quote_id, q.booking_id, q.total_amount, q.request_id, q.status, q.client_id, q.quote_purpose,
             pq.quote_id as product_quote_id
      FROM quotations q
      LEFT JOIN quotations pq ON pq.linked_quote_id = q.quote_id AND pq.quote_type = 'PRODUCT'
      WHERE q.quote_id = $1
    `, [quote_id]);

    if (quoteCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Quotation not found' });
    }

    const quotation = quoteCheck.rows[0];

    // Custom charges the admin removed from the allocation form — taken off the quotation
    // before anything below works out what is still due.
    let removedLineItems = [];
    if (Array.isArray(removedLineItemIds) && removedLineItemIds.length > 0) {
      removedLineItems = await removeQuoteCustomCharges(client, quote_id, removedLineItemIds);
      const totalRes = await client.query(`SELECT total_amount FROM quotations WHERE quote_id = $1`, [quote_id]);
      quotation.total_amount = totalRes.rows[0].total_amount;
    }

    // CASH payments have no client-supplied bank account — route them to Petty Cash instead.
    const resolvedBankAccountId = await resolveBankAccountId(payment_method, bank_account_id);

    const clientBootstrap = await paymentParty(client, quotation);
    const client_id = clientBootstrap.client_id;

    const paidCheck = await client.query(`
      SELECT COALESCE(SUM(amount_received), 0) as total_paid
      FROM payment_tracking
      WHERE quote_id = $1 AND status = 'VERIFIED'
    `, [quote_id]);
    const total_paid_so_far = parseFloat(paidCheck.rows[0].total_paid);

    const regFeeItemRes = await client.query(
      `SELECT li.line_item_id, li.amount, li.salesperson_id, q.reg_fee_voided_at IS NOT NULL AS voided
       FROM quote_line_items li JOIN quotations q ON q.quote_id = li.quote_id
       WHERE li.quote_id = $1 AND li.is_registration_fee = true LIMIT 1`,
      [quote_id]
    );
    const regFeeItem = regFeeItemRes.rows[0] || null;
    if (regFeeItem?.voided && parseFloat(regFeeItem.amount) - total_paid_so_far > 0.01) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'The registration fee on this quotation was voided. Edit the quotation to take the fee off, then record the payment.' });
    }
    const regFeeAmount = regFeeItem ? parseFloat(regFeeItem.amount) : 0;
    const regFeeRemaining = regFeeItem ? Math.max(regFeeAmount - total_paid_so_far, 0) : 0;
    const serviceTotalRemaining = Math.max(
      parseFloat(quotation.total_amount) - total_paid_so_far - await bookingQuotes.walletApplied(client, quote_id), 0);
    const serviceOnlyRemaining = Math.max(serviceTotalRemaining - regFeeRemaining, 0);

    // Custom charges are paid through their own rows, so the plain "service charges"
    // row only covers what is left after them.
    const customStatus = await getCustomChargeStatus(client, quote_id);
    const customRemainingAll = customStatus.reduce((sum, c) => sum + c.remaining, 0);
    const careRemaining = Math.max(serviceOnlyRemaining - customRemainingAll, 0);

    const customAllocs = [];
    for (const [lineItemId, amt] of customEntries) {
      if (amt <= 0) continue;
      const item = customStatus.find((c) => c.line_item_id === lineItemId);
      if (!item) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: 'A custom charge in this payment does not belong to this quotation' });
      }
      if (amt > item.remaining + 0.01) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: `Allocation to "${item.description}" (${amt}) exceeds its remaining amount (${item.remaining})` });
      }
      customAllocs.push({ ...item, allocated: amt });
    }

    if (regFeeAlloc > regFeeRemaining + 0.01) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Registration fee allocation (${regFeeAlloc}) exceeds remaining amount (${regFeeRemaining})` });
    }
    if (serviceAlloc > careRemaining + 0.01) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Service charges allocation (${serviceAlloc}) exceeds remaining amount (${careRemaining})` });
    }
    if (serviceAlloc + customTotal > serviceOnlyRemaining + 0.01) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Service and custom charge allocations (${serviceAlloc + customTotal}) exceed what is still due (${serviceOnlyRemaining})` });
    }
    if (regFeeRemaining - regFeeAlloc > 0.01 && (serviceAlloc > 0 || productsAlloc > 0 || customTotal > 0)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Registration fee must be fully covered before allocating this payment to other charges' });
    }

    // Product/rental bucket — applied against the linked PRODUCT quote's own
    // unpaid invoices (oldest first), each of which can now absorb a partial
    // instalment via invoiceController.applyInvoicePayment.
    let productInvoices = [];
    let productsRemaining = 0;
    if (quotation.product_quote_id) {
      const invRes = await client.query(
        // An item the admin invoiced individually is paid through that LINE_ITEM invoice (once the
        // quote is accepted). A LINE_ITEM invoice that merely duplicates an item billed elsewhere
        // is never a payment target.
        `SELECT inv.* FROM invoices inv
         WHERE inv.quote_id = $1 AND inv.status::text NOT IN ('PAID', 'CANCELLED')
           AND (inv.category <> 'LINE_ITEM'
                OR (NOT ${lineItemDuplicateSql('inv')}
                    AND (SELECT status FROM quotations WHERE quote_id = $1) = 'ACCEPTED'))
         ORDER BY inv.created_at ASC FOR UPDATE OF inv`,
        [quotation.product_quote_id]
      );
      for (const inv of invRes.rows) {
        const paidRes = await client.query(`SELECT COALESCE(SUM(amount), 0) as paid FROM invoice_payments WHERE invoice_id = $1`, [inv.invoice_id]);
        inv.__paidSoFar = parseFloat(paidRes.rows[0].paid || 0);
        productsRemaining += parseFloat(inv.amount) - inv.__paidSoFar;
      }
      productInvoices = invRes.rows;
    }
    // Money for transport that is waiting for approval has no invoice to pay yet. It is kept in the
    // wallet for the booking, and pays the invoice if the charge is approved.
    let heldAlloc = 0;
    if (quotation.product_quote_id && productsAlloc > productsRemaining + 0.01) {
      heldAlloc = Math.min(
        Math.round((productsAlloc - productsRemaining) * 100) / 100,
        await pendingApprovalAmount(client, quotation.product_quote_id));
      productsAlloc = Math.round((productsAlloc - heldAlloc) * 100) / 100;
    }
    if (productsAlloc > productsRemaining + 0.01) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Products & rentals allocation (${productsAlloc}) exceeds remaining amount (${productsRemaining})` });
    }
    if (productsAlloc > 0 && productInvoices.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'No unpaid products/rentals invoice found for this quote — accept the linked product quote first' });
    }

    // Overflow is only for money beyond EVERYTHING this quotation still asks for. If any
    // charge is still due after the admin's allocations, the extra must go to it — it may
    // not be parked in the wallet while the registration fee / services are left unpaid.
    if (overflowAmount > 0.01 && !req.autoSplit) {
      const stillDue =
        Math.max(regFeeRemaining - regFeeAlloc, 0) +
        Math.max(careRemaining - serviceAlloc, 0) +
        Math.max(customRemainingAll - customTotal, 0) +
        Math.max(productsRemaining - productsAlloc, 0);
      if (stillDue > 0.01) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          message: `${stillDue.toFixed(2)} is still due on this quotation — allocate the payment to the registration fee / charges first. Only the amount beyond what is due can be sent to the wallet or an overdue booking.`,
        });
      }
    }

    const verified_by = req.user?.user_id || null;
    const receiptLineItems = [];
    let payment = null;
    let registrationFeeSettled = false;

    // ── Registration fee + service charges bucket ──────────────────────────
    const svcAmount = regFeeAlloc + serviceAlloc + customTotal;
    if (svcAmount > 0) {
      const paymentResult = await client.query(`
        INSERT INTO payment_tracking (
          quote_id, client_id, amount_received, payment_method, bank_account_id,
          cheque_number, cheque_date, reference_number, slip_url, status,
          verified_by, notes, payment_date, verified_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'VERIFIED', $10, $11, COALESCE($12::timestamptz, NOW()), NOW())
        RETURNING payment_id, quote_id, amount_received, payment_method, reference_number, status, payment_date, verified_at
      `, [
        quote_id, client_id, svcAmount, payment_method, resolvedBankAccountId,
        cheque_number || null, cheque_date || null, reference_number || null,
        paymentSlipUrl, verified_by, notes || null, ledgerTimestamp
      ]);
      payment = paymentResult.rows[0];

      // Service-charge money no longer touches booking_payment_tracking/amount_paid
      // here either — it becomes wallet credit below (see serviceAlloc handling).
      // Keep amount_quotated/last_payment_date in sync regardless.
      if (bookingQuotes.isBookingQuote(quotation)) {
        await client.query(`UPDATE bookings SET last_payment_date = $2 WHERE booking_id = $1`, [quotation.booking_id, payment.payment_date]);
      } else if (quotation.booking_id) {
        await client.query(
          `UPDATE bookings SET amount_quotated = $2, last_payment_date = $3 WHERE booking_id = $1`,
          [quotation.booking_id, quotation.total_amount, payment.payment_date]
        );
      } else {
        await client.query(
          `UPDATE bookings SET amount_quotated = $2, last_payment_date = NOW() WHERE booking_id = $1`,
          [await bookingOfQuote(client, quote_id), quotation.total_amount]
        );
      }

      if (regFeeAlloc > 0) {
        try {
          await recordRegFeeInvoiceDebit(client, {
            client_id, amount: regFeeItem?.amount || regFeeAlloc, quote_id,
            notes: 'Registration fee invoiced (paid on quotation)',
          });
        } catch (debitErr) {
          console.error('Failed to record registration fee debit (edit payment):', debitErr.message);
        }
        await client.query(`
          INSERT INTO transactions (
            payment_tracking_id, booking_id, quote_id, client_id, category, amount,
            payment_method, bank_account_id, cheque_number, cheque_date, reference_number,
            receipt_url, verified_by, status, notes, transaction_type, created_at
          ) VALUES ($1, $2, $3, $4, 'REGISTRATION_FEE', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'CREDIT', COALESCE($15::timestamptz, NOW()))
        `, [
          payment.payment_id, quotation.booking_id || null, quote_id, client_id, regFeeAlloc,
          payment_method, resolvedBankAccountId, cheque_number || null, cheque_date || null,
          reference_number || null, paymentSlipUrl, verified_by, 'COMPLETED', notes || null,
          ledgerTimestamp,
        ]);
        receiptLineItems.push({ label: 'Registration Fee', description: 'Payment toward registration fee', amount: regFeeAlloc });
      }

      // Record which custom charge each part of this payment was for.
      for (const c of customAllocs) {
        await client.query(
          `INSERT INTO quote_line_item_payments (line_item_id, payment_id, amount) VALUES ($1, $2, $3)`,
          [c.line_item_id, payment.payment_id, c.allocated]
        );
        receiptLineItems.push({ label: 'Custom Charge', description: c.description, amount: c.allocated });
      }

      // Custom-charge money follows the same route service charges always took
      // (credited to the client's wallet); only the bookkeeping above is new.
      if (serviceAlloc + customTotal > 0) {
        await creditClientWallet(client, {
          client_id,
          quote_id,
          earmark_booking_id: quotation.booking_id || null,
          amount: serviceAlloc + customTotal,
          payment_method,
          bank_account_id: resolvedBankAccountId,
          cheque_number: cheque_number || null,
          cheque_date: cheque_date || null,
          reference_number: reference_number || null,
          receipt_url: paymentSlipUrl,
          notes: notes || 'Service charges credited to wallet',
          verified_by,
          created_at: ledgerTimestamp,
        });
        // Clear charges already invoiced on the booking before this money arrived.
        await settleQuoteBookingFromWallet(client, { quote_id, client_id, verified_by });
        if (serviceAlloc > 0) {
          receiptLineItems.push({ label: 'Service Charges', description: 'Credited to client wallet — drawn down as service is delivered', amount: serviceAlloc });
        }
      }

      const new_total = total_paid_so_far + svcAmount;
      if (regFeeItem && new_total >= regFeeAmount) {
        try {
          registrationFeeSettled = await settleRegistrationFee(client, {
            client_id, regFeeItem, verified_by, creditSalespersonForRegistration,
          });
        } catch (regFeeErr) {
          console.error('Registration fee settlement check failed (recordAllocatedPayment):', regFeeErr.message);
        }
      }
    }

    // ── Products & rentals bucket ───────────────────────────────────────────
    const productPaymentResults = [];
    if (productsAlloc > 0) {
      let remainingToApply = productsAlloc;
      for (const inv of productInvoices) {
        if (remainingToApply <= 0.005) break;
        // Re-read what's paid: the service-charge step above credits the wallet and then
        // auto-pays the booking's already-invoiced product invoices from it, so the figure
        // read before that step can be stale (applyInvoicePayment would then reject it).
        const freshPaid = await client.query(`SELECT COALESCE(SUM(amount), 0) as paid FROM invoice_payments WHERE invoice_id = $1`, [inv.invoice_id]);
        inv.__paidSoFar = parseFloat(freshPaid.rows[0].paid || 0);
        const invRemaining = parseFloat(inv.amount) - inv.__paidSoFar;
        const applyAmt = Math.min(invRemaining, remainingToApply);
        if (applyAmt <= 0.005) continue;

        const result = await applyInvoicePayment(client, {
          invoice: inv,
          amount: applyAmt,
          payment_method,
          bank_account_id,
          cheque_number,
          cheque_date,
          reference_number,
          slip_url: paymentSlipUrl,
          notes,
          actorUserId: verified_by,
          ledgerTimestamp,
        });
        productPaymentResults.push({ invoice_id: inv.invoice_id, invoice_code: inv.invoice_code, amount: applyAmt, newlyFullyPaid: result.newlyFullyPaid });
        receiptLineItems.push({ label: 'Products & Rentals', description: inv.invoice_code, amount: applyAmt });
        remainingToApply -= applyAmt;
      }
      // The wallet already cleared (part of) the product invoice from this same payment's
      // service money, so this slice of cash has no invoice left to pay — park it in the
      // wallet rather than dropping it off the ledger.
      if (remainingToApply > 0.01) {
        await creditClientWallet(client, {
          client_id,
          quote_id,
          amount: remainingToApply,
          payment_method,
          bank_account_id: resolvedBankAccountId,
          cheque_number: cheque_number || null,
          cheque_date: cheque_date || null,
          reference_number: reference_number || null,
          receipt_url: paymentSlipUrl,
          notes: notes || 'Products allocation already covered from wallet — credited to wallet',
          verified_by,
          created_at: ledgerTimestamp,
        });
        receiptLineItems.push({ label: 'Wallet Top-up', description: 'Products & rentals were already settled — credited to client wallet', amount: remainingToApply });
      }
    }

    if (heldAlloc > 0.01) {
      await creditClientWallet(client, {
        client_id,
        quote_id,
        earmark_booking_id: quotation.booking_id || null,
        amount: heldAlloc,
        payment_method,
        bank_account_id: resolvedBankAccountId,
        cheque_number: cheque_number || null,
        cheque_date: cheque_date || null,
        reference_number: reference_number || null,
        receipt_url: paymentSlipUrl,
        notes: notes || 'Transport waiting for approval — credited to wallet',
        verified_by,
        created_at: ledgerTimestamp,
      });
      receiptLineItems.push({ label: 'Wallet Top-up', description: 'Credited to client wallet', amount: heldAlloc });
    }

    // ── Overflow — whatever's left once this quotation's own dues are fully
    // covered, routed to wherever the admin chose. ──────────────────────────
    let overflowResult = null;
    if (overflowAmount > 0.01) {
      if (overflow.type === 'WALLET') {
        // Deliberately left unearmarked: the admin chose to park this beyond what
        // the quotation needed, so it stays free for any of the client's bookings.
        await creditClientWallet(client, {
          client_id,
          quote_id,
          amount: overflowAmount,
          payment_method,
          bank_account_id: resolvedBankAccountId,
          cheque_number: cheque_number || null,
          cheque_date: cheque_date || null,
          reference_number: reference_number || null,
          receipt_url: paymentSlipUrl,
          notes: notes || 'Overpayment credited to wallet',
          verified_by,
          created_at: ledgerTimestamp,
        });
        receiptLineItems.push({ label: 'Wallet Top-up', description: 'Overpayment credited to client wallet', amount: overflowAmount });
        overflowResult = { type: 'WALLET', amount: overflowAmount };
      } else if (overflow.type === 'BOOKING_PAYOFF') {
        const bookingCheck = await client.query(
          `SELECT booking_id, booking_code, client_id, status, amount_paid FROM bookings WHERE booking_id = $1 FOR UPDATE`,
          [overflow.booking_id]
        );
        if (bookingCheck.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({ status: 'error', message: 'Overflow target booking not found' });
        }
        const targetBooking = bookingCheck.rows[0];
        if (targetBooking.client_id !== client_id) {
          await client.query('ROLLBACK');
          return res.status(403).json({ status: 'error', message: 'Overflow target booking does not belong to this client' });
        }
        if (!['ACTIVE', 'OVERDUE'].includes(targetBooking.status)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ status: 'error', message: `Overflow target booking must be ACTIVE or OVERDUE (current: ${targetBooking.status})` });
        }

        const invoicedRes = await client.query(
          `SELECT COALESCE(SUM(amount), 0) as total_invoiced FROM transactions
           WHERE booking_id = $1 AND ${bookingChargeSql()} AND status = 'COMPLETED'`,
          [targetBooking.booking_id]
        );
        const overdueAmount = Math.max(
          parseFloat(invoicedRes.rows[0].total_invoiced || 0) - parseFloat(targetBooking.amount_paid || 0), 0
        );
        if (overflowAmount > overdueAmount + 0.01) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            status: 'error',
            message: `Overflow amount (${overflowAmount.toFixed(2)}) exceeds this booking's overdue amount (${overdueAmount.toFixed(2)})`,
          });
        }

        // An unpaid registration fee on that booking is recorded as such, not as a booking payment.
        const feePart = Math.min(await getOpenRegFee(client, { booking_id: targetBooking.booking_id, client_id }), overflowAmount);
        const parts = [
          { category: 'REGISTRATION_FEE', amount: feePart },
          { category: 'BOOKING_PAYMENT', amount: Math.round((overflowAmount - feePart) * 100) / 100 },
        ].filter((p) => p.amount > 0.005);
        for (const part of parts) {
          await client.query(
            `INSERT INTO booking_payment_tracking (
               booking_id, client_id, amount_received, payment_method, bank_account_id,
               cheque_number, cheque_date, reference_number, slip_url, notes,
               status, verified_at, verified_by, payment_date
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'VERIFIED',NOW(),$11,COALESCE($12::timestamptz, NOW()))`,
            [
              targetBooking.booking_id, client_id, part.amount, payment_method, resolvedBankAccountId,
              cheque_number || null, cheque_date || null, reference_number || null,
              paymentSlipUrl, notes || `Overpayment applied to booking ${targetBooking.booking_code}`, verified_by,
              ledgerTimestamp,
            ]
          );
          await client.query(
            `UPDATE bookings SET amount_paid = COALESCE(amount_paid, 0) + $1,
               last_payment_date = GREATEST(COALESCE(last_payment_date, COALESCE($3::timestamptz, NOW())), COALESCE($3::timestamptz, NOW()))
             WHERE booking_id = $2`,
            [part.amount, targetBooking.booking_id, ledgerTimestamp]
          );
          await client.query(
            `INSERT INTO transactions (
               client_id, booking_id, category, transaction_type, amount, payment_method,
               bank_account_id, cheque_number, cheque_date, reference_number, receipt_url,
               notes, status, verified_by, created_at
             ) VALUES ($1,$2,$13,'CREDIT',$3,$4,$5,$6,$7,$8,$9,$10,'COMPLETED',$11,COALESCE($12::timestamptz, NOW()))`,
            [
              client_id, targetBooking.booking_id, part.amount, payment_method, resolvedBankAccountId,
              cheque_number || null, cheque_date || null, reference_number || null,
              paymentSlipUrl, notes || null, verified_by, ledgerTimestamp, part.category,
            ]
          );
        }
        if (feePart > 0) await settleRegFeeIfCovered(client, { booking_id: targetBooking.booking_id, client_id, verified_by });
        receiptLineItems.push({ label: 'Overdue Booking Payoff', description: targetBooking.booking_code, amount: overflowAmount });
        overflowResult = { type: 'BOOKING_PAYOFF', booking_id: targetBooking.booking_id, amount: overflowAmount };
      }
    }

    if (overflowResult?.booking_id) await reconcileBookingDays(client, overflowResult.booking_id);
    if (req.autoSplit || (overflowResult?.type === 'WALLET' && overflow.clear_debt)) await clearRunningDebt(client, { client_id, verified_by });

    await client.query('COMMIT');

    sendClientWelcomeCredentials(clientBootstrap);

    ;(async () => {
      try {
        const estRes = await db.query('SELECT estimate_number FROM quotations WHERE quote_id = $1', [quote_id]);
        const est = estRes.rows[0]?.estimate_number;
        await createPaymentReceipt({
          client_id,
          source_type: 'QUOTE_PAYMENT',
          source_id: payment?.payment_id || quote_id,
          total_amount: parseFloat(amount_received),
          payment_method,
          reference_number: reference_number || null,
          cheque_number: cheque_number || null,
          bank_account_id: resolvedBankAccountId,
          payment_date: payment?.payment_date || new Date(),
          line_items: receiptLineItems.length > 0
            ? receiptLineItems
            : [{ label: est ? `Quotation ${est}` : 'Quotation Payment', description: 'Payment against quotation', amount: parseFloat(amount_received) }],
          generated_by: verified_by,
        });
      } catch (e) {
        console.error('[Receipt] Generation error (recordAllocatedPayment):', e.message);
      }
    })();

    // Makes the combined invoice, or updates its PDF with this payment (and without any removed charge).
    ensureCombinedInvoice(quote_id).catch((e) =>
      console.error('[Invoice] Generation error (recordAllocatedPayment):', e.message)
    );

    if (regFeeItem && (total_paid_so_far + svcAmount) >= regFeeAmount) {
      ensureRegFeeInvoiceRecord(quote_id, {
        clientId: client_id,
        registrationFee: regFeeAmount,
        payerName: clientBootstrap.payer_name,
      }).catch((e) =>
        console.error('[Invoice] Reg fee invoice generation error (recordAllocatedPayment):', e.message)
      );
    }

    await safeLog({
      actorUserId: req.user?.user_id,
      actorName: await getActorName(req.user?.user_id).catch(() => 'Admin'),
      actorRole: extractActorRole(req.user?.role),
      actionType: 'QUOTE_PAYMENT_ALLOCATED',
      entityType: 'QUOTATION',
      entityId: quote_id,
      details: {
        quote_id,
        amount_received: parseFloat(amount_received),
        allocations: { reg_fee: regFeeAlloc, service: serviceAlloc, products: productsAlloc },
        payment_method,
        reference_number: reference_number || null,
        payment_id: payment?.payment_id || null,
        product_payments: productPaymentResults,
        overflow: overflowResult,
        removed_line_items: removedLineItems.map((c) => ({
          line_item_id: c.line_item_id,
          description: c.description,
          amount: c.amount,
          paid: c.paid,
          deleted_invoices: c.deleted_invoices,
        })),
        has_slip: !!paymentSlipUrl,
      },
    });

    res.status(201).json({
      status: 'success',
      message: 'Payment recorded and allocated successfully',
      data: {
        payment_id: payment?.payment_id || null,
        amount_received: parseFloat(amount_received),
        allocations: { reg_fee: regFeeAlloc, service: serviceAlloc, products: productsAlloc },
        product_payments: productPaymentResults,
        overflow: overflowResult,
        client_profile_created: clientBootstrap.client_profile_created,
      },
      registration_fee_settled: registrationFeeSettled,
    });
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Rollback error while recording allocated payment:', rollbackError);
    }
    console.error('Error recording allocated payment:', error);
    res.status(error.statusCode || 500).json({
      status: 'error',
      message: error.message || 'Failed to record allocated payment',
    });
  } finally {
    client.release();
  }
};

/**
 * Record a payment directly against a booking
 * POST /api/bookings/:booking_id/record-payment
 */
const recordBookingPayment = async (req, res) => {
  const client = await db.pool.connect();

  try {
    const { booking_id } = req.params;
    const uploadedSlipUrl = req.file?.location || null;
    const {
      amount_received,
      payment_method,
      bank_account_id,
      cheque_number,
      cheque_date,
      reference_number,
      slip_url,
      notes,
      payment_date
    } = req.body;
    const paymentSlipUrl = uploadedSlipUrl || slip_url || null;

    const parsedDate = parsePaymentDate(payment_date);
    if (parsedDate.error) {
      return res.status(400).json({ status: 'error', message: parsedDate.error });
    }
    const ledgerTimestamp = parsedDate.ledgerTimestamp;

    await client.query('BEGIN');

    if (!booking_id || !uuidRegex.test(booking_id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Invalid booking ID format' });
    }

    if (!amount_received || amount_received <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'amount_received is required and must be greater than 0' });
    }

    if (!payment_method) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'payment_method is required (BANK_TRANSFER, CASH_DEPOSIT, CASH, CHEQUE)' });
    }

    const validMethods = ['BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE'];
    if (!validMethods.includes(payment_method)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Invalid payment_method. Must be one of: ${validMethods.join(', ')}` });
    }

    if (['BANK_TRANSFER', 'CASH_DEPOSIT'].includes(payment_method) && !bank_account_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `bank_account_id is required for ${payment_method}` });
    }

    if (payment_method === 'CHEQUE' && (!cheque_number || !cheque_date)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'cheque_number and cheque_date are required for CHEQUE payments' });
    }

    if (bank_account_id) {
      const bankCheck = await client.query(
        `SELECT account_id, is_active FROM bank_accounts WHERE account_id = $1`,
        [bank_account_id]
      );

      if (bankCheck.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Bank account not found' });
      }

      if (!bankCheck.rows[0].is_active) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: 'Bank account is not active' });
      }
    }

    const bookingCheck = await client.query(
      `SELECT
         b.booking_id,
         b.client_id,
         sr.active_quote_id as quote_id,
         COALESCE(q.total_amount, b.amount_quotated, 0) as total_amount
       FROM bookings b
       LEFT JOIN service_requests sr ON sr.request_id = b.request_id
       LEFT JOIN quotations q ON q.quote_id = sr.active_quote_id
       WHERE b.booking_id = $1`,
      [booking_id]
    );

    if (bookingCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Booking not found' });
    }

    const booking = bookingCheck.rows[0];

    // CASH payments have no client-supplied bank account — route them to Petty Cash instead.
    const resolvedBankAccountId = await resolveBankAccountId(payment_method, bank_account_id);

    const totalPaidResult = await client.query(
      `SELECT COALESCE(SUM(amount_received), 0) as total_paid
       FROM booking_payment_tracking
       WHERE booking_id = $1 AND status = 'VERIFIED'`,
      [booking_id]
    );

    const total_paid_so_far = parseFloat(totalPaidResult.rows[0].total_paid || 0);
    const new_total = total_paid_so_far + parseFloat(amount_received);

    const verified_by = req.user?.user_id || null;

    // Read before this payment reaches the ledger: the part of it that covers an unpaid
    // registration fee gets its own REGISTRATION_FEE ledger row (same payment, same receipt).
    const feePart = Math.min(
      await getOpenRegFee(client, { booking_id, client_id: booking.client_id }),
      parseFloat(amount_received)
    );

    const paymentResult = await client.query(
      `INSERT INTO booking_payment_tracking (
         booking_id,
         quote_id,
         client_id,
         amount_received,
         payment_method,
         bank_account_id,
         cheque_number,
         cheque_date,
         reference_number,
         slip_url,
         status,
         verified_by,
         notes,
         payment_date,
         verified_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamptz, NOW()), NOW())
       RETURNING
         booking_payment_id,
         booking_id,
         quote_id,
         amount_received,
         payment_method,
         reference_number,
         status,
         payment_date,
         verified_at`,
      [
        booking_id,
        booking.quote_id || null,
        booking.client_id,
        amount_received,
        payment_method,
        resolvedBankAccountId,
        cheque_number || null,
        cheque_date || null,
        reference_number || null,
        paymentSlipUrl,
        'VERIFIED',
        verified_by,
        notes || null,
        ledgerTimestamp
      ]
    );

    const payment = paymentResult.rows[0];

    await client.query(
      `UPDATE bookings
       SET
         amount_paid = (
           SELECT COALESCE(SUM(amount_received), 0)
           FROM booking_payment_tracking
           WHERE booking_id = $1 AND status = 'VERIFIED'
         ),
         last_payment_date = GREATEST(COALESCE(last_payment_date, COALESCE($2::timestamptz, NOW())), COALESCE($2::timestamptz, NOW()))
       WHERE booking_id = $1`,
      [booking_id, ledgerTimestamp]
    );

    const ledgerParts = [
      { category: 'REGISTRATION_FEE', amount: feePart },
      { category: 'BOOKING_PAYMENT', amount: Math.round((parseFloat(amount_received) - feePart) * 100) / 100 },
    ].filter((p) => p.amount > 0.005);
    for (const part of ledgerParts) {
      await client.query(
        `INSERT INTO transactions (
           client_id,
           booking_id,
           quote_id,
           category,
           amount,
           payment_method,
           bank_account_id,
           cheque_number,
           cheque_date,
           reference_number,
           receipt_url,
           verified_by,
           status,
           notes,
           transaction_type,
           created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, COALESCE($16::timestamptz, NOW()))`,
        [
          booking.client_id,
          booking_id,
          booking.quote_id || null,
          part.category,
          part.amount,
          payment_method,
          resolvedBankAccountId,
          cheque_number || null,
          cheque_date || null,
          reference_number || null,
          paymentSlipUrl,
          verified_by,
          'COMPLETED',
          notes || null,
          'CREDIT',
          ledgerTimestamp
        ]
      );
    }
    if (feePart > 0) await settleRegFeeIfCovered(client, { booking_id, client_id: booking.client_id, verified_by });

    const remaining_balance = parseFloat(booking.total_amount || 0) - new_total;

    await reconcileBookingDays(client, booking_id);
    // Paying more than a finished booking owes: the excess belongs in the wallet.
    await releaseClosedBookingSurplus(client, booking_id);

    await client.query('COMMIT');

    // Generate a payment receipt (PDF stored on Cloudinary + tracked in DB).
    // Delivery to the client over WhatsApp is a separate, admin-triggered action.
    ;(async () => {
      try {
        const info = await db.query(
          `SELECT b.booking_code, b.service_type, NULLIF(CONCAT_WS(' ', NULLIF(pp.honorific, ''), pp.full_name), '') AS patient_name
           FROM bookings b
           LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
           WHERE b.booking_id = $1`,
          [booking_id]
        );
        const row = info.rows[0] || {};
        const descParts = [];
        if (row.patient_name) descParts.push(`Patient: ${row.patient_name}`);
        if (row.service_type) descParts.push(String(row.service_type).replace(/_/g, ' '));

        await createPaymentReceipt({
          client_id: booking.client_id,
          source_type: 'BOOKING_PAYMENT',
          source_id: payment.booking_payment_id,
          total_amount: parseFloat(amount_received),
          payment_method,
          reference_number: reference_number || null,
          cheque_number: cheque_number || null,
          bank_account_id: resolvedBankAccountId,
          payment_date: payment.payment_date || new Date(),
          line_items: [{
            label: `Booking ${row.booking_code || ''}`.trim(),
            description: descParts.join(' · '),
            amount: parseFloat(amount_received),
          }],
          generated_by: verified_by,
        });
      } catch (e) {
        console.error('[Receipt] Generation error (recordBookingPayment):', e.message);
      }
    })();

    await safeLog({
      actorUserId: req.user?.user_id,
      actorName: await getActorName(req.user?.user_id).catch(() => 'Admin'),
      actorRole: extractActorRole(req.user?.role),
      actionType: 'BOOKING_PAYMENT_RECORDED',
      entityType: 'BOOKING',
      entityId: booking_id,
      details: {
        booking_id,
        payment_id: payment.booking_payment_id,
        amount_received: parseFloat(amount_received),
        payment_method,
        reference_number: reference_number || null,
        total_paid: new_total,
        remaining_balance,
        has_slip: !!paymentSlipUrl,
      },
    });

    res.status(201).json({
      status: 'success',
      message: 'Booking payment recorded successfully',
      data: {
        booking_payment_id: payment.booking_payment_id,
        booking_id: payment.booking_id,
        quote_id: payment.quote_id,
        amount_received: parseFloat(payment.amount_received),
        payment_method: payment.payment_method,
        reference_number: payment.reference_number,
        slip_url: paymentSlipUrl,
        status: payment.status,
        verified_at: payment.verified_at,
        created_at: payment.payment_date
      },
      payment_summary: {
        total_amount: parseFloat(booking.total_amount || 0),
        total_paid: new_total,
        remaining_balance: remaining_balance,
        percent_paid: booking.total_amount ? ((new_total / booking.total_amount) * 100).toFixed(2) : '0.00'
      }
    });
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Rollback error while recording booking payment:', rollbackError);
    }
    console.error('Error recording booking payment:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to record booking payment',
      error: error.message
    });
  } finally {
    client.release();
  }
};

/**
 * Get all payments for a quotation
 * GET /api/quotations/:quote_id/payments
 */
const getPaymentsByQuote = async (req, res) => {
  try {
    const { quote_id } = req.params;

    // Validate quote_id format
    if (!quote_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(quote_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid quote ID format'
      });
    }

    // Verify quotation exists
    const quoteCheck = await db.query(`
      SELECT total_amount FROM quotations WHERE quote_id = $1
    `, [quote_id]);

    if (quoteCheck.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Quotation not found'
      });
    }

    const total_amount = parseFloat(quoteCheck.rows[0].total_amount);

    // Get all payments for this quote
    const paymentsResult = await db.query(`
      SELECT 
        payment_id,
        amount_received,
        payment_method,
        bank_account_id,
        cheque_number,
        reference_number,
        slip_url,
        status,
        payment_date,
        verified_at,
        verified_by,
        notes
      FROM payment_tracking
      WHERE quote_id = $1
      ORDER BY payment_date DESC
    `, [quote_id]);

    const payments = [];
    let total_paid = 0;

    for (const payment of paymentsResult.rows) {
      const amount = parseFloat(payment.amount_received);
      total_paid += amount;

      let bank_account = null;
      if (payment.bank_account_id) {
        const bankResult = await db.query(`
          SELECT account_id, account_nickname, account_number, bank_name
          FROM bank_accounts
          WHERE account_id = $1
        `, [payment.bank_account_id]);

        if (bankResult.rows.length > 0) {
          bank_account = bankResult.rows[0];
        }
      }

      payments.push({
        payment_id: payment.payment_id,
        amount: amount,
        payment_method: payment.payment_method,
        bank_account: bank_account,
        cheque_number: payment.cheque_number,
        reference_number: payment.reference_number,
        slip_url: payment.slip_url,
        status: payment.status,
        payment_date: payment.payment_date,
        verified_at: payment.verified_at,
        verified_by: payment.verified_by,
        notes: payment.notes
      });
    }

    const remaining_amount = total_amount - total_paid;

    res.status(200).json({
      status: 'success',
      message: 'Payments retrieved successfully',
      quote_id: quote_id,
      total_amount: total_amount,
      total_paid: total_paid,
      remaining_amount: remaining_amount,
      percent_paid: ((total_paid / total_amount) * 100).toFixed(2),
      payment_count: payments.length,
      payments: payments
    });
  } catch (error) {
    console.error('Error fetching payments:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch payments',
      error: error.message
    });
  }
};

/**
 * Get payment progress for a quotation
 * GET /api/quotations/:quote_id/payment-progress
 */
const getPaymentProgress = async (req, res) => {
  try {
    const { quote_id } = req.params;

    // Validate quote_id format
    if (!quote_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(quote_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid quote ID format'
      });
    }

    // Get quotation details
    const quoteCheck = await db.query(`
      SELECT 
        quote_id,
        estimate_number,
        total_amount,
        booking_id,
        quote_purpose
      FROM quotations
      WHERE quote_id = $1
    `, [quote_id]);

    if (quoteCheck.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Quotation not found'
      });
    }

    const quotation = quoteCheck.rows[0];
    const total_amount = parseFloat(quotation.total_amount);

    // Get payment summary
    const paymentSummary = await db.query(`
      SELECT 
        COUNT(*) as payment_count,
        COALESCE(SUM(amount_received), 0) as total_paid
      FROM payment_tracking
      WHERE quote_id = $1 AND status = 'VERIFIED'
    `, [quote_id]);

    const wallet_applied = await bookingQuotes.walletApplied(db, quote_id);
    const total_paid = parseFloat(paymentSummary.rows[0].total_paid) + wallet_applied;
    const remaining_amount = total_amount - total_paid;

    // For a booking quotation the payment screen shows what the money clears first.
    let booking_quote = null;
    if (bookingQuotes.isBookingQuote(quotation)) {
      const b = await db.query('SELECT booking_code FROM bookings WHERE booking_id = $1', [quotation.booking_id]);
      booking_quote = {
        booking_id: quotation.booking_id,
        booking_code: b.rows[0]?.booking_code || null,
        arrears: await bookingQuotes.bookingArrears(db, quotation.booking_id),
      };
    }

    // Get recent payments
    const recentPayments = await db.query(`
      SELECT 
        payment_id,
        amount_received,
        payment_date,
        status
      FROM payment_tracking
      WHERE quote_id = $1
      ORDER BY payment_date DESC
      LIMIT 5
    `, [quote_id]);

    const payments = recentPayments.rows.map(p => ({
      payment_id: p.payment_id,
      amount: parseFloat(p.amount_received),
      date: p.payment_date,
      status: p.status
    }));

    // Determine if staff can be assigned
    // Staff can be assigned once at least some payment is received
    const can_assign_staff = total_paid > 0;

    res.status(200).json({
      status: 'success',
      message: 'Payment progress retrieved successfully',
      quote_id: quotation.quote_id,
      estimate_number: quotation.estimate_number,
      total_amount: total_amount,
      total_paid: total_paid,
      wallet_applied,
      booking_quote,
      remaining_amount: remaining_amount,
      percent_paid: (total_amount > 0 ? (total_paid / total_amount) * 100 : 0).toFixed(2),
      payment_count: parseInt(paymentSummary.rows[0].payment_count),
      custom_items: await getCustomChargeStatus(db, quote_id),
      can_assign_staff: can_assign_staff,
      recent_payments: payments
    });
  } catch (error) {
    console.error('Error fetching payment progress:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch payment progress',
      error: error.message
    });
  }
};

/**
 * Get invoice progress for a booking
 * GET /api/bookings/:booking_id/invoice-progress
 */
const getBookingInvoiceProgress = async (req, res) => {
  try {
    const { booking_id } = req.params;

    if (!booking_id || !uuidRegex.test(booking_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid booking ID format'
      });
    }

    const bookingCheck = await db.query(`
      SELECT 
        booking_id,
        status,
        amount_paid,
        amount_quotated,
        client_id
      FROM bookings
      WHERE booking_id = $1
    `, [booking_id]);

    if (bookingCheck.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Booking not found'
      });
    }

    const booking = bookingCheck.rows[0];

    const invoiceSummary = await db.query(`
      SELECT 
        COUNT(*) as invoice_count,
        COALESCE(SUM(amount), 0) as total_invoiced
      FROM transactions
      WHERE booking_id = $1
        AND category IN ('SERVICE_INVOICE', 'REGISTRATION_FEE')
        AND transaction_type = 'DEBIT'
        AND status = 'COMPLETED'
    `, [booking_id]);

    const totalPaid = parseFloat(booking.amount_paid || 0);
    const totalInvoiced = parseFloat(invoiceSummary.rows[0].total_invoiced);
    const amountRemainingToInvoice = Math.max(totalPaid - totalInvoiced, 0);
    const percentCharged = totalPaid > 0
      ? ((totalInvoiced / totalPaid) * 100).toFixed(2)
      : '0.00';

    return res.status(200).json({
      status: 'success',
      message: 'Booking invoice progress retrieved successfully',
      data: {
        booking_id: booking.booking_id,
        booking_status: booking.status,
        amount_paid: totalPaid,
        amount_invoiced: totalInvoiced,
        amount_remaining_to_invoice: amountRemainingToInvoice,
        percent_charged: percentCharged,
        invoice_count: parseInt(invoiceSummary.rows[0].invoice_count, 10),
        can_invoice_more: amountRemainingToInvoice > 0
      }
    });
  } catch (error) {
    console.error('Error fetching booking invoice progress:', error);
    return res.status(500).json({
      status: 'error',
      message: 'Failed to fetch booking invoice progress',
      error: error.message
    });
  }
};

/**
 * Get all payments for a booking
 * GET /api/bookings/:booking_id/payments
 */
const getPaymentsByBooking = async (req, res) => {
  try {
    const { booking_id } = req.params;

    if (!booking_id || !uuidRegex.test(booking_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid booking ID format'
      });
    }

    const bookingCheck = await db.query(
      `SELECT b.booking_id, sr.active_quote_id as quote_id, COALESCE(q.total_amount, b.amount_quotated, 0) as total_amount
       FROM bookings b
       LEFT JOIN service_requests sr ON sr.request_id = b.request_id
       LEFT JOIN quotations q ON q.quote_id = sr.active_quote_id
       WHERE b.booking_id = $1`,
      [booking_id]
    );

    if (bookingCheck.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Booking not found'
      });
    }

    const total_amount = parseFloat(bookingCheck.rows[0].total_amount || 0);

    const paymentsResult = await db.query(
      `SELECT
         booking_payment_id as payment_id,
         amount_received,
         payment_method,
         bank_account_id,
         cheque_number,
         reference_number,
         slip_url,
         status,
         payment_date,
         verified_at,
         verified_by,
         notes
       FROM booking_payment_tracking
       WHERE booking_id = $1
       ORDER BY payment_date DESC`,
      [booking_id]
    );

    const payments = [];
    let total_paid = 0;

    for (const payment of paymentsResult.rows) {
      const amount = parseFloat(payment.amount_received);
      total_paid += amount;

      payments.push({
        payment_id: payment.payment_id,
        amount,
        payment_method: payment.payment_method,
        bank_account: null,
        cheque_number: payment.cheque_number,
        reference_number: payment.reference_number,
        slip_url: payment.slip_url,
        status: payment.status,
        payment_date: payment.payment_date,
        verified_at: payment.verified_at,
        verified_by: payment.verified_by,
        notes: payment.notes
      });
    }

    const remaining_amount = total_amount - total_paid;

    res.status(200).json({
      status: 'success',
      message: 'Booking payments retrieved successfully',
      booking_id,
      total_amount,
      total_paid,
      remaining_amount,
      percent_paid: total_amount > 0 ? ((total_paid / total_amount) * 100).toFixed(2) : '0.00',
      payment_count: payments.length,
      payments
    });
  } catch (error) {
    console.error('Error fetching booking payments:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch booking payments',
      error: error.message
    });
  }
};

/**
 * Verify/approve a payment
 * POST /api/payments/:payment_id/verify
 */
const verifyPayment = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const { verification_notes } = req.body;

    // Validate payment_id format
    if (!payment_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payment_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid payment ID format'
      });
    }

    // Get current payment
    const paymentCheck = await db.query(`
      SELECT 
        payment_id,
        quote_id,
        status,
        amount_received
      FROM payment_tracking
      WHERE payment_id = $1
    `, [payment_id]);

    if (paymentCheck.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Payment not found'
      });
    }

    const payment = paymentCheck.rows[0];

    if (payment.status === 'VERIFIED') {
      return res.status(400).json({
        status: 'error',
        message: 'Payment is already verified'
      });
    }

    const verified_by = req.user?.user_id || null;

    // Update payment status
    const result = await db.query(`
      UPDATE payment_tracking
      SET 
        status = 'VERIFIED',
        verified_at = NOW(),
        verified_by = $1,
        notes = CASE WHEN $2 IS NOT NULL THEN notes || E'\n' || $2 ELSE notes END
      WHERE payment_id = $3
      RETURNING 
        payment_id,
        status,
        verified_at
    `, [verified_by, verification_notes || null, payment_id]);

    // Recalculate and update booking payment status
    await db.query(`
      UPDATE bookings
      SET 
        amount_paid = (
          SELECT COALESCE(SUM(amount_received), 0)
          FROM payment_tracking
          WHERE quote_id = $1 AND status = 'VERIFIED'
        )
      WHERE booking_id = $2
    `, [payment.quote_id, await bookingOfQuote(db, payment.quote_id)]);

    ensureCombinedInvoice(payment.quote_id).catch((e) =>
      console.error('[Invoice] Generation error (verifyPayment):', e.message)
    );

    await safeLog({
      actorUserId: req.user?.user_id,
      actorName: await getActorName(req.user?.user_id).catch(() => 'Admin'),
      actorRole: extractActorRole(req.user?.role),
      actionType: 'PAYMENT_VERIFIED',
      entityType: 'PAYMENT',
      entityId: payment_id,
      details: {
        payment_id,
        quote_id: payment.quote_id,
        amount: parseFloat(payment.amount_received),
        verification_notes: verification_notes || null,
      },
    });

    res.status(200).json({
      status: 'success',
      message: 'Payment verified successfully',
      data: {
        payment_id: result.rows[0].payment_id,
        status: result.rows[0].status,
        verified_at: result.rows[0].verified_at
      }
    });
  } catch (error) {
    console.error('Error verifying payment:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to verify payment',
      error: error.message
    });
  }
};

/**
 * Reject a payment
 * POST /api/payments/:payment_id/reject
 */
const rejectPayment = async (req, res) => {
  try {
    const { payment_id } = req.params;
    const { rejection_reason } = req.body;

    // Validate payment_id format
    if (!payment_id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payment_id)) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid payment ID format'
      });
    }

    if (!rejection_reason) {
      return res.status(400).json({
        status: 'error',
        message: 'rejection_reason is required'
      });
    }

    // Get current payment
    const paymentCheck = await db.query(`
      SELECT 
        payment_id,
        quote_id,
        status
      FROM payment_tracking
      WHERE payment_id = $1
    `, [payment_id]);

    if (paymentCheck.rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Payment not found'
      });
    }

    const payment = paymentCheck.rows[0];

    if (payment.status === 'REJECTED') {
      return res.status(400).json({
        status: 'error',
        message: 'Payment is already rejected'
      });
    }

    // Update payment status
    const result = await db.query(`
      UPDATE payment_tracking
      SET 
        status = 'REJECTED',
        notes = $1
      WHERE payment_id = $2
      RETURNING 
        payment_id,
        status
    `, [rejection_reason, payment_id]);

    await safeLog({
      actorUserId: req.user?.user_id,
      actorName: await getActorName(req.user?.user_id).catch(() => 'Admin'),
      actorRole: extractActorRole(req.user?.role),
      actionType: 'PAYMENT_REJECTED',
      entityType: 'PAYMENT',
      entityId: payment_id,
      details: {
        payment_id,
        quote_id: payment.quote_id,
        rejection_reason,
      },
    });

    res.status(200).json({
      status: 'success',
      message: 'Payment rejected successfully',
      data: {
        payment_id: result.rows[0].payment_id,
        status: result.rows[0].status,
        rejection_reason: rejection_reason
      }
    });
  } catch (error) {
    console.error('Error rejecting payment:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to reject payment',
      error: error.message
    });
  }
};

/**
 * Pay off overdue booking amount using the client's wallet balance
 * POST /api/bookings/:booking_id/wallet-payoff
 */
const walletPayoffBooking = async (req, res) => {
  const pgClient = await db.pool.connect();
  try {
    const { booking_id } = req.params;
    const { amount, notes, allow_other_earmarks, override_reason } = req.body;
    const parsedAmount = parseFloat(amount);

    if (!booking_id || !uuidRegex.test(booking_id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid booking ID format' });
    }
    if (!parsedAmount || parsedAmount <= 0) {
      return res.status(400).json({ status: 'error', message: 'amount must be greater than 0' });
    }

    await pgClient.query('BEGIN');

    const bookingResult = await pgClient.query(
      `SELECT booking_id, client_id, status FROM bookings WHERE booking_id = $1 FOR UPDATE`,
      [booking_id]
    );
    if (bookingResult.rows.length === 0) {
      await pgClient.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Booking not found' });
    }
    const booking = bookingResult.rows[0];
    const bookingStatus = (booking.status || '').toUpperCase();
    if (!['ACTIVE', 'OVERDUE', 'PENDING'].includes(bookingStatus)) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Wallet payoff is not available for bookings with status: ${booking.status}` });
    }

    // What the booking still owes: charges minus payments, with a revoked day's returned payment
    // not counted as paid (the same rule as the client page's Overdue figure).
    const owedResult = await pgClient.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE ${bookingChargeSql()} AND status = 'COMPLETED'), 0)
            - COALESCE(SUM(amount) FILTER (WHERE ${bookingSettledSql()}), 0) AS owed
       FROM transactions WHERE booking_id = $1`,
      [booking_id]
    );
    const overdueAmount = Math.max(parseFloat(owedResult.rows[0].owed), 0);
    if (overdueAmount <= 0.005) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'This booking has no overdue amount to pay off' });
    }
    if (parsedAmount > overdueAmount + 0.005) {
      await pgClient.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Amount (${parsedAmount}) exceeds the overdue amount (${overdueAmount.toFixed(2)})` });
    }

    // Same engine as the Invoices tab: follows the wallet-reservation rule (this booking's own
    // reserved money first, then unreserved; other bookings' money only with the explicit override)
    // and tracks which care day each payment settles.
    const result = await payFromWallet(pgClient, {
      client_id: booking.client_id,
      targets: [{ type: 'BOOKING_DUE', id: booking_id, amount: parsedAmount }],
      allowOtherEarmarks: allow_other_earmarks === true,
      overrideReason: override_reason || null,
      note: notes?.trim() || 'Wallet payoff for overdue booking amount',
      actorUserId: req.user?.user_id || null,
      creditSalespersonForRegistration,
    });

    await pgClient.query('COMMIT');

    await safeLog({
      actorUserId: req.user?.user_id,
      actorName: await getActorName(req.user?.user_id).catch(() => 'Admin'),
      actorRole: extractActorRole(req.user?.role),
      actionType: 'WALLET_BOOKING_PAYOFF',
      entityType: 'BOOKING',
      entityId: booking_id,
      details: {
        booking_id,
        client_id: booking.client_id,
        amount: result.total,
        wallet_balance_before: result.wallet_before,
        wallet_balance_after: result.wallet_after,
        overdue_amount: overdueAmount,
        items: result.items,
        used_other_bookings_money: result.breakdown.fromOthers > 0,
      },
    });

    return res.status(201).json({
      status: 'success',
      message: 'Overdue amount paid off from client wallet successfully',
      data: {
        amount_paid: result.total,
        wallet_balance_before: result.wallet_before,
        wallet_balance_after: result.wallet_after,
        overdue_cleared: result.total,
        items: result.items,
      },
    });
  } catch (err) {
    await pgClient.query('ROLLBACK').catch(() => {});
    if (err.statusCode) {
      return res.status(err.statusCode).json({ status: 'error', message: err.message, code: err.code || undefined });
    }
    console.error('Error in walletPayoffBooking:', err);
    return res.status(500).json({ status: 'error', message: err.message });
  } finally {
    pgClient.release();
  }
};


/**
 * List a client's ACTIVE/OVERDUE bookings that currently have money owed on
 * them — same overdue calc walletPayoffBooking uses (invoiced via COMPLETED
 * DEBIT transactions, minus amount_paid) — so an admin overpaying elsewhere
 * (see recordAllocatedPayment's overflow handling) can see what's available
 * to pay off with the extra.
 * GET /api/bookings/client/:client_id/overdue-bookings
 */
const getClientOverdueBookings = async (req, res) => {
  try {
    const { client_id } = req.params;
    if (!client_id || !uuidRegex.test(client_id)) {
      return res.status(400).json({ status: 'error', message: 'Invalid client ID format' });
    }

    const result = await db.query(
      `SELECT b.booking_id, b.booking_code, b.service_type, b.status, b.amount_paid,
              COALESCE(inv.total_invoiced, 0) as total_invoiced
       FROM bookings b
       LEFT JOIN (
         SELECT booking_id, SUM(amount) as total_invoiced
         FROM transactions
         WHERE ${bookingChargeSql()} AND status = 'COMPLETED'
         GROUP BY booking_id
       ) inv ON inv.booking_id = b.booking_id
       WHERE b.client_id = $1 AND b.status IN ('ACTIVE', 'OVERDUE')`,
      [client_id]
    );

    const bookings = result.rows
      .map((b) => ({
        booking_id: b.booking_id,
        booking_code: b.booking_code,
        service_type: b.service_type,
        status: b.status,
        overdue_amount: Math.max(parseFloat(b.total_invoiced || 0) - parseFloat(b.amount_paid || 0), 0),
      }))
      .filter((b) => b.overdue_amount > 0.01);

    res.status(200).json({ status: 'success', data: bookings });
  } catch (error) {
    console.error('Error fetching client overdue bookings:', error);
    res.status(500).json({ status: 'error', message: 'Failed to fetch overdue bookings' });
  }
};

module.exports = {
  getCustomChargeStatus,
  recordPayment,
  recordAllocatedPayment,
  recordBookingPayment,
  walletPayoffBooking,
  getClientOverdueBookings,
  getPaymentsByQuote,
  getPaymentsByBooking,
  getPaymentProgress,
  getBookingInvoiceProgress,
  verifyPayment,
  rejectPayment
};
