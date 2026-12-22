const db = require('../config/db');
const { transactionEditColumns } = require('../utils/editedAmount');
const { getClientStatementData, toPdfData, toColomboDay } = require('../services/statementLedger');
const { generateStatementPDF } = require('../utils/statement');
const { uploadBufferToS3 } = require('../config/s3Config');
const { sendClientBookingStatement } = require('../utils/metaWhatsapp');
const { logActivity } = require('../utils/activityLogger');
const { billingName: billingNameOf } = require('../utils/clientName');
const { clientOverdueTableSql, bookingOverdueTableSql } = require('../services/clientFinancials');

async function getActorName(userId) {
    const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
    return result.rows[0]?.full_name || 'Admin';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The booking a booking-mode statement is for (body for POST, query for the GET preview). Only for a
// booking-mode statement, and only if it is a real booking of this client — otherwise null, which
// means the whole client statement. It both scopes the statement and is saved with the history row.
const bookingIdFor = async (req, client_id) => {
    const id = req.body?.booking_id || req.query?.booking_id;
    if ((req.body?.statement_source || 'BOOKING') !== 'BOOKING' || !id || !UUID_RE.test(String(id))) return null;
    const r = await db.query('SELECT 1 FROM bookings WHERE booking_id = $1 AND client_id = $2', [id, client_id]);
    return r.rowCount ? id : null;
};

async function saveStatementRecord({ client_id, booking_id, period_start, period_end, opening_balance, total_invoiced, total_paid, balance_due, pdf_url, delivery_method, generated_by, statement_source }) {
    try {
        await db.query(
            `INSERT INTO saved_statements
               (client_id, period_start, period_end, opening_balance, total_invoiced, total_paid, balance_due, pdf_url, delivery_method, generated_by, statement_source, booking_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [client_id, toColomboDay(period_start), toColomboDay(period_end), opening_balance, total_invoiced, total_paid, balance_due, pdf_url || null, delivery_method, generated_by || null, statement_source || 'BOOKING', booking_id || null]
        );
    } catch (err) {
        console.error('saveStatementRecord failed (non-fatal):', err.message);
    }
}

const normalizeDateRange = (req) => {
    const rawStart = req.query.start_date || req.body?.start_date;
    const rawEnd = req.query.end_date || req.body?.end_date;

    return {
        start_date: rawStart || '1970-01-01T00:00:00Z',
        end_date: rawEnd || new Date().toISOString()
    };
};

// The business runs on Sri Lanka time (UTC+5:30) but the server is UTC. The statement works in
// whole Sri Lanka calendar days (see services/statementLedger.js).
// The statement itself (what is on it, how the balance is built, the payment allocation lines)
// lives in services/statementLedger.js. This turns that into the payload the PDF template, the
// admin previews, the client portal and WhatsApp all use.
//
// Balance convention (same as Zoho Books): what the client OWES is positive; credit is negative.
// With `bookingId`, it is that booking's statement only (its own invoices and the payments made
// against it); the PDF then names the booking under the client.
const buildStatementPayload = async (client_id, start_date, end_date, { bookingId = null } = {}) => {
    const clientRes = await db.query(
        `SELECT cp.honorific, cp.full_name, cp.company_name, cp.display_name_source, u.mobile_number
         FROM client_profiles cp
         JOIN users u ON cp.user_id = u.user_id
         WHERE cp.client_profile_id = $1`,
        [client_id]
    );
    if (!clientRes.rows.length) {
        throw new Error('Client not found.');
    }
    const clientRow = clientRes.rows[0];
    const billingName = billingNameOf(clientRow) || clientRow.full_name;

    const st = await getClientStatementData(client_id, start_date, end_date, { bookingId });

    const pdfData = toPdfData(billingName, st);
    let bookingCode = null;
    if (bookingId) {
        const b = await db.query('SELECT booking_code FROM bookings WHERE booking_id = $1', [bookingId]);
        bookingCode = b.rows[0]?.booking_code || null;
        pdfData.bookingLabel = `Booking ${bookingCode || ''}`.trim();
    }

    return {
        clientName: billingName,
        bookingCode,
        clientMobile: clientRow.mobile_number,
        openingBalance: st.opening,
        totalInvoiced: st.invoiced,
        totalPaid: st.paid,
        currentBalance: st.balance,
        statementLines: st.ledger,
        pdfData
    };
};

exports.buildStatementPayload = buildStatementPayload;

exports.deleteStatement = async (req, res) => {
    const { statement_id } = req.params;
    try {
        const infoRes = await db.query(
            `SELECT ss.client_id, ss.statement_source, NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name
             FROM saved_statements ss
             LEFT JOIN client_profiles cp ON cp.client_profile_id = ss.client_id
             WHERE ss.statement_id = $1`,
            [statement_id]
        );
        if (!infoRes.rows.length) {
            return res.status(404).json({ message: 'Statement not found.' });
        }
        const info = infoRes.rows[0];

        await db.query('DELETE FROM saved_statements WHERE statement_id = $1', [statement_id]);

        res.status(200).json({ status: 'success', message: 'Statement deleted.' });

        getActorName(req.user?.user_id).then(actorName => logActivity({
            actorUserId: req.user?.user_id,
            actorName,
            actorRole: Array.isArray(req.user?.role) ? req.user.role[0] : String(req.user?.role),
            actionType: 'STATEMENT_DELETED',
            entityType: 'STATEMENT',
            entityId: String(statement_id),
            details: { client_id: info.client_id, client_name: info.client_name, statement_source: info.statement_source || 'BOOKING' },
        })).catch(err => console.error('Activity log failed (deleteStatement):', err.message));
    } catch (error) {
        console.error('deleteStatement error:', error);
        return res.status(500).json({ message: 'Failed to delete statement.' });
    }
};

// Escape LIKE wildcards in user-supplied search text.
const escapeLike = (v) => String(v).replace(/[\\%_]/g, (m) => `\\${m}`);

// GET /statement/saved — statement history. Filters: client_id, booking_id, source (BOOKING|CLIENT),
// search (client name/code, statement code, booking code, delivery method), page/limit.
exports.getSavedStatements = async (req, res) => {
    const { client_id, booking_id, source, search, page = 1, limit = 50 } = req.query;
    try {
        const params = [];
        const conditions = [];

        if (client_id) {
            if (!UUID_RE.test(String(client_id))) return res.status(400).json({ message: 'Invalid client_id.' });
            params.push(client_id);
            conditions.push(`ss.client_id = $${params.length}`);
        }
        if (booking_id) {
            if (!UUID_RE.test(String(booking_id))) return res.status(400).json({ message: 'Invalid booking_id.' });
            params.push(booking_id);
            conditions.push(`ss.booking_id = $${params.length}`);
        }
        if (source === 'BOOKING' || source === 'CLIENT') {
            params.push(source);
            conditions.push(`COALESCE(ss.statement_source, 'BOOKING') = $${params.length}`);
        }
        const q = String(search || '').trim();
        if (q) {
            params.push(`%${escapeLike(q)}%`);
            const i = params.length;
            conditions.push(`(cp.full_name ILIKE $${i} OR cp.client_code ILIKE $${i} OR ss.statement_code ILIKE $${i}
                              OR b.booking_code ILIKE $${i} OR ss.delivery_method ILIKE $${i})`);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const pageNum = Math.max(1, parseInt(page) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 50));
        const offset = (pageNum - 1) * limitNum;
        const fromSql = `FROM saved_statements ss
                 LEFT JOIN client_profiles cp ON cp.client_profile_id = ss.client_id
                 LEFT JOIN bookings b ON b.booking_id = ss.booking_id`;

        const [rows, countRes] = await Promise.all([
            db.query(
                `SELECT ss.*,
                        -- plain calendar days (a DATE serialised as a timestamp shifts a day in UTC+5:30)
                        ss.period_start::text AS period_start, ss.period_end::text AS period_end,
                        NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                        cp.client_code, b.booking_code,
                        (SELECT ist.full_name FROM internal_staff ist WHERE ist.user_id = ss.generated_by LIMIT 1) AS generated_by_name
                 ${fromSql}
                 ${whereClause}
                 ORDER BY ss.created_at DESC
                 LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
                [...params, limitNum, offset]
            ),
            db.query(`SELECT COUNT(*) ${fromSql} ${whereClause}`, params),
        ]);

        const total = parseInt(countRes.rows[0].count);
        return res.status(200).json({
            status: 'success',
            data: rows.rows,
            total,
            pagination: { page: pageNum, limit: limitNum, total, total_pages: Math.max(1, Math.ceil(total / limitNum)) },
        });
    } catch (error) {
        console.error('getSavedStatements error:', error);
        return res.status(500).json({ message: 'Failed to fetch saved statements.' });
    }
};

