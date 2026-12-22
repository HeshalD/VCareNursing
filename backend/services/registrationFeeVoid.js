// services/registrationFeeVoid.js
//
// Voids ONE registration fee of a client (permission CLIENT_VOID_REG_FEE).
//
// The system keeps one registration status per client, not one row per year, so buildFees() works the
// fees out from what is stored: each membership year (a paid invoice's period and/or the profile's
// paid/expiry dates) is a TERM, and a fee that is charged or invoiced but not settled is OPEN. Every
// REGISTRATION_FEE ledger row and invoice belongs to exactly one of them.
//
// Voiding a fee, in one transaction:
//   - its ledger charge is removed and its invoices are marked VOID,
//   - money received for it goes where the admin says (moneyAction):
//       WALLET          the payment becomes wallet credit (same date, bank and method)
//       REFUND          the same, then a CLIENT_REFUND takes it out of the wallet to the client
//       NEVER_RECEIVED  an entry mistake: the payment is removed (refused if it has a receipt)
//     Money that was drawn from the wallet can only go back to the wallet,
//   - the client's status is worked out again from the fees that are left:
//       in-date fee -> PAID / WAIVED; else open fee -> INVOICED; else past fee -> EXPIRED; else PENDING,
//   - the salesperson loses the registration credit when no paid fee is left,
//   - the quotation that billed it is stamped, so a later payment on it cannot bring the fee back,
//   - a full copy of everything removed is kept in reg_fee_voids.

const db = require('../config/db');
const { reconcileBookingDays } = require('./dayAllocation');
const { hasReleasedSurplus, getBookingSurplus, releaseClosedBookingSurplus } = require('./bookingSurplus');

class RegFeeVoidError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
const fail = (statusCode, message) => { throw new RegFeeVoidError(statusCode, message); };

const MONEY_ACTIONS = ['WALLET', 'REFUND', 'NEVER_RECEIVED'];
const REFUND_METHODS = ['BANK_TRANSFER', 'CASH', 'CHEQUE'];
const DAY = 24 * 60 * 60 * 1000;
// Charges and invoices can be dated well before the money that started a term, but never as far back
// as the previous yearly term.
const SAME_TERM = 300 * DAY;

const num = (v) => parseFloat(v || 0);
const money = (v) => Math.round(num(v) * 100) / 100;
const rs = (v) => `Rs. ${money(v).toLocaleString('en-LK', { minimumFractionDigits: 2 })}`;
const ms = (v) => new Date(v).getTime();
const sum = (rows) => money(rows.reduce((s, r) => s + num(r.amount), 0));

// ─── Which fees does this client have? (pure) ────────────────────────────────────────
function buildFees({ profile, invoices, txs, now = Date.now() }) {
  const terms = [];
  const termAt = (start) => terms.find((t) => Math.abs(t.start - start) < SAME_TERM);
  const live = invoices.filter((i) => i.status !== 'VOID');

  for (const inv of live.filter((i) => i.status === 'PAID')) {
    const start = ms(inv.period_start || inv.created_at);
    const end = inv.period_end ? ms(inv.period_end) : start + 365 * DAY;
    const t = termAt(start);
    if (t) t.invoices.push(inv);
    else terms.push({ start, end, invoices: [inv], txs: [], kind: 'PAID', isProfile: false });
  }

  // The profile's own dates are the current (or last) term. They win over the invoice's copy.
  const status = profile.reg_fee_status || 'PENDING';
  if (profile.reg_fee_expires_at || ['PAID', 'WAIVED'].includes(status)) {
    const end = profile.reg_fee_expires_at ? ms(profile.reg_fee_expires_at) : Infinity;
    const start = profile.reg_fee_paid_at ? ms(profile.reg_fee_paid_at) : (end === Infinity ? now : end - 365 * DAY);
    let t = termAt(start);
    if (!t) { t = { invoices: [], txs: [] }; terms.push(t); }
    Object.assign(t, { start, end, isProfile: true, kind: status === 'WAIVED' ? 'WAIVED' : 'PAID' });
  }
  terms.sort((a, b) => a.start - b.start);

  const open = { start: null, end: null, invoices: [], txs: [], kind: 'OPEN', isProfile: false };
  let hasOpen = ['INVOICED', 'RECEIPT_UPLOADED'].includes(status);

  const termFor = (at) => {
    const inside = terms.filter((t) => at >= t.start - DAY && at < t.end).pop();
    if (inside) return inside;
    return terms.filter((t) => at >= t.start - SAME_TERM && at < t.end)
      .sort((a, b) => Math.abs(a.start - at) - Math.abs(b.start - at))[0] || null;
  };

  for (const inv of live.filter((i) => i.status !== 'PAID')) {
    const t = termFor(ms(inv.created_at));
    if (t) t.invoices.push(inv);
    else { open.invoices.push(inv); hasOpen = true; }
  }
  for (const tx of txs) {
    let t = termFor(ms(tx.created_at));
    if (!t && !hasOpen && terms.length) t = terms[terms.length - 1];
    if (t) t.txs.push(tx);
    else { open.txs.push(tx); hasOpen = true; }
  }

  const fees = hasOpen ? [...terms, open] : terms;
  return fees.map((f) => {
    const charges = f.txs.filter((t) => t.transaction_type === 'DEBIT');
    const credits = f.txs.filter((t) => t.transaction_type === 'CREDIT');
    const billed = [...f.invoices].sort((a, b) => ms(b.created_at) - ms(a.created_at))[0];
    return {
      ...f,
      charges,
      walletCredits: credits.filter((t) => t.payment_method === 'WALLET'),
      cashCredits: credits.filter((t) => t.payment_method !== 'WALLET'),
      state: f.kind === 'OPEN' ? 'OPEN' : f.end <= now ? 'EXPIRED' : f.kind,
      key: f.kind === 'OPEN' ? 'open' : `term-${new Date(f.start).toISOString().slice(0, 10)}`,
      amount: money(num(billed?.amount) || sum(charges) || num(profile.reg_fee_amount)),
    };
  });
}

