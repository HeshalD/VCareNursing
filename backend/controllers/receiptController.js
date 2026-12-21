const db = require('../config/db');
const bcrypt = require('bcrypt');
const { logActivity } = require('../utils/activityLogger');
const { sendPaymentReceipt, sendClientInvoice } = require('../utils/metaWhatsapp');
const { generateReceiptPdf } = require('../services/receiptService');
const { ensureCombinedInvoice } = require('./quoteController');
const { editReceiptPayment, deleteReceiptPayment, getEditContext, PaymentEditError } = require('../services/paymentEdits');

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const methodLabel = {
    BANK_TRANSFER: 'Bank Transfer',
    CASH_DEPOSIT: 'Cash Deposit',
    CASH: 'Cash',
    CHEQUE: 'Cheque',
    WALLET: 'Wallet',
};

const fmtAmt = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

// Traces a payment_receipts row back to the SERVICE quote it was paid
// against (if any), so its combined Invoice (see quoteController.
// ensureCombinedInvoice) can be sent alongside this receipt. Only
// QUOTE_PAYMENT (paid against a SERVICE quote directly) and PRODUCT_INVOICE
// (paid against a PRODUCT quote that may be linked back to a SERVICE quote)
// resolve to anything — other receipt sources (bookings, reg fee, etc.)
// have no combined-invoice concept and simply return null.
async function resolveServiceQuoteId(receipt) {
    if (receipt.source_type === 'QUOTE_PAYMENT') {
        const r = await db.query('SELECT quote_id FROM payment_tracking WHERE payment_id = $1', [receipt.source_id]);
        return r.rows[0]?.quote_id || null;
    }
    if (receipt.source_type === 'PRODUCT_INVOICE') {
        const inv = await db.query('SELECT quote_id FROM invoices WHERE invoice_id = $1', [receipt.source_id]);
        const productQuoteId = inv.rows[0]?.quote_id;
        if (!productQuoteId) return null;
        const q = await db.query('SELECT linked_quote_id FROM quotations WHERE quote_id = $1', [productQuoteId]);
        return q.rows[0]?.linked_quote_id || null;
    }
    return null;
}