exports.getClientTransactions = async (req, res) => {
    const { client_id } = req.params;

    try {
        const clientRes = await db.query(
            `SELECT cp.full_name, u.mobile_number
             FROM client_profiles cp
             JOIN users u ON cp.user_id = u.user_id
             WHERE cp.client_profile_id = $1`,
            [client_id]
        );

        if (!clientRes.rows.length) {
            return res.status(404).json({ message: 'Client not found.' });
        }

        const transactionsRes = await db.query(
            `SELECT
                transaction_id,
                payment_tracking_id,
                booking_id,
                quote_id,
                category,
                transaction_type,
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
                created_at,
                ${transactionEditColumns('')}
             FROM transactions
             WHERE client_id = $1
             ORDER BY created_at DESC, transaction_id DESC`,
            [client_id]
        );

        const totalCredits = transactionsRes.rows.reduce((sum, row) => {
            return row.transaction_type === 'CREDIT' ? sum + parseFloat(row.amount || 0) : sum;
        }, 0);

        const totalDebits = transactionsRes.rows.reduce((sum, row) => {
            return row.transaction_type === 'DEBIT' ? sum + parseFloat(row.amount || 0) : sum;
        }, 0);

        return res.status(200).json({
            status: 'success',
            client: {
                client_id,
                full_name: clientRes.rows[0].full_name,
                mobile_number: clientRes.rows[0].mobile_number
            },
            summary: {
                transaction_count: transactionsRes.rowCount,
                total_credits: totalCredits,
                total_debits: totalDebits,
                net_balance: totalCredits - totalDebits
            },
            data: transactionsRes.rows
        });
    } catch (error) {
        console.error('Client transactions fetch error:', {
            client_id,
            error_message: error.message,
            error_code: error.code
        });
        return res.status(500).json({ message: 'Failed to fetch client transactions.' });
    }
};