// The client's registration when `fees` is all that is left. Dates are null when there is no term.
function statusFromFees(fees, currentStatus, now = Date.now()) {
  const terms = fees.filter((f) => f.kind !== 'OPEN');
  const inDate = terms.filter((t) => t.end > now).pop();
  const last = terms[terms.length - 1] || null;
  const dates = (t) => ({
    paid_at: t ? new Date(t.start) : null,
    expires_at: t && Number.isFinite(t.end) ? new Date(t.end) : null,
  });
  if (inDate) return { status: inDate.kind, ...dates(inDate) };
  if (fees.some((f) => f.kind === 'OPEN')) {
    return { status: currentStatus === 'RECEIPT_UPLOADED' ? 'RECEIPT_UPLOADED' : 'INVOICED', ...dates(last) };
  }
  return { status: last ? 'EXPIRED' : 'PENDING', ...dates(last) };
}

async function loadClientFees(client, clientId, { lock = false } = {}) {
  const profile = (await client.query(
    `SELECT client_profile_id, client_code, full_name, reg_fee_status, reg_fee_amount, reg_fee_paid_at, reg_fee_expires_at,
            reg_fee_pre_system, reg_fee_invoiced_at, reg_fee_receipt_url, is_registration_fee_paid,
            COALESCE(wallet_balance, 0) AS wallet_balance
     FROM client_profiles WHERE client_profile_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [clientId]
  )).rows[0];
  if (!profile) fail(404, 'Client not found.');
  const invoices = (await client.query(
    `SELECT * FROM client_reg_fee_invoices WHERE client_id = $1 ORDER BY created_at ${lock ? 'FOR UPDATE' : ''}`, [clientId]
  )).rows;
  const txs = (await client.query(
    `SELECT t.*, t.created_at::text AS stamp, b.booking_code, b.status::text AS booking_status
     FROM transactions t LEFT JOIN bookings b ON b.booking_id = t.booking_id
     WHERE t.client_id = $1 AND t.category = 'REGISTRATION_FEE'
     ORDER BY t.created_at, t.transaction_id ${lock ? 'FOR UPDATE OF t' : ''}`, [clientId]
  )).rows;
  return { profile, fees: buildFees({ profile, invoices, txs }) };
}

// The live client receipts issued for these payments. A receipt is a printed promise that the money
// was received, so "never received" has to void it, and a receipt that ALSO covers other charges
// (a quotation payment often pays the fee and the service charges on one receipt) cannot be voided
// for the fee alone: the rest of it was received.
async function receiptsFor(client, clientId, credits) {
  if (credits.length === 0) return { receipts: [], feeOnly: true, paymentIds: [] };
  const paymentIds = [...new Set(credits.map((t) => t.payment_tracking_id).filter(Boolean))];
  const receipts = (await client.query(
    `SELECT DISTINCT r.receipt_id, r.receipt_code, r.total_amount, r.source_type, r.source_id
     FROM payment_receipts r
     WHERE r.client_id = $1 AND r.voided_at IS NULL
       AND ((r.source_type = 'QUOTE_PAYMENT' AND r.source_id = ANY($2::uuid[]))
         OR EXISTS (SELECT 1 FROM transactions t
                    WHERE t.transaction_id = ANY($3::uuid[]) AND r.total_amount >= t.amount - 0.005
                      AND ABS(EXTRACT(EPOCH FROM (r.payment_date - t.created_at))) <= 120))`,
    [clientId, paymentIds, credits.map((t) => t.transaction_id)]
  )).rows;
  const received = sum(credits);
  return { receipts, paymentIds, feeOnly: receipts.every((r) => num(r.total_amount) <= received + 0.005) };
}

const receiptNote = (r) => `${r.receipts.map((x) => `${x.receipt_code} (${rs(x.total_amount)})`).join(', ')} also covers other charges that were received, so it cannot be voided for the fee alone. Choose Move to wallet or Refunded, or delete that payment from Client Payments to reverse everything on it.`;

// What the admin saw; the void is refused if it no longer matches.
const fingerprint = (fee) => [
  ...fee.txs.map((t) => `${t.transaction_id}:${money(t.amount)}`),
  ...fee.invoices.map((i) => `${i.invoice_id}:${i.status}`),
].sort().join('|');

/** The client's fees that can be voided, newest first, for the popup. */
async function listFees(clientId, runner = db) {
  const { fees } = await loadClientFees(runner, clientId);
  const out = [];
  for (const f of [...fees].reverse()) {
    const rc = await receiptsFor(runner, clientId, f.cashCredits);
    out.push({
      key: f.key,
      fingerprint: fingerprint(f),
      state: f.state,
      amount: f.amount,
      period_start: f.start ? new Date(f.start) : null,
      period_end: f.end && Number.isFinite(f.end) ? new Date(f.end) : null,
      invoice_codes: f.invoices.map((i) => i.invoice_code),
      paid_cash: sum(f.cashCredits),
      paid_wallet: sum(f.walletCredits),
      can_be_never_received: f.cashCredits.length > 0 && rc.feeOnly,
      never_received_note: f.cashCredits.length > 0 && !rc.feeOnly ? receiptNote(rc) : null,
      receipts: rc.receipts.map((x) => x.receipt_code),
      invoices: f.invoices.map((i) => ({ invoice_id: i.invoice_id, invoice_code: i.invoice_code, status: i.status, amount: money(i.amount) })),
    });
  }
  return out;
}

// ─── Money helpers ───────────────────────────────────────────────────────────────────
// A payment that sat on a booking can also have a booking_payment_tracking row (alone, or together
// with the service money of the same payment). Take the fee's part off it. Returns the row as it was.
async function releaseBookingPaymentRow(client, tx) {
  const rows = (await client.query(
    `SELECT * FROM booking_payment_tracking
     WHERE booking_id = $1 AND status = 'VERIFIED' AND payment_method <> 'WALLET'
       AND payment_method::text IS NOT DISTINCT FROM $2::text
       AND LEAST(ABS(EXTRACT(EPOCH FROM (payment_date - $3::timestamptz))),
                 ABS(EXTRACT(EPOCH FROM (created_at - $3::timestamptz)))) <= 120
     FOR UPDATE`,
    [tx.booking_id, tx.payment_method, tx.stamp]
  )).rows;
  const exact = rows.find((r) => Math.abs(num(r.amount_received) - num(tx.amount)) < 0.005);
  if (exact) {
    await client.query('UPDATE client_payment_allocations SET booking_payment_id = NULL WHERE booking_payment_id = $1', [exact.booking_payment_id]);
    await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1', [exact.booking_payment_id]);
    return exact;
  }
  const service = num((await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM transactions
     WHERE booking_id = $1 AND category = 'BOOKING_PAYMENT' AND transaction_type = 'CREDIT' AND created_at = $2::timestamptz`,
    [tx.booking_id, tx.stamp]
  )).rows[0].total);
  const combined = service > 0 && rows.find((r) => Math.abs(num(r.amount_received) - num(tx.amount) - service) < 0.005);
  if (!combined) return null;
  await client.query(
    'UPDATE booking_payment_tracking SET amount_received = amount_received - $2 WHERE booking_payment_id = $1',
    [combined.booking_payment_id, tx.amount]
  );
  return combined;
}