function extractActorRole(role) {
    const raw = Array.isArray(role) ? role[0] : role;
    return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

async function getActorName(userId) {
    const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
    return result.rows[0]?.full_name || 'Admin';
}

// =========================================================
// GET /api/payment-receipts
// Paginated list of all client payment receipts, ordered by client
// (then newest first). Supports ?page, ?limit, ?search (client name or
// receipt code).
// =========================================================
const getAllReceipts = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
        const offset = (page - 1) * limit;
        const search = (req.query.search || '').trim();

        const filterParams = [];
        let where = '';
        if (search) {
            filterParams.push(`%${search}%`);
            where = `WHERE cp.full_name ILIKE $1 OR r.receipt_code ILIKE $1`;
        }

        const countRes = await db.query(
            `SELECT COUNT(*) AS total
             FROM payment_receipts r
             JOIN client_profiles cp ON cp.client_profile_id = r.client_id
             ${where}`,
            filterParams
        );
        const total = parseInt(countRes.rows[0].total, 10);

        const dataRes = await db.query(
            `SELECT r.receipt_id, r.receipt_code, r.client_id, NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                    cp.honorific, cp.client_code,
                    u.mobile_number, r.source_type, r.source_id, r.total_amount, r.payment_method,
                    r.payment_date, r.reference_number, r.cheque_number, r.bank_account_id, r.line_items, r.pdf_url,
                    r.whatsapp_sent, r.whatsapp_sent_at, r.send_error, r.created_at,
                    r.voided_at, r.void_reason, rep.receipt_code AS replaced_by_code, prev.receipt_code AS replaces_code,
                    COALESCE(rsp.full_name, rist.full_name, CASE WHEN 'SUPER_ADMIN' = ANY(ru.role::text[]) THEN 'Super Admin' END) AS recorded_by_name
             FROM payment_receipts r
             JOIN client_profiles cp ON cp.client_profile_id = r.client_id
             LEFT JOIN users u ON u.user_id = cp.user_id
             LEFT JOIN users ru ON ru.user_id = r.generated_by
             LEFT JOIN staff_profiles rsp ON rsp.user_id = ru.user_id
             LEFT JOIN internal_staff rist ON rist.user_id = ru.user_id
             LEFT JOIN payment_receipts rep ON rep.receipt_id = r.replaced_by_receipt_id
             LEFT JOIN payment_receipts prev ON prev.receipt_id = r.replaces_receipt_id
             ${where}
             ORDER BY cp.full_name ASC, r.created_at DESC
             LIMIT $${filterParams.length + 1} OFFSET $${filterParams.length + 2}`,
            [...filterParams, limit, offset]
        );

        return res.status(200).json({
            status: 'success',
            receipts: dataRes.rows,
            pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
        });
    } catch (err) {
        console.error('getAllReceipts error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// =========================================================
// GET /api/payment-receipts/client/:client_id
// List all receipts for a client (newest first).
// =========================================================
const getClientReceipts = async (req, res) => {
    try {
        const { client_id } = req.params;
        if (!uuidRegex.test(client_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid client_id format' });
        }

        const result = await db.query(
            `SELECT r.receipt_id, r.receipt_code, r.source_type, r.source_id, r.total_amount,
                    r.payment_method, r.payment_date, r.reference_number, r.cheque_number,
                    r.received_from, r.line_items, r.pdf_url, r.whatsapp_sent, r.whatsapp_sent_at,
                    r.send_error, r.created_at, r.voided_at, r.void_reason, r.replaced_by_receipt_id,
                    ba.bank_name, ba.account_nickname, ba.account_number,
                    COALESCE(rsp.full_name, rist.full_name, CASE WHEN 'SUPER_ADMIN' = ANY(ru.role::text[]) THEN 'Super Admin' END) AS recorded_by_name
             FROM payment_receipts r
             LEFT JOIN users ru ON ru.user_id = r.generated_by
             LEFT JOIN staff_profiles rsp ON rsp.user_id = ru.user_id
             LEFT JOIN internal_staff rist ON rist.user_id = ru.user_id
             LEFT JOIN bank_accounts ba ON ba.account_id = r.bank_account_id
             WHERE r.client_id = $1
             ORDER BY r.created_at DESC`,
            [client_id]
        );

        return res.status(200).json({ status: 'success', receipts: result.rows });
    } catch (err) {
        console.error('getClientReceipts error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// =========================================================
// GET /api/payment-receipts/booking/:booking_id
// Receipts that relate to a booking, each mapped to the booking_payment_tracking
// row (booking_payment_id) it corresponds to so the UI can render a receipt
// against each payment line.
// =========================================================
const getBookingReceipts = async (req, res) => {
    try {
        const { booking_id } = req.params;
        if (!uuidRegex.test(booking_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid booking_id format' });
        }

        const result = await db.query(
            `SELECT r.receipt_id, r.receipt_code, r.total_amount, r.payment_method,
                    r.payment_date, r.pdf_url, r.whatsapp_sent, r.whatsapp_sent_at,
                    r.send_error, r.created_at, bpt.booking_payment_id, NULL::numeric AS allocated_amount
             FROM payment_receipts r
             JOIN booking_payment_tracking bpt
               ON (r.source_type = 'BOOKING_PAYMENT' AND bpt.booking_payment_id = r.source_id)
               OR (r.source_type = 'QUOTE_PAYMENT'   AND bpt.payment_tracking_id = r.source_id)
             WHERE bpt.booking_id = $1 AND r.voided_at IS NULL
             UNION
             SELECT r.receipt_id, r.receipt_code, r.total_amount, r.payment_method,
                    r.payment_date, r.pdf_url, r.whatsapp_sent, r.whatsapp_sent_at,
                    r.send_error, r.created_at, cpa.booking_payment_id, cpa.amount AS allocated_amount
             FROM payment_receipts r
             JOIN client_payment_allocations cpa
               ON r.source_type = 'CLIENT_PAYMENT' AND cpa.record_id = r.source_id
             WHERE cpa.booking_id = $1 AND r.voided_at IS NULL
             ORDER BY created_at DESC`,
            [booking_id]
        );

        return res.status(200).json({ status: 'success', receipts: result.rows });
    } catch (err) {
        console.error('getBookingReceipts error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// =========================================================
// GET /api/payment-receipts/:receipt_id
// =========================================================
const getReceipt = async (req, res) => {
    try {
        const { receipt_id } = req.params;
        if (!uuidRegex.test(receipt_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid receipt_id format' });
        }

        const result = await db.query(
            `SELECT r.*, NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name
             FROM payment_receipts r
             LEFT JOIN client_profiles cp ON cp.client_profile_id = r.client_id
             WHERE r.receipt_id = $1`,
            [receipt_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Receipt not found' });
        }

        return res.status(200).json({ status: 'success', receipt: result.rows[0] });
    } catch (err) {
        console.error('getReceipt error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// =========================================================
// POST /api/payment-receipts/:receipt_id/send
// Send (or resend) the receipt PDF to the client over WhatsApp.
// Regenerates the PDF first if it is missing.
// =========================================================
const sendReceiptWhatsApp = async (req, res) => {
    try {
        const { receipt_id } = req.params;
        if (!uuidRegex.test(receipt_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid receipt_id format' });
        }

        const result = await db.query(
            `SELECT r.*, u.mobile_number
             FROM payment_receipts r
             JOIN client_profiles cp ON cp.client_profile_id = r.client_id
             JOIN users u ON u.user_id = cp.user_id
             WHERE r.receipt_id = $1`,
            [receipt_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Receipt not found' });
        }

        const receipt = result.rows[0];

        if (receipt.voided_at) {
            return res.status(409).json({ status: 'error', message: 'This receipt was voided and replaced. Send the replacement receipt instead.' });
        }

        if (!receipt.mobile_number) {
            return res.status(400).json({ status: 'error', message: 'Client has no mobile number on file' });
        }

        // Ensure a PDF exists (regenerate on demand if the earlier attempt failed).
        let pdfUrl = receipt.pdf_url;
        if (!pdfUrl) {
            try {
                pdfUrl = await generateReceiptPdf(receipt);
            } catch (genErr) {
                console.error('sendReceiptWhatsApp: PDF generation failed:', genErr.message);
                return res.status(502).json({ status: 'error', message: 'Failed to generate receipt PDF' });
            }
        }

        try {
            const waRes = await sendPaymentReceipt(
                receipt.mobile_number,
                receipt.received_from || 'Valued Client',
                receipt.receipt_code,
                fmtAmt(receipt.total_amount),
                fmtDate(receipt.payment_date),
                methodLabel[receipt.payment_method] || receipt.payment_method || 'N/A',
                pdfUrl,
                `${receipt.receipt_code}.pdf`
            );

            const messageId = waRes?.messages?.[0]?.id || null;

            await db.query(
                `UPDATE payment_receipts
                 SET whatsapp_sent = TRUE, whatsapp_sent_at = NOW(),
                     whatsapp_message_id = $1, send_error = NULL
                 WHERE receipt_id = $2`,
                [messageId, receipt_id]
            );

            getActorName(req.user?.user_id).then((actorName) => logActivity({
                actorUserId: req.user?.user_id,
                actorName,
                actorRole: extractActorRole(req.user?.role),
                actionType: 'PAYMENT_RECEIPT_SENT',
                entityType: 'payment_receipt',
                entityId: String(receipt_id),
                details: {
                    receipt_code: receipt.receipt_code,
                    client_id: receipt.client_id,
                    amount: parseFloat(receipt.total_amount),
                    message_id: messageId,
                },
            })).catch((e) => console.error('[Receipt] Activity log error:', e.message));

            // Best-effort: send the combined Invoice alongside this receipt if
            // this payment was made against a SERVICE quote (or a PRODUCT quote
            // linked to one). Never blocks or fails the receipt response — the
            // WhatsApp template ('vcare_client_invoice') may not be Meta-approved
            // yet, in which case this just logs and the receipt send still succeeds.
            let invoiceSent = false;
            try {
                const serviceQuoteId = await resolveServiceQuoteId(receipt);
                if (serviceQuoteId) {
                    const invoice = await ensureCombinedInvoice(serviceQuoteId);
                    if (invoice?.invoice_pdf_url && invoice.payer_mobile) {
                        await sendClientInvoice(
                            invoice.payer_mobile,
                            invoice.payer_name || receipt.received_from || 'Valued Client',
                            invoice.invoice_code,
                            fmtAmt(invoice.total_amount),
                            invoice.invoice_pdf_url
                        );
                        invoiceSent = true;
                    }
                }
            } catch (invErr) {
                console.error('[Invoice] Send alongside receipt failed (non-fatal):', invErr.response?.data ? JSON.stringify(invErr.response.data) : invErr.message);
            }

            return res.status(200).json({
                status: 'success',
                message: 'Receipt sent via WhatsApp',
                data: { receipt_id, pdf_url: pdfUrl, whatsapp_message_id: messageId, invoice_sent: invoiceSent },
            });
        } catch (sendErr) {
            const errMsg = sendErr.response?.data ? JSON.stringify(sendErr.response.data) : sendErr.message;
            await db.query(
                'UPDATE payment_receipts SET send_error = $1 WHERE receipt_id = $2',
                [errMsg, receipt_id]
            );
            console.error('sendReceiptWhatsApp: WhatsApp send failed:', errMsg);
            return res.status(502).json({ status: 'error', message: 'Failed to send receipt via WhatsApp' });
        }
    } catch (err) {
        console.error('sendReceiptWhatsApp error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// =========================================================
// PATCH /api/payment-receipts/:receipt_id/edit   (SUPER_ADMIN only)
// Edits the payment behind a receipt (amount, allocation split and every detail),
// voids the receipt and issues a replacement. See services/paymentEdits.js.
// multipart/form-data: reason (required) + any of total_amount, payment_method,
// bank_account_id, cheque_number, cheque_date, reference_number, payment_date, notes,
// allocations (JSON), payment_slip (file).
// =========================================================
const EDITABLE_FIELDS = [
    'total_amount', 'payment_method', 'bank_account_id', 'cheque_number', 'cheque_date',
    'reference_number', 'payment_date', 'notes', 'allocations',
];

const editReceiptPaymentHandler = async (req, res) => {
    try {
        const { receipt_id } = req.params;
        if (!uuidRegex.test(receipt_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid receipt_id format' });
        }

        const body = req.body || {};
        const changes = {};
        for (const key of EDITABLE_FIELDS) {
            if (body[key] !== undefined) changes[key] = body[key];
        }
        if (req.file?.location) changes.slip_url = req.file.location;

        const nameRes = await db.query(
            `SELECT COALESCE(sp.full_name, ist.full_name) AS full_name
             FROM users u
             LEFT JOIN staff_profiles sp ON sp.user_id = u.user_id
             LEFT JOIN internal_staff ist ON ist.user_id = u.user_id
             WHERE u.user_id = $1`,
            [req.user.user_id]
        );
        const actor = {
            user_id: req.user.user_id,
            name: nameRes.rows[0]?.full_name || 'Super Admin',
            role: extractActorRole(req.user.role),
        };

        const out = await editReceiptPayment({ receipt_id, changes, reason: body.reason, actor });

        logActivity({
            actorUserId: actor.user_id,
            actorName: actor.name,
            actorRole: actor.role,
            actionType: 'CLIENT_PAYMENT_EDITED',
            entityType: 'payment_receipt',
            entityId: String(out.new_receipt.receipt_id),
            details: {
                client_id: out.new_receipt.client_id,
                source_type: out.new_receipt.source_type,
                old_receipt_code: out.old_receipt.receipt_code,
                new_receipt_code: out.new_receipt.receipt_code,
                reason: String(body.reason || '').trim(),
                before: out.before,
                after: out.after,
                reopened: out.reopened,
            },
        }).catch((e) => console.error('[PaymentEdit] Activity log error:', e.message));

        return res.status(200).json({
            status: 'success',
            message: `Payment updated. Receipt ${out.old_receipt.receipt_code} was voided and replaced by ${out.new_receipt.receipt_code}.`,
            receipt: out.new_receipt,
            reopened: out.reopened,
            warnings: out.warnings,
        });
    } catch (err) {
        if (err instanceof PaymentEditError) {
            return res.status(err.statusCode).json({ status: 'error', message: err.message });
        }
        console.error('editReceiptPayment error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// GET /api/payment-receipts/:receipt_id/edit-context   (SUPER_ADMIN only)
const getEditContextHandler = async (req, res) => {
    try {
        const { receipt_id } = req.params;
        if (!uuidRegex.test(receipt_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid receipt_id format' });
        }
        const data = await getEditContext(receipt_id);
        return res.status(200).json({ status: 'success', data });
    } catch (err) {
        if (err instanceof PaymentEditError) {
            return res.status(err.statusCode).json({ status: 'error', message: err.message });
        }
        console.error('getEditContext error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// =========================================================
// POST /api/payment-receipts/:receipt_id/delete-preview   (RECEIPT_DELETE_PAYMENT)
// DELETE /api/payment-receipts/:receipt_id                (RECEIPT_DELETE_PAYMENT)
// Permanently deletes the payment behind a receipt, reverses everything it did (ledger,
// wallet, invoices, bookings) and deletes the receipt(s). The preview runs the same steps
// and rolls back, so the confirmation dialog can list exactly what will happen.
// =========================================================
const buildActor = async (req) => {
    const nameRes = await db.query(
        `SELECT COALESCE(sp.full_name, ist.full_name) AS full_name
         FROM users u
         LEFT JOIN staff_profiles sp ON sp.user_id = u.user_id
         LEFT JOIN internal_staff ist ON ist.user_id = u.user_id
         WHERE u.user_id = $1`,
        [req.user.user_id]
    );
    return { user_id: req.user.user_id, name: nameRes.rows[0]?.full_name || 'Super Admin', role: extractActorRole(req.user.role) };
};

const deleteReceiptPaymentHandler = (dryRun) => async (req, res) => {
    try {
        const { receipt_id } = req.params;
        if (!uuidRegex.test(receipt_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid receipt_id format' });
        }
        const reason = String((req.body || {}).reason || '').trim();

        // The real delete (not the preview) needs the caller's own login password.
        if (!dryRun) {
            const password = (req.body || {}).password;
            if (!password) {
                return res.status(400).json({ status: 'error', message: 'Your password is required to confirm this action.' });
            }
            const userRes = await db.query('SELECT password_hash FROM users WHERE user_id = $1', [req.user.user_id]);
            const hash = userRes.rows[0]?.password_hash;
            if (!hash || !(await bcrypt.compare(String(password), hash))) {
                return res.status(401).json({ status: 'error', message: 'Incorrect password.' });
            }
        }

        const actor = await buildActor(req);
        const out = await deleteReceiptPayment({ receipt_id, reason, actor, dryRun });

        if (dryRun) {
            return res.status(200).json({
                status: 'success',
                data: {
                    receipt_code: out.receipt.receipt_code,
                    source_type: out.receipt.source_type,
                    total_amount: out.receipt.total_amount,
                    effects: out.effects,
                    warnings: out.warnings,
                    reopened: out.reopened,
                    impact: out.impact,
                },
            });
        }

        logActivity({
            actorUserId: actor.user_id,
            actorName: actor.name,
            actorRole: actor.role,
            actionType: 'CLIENT_PAYMENT_DELETED',
            entityType: 'payment_receipt',
            entityId: String(receipt_id),
            details: {
                client_id: out.receipt.client_id,
                source_type: out.receipt.source_type,
                receipts: out.deleted_receipts,
                total_amount: out.receipt.total_amount,
                reason,
                effects: out.effects,
                reopened: out.reopened,
            },
        }).catch((e) => console.error('[PaymentDelete] Activity log error:', e.message));

        return res.status(200).json({
            status: 'success',
            message: `Payment deleted. Receipt${out.deleted_receipts.length === 1 ? '' : 's'} ${out.deleted_receipts.join(', ')} removed.`,
            effects: out.effects,
            reopened: out.reopened,
            warnings: out.warnings,
        });
    } catch (err) {
        if (err instanceof PaymentEditError) {
            return res.status(err.statusCode).json({ status: 'error', message: err.message });
        }
        console.error('deleteReceiptPayment error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

// =========================================================
// POST /api/payment-receipts/:receipt_id/regenerate
// Re-renders the PDF of a receipt whose first attempt failed (stuck "Generating…").
// =========================================================
const regenerateReceiptPdf = async (req, res) => {
    try {
        const { receipt_id } = req.params;
        if (!uuidRegex.test(receipt_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid receipt_id format' });
        }
        const found = await db.query('SELECT * FROM payment_receipts WHERE receipt_id = $1', [receipt_id]);
        if (found.rows.length === 0) return res.status(404).json({ status: 'error', message: 'Receipt not found' });
        if (found.rows[0].voided_at) {
            return res.status(409).json({ status: 'error', message: 'This receipt was voided and replaced.' });
        }
        const pdfUrl = await generateReceiptPdf(found.rows[0]);
        return res.status(200).json({ status: 'success', pdf_url: pdfUrl });
    } catch (err) {
        console.error('regenerateReceiptPdf error:', err);
        return res.status(502).json({ status: 'error', message: 'Failed to generate receipt PDF' });
    }
};

// =========================================================
// POST /api/payment-receipts/booking-payment/:booking_payment_id/generate
// Creates the receipt for a booking payment that never got one (e.g. product-invoice
// payments posted onto a booking). Idempotent: returns the existing receipt if there is one.
// =========================================================
const generateForBookingPayment = async (req, res) => {
    try {
        const { booking_payment_id } = req.params;
        if (!uuidRegex.test(booking_payment_id)) {
            return res.status(400).json({ status: 'error', message: 'Invalid booking_payment_id format' });
        }
        const existing = await db.query(
            `SELECT * FROM payment_receipts WHERE source_type = 'BOOKING_PAYMENT' AND source_id = $1 AND voided_at IS NULL LIMIT 1`,
            [booking_payment_id]
        );
        if (existing.rows.length > 0) {
            return res.status(200).json({ status: 'success', receipt: existing.rows[0], created: false });
        }
        const pay = await db.query(
            `SELECT bpt.*, b.booking_code, b.service_type
             FROM booking_payment_tracking bpt JOIN bookings b ON b.booking_id = bpt.booking_id
             WHERE bpt.booking_payment_id = $1`,
            [booking_payment_id]
        );
        if (pay.rows.length === 0) return res.status(404).json({ status: 'error', message: 'Payment not found' });
        const p = pay.rows[0];
        if (p.payment_method === 'WALLET') {
            return res.status(400).json({ status: 'error', message: 'Wallet applications do not get a receipt.' });
        }
        const { createPaymentReceipt } = require('../services/receiptService');
        const receipt = await createPaymentReceipt({
            client_id: p.client_id,
            source_type: 'BOOKING_PAYMENT',
            source_id: p.booking_payment_id,
            total_amount: parseFloat(p.amount_received),
            payment_method: p.payment_method,
            reference_number: p.reference_number || null,
            cheque_number: p.cheque_number || null,
            bank_account_id: p.bank_account_id || null,
            payment_date: p.payment_date || null,
            line_items: [{
                label: `Booking ${p.booking_code || ''}`.trim(),
                description: p.notes || String(p.service_type || '').replace(/_/g, ' '),
                amount: parseFloat(p.amount_received),
            }],
            generated_by: req.user?.user_id || null,
        });
        if (!receipt) return res.status(500).json({ status: 'error', message: 'Failed to create receipt' });
        return res.status(201).json({ status: 'success', receipt, created: true });
    } catch (err) {
        console.error('generateForBookingPayment error:', err);
        return res.status(500).json({ status: 'error', message: err.message || 'Server error' });
    }
};

module.exports = {
    regenerateReceiptPdf, generateForBookingPayment,
    getAllReceipts, getClientReceipts, getBookingReceipts, getReceipt, sendReceiptWhatsApp,
    deleteReceiptPayment: deleteReceiptPaymentHandler(false),
    previewDeleteReceiptPayment: deleteReceiptPaymentHandler(true),
    editReceiptPayment: editReceiptPaymentHandler,
    getEditContext: getEditContextHandler,
};