exports.getClientStatement = async (req, res) => {
    const { client_id } = req.params;
    const { start_date, end_date } = normalizeDateRange(req);

    try {
        const bookingId = await bookingIdFor(req, client_id);
        const { clientName, bookingCode, openingBalance, totalInvoiced, totalPaid, currentBalance, statementLines } = await buildStatementPayload(client_id, start_date, end_date, { bookingId });

        // 4. Send formatted data to frontend or PDF generator
        res.status(200).json({
            client_name: clientName, // the billing name, as the PDF prints it
            booking_code: bookingCode, // set when this is one booking's statement

            account_summary: {
                opening_balance: openingBalance,
                invoiced_amount: totalInvoiced,
                amount_paid: totalPaid,
                balance_due: currentBalance
            },
            ledger: statementLines
        });

    } catch (error) {
        console.error("Statement generation error:", error);
        res.status(500).json({ message: "Failed to generate statement." });
    }
};

exports.downloadClientStatement = async (req, res) => {
    const { client_id } = req.params;
    const { start_date, end_date } = normalizeDateRange(req);

    // Set a timeout for the entire request
    const requestTimeout = setTimeout(() => {
        console.error("❌ Request timeout after 60 seconds");
        if (!res.headersSent) {
            res.status(408).json({ message: "Request timeout - PDF generation took too long" });
        }
    }, 60000); // 60 seconds

    try {
        console.log("🚀 Starting PDF generation for client:", client_id);
        const booking_id = await bookingIdFor(req, client_id);
        console.time("database-queries");
        
        const { clientName, clientMobile, openingBalance, totalInvoiced, totalPaid, currentBalance, statementLines, pdfData } = await buildStatementPayload(client_id, start_date, end_date, { bookingId: booking_id });
        console.timeEnd("database-queries");

        console.time("pdf-generation");
        console.log("📄 Starting PDF generation...");
        
        // 3. Generate the PDF
        const pdfBuffer = await generateStatementPDF(pdfData);
        
        console.timeEnd("pdf-generation");
        console.log("✅ PDF generated, size:", pdfBuffer.length, "bytes");

        // Clear the timeout since we succeeded
        clearTimeout(requestTimeout);

        console.time("response-send");
        // 4. Send it to the client as a downloadable file
        res.set({
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="Statement_${clientName.replace(/\s+/g, '_')}.pdf"`,
            'Content-Length': pdfBuffer.length
        });

        // Saved BEFORE the response so the history (and "Last downloaded") is already there when
        // the page re-fetches it. saveStatementRecord never throws.
        await saveStatementRecord({
            client_id,
            booking_id,
            period_start: start_date,
            period_end: end_date,
            opening_balance: openingBalance,
            total_invoiced: totalInvoiced,
            total_paid: totalPaid,
            balance_due: currentBalance,
            pdf_url: null,
            delivery_method: 'DOWNLOAD',
            generated_by: req.user?.user_id || null,
            statement_source: req.body?.statement_source || 'BOOKING',
        });

        res.status(200).send(pdfBuffer);
        console.timeEnd("response-send");
        console.log("🎉 PDF sent successfully!");

        const actionType = req.body?.action_intent === 'generate' ? 'STATEMENT_GENERATED' : 'STATEMENT_DOWNLOADED';
        getActorName(req.user?.user_id).then(actorName => logActivity({
            actorUserId: req.user?.user_id,
            actorName,
            actorRole: Array.isArray(req.user?.role) ? req.user.role[0] : String(req.user?.role),
            actionType,
            entityType: 'CLIENT',
            entityId: String(client_id),
            details: { period_start: start_date, period_end: end_date, client_name: clientName, statement_source: req.body?.statement_source || 'BOOKING' },
        })).catch(err => console.error('Activity log failed (downloadClientStatement):', err.message));

    } catch (error) {
        clearTimeout(requestTimeout);
        console.error("❌ PDF Generation Error:", error);
        
        if (!res.headersSent) {
            if (error.message === 'PDF generation timeout') {
                res.status(408).json({ message: "PDF generation timed out. Please try again." });
            } else {
                res.status(500).json({ message: "Failed to generate statement PDF." });
            }
        }
    }
};

// Rebuilds a saved statement's PDF from the live ledger for its saved period. Statements are
// always regenerated (never served from an old stored file) so every copy a client receives is in
// the current format with current figures.
const rebuildSavedStatement = async (stmt) => {
    // A statement made from a booking row is rebuilt as that booking's statement again.
    const payload = await buildStatementPayload(stmt.client_id, stmt.period_start_text, stmt.period_end_text, { bookingId: stmt.booking_id || null });
    const pdfBuffer = await generateStatementPDF(payload.pdfData);
    return { payload, pdfBuffer };
};

const loadSavedStatement = async (statement_id) => {
    const stmtRes = await db.query(
        `SELECT ss.*, ss.period_start::text AS period_start_text, ss.period_end::text AS period_end_text,
                NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name, u.mobile_number AS client_mobile
         FROM saved_statements ss
         JOIN client_profiles cp ON cp.client_profile_id = ss.client_id
         JOIN users u ON u.user_id = cp.user_id
         WHERE ss.statement_id = $1`,
        [statement_id]
    );
    return stmtRes.rows[0] || null;
};

// GET /statement/saved/:statement_id/pdf — the saved statement as a PDF, for download / ZIP.
// Read-only: does not create another history record.
exports.downloadSavedStatement = async (req, res) => {
    try {
        const stmt = await loadSavedStatement(req.params.statement_id);
        if (!stmt) return res.status(404).json({ message: 'Statement record not found.' });
        const { payload, pdfBuffer } = await rebuildSavedStatement(stmt);
        res.set({
            'Content-Type': 'application/pdf',
            'Content-Disposition': `attachment; filename="${stmt.statement_code || 'Statement'}_${String(payload.clientName).replace(/\s+/g, '_')}.pdf"`,
            'Content-Length': pdfBuffer.length
        });
        return res.status(200).send(pdfBuffer);
    } catch (error) {
        console.error('downloadSavedStatement error:', error);
        return res.status(500).json({ message: 'Failed to generate statement PDF.' });
    }
};

exports.resendStatementFromHistory = async (req, res) => {
    const { statement_id } = req.params;

    try {
        const stmt = await loadSavedStatement(statement_id);
        if (!stmt) {
            return res.status(404).json({ message: 'Statement record not found.' });
        }

        // Booking context for the template: the statement's own booking, else (best-effort) the client's latest.
        const bookingRes = await db.query(
            `SELECT b.booking_code, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name
             FROM bookings b
             LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
             WHERE b.client_id = $1
             ORDER BY (b.booking_id = $2) DESC NULLS LAST, b.start_date DESC
             LIMIT 1`,
            [stmt.client_id, stmt.booking_id || null]
        );
        const bookingCode = bookingRes.rows[0]?.booking_code || 'N/A';
        const patientName = bookingRes.rows[0]?.patient_name || 'N/A';

        // Always rebuilt: the figures in the message must match the PDF it carries.
        const { payload, pdfBuffer } = await rebuildSavedStatement(stmt);
        const pdfKey = `statements/Statement_${stmt.client_id}_${Date.now()}.pdf`;
        const pdfUrl = await uploadBufferToS3(pdfBuffer, pdfKey, 'application/pdf');
        await db.query(
            `UPDATE saved_statements SET pdf_url = $1, opening_balance = $3, total_invoiced = $4, total_paid = $5, balance_due = $6
             WHERE statement_id = $2`,
            [pdfUrl, statement_id, payload.openingBalance, payload.totalInvoiced, payload.totalPaid, payload.currentBalance]
        );

        const fmtAmt = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const filename = `Statement_${bookingCode}_${stmt.client_name.replace(/\s+/g, '_')}.pdf`;

        await sendClientBookingStatement(
            stmt.client_mobile,
            stmt.client_name,
            payload.pdfData.periodStart,
            payload.pdfData.periodEnd,
            bookingCode,
            patientName,
            fmtAmt(payload.totalInvoiced),
            fmtAmt(payload.totalPaid),
            fmtAmt(payload.currentBalance),
            pdfUrl,
            filename
        );

        getActorName(req.user?.user_id).then(actorName => logActivity({
            actorUserId: req.user?.user_id,
            actorName,
            actorRole: Array.isArray(req.user?.role) ? req.user.role[0] : String(req.user?.role),
            actionType: 'STATEMENT_SENT_WHATSAPP',
            entityType: 'CLIENT',
            entityId: String(stmt.client_id),
            details: { period_start: stmt.period_start_text, period_end: stmt.period_end_text, client_name: stmt.client_name, statement_id, booking_code: bookingCode },
        })).catch(err => console.error('Activity log failed (resendStatementFromHistory):', err.message));

        return res.status(200).json({ status: 'success', message: 'Statement sent via WhatsApp', data: { pdf_link: pdfUrl } });
    } catch (error) {
        console.error('Error resending statement via WhatsApp:', error);
        return res.status(500).json({ message: 'Failed to resend statement via WhatsApp' });
    }
};

exports.sendClientStatementToWhatsApp = async (req, res) => {
    const { client_id } = req.params;
    const { start_date, end_date } = normalizeDateRange(req);
    const booking_id = req.body?.booking_id || null;

    try {
        // Booking mode: that booking's statement only. Client mode (or no valid booking): the whole client.
        const scopedBookingId = await bookingIdFor(req, client_id);
        const { clientName, clientMobile, openingBalance, totalInvoiced, totalPaid, currentBalance, pdfData } = await buildStatementPayload(client_id, start_date, end_date, { bookingId: scopedBookingId });

        // Fetch booking context for the template
        let bookingCode = 'N/A';
        let patientName = 'N/A';
        if (booking_id) {
            const bookingRes = await db.query(
                `SELECT b.booking_code, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name
                 FROM bookings b
                 LEFT JOIN patient_profiles p ON b.patient_id = p.patient_id
                 WHERE b.booking_id = $1`,
                [booking_id]
            );
            if (bookingRes.rows.length) {
                bookingCode = bookingRes.rows[0].booking_code || 'N/A';
                patientName = bookingRes.rows[0].patient_name || 'N/A';
            }
        }

        const pdfBuffer = await generateStatementPDF(pdfData);
        const pdfKey = `statements/Statement_${client_id}_${Date.now()}.pdf`;
        const pdfUrl = await uploadBufferToS3(pdfBuffer, pdfKey, 'application/pdf');

        const fmtAmt = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        const filename = `Statement_${bookingCode}_${clientName.replace(/\s+/g, '_')}.pdf`;

        await sendClientBookingStatement(
            clientMobile,
            clientName,
            pdfData.periodStart,
            pdfData.periodEnd,
            bookingCode,
            patientName,
            fmtAmt(totalInvoiced),
            fmtAmt(totalPaid),
            fmtAmt(currentBalance),
            pdfUrl,
            filename
        );

        await saveStatementRecord({
            client_id,
            booking_id: scopedBookingId,
            period_start: start_date,
            period_end: end_date,
            opening_balance: openingBalance,
            total_invoiced: totalInvoiced,
            total_paid: totalPaid,
            balance_due: currentBalance,
            pdf_url: pdfUrl,
            delivery_method: 'WHATSAPP',
            generated_by: req.user?.user_id || null,
            statement_source: req.body?.statement_source || 'BOOKING',
        });

        getActorName(req.user?.user_id).then(actorName => logActivity({
            actorUserId: req.user?.user_id,
            actorName,
            actorRole: Array.isArray(req.user?.role) ? req.user.role[0] : String(req.user?.role),
            actionType: 'STATEMENT_SENT_WHATSAPP',
            entityType: 'CLIENT',
            entityId: String(client_id),
            details: { period_start: start_date, period_end: end_date, client_name: clientName, booking_id, booking_code: bookingCode },
        })).catch(err => console.error('Activity log failed (sendClientStatementToWhatsApp):', err.message));

        return res.status(200).json({
            status: 'success',
            message: 'Statement generated and sent via WhatsApp',
            data: { pdf_link: pdfUrl }
        });
    } catch (error) {
        console.error('Error sending statement via WhatsApp:', error);
        return res.status(500).json({ message: 'Failed to send statement via WhatsApp' });
    }
};

// GET /statement/overview — the admin Statements page list, paginated on the server.
//   mode   = booking | client
//   sort   = overdue_desc (default) | overdue_asc | recent
//   search, status (booking status | client active/inactive), page, limit (max 100)
// Each row carries its overdue figure (client mode: the client page's Overdue Amount; booking mode:
// the booking page's overdue), when a statement was last downloaded, and how many are in its history.
// Booking rows count only statements made from that booking row (saved_statements.booking_id).
const OVERVIEW_ORDER = {
    overdue_desc: 'overdue DESC, created_at DESC',
    overdue_asc: 'overdue ASC, created_at DESC',
    recent: 'created_at DESC',
};
const BOOKING_STATUSES = ['ACTIVE', 'COMPLETED', 'TERMINATED', 'PENDING_TERMINATION'];

exports.getStatementOverview = async (req, res) => {
    try {
        const mode = req.query.mode === 'client' ? 'client' : 'booking';
        const orderSql = OVERVIEW_ORDER[req.query.sort] || OVERVIEW_ORDER.overdue_desc;
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
        const offset = (page - 1) * limit;
        const search = String(req.query.search || '').trim();
        const status = String(req.query.status || '');
        const salespersonId = req.user?.salesperson_id || null;

        const params = [];
        const where = [];
        if (salespersonId) {
            params.push(salespersonId);
            where.push(mode === 'client'
                ? `cp.client_profile_id IN (SELECT client_id FROM client_salesperson_assignments WHERE salesperson_id = $${params.length})`
                : `b.booking_id IN (SELECT booking_id FROM booking_salesperson_assignments WHERE salesperson_id = $${params.length})`);
        }
        if (search) {
            params.push(`%${escapeLike(search)}%`);
            const i = params.length;
            where.push(mode === 'client'
                ? `(cp.full_name ILIKE $${i} OR cp.client_code ILIKE $${i} OR u.email ILIKE $${i} OR u.mobile_number ILIKE $${i} OR cp.client_type::text ILIKE $${i})`
                : `(b.booking_code ILIKE $${i} OR c.full_name ILIKE $${i} OR c.client_code ILIKE $${i} OR uc.mobile_number ILIKE $${i}
                    OR p.full_name ILIKE $${i} OR s.full_name ILIKE $${i} OR b.service_type::text ILIKE $${i})`);
        }
        // Counts per status ignore the status filter (they label the filter pills).
        const countWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const countParams = [...params];
        if (mode === 'client') {
            if (status === 'active') where.push('u.is_active = true');
            if (status === 'inactive') where.push('u.is_active IS NOT TRUE');
        } else if (BOOKING_STATUSES.includes(status)) {
            params.push(status);
            where.push(`b.status::text = $${params.length}`);
        }
        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        params.push(limit, offset);
        const pageParams = `LIMIT $${params.length - 1} OFFSET $${params.length}`;

        let listSql;
        let countSql;
        if (mode === 'client') {
            const from = `FROM client_profiles cp
                JOIN users u ON u.user_id = cp.user_id
                LEFT JOIN ${clientOverdueTableSql()} od ON od.client_id = cp.client_profile_id`;
            listSql = `
                WITH rows AS (
                    SELECT cp.client_profile_id, cp.client_code, cp.honorific, cp.full_name, cp.client_type,
                           cp.primary_address, u.is_active, cp.created_at, u.email, u.mobile_number,
                           COALESCE(od.overdue, 0)::float AS overdue
                    ${from}
                    ${whereSql}
                )
                SELECT rows.*,
                       (SELECT MAX(ss.created_at) FROM saved_statements ss
                         WHERE ss.client_id = rows.client_profile_id AND ss.delivery_method IN ('DOWNLOAD', 'WHATSAPP')) AS last_downloaded_at,
                       (SELECT COUNT(*)::int FROM saved_statements ss WHERE ss.client_id = rows.client_profile_id) AS history_count,
                       COUNT(*) OVER()::int AS total_count
                FROM rows
                ORDER BY ${orderSql}, client_profile_id
                ${pageParams}`;
            countSql = `
                SELECT COUNT(*)::int AS "ALL",
                       COUNT(*) FILTER (WHERE u.is_active = true)::int AS active,
                       COUNT(*) FILTER (WHERE u.is_active IS NOT TRUE)::int AS inactive,
                       COUNT(*) FILTER (WHERE COALESCE(od.overdue, 0) > 0)::int AS with_overdue,
                       COALESCE(SUM(od.overdue), 0)::float AS total_overdue
                ${from} ${countWhere}`;
        } else {
            const from = `FROM bookings b
                LEFT JOIN client_profiles c ON c.client_profile_id = b.client_id
                LEFT JOIN users uc ON uc.user_id = c.user_id
                LEFT JOIN patient_profiles p ON p.patient_id = b.patient_id
                LEFT JOIN staff_profiles s ON s.staff_profile_id = b.assigned_staff_id
                LEFT JOIN users us ON us.user_id = s.user_id
                LEFT JOIN ${bookingOverdueTableSql()} od ON od.booking_id = b.booking_id`;
            listSql = `
                WITH rows AS (
                    SELECT b.booking_id, b.booking_code, b.service_type, b.service_model, b.start_date, b.status, b.created_at,
                           c.client_profile_id, c.client_code,
                           NULLIF(CONCAT_WS(' ', NULLIF(c.honorific, ''), c.full_name), '') AS client_name,
                           uc.mobile_number AS client_mobile,
                           p.patient_id, NULLIF(CONCAT_WS(' ', NULLIF(p.honorific, ''), p.full_name), '') AS patient_name, p.age AS patient_age,
                           s.staff_profile_id, s.full_name AS staff_name, us.mobile_number AS staff_mobile,
                           COALESCE(od.overdue, 0)::float AS overdue
                    ${from}
                    ${whereSql}
                )
                SELECT rows.*,
                       (SELECT MAX(ss.created_at) FROM saved_statements ss
                         WHERE ss.booking_id = rows.booking_id AND ss.delivery_method IN ('DOWNLOAD', 'WHATSAPP')) AS last_downloaded_at,
                       (SELECT COUNT(*)::int FROM saved_statements ss WHERE ss.booking_id = rows.booking_id) AS history_count,
                       COUNT(*) OVER()::int AS total_count
                FROM rows
                ORDER BY ${orderSql}, booking_id
                ${pageParams}`;
            countSql = `
                SELECT COUNT(*)::int AS "ALL",
                       ${BOOKING_STATUSES.map((st) => `COUNT(*) FILTER (WHERE b.status::text = '${st}')::int AS "${st}"`).join(',\n                       ')},
                       COUNT(*) FILTER (WHERE COALESCE(od.overdue, 0) > 0)::int AS with_overdue,
                       COALESCE(SUM(od.overdue), 0)::float AS total_overdue
                ${from} ${countWhere}`;
        }

        const [listRes, countRes, historyRes] = await Promise.all([
            db.query(listSql, params),
            db.query(countSql, countParams),
            db.query('SELECT COUNT(*)::int AS n FROM saved_statements'),
        ]);
        const total = listRes.rows[0]?.total_count ?? 0;
        return res.status(200).json({
            status: 'success',
            data: listRes.rows.map(({ total_count, ...r }) => r),
            counts: { ...countRes.rows[0], statements_in_history: historyRes.rows[0].n },
            pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) },
        });
    } catch (error) {
        console.error('getStatementOverview error:', error);
        return res.status(500).json({ message: 'Failed to load statements overview.' });
    }
};