// Turns the fee payment into wallet credit in place: same date, bank, method and reference.
async function toWalletCredit(client, tx, voidId, reason) {
  // One non-fee row is allowed per quotation payment (unique index). A second one drops the link and
  // is still matched to its payment by date, method and reference (paymentEdits.deleteQuotePayment).
  const clash = !!tx.payment_tracking_id && (await client.query(
    `SELECT 1 FROM transactions WHERE payment_tracking_id = $1 AND category <> 'REGISTRATION_FEE' LIMIT 1`, [tx.payment_tracking_id]
  )).rows.length > 0;
  await client.query(
    `UPDATE transactions
     SET category = 'WALLET_TOPUP', booking_id = NULL, earmarked_booking_id = NULL, reg_fee_void_id = $2,
         payment_tracking_id = CASE WHEN $3::boolean THEN NULL ELSE payment_tracking_id END,
         notes = $4
     WHERE transaction_id = $1`,
    [tx.transaction_id, voidId, clash, `Voided registration fee moved to wallet — ${reason}`]
  );
}

async function recordRefund(client, { clientId, amount, refund, reason, actor, voidId }) {
  const note = `Registration fee refund — ${reason}`;
  if (refund.payment_method === 'CASH') {
    const { getOpenSession, insertCashRefund } = require('./cashRegister');
    const session = await getOpenSession(client);
    if (!session) fail(409, 'The cash register is closed. Open it first to pay a cash refund, or refund by bank transfer.');
    const row = await insertCashRefund(client, {
      sessionId: session.session_id, clientId, value: amount, notes: note, referenceNumber: refund.reference || null, actor,
    });
    await client.query('UPDATE transactions SET reg_fee_void_id = $2 WHERE transaction_id = $1', [row.transaction_id, voidId]);
    return row.transaction_id;
  }
  const bank = refund.bank_account_id ? (await client.query(
    'SELECT account_id, is_active, is_petty_cash FROM bank_accounts WHERE account_id = $1', [refund.bank_account_id]
  )).rows[0] : null;
  if (!bank || !bank.is_active) fail(400, 'Choose the bank account the refund is paid from.');
  if (bank.is_petty_cash) fail(400, 'Petty Cash can only be used for a cash refund.');
  const r = await client.query(
    `INSERT INTO transactions (client_id, category, transaction_type, amount, payment_method, bank_account_id, reference_number,
                               notes, status, created_by, verified_by, reg_fee_void_id)
     VALUES ($1, 'CLIENT_REFUND', 'DEBIT', $2, $3, $4, $5, $6, 'COMPLETED', $7, $7, $8) RETURNING transaction_id`,
    [clientId, amount, refund.payment_method, bank.account_id, refund.reference || null, note, actor.user_id, voidId]
  );
  return r.rows[0].transaction_id;
}

// ─── The void ────────────────────────────────────────────────────────────────────────
/** Runs inside the caller's transaction. Returns what changed. */
async function voidFeeInTransaction(client, { clientId, feeKey, feeFingerprint = null, moneyAction = null, refund = {}, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) fail(400, 'A reason (at least 5 characters) is required to void a registration fee.');

  const { profile, fees } = await loadClientFees(client, clientId, { lock: true });
  const fee = fees.find((f) => f.key === feeKey);
  if (!fee || (feeFingerprint != null && fingerprint(fee) !== feeFingerprint)) {
    fail(409, 'This registration fee changed since you opened it. Close this window and try again.');
  }

  const effects = [];
  const warnings = [];
  const cash = sum(fee.cashCredits);
  const fromWallet = sum(fee.walletCredits);
  let action = null;
  let receiptInfo = { receipts: [], paymentIds: [] };

  if (cash > 0) {
    if (!MONEY_ACTIONS.includes(moneyAction)) fail(400, 'Choose what happens to the money the client paid.');
    action = moneyAction;
    if (action === 'REFUND' && !REFUND_METHODS.includes(refund?.payment_method)) {
      fail(400, `Choose how the refund is paid (${REFUND_METHODS.join(', ')}).`);
    }
    if (action === 'NEVER_RECEIVED') {
      receiptInfo = await receiptsFor(client, clientId, fee.cashCredits);
      if (!receiptInfo.feeOnly) fail(409, receiptNote(receiptInfo));
    }
    for (const t of fee.cashCredits) {
      if (await hasReleasedSurplus(client, t.transaction_id)) {
        fail(409, 'Part of this payment was already moved to the client wallet when the booking ended, so it cannot be voided here.');
      }
    }
  } else if (fromWallet > 0) {
    action = 'WALLET';
  }

  const bookingIds = [...new Set(fee.txs.map((t) => t.booking_id).filter(Boolean))];
  const codes = fee.invoices.map((i) => i.invoice_code);
  // A quotation can BE the fee invoice: its code is REGFEE-<first 8 of the quote id>.
  const billingQuotes = (await client.query(
    `SELECT quote_id FROM quotations WHERE client_id = $1 AND 'REGFEE-' || UPPER(LEFT(quote_id::text, 8)) = ANY($2::text[])`,
    [clientId, codes]
  )).rows.map((r) => r.quote_id);
  const quoteIds = [...new Set([...fee.txs.map((t) => t.quote_id).filter(Boolean), ...billingQuotes])];

  // Unpaid-invoice rows of this fee. Rows without a link belong to it when it is the only fee.
  const overdue = (await client.query(
    `SELECT * FROM overdue_invoices
     WHERE client_id = $1 AND source_type = 'REGISTRATION_FEE'
       AND (source_id = ANY($2::uuid[]) OR invoice_code = ANY($3::text[]) OR $4::boolean)
     FOR UPDATE`,
    [clientId, fee.invoices.map((i) => i.invoice_id), codes, fees.length === 1]
  )).rows;
  const origin = (await client.query(
    'SELECT * FROM client_salesperson_assignments WHERE client_id = $1 AND is_origin = true', [clientId]
  )).rows[0] || null;
  const snapshot = {
    profile, invoices: fee.invoices, transactions: fee.txs, overdue_invoices: overdue, salesperson_credit: origin, booking_payments: [],
  };

  const rest = fees.filter((f) => f !== fee);
  const next = statusFromFees(rest, profile.reg_fee_status);

  const voidId = (await client.query(
    `INSERT INTO reg_fee_voids (client_id, fee_state, amount, money_received, money_action, reason, period_start, period_end,
                                previous_status, new_status, voided_by, voided_by_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING void_id`,
    [clientId, fee.state, fee.amount, money(cash + fromWallet), action, why,
      fee.start ? new Date(fee.start) : null, fee.end && Number.isFinite(fee.end) ? new Date(fee.end) : null,
      profile.reg_fee_status, next.status, actor.user_id, actor.name]
  )).rows[0].void_id;

  const surplusBefore = {};
  for (const id of bookingIds) surplusBefore[id] = Math.max(await getBookingSurplus(client, id), 0);

  // Charge, unpaid-invoice rows and invoice documents
  if (fee.charges.length) {
    await client.query('DELETE FROM transactions WHERE transaction_id = ANY($1::uuid[])', [fee.charges.map((t) => t.transaction_id)]);
    effects.push(`Charge of ${rs(sum(fee.charges))} removed from the client's account`);
  }
  if (overdue.length) {
    await client.query('DELETE FROM overdue_invoices WHERE overdue_invoice_id = ANY($1::uuid[])', [overdue.map((o) => o.overdue_invoice_id)]);
  }
  if (fee.invoices.length) {
    await client.query(
      `UPDATE client_reg_fee_invoices SET status = 'VOID', voided_at = NOW(), reg_fee_void_id = $2 WHERE invoice_id = ANY($1::uuid[])`,
      [fee.invoices.map((i) => i.invoice_id), voidId]
    );
    effects.push(`Invoice${codes.length > 1 ? 's' : ''} ${codes.join(', ')} marked Void`);
  }

  // Money drawn from the wallet goes back to it.
  let walletDelta = 0;
  if (fee.walletCredits.length) {
    const { pairBookingWalletDraws } = require('./paymentEdits');
    for (const t of fee.walletCredits) {
      if (t.booking_id) {
        const pairs = await pairBookingWalletDraws(client, t.booking_id);
        const hit = [...pairs].find(([, p]) => p.txId === t.transaction_id);
        if (hit) {
          snapshot.booking_payments.push(
            (await client.query('DELETE FROM booking_payment_tracking WHERE booking_payment_id = $1 RETURNING *', [hit[0]])).rows[0]
          );
        }
      }
      await client.query('DELETE FROM transactions WHERE transaction_id = $1', [t.transaction_id]);
    }
    walletDelta += fromWallet;
    effects.push(`${rs(fromWallet)} paid from the wallet goes back to the wallet`);
  }

  // Money the client handed over.
  let refundTxId = null;
  if (cash > 0) {
    for (const t of fee.cashCredits) {
      const row = t.booking_id ? await releaseBookingPaymentRow(client, t) : null;
      if (row) snapshot.booking_payments.push(row);
      if (action === 'NEVER_RECEIVED') await client.query('DELETE FROM transactions WHERE transaction_id = $1', [t.transaction_id]);
      else await toWalletCredit(client, t, voidId, why);
    }
    if (action === 'NEVER_RECEIVED') {
      effects.push(`Payment of ${rs(cash)} removed (never received)`);
      if (receiptInfo.receipts.length) {
        await client.query(
          `UPDATE payment_receipts SET voided_at = NOW(), voided_by = $2, void_reason = $3 WHERE receipt_id = ANY($1::uuid[])`,
          [receiptInfo.receipts.map((r) => r.receipt_id), actor.user_id, `Registration fee voided as never received: ${why}`]
        );
        snapshot.receipts = receiptInfo.receipts;
        effects.push(`Receipt ${receiptInfo.receipts.map((r) => r.receipt_code).join(', ')} voided`);
      }
      // The quotation payment record of a fee-only payment goes too, once nothing else points at it.
      for (const pid of receiptInfo.paymentIds) {
        const used = (await client.query(
          `SELECT (SELECT COUNT(*) FROM transactions WHERE payment_tracking_id = $1)
                + (SELECT COUNT(*) FROM booking_payment_tracking WHERE payment_tracking_id = $1) AS n`, [pid]
        )).rows[0].n;
        if (Number(used) === 0) {
          const row = (await client.query('DELETE FROM payment_tracking WHERE payment_id = $1 RETURNING *', [pid])).rows[0];
          if (row) (snapshot.payment_tracking = snapshot.payment_tracking || []).push(row);
        }
      }
    } else if (action === 'WALLET') {
      walletDelta += cash;
      effects.push(`${rs(cash)} moved to the client's wallet`);
    } else {
      // In and out of the wallet: the converted credit and the refund cancel each other.
      refundTxId = await recordRefund(client, { clientId, amount: cash, refund, reason: why, actor, voidId });
      effects.push(`Refund of ${rs(cash)} to the client recorded (${refund.payment_method.replace('_', ' ').toLowerCase()})`);
    }
  } else if (fromWallet === 0 && fee.kind === 'PAID') {
    warnings.push('No payment is recorded for this fee, so no money is moved.');
  }
  if (Math.abs(walletDelta) > 0.005) {
    await client.query('UPDATE client_profiles SET wallet_balance = COALESCE(wallet_balance, 0) + $2 WHERE client_profile_id = $1', [clientId, walletDelta]);
  }

  // Status from what is left. The upload link and receipt belonged to the voided fee when it was the
  // open one or the client's current one.
  const wasCurrent = fee.kind === 'OPEN' || fee.isProfile;
  const latestInvoice = rest.flatMap((f) => f.invoices).sort((a, b) => ms(b.created_at) - ms(a.created_at))[0];
  await client.query(
    `UPDATE client_profiles
     SET reg_fee_status = $2, is_registration_fee_paid = $3, reg_fee_paid_at = $4, reg_fee_expires_at = $5
     WHERE client_profile_id = $1`,
    [clientId, next.status, ['PAID', 'WAIVED'].includes(next.status), next.paid_at, next.expires_at]
  );
  if (wasCurrent) {
    await client.query(
      `UPDATE client_profiles
       SET reg_fee_pre_system = false, reg_fee_receipt_token = NULL, reg_fee_receipt_token_expires_at = NULL,
           reg_fee_receipt_url = NULL, reg_fee_invoiced_at = $2
       WHERE client_profile_id = $1`,
      [clientId, latestInvoice?.created_at || null]
    );
  }
  effects.push(next.status === profile.reg_fee_status
    ? `Registration status stays ${next.status}`
    : `Registration status changes from ${profile.reg_fee_status} to ${next.status}`);

  // Salesperson: lost only when a paid fee is voided and no other paid fee is left.
  if (fee.kind === 'PAID' && !rest.some((f) => f.kind === 'PAID')) {
    const { removeRegistrationCredit } = require('./paymentEdits');
    await removeRegistrationCredit(client, clientId, effects);
  }

  if (quoteIds.length) {
    await client.query('UPDATE quotations SET reg_fee_voided_at = NOW() WHERE quote_id = ANY($1::uuid[])', [quoteIds]);
    if (fee.kind === 'OPEN') {
      const listed = (await client.query(
        `SELECT DISTINCT COALESCE(q.estimate_number, LEFT(q.quote_id::text, 8)) AS code FROM quotations q
         JOIN quote_line_items li ON li.quote_id = q.quote_id AND li.is_registration_fee = true
         WHERE q.quote_id = ANY($1::uuid[])`, [quoteIds]
      )).rows.map((r) => r.code);
      if (listed.length) warnings.push(`Quotation ${listed.join(', ')} still lists this fee. Edit the quotation to take it off before the client pays it.`);
    }
  }

  // Bookings the fee sat on: paid total, per-day payments and the overdue flag follow the ledger.
  if (bookingIds.length) {
    const { checkAndFlagBookingOverdue } = require('./billingService');
    const { clearOverdueIfPaid } = require('./walletPayments');
    const repaid = new Set(snapshot.booking_payments.map((p) => p.booking_id));
    for (const id of bookingIds) {
      if (repaid.has(id)) {
        await client.query(
          `UPDATE bookings SET amount_paid = (SELECT COALESCE(SUM(amount_received), 0) FROM booking_payment_tracking
                                              WHERE booking_id = $1 AND status = 'VERIFIED') WHERE booking_id = $1`, [id]
        );
      }
      await reconcileBookingDays(client, id);
      await checkAndFlagBookingOverdue(client, id);
      await clearOverdueIfPaid(client, id);
      // The fee was covered by the booking's general payments, so they are now more than its charges.
      const extra = money(await getBookingSurplus(client, id) - surplusBefore[id]);
      if (extra > 0.005) {
        const code = fee.txs.find((t) => t.booking_id === id).booking_code;
        const released = await releaseClosedBookingSurplus(client, id);
        if (released > 0) effects.push(`${rs(released)} no longer needed on finished booking ${code} moved to the client's wallet`);
        else warnings.push(`Booking ${code} is now overpaid by ${rs(extra)}, because its payments had covered this fee. The money stays on the booking as credit.`);
      }
    }
    effects.push(`The fee comes off booking ${[...new Set(fee.txs.map((t) => t.booking_code).filter(Boolean))].join(', ')}`);
  }
  if (!['PAID', 'WAIVED'].includes(next.status)) {
    const running = (await client.query(
      `SELECT booking_code FROM bookings WHERE client_id = $1 AND status::text IN ('ACTIVE', 'OVERDUE', 'PAUSED') ORDER BY created_at`, [clientId]
    )).rows.map((r) => r.booking_code);
    if (running.length) {
      warnings.unshift(`This client has a running booking (${running.join(', ')}). They will show as "Active · Unpaid" until a new fee is paid or waived.`);
    }
  }

  await client.query(
    `UPDATE reg_fee_voids SET snapshot = $2, effects = $3, refund_transaction_id = $4, booking_ids = $5, quote_ids = $6 WHERE void_id = $1`,
    [voidId, JSON.stringify(snapshot), JSON.stringify(effects), refundTxId, bookingIds, quoteIds]
  );

  const walletAfter = (await client.query('SELECT COALESCE(wallet_balance, 0) AS w FROM client_profiles WHERE client_profile_id = $1', [clientId])).rows[0].w;
  return {
    void_id: voidId, fee_state: fee.state, amount: fee.amount, money_action: action,
    previous_status: profile.reg_fee_status, new_status: next.status,
    wallet_before: money(profile.wallet_balance), wallet_after: money(walletAfter),
    invoice_codes: codes, effects, warnings,
  };
}

// ─── One duplicate invoice ───────────────────────────────────────────────────────────
// A fee can end up with two invoice DOCUMENTS (a quotation payment and the invoice sweep both made
// one, CL-05844), and sometimes a second CHARGE on the ledger. Voiding the whole fee would take the
// money away too, so this voids just the one invoice: the fee, its payment and the client's status
// stay. A second charge with nothing paid against it is removed so it stops showing as owed.
async function voidDuplicateInvoiceInTransaction(client, { clientId, invoiceId, reason, actor }) {
  const why = String(reason || '').trim();
  if (why.length < 5) fail(400, 'A reason (at least 5 characters) is required to void an invoice.');
  const { profile, fees } = await loadClientFees(client, clientId, { lock: true });
  const fee = fees.find((f) => f.invoices.some((i) => i.invoice_id === invoiceId));
  if (!fee) fail(404, 'That invoice is not part of a live registration fee.');
  if (fee.invoices.length < 2) fail(409, 'This is the only invoice of its fee. Void the whole fee instead.');
  const inv = fee.invoices.find((i) => i.invoice_id === invoiceId);

  const effects = [`Invoice ${inv.invoice_code} marked Void. The fee and its payment are not touched`];
  const warnings = [];
  const overdue = (await client.query(
    `SELECT * FROM overdue_invoices WHERE client_id = $1 AND source_type = 'REGISTRATION_FEE'
       AND (source_id = $2 OR invoice_code = $3) FOR UPDATE`, [clientId, invoiceId, inv.invoice_code]
  )).rows;

  // A fee is charged once. Keep the charge on a booking, else the first one.
  const keep = fee.charges.find((t) => t.booking_id) || fee.charges[0];
  const extras = fee.charges.filter((t) => t !== keep);
  const removed = [];
  if (extras.length) {
    const paid = sum(fee.cashCredits) + sum(fee.walletCredits);
    if (paid > sum(fee.charges) - sum(extras) + 0.005) {
      warnings.push(`The fee is charged ${fee.charges.length} times and paid more than once. Void the whole fee to deal with the money.`);
    } else {
      for (const t of extras) {
        if (t.booking_id) { warnings.push('A second charge sits on a booking, so it was kept. Void the whole fee to remove it.'); continue; }
        removed.push(t);
      }
      if (removed.length) {
        await client.query('DELETE FROM transactions WHERE transaction_id = ANY($1::uuid[])', [removed.map((t) => t.transaction_id)]);
        effects.push(`Second charge of ${rs(sum(removed))} removed`);
      }
    }
  }

  const voidId = (await client.query(
    `INSERT INTO reg_fee_voids (client_id, fee_state, amount, money_received, money_action, reason, period_start, period_end,
                                previous_status, new_status, voided_by, voided_by_name, snapshot, effects)
     VALUES ($1, $2, $3, 0, 'DUPLICATE_INVOICE', $4, $5, $6, $7, $7, $8, $9, $10, $11) RETURNING void_id`,
    [clientId, fee.state, money(inv.amount), why, fee.start ? new Date(fee.start) : null,
      fee.end && Number.isFinite(fee.end) ? new Date(fee.end) : null, profile.reg_fee_status, actor.user_id, actor.name,
      JSON.stringify({ invoices: [inv], overdue_invoices: overdue, transactions: removed }), JSON.stringify(effects)]
  )).rows[0].void_id;
  if (overdue.length) await client.query('DELETE FROM overdue_invoices WHERE overdue_invoice_id = ANY($1::uuid[])', [overdue.map((o) => o.overdue_invoice_id)]);
  await client.query(
    `UPDATE client_reg_fee_invoices SET status = 'VOID', voided_at = NOW(), reg_fee_void_id = $2 WHERE invoice_id = $1`, [invoiceId, voidId]
  );

  const walletNow = money(profile.wallet_balance);
  return {
    void_id: voidId, scope: 'INVOICE', fee_state: fee.state, amount: money(inv.amount), money_action: null,
    previous_status: profile.reg_fee_status, new_status: profile.reg_fee_status,
    wallet_before: walletNow, wallet_after: walletNow, invoice_codes: [inv.invoice_code], effects, warnings,
  };
}

async function voidDuplicateInvoice({ dryRun = false, ...args }) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await voidDuplicateInvoiceInTransaction(client, args);
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Voids the fee; with dryRun, works out the same result and rolls it back. */
async function voidRegistrationFee({ dryRun = false, ...args }) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await voidFeeInTransaction(client, args);
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { listFees, voidRegistrationFee, voidFeeInTransaction, voidDuplicateInvoice, voidDuplicateInvoiceInTransaction, buildFees, statusFromFees, RegFeeVoidError };
